-- ============================================================================
-- scripts/migrations/007_v6_schema_hardening_and_sargability.sql
-- Version: 007 (v6_schema_hardening_and_sargability)
-- Rules: LF-only, 0 BOM, 0 BEGIN/COMMIT, 0 CONCURRENTLY, 0 writes to serp_presence, 100% idempotent.
-- ============================================================================

-- 1. Type Hardening: CHAR(32) (bpchar_ops) -> VARCHAR(32) (text_ops)
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'keyword_serp_daily_history'
      AND column_name = 'image_signature' AND data_type = 'character'
  ) THEN
    ALTER TABLE public.keyword_serp_daily_history
      ALTER COLUMN image_signature TYPE VARCHAR(32)
      USING NULLIF(LOWER(BTRIM(image_signature)), '');
  END IF;
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'keyword_popular_pins_history'
      AND column_name = 'image_signature' AND data_type = 'character'
  ) THEN
    ALTER TABLE public.keyword_popular_pins_history
      ALTER COLUMN image_signature TYPE VARCHAR(32)
      USING LOWER(BTRIM(image_signature));
  END IF;
END $$;

-- 2. Demo-Data Pre-Clean & Remediation
UPDATE public.universal_master_pins
SET root_pin_id = NULL
WHERE root_pin_id IS NOT NULL AND root_pin_id::text = pin_id::text;

UPDATE public.universal_master_pins
SET canonical_pin_id = NULL
WHERE canonical_pin_id IS NOT NULL AND canonical_pin_id::text = pin_id::text;

UPDATE public.universal_master_pins
SET
  board_id = COALESCE(NULLIF(BTRIM(board_id), ''), NULLIF(BTRIM(metadata->>'board_id'), '')),
  board_url = COALESCE(NULLIF(BTRIM(board_url), ''), NULLIF(BTRIM(metadata->>'board_url'), '')),
  creation_method = COALESCE(
    NULLIF(BTRIM(creation_method), ''),
    NULLIF(BTRIM(COALESCE(NULLIF(metadata->>'creation_method', ''), NULLIF(metadata->>'method', ''))), '')
  ),
  image_signature = CASE
    WHEN LOWER(BTRIM(COALESCE(image_signature, ''))) ~ '^[0-9a-f]{32}$' THEN LOWER(BTRIM(image_signature))
    WHEN LOWER(BTRIM(COALESCE(metadata->>'image_signature', ''))) ~ '^[0-9a-f]{32}$' THEN LOWER(BTRIM(metadata->>'image_signature'))
    ELSE NULL
  END,
  deleted_at = CASE WHEN pin_status = 'live' THEN NULL ELSE COALESCE(deleted_at, NOW()) END,
  visual_annotations = CASE
    WHEN jsonb_typeof(visual_annotations) <> 'array' THEN '[]'::jsonb
    WHEN jsonb_array_length(visual_annotations) > 9 THEN
      COALESCE((
        SELECT jsonb_agg(e.val ORDER BY e.ord)
        FROM jsonb_array_elements(visual_annotations) WITH ORDINALITY AS e(val, ord)
        WHERE e.ord <= 9
      ), '[]'::jsonb)
    ELSE visual_annotations
  END,
  metadata = (
    CASE
      WHEN jsonb_typeof(metadata) <> 'object' THEN '{}'::jsonb
      WHEN (metadata ? 'annotations_with_links') AND jsonb_typeof(metadata->'annotations_with_links') <> 'array' THEN
        metadata - 'annotations_with_links'
      WHEN jsonb_typeof(metadata->'annotations_with_links') = 'array'
       AND jsonb_array_length(metadata->'annotations_with_links') > 9 THEN
        jsonb_set(
          metadata,
          '{annotations_with_links}',
          COALESCE((
            SELECT jsonb_agg(e.val ORDER BY e.ord)
            FROM jsonb_array_elements(metadata->'annotations_with_links') WITH ORDINALITY AS e(val, ord)
            WHERE e.ord <= 9
          ), '[]'::jsonb),
          false
        )
      ELSE metadata
    END
  ) - ARRAY[
    'save_count', 'repin_count', 'comment_count', 'reaction_count', 'share_count',
    'is_new', 'prev_rank', 'rank_delta', 'daily_save_velocity', 'daily_repin_velocity',
    'saves_24h_delta', 'saves_3d_delta', 'saves_7d_delta', 'delta_saves_24h', 'delta_repins_24h',
    'board_url', 'image_signature', 'method', 'creation_method',
    'board_id', 'is_product', 'is_video', 'is_repin', 'root_pin_id'
  ]
