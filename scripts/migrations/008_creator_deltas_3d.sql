-- ============================================================================
-- scripts/migrations/008_creator_deltas_3d.sql
-- Version: 008 (creator_deltas_3d)
--
-- Canonical V6 PR #43 Creator 3-Day Profile Telemetry Deltas:
--   - Adds `delta_reach_3d` and `delta_views_3d` (`BIGINT DEFAULT 0`) to
--     `public.competitor_profiles`, matching `delta_reach_24h` / `delta_views_24h`
--     types, defaults, and nullability.
--   - Strictly idempotent (`ADD COLUMN IF NOT EXISTS`) and `--force`-replay-safe.
-- ============================================================================

ALTER TABLE public.competitor_profiles
  ADD COLUMN IF NOT EXISTS delta_reach_3d BIGINT DEFAULT 0,
  ADD COLUMN IF NOT EXISTS delta_views_3d BIGINT DEFAULT 0;
