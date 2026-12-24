-- ============================================================================
-- scripts/migrations/009_purge_ghost_metadata_and_dead_gains.sql
-- Version: 009 (purge_ghost_metadata_and_dead_gains)
--
-- Canonical V6 PR #44 Ghost Folder Metadata Scrub & Dead Rolling-Gains Drop:
--   - Removes all 13 retired legacy ghost keys from `public.keyword_folders.metadata`
--     while strictly preserving live Taxonomy Studio metadata keys
--     (`taxonomy_refresh_days`, `taxonomy_scope_include_related`,
--      `taxonomy_last_synced_at`, `taxonomy_sync_summary`) and `dismissed_creators`.
--   - Drops dead rolling-window columns (`gains_5d`, `gains_10d`, `gains_15d`)
--     from `public.universal_master_pins` while strictly preserving `gains_7d`
--     and leaving `universal_master_pins.metadata->>'status'` untouched.
--   - Drops Migration 008's `DEFAULT 0` on `competitor_profiles.{delta_reach_3d,delta_views_3d}`
--     so un-baselined `<3d` / unsynced creators store authentic `NULL`, and resets
--     un-baselined `0`-defaulted rows lacking any `recorded_date <= today - 3` snapshot.
--
-- Rules:
--   - Strictly LF-only (\n), zero CRLF/CR bytes, zero UTF-8 BOM.
--   - Strictly transactional (managed by scripts/migrate.mjs; 0 BEGIN/COMMIT).
--   - Zero CONCURRENTLY statements, zero matviews, zero new triggers.
--   - 100% idempotent on fresh DB, live V6 upgrade, and `--force` replays.
-- ============================================================================

-- 1. Scrub all 13 retired legacy ghost keys from keyword_folders.metadata
UPDATE public.keyword_folders
SET metadata = metadata - ARRAY[
  'status',
  'auto_discover_creators',
  'pause_competitors',
  'pause_crawlers',
  'is_crawler_paused',
  'crawler_paused',
  'block_fleet',
  'block_gha_fleet',
  'pause_newborn',
  'serp_top_n_inherited',
  'enable_serp_harvest',
  'max_serp_pins',
  'max_catalog_inspect'
]
WHERE jsonb_typeof(metadata) = 'object'
  AND metadata ?| ARRAY[
    'status',
    'auto_discover_creators',
    'pause_competitors',
    'pause_crawlers',
    'is_crawler_paused',
    'crawler_paused',
    'block_fleet',
    'block_gha_fleet',
    'pause_newborn',
    'serp_top_n_inherited',
    'enable_serp_harvest',
    'max_serp_pins',
    'max_catalog_inspect'
  ];

-- 2. Drop dead 5d/10d/15d rolling-gains columns from universal_master_pins (preserve gains_7d)
ALTER TABLE public.universal_master_pins
  DROP COLUMN IF EXISTS gains_5d,
  DROP COLUMN IF EXISTS gains_10d,
  DROP COLUMN IF EXISTS gains_15d;

-- 3. Make 3-day creator deltas truly nullable (drop Migration 008 DEFAULT 0)
ALTER TABLE public.competitor_profiles
  ALTER COLUMN delta_reach_3d DROP DEFAULT,
  ALTER COLUMN delta_views_3d DROP DEFAULT;

-- 4. Reset un-baselined 0-defaulted 3-day creator deltas to NULL (preserve authentic baselined 0)
UPDATE public.competitor_profiles cp
SET delta_reach_3d = CASE WHEN cp.delta_reach_3d = 0 THEN NULL ELSE cp.delta_reach_3d END,
    delta_views_3d = CASE WHEN cp.delta_views_3d = 0 THEN NULL ELSE cp.delta_views_3d END
WHERE (cp.delta_reach_3d = 0 OR cp.delta_views_3d = 0)
  AND NOT EXISTS (
    SELECT 1
    FROM public.competitor_history_snapshots chs
    WHERE chs.competitor_id = cp.id
      AND chs.recorded_date <= ((NOW() AT TIME ZONE 'UTC')::date - 3)
  );