WHERE (image_signature IS NOT NULL AND image_signature !~ '^[0-9a-f]{32}$')
   OR ((pin_status = 'live') <> (deleted_at IS NULL))
   OR jsonb_typeof(visual_annotations) <> 'array'
   OR (jsonb_typeof(visual_annotations) = 'array' AND jsonb_array_length(visual_annotations) > 9)
   OR (jsonb_typeof(metadata) = 'object' AND (
     ((metadata ? 'annotations_with_links') AND jsonb_typeof(metadata->'annotations_with_links') <> 'array')
     OR (jsonb_typeof(metadata->'annotations_with_links') = 'array' AND jsonb_array_length(metadata->'annotations_with_links') > 9)
     OR metadata ?| ARRAY[
       'save_count', 'repin_count', 'comment_count', 'reaction_count', 'share_count',
       'is_new', 'prev_rank', 'rank_delta', 'daily_save_velocity', 'daily_repin_velocity',
       'saves_24h_delta', 'saves_3d_delta', 'saves_7d_delta', 'delta_saves_24h', 'delta_repins_24h',
       'board_url', 'image_signature', 'method', 'creation_method',
       'board_id', 'is_product', 'is_video', 'is_repin', 'root_pin_id'
     ]
   ));

UPDATE public.universal_master_pins
SET clean_domain = clean_domain
WHERE (clean_domain IS NULL) <> is_linkless
   OR (clean_domain IS NOT NULL AND (clean_domain <> LOWER(clean_domain) OR clean_domain LIKE 'www.%'));

UPDATE public.workspace_settings
SET default_serp_top_n = LEAST(50, GREATEST(5, default_serp_top_n))
WHERE default_serp_top_n < 5 OR default_serp_top_n > 50;

UPDATE public.keyword_folders
SET serp_top_n = LEAST(50, GREATEST(5, serp_top_n))
WHERE serp_top_n IS NOT NULL AND (serp_top_n < 5 OR serp_top_n > 50);

UPDATE public.keyword_folder_items
SET serp_top_n = LEAST(50, GREATEST(5, serp_top_n))
WHERE serp_top_n IS NOT NULL AND (serp_top_n < 5 OR serp_top_n > 50);

DELETE FROM public.workspace_watchlist w_www
WHERE w_www.entity_type = 'domain' AND w_www.entity_key LIKE 'www.%'
  AND EXISTS (
    SELECT 1 FROM public.workspace_watchlist w_clean
    WHERE w_clean.workspace_id = w_www.workspace_id AND w_clean.entity_type = 'domain'
      AND w_clean.entity_key = REGEXP_REPLACE(w_www.entity_key, '^www\.', '')
  );

UPDATE public.workspace_watchlist
SET entity_key = REGEXP_REPLACE(entity_key, '^www\.', '')
WHERE entity_type = 'domain' AND entity_key LIKE 'www.%';

UPDATE public.tracked_keywords
SET keyword = BTRIM(keyword)
WHERE keyword <> BTRIM(keyword) AND BTRIM(keyword) <> '';

