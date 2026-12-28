-- ============================================================================
-- scripts/migrations/015_adaptive_cookie_pool_and_lease_index.sql
-- Version: 015 (adaptive_cookie_pool_and_lease_index)
--
-- Canonical PR-09A Adaptive Uncapped 1..N Cookie Pool & Lease Index:
--   - Step A (one-time guarded promotion): drops legacy `NOT NULL` / `DEFAULT 4`
--     and promotes legacy default `4` rows to `NULL` (Auto Adaptive) prior to
--     adding `workspace_cookie_pool.aimd_target_rps`, ensuring `--force` replays
--     never overwrite explicit post-015 manual `4` selections.
--   - Step B: idempotently enforces nullable `[1..20]` manual shard bounds on
--     `public.workspace_settings.auth_max_concurrent_shards_per_cookie`.
--   - Step C: adds AIMD pacing/backoff columns (`aimd_target_rps`,
--     `aimd_generation`, `backoff_strike_count`) with CHECK constraints and
--     tunes `fillfactor = 50` + aggressive autovacuum on `workspace_cookie_pool`
--     (zero secondary indexes on mutable columns for 100% PG16 HOT updates).
--   - Step D: adds Phase 1A work-stealing partial index
--     `idx_wk_active_lease_claim` on `public.workspace_keywords`.
--
-- Rules:
--   - Strictly LF-only (\n), zero CRLF/CR bytes, zero UTF-8 BOM.
--   - Strictly transactional (managed by scripts/migrate.mjs; 0 BEGIN/COMMIT).
--   - Zero CONCURRENTLY statements, zero matviews, zero new triggers.
--   - 100% idempotent on fresh DB, live V6 upgrade, double replay & `--force`.
-- ============================================================================

-- Step A: One-time guarded promotion of legacy default 4 -> NULL (Auto Adaptive)
DO $mig015_ws$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'workspace_cookie_pool'
      AND column_name = 'aimd_target_rps'
  ) THEN
    ALTER TABLE public.workspace_settings
      DROP CONSTRAINT IF EXISTS chk_ws_settings_auth_max_shards;
    ALTER TABLE public.workspace_settings
      ALTER COLUMN auth_max_concurrent_shards_per_cookie DROP NOT NULL,
      ALTER COLUMN auth_max_concurrent_shards_per_cookie SET DEFAULT NULL;
    UPDATE public.workspace_settings
      SET auth_max_concurrent_shards_per_cookie = NULL
      WHERE auth_max_concurrent_shards_per_cookie = 4;
  END IF;
END $mig015_ws$;

-- Step B: Idempotent nullable bounds [1..20] (NULL = Auto Adaptive)
ALTER TABLE public.workspace_settings
  ALTER COLUMN auth_max_concurrent_shards_per_cookie DROP NOT NULL,
  ALTER COLUMN auth_max_concurrent_shards_per_cookie SET DEFAULT NULL;

ALTER TABLE public.workspace_settings
  DROP CONSTRAINT IF EXISTS chk_ws_settings_auth_max_shards;

ALTER TABLE public.workspace_settings
  ADD CONSTRAINT chk_ws_settings_auth_max_shards
  CHECK (
    auth_max_concurrent_shards_per_cookie IS NULL
    OR (auth_max_concurrent_shards_per_cookie >= 1 AND auth_max_concurrent_shards_per_cookie <= 20)
  );

-- Step C: workspace_cookie_pool AIMD columns, CHECK bounds & fillfactor = 50 (0 mutable indexes)
ALTER TABLE public.workspace_cookie_pool
  ADD COLUMN IF NOT EXISTS aimd_target_rps REAL NOT NULL DEFAULT 2.0,
  ADD COLUMN IF NOT EXISTS aimd_generation BIGINT NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS backoff_strike_count SMALLINT NOT NULL DEFAULT 0;

ALTER TABLE public.workspace_cookie_pool
  DROP CONSTRAINT IF EXISTS chk_wcp_aimd_target_rps;

ALTER TABLE public.workspace_cookie_pool
  ADD CONSTRAINT chk_wcp_aimd_target_rps
  CHECK (aimd_target_rps >= 0.25 AND aimd_target_rps <= 10.0);

ALTER TABLE public.workspace_cookie_pool
  DROP CONSTRAINT IF EXISTS chk_wcp_aimd_generation;

ALTER TABLE public.workspace_cookie_pool
  ADD CONSTRAINT chk_wcp_aimd_generation
  CHECK (aimd_generation >= 1);

ALTER TABLE public.workspace_cookie_pool
  DROP CONSTRAINT IF EXISTS chk_wcp_backoff_strike_count;

ALTER TABLE public.workspace_cookie_pool
  ADD CONSTRAINT chk_wcp_backoff_strike_count
  CHECK (backoff_strike_count >= 0);

ALTER TABLE public.workspace_cookie_pool SET (
  fillfactor = 50,
  autovacuum_vacuum_threshold = 5,
  autovacuum_vacuum_scale_factor = 0.05,
  autovacuum_analyze_threshold = 5,
  autovacuum_analyze_scale_factor = 0.05
);

-- Step D: Phase 1A Work-Stealing Partial Index
CREATE INDEX IF NOT EXISTS idx_wk_active_lease_claim
  ON public.workspace_keywords (workspace_id, last_crawled_at ASC NULLS FIRST, keyword_id)
  WHERE is_active = TRUE;
