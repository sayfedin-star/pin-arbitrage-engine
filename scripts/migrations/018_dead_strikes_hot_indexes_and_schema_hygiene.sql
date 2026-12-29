-- ============================================================================
-- scripts/migrations/018_dead_strikes_hot_indexes_and_schema_hygiene.sql
-- Version: 018 (dead_strikes_hot_indexes_and_schema_hygiene)
--
-- Canonical V6 PR-14 Transactional Migration (Ascending Lock Order — Zero Lock
-- Stacking, 100% HOT Update Preservation, 0 CREATE INDEX):
--   1. Tunes strictly heap-only autovacuum (`0.02` / `0.01`, zero `toast.*`)
--      on 7 write-heavy tables FIRST (`SHARE UPDATE EXCLUSIVE` only, `0`
--      `ACCESS EXCLUSIVE` locks held) while preserving existing `fillfactor`
--      and the 5 existing TOAST-configured tables.
--   2. Adds unindexed 3-strike dead-creator columns (`dead_strike_count`,
--      `dead_strike_last_date`) + `NOT VALID` / guarded `VALIDATE CONSTRAINT`
--      `chk_cp_dead_strike_count` (`0..3`) on `public.competitor_profiles`
--      (zero indexes on strike columns so `fillfactor = 80` HOT updates stay
--      100% intact).
--   3. Replay-safe one-time `pin_graph_rules` legacy default reset guarded by
--      `workspace_settings.watchlist_pins_auto_related_enabled` existence,
--      then drops `watchlist_pins_auto_related_enabled`, sets canonical 5-key
--      default on `workspace_settings.pin_graph_rules`, and idempotently
--      strips retired keys / normalizes `engine_mode='both' -> 'seo_pure'`
--      across `workspace_settings` and `keyword_folders`.
--   4. Drops retired `public.competitor_seed_pins` (46 -> 45 base tables)
--      strictly LAST right before `COMMIT` (< 1 ms `ACCESS EXCLUSIVE` on
--      parent FK tables `universal_master_pins` & `workspaces`).
--
-- Rules:
--   - Strictly LF-only (\n), zero CRLF/CR bytes, zero UTF-8 BOM.
--   - Strictly transactional (managed by scripts/migrate.mjs; 0 BEGIN/COMMIT).
--   - Zero CONCURRENTLY statements, zero CREATE INDEX, zero DELETE FROM schema_migrations.
--   - 100% idempotent on fresh DB, live V6 upgrade, double replay & `--force`.
-- ============================================================================

-- 1. Strictly heap-only autovacuum tuning on 7 write-heavy tables FIRST (SHARE UPDATE EXCLUSIVE only, 0 toast.* clauses)
ALTER TABLE public.keyword_serp_promoted_pins SET (
  autovacuum_vacuum_scale_factor = 0.02,
  autovacuum_analyze_scale_factor = 0.01
);

ALTER TABLE public.keyword_expansions SET (
  autovacuum_vacuum_scale_factor = 0.02,
  autovacuum_analyze_scale_factor = 0.01
);

ALTER TABLE public.keyword_serp_guest_unresolved SET (
  autovacuum_vacuum_scale_factor = 0.02,
  autovacuum_analyze_scale_factor = 0.01
);

ALTER TABLE public.trends_cache SET (
  autovacuum_vacuum_scale_factor = 0.02,
  autovacuum_analyze_scale_factor = 0.01
);

ALTER TABLE public.newborn_run_work_items SET (
  autovacuum_vacuum_scale_factor = 0.02,
  autovacuum_analyze_scale_factor = 0.01
);

ALTER TABLE public.domain_facts SET (
  autovacuum_vacuum_scale_factor = 0.02,
  autovacuum_analyze_scale_factor = 0.01
);

ALTER TABLE public.workspace_keywords SET (
  autovacuum_vacuum_scale_factor = 0.02,
  autovacuum_analyze_scale_factor = 0.01
);

-- 2. Unindexed dead-creator strike columns + NOT VALID / guarded VALIDATE CHECK constraint (HOT-safe)
ALTER TABLE public.competitor_profiles
  ADD COLUMN IF NOT EXISTS dead_strike_count SMALLINT NOT NULL DEFAULT 0;

ALTER TABLE public.competitor_profiles
  ADD COLUMN IF NOT EXISTS dead_strike_last_date DATE NULL;