UPDATE public.competitor_profiles
SET username = LOWER(LTRIM(BTRIM(username), '@'))
WHERE username <> LOWER(LTRIM(BTRIM(username), '@')) AND LOWER(LTRIM(BTRIM(username), '@')) <> '';

UPDATE public.competitor_profiles
SET deleted_at = COALESCE(deleted_at, NOW())
WHERE profile_status = 'removed_404' AND deleted_at IS NULL;

UPDATE public.keyword_popular_pins_history kpph
SET resolved_pin_id = NULL
FROM public.universal_master_pins ump
WHERE kpph.resolved_pin_id IS NOT NULL
  AND ump.pin_id = kpph.resolved_pin_id
  AND ump.image_signature IS NOT NULL
  AND ump.image_signature ~ '^[0-9a-f]{32}$'
  AND kpph.image_signature IS DISTINCT FROM ump.image_signature;

-- 3. Deterministic best_ump 4-Table Signature Backfill + Day-0 History
UPDATE public.keyword_serp_daily_history ksdh
SET image_signature = ump.image_signature
FROM public.universal_master_pins ump
WHERE ksdh.image_signature IS NULL AND ksdh.pin_id IS NOT NULL
  AND ump.pin_id = ksdh.pin_id
  AND ump.image_signature IS NOT NULL AND ump.image_signature ~ '^[0-9a-f]{32}$';

WITH best_ump AS (
  SELECT DISTINCT ON (image_signature) image_signature, pin_id
  FROM public.universal_master_pins
  WHERE pin_status = 'live' AND image_signature IS NOT NULL AND image_signature ~ '^[0-9a-f]{32}$'
  ORDER BY image_signature ASC, COALESCE(save_count, -1) DESC, is_hydrated DESC, pin_id ASC
)
UPDATE public.keyword_popular_pins_history kpph
SET resolved_pin_id = b.pin_id
FROM best_ump b
WHERE kpph.resolved_pin_id IS NULL AND kpph.image_signature = b.image_signature;

UPDATE public.keyword_serp_promoted_pins
SET image_signature = CASE
  WHEN LOWER(BTRIM(COALESCE(image_signature, ''))) ~ '^[0-9a-f]{32}$' THEN LOWER(BTRIM(image_signature))
  ELSE NULL
END
WHERE image_signature IS NOT NULL AND image_signature !~ '^[0-9a-f]{32}$';

WITH best_ump AS (
  SELECT DISTINCT ON (image_signature) image_signature, pin_id
  FROM public.universal_master_pins
  WHERE pin_status = 'live' AND image_signature IS NOT NULL AND image_signature ~ '^[0-9a-f]{32}$'
  ORDER BY image_signature ASC, COALESCE(save_count, -1) DESC, is_hydrated DESC, pin_id ASC
)
UPDATE public.keyword_serp_promoted_pins kspp
SET pin_id = b.pin_id, updated_at = NOW()
FROM best_ump b
WHERE kspp.pin_id IS NULL AND kspp.image_signature IS NOT NULL AND kspp.image_signature = b.image_signature;

