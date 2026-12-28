-- ============================================================================
-- scripts/migrations/012_auth_shard_cap_safe_bounds.sql
-- Version: 012 (auth_shard_cap_safe_bounds)
--
-- Canonical PR-B (P1) Safe Bounds for Per-Cookie Auth Shard Cap:
--   - Normalizes legacy `workspace_settings.auth_max_concurrent_shards_per_cookie`
--     rows outside `[1..6]` (`NULL`, `<= 0` formerly Unlimited, or `> 6`) to
--     the safe default `4` while preserving valid `1..6` rows intact.
--   - Enforces `DEFAULT 4`, `NOT NULL`, and `chk_ws_settings_auth_max_shards`
--     `CHECK (auth_max_concurrent_shards_per_cookie BETWEEN 1 AND 6)`.
--
-- Rules:
--   - Strictly LF-only (\n), zero CRLF/CR bytes, zero UTF-8 BOM.
--   - Strictly transactional (managed by scripts/migrate.mjs; 0 BEGIN/COMMIT).
--   - Zero CONCURRENTLY statements, zero matviews, zero new triggers.
--   - 100% idempotent on fresh DB, live V6 upgrade, double replay & `--force`.
-- ============================================================================

DO $mig012_guard$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'workspace_cookie_pool'
      AND column_name = 'aimd_target_rps'
  ) THEN
    UPDATE public.workspace_settings
    SET auth_max_concurrent_shards_per_cookie = 4
    WHERE auth_max_concurrent_shards_per_cookie IS NULL
       OR auth_max_concurrent_shards_per_cookie <= 0
       OR auth_max_concurrent_shards_per_cookie > 6;

    ALTER TABLE public.workspace_settings
      ALTER COLUMN auth_max_concurrent_shards_per_cookie SET DEFAULT 4,
      ALTER COLUMN auth_max_concurrent_shards_per_cookie SET NOT NULL;

    ALTER TABLE public.workspace_settings
      DROP CONSTRAINT IF EXISTS chk_ws_settings_auth_max_shards;

    ALTER TABLE public.workspace_settings
      ADD CONSTRAINT chk_ws_settings_auth_max_shards
      CHECK (auth_max_concurrent_shards_per_cookie BETWEEN 1 AND 6);
  END IF;
END $mig012_guard$;
