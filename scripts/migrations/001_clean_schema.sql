-- ============================================================================
-- scripts/migrations/001_clean_schema.sql
-- Version: 001 (clean_schema)
--
-- Canonical Clean-Slate Schema for Pin Arbitrage Engine (PAE)
-- PostgreSQL 16 — 32 Canonical Tables + Transitional Phase-4 Drop Block,
-- 5 Functions, 3 Triggers, Strict Tenant Composite FKs, Strict enc:v1: Cookie
-- Vault, HOT-Safe Secondary Indexes, Zero Legacy Materialized Views.
--
-- Rules:
--   - Strictly LF-only (\n), zero CRLF/CR bytes.
--   - Strictly transactional (managed by scripts/migrate.mjs).
--   - 100% idempotent (IF NOT EXISTS / CREATE OR REPLACE / ON CONFLICT / DO $$)
--     so re-running with --force succeeds cleanly and 2nd pass applies 0.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;

-- ============================================================================
-- 1. CANONICAL FUNCTIONS
-- ============================================================================

CREATE OR REPLACE FUNCTION public.pae_sync_clean_domain()
RETURNS trigger
LANGUAGE plpgsql
AS $_$
DECLARE
  raw_dom text;
  dest_url text;
  dest_host text;
BEGIN
  raw_dom := COALESCE(
    NULLIF(BTRIM(COALESCE(NEW.domain, '')), ''),
    NULLIF(BTRIM(COALESCE(NEW.clean_domain, '')), '')
  );
  dest_url := BTRIM(COALESCE(NEW.destination_url, ''));
  IF dest_url <> '' THEN
    dest_host := SUBSTRING(LOWER(dest_url) FROM '^https?://(?:www\.)?([^/?#:]+)');
  ELSE
    dest_host := NULL;
  END IF;

  IF raw_dom IS NULL OR raw_dom = '' OR (
    LOWER(raw_dom) IN ('uploaded by user', 'uploaded-by-user', 'organic')
    AND dest_host IS NOT NULL
    AND dest_host <> ''
  ) THEN
    raw_dom := COALESCE(dest_host, raw_dom);
  END IF;

  raw_dom := COALESCE(raw_dom, '');
  raw_dom := REGEXP_REPLACE(LOWER(BTRIM(raw_dom)), '^https?://', '');
  raw_dom := REGEXP_REPLACE(raw_dom, '[/?#:].*$', '');
  NEW.clean_domain := NULLIF(REGEXP_REPLACE(raw_dom, '^www\.', ''), '');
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
BEGIN
  NEW.domain := LOWER(REGEXP_REPLACE(REGEXP_REPLACE(BTRIM(NEW.domain), '^https?://', '', 'i'), '^www\.', '', 'i'));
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
-- 2. CANONICAL 32 TABLES
-- ============================================================================

