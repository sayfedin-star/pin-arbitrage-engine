-- ============================================================================
-- scripts/migrations/013_pg16_storage_toast_and_hot_indexes.sql
-- Version: 013 (pg16_storage_toast_and_hot_indexes)
--
-- Canonical V6 PR-05 PG16 Storage Hygiene, TOAST Autovacuum, Materialized
-- Lookup Columns & Hot-Query Covering/Partial Indexes:
--   - Drops 7 redundant / non-selective / expression indexes:
--       * idx_pit_country_interest_id, idx_kpph_recorded_date_brin,
--         idx_ksdh_recorded_date_brin, idx_ke_interest_slug,
--         idx_ke_expanded_has_amp, idx_wdc_username_workspace,
--         idx_ksp_ws_kw_displaced
--     (Preserves idx_cb_board_id intact.)
--   - Adds plain nullable `universal_master_pins.domain_official_username VARCHAR(128)`
--     with idempotent backfill (`WHERE domain_official_username IS NULL`) and
--     updates `public.pae_sync_clean_domain()` `BEFORE INSERT` path to populate
--     it when NULL (preserving exact 4 functions / 4 triggers and never
--     stripping `metadata->'domain_official_user'`).
--   - Adds `keyword_expansions.interest_slug VARCHAR(255)` with idempotent
--     backfill (`WHERE interest_slug IS NULL`) byte-identical to
--     `slugifyInterestTerm(expanded_term).slice(0, 255)`.
--   - Creates 10 hot-query B-Tree / partial / covering indexes:
--       * idx_fci_ws_comp_full_sweep, idx_fci_ws_folder_active,
--         idx_wctp_ws_folder_active, idx_wdc_ws_user_folder,
--         idx_ww_ws_creator_full_sweep, idx_ksdh_ws_recorded_date,
--         idx_ke_ws_score_updated, idx_ke_interest_slug_ws,
--         idx_ksp_ws_kw_displaced_cov, idx_kspp_active_retention
--   - Configures `toast.autovacuum_*` strictly on the 4 TOAST-bearing tables
--     (`universal_master_pins`, `trends_cache`, `newborn_runs`,
--     `workspace_newborn_pins`), small-table heap autovacuum (`5/0.05`) on
--     `newborn_runs`, `keyword_folders`, `workspace_cookie_pool`, and
--     `fillfactor = 95` on `pinterest_interest_taxonomy`.
--   - One-time backfill setting `keyword_serp_promoted_pins.is_active_latest = FALSE`
--     for workspaces with `workspace_settings.capture_promoted_ads = FALSE`.
--   - Guarded `CREATE EXTENSION IF NOT EXISTS pg_stat_statements` strictly when
--     `shared_preload_libraries` contains `'pg_stat_statements'`.
--
-- Rules:
--   - Strictly LF-only (\n), zero CRLF/CR bytes, zero UTF-8 BOM.
--   - Strictly transactional (managed by scripts/migrate.mjs; 0 BEGIN/COMMIT).
--   - Zero CONCURRENTLY statements, zero new tables/matviews/functions/triggers.
--   - 100% idempotent on fresh DB, live V6 upgrade, and `--force` replays.
-- ============================================================================

-- 1. Drop retired / superseded indexes (preserving idx_cb_board_id intact)
DROP INDEX IF EXISTS public.idx_pit_country_interest_id;
DROP INDEX IF EXISTS public.idx_kpph_recorded_date_brin;
DROP INDEX IF EXISTS public.idx_ksdh_recorded_date_brin;
DROP INDEX IF EXISTS public.idx_ke_interest_slug;
DROP INDEX IF EXISTS public.idx_ke_expanded_has_amp;
DROP INDEX IF EXISTS public.idx_wdc_username_workspace;
DROP INDEX IF EXISTS public.idx_ksp_ws_kw_displaced;

-- 2. Materialized nullable `universal_master_pins.domain_official_username` + backfill + BEFORE INSERT sync
ALTER TABLE public.universal_master_pins
  ADD COLUMN IF NOT EXISTS domain_official_username VARCHAR(128);

UPDATE public.universal_master_pins
SET domain_official_username = LEFT(
  NULLIF(LOWER(BTRIM(REPLACE(COALESCE(metadata->'domain_official_user'->>'username', ''), '@', ''), E' \t\r\n')), ''),
  128
)
WHERE domain_official_username IS NULL
  AND jsonb_typeof(metadata) = 'object'
  AND jsonb_typeof(metadata->'domain_official_user') = 'object'
  AND NULLIF(BTRIM(REPLACE(COALESCE(metadata->'domain_official_user'->>'username', ''), '@', ''), E' \t\r\n'), '') IS NOT NULL;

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

  -- On INSERT only, populate domain_official_username when NULL without detoasting on UPDATE
  IF TG_OP = 'INSERT'
     AND NEW.domain_official_username IS NULL
     AND NEW.metadata IS NOT NULL
     AND jsonb_typeof(NEW.metadata) = 'object'
     AND jsonb_typeof(NEW.metadata->'domain_official_user') = 'object' THEN
    NEW.domain_official_username := LEFT(
      NULLIF(LOWER(BTRIM(REPLACE(COALESCE(NEW.metadata->'domain_official_user'->>'username', ''), '@', ''), E' \t\r\n')), ''),
      128
    );
  END IF;

  RETURN NEW;