WITH best_ump AS (
  SELECT DISTINCT ON (image_signature) image_signature, pin_id
  FROM public.universal_master_pins
  WHERE pin_status = 'live' AND image_signature IS NOT NULL AND image_signature ~ '^[0-9a-f]{32}$'
  ORDER BY image_signature ASC, COALESCE(save_count, -1) DESC, is_hydrated DESC, pin_id ASC
),
matched_ksgu AS (
  SELECT
    u.workspace_id, u.keyword_id, LOWER(BTRIM(u.image_signature)) AS image_signature, b.pin_id,
    u.guest_rank_position, u.prev_guest_rank_position, u.last_known_guest_rank,
    u.guest_seen_count, u.is_displaced, u.displaced_date, u.first_seen_at, u.last_seen_at
  FROM public.keyword_serp_guest_unresolved u
  JOIN best_ump b ON b.image_signature = LOWER(BTRIM(u.image_signature))
  WHERE NOT EXISTS (
    SELECT 1 FROM public.keyword_ignored_pins kip
    WHERE kip.workspace_id = u.workspace_id AND kip.keyword_id = u.keyword_id AND kip.pin_id = b.pin_id
  )
),
deduped_promo AS (
  SELECT DISTINCT ON (workspace_id, keyword_id, pin_id)
    workspace_id, keyword_id, pin_id, image_signature,
    guest_rank_position, prev_guest_rank_position, last_known_guest_rank,
    guest_seen_count, is_displaced, displaced_date, first_seen_at, last_seen_at
  FROM matched_ksgu
  ORDER BY workspace_id ASC, keyword_id ASC, pin_id ASC,
    guest_rank_position ASC NULLS LAST, last_known_guest_rank ASC NULLS LAST
),
upserted_ksp AS (
  INSERT INTO public.keyword_serp_positions (
    workspace_id, keyword_id, pin_id, rank_position, guest_rank_position,
    prev_guest_rank_position, last_known_guest_rank, best_guest_rank, best_guest_rank_at,
    guest_seen_count, guest_first_seen_at, guest_last_seen_at,
    is_displaced, displaced_date, first_seen_at, crawled_at, updated_at
  )
  SELECT
    dp.workspace_id, dp.keyword_id, dp.pin_id, NULL,
    CASE WHEN dp.is_displaced THEN NULL ELSE dp.guest_rank_position END,
    dp.prev_guest_rank_position, COALESCE(dp.last_known_guest_rank, dp.guest_rank_position),
    LEAST(
      CASE WHEN dp.guest_rank_position BETWEEN 1 AND 32767 THEN dp.guest_rank_position::smallint ELSE NULL END,
      CASE WHEN dp.last_known_guest_rank BETWEEN 1 AND 32767 THEN dp.last_known_guest_rank::smallint ELSE NULL END
    ),
    CASE WHEN LEAST(
      CASE WHEN dp.guest_rank_position BETWEEN 1 AND 32767 THEN dp.guest_rank_position::smallint ELSE NULL END,
      CASE WHEN dp.last_known_guest_rank BETWEEN 1 AND 32767 THEN dp.last_known_guest_rank::smallint ELSE NULL END
    ) IS NOT NULL THEN dp.last_seen_at ELSE NULL END,
    GREATEST(1, COALESCE(dp.guest_seen_count, 1)), dp.first_seen_at, dp.last_seen_at,
    (dp.is_displaced OR dp.guest_rank_position IS NULL),
    CASE WHEN (dp.is_displaced OR dp.guest_rank_position IS NULL) THEN COALESCE(dp.displaced_date, NOW()) ELSE NULL END,
    dp.first_seen_at, dp.last_seen_at, NOW()
  FROM deduped_promo dp
  WHERE dp.guest_rank_position >= 1 OR dp.last_known_guest_rank >= 1
  ORDER BY dp.workspace_id ASC, dp.keyword_id ASC, dp.pin_id ASC
  ON CONFLICT (workspace_id, keyword_id, pin_id) DO UPDATE SET
    guest_rank_position = COALESCE(keyword_serp_positions.guest_rank_position, EXCLUDED.guest_rank_position),
    prev_guest_rank_position = COALESCE(keyword_serp_positions.prev_guest_rank_position, EXCLUDED.prev_guest_rank_position),
    last_known_guest_rank = COALESCE(keyword_serp_positions.last_known_guest_rank, EXCLUDED.last_known_guest_rank),
    best_guest_rank = LEAST(keyword_serp_positions.best_guest_rank, EXCLUDED.best_guest_rank),
    best_guest_rank_at = CASE
      WHEN EXCLUDED.best_guest_rank IS NOT NULL
       AND (keyword_serp_positions.best_guest_rank IS NULL OR EXCLUDED.best_guest_rank < keyword_serp_positions.best_guest_rank)
      THEN COALESCE(EXCLUDED.best_guest_rank_at, NOW()) ELSE keyword_serp_positions.best_guest_rank_at
    END,
    guest_seen_count = GREATEST(keyword_serp_positions.guest_seen_count, EXCLUDED.guest_seen_count),
    guest_first_seen_at = LEAST(COALESCE(keyword_serp_positions.guest_first_seen_at, EXCLUDED.guest_first_seen_at), EXCLUDED.guest_first_seen_at),
    guest_last_seen_at = GREATEST(COALESCE(keyword_serp_positions.guest_last_seen_at, EXCLUDED.guest_last_seen_at), EXCLUDED.guest_last_seen_at),
    is_displaced = (keyword_serp_positions.rank_position IS NULL AND COALESCE(keyword_serp_positions.guest_rank_position, EXCLUDED.guest_rank_position) IS NULL),
    displaced_date = CASE
      WHEN keyword_serp_positions.rank_position IS NOT NULL OR COALESCE(keyword_serp_positions.guest_rank_position, EXCLUDED.guest_rank_position) IS NOT NULL THEN NULL
      ELSE COALESCE(keyword_serp_positions.displaced_date, EXCLUDED.displaced_date, NOW())
    END,
    first_seen_at = LEAST(keyword_serp_positions.first_seen_at, EXCLUDED.first_seen_at),
    updated_at = NOW()
  RETURNING workspace_id, keyword_id, pin_id
),
deleted_sig_hist AS (
  DELETE FROM public.keyword_serp_daily_history ksdh
  USING matched_ksgu m
  WHERE ksdh.workspace_id = m.workspace_id AND ksdh.keyword_id = m.keyword_id
    AND ksdh.entity_key = ('sig:' || m.image_signature)
  RETURNING ksdh.workspace_id, ksdh.keyword_id, ksdh.recorded_date, m.pin_id,
    ksdh.image_signature, ksdh.auth_rank, ksdh.guest_rank, ksdh.recorded_at
),
merged_hist AS (
  SELECT
    workspace_id, keyword_id, recorded_date, pin_id, MAX(image_signature) AS image_signature,
    CASE WHEN MIN(auth_rank) BETWEEN 1 AND 32767 THEN MIN(auth_rank)::smallint ELSE NULL END AS auth_rank,
    CASE WHEN MIN(guest_rank) BETWEEN 1 AND 32767 THEN MIN(guest_rank)::smallint ELSE NULL END AS guest_rank,
    MAX(recorded_at) AS recorded_at
  FROM (
    SELECT workspace_id, keyword_id, recorded_date, pin_id, image_signature, auth_rank, guest_rank, recorded_at FROM deleted_sig_hist
    UNION ALL
    SELECT
      dp.workspace_id, dp.keyword_id, (COALESCE(dp.last_seen_at, NOW()) AT TIME ZONE 'UTC')::date,
      dp.pin_id, dp.image_signature, NULL::smallint,
      CASE WHEN COALESCE(dp.guest_rank_position, dp.last_known_guest_rank) BETWEEN 1 AND 32767
        THEN COALESCE(dp.guest_rank_position, dp.last_known_guest_rank)::smallint ELSE NULL END,
      COALESCE(dp.last_seen_at, NOW())
    FROM deduped_promo dp
    WHERE COALESCE(dp.guest_rank_position, dp.last_known_guest_rank) BETWEEN 1 AND 32767
  ) raw_h
  GROUP BY workspace_id, keyword_id, recorded_date, pin_id
),
upserted_hist AS (
  INSERT INTO public.keyword_serp_daily_history (
    workspace_id, keyword_id, recorded_date, entity_key, pin_id, image_signature, auth_rank, guest_rank, recorded_at
  )
  SELECT mh.workspace_id, mh.keyword_id, mh.recorded_date, mh.pin_id, mh.pin_id,
    mh.image_signature, mh.auth_rank, mh.guest_rank, mh.recorded_at
  FROM merged_hist mh
  ORDER BY mh.workspace_id ASC, mh.keyword_id ASC, mh.recorded_date ASC, mh.pin_id ASC
  ON CONFLICT (workspace_id, keyword_id, recorded_date, entity_key) DO UPDATE SET
    pin_id = COALESCE(keyword_serp_daily_history.pin_id, EXCLUDED.pin_id),
    image_signature = COALESCE(keyword_serp_daily_history.image_signature, EXCLUDED.image_signature),
    auth_rank = LEAST(keyword_serp_daily_history.auth_rank, EXCLUDED.auth_rank),
    guest_rank = LEAST(keyword_serp_daily_history.guest_rank, EXCLUDED.guest_rank),
    recorded_at = GREATEST(keyword_serp_daily_history.recorded_at, EXCLUDED.recorded_at)
)
DELETE FROM public.keyword_serp_guest_unresolved u
USING matched_ksgu m
WHERE u.workspace_id = m.workspace_id AND u.keyword_id = m.keyword_id AND LOWER(BTRIM(u.image_signature)) = m.image_signature;

