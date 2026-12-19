-- ============================================================================
-- scripts/migrations/001_clean_schema.sql
-- Version: 001 (clean_schema)
--
-- Canonical V6 Clean-Slate Schema for Pin Arbitrage Engine (PAE)
-- PostgreSQL 16 — 41 Canonical Base Tables, 4 Functions, 4 Triggers, 0 Materialized
-- Views, 100% Symmetric Multi-Workspace Tenant Isolation (WS1 === WSN),
-- Page-1 Dual-SERP (Auth + Guest + Displaced + Promoted + Unresolved),
-- Dedicated `pinterest_interest_taxonomy`, `workspace_linkless_rollup`,
-- DEFERRABLE Dual-SERP Rank Uniqueness, Pure External RFC Hostname Constraints,
-- Strict enc:v1: Cookie Vault, HOT-Safe Secondary Indexes & Modulo-20 Shard Parity.
--
-- Rules:
--   - Strictly LF-only (\n), zero CRLF/CR bytes, zero UTF-8 BOM.
--   - Strictly transactional (managed by scripts/migrate.mjs).
--   - 100% idempotent (IF NOT EXISTS / CREATE OR REPLACE / ON CONFLICT / DO $$)
--     so re-running with --force succeeds cleanly and 2nd pass applies 0.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;

-- ============================================================================
-- 1. CANONICAL FUNCTIONS (4)
-- ============================================================================

-- Authoritatively unifies BOTH clean_domain AND is_linkless on universal_master_pins.
-- Preserves 100% of pure external RFC hostnames; normalizes placeholders, Pinterest-internal
-- domains, IPv4 literals, underscores/invalid hostnames, and reserved TLDs to NULL + is_linkless=TRUE.
CREATE OR REPLACE FUNCTION public.pae_sync_clean_domain()
RETURNS trigger
LANGUAGE plpgsql
AS $_$
DECLARE
  dest_url text;
  dom_cand text;
  dest_cand text;
  cdom_cand text;
  final_dom text;
  pinterest_re constant text := '(^|\.)(pinterest\.[a-z.]+|pinimg\.[a-z.]+|pin\.it)$';
  rfc_host_re constant text := '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$';
  ipv4_re constant text := '^\d{1,3}(?:\.\d{1,3}){3}$';
  reserved_tld_re constant text := '\.(local|test|invalid|localhost)$';
BEGIN
  -- Normalize NEW.domain into a pure external RFC host or NULL
  dom_cand := REGEXP_REPLACE(LOWER(BTRIM(COALESCE(NEW.domain, ''))), '^https?://', '');
  dom_cand := REGEXP_REPLACE(dom_cand, '[/?#:].*$', '');
  dom_cand := REGEXP_REPLACE(dom_cand, '\.+$', '');
  dom_cand := NULLIF(REGEXP_REPLACE(dom_cand, '^www\.', ''), '');
  IF dom_cand IS NOT NULL AND (
    LENGTH(dom_cand) > 255
    OR dom_cand IN ('uploaded by user', 'uploaded-by-user', 'uploaded by pinner', 'organic', 'none', 'null', 'undefined', 'unknown', 'n/a', 'localhost')
    OR dom_cand ~* pinterest_re
    OR dom_cand ~ ipv4_re
    OR dom_cand ~ reserved_tld_re
    OR dom_cand !~ rfc_host_re
  ) THEN
    dom_cand := NULL;
  END IF;

  -- Extract pure external RFC host from NEW.destination_url (http/https only)
  dest_url := BTRIM(COALESCE(NEW.destination_url, ''));
  IF dest_url <> '' THEN
    dest_cand := SUBSTRING(LOWER(dest_url) FROM '^https?://(?:www\.)?([^/?#:\s]+)');
    dest_cand := REGEXP_REPLACE(COALESCE(dest_cand, ''), '\.+$', '');
    dest_cand := NULLIF(REGEXP_REPLACE(dest_cand, '^www\.', ''), '');
    IF dest_cand IS NOT NULL AND (
      LENGTH(dest_cand) > 255
      OR dest_cand IN ('uploaded by user', 'uploaded-by-user', 'uploaded by pinner', 'organic', 'none', 'null', 'undefined', 'unknown', 'n/a', 'localhost')
      OR dest_cand ~* pinterest_re
      OR dest_cand ~ ipv4_re
      OR dest_cand ~ reserved_tld_re
      OR dest_cand !~ rfc_host_re
    ) THEN
      dest_cand := NULL;
    END IF;
  ELSE
    dest_cand := NULL;
  END IF;

  -- On UPDATE, NEVER inherit stale OLD.clean_domain when domain or destination_url changed
  -- unless the caller also explicitly supplied a distinct NEW.clean_domain.
  IF TG_OP = 'INSERT'
     OR NEW.clean_domain IS DISTINCT FROM OLD.clean_domain
     OR (NEW.domain IS NOT DISTINCT FROM OLD.domain AND NEW.destination_url IS NOT DISTINCT FROM OLD.destination_url) THEN
    cdom_cand := REGEXP_REPLACE(LOWER(BTRIM(COALESCE(NEW.clean_domain, ''))), '^https?://', '');
    cdom_cand := REGEXP_REPLACE(cdom_cand, '[/?#:].*$', '');
    cdom_cand := REGEXP_REPLACE(cdom_cand, '\.+$', '');
    cdom_cand := NULLIF(REGEXP_REPLACE(cdom_cand, '^www\.', ''), '');
    IF cdom_cand IS NOT NULL AND (
      LENGTH(cdom_cand) > 255
      OR cdom_cand IN ('uploaded by user', 'uploaded-by-user', 'uploaded by pinner', 'organic', 'none', 'null', 'undefined', 'unknown', 'n/a', 'localhost')
      OR cdom_cand ~* pinterest_re
      OR cdom_cand ~ ipv4_re
      OR cdom_cand ~ reserved_tld_re
      OR cdom_cand !~ rfc_host_re
    ) THEN
      cdom_cand := NULL;
    END IF;
  ELSE
    cdom_cand := NULL;
  END IF;

  IF TG_OP = 'UPDATE'
     AND NEW.clean_domain IS DISTINCT FROM OLD.clean_domain
     AND NEW.domain IS NOT DISTINCT FROM OLD.domain
     AND NEW.destination_url IS NOT DISTINCT FROM OLD.destination_url THEN
    final_dom := COALESCE(cdom_cand, dest_cand, dom_cand);
  ELSIF TG_OP = 'UPDATE'
     AND NEW.destination_url IS DISTINCT FROM OLD.destination_url
     AND NEW.domain IS NOT DISTINCT FROM OLD.domain THEN
    final_dom := COALESCE(dest_cand, dom_cand, cdom_cand);
  ELSE
    final_dom := COALESCE(dom_cand, dest_cand, cdom_cand);
  END IF;

  IF final_dom IS NOT NULL THEN
    NEW.clean_domain := final_dom;
    NEW.is_linkless := FALSE;
  ELSE
    NEW.clean_domain := NULL;
    NEW.is_linkless := TRUE;
  END IF;

  RETURN NEW;
END;
$_$;

CREATE OR REPLACE FUNCTION public.pae_sync_canonical_keyword()
RETURNS trigger
LANGUAGE plpgsql
AS $_$
DECLARE
  raw_input text;
  base_slug text;
  suffix text;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.keyword IS DISTINCT FROM OLD.keyword AND NEW.canonical_keyword IS NOT DISTINCT FROM OLD.canonical_keyword THEN
    raw_input := NEW.keyword;
  ELSE
    raw_input := COALESCE(NULLIF(TRIM(NEW.canonical_keyword), ''), NEW.keyword);
  END IF;
  base_slug := COALESCE(
    NULLIF(LOWER(REGEXP_REPLACE(REGEXP_REPLACE(TRIM(COALESCE(raw_input, '')), '[^a-zA-Z0-9]+', '-', 'g'), '^-+|-+$', '', 'g')), ''),
    NULLIF(LOWER(REGEXP_REPLACE(REGEXP_REPLACE(TRIM(COALESCE(NEW.keyword, '')), '[^a-zA-Z0-9]+', '-', 'g'), '^-+|-+$', '', 'g')), ''),
    'kw'
  );
  PERFORM pg_advisory_xact_lock(hashtext('kw_canon:' || LEFT(base_slug, 255)));
  IF EXISTS (
    SELECT 1 FROM public.tracked_keywords
    WHERE canonical_keyword = LEFT(base_slug, 255)
      AND (NEW.id IS NULL OR id <> NEW.id)
  ) THEN
    suffix := COALESCE(NEW.id::text, (FLOOR(RANDOM() * 900000 + 100000))::text);
    NEW.canonical_keyword := LEFT(base_slug, GREATEST(1, 255 - LENGTH(suffix) - 1)) || '-' || suffix;
  ELSE
    NEW.canonical_keyword := LEFT(base_slug, 255);
  END IF;
  RETURN NEW;
END;
$_$;

CREATE OR REPLACE FUNCTION public.trg_normalize_pinned_domain()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  norm_dom text;
BEGIN
  norm_dom := REGEXP_REPLACE(LOWER(BTRIM(COALESCE(NEW.domain, ''))), '^https?://', '');
  norm_dom := REGEXP_REPLACE(norm_dom, '[/?#:].*$', '');
  norm_dom := REGEXP_REPLACE(norm_dom, '\.+$', '');
  norm_dom := REGEXP_REPLACE(norm_dom, '^www\.', '');
  NEW.domain := norm_dom;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.pae_extract_annotation_tags(p_va jsonb)
