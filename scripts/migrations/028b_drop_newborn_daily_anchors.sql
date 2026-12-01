-- ============================================================================
-- scripts/migrations/028b_drop_newborn_daily_anchors.sql
-- Version: 028b (drop_newborn_daily_anchors)
--
-- Wave 6 Transactional Cleanup:
--   1. Idempotently backfills any remaining active rows from legacy
--      `public.newborn_daily_anchors` into the canonical V4 tracking tables:
--      - folder-linked rows (with valid `universal_master_pins` & `keyword_folders`)
--        -> `public.campaign_tracked_pins` (`source_type = 'newborn'`)
--      - standalone folder-less rows (with valid `universal_master_pins`)
--        -> `public.workspace_watchlist` (`workspace_id = 1`, `entity_type = 'pin'`)
--   2. Asserts zero eligible active anchor rows remain unmigrated before dropping.
--   3. Drops `public.newborn_daily_anchors` cleanly.
--
-- Strictly transactional, LF-only, zero BEGIN/COMMIT, zero CONCURRENTLY, 100% idempotent.
-- ============================================================================

DO $$
DECLARE
  missing_folder_count INTEGER := 0;
  missing_standalone_count INTEGER := 0;
  has_default_ws BOOLEAN := FALSE;
BEGIN
  IF to_regclass('public.newborn_daily_anchors') IS NULL THEN
    RETURN;
  END IF;

  INSERT INTO public.campaign_tracked_pins (
    folder_id,
    workspace_id,
    pin_id,
    source_type,
    source_ref,
    is_active,
    added_at,
    seed_query
  )
  SELECT
    nda.folder_id,
    kf.workspace_id,
    nda.pin_id,
    'newborn'::text AS source_type,
    'migration_028b_anchor_retire'::text AS source_ref,
    TRUE AS is_active,
    COALESCE(nda.promoted_at, nda.updated_at, NOW()) AS added_at,
    nda.seed_query
  FROM public.newborn_daily_anchors nda
  JOIN public.universal_master_pins ump ON ump.pin_id = nda.pin_id
  JOIN public.keyword_folders kf ON kf.id = nda.folder_id
  WHERE nda.is_active = TRUE
    AND nda.folder_id IS NOT NULL
    AND nda.pin_id ~ '^[0-9]{6,30}$'
  ON CONFLICT (folder_id, pin_id, source_type) DO UPDATE SET
    is_active = TRUE,
    seed_query = COALESCE(NULLIF(EXCLUDED.seed_query, ''), campaign_tracked_pins.seed_query);

  SELECT EXISTS (SELECT 1 FROM public.workspaces WHERE id = 1) INTO has_default_ws;
  IF has_default_ws THEN
    INSERT INTO public.workspace_watchlist (
      workspace_id,
      entity_type,
      entity_key,
      creator_tracking_mode,
      notes,
      added_from_folder_id,
      created_at,
      updated_at
    )
    SELECT
      1 AS workspace_id,
      'pin'::text AS entity_type,
      nda.pin_id AS entity_key,
      'metrics_only'::text AS creator_tracking_mode,
      COALESCE(NULLIF(nda.notes, ''), 'Migrated from newborn_daily_anchors (028b)') AS notes,
      NULL AS added_from_folder_id,
      COALESCE(nda.promoted_at, NOW()) AS created_at,
      COALESCE(nda.updated_at, NOW()) AS updated_at
    FROM public.newborn_daily_anchors nda
    JOIN public.universal_master_pins ump ON ump.pin_id = nda.pin_id
    WHERE nda.is_active = TRUE
      AND nda.folder_id IS NULL
      AND nda.pin_id ~ '^[0-9]{6,30}$'
    ON CONFLICT (workspace_id, entity_type, entity_key) DO NOTHING;
  END IF;

  SELECT COUNT(*)::int INTO missing_folder_count
  FROM public.newborn_daily_anchors nda
  JOIN public.universal_master_pins ump ON ump.pin_id = nda.pin_id
  JOIN public.keyword_folders kf ON kf.id = nda.folder_id
  WHERE nda.is_active = TRUE
    AND nda.folder_id IS NOT NULL
    AND nda.pin_id ~ '^[0-9]{6,30}$'
    AND NOT EXISTS (
      SELECT 1
      FROM public.campaign_tracked_pins ctp
      WHERE ctp.folder_id = nda.folder_id
        AND ctp.pin_id = nda.pin_id
        AND ctp.is_active = TRUE
    );

  IF has_default_ws THEN
    SELECT COUNT(*)::int INTO missing_standalone_count
    FROM public.newborn_daily_anchors nda
    JOIN public.universal_master_pins ump ON ump.pin_id = nda.pin_id
    WHERE nda.is_active = TRUE
      AND nda.folder_id IS NULL
      AND nda.pin_id ~ '^[0-9]{6,30}$'
      AND NOT EXISTS (
        SELECT 1
        FROM public.workspace_watchlist ww
        WHERE ww.workspace_id = 1
          AND ww.entity_type = 'pin'
          AND ww.entity_key = nda.pin_id
      );
  END IF;

  IF missing_folder_count > 0 OR missing_standalone_count > 0 THEN
    RAISE EXCEPTION
      'Refusing to drop newborn_daily_anchors: unmigrated folder rows=%, standalone rows=%',
      missing_folder_count,
      missing_standalone_count
      USING ERRCODE = 'P0001';
  END IF;
END $$;

DROP TABLE IF EXISTS public.newborn_daily_anchors;