-- 3e. Day-0 keyword_serp_daily_history backfill for active resolved KSP rows lacking history
INSERT INTO public.keyword_serp_daily_history (
  workspace_id, keyword_id, recorded_date, entity_key, pin_id, image_signature, auth_rank, guest_rank, recorded_at
)
SELECT
  ksp.workspace_id, ksp.keyword_id,
  (COALESCE(ksp.crawled_at, ksp.updated_at, NOW()) AT TIME ZONE 'UTC')::date,
  ksp.pin_id, ksp.pin_id,
  CASE WHEN ump.image_signature ~ '^[0-9a-f]{32}$' THEN ump.image_signature ELSE NULL END,
  CASE WHEN ksp.rank_position BETWEEN 1 AND 32767 THEN ksp.rank_position::smallint ELSE NULL END,
  CASE WHEN ksp.guest_rank_position BETWEEN 1 AND 32767 THEN ksp.guest_rank_position::smallint ELSE NULL END,
  COALESCE(ksp.crawled_at, ksp.updated_at, NOW())
FROM public.keyword_serp_positions ksp
JOIN public.universal_master_pins ump ON ump.pin_id = ksp.pin_id
WHERE (ksp.rank_position BETWEEN 1 AND 32767 OR ksp.guest_rank_position BETWEEN 1 AND 32767)
  AND NOT EXISTS (
    SELECT 1 FROM public.keyword_serp_daily_history ex
    WHERE ex.workspace_id = ksp.workspace_id AND ex.keyword_id = ksp.keyword_id AND ex.pin_id = ksp.pin_id
  )