DO $mig018_chk$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.competitor_profiles'::regclass
      AND conname = 'chk_cp_dead_strike_count'
  ) THEN
    ALTER TABLE public.competitor_profiles
      ADD CONSTRAINT chk_cp_dead_strike_count
      CHECK (dead_strike_count >= 0 AND dead_strike_count <= 3) NOT VALID;
  END IF;
  IF EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.competitor_profiles'::regclass
      AND conname = 'chk_cp_dead_strike_count'
      AND NOT convalidated
  ) THEN
    ALTER TABLE public.competitor_profiles
      VALIDATE CONSTRAINT chk_cp_dead_strike_count;
  END IF;
END $mig018_chk$;

-- 3. Replay-safe one-time pin_graph_rules legacy default reset, column drop, canonical default & idempotent scrub
DO $mig018_pgr$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'workspace_settings'
      AND column_name = 'watchlist_pins_auto_related_enabled'
  ) THEN
    UPDATE public.workspace_settings
    SET pin_graph_rules = (
          pin_graph_rules
          - ARRAY['match_mode', 'max_pages', 'seed_dedup_days', 'auto_trigger_enabled']::text[]
        )
        || CASE
             WHEN pin_graph_rules->>'engine_mode' = 'both'
             THEN jsonb_build_object('engine_mode', 'seo_pure')
             ELSE '{}'::jsonb
           END
        || CASE
             WHEN pin_graph_rules->>'min_repins' = '1500'
             THEN jsonb_build_object('min_repins', 0)
             ELSE '{}'::jsonb
           END
        || CASE
             WHEN pin_graph_rules->>'max_pin_age_days' = '30'
             THEN jsonb_build_object('max_pin_age_days', 0)
             ELSE '{}'::jsonb
           END
    WHERE jsonb_typeof(pin_graph_rules) = 'object'
      AND (
        pin_graph_rules ?| ARRAY['match_mode', 'max_pages', 'seed_dedup_days', 'auto_trigger_enabled']::text[]
        OR pin_graph_rules->>'engine_mode' = 'both'
        OR pin_graph_rules->>'min_repins' = '1500'
        OR pin_graph_rules->>'max_pin_age_days' = '30'
      );
  END IF;
END $mig018_pgr$;

ALTER TABLE public.workspace_settings
  DROP COLUMN IF EXISTS watchlist_pins_auto_related_enabled;

ALTER TABLE public.workspace_settings
  ALTER COLUMN pin_graph_rules SET DEFAULT '{"linkless_only":false,"engine_mode":"seo_pure","min_saves":100,"min_repins":0,"max_pin_age_days":0}'::jsonb;

UPDATE public.workspace_settings
SET pin_graph_rules = (
      pin_graph_rules
      - ARRAY['match_mode', 'max_pages', 'seed_dedup_days', 'auto_trigger_enabled']::text[]
    )
    || CASE
         WHEN pin_graph_rules->>'engine_mode' = 'both'
         THEN jsonb_build_object('engine_mode', 'seo_pure')
         ELSE '{}'::jsonb
       END
WHERE jsonb_typeof(pin_graph_rules) = 'object'
  AND (
    pin_graph_rules ?| ARRAY['match_mode', 'max_pages', 'seed_dedup_days', 'auto_trigger_enabled']::text[]
    OR pin_graph_rules->>'engine_mode' = 'both'
  );

UPDATE public.keyword_folders
SET pin_graph_rules = (
      pin_graph_rules
      - ARRAY['match_mode', 'max_pages', 'seed_dedup_days', 'auto_trigger_enabled']::text[]
    )
    || CASE
         WHEN pin_graph_rules->>'engine_mode' = 'both'
         THEN jsonb_build_object('engine_mode', 'seo_pure')
         ELSE '{}'::jsonb
       END
WHERE jsonb_typeof(pin_graph_rules) = 'object'
  AND (
    pin_graph_rules ?| ARRAY['match_mode', 'max_pages', 'seed_dedup_days', 'auto_trigger_enabled']::text[]
    OR pin_graph_rules->>'engine_mode' = 'both'
  );

-- 4. Drop retired competitor_seed_pins strictly LAST (46 -> 45 canonical base tables; < 1 ms ACCESS EXCLUSIVE on parent FKs before COMMIT)
DROP TABLE IF EXISTS public.competitor_seed_pins;