END;
$_$;

-- 3. Stored `keyword_expansions.interest_slug` + idempotent backfill (1:1 parity with slugifyInterestTerm)
ALTER TABLE public.keyword_expansions
  ADD COLUMN IF NOT EXISTS interest_slug VARCHAR(255);

UPDATE public.keyword_expansions
SET interest_slug = LEFT((
  CASE
    WHEN BTRIM(COALESCE(expanded_term, '')) <> ''
      AND TRANSLATE(COALESCE(expanded_term, ''), 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 ', '') = ''
      AND POSITION('  ' IN BTRIM(COALESCE(expanded_term, ''))) = 0
      THEN REPLACE(LOWER(BTRIM(COALESCE(expanded_term, ''))), ' ', '-')
    WHEN TRANSLATE(COALESCE(expanded_term, ''), 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 -''', '') = ''
      THEN BTRIM(regexp_replace(TRANSLATE(LOWER(COALESCE(expanded_term, '')), '''', ''), '[ -]+', '-', 'g'), '-')
    WHEN POSITION('&' IN COALESCE(expanded_term, '')) = 0
      THEN BTRIM(regexp_replace(LOWER(translate(regexp_replace(normalize(LOWER(translate(COALESCE(expanded_term, ''), U&'\00B4', '')), NFKD), U&'[\0300-\036f]+', '', 'g'), U&'\0027\2019\2018\201B\02BC\0060\00B4', '')), '[^a-z0-9]+', '-', 'g'), '-')
    ELSE BTRIM(regexp_replace(LOWER(translate(regexp_replace(normalize(LOWER(translate(COALESCE((
      SELECT string_agg(
        CASE
          WHEN rm.m[1] IS NULL THEN rm.m[2]
          WHEN SUBSTRING(rm.m[1] FROM 2 FOR 1) = '#' THEN
            CASE
              WHEN cp.val BETWEEN 1 AND 1114111 AND NOT (cp.val BETWEEN 55296 AND 57343) THEN chr(cp.val)
              ELSE rm.m[1]
            END
          ELSE CASE LOWER(rm.m[1])
            WHEN '&amp;' THEN '&'
            WHEN '&lt;' THEN '<'
            WHEN '&gt;' THEN '>'
            WHEN '&quot;' THEN '"'
            WHEN '&apos;' THEN ''''
            WHEN '&nbsp;' THEN ' '
            WHEN '&rsquo;' THEN U&'\2019'
            WHEN '&lsquo;' THEN U&'\2018'
            WHEN '&rdquo;' THEN U&'\201D'
            WHEN '&ldquo;' THEN U&'\201C'
            WHEN '&ndash;' THEN U&'\2013'
            WHEN '&mdash;' THEN U&'\2014'
            WHEN '&hellip;' THEN U&'\2026'
            WHEN '&copy;' THEN U&'\00A9'
            WHEN '&reg;' THEN U&'\00AE'
            WHEN '&trade;' THEN U&'\2122'
            ELSE rm.m[1]
          END
        END,
        '' ORDER BY rm.ord
      )
      FROM regexp_matches(COALESCE(expanded_term, ''), '(&(?:#[0-9]+|#[xX][0-9a-fA-F]+|[a-zA-Z]+);)|([^&]+|&)', 'g') WITH ORDINALITY AS rm(m, ord)
      CROSS JOIN LATERAL (
        SELECT CASE
          WHEN rm.m[1] IS NULL OR SUBSTRING(rm.m[1] FROM 2 FOR 1) <> '#' THEN NULL
          WHEN SUBSTRING(rm.m[1] FROM 3 FOR 1) IN ('x', 'X') THEN
            CASE
              WHEN LENGTH(LTRIM(SUBSTRING(rm.m[1] FROM 4 FOR LENGTH(rm.m[1]) - 4), '0')) <= 6
              THEN ('x' || LPAD(COALESCE(NULLIF(LTRIM(SUBSTRING(rm.m[1] FROM 4 FOR LENGTH(rm.m[1]) - 4), '0'), ''), '0'), 8, '0'))::bit(32)::int
              ELSE -1
            END
          ELSE
            CASE
              WHEN LENGTH(LTRIM(SUBSTRING(rm.m[1] FROM 3 FOR LENGTH(rm.m[1]) - 3), '0')) <= 7
              THEN COALESCE(NULLIF(LTRIM(SUBSTRING(rm.m[1] FROM 3 FOR LENGTH(rm.m[1]) - 3), '0'), ''), '0')::int
              ELSE -1
            END
        END AS val
      ) cp
    ), ''), U&'\00B4', '')), NFKD), U&'[\0300-\036f]+', '', 'g'), U&'\0027\2019\2018\201B\02BC\0060\00B4', '')), '[^a-z0-9]+', '-', 'g'), '-')
  END
), 255)
WHERE interest_slug IS NULL;

-- 4. Hot-query partial, covering, and B-Tree indexes (10)
CREATE INDEX IF NOT EXISTS idx_fci_ws_comp_full_sweep
  ON public.folder_competitor_items (workspace_id, competitor_id)
  WHERE is_active = TRUE AND tracking_mode = 'full_sweep';

CREATE INDEX IF NOT EXISTS idx_fci_ws_folder_active
  ON public.folder_competitor_items (workspace_id, folder_id, competitor_id)
  WHERE is_active = TRUE;

CREATE INDEX IF NOT EXISTS idx_wctp_ws_folder_active
  ON public.workspace_creator_tracked_pins (workspace_id, source_folder_id, pin_id)
  WHERE is_active = TRUE AND source_folder_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_wdc_ws_user_folder
  ON public.workspace_dismissed_creators (workspace_id, username, folder_id);

CREATE INDEX IF NOT EXISTS idx_ww_ws_creator_full_sweep
  ON public.workspace_watchlist (workspace_id, entity_key)
  WHERE entity_type = 'creator' AND sweep_mode = 'full_sweep';

CREATE INDEX IF NOT EXISTS idx_ksdh_ws_recorded_date
  ON public.keyword_serp_daily_history (workspace_id, recorded_date);

CREATE INDEX IF NOT EXISTS idx_ke_ws_score_updated
  ON public.keyword_expansions (workspace_id, expansion_score DESC, updated_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_ke_interest_slug_ws
  ON public.keyword_expansions (interest_slug, workspace_id);

CREATE INDEX IF NOT EXISTS idx_ksp_ws_kw_displaced_cov
  ON public.keyword_serp_positions (workspace_id, keyword_id, is_displaced)
  INCLUDE (pin_id);

CREATE INDEX IF NOT EXISTS idx_kspp_active_retention
  ON public.keyword_serp_promoted_pins (workspace_id, last_seen_at)
  WHERE is_active_latest = TRUE;

-- 5. TOAST autovacuum tuning strictly on the 4 TOAST-bearing tables
ALTER TABLE public.universal_master_pins SET (
  toast.autovacuum_vacuum_scale_factor = 0.02,
  toast.autovacuum_vacuum_threshold = 50
);

ALTER TABLE public.trends_cache SET (
  toast.autovacuum_vacuum_scale_factor = 0.05,
  toast.autovacuum_vacuum_threshold = 20
);

ALTER TABLE public.newborn_runs SET (
  toast.autovacuum_vacuum_scale_factor = 0.05,
  toast.autovacuum_vacuum_threshold = 5,
  autovacuum_vacuum_threshold = 5,
  autovacuum_vacuum_scale_factor = 0.05,
  autovacuum_analyze_threshold = 5,
  autovacuum_analyze_scale_factor = 0.05
);

ALTER TABLE public.workspace_newborn_pins SET (
  toast.autovacuum_vacuum_scale_factor = 0.05,
  toast.autovacuum_vacuum_threshold = 10
);

-- 6. Small-table heap autovacuum (5/0.05) + taxonomy dictionary fillfactor = 95
ALTER TABLE public.keyword_folders SET (
  autovacuum_vacuum_threshold = 5,
  autovacuum_vacuum_scale_factor = 0.05,
  autovacuum_analyze_threshold = 5,
  autovacuum_analyze_scale_factor = 0.05
);

ALTER TABLE public.workspace_cookie_pool SET (
  autovacuum_vacuum_threshold = 5,
  autovacuum_vacuum_scale_factor = 0.05,
  autovacuum_analyze_threshold = 5,
  autovacuum_analyze_scale_factor = 0.05
);

ALTER TABLE public.pinterest_interest_taxonomy SET (
  fillfactor = 95
);

-- 7. One-time idempotent backfill deactivating promoted pins for capture_promoted_ads = FALSE workspaces
UPDATE public.keyword_serp_promoted_pins kspp
SET is_active_latest = FALSE,
    updated_at = NOW()
FROM public.workspace_settings ws
WHERE ws.workspace_id = kspp.workspace_id
  AND COALESCE(ws.capture_promoted_ads, FALSE) = FALSE
  AND kspp.is_active_latest = TRUE;

-- 8. Guarded pg_stat_statements extension install ONLY when preloaded in shared_preload_libraries
DO $$
DECLARE
  v_libs text := COALESCE(current_setting('shared_preload_libraries', TRUE), '');
  v_has_pgss boolean := FALSE;
BEGIN
  SELECT EXISTS (
    SELECT 1
    FROM unnest(string_to_array(v_libs, ',')) AS lib(item)
    WHERE BTRIM(BTRIM(lib.item), '"') = 'pg_stat_statements'
  ) INTO v_has_pgss;

  IF v_has_pgss AND EXISTS (
    SELECT 1
    FROM pg_available_extensions
    WHERE name = 'pg_stat_statements'
  ) THEN
    CREATE EXTENSION IF NOT EXISTS pg_stat_statements WITH SCHEMA public;
  END IF;
END $$;