ORDER BY ksp.workspace_id ASC, ksp.keyword_id ASC, ksp.pin_id ASC
ON CONFLICT (workspace_id, keyword_id, recorded_date, entity_key) DO NOTHING;

-- 3f. Day-0 keyword_serp_daily_history backfill for active unresolved KSGU rows lacking history
INSERT INTO public.keyword_serp_daily_history (
  workspace_id, keyword_id, recorded_date, entity_key, pin_id, image_signature, auth_rank, guest_rank, recorded_at
)
SELECT
  ksgu.workspace_id, ksgu.keyword_id,
  (COALESCE(ksgu.last_seen_at, ksgu.first_seen_at, NOW()) AT TIME ZONE 'UTC')::date,
  ('sig:' || LOWER(BTRIM(ksgu.image_signature))), NULL,
  LOWER(BTRIM(ksgu.image_signature)), NULL::smallint,
  ksgu.guest_rank_position::smallint,
  COALESCE(ksgu.last_seen_at, ksgu.first_seen_at, NOW())
FROM public.keyword_serp_guest_unresolved ksgu
WHERE ksgu.is_displaced = FALSE
  AND ksgu.guest_rank_position BETWEEN 1 AND 32767
  AND LOWER(BTRIM(ksgu.image_signature)) ~ '^[0-9a-f]{32}$'
  AND NOT EXISTS (
    SELECT 1 FROM public.keyword_serp_daily_history ex
    WHERE ex.workspace_id = ksgu.workspace_id
      AND ex.keyword_id = ksgu.keyword_id
      AND ex.entity_key = ('sig:' || LOWER(BTRIM(ksgu.image_signature)))
  )