-- (1/32) schema_migrations
CREATE TABLE IF NOT EXISTS public.schema_migrations (
  version VARCHAR(64) PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  checksum VARCHAR(64),
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- (2/32) workspaces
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

-- (3/32) workspace_settings
CREATE TABLE IF NOT EXISTS public.workspace_settings (
  workspace_id INTEGER PRIMARY KEY REFERENCES public.workspaces(id) ON DELETE CASCADE,
  max_pin_age_days INTEGER NOT NULL DEFAULT 30 CHECK (max_pin_age_days BETWEEN 1 AND 3650),
  min_repin_count INTEGER NOT NULL DEFAULT 5 CHECK (min_repin_count >= 0),
  min_save_count INTEGER NOT NULL DEFAULT 5 CHECK (min_save_count >= 0),
  default_serp_top_n INTEGER NOT NULL DEFAULT 20 CONSTRAINT chk_ws_settings_top_n CHECK (default_serp_top_n BETWEEN 5 AND 100),
  execution_mode VARCHAR(16) NOT NULL DEFAULT 'fleet' CONSTRAINT chk_ws_settings_exec_mode CHECK (execution_mode IN ('auto', 'direct', 'fleet')),
  pinterest_cookie_enc TEXT CONSTRAINT chk_ws_settings_cookie_enc_v1 CHECK (pinterest_cookie_enc IS NULL OR pinterest_cookie_enc LIKE 'enc:v1:%'),
  cookie_health VARCHAR(24) NOT NULL DEFAULT 'missing' CONSTRAINT chk_ws_settings_cookie_health CHECK (cookie_health IN ('missing', 'untested', 'valid', 'expired', 'decrypt_failed')),
  cookie_checked_at TIMESTAMPTZ,
  cookie_last_error VARCHAR(128),
  extraction_targets JSONB NOT NULL DEFAULT '{}'::jsonb CONSTRAINT chk_ws_settings_extraction_targets CHECK (jsonb_typeof(extraction_targets) = 'object'),
  pin_graph_rules JSONB NOT NULL DEFAULT '{}'::jsonb CONSTRAINT chk_ws_settings_pin_graph_rules CHECK (jsonb_typeof(pin_graph_rules) = 'object'),
  qualification_rules JSONB NOT NULL DEFAULT '{}'::jsonb CONSTRAINT chk_ws_settings_qualification_rules CHECK (jsonb_typeof(qualification_rules) = 'object'),
  creator_settings JSONB NOT NULL DEFAULT '{}'::jsonb CONSTRAINT chk_ws_settings_creator_settings CHECK (jsonb_typeof(creator_settings) = 'object'),
  keyword_settings JSONB NOT NULL DEFAULT '{}'::jsonb CONSTRAINT chk_ws_settings_keyword_settings CHECK (jsonb_typeof(keyword_settings) = 'object'),
  newborn_settings JSONB NOT NULL DEFAULT '{}'::jsonb CONSTRAINT chk_ws_settings_newborn_settings CHECK (jsonb_typeof(newborn_settings) = 'object'),
  expansion_rules JSONB NOT NULL DEFAULT '{"auto_route_to_newborn":false,"auto_track_keywords":false,"max_hop_depth":2}'::jsonb CONSTRAINT chk_ws_settings_expansion_rules CHECK (jsonb_typeof(expansion_rules) = 'object'),
  rule_profiles JSONB NOT NULL DEFAULT '[]'::jsonb CONSTRAINT chk_ws_settings_rule_profiles CHECK (jsonb_typeof(rule_profiles) = 'array'),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
) WITH (fillfactor = 80);

INSERT INTO public.workspace_settings (workspace_id)
VALUES (1)
ON CONFLICT (workspace_id) DO NOTHING;

-- (4/32) keyword_folders
CREATE TABLE IF NOT EXISTS public.keyword_folders (
  id SERIAL PRIMARY KEY,
  workspace_id INTEGER NOT NULL DEFAULT 1 REFERENCES public.workspaces(id) ON DELETE CASCADE,
  name VARCHAR(255) NOT NULL,
  description TEXT DEFAULT '',
  color VARCHAR(64) DEFAULT '#ec4899',
  icon VARCHAR(64) DEFAULT 'folder',
  project_id VARCHAR(64) DEFAULT 'default',
  serp_top_n INTEGER NOT NULL DEFAULT 20 CONSTRAINT chk_kf_serp_top_n CHECK (serp_top_n BETWEEN 5 AND 100),
  pin_graph_rules JSONB NOT NULL DEFAULT '{}'::jsonb CONSTRAINT chk_kf_pin_graph_rules_obj CHECK (jsonb_typeof(pin_graph_rules) = 'object'),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb CONSTRAINT chk_kf_metadata_obj CHECK (jsonb_typeof(metadata) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_kf_id_workspace UNIQUE (id, workspace_id)
) WITH (fillfactor = 80);

CREATE INDEX IF NOT EXISTS idx_kf_workspace
  ON public.keyword_folders (workspace_id);

-- (5/32) universal_master_pins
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
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb CONSTRAINT chk_ump_meta_obj CHECK (jsonb_typeof(metadata) = 'object')
) WITH (
  fillfactor = 80,
  autovacuum_vacuum_scale_factor = 0.05,
  autovacuum_analyze_scale_factor = 0.02
);

CREATE INDEX IF NOT EXISTS idx_ump_clean_domain
  ON public.universal_master_pins (clean_domain)
  WHERE clean_domain IS NOT NULL AND clean_domain <> '';

CREATE INDEX IF NOT EXISTS idx_ump_unhydrated
  ON public.universal_master_pins (pin_id)
  WHERE is_hydrated = FALSE;

CREATE INDEX IF NOT EXISTS idx_ump_dest_url_prefix
  ON public.universal_master_pins (LEFT(destination_url, 1024) text_pattern_ops)
  WHERE destination_url IS NOT NULL AND destination_url <> '';

CREATE INDEX IF NOT EXISTS idx_ump_dest_url_md5
  ON public.universal_master_pins (md5(destination_url))
  WHERE destination_url IS NOT NULL AND destination_url <> '';

CREATE INDEX IF NOT EXISTS idx_ump_creator_clean
  ON public.universal_master_pins (LOWER(TRIM(BOTH FROM REPLACE((COALESCE(creator_username, ''::character varying))::text, '@'::text, ''::text))));

CREATE INDEX IF NOT EXISTS idx_ump_hashtext_mod20
  ON public.universal_master_pins (((ABS((hashtext((pin_id)::text))::bigint) % (20)::bigint)));

CREATE INDEX IF NOT EXISTS idx_ump_root_pin_id
  ON public.universal_master_pins (root_pin_id)
  WHERE root_pin_id IS NOT NULL;

DROP TRIGGER IF EXISTS trg_ump_sync_clean_domain ON public.universal_master_pins;
CREATE TRIGGER trg_ump_sync_clean_domain
  BEFORE INSERT OR UPDATE OF domain, destination_url, clean_domain
  ON public.universal_master_pins
  FOR EACH ROW EXECUTE FUNCTION public.pae_sync_clean_domain();

-- (6/32) pins_daily_metrics
CREATE TABLE IF NOT EXISTS public.pins_daily_metrics (
  pin_id VARCHAR(64) NOT NULL REFERENCES public.universal_master_pins(pin_id) ON DELETE CASCADE,
  recorded_date DATE NOT NULL DEFAULT ((NOW() AT TIME ZONE 'UTC')::date),
  snapshot_date DATE GENERATED ALWAYS AS (recorded_date) STORED,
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
  ON public.pins_daily_metrics (recorded_date);

-- (7/32) tracked_keywords
CREATE TABLE IF NOT EXISTS public.tracked_keywords (
  id SERIAL PRIMARY KEY,
  keyword VARCHAR(255) NOT NULL UNIQUE,
  canonical_keyword VARCHAR(255) UNIQUE,
  category VARCHAR(100) DEFAULT 'General',
  target_pin_count INTEGER DEFAULT 20,
  refresh_interval_hours INTEGER DEFAULT 24,
  crawl_pages_limit INTEGER DEFAULT 10,
  inspection_mode VARCHAR(64) DEFAULT 'full_catalog',
  last_crawled_at TIMESTAMPTZ,
  top_pin_id VARCHAR(64),
  top_pin_title TEXT,
  top_pin_image TEXT,
  avg_daily_velocity NUMERIC(10,2) DEFAULT 0,
  is_active BOOLEAN DEFAULT TRUE,
  tags TEXT[] DEFAULT '{}'::text[],
  popular_pins JSONB DEFAULT '[]'::jsonb CONSTRAINT chk_tk_popular_pins_arr CHECK (popular_pins IS NULL OR jsonb_typeof(popular_pins) = 'array'),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb CONSTRAINT chk_tk_metadata_obj CHECK (jsonb_typeof(metadata) = 'object'),
  crawl_lease_token UUID,
  crawl_lease_until TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
) WITH (fillfactor = 80);

ALTER TABLE public.tracked_keywords ALTER COLUMN keyword SET STATISTICS 500;

CREATE INDEX IF NOT EXISTS idx_tk_lower_keyword_pattern
  ON public.tracked_keywords (LOWER((keyword)::text) text_pattern_ops);

DROP TRIGGER IF EXISTS trg_tk_sync_canonical_keyword ON public.tracked_keywords;
CREATE TRIGGER trg_tk_sync_canonical_keyword
  BEFORE INSERT OR UPDATE OF keyword, canonical_keyword
  ON public.tracked_keywords
  FOR EACH ROW EXECUTE FUNCTION public.pae_sync_canonical_keyword();

-- (8/32) keyword_folder_items
CREATE TABLE IF NOT EXISTS public.keyword_folder_items (
  id BIGSERIAL PRIMARY KEY,
  folder_id INTEGER NOT NULL,
  workspace_id INTEGER NOT NULL DEFAULT 1 REFERENCES public.workspaces(id) ON DELETE CASCADE,
  keyword_id INTEGER NOT NULL REFERENCES public.tracked_keywords(id) ON DELETE CASCADE,
  serp_top_n INTEGER CONSTRAINT chk_kfi_serp_top_n CHECK (serp_top_n IS NULL OR serp_top_n BETWEEN 5 AND 100),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  category VARCHAR(100),
  notes TEXT DEFAULT '',
  added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb CONSTRAINT chk_kfi_metadata_obj CHECK (jsonb_typeof(metadata) = 'object'),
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

-- (9/32) keyword_serp_positions
CREATE TABLE IF NOT EXISTS public.keyword_serp_positions (
  keyword_id INTEGER NOT NULL REFERENCES public.tracked_keywords(id) ON DELETE CASCADE,
  pin_id VARCHAR(64) NOT NULL REFERENCES public.universal_master_pins(pin_id) ON DELETE CASCADE,
  rank_position INTEGER,
  is_displaced BOOLEAN NOT NULL DEFAULT FALSE,
  last_known_rank INTEGER,
  displaced_date TIMESTAMPTZ,
  vacuum_opportunity_score DOUBLE PRECISION,
  prev_rank_position INTEGER,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  crawled_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (keyword_id, pin_id),
  CONSTRAINT chk_ksp_displaced_rank_null CHECK (is_displaced = FALSE OR rank_position IS NULL),
  CONSTRAINT chk_ksp_requires_rank_or_last_known CHECK (rank_position IS NOT NULL OR last_known_rank IS NOT NULL)
) WITH (
  fillfactor = 80,
  autovacuum_vacuum_scale_factor = 0.05,
  autovacuum_analyze_scale_factor = 0.02
);

CREATE INDEX IF NOT EXISTS idx_ksp_pin_id
  ON public.keyword_serp_positions (pin_id);

CREATE INDEX IF NOT EXISTS idx_ksp_hashtext_mod20
  ON public.keyword_serp_positions (((ABS((hashtext((pin_id)::text))::bigint) % (20)::bigint)), keyword_id);

CREATE INDEX IF NOT EXISTS idx_ksp_keyword_displaced_flag
  ON public.keyword_serp_positions (keyword_id, is_displaced);

-- (10/32) keyword_ignored_pins
CREATE TABLE IF NOT EXISTS public.keyword_ignored_pins (
  workspace_id INTEGER NOT NULL DEFAULT 1 REFERENCES public.workspaces(id) ON DELETE CASCADE,
  keyword_id INTEGER NOT NULL REFERENCES public.tracked_keywords(id) ON DELETE CASCADE,
  pin_id VARCHAR(64) NOT NULL,
  ignored_reason TEXT DEFAULT 'manual_user_deletion',
  ignored_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, keyword_id, pin_id)
) WITH (fillfactor = 80);

CREATE INDEX IF NOT EXISTS idx_kip_keyword_pin
  ON public.keyword_ignored_pins (keyword_id, pin_id);

-- (11/32) competitor_profiles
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
  account_type VARCHAR(32) DEFAULT 'competitor',
  activity_status VARCHAR(64) DEFAULT 'active',
  last_synced_at TIMESTAMPTZ,
  is_active BOOLEAN DEFAULT TRUE,
  tags TEXT[] DEFAULT '{}'::text[],
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb CONSTRAINT chk_cp_metadata_is_object CHECK (jsonb_typeof(metadata) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  tracking_mode VARCHAR(32) DEFAULT 'full',
  custom_label VARCHAR(128) DEFAULT '',
  source_folder_id INTEGER CONSTRAINT fk_cp_source_folder_id REFERENCES public.keyword_folders(id) ON DELETE SET NULL,
  delta_reach_24h BIGINT DEFAULT 0,
  delta_views_24h BIGINT DEFAULT 0,
  delta_pins_24h INTEGER DEFAULT 0,
  delta_boards_24h INTEGER DEFAULT 0,
  pins_delta_7d INTEGER DEFAULT 0,
  boards_delta_7d INTEGER DEFAULT 0
) WITH (fillfactor = 80);

CREATE UNIQUE INDEX IF NOT EXISTS uq_cp_lower_username
  ON public.competitor_profiles (LOWER(username::text));

CREATE INDEX IF NOT EXISTS idx_cp_trgm_username
  ON public.competitor_profiles USING gin (LOWER(username::text) public.gin_trgm_ops);

-- (12/32) competitor_boards
CREATE TABLE IF NOT EXISTS public.competitor_boards (
  id SERIAL PRIMARY KEY,
  competitor_id INTEGER NOT NULL REFERENCES public.competitor_profiles(id) ON DELETE CASCADE,
  board_id VARCHAR(64) NOT NULL,
  name VARCHAR(255) NOT NULL,
  url TEXT,
  pin_count INTEGER DEFAULT 0,
  follower_count INTEGER DEFAULT 0,
  last_pinned_at TIMESTAMPTZ,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb CONSTRAINT chk_cb_metadata_obj CHECK (jsonb_typeof(metadata) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (competitor_id, board_id)
) WITH (fillfactor = 80);

-- (13/32) competitor_board_pins
CREATE TABLE IF NOT EXISTS public.competitor_board_pins (
  competitor_id INTEGER NOT NULL REFERENCES public.competitor_profiles(id) ON DELETE CASCADE,
  board_id VARCHAR(64) NOT NULL DEFAULT '',
  board_slug VARCHAR(64),
  pin_id VARCHAR(64) NOT NULL REFERENCES public.universal_master_pins(pin_id) ON DELETE CASCADE,
  "position" INTEGER,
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

-- (14/32) competitor_history_snapshots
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

-- (15/32) competitor_seed_pins
CREATE TABLE IF NOT EXISTS public.competitor_seed_pins (
  id BIGSERIAL,
  workspace_id INTEGER NOT NULL DEFAULT 1 REFERENCES public.workspaces(id) ON DELETE CASCADE,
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

-- (16/32) folder_competitor_items
CREATE TABLE IF NOT EXISTS public.folder_competitor_items (
  id SERIAL PRIMARY KEY,
  folder_id INTEGER NOT NULL,
  workspace_id INTEGER NOT NULL DEFAULT 1 REFERENCES public.workspaces(id) ON DELETE CASCADE,
  competitor_id INTEGER NOT NULL REFERENCES public.competitor_profiles(id) ON DELETE CASCADE,
  tracking_mode VARCHAR(32) NOT NULL DEFAULT 'full',
  custom_label VARCHAR(128) DEFAULT '',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  source VARCHAR(32) DEFAULT 'manual',
  qualification_rules JSONB NOT NULL DEFAULT '{}'::jsonb CONSTRAINT chk_fci_qualification_rules_obj CHECK (jsonb_typeof(qualification_rules) = 'object'),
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

-- (17/32) folder_pinned_domains
CREATE TABLE IF NOT EXISTS public.folder_pinned_domains (
  id SERIAL PRIMARY KEY,
  folder_id INTEGER NOT NULL,
  workspace_id INTEGER NOT NULL DEFAULT 1 REFERENCES public.workspaces(id) ON DELETE CASCADE,
  domain TEXT NOT NULL,
  notes TEXT DEFAULT '',
  pinned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (folder_id, domain),
  CONSTRAINT fk_fpd_folder_workspace
    FOREIGN KEY (folder_id, workspace_id)
    REFERENCES public.keyword_folders (id, workspace_id)
    ON DELETE CASCADE
) WITH (fillfactor = 80);

CREATE INDEX IF NOT EXISTS idx_fpd_domain
  ON public.folder_pinned_domains (domain);

CREATE INDEX IF NOT EXISTS idx_fpd_ws_domain
  ON public.folder_pinned_domains (workspace_id, domain);

DROP TRIGGER IF EXISTS trg_fpd_normalize_domain ON public.folder_pinned_domains;
CREATE TRIGGER trg_fpd_normalize_domain
  BEFORE INSERT OR UPDATE OF domain
  ON public.folder_pinned_domains
  FOR EACH ROW EXECUTE FUNCTION public.trg_normalize_pinned_domain();

-- (18/32) domain_intelligence_rollup (PK only, zero secondary indexes)
CREATE TABLE IF NOT EXISTS public.domain_intelligence_rollup (
  domain VARCHAR(255) PRIMARY KEY,
  total_pins INTEGER NOT NULL DEFAULT 0,
  unique_urls INTEGER NOT NULL DEFAULT 1,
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
  avg_velocity NUMERIC(10,2) NOT NULL DEFAULT 0,
  pins_per_url NUMERIC(6,2) NOT NULL DEFAULT 1.0,
  accounts_count INTEGER NOT NULL DEFAULT 1,
  sample_accounts JSONB NOT NULL DEFAULT '[]'::jsonb CONSTRAINT chk_dir_sample_accounts_arr CHECK (jsonb_typeof(sample_accounts) = 'array'),
  ad_network VARCHAR(64) DEFAULT 'unchecked',
  ad_manager_domain VARCHAR(255),
  primary_pub_id VARCHAR(128),
  previous_ad_network VARCHAR(64),
  ad_switched_at TIMESTAMPTZ,
  ad_network_history JSONB NOT NULL DEFAULT '[]'::jsonb CONSTRAINT chk_dir_ad_network_history_arr CHECK (jsonb_typeof(ad_network_history) = 'array'),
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
  decay_rate_pct NUMERIC(5,1) NOT NULL DEFAULT 0,
  arbitrage_score NUMERIC(10,2) DEFAULT 0,
  refreshed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
) WITH (
  fillfactor = 80,
  autovacuum_vacuum_scale_factor = 0.05,
  autovacuum_analyze_scale_factor = 0.02
);

-- (19/32) cluster_seeds (PK only, zero secondary indexes)
CREATE TABLE IF NOT EXISTS public.cluster_seeds (
  pin_id VARCHAR(64) PRIMARY KEY,
  label VARCHAR(255),
  is_competitor BOOLEAN DEFAULT FALSE,
  velocity NUMERIC DEFAULT 0,
  last_crawled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  crawl_lease_token UUID,
  crawl_lease_until TIMESTAMPTZ
) WITH (fillfactor = 80);

-- (20/32) candidate_graph_nodes (NO FK to cluster_seeds)
CREATE TABLE IF NOT EXISTS public.candidate_graph_nodes (
  id BIGSERIAL PRIMARY KEY,
  seed_pin_id VARCHAR(64) NOT NULL,
  candidate_pin_id VARCHAR(64) NOT NULL,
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
  age_days NUMERIC DEFAULT 180,
  daily_velocity NUMERIC DEFAULT 0,
  provenance_engine VARCHAR(64) DEFAULT 'P2P_TWO_TOWER',
  individual_prod_score NUMERIC DEFAULT 0,
  recgpt_transition_score NUMERIC DEFAULT 0,
  sequence_role VARCHAR(64) DEFAULT 'DIRECT_MATCH',
  is_recgpt_candidate BOOLEAN DEFAULT FALSE,
  visual_entropy_score NUMERIC DEFAULT 0,
  image_url TEXT,
  is_video BOOLEAN DEFAULT FALSE,
  ingestion_method VARCHAR(64) DEFAULT 'uploaded',
  creator_username VARCHAR(100),
  creator_name VARCHAR(255),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb CONSTRAINT chk_cgn_metadata_obj CHECK (jsonb_typeof(metadata) = 'object'),
  UNIQUE (seed_pin_id, candidate_pin_id)
) WITH (fillfactor = 80);

ALTER TABLE public.candidate_graph_nodes ALTER COLUMN seed_pin_id SET STATISTICS 500;

CREATE INDEX IF NOT EXISTS idx_cgn_candidate_pin
  ON public.candidate_graph_nodes (candidate_pin_id);

-- (21/32) cluster_arbitrage_metrics
CREATE TABLE IF NOT EXISTS public.cluster_arbitrage_metrics (
  id BIGSERIAL PRIMARY KEY,
  seed_pin_id VARCHAR(64) NOT NULL REFERENCES public.cluster_seeds(pin_id) ON DELETE CASCADE,
  total_candidates INTEGER DEFAULT 0,
  recgpt_count INTEGER DEFAULT 0,
  navboost_count INTEGER DEFAULT 0,
  randomwalk_count INTEGER DEFAULT 0,
  two_tower_count INTEGER DEFAULT 0,
  fresh_candidate_count INTEGER DEFAULT 0,
  product_count INTEGER DEFAULT 0,
  commercial_gap_ratio NUMERIC DEFAULT 100,
  winning_color_centroids JSONB DEFAULT '[]'::jsonb CONSTRAINT chk_cam_centroids_arr CHECK (winning_color_centroids IS NULL OR jsonb_typeof(winning_color_centroids) = 'array'),
  high_save_tokens JSONB DEFAULT '[]'::jsonb CONSTRAINT chk_cam_tokens_arr CHECK (high_save_tokens IS NULL OR jsonb_typeof(high_save_tokens) = 'array'),
  utility_snapshot JSONB CONSTRAINT chk_cam_utility_obj CHECK (utility_snapshot IS NULL OR jsonb_typeof(utility_snapshot) = 'object'),
  analyzed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cam_seed
  ON public.cluster_arbitrage_metrics (seed_pin_id, analyzed_at DESC);

-- (22/32) pin_visual_search_cache (NO FK to universal_master_pins)
CREATE TABLE IF NOT EXISTS public.pin_visual_search_cache (
  pin_id VARCHAR(64) PRIMARY KEY CONSTRAINT chk_pvsc_pin_id_numeric CHECK (pin_id ~ '^[0-9]{10,30}$'),
  matches JSONB NOT NULL DEFAULT '[]'::jsonb CONSTRAINT chk_pvsc_matches_arr CHECK (jsonb_typeof(matches) = 'array'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '7 days')
);

CREATE INDEX IF NOT EXISTS idx_pvsc_expires
  ON public.pin_visual_search_cache (expires_at);

-- (23/32) workspace_watchlist
CREATE TABLE IF NOT EXISTS public.workspace_watchlist (
  id BIGSERIAL PRIMARY KEY,
  workspace_id INTEGER NOT NULL DEFAULT 1 REFERENCES public.workspaces(id) ON DELETE CASCADE,
  entity_type VARCHAR(16) NOT NULL CONSTRAINT chk_ww_entity_type CHECK (entity_type IN ('creator', 'domain', 'pin')),
  entity_key VARCHAR(255) NOT NULL,
  creator_tracking_mode VARCHAR(32) NOT NULL DEFAULT 'metrics_only' CONSTRAINT chk_ww_creator_mode CHECK (creator_tracking_mode IN ('metrics_only', 'metrics_full_catalog')),
  notes TEXT NOT NULL DEFAULT '',
  added_from_folder_id INTEGER,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb CONSTRAINT chk_ww_metadata_obj CHECK (jsonb_typeof(metadata) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workspace_id, entity_type, entity_key),
  CONSTRAINT fk_ww_folder_workspace
    FOREIGN KEY (added_from_folder_id, workspace_id)
    REFERENCES public.keyword_folders (id, workspace_id)
    ON DELETE SET NULL (added_from_folder_id)
) WITH (fillfactor = 80);

CREATE INDEX IF NOT EXISTS idx_ww_folder
  ON public.workspace_watchlist (workspace_id, added_from_folder_id)
  WHERE added_from_folder_id IS NOT NULL;

-- (24/32) campaign_tracked_pins
CREATE TABLE IF NOT EXISTS public.campaign_tracked_pins (
  folder_id INTEGER NOT NULL,
  workspace_id INTEGER NOT NULL DEFAULT 1 REFERENCES public.workspaces(id) ON DELETE CASCADE,
  pin_id VARCHAR(64) NOT NULL CONSTRAINT fk_ctp_pin_id REFERENCES public.universal_master_pins(pin_id) ON DELETE CASCADE,
  source_type VARCHAR(16) NOT NULL CONSTRAINT chk_ctp_source_type CHECK (source_type IN ('search', 'newborn', 'creator', 'related')),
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

CREATE INDEX IF NOT EXISTS idx_ctp_active_pin
  ON public.campaign_tracked_pins (pin_id)
  WHERE is_active = TRUE;

CREATE INDEX IF NOT EXISTS idx_ctp_active_mod20
  ON public.campaign_tracked_pins (((ABS((hashtext((pin_id)::text))::bigint) % (20)::bigint)))
  WHERE is_active = TRUE;

-- (25/32) campaign_pin_graph_seeds
CREATE TABLE IF NOT EXISTS public.campaign_pin_graph_seeds (
  folder_id INTEGER NOT NULL,
  workspace_id INTEGER NOT NULL DEFAULT 1 REFERENCES public.workspaces(id) ON DELETE CASCADE,
  seed_pin_id VARCHAR(64) NOT NULL CONSTRAINT fk_cpgs_seed_pin_id REFERENCES public.universal_master_pins(pin_id) ON DELETE CASCADE,
  label VARCHAR(255),
  is_competitor BOOLEAN NOT NULL DEFAULT FALSE,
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

CREATE INDEX IF NOT EXISTS idx_cpgs_ws_seed
  ON public.campaign_pin_graph_seeds (workspace_id, seed_pin_id);

-- (26/32) newborn_rule_profiles
CREATE TABLE IF NOT EXISTS public.newborn_rule_profiles (
  id SERIAL PRIMARY KEY,
  workspace_id INTEGER NOT NULL DEFAULT 1 REFERENCES public.workspaces(id) ON DELETE CASCADE,
  slug VARCHAR(128) NOT NULL,
  name VARCHAR(255) NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  is_default BOOLEAN NOT NULL DEFAULT FALSE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  folder_id INTEGER,
  surfaces_config JSONB NOT NULL DEFAULT '{}'::jsonb CONSTRAINT chk_nrp_surfaces_obj CHECK (jsonb_typeof(surfaces_config) = 'object'),
  qualification_config JSONB NOT NULL DEFAULT '{}'::jsonb CONSTRAINT chk_nrp_qualification_obj CHECK (jsonb_typeof(qualification_config) = 'object'),
  automation_config JSONB NOT NULL DEFAULT '{}'::jsonb CONSTRAINT chk_nrp_automation_obj CHECK (jsonb_typeof(automation_config) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_nrp_id_workspace UNIQUE (id, workspace_id),
  CONSTRAINT uq_nrp_workspace_slug UNIQUE (workspace_id, slug),
  CONSTRAINT fk_nrp_folder_workspace
    FOREIGN KEY (folder_id, workspace_id)
    REFERENCES public.keyword_folders (id, workspace_id)
    ON DELETE SET NULL (folder_id)
) WITH (fillfactor = 80);

CREATE INDEX IF NOT EXISTS idx_nrp_ws_folder
  ON public.newborn_rule_profiles (workspace_id, folder_id)
  WHERE folder_id IS NOT NULL;

INSERT INTO public.newborn_rule_profiles (
  workspace_id, slug, name, description, is_default, is_active,
  surfaces_config, qualification_config, automation_config
)
VALUES
  (
    1,
    'default-golden-breakout',
    'Default Golden Breakout',
    'Deep-scroll 30-day Golden Pin Hunter gated by verified root age and Re-pins >= 20 (Saves optional).',
    TRUE,
    TRUE,
    '{}'::jsonb,
    '{"age_window_preset": "30d", "max_age_days": 30, "min_repin_count": 20, "min_save_count": 0, "min_repin_per_day": 0, "min_save_per_day": 0}'::jsonb,
    '{}'::jsonb
  ),
  (
    1,
    'ultra-fresh-7d-rockets',
    'Ultra-Fresh 7d Rockets',
    'Ultra-fresh 7-day Golden Pin Hunter gated by verified root age <= 7d and Re-pins >= 20.',
    FALSE,
    TRUE,
    '{"snowball": {"enabled": true, "max_hops": 2, "seed_cap": 15}}'::jsonb,
    '{"age_window_preset": "7d", "max_age_days": 7, "min_repin_count": 20, "min_save_count": 0, "min_repin_per_day": 0, "min_save_per_day": 0, "max_creator_followers": 10000}'::jsonb,
    '{}'::jsonb
  ),
  (
    1,
    'linkless-arbitrage-vacuum',
    'Linkless Arbitrage Vacuum',
    'Targets viral unlinked uploads (SHARE_EXTENSION_IOS, SHARE_EXTENSION_ANDROID, UPLOADED) with zero external article competition.',
    FALSE,
    TRUE,
    '{}'::jsonb,
    '{"age_window_preset": "30d", "max_age_days": 30, "linkless_vacuum": {"mode": "only", "linkless_vacuum_only": true, "score_boost": 20}, "provenance": {"allowed_sources": ["SHARE_EXTENSION_IOS", "SHARE_EXTENSION_ANDROID", "UPLOADED"], "ai_disclosure_policy": "exclude"}}'::jsonb,
    '{}'::jsonb
  )
ON CONFLICT (workspace_id, slug) DO NOTHING;

-- (27/32) newborn_keyword_clusters
CREATE TABLE IF NOT EXISTS public.newborn_keyword_clusters (
  id BIGSERIAL PRIMARY KEY,
  workspace_id INTEGER NOT NULL DEFAULT 1 REFERENCES public.workspaces(id) ON DELETE CASCADE,
  folder_id INTEGER,
  seed_keyword TEXT NOT NULL,
  country TEXT NOT NULL DEFAULT 'US',
  l1_interest TEXT NOT NULL DEFAULT 'all',
  include_terms JSONB NOT NULL DEFAULT '[]'::jsonb CONSTRAINT chk_nkc_include_terms_arr CHECK (jsonb_typeof(include_terms) = 'array'),
  exclude_terms JSONB NOT NULL DEFAULT '[]'::jsonb CONSTRAINT chk_nkc_exclude_terms_arr CHECK (jsonb_typeof(exclude_terms) = 'array'),
  idea_page JSONB NOT NULL DEFAULT '{}'::jsonb CONSTRAINT chk_nkc_idea_page_obj CHECK (jsonb_typeof(idea_page) = 'object'),
  keywords JSONB NOT NULL DEFAULT '[]'::jsonb CONSTRAINT chk_nkc_keywords_arr CHECK (jsonb_typeof(keywords) = 'array'),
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

CREATE INDEX IF NOT EXISTS idx_nkc_ws_folder
  ON public.newborn_keyword_clusters (workspace_id, folder_id)
  WHERE folder_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_nkc_last_run
  ON public.newborn_keyword_clusters (last_run_id)
  WHERE last_run_id IS NOT NULL;

-- (28/32) newborn_runs
CREATE TABLE IF NOT EXISTS public.newborn_runs (
  id BIGSERIAL PRIMARY KEY,
  workspace_id INTEGER NOT NULL DEFAULT 1 REFERENCES public.workspaces(id) ON DELETE CASCADE,
  folder_id INTEGER,
  cluster_id BIGINT,
  profile_id INTEGER,
  run_type VARCHAR(32) NOT NULL DEFAULT 'discovery' CONSTRAINT chk_nr_run_type CHECK (run_type IN ('discovery', 'watchlist_poll', 'snowball', 'auto_cycle')),
  status VARCHAR(32) NOT NULL DEFAULT 'running' CONSTRAINT chk_nr_status CHECK (status IN ('queued', 'running', 'completed', 'partial', 'partial_rate_limited', 'cancelled', 'failed')),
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
  telemetry JSONB NOT NULL DEFAULT '{}'::jsonb CONSTRAINT chk_nruns_telemetry_obj CHECK (jsonb_typeof(telemetry) = 'object'),
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  CONSTRAINT uq_nruns_id_workspace UNIQUE (id, workspace_id),
  CONSTRAINT fk_nruns_folder_workspace
    FOREIGN KEY (folder_id, workspace_id)
    REFERENCES public.keyword_folders (id, workspace_id)
    ON DELETE SET NULL (folder_id),
  CONSTRAINT fk_nruns_cluster_workspace
    FOREIGN KEY (cluster_id, workspace_id)
    REFERENCES public.newborn_keyword_clusters (id, workspace_id)
    ON DELETE SET NULL (cluster_id),
  CONSTRAINT fk_nruns_profile_workspace
    FOREIGN KEY (profile_id, workspace_id)
    REFERENCES public.newborn_rule_profiles (id, workspace_id)
    ON DELETE SET NULL (profile_id)
) WITH (fillfactor = 80);

CREATE INDEX IF NOT EXISTS idx_nruns_ws_started
  ON public.newborn_runs (workspace_id, started_at DESC);

CREATE INDEX IF NOT EXISTS idx_nruns_ws_folder
  ON public.newborn_runs (workspace_id, folder_id)
  WHERE folder_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_nruns_cluster
  ON public.newborn_runs (cluster_id)
  WHERE cluster_id IS NOT NULL;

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

-- (29/32) workspace_newborn_pins (31-column lean workspace overlay on universal_master_pins)
CREATE TABLE IF NOT EXISTS public.workspace_newborn_pins (
  workspace_id INTEGER NOT NULL DEFAULT 1 REFERENCES public.workspaces(id) ON DELETE CASCADE,
  pin_id VARCHAR(64) NOT NULL REFERENCES public.universal_master_pins(pin_id) ON DELETE CASCADE,
  stage VARCHAR(32) NOT NULL DEFAULT 'discovered' CONSTRAINT chk_wnp_stage CHECK (stage IN ('discovered', 'watchlist', 'promoted', 'discarded')),
  qualified BOOLEAN NOT NULL DEFAULT FALSE,
  folder_id INTEGER,
  source_keyword_id INTEGER REFERENCES public.tracked_keywords(id) ON DELETE SET NULL,
  profile_id INTEGER,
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
  CONSTRAINT fk_wnp_profile_ws
    FOREIGN KEY (profile_id, workspace_id)
    REFERENCES public.newborn_rule_profiles (id, workspace_id)
    ON DELETE SET NULL (profile_id),
  CONSTRAINT fk_wnp_first_run_ws
    FOREIGN KEY (first_run_id, workspace_id)
    REFERENCES public.newborn_runs (id, workspace_id)
    ON DELETE SET NULL (first_run_id),
  CONSTRAINT fk_wnp_last_run_ws
    FOREIGN KEY (last_run_id, workspace_id)
    REFERENCES public.newborn_runs (id, workspace_id)
    ON DELETE SET NULL (last_run_id)
) WITH (
  fillfactor = 80,
  autovacuum_vacuum_scale_factor = 0.05,
  autovacuum_analyze_scale_factor = 0.02
);

CREATE INDEX IF NOT EXISTS idx_wnp_pin_id
  ON public.workspace_newborn_pins (pin_id);

CREATE INDEX IF NOT EXISTS idx_wnp_ws_stage_first_seen
  ON public.workspace_newborn_pins (workspace_id, stage, first_seen_at DESC);

CREATE INDEX IF NOT EXISTS idx_wnp_ws_folder
  ON public.workspace_newborn_pins (workspace_id, folder_id)
  WHERE folder_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_wnp_first_run
  ON public.workspace_newborn_pins (first_run_id)
  WHERE first_run_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_wnp_source_kw
  ON public.workspace_newborn_pins (source_keyword_id)
  WHERE source_keyword_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_wnp_active_mod20
  ON public.workspace_newborn_pins (((ABS((hashtext((pin_id)::text))::bigint) % (20)::bigint)))
  WHERE stage IN ('watchlist', 'promoted');

-- (30/32) newborn_run_candidates (no FK to workspace_newborn_pins during Phase 1-3 transition)
CREATE TABLE IF NOT EXISTS public.newborn_run_candidates (
  run_id BIGINT NOT NULL,
  workspace_id INTEGER NOT NULL DEFAULT 1 REFERENCES public.workspaces(id) ON DELETE CASCADE,
  pin_id VARCHAR(64) NOT NULL,
  seed_query TEXT,
  surface VARCHAR(64),
  surfaces JSONB NOT NULL DEFAULT '[]'::jsonb CONSTRAINT chk_nrc_surfaces_arr CHECK (jsonb_typeof(surfaces) = 'array'),
  matched_queries JSONB NOT NULL DEFAULT '[]'::jsonb CONSTRAINT chk_nrc_matched_queries_arr CHECK (jsonb_typeof(matched_queries) = 'array'),
  qualified_in_run BOOLEAN NOT NULL DEFAULT TRUE,
  golden_score_in_run DOUBLE PRECISION NOT NULL DEFAULT 0,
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

-- (31/32) keyword_expansions
CREATE TABLE IF NOT EXISTS public.keyword_expansions (
  id BIGSERIAL PRIMARY KEY,
  workspace_id INTEGER NOT NULL DEFAULT 1 REFERENCES public.workspaces(id) ON DELETE CASCADE,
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
  ON public.keyword_expansions (workspace_id, seed_keyword_id)
  WHERE seed_keyword_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_ke_ws_seed_pin
  ON public.keyword_expansions (workspace_id, seed_pin_id)
  WHERE seed_pin_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_ke_ws_cluster
  ON public.keyword_expansions (workspace_id, cluster_id)
  WHERE cluster_id IS NOT NULL;

-- (32/32) trends_cache
CREATE TABLE IF NOT EXISTS public.trends_cache (
  cache_kind VARCHAR(32) NOT NULL,
  country CHAR(2) NOT NULL DEFAULT 'US',
  filter_key VARCHAR(255) NOT NULL DEFAULT '',
  payload JSONB NOT NULL DEFAULT '{}'::jsonb CONSTRAINT chk_tc_payload_obj CHECK (jsonb_typeof(payload) = 'object'),
  expires_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (cache_kind, country, filter_key)
) WITH (fillfactor = 80);

CREATE INDEX IF NOT EXISTS idx_tc_expires
  ON public.trends_cache (expires_at);

-- ============================================================================
-- 3. TOPIC CLUSTERS QUERY FUNCTION
-- ============================================================================

CREATE OR REPLACE FUNCTION public.pa_topic_clusters_page(
  p_min_pins integer DEFAULT 1,
  p_search text DEFAULT NULL::text,
  p_limit integer DEFAULT 50,
  p_offset integer DEFAULT 0,
  p_account text DEFAULT NULL::text
)
RETURNS TABLE(
  topic_name text,
  pins_count bigint,
  total_saves numeric,
  avg_saves bigint,
  avg_velocity numeric
)
LANGUAGE plpgsql
AS $$
DECLARE
  v_clean_account TEXT;
  v_escaped_search TEXT;
BEGIN
  v_clean_account := NULLIF(LOWER(TRIM(REPLACE(COALESCE(p_account, ''), '@', ''))), '');
  v_escaped_search := CASE
    WHEN p_search IS NULL OR BTRIM(p_search) = '' THEN NULL
    ELSE REPLACE(REPLACE(REPLACE(BTRIM(p_search), '\', '\\'), '%', '\%'), '_', '\_')
  END;

  RETURN QUERY
  WITH extracted AS (
    SELECT
      CASE
        WHEN jsonb_typeof(ann) = 'object' THEN trim(ann->>'name')
        WHEN jsonb_typeof(ann) = 'string' THEN trim(ann #>> '{}')
        ELSE NULL
      END AS raw_topic,
      ump.pin_id,
      COALESCE(ump.save_count, 0) AS saves,
      ump.daily_save_velocity AS velocity
    FROM public.universal_master_pins ump,
    LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(ump.visual_annotations) = 'array' THEN ump.visual_annotations ELSE '[]'::jsonb END
    ) AS ann
    WHERE (
        (jsonb_typeof(ann) = 'object' AND ann->>'name' IS NOT NULL AND trim(ann->>'name') <> '')
        OR
        (jsonb_typeof(ann) = 'string' AND trim(ann #>> '{}') <> '')
      )
      AND (v_clean_account IS NULL OR LOWER(TRIM(REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = v_clean_account)
  ),
  deduped AS (
    SELECT DISTINCT ON (e.pin_id, LOWER(e.raw_topic))
      LOWER(e.raw_topic) AS norm_topic,
      e.raw_topic,
      e.pin_id,
      e.saves,
      e.velocity
    FROM extracted e
    ORDER BY e.pin_id, LOWER(e.raw_topic), e.raw_topic
  ),
  aggregated AS (
    SELECT
      MIN(d.raw_topic) AS t_name,
      COUNT(d.pin_id)::BIGINT AS p_count,
      COALESCE(SUM(d.saves), 0)::NUMERIC AS s_saves,
      CASE WHEN COUNT(d.pin_id) > 0 THEN (COALESCE(SUM(d.saves), 0) / COUNT(d.pin_id))::BIGINT ELSE 0::BIGINT END AS a_saves,
      COALESCE(ROUND(AVG(d.velocity)::numeric, 2), 0::numeric) AS a_velocity
    FROM deduped d
    WHERE (v_escaped_search IS NULL OR d.raw_topic ILIKE '%' || v_escaped_search || '%' ESCAPE '\')
    GROUP BY d.norm_topic
    HAVING COUNT(d.pin_id) >= COALESCE(p_min_pins, 1)
  )
  SELECT
    a.t_name AS topic_name,
    a.p_count AS pins_count,
    a.s_saves AS total_saves,
    a.a_saves AS avg_saves,
    a.a_velocity AS avg_velocity
  FROM aggregated a
  ORDER BY a.s_saves DESC
  LIMIT COALESCE(p_limit, 50)
  OFFSET COALESCE(p_offset, 0);
END;
$$;

-- === TRANSITIONAL PHASE-4 DROP BLOCK (START) ===

CREATE TABLE IF NOT EXISTS public.app_settings (
  key VARCHAR(128) PRIMARY KEY,
  value JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
) WITH (fillfactor = 70);

CREATE TABLE IF NOT EXISTS public.newborn_candidates (
  workspace_id INTEGER NOT NULL DEFAULT 1 REFERENCES public.workspaces(id) ON DELETE CASCADE,
  pin_id VARCHAR(64) NOT NULL,
  stage VARCHAR(32) NOT NULL DEFAULT 'discovered',
  first_surface VARCHAR(64) NOT NULL DEFAULT 'pin_serp_capsules',
  discovered_surfaces JSONB NOT NULL DEFAULT '[]'::jsonb,
  seed_query TEXT,
  snowball_parent_pin_id VARCHAR(64),
  snowball_hop INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  alt_text TEXT NOT NULL DEFAULT '',
  image_url TEXT,
  image_signature VARCHAR(128),
  dominant_color VARCHAR(32),
  destination_url TEXT,
  clean_domain VARCHAR(255),
  is_linkless BOOLEAN NOT NULL DEFAULT FALSE,
  pinner_username VARCHAR(128),
  pinner_full_name VARCHAR(255),
  pinner_followers INTEGER,
  origin_creator_username VARCHAR(128),
  origin_creator_full_name VARCHAR(255),
  origin_creator_followers INTEGER,
  effective_creator_username VARCHAR(128),
  effective_creator_followers INTEGER,
  creator_monthly_reach BIGINT,
  creator_profile_views BIGINT,
  creator_pin_count INTEGER,
  is_repin BOOLEAN NOT NULL DEFAULT FALSE,
  board_id VARCHAR(64),
  board_name TEXT,
  board_url TEXT,
  board_order_modified_at TIMESTAMPTZ,
  discovery_board_name TEXT,
  discovery_board_url TEXT,
  pin_board_name TEXT,
  pin_board_url TEXT,
  upload_provenance VARCHAR(64) NOT NULL DEFAULT 'UNKNOWN',
  raw_creation_method TEXT,
  has_ai_disclosure BOOLEAN NOT NULL DEFAULT FALSE,
  is_video BOOLEAN NOT NULL DEFAULT FALSE,
  is_carousel BOOLEAN NOT NULL DEFAULT FALSE,
  is_product BOOLEAN NOT NULL DEFAULT FALSE,
  created_at_pinterest TIMESTAMPTZ,
  age_days DOUBLE PRECISION,
  save_count BIGINT,
  repin_count BIGINT,
  comment_count INTEGER,
  share_count INTEGER,
  reaction_count INTEGER,
  is_hydrated BOOLEAN NOT NULL DEFAULT FALSE,
  repin_per_day DOUBLE PRECISION,
  save_per_day DOUBLE PRECISION,
  daily_repin_delta DOUBLE PRECISION,
  daily_save_delta DOUBLE PRECISION,
  golden_score DOUBLE PRECISION NOT NULL DEFAULT 0,
  is_golden_pin BOOLEAN NOT NULL DEFAULT FALSE,
  is_rookie_outlier BOOLEAN NOT NULL DEFAULT FALSE,
  outlier_ratio DOUBLE PRECISION,
  visual_annotations JSONB NOT NULL DEFAULT '[]'::jsonb,
  guided_capsules JSONB NOT NULL DEFAULT '[]'::jsonb,
  crossover_blueprint JSONB NOT NULL DEFAULT '{}'::jsonb,
  consecutive_qualifying_days INTEGER NOT NULL DEFAULT 0,
  last_qualified_date DATE,
  watchlist_added_at TIMESTAMPTZ,
  last_polled_at TIMESTAMPTZ,
  promoted_at TIMESTAMPTZ,
  promoted_destinations JSONB NOT NULL DEFAULT '[]'::jsonb,
  profile_id INTEGER REFERENCES public.newborn_rule_profiles(id) ON DELETE SET NULL,
  qualified BOOLEAN NOT NULL DEFAULT FALSE,
  first_run_id BIGINT,
  last_run_id BIGINT,
  folder_id INTEGER,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, pin_id),
  CONSTRAINT chk_nc_stage CHECK (stage IN ('discovered', 'watchlist', 'promoted', 'discarded')),
  CONSTRAINT fk_nc_folder_workspace
    FOREIGN KEY (folder_id, workspace_id)
    REFERENCES public.keyword_folders (id, workspace_id)
    ON DELETE SET NULL (folder_id),
  CONSTRAINT fk_nc_first_run_workspace
    FOREIGN KEY (first_run_id, workspace_id)
    REFERENCES public.newborn_runs (id, workspace_id)
    ON DELETE SET NULL (first_run_id),
  CONSTRAINT fk_nc_last_run_workspace
    FOREIGN KEY (last_run_id, workspace_id)
    REFERENCES public.newborn_runs (id, workspace_id)
    ON DELETE SET NULL (last_run_id)
) WITH (
  fillfactor = 80,
  autovacuum_vacuum_scale_factor = 0.05,
  autovacuum_analyze_scale_factor = 0.02
);

CREATE INDEX IF NOT EXISTS idx_nc_ws_stage_first_seen
  ON public.newborn_candidates (workspace_id, stage, first_seen_at DESC);

CREATE INDEX IF NOT EXISTS idx_nc_ws_folder_id
  ON public.newborn_candidates (workspace_id, folder_id)
  WHERE folder_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_nc_pin_id
  ON public.newborn_candidates (pin_id);

CREATE INDEX IF NOT EXISTS idx_nc_visual_annotations_tags_gin
  ON public.newborn_candidates
  USING GIN (public.pae_extract_annotation_tags(visual_annotations));

CREATE TABLE IF NOT EXISTS public.newborn_rookie_accounts (
  workspace_id INTEGER NOT NULL DEFAULT 1 REFERENCES public.workspaces(id) ON DELETE CASCADE,
  username VARCHAR(128) NOT NULL,
  stage VARCHAR(32) NOT NULL DEFAULT 'discovered',
  display_name VARCHAR(255),
  avatar_url TEXT,
  website_url TEXT,
  clean_domain VARCHAR(255),
  follower_count INTEGER,
  monthly_reach BIGINT,
  profile_views BIGINT,
  pin_count INTEGER,
  board_count INTEGER,
  account_created_at TIMESTAMPTZ,
  rookie_score DOUBLE PRECISION NOT NULL DEFAULT 0,
  outlier_multiplier DOUBLE PRECISION,
  golden_pins_count INTEGER NOT NULL DEFAULT 0,
  sample_pin_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  top_annotations JSONB NOT NULL DEFAULT '[]'::jsonb,
  consecutive_qualifying_days INTEGER NOT NULL DEFAULT 0,
  last_qualified_date DATE,
  promoted_competitor_id INTEGER REFERENCES public.competitor_profiles(id) ON DELETE SET NULL,
  promoted_at TIMESTAMPTZ,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_polled_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, username),
  CONSTRAINT chk_nra_stage CHECK (stage IN ('discovered', 'watchlist', 'promoted', 'discarded'))
) WITH (fillfactor = 80);

CREATE INDEX IF NOT EXISTS idx_nra_ws_stage_first_seen
  ON public.newborn_rookie_accounts (workspace_id, stage, first_seen_at DESC);

CREATE TABLE IF NOT EXISTS public.keyword_guided_capsules (
  id BIGSERIAL PRIMARY KEY,
  keyword_id INTEGER NOT NULL REFERENCES public.tracked_keywords(id) ON DELETE CASCADE,
  term TEXT NOT NULL,
  display_label TEXT NOT NULL,
  score NUMERIC(12,4) DEFAULT 0.0,
  dominant_color VARCHAR(64),
  display_order INTEGER DEFAULT 0,
  discovered_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (keyword_id, term)
) WITH (
  autovacuum_vacuum_scale_factor = 0.05,
  autovacuum_analyze_scale_factor = 0.05
);

CREATE INDEX IF NOT EXISTS idx_kw_guided_capsules_kw
  ON public.keyword_guided_capsules (keyword_id, display_order);

CREATE INDEX IF NOT EXISTS idx_kw_guided_capsules_score
  ON public.keyword_guided_capsules (keyword_id, score DESC);

CREATE TABLE IF NOT EXISTS public.seed_guided_search_capsules (
  id BIGSERIAL PRIMARY KEY,
  seed_pin_id VARCHAR(64) NOT NULL REFERENCES public.cluster_seeds(pin_id) ON DELETE CASCADE,
  capsule_title TEXT,
  capsule_type VARCHAR(64) DEFAULT 'guided_search',
  query_param TEXT,
  display_order INTEGER DEFAULT 0,
  extracted_at TIMESTAMPTZ DEFAULT NOW(),
  query_term TEXT,
  normalized_query TEXT,
  image_url TEXT,
  search_url TEXT,
  node_id TEXT,
  discovered_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (seed_pin_id, capsule_title)
);

CREATE INDEX IF NOT EXISTS idx_capsules_seed_discovered
  ON public.seed_guided_search_capsules (seed_pin_id, discovered_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS uq_seed_capsules_norm
  ON public.seed_guided_search_capsules (seed_pin_id, normalized_query);

-- === TRANSITIONAL PHASE-4 DROP BLOCK (END) ===