RETURNS text[]
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
  SELECT COALESCE(
    ARRAY(
      SELECT DISTINCT LOWER(TRIM(
        replace(
          replace(
            replace(
              replace(
                replace(
                  replace(
                    replace(
                      replace(
                        replace(
                          replace(
                            replace(
                              replace(
                                CASE
                                  WHEN jsonb_typeof(elem) = 'object' THEN COALESCE(elem->>'name', '')
                                  ELSE COALESCE(elem #>> '{}', '')
                                END,
                                '&rsquo;', chr(8217)
                              ),
                              '&lsquo;', chr(8216)
                            ),
                            '&rdquo;', chr(8221)
                          ),
                          '&ldquo;', chr(8220)
                        ),
                        '&#39;', ''''
                      ),
                      '&#x27;', ''''
                    ),
                    '&apos;', ''''
                  ),
                  '&quot;', '"'
                ),
                '&lt;', '<'
              ),
              '&gt;', '>'
            ),
            '&nbsp;', ' '
          ),
          '&amp;', '&'
        )
      ))
      FROM jsonb_array_elements(
        CASE
          WHEN p_va IS NOT NULL AND jsonb_typeof(p_va) = 'array' THEN p_va
          ELSE '[]'::jsonb
        END
      ) AS elem
      WHERE TRIM(
        CASE
          WHEN jsonb_typeof(elem) = 'object' THEN COALESCE(elem->>'name', '')
          ELSE COALESCE(elem #>> '{}', '')
        END
      ) <> ''
    ),
    ARRAY[]::text[]
  );
$$;

-- ============================================================================
-- 2. CANONICAL 41 BASE TABLES
-- ============================================================================

-- (1/41) schema_migrations
CREATE TABLE IF NOT EXISTS public.schema_migrations (
  version VARCHAR(64) PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  checksum VARCHAR(64),
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- (2/41) workspaces
CREATE TABLE IF NOT EXISTS public.workspaces (
  id SERIAL PRIMARY KEY,
  name VARCHAR(128) NOT NULL,
  slug VARCHAR(120) NOT NULL UNIQUE,
  icon VARCHAR(64) NOT NULL DEFAULT 'briefcase',
  is_default BOOLEAN NOT NULL DEFAULT FALSE,
  owner_user_id INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
) WITH (fillfactor = 80);

INSERT INTO public.workspaces (id, name, slug, icon, is_default)
VALUES (1, 'Default Workspace', 'default', 'briefcase', TRUE)
ON CONFLICT (id) DO NOTHING;

SELECT setval(
  pg_get_serial_sequence('public.workspaces', 'id'),
  GREATEST(COALESCE((SELECT MAX(id) FROM public.workspaces), 1), 1),
  TRUE
);

-- (3/41) workspace_settings
CREATE TABLE IF NOT EXISTS public.workspace_settings (
  workspace_id INTEGER PRIMARY KEY REFERENCES public.workspaces(id) ON DELETE CASCADE,
  max_pin_age_days INTEGER NOT NULL DEFAULT 30 CHECK (max_pin_age_days BETWEEN 1 AND 3650),
  min_repin_count INTEGER NOT NULL DEFAULT 1500 CHECK (min_repin_count >= 0),
  min_save_count INTEGER NOT NULL DEFAULT 0 CHECK (min_save_count >= 0),
  default_serp_top_n INTEGER NOT NULL DEFAULT 25 CONSTRAINT chk_ws_settings_top_n CHECK (default_serp_top_n BETWEEN 5 AND 50),
  auto_track_serp_creators BOOLEAN NOT NULL DEFAULT TRUE,
  guest_only_discovery BOOLEAN NOT NULL DEFAULT FALSE,
  default_newborn_cadence_days SMALLINT NOT NULL DEFAULT 10 CONSTRAINT chk_ws_newborn_cadence CHECK (default_newborn_cadence_days IN (0, 7, 10, 14, 30)),
  watchlist_daily_metrics_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  watchlist_full_sweep_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  watchlist_sweep_interval_days SMALLINT NOT NULL DEFAULT 7 CONSTRAINT chk_ws_settings_watchlist_sweep_interval CHECK (watchlist_sweep_interval_days IN (7, 14, 21, 30)),
  watchlist_pins_auto_related_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  watchlist_pins_related_limit INTEGER NOT NULL DEFAULT 30 CONSTRAINT chk_ws_watchlist_pins_related_limit CHECK (watchlist_pins_related_limit BETWEEN 10 AND 50),
  execution_mode VARCHAR(16) NOT NULL DEFAULT 'fleet' CONSTRAINT chk_ws_settings_exec_mode CHECK (execution_mode IN ('direct', 'fleet')),
  pinterest_cookie_enc TEXT CONSTRAINT chk_ws_settings_cookie_enc_v1 CHECK (pinterest_cookie_enc IS NULL OR pinterest_cookie_enc LIKE 'enc:v1:%'),
  cookie_health VARCHAR(24) NOT NULL DEFAULT 'missing' CONSTRAINT chk_ws_settings_cookie_health CHECK (cookie_health IN ('missing', 'untested', 'valid', 'expired', 'decrypt_failed')),
  cookie_checked_at TIMESTAMPTZ,
  cookie_last_error VARCHAR(128),
  auth_cooldown_until TIMESTAMPTZ,
  auth_daily_date DATE,
  auth_daily_requests INTEGER NOT NULL DEFAULT 0,
  extraction_targets JSONB NOT NULL DEFAULT '{"search":{"enabled":true,"target_pins":500},"boards":{"enabled":true,"max_boards_per_keyword":5,"target_pins_per_board":100},"idea_page":{"enabled":true,"target_pins":250},"home_feed":{"enabled":false,"target_pins":250},"related_pins":{"target_pins":300},"default_capsule_mode":"smart_compound","taxonomy_refresh_days":7,"taxonomy_annotation_cooldown_days":60,"taxonomy_unmapped_retry_days":30,"taxonomy_min_annotation_pins":1,"taxonomy_scope_include_related":true,"empty_annotation_retry_enabled":true,"empty_annotation_retry_days":7}'::jsonb CONSTRAINT chk_ws_settings_extraction_targets CHECK (jsonb_typeof(extraction_targets) = 'object'),
  pin_graph_rules JSONB NOT NULL DEFAULT '{"min_saves":100,"min_repins":1500,"max_pin_age_days":30,"match_mode":"all","linkless_only":false,"max_pages":20,"seed_dedup_days":14,"engine_mode":"seo_pure"}'::jsonb CONSTRAINT chk_ws_settings_pin_graph_rules CHECK (jsonb_typeof(pin_graph_rules) = 'object'),
  last_discovery_run_at TIMESTAMPTZ NULL,
  last_watchlist_poll_at TIMESTAMPTZ NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
) WITH (fillfactor = 80);

INSERT INTO public.workspace_settings (workspace_id)
VALUES (1)
ON CONFLICT (workspace_id) DO NOTHING;

-- (4/41) keyword_folders
CREATE TABLE IF NOT EXISTS public.keyword_folders (
  id SERIAL PRIMARY KEY,
  workspace_id INTEGER NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  name VARCHAR(255) NOT NULL,
  description TEXT DEFAULT '',
  color VARCHAR(64) DEFAULT '#ec4899',
  icon VARCHAR(64) DEFAULT 'folder',
  project_id VARCHAR(64) DEFAULT 'default',
  serp_top_n INTEGER DEFAULT NULL CONSTRAINT chk_kf_serp_top_n CHECK (serp_top_n IS NULL OR serp_top_n BETWEEN 5 AND 50),
  serp_crawl_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  newborn_crawl_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  newborn_cadence_days SMALLINT DEFAULT NULL CONSTRAINT chk_kf_newborn_cadence CHECK (newborn_cadence_days IS NULL OR newborn_cadence_days IN (0, 7, 10, 14, 30)),
  newborn_last_hunted_at TIMESTAMPTZ,
  newborn_next_hunt_at TIMESTAMPTZ,
  auto_track_serp_creators BOOLEAN DEFAULT NULL,
  velocity_tracking_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  pin_graph_rules JSONB NOT NULL DEFAULT '{}'::jsonb CONSTRAINT chk_kf_pin_graph_rules_obj CHECK (jsonb_typeof(pin_graph_rules) = 'object'),
  source_cluster_id BIGINT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb CONSTRAINT chk_kf_metadata_obj CHECK (jsonb_typeof(metadata) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_kf_id_workspace UNIQUE (id, workspace_id)
) WITH (fillfactor = 80);

CREATE INDEX IF NOT EXISTS idx_kf_workspace
  ON public.keyword_folders (workspace_id);

CREATE INDEX IF NOT EXISTS idx_kf_newborn_hunt_due
  ON public.keyword_folders (newborn_next_hunt_at)
  WHERE newborn_crawl_enabled = TRUE AND newborn_next_hunt_at IS NOT NULL;

-- (5/41) universal_master_pins (shared background fact cache)
CREATE TABLE IF NOT EXISTS public.universal_master_pins (
  pin_id VARCHAR(64) PRIMARY KEY CONSTRAINT chk_ump_pin_id_numeric CHECK (pin_id ~ '^[0-9]{10,30}$'),
  creator_username VARCHAR(128),
  pinner_username VARCHAR(128),
  origin_creator_username VARCHAR(128),
  board_id VARCHAR(64),
  board_name TEXT,
  board_slug VARCHAR(256),
  board_url TEXT,
  board_order_modified_at TIMESTAMPTZ,
  title TEXT,
  domain VARCHAR(256),
  clean_domain VARCHAR(256) CONSTRAINT chk_ump_clean_domain_nonempty CHECK (clean_domain IS NULL OR clean_domain <> ''),
  destination_url TEXT,
  is_linkless BOOLEAN NOT NULL DEFAULT FALSE,
  image_url TEXT,
  description TEXT,
  alt_text TEXT,
  dominant_color VARCHAR(32) DEFAULT '#888888',
  visual_annotations JSONB NOT NULL DEFAULT '[]'::jsonb CONSTRAINT chk_ump_va_arr CHECK (jsonb_typeof(visual_annotations) = 'array'),
  created_at_pinterest TIMESTAMPTZ,
  first_discovered_pillar VARCHAR(32) NOT NULL DEFAULT 'keyword',
  first_discovered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_scraped_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  url_global_saves BIGINT,
  save_count BIGINT,
  repin_count BIGINT,
  comment_count INTEGER,
  share_count INTEGER,
  reaction_count INTEGER,
  is_hydrated BOOLEAN NOT NULL DEFAULT FALSE,
  daily_save_velocity DOUBLE PRECISION,
  daily_repin_velocity DOUBLE PRECISION,
  delta_saves_24h BIGINT,
  delta_repins_24h BIGINT,
  gains_5d BIGINT,
  gains_7d BIGINT,
  gains_10d BIGINT,
  gains_15d BIGINT,
  is_product BOOLEAN NOT NULL DEFAULT FALSE,
  is_video BOOLEAN NOT NULL DEFAULT FALSE,
  is_carousel BOOLEAN NOT NULL DEFAULT FALSE,
  has_ai_disclosure BOOLEAN NOT NULL DEFAULT FALSE,
  is_repin BOOLEAN NOT NULL DEFAULT FALSE,
  creation_method TEXT,
  upload_provenance VARCHAR(64) NOT NULL DEFAULT 'UNKNOWN',
  image_signature TEXT,
  seo_noindex_reason TEXT,
  canonical_pin_id VARCHAR(64),
  root_pin_id VARCHAR(64),
  root_age_verified BOOLEAN NOT NULL DEFAULT FALSE,
  pin_status VARCHAR(20) NOT NULL DEFAULT 'live' CONSTRAINT chk_ump_pin_status CHECK (pin_status IN ('live', 'archived_404', 'deleted_404', 'deleted_410')),
  deleted_at TIMESTAMPTZ NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb CONSTRAINT chk_ump_meta_obj CHECK (jsonb_typeof(metadata) = 'object'),
  CONSTRAINT chk_ump_no_self_root CHECK (root_pin_id IS NULL OR root_pin_id::text <> pin_id::text),
  CONSTRAINT chk_ump_no_self_canonical CHECK (canonical_pin_id IS NULL OR canonical_pin_id::text <> pin_id::text),
  CONSTRAINT chk_ump_va_max9 CHECK (jsonb_typeof(visual_annotations) = 'array' AND jsonb_array_length(visual_annotations) <= 9),
  CONSTRAINT chk_ump_meta_awl_max9 CHECK (
    NOT (metadata ? 'annotations_with_links')
    OR (jsonb_typeof(metadata->'annotations_with_links') = 'array' AND jsonb_array_length(metadata->'annotations_with_links') <= 9)
  ),
  CONSTRAINT chk_ump_no_volatile_meta CHECK (
    NOT (metadata ?| ARRAY[
      'save_count', 'repin_count', 'comment_count', 'reaction_count', 'share_count',
      'is_new', 'prev_rank', 'rank_delta', 'daily_save_velocity', 'daily_repin_velocity',
      'saves_24h_delta', 'saves_3d_delta', 'saves_7d_delta', 'delta_saves_24h', 'delta_repins_24h'
    ])
  ),
  CONSTRAINT chk_ump_no_mirror_meta CHECK (
    NOT (metadata ?| ARRAY[
      'board_url', 'image_signature', 'method', 'creation_method',
      'board_id', 'is_product', 'is_video', 'is_repin', 'root_pin_id',
      'has_explicit_repin_flag'
    ])
  ),
  CONSTRAINT chk_ump_status_deleted_sync CHECK ((pin_status = 'live' AND deleted_at IS NULL) OR (pin_status <> 'live' AND deleted_at IS NOT NULL)),
  CONSTRAINT chk_ump_image_sig_hex32 CHECK (image_signature IS NULL OR image_signature ~ '^[0-9a-f]{32}$'),
  CONSTRAINT chk_ump_linkless_domain_coherence CHECK ((clean_domain IS NULL) = (is_linkless = TRUE)),
  CONSTRAINT chk_ump_clean_domain_rfc_ext CHECK (
    clean_domain IS NULL OR (
      clean_domain = LOWER(BTRIM(clean_domain))
      AND clean_domain NOT LIKE 'www.%'
      AND clean_domain ~ '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$'
      AND clean_domain !~ '^\d{1,3}(?:\.\d{1,3}){3}$'
      AND clean_domain !~ '\.(local|test|invalid|localhost)$'
      AND clean_domain !~* '(^|\.)(pinterest\.[a-z.]+|pinimg\.[a-z.]+|pin\.it)$'
    )
  )
) WITH (
  fillfactor = 80,
  autovacuum_vacuum_scale_factor = 0.05,
  autovacuum_analyze_scale_factor = 0.02
);

CREATE INDEX IF NOT EXISTS idx_ump_clean_domain
  ON public.universal_master_pins (clean_domain)
  WHERE clean_domain IS NOT NULL AND clean_domain <> '';

CREATE INDEX IF NOT EXISTS idx_ump_dest_url_prefix
  ON public.universal_master_pins (LEFT(destination_url, 1024) text_pattern_ops)
  WHERE destination_url IS NOT NULL AND destination_url <> '';

CREATE INDEX IF NOT EXISTS idx_ump_dest_url_md5
  ON public.universal_master_pins (md5(destination_url))
  WHERE destination_url IS NOT NULL AND destination_url <> '';

CREATE INDEX IF NOT EXISTS idx_ump_creator_clean
  ON public.universal_master_pins (LOWER(TRIM(BOTH FROM REPLACE((COALESCE(creator_username, ''::character varying))::text, '@'::text, ''::text))));

CREATE INDEX IF NOT EXISTS idx_ump_image_signature
  ON public.universal_master_pins (image_signature)
  WHERE image_signature IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_ump_visual_annotations_tags_gin
  ON public.universal_master_pins
  USING GIN (public.pae_extract_annotation_tags(visual_annotations));

CREATE INDEX IF NOT EXISTS idx_ump_pin_status
  ON public.universal_master_pins (pin_status)
  WHERE pin_status <> 'live';

CREATE INDEX IF NOT EXISTS idx_ump_search_trgm
  ON public.universal_master_pins
  USING gin ((LOWER(COALESCE(title, '')) || ' ' || LOWER(COALESCE(clean_domain, ''))) public.gin_trgm_ops);

CREATE OR REPLACE TRIGGER trg_ump_sync_clean_domain_ins
  BEFORE INSERT
  ON public.universal_master_pins
  FOR EACH ROW EXECUTE FUNCTION public.pae_sync_clean_domain();

CREATE OR REPLACE TRIGGER trg_ump_sync_clean_domain_upd
  BEFORE UPDATE OF domain, destination_url, clean_domain, is_linkless
  ON public.universal_master_pins
  FOR EACH ROW
  WHEN (
    OLD.domain IS DISTINCT FROM NEW.domain
    OR OLD.destination_url IS DISTINCT FROM NEW.destination_url
    OR OLD.clean_domain IS DISTINCT FROM NEW.clean_domain
    OR OLD.is_linkless IS DISTINCT FROM NEW.is_linkless
  )
  EXECUTE FUNCTION public.pae_sync_clean_domain();

-- (6/41) pins_daily_metrics
CREATE TABLE IF NOT EXISTS public.pins_daily_metrics (
  pin_id VARCHAR(64) NOT NULL REFERENCES public.universal_master_pins(pin_id) ON DELETE CASCADE,
  recorded_date DATE NOT NULL DEFAULT ((NOW() AT TIME ZONE 'UTC')::date),
  is_hydrated BOOLEAN NOT NULL DEFAULT FALSE,
  save_count BIGINT,
  repin_count BIGINT,
  comment_count INTEGER,
  share_count INTEGER,
  reaction_count INTEGER,
  daily_save_velocity DOUBLE PRECISION,
  daily_repin_velocity DOUBLE PRECISION,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (pin_id, recorded_date)
) WITH (
  fillfactor = 80,
  autovacuum_vacuum_scale_factor = 0.05,
  autovacuum_analyze_scale_factor = 0.02
);

CREATE INDEX IF NOT EXISTS idx_pdm_recorded_date
  ON public.pins_daily_metrics (recorded_date, pin_id);

-- (7/41) tracked_keywords (pure shared canonical keyword dictionary)
CREATE TABLE IF NOT EXISTS public.tracked_keywords (
  id SERIAL PRIMARY KEY,
  keyword VARCHAR(255) NOT NULL UNIQUE CONSTRAINT chk_tk_trimmed_nonempty CHECK (keyword = BTRIM(keyword) AND keyword <> ''),
  canonical_keyword VARCHAR(255) UNIQUE,
  category VARCHAR(100) DEFAULT 'General',
  interest_id VARCHAR(64),
  search_volume BIGINT,
  seo_breadcrumbs JSONB NOT NULL DEFAULT '[]'::jsonb CONSTRAINT chk_tk_seo_breadcrumbs_arr CHECK (jsonb_typeof(seo_breadcrumbs) = 'array'),
  taxonomy_checked_at TIMESTAMPTZ,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb CONSTRAINT chk_tk_metadata_obj CHECK (jsonb_typeof(metadata) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
) WITH (fillfactor = 80);

ALTER TABLE public.tracked_keywords ALTER COLUMN keyword SET STATISTICS 500;

CREATE INDEX IF NOT EXISTS idx_tk_lower_keyword_pattern
  ON public.tracked_keywords (LOWER((keyword)::text) text_pattern_ops);

CREATE INDEX IF NOT EXISTS idx_tk_lower_keyword_trgm
  ON public.tracked_keywords
  USING gin (LOWER(keyword::text) public.gin_trgm_ops);

CREATE OR REPLACE TRIGGER trg_tk_sync_canonical_keyword
  BEFORE INSERT OR UPDATE OF keyword, canonical_keyword
  ON public.tracked_keywords
  FOR EACH ROW EXECUTE FUNCTION public.pae_sync_canonical_keyword();

-- (8/41) workspace_keywords (per-workspace crawl state & leases)
CREATE TABLE IF NOT EXISTS public.workspace_keywords (
  workspace_id INTEGER NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  keyword_id INTEGER NOT NULL REFERENCES public.tracked_keywords(id) ON DELETE CASCADE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  top_pin_id VARCHAR(64),
  top_pin_title TEXT,
  top_pin_image TEXT,
  last_crawled_at TIMESTAMPTZ,
  last_auth_crawled_at TIMESTAMPTZ,
  last_guest_crawled_at TIMESTAMPTZ,
  last_crawl_status VARCHAR(32) NOT NULL DEFAULT 'pending' CONSTRAINT chk_wk_crawl_status CHECK (last_crawl_status IN ('pending', 'ok', 'soft_blocked', 'partial', 'failed')),
  crawl_lease_token UUID,
  crawl_lease_until TIMESTAMPTZ,
  first_tracked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb CONSTRAINT chk_wk_metadata_obj CHECK (jsonb_typeof(metadata) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, keyword_id)
) WITH (fillfactor = 80);

CREATE INDEX IF NOT EXISTS idx_wk_keyword
  ON public.workspace_keywords (keyword_id);

-- (9/41) keyword_folder_items
CREATE TABLE IF NOT EXISTS public.keyword_folder_items (
  id BIGSERIAL PRIMARY KEY,
  folder_id INTEGER NOT NULL,
  workspace_id INTEGER NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  keyword_id INTEGER NOT NULL REFERENCES public.tracked_keywords(id) ON DELETE CASCADE,
  serp_top_n INTEGER CONSTRAINT chk_kfi_serp_top_n CHECK (serp_top_n IS NULL OR serp_top_n BETWEEN 5 AND 50),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  notes TEXT DEFAULT '',
  newborn_last_hunted_at TIMESTAMPTZ,
  newborn_next_hunt_at TIMESTAMPTZ,
  newborn_empty_cycles SMALLINT NOT NULL DEFAULT 0 CONSTRAINT chk_kfi_empty_cycles CHECK (newborn_empty_cycles >= 0),
  added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (folder_id, keyword_id),
  CONSTRAINT fk_kfi_folder_workspace
    FOREIGN KEY (folder_id, workspace_id)
    REFERENCES public.keyword_folders (id, workspace_id)
    ON DELETE CASCADE
) WITH (fillfactor = 80);

CREATE INDEX IF NOT EXISTS idx_kfi_keyword
  ON public.keyword_folder_items (keyword_id);

CREATE INDEX IF NOT EXISTS idx_kfi_ws_keyword
  ON public.keyword_folder_items (workspace_id, keyword_id);

-- (10/41) keyword_serp_positions (workspace-scoped Dual-SERP: Auth + Guest + Displaced Vault)
CREATE TABLE IF NOT EXISTS public.keyword_serp_positions (
  workspace_id INTEGER NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  keyword_id INTEGER NOT NULL REFERENCES public.tracked_keywords(id) ON DELETE CASCADE,
  pin_id VARCHAR(64) NOT NULL REFERENCES public.universal_master_pins(pin_id) ON DELETE CASCADE,
  rank_position INTEGER CONSTRAINT chk_ksp_rank_pos CHECK (rank_position IS NULL OR rank_position >= 1),
  prev_rank_position INTEGER,
  last_known_rank INTEGER,
  guest_rank_position INTEGER CONSTRAINT chk_ksp_guest_rank_pos CHECK (guest_rank_position IS NULL OR guest_rank_position >= 1),
  prev_guest_rank_position INTEGER,
  last_known_guest_rank INTEGER,
  best_auth_rank SMALLINT NULL,
  best_auth_rank_at TIMESTAMPTZ NULL,
  best_guest_rank SMALLINT NULL,
  best_guest_rank_at TIMESTAMPTZ NULL,
  guest_seen_count INTEGER NOT NULL DEFAULT 0 CONSTRAINT chk_ksp_guest_seen CHECK (guest_seen_count >= 0),
  guest_first_seen_at TIMESTAMPTZ,
  guest_last_seen_at TIMESTAMPTZ,
  auth_last_seen_at TIMESTAMPTZ,
  serp_presence VARCHAR(16) GENERATED ALWAYS AS (
    CASE
      WHEN rank_position IS NOT NULL AND guest_rank_position IS NOT NULL THEN 'dual'
      WHEN rank_position IS NOT NULL THEN 'auth_only'
      WHEN guest_rank_position IS NOT NULL THEN 'guest_only'
      ELSE 'displaced'
    END
  ) STORED,
  is_displaced BOOLEAN NOT NULL DEFAULT FALSE,
  displaced_date TIMESTAMPTZ,
  vacuum_opportunity_score DOUBLE PRECISION,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  crawled_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, keyword_id, pin_id),
  CONSTRAINT uq_ksp_auth_rank UNIQUE (workspace_id, keyword_id, rank_position) DEFERRABLE INITIALLY IMMEDIATE,
  CONSTRAINT uq_ksp_guest_rank UNIQUE (workspace_id, keyword_id, guest_rank_position) DEFERRABLE INITIALLY IMMEDIATE,
  CONSTRAINT chk_ksp_displaced_both_null CHECK (
    is_displaced = FALSE OR (rank_position IS NULL AND guest_rank_position IS NULL)
  ),
  CONSTRAINT chk_ksp_active_has_slot CHECK (
    is_displaced = TRUE OR rank_position IS NOT NULL OR guest_rank_position IS NOT NULL
  ),
  CONSTRAINT chk_ksp_has_history CHECK (
    rank_position IS NOT NULL
    OR last_known_rank IS NOT NULL
    OR guest_rank_position IS NOT NULL
    OR last_known_guest_rank IS NOT NULL
  )
) WITH (
  fillfactor = 80,
  autovacuum_vacuum_scale_factor = 0.05,
  autovacuum_analyze_scale_factor = 0.02
);

CREATE INDEX IF NOT EXISTS idx_ksp_pin_id
  ON public.keyword_serp_positions (pin_id);

CREATE INDEX IF NOT EXISTS idx_ksp_ws_kw_displaced
  ON public.keyword_serp_positions (workspace_id, keyword_id, is_displaced);

CREATE INDEX IF NOT EXISTS idx_ksp_hashtext_mod20
  ON public.keyword_serp_positions (((ABS((hashtext((pin_id)::text))::bigint) % (20)::bigint)), workspace_id, keyword_id);

CREATE INDEX IF NOT EXISTS idx_ksp_keyword_id
  ON public.keyword_serp_positions (keyword_id);

-- (11/41) keyword_serp_guest_unresolved (holding pen for unmatched e1_ Guest signatures)
CREATE TABLE IF NOT EXISTS public.keyword_serp_guest_unresolved (
  workspace_id INTEGER NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  keyword_id INTEGER NOT NULL REFERENCES public.tracked_keywords(id) ON DELETE CASCADE,
  image_signature VARCHAR(64) NOT NULL CONSTRAINT chk_ksgu_image_sig CHECK (image_signature ~ '^[0-9a-f]{32}$'),
  guest_rank_position INTEGER CONSTRAINT chk_ksgu_guest_rank CHECK (guest_rank_position IS NULL OR guest_rank_position >= 1),
  prev_guest_rank_position INTEGER,
  last_known_guest_rank INTEGER,
  guest_seen_count INTEGER NOT NULL DEFAULT 1 CONSTRAINT chk_ksgu_guest_seen CHECK (guest_seen_count >= 1),
  is_displaced BOOLEAN NOT NULL DEFAULT FALSE,
  displaced_date TIMESTAMPTZ,
  title TEXT,
  domain VARCHAR(256),
  clean_domain VARCHAR(256),
  destination_url TEXT,
  image_url TEXT,
  creator_username VARCHAR(128),
  board_name TEXT,
  save_count BIGINT,
  repin_count BIGINT,
  dominant_color VARCHAR(32) DEFAULT '#888888',
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, keyword_id, image_signature),
  CONSTRAINT uq_ksgu_guest_rank UNIQUE (workspace_id, keyword_id, guest_rank_position) DEFERRABLE INITIALLY IMMEDIATE,
  CONSTRAINT chk_ksgu_displaced_rank_null CHECK (is_displaced = FALSE OR guest_rank_position IS NULL),
  CONSTRAINT chk_ksgu_has_rank CHECK (guest_rank_position IS NOT NULL OR last_known_guest_rank IS NOT NULL)
) WITH (fillfactor = 80);

CREATE INDEX IF NOT EXISTS idx_ksgu_image_sig
  ON public.keyword_serp_guest_unresolved (image_signature);

CREATE INDEX IF NOT EXISTS idx_ksgu_ws_kw_displaced
  ON public.keyword_serp_guest_unresolved (workspace_id, keyword_id, is_displaced);

CREATE INDEX IF NOT EXISTS idx_ksgu_keyword_id
  ON public.keyword_serp_guest_unresolved (keyword_id);

-- (12/41) keyword_serp_promoted_pins (workspace-scoped Sponsored / Promoted ad intelligence)
CREATE TABLE IF NOT EXISTS public.keyword_serp_promoted_pins (
  workspace_id INTEGER NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  keyword_id INTEGER NOT NULL REFERENCES public.tracked_keywords(id) ON DELETE CASCADE,
  ad_identity_key VARCHAR(96) NOT NULL,
  pin_id VARCHAR(64) CONSTRAINT chk_kspp_pin_id CHECK (pin_id IS NULL OR pin_id ~ '^[0-9]{10,30}$'),
  image_signature VARCHAR(64),
  last_auth_slot INTEGER,
  last_guest_slot INTEGER,
  best_slot INTEGER,
  ad_seen_count INTEGER NOT NULL DEFAULT 1 CONSTRAINT chk_kspp_ad_seen CHECK (ad_seen_count >= 1),
  is_active_latest BOOLEAN NOT NULL DEFAULT TRUE,
  advertiser_name VARCHAR(255),
  promoter_username VARCHAR(128),
  ad_match_reason VARCHAR(64),
  title TEXT,
  domain VARCHAR(256),
  clean_domain VARCHAR(256),
  destination_url TEXT,
  image_url TEXT,
  dominant_color VARCHAR(32) DEFAULT '#888888',
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb CONSTRAINT chk_kspp_meta_obj CHECK (jsonb_typeof(metadata) = 'object'),
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, keyword_id, ad_identity_key)
) WITH (fillfactor = 80);

CREATE INDEX IF NOT EXISTS idx_kspp_ws_kw_active
  ON public.keyword_serp_promoted_pins (workspace_id, keyword_id, is_active_latest);

CREATE INDEX IF NOT EXISTS idx_kspp_sig_unlinked
  ON public.keyword_serp_promoted_pins (image_signature)
  WHERE image_signature IS NOT NULL AND pin_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_kspp_ws_pin
  ON public.keyword_serp_promoted_pins (workspace_id, pin_id)
  WHERE pin_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_kspp_keyword_id
  ON public.keyword_serp_promoted_pins (keyword_id);

-- (13/41) keyword_ignored_pins
CREATE TABLE IF NOT EXISTS public.keyword_ignored_pins (
  workspace_id INTEGER NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  keyword_id INTEGER NOT NULL REFERENCES public.tracked_keywords(id) ON DELETE CASCADE,
  pin_id VARCHAR(64) NOT NULL,
  ignored_reason TEXT DEFAULT 'manual_user_deletion',
  ignored_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, keyword_id, pin_id)
) WITH (fillfactor = 80);

CREATE INDEX IF NOT EXISTS idx_kip_keyword_pin
  ON public.keyword_ignored_pins (keyword_id, pin_id);

-- (14/41) competitor_profiles (pure shared Pinterest telemetry; zero tenant columns)
CREATE TABLE IF NOT EXISTS public.competitor_profiles (
  id SERIAL PRIMARY KEY,
  username VARCHAR(128) NOT NULL UNIQUE,
  display_name VARCHAR(255),
  avatar_url TEXT,
  bio TEXT,
  website_url TEXT,
  monthly_reach BIGINT DEFAULT 0,
  reach_delta_7d BIGINT DEFAULT 0,
  profile_views BIGINT DEFAULT 0,
  views_delta_7d BIGINT DEFAULT 0,
  total_pins INTEGER DEFAULT 0,
  total_boards INTEGER DEFAULT 0,
  follower_count INTEGER DEFAULT 0,
  following_count INTEGER DEFAULT 0,
  profile_status VARCHAR(20) NOT NULL DEFAULT 'active' CONSTRAINT chk_cp_profile_status CHECK (profile_status IN ('active', 'personal', 'removed_404')),
  deleted_at TIMESTAMPTZ NULL,
  last_pin_at TIMESTAMPTZ NULL,
  last_synced_at TIMESTAMPTZ,
  boards_baseline_indexed_at TIMESTAMPTZ,
  boards_last_synced_at TIMESTAMPTZ,
  delta_reach_24h BIGINT DEFAULT 0,
  delta_views_24h BIGINT DEFAULT 0,
  delta_pins_24h INTEGER DEFAULT 0,
  delta_boards_24h INTEGER DEFAULT 0,
  pins_delta_7d INTEGER DEFAULT 0,
  boards_delta_7d INTEGER DEFAULT 0,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb CONSTRAINT chk_cp_metadata_is_object CHECK (jsonb_typeof(metadata) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_cp_canon_username CHECK (username = LOWER(LTRIM(BTRIM(username), '@')) AND username <> ''),
  CONSTRAINT chk_cp_valid_creator_handle CHECK (
    LOWER(BTRIM(username)) !~ '^(preview_|__system_)'
    AND LOWER(BTRIM(username)) ~ '^[a-z0-9][a-z0-9._-]{1,49}$'
    AND LOWER(BTRIM(username)) NOT IN (
      'pin','pins','ideas','idea','search','today','explore','business','settings',
      'login','signup','logout','about','help','topics','categories','blog','shop',
      'shopping','watch','videos','create','convert','source','redirect','offsite',
      'ads','creators','newsroom','policy','legal','insights','trends','developers',
      'press','careers','invite','oauth','resource','v3','api','static','assets',
      'images','cdn','www','preview','user','users','pinner','pinners','account',
      'accounts','profile','profiles','discover','home','saved','created',
      'pinterest','anonymous','community_curator','uploaded','unknown','null','undefined'
    )
  ),
  CONSTRAINT chk_cp_404_deleted_sync CHECK ((profile_status = 'removed_404' AND deleted_at IS NOT NULL) OR profile_status <> 'removed_404'),
  CONSTRAINT chk_cp_no_mirror_meta CHECK (
    NOT (metadata ?| ARRAY['last_pin_save_time', 'profile_status', 'is_personal_account', 'removed_at'])
  )
) WITH (fillfactor = 80);

CREATE INDEX IF NOT EXISTS idx_cp_trgm_username
  ON public.competitor_profiles USING gin ((username::text) public.gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_cp_trgm_display_name
  ON public.competitor_profiles USING gin (LOWER(display_name) public.gin_trgm_ops)
  WHERE display_name IS NOT NULL AND display_name <> '';

CREATE INDEX IF NOT EXISTS idx_cp_verified_website_domain
  ON public.competitor_profiles (
    (REGEXP_REPLACE(REGEXP_REPLACE(REGEXP_REPLACE(REGEXP_REPLACE(REGEXP_REPLACE(REGEXP_REPLACE(LOWER(BTRIM(COALESCE(website_url, ''), E' \t\r\n\f')), '^https?://', ''), '[/?#].*$', ''), '^.*@', ''), ':[0-9]*$', ''), '\.+$', ''), '^www\.', ''))
  )
  WHERE profile_status = 'active'
    AND deleted_at IS NULL
    AND metadata->'domain_verified' = 'true'::jsonb;

CREATE INDEX IF NOT EXISTS idx_cp_profile_status
  ON public.competitor_profiles (profile_status)
  WHERE profile_status <> 'active';

-- (15/41) competitor_boards
CREATE TABLE IF NOT EXISTS public.competitor_boards (
  id SERIAL PRIMARY KEY,
  competitor_id INTEGER NOT NULL REFERENCES public.competitor_profiles(id) ON DELETE CASCADE,
  board_id VARCHAR(64) NOT NULL,
  name VARCHAR(255) NOT NULL,
  url TEXT,
  pin_count INTEGER DEFAULT 0,
  follower_count INTEGER DEFAULT 0,
  last_pinned_at TIMESTAMPTZ,
  board_created_at TIMESTAMPTZ,
  section_count INTEGER NOT NULL DEFAULT 0,
  total_saves BIGINT,
  total_repins BIGINT,
  saves_gain_last_sweep BIGINT,
  repins_gain_last_sweep BIGINT,
  pins_gain_last_sweep INTEGER,
  last_swept_at TIMESTAMPTZ,
  prev_pin_count INT,
  pin_count_delta INT,
  follower_count_delta INT,
  section_count_delta INT,
  prev_last_pinned_at TIMESTAMPTZ,
  first_indexed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  is_new_board BOOLEAN NOT NULL DEFAULT FALSE,
  last_metadata_synced_at TIMESTAMPTZ,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb CONSTRAINT chk_cb_metadata_obj CHECK (jsonb_typeof(metadata) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (competitor_id, board_id)
) WITH (fillfactor = 80);

CREATE INDEX IF NOT EXISTS idx_cb_board_id
  ON public.competitor_boards (board_id);

-- (16/41) competitor_board_pins
CREATE TABLE IF NOT EXISTS public.competitor_board_pins (
  competitor_id INTEGER NOT NULL REFERENCES public.competitor_profiles(id) ON DELETE CASCADE,
  board_id VARCHAR(64) NOT NULL DEFAULT '',
  pin_id VARCHAR(64) NOT NULL REFERENCES public.universal_master_pins(pin_id) ON DELETE CASCADE,
  discovered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (competitor_id, board_id, pin_id)
) WITH (
  fillfactor = 80,
  autovacuum_vacuum_scale_factor = 0.05,
  autovacuum_analyze_scale_factor = 0.02
);

CREATE INDEX IF NOT EXISTS idx_cbp_competitor_pin
  ON public.competitor_board_pins (competitor_id, pin_id);

CREATE INDEX IF NOT EXISTS idx_cbp_pin_id
  ON public.competitor_board_pins (pin_id);

CREATE INDEX IF NOT EXISTS idx_cbp_hashtext_mod20
  ON public.competitor_board_pins (((ABS((hashtext((pin_id)::text))::bigint) % (20)::bigint)), competitor_id);

-- (17/41) competitor_history_snapshots
CREATE TABLE IF NOT EXISTS public.competitor_history_snapshots (
  id BIGSERIAL PRIMARY KEY,
  competitor_id INTEGER NOT NULL REFERENCES public.competitor_profiles(id) ON DELETE CASCADE,
  monthly_reach BIGINT DEFAULT 0,
  profile_views BIGINT DEFAULT 0,
  follower_count INTEGER DEFAULT 0,
  total_pins INTEGER DEFAULT 0,
  total_boards INTEGER DEFAULT 0,
  recorded_date DATE NOT NULL DEFAULT ((NOW() AT TIME ZONE 'UTC')::date),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb CONSTRAINT chk_chs_metadata_obj CHECK (jsonb_typeof(metadata) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (competitor_id, recorded_date)
) WITH (fillfactor = 80);

CREATE INDEX IF NOT EXISTS idx_chs_recorded_date_comp
  ON public.competitor_history_snapshots (recorded_date DESC, competitor_id)
  INCLUDE (monthly_reach, profile_views);

-- (18/41) competitor_seed_pins
CREATE TABLE IF NOT EXISTS public.competitor_seed_pins (
  id BIGSERIAL,
  workspace_id INTEGER NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  competitor_id INTEGER NOT NULL REFERENCES public.competitor_profiles(id) ON DELETE CASCADE,
  pin_id VARCHAR(64) NOT NULL REFERENCES public.universal_master_pins(pin_id) ON DELETE CASCADE,
  title TEXT,
  image_url TEXT,
  board_name VARCHAR(255),
  save_count BIGINT DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_crawled_at TIMESTAMPTZ,
  PRIMARY KEY (workspace_id, competitor_id, pin_id)
) WITH (fillfactor = 80);

CREATE INDEX IF NOT EXISTS idx_csp_pin_id
  ON public.competitor_seed_pins (pin_id);

CREATE INDEX IF NOT EXISTS idx_csp_competitor_id
  ON public.competitor_seed_pins (competitor_id);

-- (19/41) folder_competitor_items
CREATE TABLE IF NOT EXISTS public.folder_competitor_items (
  id SERIAL PRIMARY KEY,
  folder_id INTEGER NOT NULL,
  workspace_id INTEGER NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  competitor_id INTEGER NOT NULL REFERENCES public.competitor_profiles(id) ON DELETE CASCADE,
  tracking_mode VARCHAR(32) NOT NULL DEFAULT 'metrics_only',
  custom_label VARCHAR(128) DEFAULT '',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  source VARCHAR(32) DEFAULT 'manual',
  added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (folder_id, competitor_id),
  CONSTRAINT fk_fci_folder_workspace
    FOREIGN KEY (folder_id, workspace_id)
    REFERENCES public.keyword_folders (id, workspace_id)
    ON DELETE CASCADE
) WITH (fillfactor = 80);

CREATE INDEX IF NOT EXISTS idx_fci_competitor_id
  ON public.folder_competitor_items (competitor_id);

CREATE INDEX IF NOT EXISTS idx_fci_ws_comp
  ON public.folder_competitor_items (workspace_id, competitor_id);

-- (20/41) folder_pinned_domains
CREATE TABLE IF NOT EXISTS public.folder_pinned_domains (
  id SERIAL PRIMARY KEY,
  folder_id INTEGER NOT NULL,
  workspace_id INTEGER NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  domain TEXT NOT NULL CONSTRAINT chk_fpd_domain_rfc_ext CHECK (
    domain = LOWER(BTRIM(domain))
    AND domain NOT LIKE 'www.%'
    AND domain ~ '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$'
    AND domain !~ '^\d{1,3}(?:\.\d{1,3}){3}$'
    AND domain !~ '\.(local|test|invalid|localhost)$'
    AND domain !~* '(^|\.)(pinterest\.[a-z.]+|pinimg\.[a-z.]+|pin\.it)$'
  ),
  notes TEXT DEFAULT '',
  pinned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (folder_id, domain),
  CONSTRAINT fk_fpd_folder_workspace
    FOREIGN KEY (folder_id, workspace_id)
    REFERENCES public.keyword_folders (id, workspace_id)
    ON DELETE CASCADE
) WITH (fillfactor = 80);

CREATE INDEX IF NOT EXISTS idx_fpd_ws_domain
  ON public.folder_pinned_domains (workspace_id, domain);

CREATE OR REPLACE TRIGGER trg_fpd_normalize_domain
  BEFORE INSERT OR UPDATE OF domain
  ON public.folder_pinned_domains
  FOR EACH ROW EXECUTE FUNCTION public.trg_normalize_pinned_domain();

-- (21/41) domain_facts (shared external WHOIS/RDAP/ads.txt enrichment; PK-only)
CREATE TABLE IF NOT EXISTS public.domain_facts (
  domain VARCHAR(255) PRIMARY KEY CONSTRAINT chk_df_domain_rfc_ext CHECK (
    domain = LOWER(BTRIM(domain))
    AND domain NOT LIKE 'www.%'
    AND domain ~ '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$'
    AND domain !~ '^\d{1,3}(?:\.\d{1,3}){3}$'
    AND domain !~ '\.(local|test|invalid|localhost)$'
    AND domain !~* '(^|\.)(pinterest\.[a-z.]+|pinimg\.[a-z.]+|pin\.it)$'
  ),
  ad_network VARCHAR(64) DEFAULT 'unchecked',
  ad_manager_domain VARCHAR(255),
  primary_pub_id VARCHAR(128),
  previous_ad_network VARCHAR(64),
  ad_switched_at TIMESTAMPTZ,
  ad_network_history JSONB NOT NULL DEFAULT '[]'::jsonb CONSTRAINT chk_df_ad_network_history_arr CHECK (jsonb_typeof(ad_network_history) = 'array'),
  ads_txt_status VARCHAR(32) DEFAULT 'pending',
  raw_header_snippet TEXT,
  ads_checked_at TIMESTAMPTZ,
  age_days INTEGER,
  age_years NUMERIC(5,2),
  age_status VARCHAR(32) DEFAULT 'unchecked',
  domain_created_at TIMESTAMPTZ,
  domain_expires_at TIMESTAMPTZ,
  updated_at_whois TIMESTAMPTZ,
  lookup_source VARCHAR(32),
  lookup_status VARCHAR(32) DEFAULT 'pending',
  whois_checked_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
) WITH (fillfactor = 80);

-- (22/41) domain_intelligence_rollup (strictly workspace-scoped external rollup; PK-only, zero secondary indexes)
CREATE TABLE IF NOT EXISTS public.domain_intelligence_rollup (
  workspace_id INTEGER NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  domain VARCHAR(255) NOT NULL CONSTRAINT chk_dir_domain_rfc_ext CHECK (
    domain = LOWER(BTRIM(domain))
    AND domain NOT LIKE 'www.%'
    AND domain ~ '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$'
    AND domain !~ '^\d{1,3}(?:\.\d{1,3}){3}$'
    AND domain !~ '\.(local|test|invalid|localhost)$'
    AND domain !~* '(^|\.)(pinterest\.[a-z.]+|pinimg\.[a-z.]+|pin\.it)$'
  ),
  total_pins INTEGER NOT NULL DEFAULT 0,
  catalog_only_pins INTEGER NOT NULL DEFAULT 0,
  unique_urls INTEGER NOT NULL DEFAULT 0,
  pins_per_url NUMERIC(6,2),
  active_serp_pins INTEGER NOT NULL DEFAULT 0,
  top3_pins INTEGER NOT NULL DEFAULT 0,
  top10_pins INTEGER NOT NULL DEFAULT 0,
  rank_11_50_pins INTEGER NOT NULL DEFAULT 0,
  displaced_pins INTEGER NOT NULL DEFAULT 0,
  best_rank INTEGER,
  avg_rank NUMERIC(5,2),
  visibility_score NUMERIC(12,2) NOT NULL DEFAULT 0,
  total_saves BIGINT NOT NULL DEFAULT 0,
  avg_saves NUMERIC(12,2) NOT NULL DEFAULT 0,
  total_repins BIGINT NOT NULL DEFAULT 0,
  daily_saves_velocity NUMERIC(10,2) NOT NULL DEFAULT 0,
  avg_velocity NUMERIC(10,2) NOT NULL DEFAULT 0,
  accounts_count INTEGER NOT NULL DEFAULT 0,
  sample_accounts JSONB NOT NULL DEFAULT '[]'::jsonb CONSTRAINT chk_dir_sample_accounts_arr CHECK (jsonb_typeof(sample_accounts) = 'array'),
  decay_rate_pct NUMERIC(5,1) NOT NULL DEFAULT 0,
  refreshed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, domain)
) WITH (
  fillfactor = 80,
  autovacuum_vacuum_scale_factor = 0.05,
  autovacuum_analyze_scale_factor = 0.02
);

-- (23/41) workspace_linkless_rollup (dedicated workspace-scoped linkless summary; PK-only)
CREATE TABLE IF NOT EXISTS public.workspace_linkless_rollup (
  workspace_id INTEGER PRIMARY KEY REFERENCES public.workspaces(id) ON DELETE CASCADE,
  total_pins INTEGER NOT NULL DEFAULT 0,
  active_serp_pins INTEGER NOT NULL DEFAULT 0,
  displaced_pins INTEGER NOT NULL DEFAULT 0,
  total_saves BIGINT NOT NULL DEFAULT 0,
  total_repins BIGINT NOT NULL DEFAULT 0,
  daily_saves_velocity DOUBLE PRECISION NOT NULL DEFAULT 0,
  avg_velocity DOUBLE PRECISION NOT NULL DEFAULT 0,
  top10_slots INTEGER NOT NULL DEFAULT 0,
  unique_keywords INTEGER NOT NULL DEFAULT 0,
  unique_boards INTEGER NOT NULL DEFAULT 0,
  refreshed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
) WITH (fillfactor = 80);

-- (24/41) cluster_seeds (PK-only, zero secondary indexes)
CREATE TABLE IF NOT EXISTS public.cluster_seeds (
  pin_id VARCHAR(64) PRIMARY KEY CONSTRAINT chk_cs_pin_id_numeric CHECK (pin_id ~ '^[0-9]{10,30}$'),
  label VARCHAR(255),
  is_competitor BOOLEAN DEFAULT FALSE,
  velocity NUMERIC DEFAULT 0,
  last_crawled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  crawl_lease_token UUID,
  crawl_lease_until TIMESTAMPTZ
) WITH (fillfactor = 80);

-- (25/41) candidate_graph_nodes (NO FK to cluster_seeds; age_days defaults to NULL)
CREATE TABLE IF NOT EXISTS public.candidate_graph_nodes (
  id BIGSERIAL PRIMARY KEY,
  seed_pin_id VARCHAR(64) NOT NULL CONSTRAINT chk_cgn_seed_pin_id_numeric CHECK (seed_pin_id ~ '^[0-9]{10,30}$'),
  candidate_pin_id VARCHAR(64) NOT NULL CONSTRAINT chk_cgn_candidate_pin_id_numeric CHECK (candidate_pin_id ~ '^[0-9]{10,30}$'),
  title TEXT,
  dominant_color VARCHAR(32) DEFAULT '#888888',
  aspect_ratio NUMERIC DEFAULT 0.56,
  saves BIGINT DEFAULT 0,
  repins BIGINT DEFAULT 0,
  save_rate NUMERIC DEFAULT 0,
  domain TEXT,
  destination_url TEXT,
  is_product BOOLEAN DEFAULT FALSE,
  ocr_text TEXT,
  extracted_at TIMESTAMPTZ DEFAULT NOW(),
  pin_created_at TIMESTAMPTZ,
  age_days NUMERIC,
  daily_velocity NUMERIC DEFAULT 0,
  provenance_engine VARCHAR(64) DEFAULT 'P2P_TWO_TOWER',
  individual_prod_score NUMERIC DEFAULT 0,
  recgpt_transition_score NUMERIC DEFAULT 0,
  sequence_role VARCHAR(64) DEFAULT 'DIRECT_MATCH',
  image_url TEXT,
  is_video BOOLEAN DEFAULT FALSE,
  creator_username VARCHAR(100),
  creator_name VARCHAR(255),
  UNIQUE (seed_pin_id, candidate_pin_id)
) WITH (fillfactor = 80);

ALTER TABLE public.candidate_graph_nodes ALTER COLUMN seed_pin_id SET STATISTICS 500;

CREATE INDEX IF NOT EXISTS idx_cgn_candidate_pin
  ON public.candidate_graph_nodes (candidate_pin_id);

CREATE INDEX IF NOT EXISTS idx_cgn_seed_extracted
  ON public.candidate_graph_nodes (seed_pin_id, extracted_at DESC);

CREATE INDEX IF NOT EXISTS idx_cgn_seed_mod20
  ON public.candidate_graph_nodes (((ABS((hashtext((seed_pin_id)::text))::bigint) % (20)::bigint)), seed_pin_id);

CREATE INDEX IF NOT EXISTS idx_cgn_candidate_mod20
  ON public.candidate_graph_nodes (((ABS((hashtext((candidate_pin_id)::text))::bigint) % (20)::bigint)), candidate_pin_id);

-- (26/41) cluster_arbitrage_metrics
CREATE TABLE IF NOT EXISTS public.cluster_arbitrage_metrics (
  id BIGSERIAL PRIMARY KEY,
  seed_pin_id VARCHAR(64) NOT NULL REFERENCES public.cluster_seeds(pin_id) ON DELETE CASCADE,
  total_candidates INTEGER DEFAULT 0,
  recgpt_count INTEGER DEFAULT 0,
  navboost_count INTEGER DEFAULT 0,
  randomwalk_count INTEGER DEFAULT 0,
  two_tower_count INTEGER DEFAULT 0,
  fresh_candidate_count INTEGER DEFAULT 0,
  analyzed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cam_seed
  ON public.cluster_arbitrage_metrics (seed_pin_id, analyzed_at DESC);

-- (27/41) workspace_watchlist
CREATE TABLE IF NOT EXISTS public.workspace_watchlist (
  id BIGSERIAL PRIMARY KEY,
  workspace_id INTEGER NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  entity_type VARCHAR(16) NOT NULL CONSTRAINT chk_ww_entity_type CHECK (entity_type IN ('creator', 'domain', 'pin')),
  entity_key VARCHAR(255) NOT NULL CONSTRAINT chk_ww_entity_key_norm CHECK (entity_key = LOWER(LTRIM(BTRIM(entity_key), '@')) AND entity_key <> ''),
  sweep_mode VARCHAR(32) NOT NULL DEFAULT 'metrics_only' CONSTRAINT chk_ww_sweep_mode CHECK (sweep_mode IN ('metrics_only', 'full_sweep')),
  is_paused BOOLEAN NOT NULL DEFAULT FALSE,
  last_swept_at TIMESTAMPTZ,
  next_sweep_at TIMESTAMPTZ,
  notes TEXT NOT NULL DEFAULT '',
  added_from_folder_id INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workspace_id, entity_type, entity_key),
  CONSTRAINT fk_ww_folder_workspace
    FOREIGN KEY (added_from_folder_id, workspace_id)
    REFERENCES public.keyword_folders (id, workspace_id)
    ON DELETE SET NULL (added_from_folder_id),
  CONSTRAINT chk_ww_valid_creator_handle CHECK (
    entity_type <> 'creator' OR (
      LOWER(BTRIM(entity_key)) !~ '^(preview_|__system_)'
      AND LOWER(BTRIM(entity_key)) ~ '^[a-z0-9][a-z0-9._-]{1,49}$'
      AND LOWER(BTRIM(entity_key)) NOT IN (
        'pin','pins','ideas','idea','search','today','explore','business','settings',
        'login','signup','logout','about','help','topics','categories','blog','shop',
        'shopping','watch','videos','create','convert','source','redirect','offsite',
        'ads','creators','newsroom','policy','legal','insights','trends','developers',
        'press','careers','invite','oauth','resource','v3','api','static','assets',
        'images','cdn','www','preview','user','users','pinner','pinners','account',
        'accounts','profile','profiles','discover','home','saved','created',
        'pinterest','anonymous','community_curator','uploaded','unknown','null','undefined'
      )
    )
  ),
  CONSTRAINT chk_ww_domain_rfc_ext CHECK (
    entity_type <> 'domain' OR (
      entity_key = LOWER(BTRIM(entity_key))
      AND entity_key NOT LIKE 'www.%'
      AND entity_key ~ '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$'
      AND entity_key !~ '^\d{1,3}(?:\.\d{1,3}){3}$'
      AND entity_key !~ '\.(local|test|invalid|localhost)$'
      AND entity_key !~* '(^|\.)(pinterest\.[a-z.]+|pinimg\.[a-z.]+|pin\.it)$'
    )
  )
) WITH (fillfactor = 80);

CREATE INDEX IF NOT EXISTS idx_ww_folder
  ON public.workspace_watchlist (workspace_id, added_from_folder_id)
  WHERE added_from_folder_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_ww_pin_active_mod20
  ON public.workspace_watchlist (((ABS((hashtext((entity_key)::text))::bigint) % (20)::bigint)))
  WHERE entity_type = 'pin' AND is_paused = FALSE;

CREATE INDEX IF NOT EXISTS idx_ww_entity_type_key
  ON public.workspace_watchlist (entity_type, entity_key);

-- (28/41) campaign_tracked_pins
CREATE TABLE IF NOT EXISTS public.campaign_tracked_pins (
  folder_id INTEGER NOT NULL,
  workspace_id INTEGER NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  pin_id VARCHAR(64) NOT NULL CONSTRAINT fk_ctp_pin_id REFERENCES public.universal_master_pins(pin_id) ON DELETE CASCADE,
  source_type VARCHAR(16) NOT NULL CONSTRAINT chk_ctp_source_type CHECK (source_type IN ('search', 'newborn', 'related')),
  source_ref VARCHAR(255) NOT NULL DEFAULT '',
  seed_query TEXT,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (folder_id, pin_id, source_type),
  CONSTRAINT fk_ctp_folder_workspace
    FOREIGN KEY (folder_id, workspace_id)
    REFERENCES public.keyword_folders (id, workspace_id)
    ON DELETE CASCADE
) WITH (fillfactor = 85);

CREATE INDEX IF NOT EXISTS idx_ctp_ws_folder
  ON public.campaign_tracked_pins (workspace_id, folder_id);

CREATE INDEX IF NOT EXISTS idx_ctp_pin_ws
  ON public.campaign_tracked_pins (pin_id, workspace_id);

CREATE INDEX IF NOT EXISTS idx_ctp_active_mod20
  ON public.campaign_tracked_pins (((ABS((hashtext((pin_id)::text))::bigint) % (20)::bigint)))
  WHERE is_active = TRUE;

-- (29/41) campaign_pin_graph_seeds
CREATE TABLE IF NOT EXISTS public.campaign_pin_graph_seeds (
  folder_id INTEGER NOT NULL,
  workspace_id INTEGER NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  seed_pin_id VARCHAR(64) NOT NULL CONSTRAINT fk_cpgs_seed_pin_id REFERENCES public.universal_master_pins(pin_id) ON DELETE CASCADE CONSTRAINT chk_cpgs_seed_pin_id_numeric CHECK (seed_pin_id ~ '^[0-9]{10,30}$'),
  source_type VARCHAR(24) NOT NULL DEFAULT 'manual' CONSTRAINT chk_cpgs_source_type CHECK (source_type IN ('manual', 'trigger', 'newborn', 'search')),
  status VARCHAR(24) NOT NULL DEFAULT 'queued' CONSTRAINT chk_cpgs_status CHECK (status IN ('queued', 'crawled', 'failed')),
  last_crawled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (folder_id, seed_pin_id),
  CONSTRAINT fk_cpgs_folder_workspace
    FOREIGN KEY (folder_id, workspace_id)
    REFERENCES public.keyword_folders (id, workspace_id)
    ON DELETE CASCADE
) WITH (fillfactor = 80);

CREATE INDEX IF NOT EXISTS idx_cpgs_ws_folder
  ON public.campaign_pin_graph_seeds (workspace_id, folder_id);

CREATE INDEX IF NOT EXISTS idx_cpgs_seed_ws
  ON public.campaign_pin_graph_seeds (seed_pin_id, workspace_id);

CREATE INDEX IF NOT EXISTS idx_cpgs_queued_mod20
  ON public.campaign_pin_graph_seeds (((ABS((hashtext((seed_pin_id)::text))::bigint) % (20)::bigint)))
  WHERE status = 'queued';

-- (30/41) campaign_dismissed_pins (composite fk_cdp_folder_workspace only)
CREATE TABLE IF NOT EXISTS public.campaign_dismissed_pins (
  workspace_id INTEGER NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  folder_id INTEGER NOT NULL,
  pin_id VARCHAR(64) NOT NULL CONSTRAINT chk_cdp_pin_id CHECK (pin_id ~ '^[0-9]{10,30}$'),
  dismissed_source VARCHAR(32) NOT NULL DEFAULT 'manual',
  dismissed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, folder_id, pin_id),
  CONSTRAINT fk_cdp_folder_workspace
    FOREIGN KEY (folder_id, workspace_id)
    REFERENCES public.keyword_folders (id, workspace_id)
    ON DELETE CASCADE
) WITH (fillfactor = 80);

CREATE INDEX IF NOT EXISTS idx_cdp_ws_pin
  ON public.campaign_dismissed_pins (workspace_id, pin_id);

-- (31/41) newborn_keyword_clusters
CREATE TABLE IF NOT EXISTS public.newborn_keyword_clusters (
  id BIGSERIAL PRIMARY KEY,
  workspace_id INTEGER NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  folder_id INTEGER,
  seed_keyword TEXT NOT NULL,
  country TEXT NOT NULL DEFAULT 'US',
  l1_interest TEXT NOT NULL DEFAULT 'all',
  include_terms JSONB NOT NULL DEFAULT '[]'::jsonb CONSTRAINT chk_nkc_include_terms_arr CHECK (jsonb_typeof(include_terms) = 'array'),
  exclude_terms JSONB NOT NULL DEFAULT '[]'::jsonb CONSTRAINT chk_nkc_exclude_terms_arr CHECK (jsonb_typeof(exclude_terms) = 'array'),
  idea_page JSONB NOT NULL DEFAULT '{}'::jsonb CONSTRAINT chk_nkc_idea_page_obj CHECK (jsonb_typeof(idea_page) = 'object'),
  discovered_accounts JSONB NOT NULL DEFAULT '[]'::jsonb CONSTRAINT chk_nkc_discovered_accounts_arr CHECK (jsonb_typeof(discovered_accounts) = 'array'),
  keyword_count INTEGER NOT NULL DEFAULT 0,
  enriched_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'ready',
  last_run_id BIGINT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb CONSTRAINT chk_nkc_metadata_obj CHECK (jsonb_typeof(metadata) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_nkc_id_workspace UNIQUE (id, workspace_id),
  CONSTRAINT fk_nkc_folder_workspace
    FOREIGN KEY (folder_id, workspace_id)
    REFERENCES public.keyword_folders (id, workspace_id)
    ON DELETE SET NULL (folder_id)
) WITH (fillfactor = 80);

CREATE INDEX IF NOT EXISTS idx_nkc_workspace
  ON public.newborn_keyword_clusters (workspace_id);

CREATE INDEX IF NOT EXISTS idx_nkc_last_run
  ON public.newborn_keyword_clusters (last_run_id)
  WHERE last_run_id IS NOT NULL;

-- (32/41) newborn_runs
CREATE TABLE IF NOT EXISTS public.newborn_runs (
  id BIGSERIAL PRIMARY KEY,
  workspace_id INTEGER NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  folder_id INTEGER,
  cluster_id BIGINT,
  run_type VARCHAR(32) NOT NULL DEFAULT 'discovery' CONSTRAINT chk_nr_run_type CHECK (run_type IN ('discovery', 'watchlist_poll', 'snowball', 'auto_cycle', 'scheduled_rehunt')),
  status VARCHAR(32) NOT NULL DEFAULT 'running' CONSTRAINT chk_nr_status CHECK (status IN ('queued', 'running', 'completed', 'partial', 'partial_rate_limited', 'cancelled', 'failed', 'waiting_for_serp')),
  execution_mode TEXT NOT NULL DEFAULT 'direct' CONSTRAINT chk_nr_execution_mode CHECK (execution_mode IN ('direct', 'fleet')),
  cookie_mode VARCHAR(32) NOT NULL DEFAULT 'guest_only',
  seed_queries JSONB NOT NULL DEFAULT '[]'::jsonb CONSTRAINT chk_nruns_seed_queries_arr CHECK (jsonb_typeof(seed_queries) = 'array'),
  selected_keywords JSONB NOT NULL DEFAULT '[]'::jsonb CONSTRAINT chk_nruns_selected_keywords_arr CHECK (jsonb_typeof(selected_keywords) = 'array'),
  surfaces_used JSONB NOT NULL DEFAULT '[]'::jsonb CONSTRAINT chk_nruns_surfaces_used_arr CHECK (jsonb_typeof(surfaces_used) = 'array'),
  config_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb CONSTRAINT chk_nruns_config_snapshot_obj CHECK (jsonb_typeof(config_snapshot) = 'object'),
  candidates_discovered INTEGER NOT NULL DEFAULT 0,
  candidates_qualified INTEGER NOT NULL DEFAULT 0,
  golden_pins_count INTEGER NOT NULL DEFAULT 0,
  rookie_creators_count INTEGER NOT NULL DEFAULT 0,
  auto_watchlisted_count INTEGER NOT NULL DEFAULT 0,
  auto_promoted_count INTEGER NOT NULL DEFAULT 0,
  snowball_hops_executed INTEGER NOT NULL DEFAULT 0,
  progress_stage VARCHAR(64) NOT NULL DEFAULT 'queued',
  progress_detail TEXT NOT NULL DEFAULT '',
  progress_pct INTEGER NOT NULL DEFAULT 0,
  error_message TEXT,
  shards_total INTEGER NOT NULL DEFAULT 1,
  shards_completed INTEGER NOT NULL DEFAULT 0,
  shards_failed INTEGER NOT NULL DEFAULT 0,
  github_run_id BIGINT,
  github_run_url TEXT,
  cancel_requested_at TIMESTAMPTZ,
  chained_after_intake_batch_id VARCHAR(96) NULL,
  telemetry JSONB NOT NULL DEFAULT '{}'::jsonb CONSTRAINT chk_nruns_telemetry_obj CHECK (jsonb_typeof(telemetry) = 'object'),
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  CONSTRAINT uq_nruns_id_workspace UNIQUE (id, workspace_id),
  CONSTRAINT chk_nr_completed_shards CHECK (status <> 'completed' OR shards_completed >= GREATEST(shards_total, 1)),
  CONSTRAINT fk_nruns_folder_workspace
    FOREIGN KEY (folder_id, workspace_id)
    REFERENCES public.keyword_folders (id, workspace_id)
    ON DELETE SET NULL (folder_id),
  CONSTRAINT fk_nruns_cluster_workspace
    FOREIGN KEY (cluster_id, workspace_id)
    REFERENCES public.newborn_keyword_clusters (id, workspace_id)
    ON DELETE SET NULL (cluster_id)
) WITH (fillfactor = 80);

CREATE INDEX IF NOT EXISTS idx_nruns_ws_started
  ON public.newborn_runs (workspace_id, started_at DESC);

CREATE INDEX IF NOT EXISTS idx_nruns_ws_folder
  ON public.newborn_runs (workspace_id, folder_id)
  WHERE folder_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_nruns_cluster
  ON public.newborn_runs (cluster_id)
  WHERE cluster_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_newborn_runs_chained_batch
  ON public.newborn_runs (workspace_id, chained_after_intake_batch_id)
  WHERE status = 'waiting_for_serp' AND chained_after_intake_batch_id IS NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'fk_nkc_last_run_workspace'
      AND conrelid = 'public.newborn_keyword_clusters'::regclass
  ) THEN
    ALTER TABLE public.newborn_keyword_clusters
      ADD CONSTRAINT fk_nkc_last_run_workspace
      FOREIGN KEY (last_run_id, workspace_id)
      REFERENCES public.newborn_runs (id, workspace_id)
      ON DELETE SET NULL (last_run_id);
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'fk_kf_source_cluster_ws'
      AND conrelid = 'public.keyword_folders'::regclass
  ) THEN
    ALTER TABLE public.keyword_folders
      ADD CONSTRAINT fk_kf_source_cluster_ws
      FOREIGN KEY (source_cluster_id, workspace_id)
      REFERENCES public.newborn_keyword_clusters (id, workspace_id)
      ON DELETE SET NULL (source_cluster_id);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_kf_source_cluster
  ON public.keyword_folders (workspace_id, source_cluster_id)
  WHERE source_cluster_id IS NOT NULL;

-- (33/41) workspace_newborn_pins (30-column lean workspace overlay; zero index/FK on mutable last_run_id)
CREATE TABLE IF NOT EXISTS public.workspace_newborn_pins (
  workspace_id INTEGER NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  pin_id VARCHAR(64) NOT NULL REFERENCES public.universal_master_pins(pin_id) ON DELETE CASCADE,
  stage VARCHAR(32) NOT NULL DEFAULT 'discovered' CONSTRAINT chk_wnp_stage CHECK (stage IN ('discovered', 'watchlist', 'promoted', 'discarded')),
  qualified BOOLEAN NOT NULL DEFAULT FALSE,
  folder_id INTEGER,
  source_keyword_id INTEGER REFERENCES public.tracked_keywords(id) ON DELETE SET NULL,
  first_run_id BIGINT,
  last_run_id BIGINT,
  first_surface VARCHAR(64) NOT NULL DEFAULT 'pin_serp_capsules',
  discovered_surfaces JSONB NOT NULL DEFAULT '[]'::jsonb CONSTRAINT chk_wnp_discovered_surfaces_arr CHECK (jsonb_typeof(discovered_surfaces) = 'array'),
  seed_query TEXT,
  snowball_parent_pin_id VARCHAR(64),
  snowball_hop INTEGER NOT NULL DEFAULT 0,
  discovery_board_name TEXT,
  discovery_board_url TEXT,
  golden_score DOUBLE PRECISION NOT NULL DEFAULT 0,
  is_golden_pin BOOLEAN NOT NULL DEFAULT FALSE,
  is_rookie_outlier BOOLEAN NOT NULL DEFAULT FALSE,
  outlier_ratio DOUBLE PRECISION,
  consecutive_qualifying_days INTEGER NOT NULL DEFAULT 0,
  last_qualified_date DATE,
  crossover_blueprint JSONB NOT NULL DEFAULT '{}'::jsonb CONSTRAINT chk_wnp_crossover_blueprint_obj CHECK (jsonb_typeof(crossover_blueprint) = 'object'),
  promoted_destinations JSONB NOT NULL DEFAULT '[]'::jsonb CONSTRAINT chk_wnp_promoted_destinations_arr CHECK (jsonb_typeof(promoted_destinations) = 'array'),
  watchlist_added_at TIMESTAMPTZ,
  promoted_at TIMESTAMPTZ,
  last_polled_at TIMESTAMPTZ,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb CONSTRAINT chk_wnp_metadata_obj CHECK (jsonb_typeof(metadata) = 'object'),
  PRIMARY KEY (workspace_id, pin_id),
  CONSTRAINT fk_wnp_folder_ws
    FOREIGN KEY (folder_id, workspace_id)
    REFERENCES public.keyword_folders (id, workspace_id)
    ON DELETE SET NULL (folder_id),
  CONSTRAINT fk_wnp_first_run_ws
    FOREIGN KEY (first_run_id, workspace_id)
    REFERENCES public.newborn_runs (id, workspace_id)
    ON DELETE SET NULL (first_run_id)
) WITH (
  fillfactor = 80,
  autovacuum_vacuum_scale_factor = 0.05,
  autovacuum_analyze_scale_factor = 0.02
);

CREATE INDEX IF NOT EXISTS idx_wnp_pin_id
  ON public.workspace_newborn_pins (pin_id);

CREATE INDEX IF NOT EXISTS idx_wnp_ws_stage_first_seen
  ON public.workspace_newborn_pins (workspace_id, stage, first_seen_at DESC);

CREATE INDEX IF NOT EXISTS idx_wnp_ws_first_run
  ON public.workspace_newborn_pins (first_run_id, workspace_id)
  WHERE first_run_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_wnp_source_kw
  ON public.workspace_newborn_pins (source_keyword_id)
  WHERE source_keyword_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_wnp_active_mod20
  ON public.workspace_newborn_pins (((ABS((hashtext((pin_id)::text))::bigint) % (20)::bigint)))
  WHERE stage IN ('discovered', 'watchlist', 'promoted');

CREATE INDEX IF NOT EXISTS idx_wnp_ws_discarded
  ON public.workspace_newborn_pins (workspace_id, pin_id)
  WHERE stage = 'discarded';

CREATE INDEX IF NOT EXISTS idx_wnp_ws_folder_stage
  ON public.workspace_newborn_pins (workspace_id, folder_id, stage, first_seen_at DESC)
  WHERE folder_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_wnp_ws_source_kw_seen
  ON public.workspace_newborn_pins (workspace_id, source_keyword_id, first_seen_at DESC)
  WHERE source_keyword_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_wnp_ws_seed_query_lower_seen
  ON public.workspace_newborn_pins (workspace_id, LOWER(BTRIM(seed_query)), first_seen_at DESC)
  WHERE seed_query IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_wnp_ws_unfoldered
  ON public.workspace_newborn_pins (workspace_id)
  WHERE folder_id IS NULL AND stage <> 'discarded';

-- (34/41) newborn_run_candidates
CREATE TABLE IF NOT EXISTS public.newborn_run_candidates (
  run_id BIGINT NOT NULL,
  workspace_id INTEGER NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  pin_id VARCHAR(64) NOT NULL,
  seed_query TEXT,
  surface VARCHAR(64),
  surfaces JSONB NOT NULL DEFAULT '[]'::jsonb CONSTRAINT chk_nrc_surfaces_arr CHECK (jsonb_typeof(surfaces) = 'array'),
  matched_queries JSONB NOT NULL DEFAULT '[]'::jsonb CONSTRAINT chk_nrc_matched_queries_arr CHECK (jsonb_typeof(matched_queries) = 'array'),
  qualified_in_run BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (run_id, pin_id),
  CONSTRAINT fk_nrc_run_workspace
    FOREIGN KEY (run_id, workspace_id)
    REFERENCES public.newborn_runs (id, workspace_id)
    ON DELETE CASCADE
) WITH (fillfactor = 85);

CREATE INDEX IF NOT EXISTS idx_nrc_ws_pin_id
  ON public.newborn_run_candidates (workspace_id, pin_id);

CREATE INDEX IF NOT EXISTS idx_nrc_run_qualified
  ON public.newborn_run_candidates (run_id, qualified_in_run);

-- (35/41) keyword_expansions
CREATE TABLE IF NOT EXISTS public.keyword_expansions (
  id BIGSERIAL PRIMARY KEY,
  workspace_id INTEGER NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  folder_id INTEGER,
  cluster_id BIGINT,
  seed_keyword_id INTEGER REFERENCES public.tracked_keywords(id) ON DELETE SET NULL,
  seed_pin_id VARCHAR(64) REFERENCES public.universal_master_pins(pin_id) ON DELETE SET NULL,
  seed_term TEXT NOT NULL,
  expanded_term TEXT NOT NULL,
  display_label TEXT,
  source_type VARCHAR(32) NOT NULL CONSTRAINT chk_ke_source_type CHECK (
    source_type IN (
      'serp_capsule',
      'pin_graph_capsule',
      'seo_related_interest',
      'ideas_pivot',
      'trends_growing',
      'trends_seasonal',
      'trends_monthly',
      'trends_yearly',
      'trends_related',
      'typeahead',
      'zero_query'
    )
  ),
  hop_depth SMALLINT NOT NULL DEFAULT 1 CONSTRAINT chk_ke_hop_depth CHECK (hop_depth BETWEEN 0 AND 2),
  country CHAR(2) NOT NULL DEFAULT 'US',
  l1_interest VARCHAR(128),
  interest_id VARCHAR(64),
  idea_url TEXT,
  search_volume BIGINT,
  has_taxonomy BOOLEAN NOT NULL DEFAULT FALSE,
  weekly_change DOUBLE PRECISION,
  monthly_change DOUBLE PRECISION,
  yearly_change DOUBLE PRECISION,
  predicted_90d_growth DOUBLE PRECISION,
  predicted_peak_date DATE,
  seasonality_score DOUBLE PRECISION,
  expansion_score DOUBLE PRECISION NOT NULL DEFAULT 0,
  dominant_color VARCHAR(32),
  image_url TEXT,
  routing_status VARCHAR(24) NOT NULL DEFAULT 'suggested' CONSTRAINT chk_ke_routing_status CHECK (
    routing_status IN ('suggested', 'queued_newborn', 'tracked_keyword', 'dismissed')
  ),
  tracked_keyword_id INTEGER REFERENCES public.tracked_keywords(id) ON DELETE SET NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb CONSTRAINT chk_ke_metadata_obj CHECK (jsonb_typeof(metadata) = 'object'),
  discovered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workspace_id, seed_term, expanded_term, source_type, country),
  CONSTRAINT fk_ke_folder_ws
    FOREIGN KEY (folder_id, workspace_id)
    REFERENCES public.keyword_folders (id, workspace_id)
    ON DELETE SET NULL (folder_id),
  CONSTRAINT fk_ke_cluster_ws
    FOREIGN KEY (cluster_id, workspace_id)
    REFERENCES public.newborn_keyword_clusters (id, workspace_id)
    ON DELETE SET NULL (cluster_id)
) WITH (fillfactor = 80);

CREATE INDEX IF NOT EXISTS idx_ke_ws_folder_status
  ON public.keyword_expansions (workspace_id, folder_id, routing_status);

CREATE INDEX IF NOT EXISTS idx_ke_ws_seed_term
  ON public.keyword_expansions (workspace_id, LOWER(seed_term));

CREATE INDEX IF NOT EXISTS idx_ke_ws_seed_kw
  ON public.keyword_expansions (seed_keyword_id, workspace_id)
  WHERE seed_keyword_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_ke_ws_seed_pin
  ON public.keyword_expansions (seed_pin_id, workspace_id)
  WHERE seed_pin_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_ke_ws_cluster
  ON public.keyword_expansions (workspace_id, cluster_id)
  WHERE cluster_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_ke_tracked_kw
  ON public.keyword_expansions (tracked_keyword_id)
  WHERE tracked_keyword_id IS NOT NULL;

-- (36/41) trends_cache
CREATE TABLE IF NOT EXISTS public.trends_cache (
  cache_kind VARCHAR(32) NOT NULL CONSTRAINT chk_tc_no_interest_taxonomy CHECK (cache_kind <> 'interest_taxonomy'),
  country CHAR(2) NOT NULL DEFAULT 'US',
  filter_key VARCHAR(255) NOT NULL DEFAULT '',
  payload JSONB NOT NULL DEFAULT '{}'::jsonb CONSTRAINT chk_tc_payload_obj CHECK (jsonb_typeof(payload) = 'object'),
  expires_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (cache_kind, country, filter_key)
) WITH (fillfactor = 80);

CREATE INDEX IF NOT EXISTS idx_tc_expires
  ON public.trends_cache (expires_at);

-- (37/41) pinterest_interest_taxonomy (dedicated compact lossless taxonomy dictionary/cache)
CREATE TABLE IF NOT EXISTS public.pinterest_interest_taxonomy (
  country CHAR(2) NOT NULL DEFAULT 'US',
  slug VARCHAR(255) NOT NULL CONSTRAINT chk_pit_slug_nonempty CHECK (slug = LOWER(BTRIM(slug)) AND slug <> ''),
  mapped BOOLEAN NOT NULL,
  interest_id VARCHAR(64),
  name TEXT,
  url_name TEXT,
  canonical_url TEXT,
  search_volume BIGINT CONSTRAINT chk_pit_search_vol_nonneg CHECK (search_volume IS NULL OR search_volume >= 0),
  has_explicit_volume BOOLEAN NOT NULL DEFAULT FALSE,
  breadcrumbs JSONB NOT NULL DEFAULT '[]'::jsonb CONSTRAINT chk_pit_breadcrumbs_arr CHECK (jsonb_typeof(breadcrumbs) = 'array'),
  related_interests JSONB NOT NULL DEFAULT '[]'::jsonb CONSTRAINT chk_pit_related_arr CHECK (jsonb_typeof(related_interests) = 'array'),
  ideas_pivots JSONB NOT NULL DEFAULT '[]'::jsonb CONSTRAINT chk_pit_pivots_arr CHECK (jsonb_typeof(ideas_pivots) = 'array'),
  expires_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (country, slug),
  CONSTRAINT chk_pit_mapped_id CHECK (
    mapped = FALSE OR (interest_id IS NOT NULL AND interest_id ~ '^[0-9]+$' AND interest_id !~ '^0+$')
  )
) WITH (
  fillfactor = 80,
  autovacuum_vacuum_scale_factor = 0.05,
  autovacuum_analyze_scale_factor = 0.02
);

CREATE INDEX IF NOT EXISTS idx_pit_unmapped_expires
  ON public.pinterest_interest_taxonomy (expires_at)
  WHERE mapped = FALSE;

CREATE INDEX IF NOT EXISTS idx_pit_country_interest_id
  ON public.pinterest_interest_taxonomy (country, interest_id)
  WHERE interest_id IS NOT NULL;

-- (38/41) workspace_creator_tracked_pins (zero index on mutable source_folder_id)
CREATE TABLE IF NOT EXISTS public.workspace_creator_tracked_pins (
  workspace_id INTEGER NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  competitor_id INTEGER NOT NULL REFERENCES public.competitor_profiles(id) ON DELETE CASCADE,
  pin_id VARCHAR(64) NOT NULL REFERENCES public.universal_master_pins(pin_id) ON DELETE CASCADE,
  enrollment_source VARCHAR(24) NOT NULL DEFAULT 'manual_filter' CONSTRAINT chk_wctp_enrollment_source CHECK (enrollment_source IN ('manual_filter', 'auto_serp', 'auto_newborn')),
  source_folder_id INTEGER,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  enrolled_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, competitor_id, pin_id),
  CONSTRAINT fk_wctp_folder_workspace
    FOREIGN KEY (source_folder_id, workspace_id)
    REFERENCES public.keyword_folders (id, workspace_id)
    ON DELETE SET NULL (source_folder_id)
) WITH (
  fillfactor = 80,
  autovacuum_vacuum_scale_factor = 0.05,
  autovacuum_analyze_scale_factor = 0.02
);

CREATE INDEX IF NOT EXISTS idx_wctp_active_mod20
  ON public.workspace_creator_tracked_pins (((ABS((hashtext((pin_id)::text))::bigint) % (20)::bigint)), competitor_id)
  WHERE is_active = TRUE;

CREATE INDEX IF NOT EXISTS idx_wctp_pin_ws
  ON public.workspace_creator_tracked_pins (pin_id, workspace_id);

CREATE INDEX IF NOT EXISTS idx_wctp_competitor_id
  ON public.workspace_creator_tracked_pins (competitor_id);

-- (39/41) keyword_serp_daily_history
CREATE TABLE IF NOT EXISTS public.keyword_serp_daily_history (
  workspace_id INTEGER NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  keyword_id INTEGER NOT NULL REFERENCES public.tracked_keywords(id) ON DELETE CASCADE,
  recorded_date DATE NOT NULL DEFAULT ((NOW() AT TIME ZONE 'UTC')::date),
  entity_key TEXT NOT NULL CONSTRAINT chk_ksdh_entity_key CHECK (
    entity_key ~ '^[0-9]{10,30}$' OR entity_key ~ '^sig:[0-9a-f]{32}$'
  ),
  pin_id VARCHAR(64) CONSTRAINT chk_ksdh_pin_id CHECK (
    pin_id IS NULL OR pin_id ~ '^[0-9]{10,30}$'
  ),
  image_signature VARCHAR(32) CONSTRAINT chk_ksdh_image_sig CHECK (
    image_signature IS NULL OR image_signature ~ '^[0-9a-f]{32}$'
  ),
  auth_rank SMALLINT CONSTRAINT chk_ksdh_auth_rank CHECK (
    auth_rank IS NULL OR auth_rank >= 1
  ),
  guest_rank SMALLINT CONSTRAINT chk_ksdh_guest_rank CHECK (
    guest_rank IS NULL OR guest_rank >= 1
  ),
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, keyword_id, recorded_date, entity_key)
) WITH (fillfactor = 80);

CREATE INDEX IF NOT EXISTS idx_ksdh_ws_pin_date
  ON public.keyword_serp_daily_history (workspace_id, pin_id, recorded_date DESC)
  WHERE pin_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_ksdh_ws_sig_date
  ON public.keyword_serp_daily_history (workspace_id, image_signature, recorded_date DESC)
  WHERE image_signature IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_ksdh_keyword_id
  ON public.keyword_serp_daily_history (keyword_id);

CREATE INDEX IF NOT EXISTS idx_ksdh_pin_null_sig
  ON public.keyword_serp_daily_history (pin_id)
  WHERE image_signature IS NULL AND pin_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_ksdh_sig_entity_key
  ON public.keyword_serp_daily_history (entity_key)
  WHERE entity_key LIKE 'sig:%';

-- (40/41) keyword_popular_pins_history
CREATE TABLE IF NOT EXISTS public.keyword_popular_pins_history (
  keyword_id INTEGER NOT NULL REFERENCES public.tracked_keywords(id) ON DELETE CASCADE,
  country CHAR(2) NOT NULL DEFAULT 'US',
  recorded_date DATE NOT NULL DEFAULT ((NOW() AT TIME ZONE 'UTC')::date),
  slot_rank SMALLINT NOT NULL CONSTRAINT chk_kpph_slot_rank CHECK (slot_rank BETWEEN 1 AND 25),
  image_signature VARCHAR(32) NOT NULL CONSTRAINT chk_kpph_image_sig CHECK (
    image_signature ~ '^[0-9a-f]{32}$'
  ),
  image_url TEXT NOT NULL,
  resolved_pin_id VARCHAR(64) CONSTRAINT chk_kpph_resolved_pin CHECK (
    resolved_pin_id IS NULL OR resolved_pin_id ~ '^[0-9]{10,30}$'
  ),
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (keyword_id, country, recorded_date, slot_rank)
) WITH (fillfactor = 80);

CREATE INDEX IF NOT EXISTS idx_kpph_image_sig_date
  ON public.keyword_popular_pins_history (image_signature, recorded_date DESC);

CREATE INDEX IF NOT EXISTS idx_kpph_resolved_pin_date
  ON public.keyword_popular_pins_history (resolved_pin_id, recorded_date DESC)
  WHERE resolved_pin_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_kpph_sig_unresolved
  ON public.keyword_popular_pins_history (image_signature)
  WHERE resolved_pin_id IS NULL;

-- (41/41) newborn_cluster_keywords (relational SSOT for newborn cluster keywords)
CREATE TABLE IF NOT EXISTS public.newborn_cluster_keywords (
  cluster_id BIGINT NOT NULL,
  workspace_id INTEGER NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  normalized_keyword VARCHAR(255) NOT NULL CONSTRAINT chk_nck_normalized_keyword CHECK (normalized_keyword = LOWER(BTRIM(normalized_keyword)) AND normalized_keyword <> ''),
  keyword VARCHAR(255) NOT NULL CONSTRAINT chk_nck_keyword_nonempty CHECK (BTRIM(keyword) <> ''),
  slug VARCHAR(255),
  interest_id VARCHAR(64),
  idea_url TEXT,
  sources JSONB NOT NULL DEFAULT '[]'::jsonb CONSTRAINT chk_nck_sources_arr CHECK (jsonb_typeof(sources) = 'array'),
  weekly_change DOUBLE PRECISION,
  monthly_change DOUBLE PRECISION,
  yearly_change DOUBLE PRECISION,
  predicted_90d_growth DOUBLE PRECISION,
  predicted_peak_date DATE,
  volume_error BOOLEAN NOT NULL DEFAULT FALSE,
  volume_error_reason VARCHAR(64),
  sort_score DOUBLE PRECISION NOT NULL DEFAULT 0,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb CONSTRAINT chk_nck_metadata_obj CHECK (jsonb_typeof(metadata) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (cluster_id, normalized_keyword),
  CONSTRAINT fk_nck_cluster_ws
    FOREIGN KEY (cluster_id, workspace_id)
    REFERENCES public.newborn_keyword_clusters (id, workspace_id)
    ON DELETE CASCADE
) WITH (fillfactor = 80);

CREATE INDEX IF NOT EXISTS idx_nck_ws_cluster_score
  ON public.newborn_cluster_keywords (workspace_id, cluster_id, sort_score DESC);

CREATE INDEX IF NOT EXISTS idx_nck_cluster_slug
  ON public.newborn_cluster_keywords (cluster_id, slug);
