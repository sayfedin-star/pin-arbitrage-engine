-- ============================================================================
-- scripts/migrations/014_schema_clean_slate_mirror.sql
-- Version: 014 (schema_clean_slate_mirror)
--
-- Canonical V6 PR-08 Clean-Slate Schema Mirror & Dead Column/Table Retirement:
--   - Drops retired `public.cluster_arbitrage_metrics` (46 -> 45 public base tables).
--   - Promotes `taxonomy_refresh_days` (`SMALLINT NOT NULL DEFAULT 7`, CHECK IN
--     `(0, 7, 14, 30)`) and `taxonomy_scope_include_related` (`BOOLEAN NOT NULL
--     DEFAULT TRUE`) to first-class typed columns on `public.workspace_settings`,
--     self-replay-safely backfilled from legacy `extraction_targets` when present.
--   - Drops 4 retired `public.workspace_settings` columns (`min_save_count`,
--     `watchlist_pins_related_limit`, `newborn_max_daily_campaigns`,
--     `extraction_targets`).
--   - Normalizes legacy `public.newborn_runs.run_type` rows into canonical
--     `('discovery', 'auto_cycle', 'scheduled_rehunt')`, drops 4 dead columns
--     (`rookie_creators_count`, `auto_watchlisted_count`, `auto_promoted_count`,
--     `snowball_hops_executed`), and tightens `chk_nr_run_type`.
--   - Drops 2 dead `public.workspace_newborn_pins` columns
--     (`snowball_parent_pin_id`, `snowball_hop`).
--   - Drops 3 dead `public.candidate_graph_nodes` columns
--     (`individual_prod_score`, `recgpt_transition_score`, `sequence_role`).
--   - Drops dead `public.workspaces.owner_user_id`.
--
-- Rules:
--   - Strictly LF-only (\n), zero CRLF/CR bytes, zero UTF-8 BOM.
--   - Strictly transactional (managed by scripts/migrate.mjs; 0 BEGIN/COMMIT).
--   - Zero CONCURRENTLY statements, zero matviews, zero new functions/triggers.
--   - 100% idempotent on fresh DB, live V6 upgrade, and `--force` replays.
-- ============================================================================

-- 1. Drop retired cluster_arbitrage_metrics table (46 -> 45 public base tables)
DROP TABLE IF EXISTS public.cluster_arbitrage_metrics;

-- 2. Promote workspace_settings taxonomy settings to first-class typed columns
ALTER TABLE public.workspace_settings
  ADD COLUMN IF NOT EXISTS taxonomy_refresh_days SMALLINT NOT NULL DEFAULT 7,
  ADD COLUMN IF NOT EXISTS taxonomy_scope_include_related BOOLEAN NOT NULL DEFAULT TRUE;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.workspace_settings'::regclass
      AND conname = 'chk_ws_taxonomy_refresh_days'
  ) THEN
    ALTER TABLE public.workspace_settings
      ADD CONSTRAINT chk_ws_taxonomy_refresh_days
      CHECK (taxonomy_refresh_days IN (0, 7, 14, 30));
  END IF;
END $$;

-- 3. Self-replay-safe guarded backfill from workspace_settings.extraction_targets
DO $mig014_ws$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'workspace_settings'
      AND column_name = 'extraction_targets'
  ) THEN
    EXECUTE $mig014_bf$
      UPDATE public.workspace_settings
      SET taxonomy_refresh_days = CASE
            WHEN jsonb_typeof(extraction_targets) = 'object'
              AND (extraction_targets->>'taxonomy_refresh_days') IN ('0', '7', '14', '30')
            THEN (extraction_targets->>'taxonomy_refresh_days')::smallint
            ELSE 7
          END,
          taxonomy_scope_include_related = CASE
            WHEN jsonb_typeof(extraction_targets) = 'object'
              AND jsonb_typeof(extraction_targets->'taxonomy_scope_include_related') = 'boolean'
            THEN (extraction_targets->>'taxonomy_scope_include_related')::boolean
            ELSE TRUE
          END
    $mig014_bf$;
  END IF;
END $mig014_ws$;

-- 4. Drop 4 retired workspace_settings columns
ALTER TABLE public.workspace_settings
  DROP COLUMN IF EXISTS min_save_count,
  DROP COLUMN IF EXISTS watchlist_pins_related_limit,
  DROP COLUMN IF EXISTS newborn_max_daily_campaigns,
  DROP COLUMN IF EXISTS extraction_targets;

-- 5. Normalize newborn_runs.run_type, drop 4 dead columns & tighten chk_nr_run_type
UPDATE public.newborn_runs
SET run_type = 'discovery'
WHERE run_type NOT IN ('discovery', 'auto_cycle', 'scheduled_rehunt');

ALTER TABLE public.newborn_runs
  DROP CONSTRAINT IF EXISTS chk_nr_run_type,
  DROP COLUMN IF EXISTS rookie_creators_count,
  DROP COLUMN IF EXISTS auto_watchlisted_count,
  DROP COLUMN IF EXISTS auto_promoted_count,
  DROP COLUMN IF EXISTS snowball_hops_executed;

ALTER TABLE public.newborn_runs
  ADD CONSTRAINT chk_nr_run_type
  CHECK (run_type IN ('discovery', 'auto_cycle', 'scheduled_rehunt'));

-- 6. Drop 2 dead workspace_newborn_pins snowball columns
ALTER TABLE public.workspace_newborn_pins
  DROP COLUMN IF EXISTS snowball_parent_pin_id,
  DROP COLUMN IF EXISTS snowball_hop;

-- 7. Drop 3 dead candidate_graph_nodes columns
ALTER TABLE public.candidate_graph_nodes
  DROP COLUMN IF EXISTS individual_prod_score,
  DROP COLUMN IF EXISTS recgpt_transition_score,
  DROP COLUMN IF EXISTS sequence_role;

-- 8. Drop dead workspaces.owner_user_id column
ALTER TABLE public.workspaces
  DROP COLUMN IF EXISTS owner_user_id;
