-- ============================================================================
-- scripts/migrations/004_settings_ssot_and_autovacuum.sql
-- Version: 004 (settings_ssot_and_autovacuum)
--
-- Canonical V6 Batch 3 Settings SSOT Cleanup & High-Churn Autovacuum Hygiene:
--   - Removes retired `"related_pins": {"target_pins": 300}` from
--     `public.workspace_settings.extraction_targets` column DEFAULT and strips
--     any legacy `related_pins` / `default_taxonomy_refresh_days` keys on
--     existing rows (migrating `default_taxonomy_refresh_days` ->
--     `taxonomy_refresh_days` before stripping).
--   - Drops dead `public.workspace_settings` columns (`last_watchlist_poll_at`,
--     `last_discovery_run_at`, `execution_mode`) and `chk_ws_settings_exec_mode`
--     while preserving `public.newborn_runs.execution_mode` as an immutable
--     run-audit column.
--   - Tightens `autovacuum_vacuum_scale_factor = 0.02` and
--     `autovacuum_analyze_scale_factor = 0.01` on `public.universal_master_pins`
--     and `public.pins_daily_metrics`.
--
-- Rules:
--   - Strictly LF-only (\n), zero CRLF/CR bytes, zero UTF-8 BOM.
--   - Strictly transactional (managed by scripts/migrate.mjs; 0 BEGIN/COMMIT).
--   - Zero CONCURRENTLY statements, zero matviews, zero new triggers.
--   - 100% idempotent on fresh DB, live V6 upgrade, and `--force` replays.
-- ============================================================================

-- 1. Clean workspace_settings.extraction_targets DEFAULT & legacy keys when pre-014 column exists
DO $mig004_guard$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'workspace_settings'
      AND column_name = 'extraction_targets'
  ) THEN
    EXECUTE $mig004_def$
      ALTER TABLE public.workspace_settings
        ALTER COLUMN extraction_targets
        SET DEFAULT '{"search":{"enabled":true,"target_pins":500},"boards":{"enabled":true,"max_boards_per_keyword":5,"target_pins_per_board":100},"idea_page":{"enabled":true,"target_pins":250},"home_feed":{"enabled":false,"target_pins":250},"default_capsule_mode":"smart_compound","taxonomy_refresh_days":7,"taxonomy_annotation_cooldown_days":60,"taxonomy_unmapped_retry_days":30,"taxonomy_min_annotation_pins":1,"taxonomy_scope_include_related":true,"empty_annotation_retry_enabled":true,"empty_annotation_retry_days":7}'::jsonb
    $mig004_def$;

    EXECUTE $mig004_upd$
      UPDATE public.workspace_settings
      SET extraction_targets = (
        CASE
          WHEN (extraction_targets ? 'default_taxonomy_refresh_days') AND NOT (extraction_targets ? 'taxonomy_refresh_days')
            THEN jsonb_set(extraction_targets, '{taxonomy_refresh_days}', extraction_targets -> 'default_taxonomy_refresh_days', TRUE)
          ELSE extraction_targets
        END
      ) - 'related_pins' - 'default_taxonomy_refresh_days'
      WHERE extraction_targets ? 'related_pins'
         OR extraction_targets ? 'default_taxonomy_refresh_days'
    $mig004_upd$;
  END IF;
END $mig004_guard$;

-- 3. Drop retired workspace_settings schedule & execution_mode columns (newborn_runs.execution_mode stays intact)
ALTER TABLE public.workspace_settings
  DROP CONSTRAINT IF EXISTS chk_ws_settings_exec_mode,
  DROP COLUMN IF EXISTS last_watchlist_poll_at,
  DROP COLUMN IF EXISTS last_discovery_run_at,
  DROP COLUMN IF EXISTS execution_mode;

-- 4. Tighten autovacuum thresholds on high-churn pin master & daily metrics tables
ALTER TABLE public.universal_master_pins SET (
  autovacuum_vacuum_scale_factor = 0.02,
  autovacuum_analyze_scale_factor = 0.01
);

ALTER TABLE public.pins_daily_metrics SET (
  autovacuum_vacuum_scale_factor = 0.02,
  autovacuum_analyze_scale_factor = 0.01
);