ORDER BY ksgu.workspace_id ASC, ksgu.keyword_id ASC, LOWER(BTRIM(ksgu.image_signature)) ASC
ON CONFLICT (workspace_id, keyword_id, recorded_date, entity_key) DO NOTHING;

-- 4. Hard PostgreSQL 16 CHECK Constraints
ALTER TABLE public.workspace_settings DROP CONSTRAINT IF EXISTS chk_ws_settings_top_n;
ALTER TABLE public.workspace_settings ADD CONSTRAINT chk_ws_settings_top_n CHECK (default_serp_top_n BETWEEN 5 AND 50);
ALTER TABLE public.keyword_folders DROP CONSTRAINT IF EXISTS chk_kf_serp_top_n;
ALTER TABLE public.keyword_folders ADD CONSTRAINT chk_kf_serp_top_n CHECK (serp_top_n IS NULL OR serp_top_n BETWEEN 5 AND 50);
ALTER TABLE public.keyword_folder_items DROP CONSTRAINT IF EXISTS chk_kfi_serp_top_n;
ALTER TABLE public.keyword_folder_items ADD CONSTRAINT chk_kfi_serp_top_n CHECK (serp_top_n IS NULL OR serp_top_n BETWEEN 5 AND 50);

DO $$
DECLARE
  c RECORD;
BEGIN
  FOR c IN
    SELECT * FROM (VALUES
      ('public.universal_master_pins', 'chk_ump_no_self_root', 'root_pin_id IS NULL OR root_pin_id::text <> pin_id::text'),
      ('public.universal_master_pins', 'chk_ump_no_self_canonical', 'canonical_pin_id IS NULL OR canonical_pin_id::text <> pin_id::text'),
      ('public.universal_master_pins', 'chk_ump_va_max9', 'jsonb_typeof(visual_annotations) = ''array'' AND jsonb_array_length(visual_annotations) <= 9'),
      ('public.universal_master_pins', 'chk_ump_meta_awl_max9', 'NOT (metadata ? ''annotations_with_links'') OR (jsonb_typeof(metadata->''annotations_with_links'') = ''array'' AND jsonb_array_length(metadata->''annotations_with_links'') <= 9)'),
      ('public.universal_master_pins', 'chk_ump_no_volatile_meta', 'NOT (metadata ?| ARRAY[''save_count'',''repin_count'',''comment_count'',''reaction_count'',''share_count'',''is_new'',''prev_rank'',''rank_delta'',''daily_save_velocity'',''daily_repin_velocity'',''saves_24h_delta'',''saves_3d_delta'',''saves_7d_delta'',''delta_saves_24h'',''delta_repins_24h''])'),
      ('public.universal_master_pins', 'chk_ump_no_mirror_meta', 'NOT (metadata ?| ARRAY[''board_url'',''image_signature'',''method'',''creation_method'',''board_id'',''is_product'',''is_video'',''is_repin'',''root_pin_id''])'),
      ('public.universal_master_pins', 'chk_ump_status_deleted_sync', '(pin_status = ''live'' AND deleted_at IS NULL) OR (pin_status <> ''live'' AND deleted_at IS NOT NULL)'),
      ('public.universal_master_pins', 'chk_ump_clean_domain_no_www', 'clean_domain IS NULL OR (clean_domain = LOWER(clean_domain) AND clean_domain NOT LIKE ''www.%'')'),
      ('public.universal_master_pins', 'chk_ump_image_sig_hex32', 'image_signature IS NULL OR image_signature ~ ''^[0-9a-f]{32}$'''),
      ('public.universal_master_pins', 'chk_ump_linkless_domain_coherence', '(clean_domain IS NULL AND is_linkless = TRUE) OR (clean_domain IS NOT NULL AND is_linkless = FALSE)'),
      ('public.workspace_watchlist', 'chk_ww_domain_no_www', 'entity_type <> ''domain'' OR entity_key NOT LIKE ''www.%'''),
      ('public.tracked_keywords', 'chk_tk_trimmed_nonempty', 'keyword = BTRIM(keyword) AND keyword <> '''''),
      ('public.competitor_profiles', 'chk_cp_canon_username', 'username = LOWER(BTRIM(username)) AND username NOT LIKE ''@%'' AND username <> '''''),
      ('public.competitor_profiles', 'chk_cp_404_deleted_sync', '(profile_status = ''removed_404'' AND deleted_at IS NOT NULL) OR profile_status <> ''removed_404'''),
      ('public.keyword_popular_pins_history', 'chk_kpph_slot_rank', 'slot_rank BETWEEN 1 AND 25'),
      ('public.keyword_popular_pins_history', 'chk_kpph_image_sig', 'image_signature ~ ''^[0-9a-f]{32}$'''),
      ('public.keyword_popular_pins_history', 'chk_kpph_resolved_pin', 'resolved_pin_id IS NULL OR resolved_pin_id ~ ''^[0-9]{10,30}$''')
    ) AS t(tbl, cname, expr)
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = c.cname AND conrelid = c.tbl::regclass) THEN
      EXECUTE format('ALTER TABLE %s ADD CONSTRAINT %I CHECK (%s)', c.tbl, c.cname, c.expr);
    END IF;
  END LOOP;
END $$;

-- 5. Verified Dead Column Drops
ALTER TABLE public.newborn_run_candidates DROP COLUMN IF EXISTS golden_score_in_run;
ALTER TABLE public.domain_intelligence_rollup DROP COLUMN IF EXISTS arbitrage_score;
ALTER TABLE public.cluster_arbitrage_metrics
  DROP CONSTRAINT IF EXISTS chk_cam_centroids_arr,
  DROP CONSTRAINT IF EXISTS chk_cam_tokens_arr,
  DROP COLUMN IF EXISTS product_count,
  DROP COLUMN IF EXISTS commercial_gap_ratio,
  DROP COLUMN IF EXISTS winning_color_centroids,
  DROP COLUMN IF EXISTS high_save_tokens;
ALTER TABLE public.competitor_profiles DROP COLUMN IF EXISTS activity_status;

-- 6. SARGable Index Additions, Partial-Index Simplification & Verified 0-Scan Drops
CREATE INDEX IF NOT EXISTS idx_kspp_ws_sig
  ON public.keyword_serp_promoted_pins (workspace_id, image_signature)
  WHERE image_signature IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_kspp_sig_unlinked
  ON public.keyword_serp_promoted_pins (image_signature)
  WHERE image_signature IS NOT NULL AND pin_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_kspp_ws_pin
  ON public.keyword_serp_promoted_pins (workspace_id, pin_id)
  WHERE pin_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_cdp_ws_pin
  ON public.campaign_dismissed_pins (workspace_id, pin_id);

DROP INDEX IF EXISTS public.idx_ump_image_signature;
CREATE INDEX idx_ump_image_signature
  ON public.universal_master_pins (image_signature)
  WHERE image_signature IS NOT NULL;

DROP INDEX IF EXISTS public.idx_fpd_domain;
DROP INDEX IF EXISTS public.idx_kfi_newborn_due;
DROP INDEX IF EXISTS public.idx_wnp_first_run;
DROP INDEX IF EXISTS public.idx_nkc_ws_folder;
