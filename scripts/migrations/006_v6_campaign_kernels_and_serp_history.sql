-- ============================================================================
-- scripts/migrations/006_v6_campaign_kernels_and_serp_history.sql
-- Version: 006 (v6_campaign_kernels_and_serp_history)
--
-- V6 Core Unification Migration:
--   1. New tables: keyword_serp_daily_history, keyword_popular_pins_history, campaign_dismissed_pins
--   2. universal_master_pins entity status (pin_status, deleted_at) + backfill + partial index
--   3. competitor_profiles status (profile_status, deleted_at; keeps activity_status) + backfill + partial index
--   4. keyword_serp_positions monotonic best_auth_rank / best_guest_rank + timestamps
--   5. Orphan workspace_keywords -> "General Campaign" backfill + legacy newborn dismissal backfill
--   6. Guarded workspace_keywords.popular_pins -> keyword_popular_pins_history backfill & DROP COLUMN
--   7. DROP TABLE public.pin_visual_search_cache CASCADE (36 + 3 - 1 = 38 public base tables)
--   8. Legacy 'seed:' prefix cleanup + numeric CHECK constraints on seed/candidate pin IDs
--   9. 9-tag trim on visual_annotations & annotations_with_links + 13 forbidden metadata key strip
--
-- Rules:
--   - Strictly LF-only (\n), zero CRLF/CR bytes, zero UTF-8 BOM.
--   - Zero explicit BEGIN/COMMIT, zero CREATE INDEX CONCURRENTLY.
--   - 100% idempotent across repeated executions.
-- ============================================================================

-- 1. New Table: public.keyword_serp_daily_history
CREATE TABLE IF NOT EXISTS public.keyword_serp_daily_history (
  workspace_id INTEGER NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  keyword_id INTEGER NOT NULL REFERENCES public.tracked_keywords(id) ON DELETE CASCADE,
  recorded_date DATE NOT NULL DEFAULT ((NOW() AT TIME ZONE 'UTC')::date),
  entity_key TEXT NOT NULL CONSTRAINT chk_ksdh_entity_key CHECK (
    entity_key ~ '^[0-9]{10,30}$' OR entity_key ~ '^sig:[0-9a-f]{32}$'
  ),
  pin_id VARCHAR(64) CONSTRAINT chk_ksdh_pin_id CHECK (
    pin_id IS NULL OR pin_id ~ '^[0-9]{10,30}$'
  ),
  image_signature CHAR(32) CONSTRAINT chk_ksdh_image_sig CHECK (
    image_signature IS NULL OR image_signature ~ '^[0-9a-f]{32}$'
  ),
  auth_rank SMALLINT CONSTRAINT chk_ksdh_auth_rank CHECK (
    auth_rank IS NULL OR auth_rank >= 1
  ),
  guest_rank SMALLINT CONSTRAINT chk_ksdh_guest_rank CHECK (
    guest_rank IS NULL OR guest_rank >= 1
  ),
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, keyword_id, recorded_date, entity_key)
) WITH (fillfactor = 80);

CREATE INDEX IF NOT EXISTS idx_ksdh_ws_pin_date
  ON public.keyword_serp_daily_history (workspace_id, pin_id, recorded_date DESC)
  WHERE pin_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_ksdh_ws_sig_date
  ON public.keyword_serp_daily_history (workspace_id, image_signature, recorded_date DESC)
  WHERE image_signature IS NOT NULL;

-- 2. New Table: public.keyword_popular_pins_history
CREATE TABLE IF NOT EXISTS public.keyword_popular_pins_history (
  keyword_id INTEGER NOT NULL REFERENCES public.tracked_keywords(id) ON DELETE CASCADE,
  country CHAR(2) NOT NULL DEFAULT 'US',
  recorded_date DATE NOT NULL DEFAULT ((NOW() AT TIME ZONE 'UTC')::date),
  slot_rank SMALLINT NOT NULL CONSTRAINT chk_kpph_slot_rank CHECK (slot_rank BETWEEN 1 AND 25),
  image_signature CHAR(32) NOT NULL CONSTRAINT chk_kpph_image_sig CHECK (
    image_signature ~ '^[0-9a-f]{32}$'
  ),
  image_url TEXT NOT NULL,
  resolved_pin_id VARCHAR(64) CONSTRAINT chk_kpph_resolved_pin CHECK (
    resolved_pin_id IS NULL OR resolved_pin_id ~ '^[0-9]{10,30}$'
  ),
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (keyword_id, country, recorded_date, slot_rank)
) WITH (fillfactor = 80);

CREATE INDEX IF NOT EXISTS idx_kpph_image_sig_date
  ON public.keyword_popular_pins_history (image_signature, recorded_date DESC);

CREATE INDEX IF NOT EXISTS idx_kpph_resolved_pin_date
  ON public.keyword_popular_pins_history (resolved_pin_id, recorded_date DESC)
  WHERE resolved_pin_id IS NOT NULL;

-- 3. New Table: public.campaign_dismissed_pins
CREATE TABLE IF NOT EXISTS public.campaign_dismissed_pins (
  workspace_id INTEGER NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  folder_id INTEGER NOT NULL REFERENCES public.keyword_folders(id) ON DELETE CASCADE,
  pin_id VARCHAR(64) NOT NULL CONSTRAINT chk_cdp_pin_id CHECK (pin_id ~ '^[0-9]{10,30}$'),
  dismissed_source VARCHAR(32) NOT NULL DEFAULT 'manual',
  dismissed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, folder_id, pin_id),
  CONSTRAINT fk_cdp_folder_workspace
    FOREIGN KEY (folder_id, workspace_id)
    REFERENCES public.keyword_folders (id, workspace_id)
    ON DELETE CASCADE
) WITH (fillfactor = 80);

-- 4. universal_master_pins: pin_status & deleted_at + backfill + partial index
ALTER TABLE public.universal_master_pins
  ADD COLUMN IF NOT EXISTS pin_status VARCHAR(20) NOT NULL DEFAULT 'live',
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ NULL;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_ump_pin_status'
      AND conrelid = 'public.universal_master_pins'::regclass
  ) THEN
    ALTER TABLE public.universal_master_pins
      ADD CONSTRAINT chk_ump_pin_status
      CHECK (pin_status IN ('live', 'archived_404', 'deleted_404', 'deleted_410'));
  END IF;
END $$;

UPDATE public.universal_master_pins
SET
  pin_status = CASE
    WHEN LOWER(BTRIM(COALESCE(metadata->>'deleted_status', ''))) IN ('410', 'deleted_410')
      OR LOWER(BTRIM(COALESCE(metadata->>'pin_status', ''))) = 'deleted_410'
      OR LOWER(BTRIM(COALESCE(metadata->>'status', ''))) = 'deleted_410'
      THEN 'deleted_410'
    WHEN LOWER(BTRIM(COALESCE(metadata->>'deleted_status', ''))) = 'archived_404'
      OR LOWER(BTRIM(COALESCE(metadata->>'pin_status', ''))) = 'archived_404'
      OR LOWER(BTRIM(COALESCE(metadata->>'status', ''))) = 'archived_404'
      THEN 'archived_404'
    ELSE 'deleted_404'
  END,
  deleted_at = COALESCE(
    deleted_at,
    CASE
      WHEN (metadata->>'deleted_at') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}'
      THEN (metadata->>'deleted_at')::timestamptz
      ELSE NULL
    END,
    NOW()
  )
WHERE jsonb_typeof(metadata) = 'object'
  AND pin_status = 'live'
  AND (
    LOWER(BTRIM(COALESCE(metadata->>'is_deleted', ''))) = 'true'
    OR LOWER(BTRIM(COALESCE(metadata->>'is_tombstoned', ''))) = 'true'
    OR LOWER(BTRIM(COALESCE(metadata->>'deleted_status', ''))) IN ('404', '410', 'archived_404', 'deleted_404', 'deleted_410')
    OR LOWER(BTRIM(COALESCE(metadata->>'pin_status', ''))) IN ('archived_404', 'deleted_404', 'deleted_410')
    OR LOWER(BTRIM(COALESCE(metadata->>'status', ''))) IN ('archived_404', 'deleted_404', 'deleted_410')
  );

CREATE INDEX IF NOT EXISTS idx_ump_pin_status
  ON public.universal_master_pins (pin_status)
  WHERE pin_status <> 'live';

-- 5. competitor_profiles: profile_status & deleted_at (keep activity_status untouched)
ALTER TABLE public.competitor_profiles
  ADD COLUMN IF NOT EXISTS profile_status VARCHAR(20) NOT NULL DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ NULL;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_cp_profile_status'
      AND conrelid = 'public.competitor_profiles'::regclass
  ) THEN
    ALTER TABLE public.competitor_profiles
      ADD CONSTRAINT chk_cp_profile_status
      CHECK (profile_status IN ('active', 'personal', 'removed_404'));
  END IF;
END $$;

UPDATE public.competitor_profiles
SET
  profile_status = CASE
    WHEN LOWER(BTRIM(COALESCE(activity_status, ''))) = 'removed_404'
      OR (jsonb_typeof(metadata) = 'object' AND (
        LOWER(BTRIM(COALESCE(metadata->>'profile_status', ''))) IN ('removed_404', 'not_found', 'gone')
        OR LOWER(BTRIM(COALESCE(metadata->>'deleted_status', ''))) IN ('404', '410')
      ))
      THEN 'removed_404'
    WHEN jsonb_typeof(metadata) = 'object' AND (
        LOWER(BTRIM(COALESCE(metadata->>'profile_status', ''))) = 'personal'
        OR LOWER(BTRIM(COALESCE(metadata->>'account_kind', ''))) = 'personal'
        OR LOWER(BTRIM(COALESCE(metadata->>'is_personal', ''))) = 'true'
        OR LOWER(BTRIM(COALESCE(metadata->>'is_personal_account', ''))) = 'true'
      )
      THEN 'personal'
    ELSE 'active'
  END,
  deleted_at = CASE
    WHEN LOWER(BTRIM(COALESCE(activity_status, ''))) = 'removed_404'
      OR (jsonb_typeof(metadata) = 'object' AND (
        LOWER(BTRIM(COALESCE(metadata->>'profile_status', ''))) IN ('removed_404', 'not_found', 'gone')
        OR LOWER(BTRIM(COALESCE(metadata->>'deleted_status', ''))) IN ('404', '410')
      ))
      THEN COALESCE(
        deleted_at,
        CASE WHEN jsonb_typeof(metadata) = 'object' AND (metadata->>'deleted_at') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' THEN (metadata->>'deleted_at')::timestamptz ELSE NULL END,
        CASE WHEN jsonb_typeof(metadata) = 'object' AND (metadata->>'removed_at') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' THEN (metadata->>'removed_at')::timestamptz ELSE NULL END,
        NOW()
      )
    ELSE deleted_at
  END
WHERE profile_status = 'active'
  AND (
    LOWER(BTRIM(COALESCE(activity_status, ''))) = 'removed_404'
    OR (
      jsonb_typeof(metadata) = 'object'
      AND (
        LOWER(BTRIM(COALESCE(metadata->>'profile_status', ''))) IN ('removed_404', 'not_found', 'gone', 'personal')
        OR LOWER(BTRIM(COALESCE(metadata->>'account_kind', ''))) = 'personal'
        OR LOWER(BTRIM(COALESCE(metadata->>'is_personal', ''))) = 'true'
        OR LOWER(BTRIM(COALESCE(metadata->>'is_personal_account', ''))) = 'true'
        OR LOWER(BTRIM(COALESCE(metadata->>'deleted_status', ''))) IN ('404', '410')
      )
    )
  );

CREATE INDEX IF NOT EXISTS idx_cp_profile_status
  ON public.competitor_profiles (profile_status)
  WHERE profile_status <> 'active';

-- 6. keyword_serp_positions: best_auth_rank / best_guest_rank + timestamps
ALTER TABLE public.keyword_serp_positions
  ADD COLUMN IF NOT EXISTS best_auth_rank SMALLINT NULL,
  ADD COLUMN IF NOT EXISTS best_auth_rank_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS best_guest_rank SMALLINT NULL,
  ADD COLUMN IF NOT EXISTS best_guest_rank_at TIMESTAMPTZ NULL;

UPDATE public.keyword_serp_positions
SET
  best_auth_rank = LEAST(
    best_auth_rank,
    CASE WHEN rank_position BETWEEN 1 AND 32767 THEN rank_position::smallint ELSE NULL END,
    CASE WHEN prev_rank_position BETWEEN 1 AND 32767 THEN prev_rank_position::smallint ELSE NULL END,
    CASE WHEN last_known_rank BETWEEN 1 AND 32767 THEN last_known_rank::smallint ELSE NULL END
  ),
  best_auth_rank_at = COALESCE(
    best_auth_rank_at,
    CASE
      WHEN LEAST(
        CASE WHEN rank_position BETWEEN 1 AND 32767 THEN rank_position::smallint ELSE NULL END,
        CASE WHEN prev_rank_position BETWEEN 1 AND 32767 THEN prev_rank_position::smallint ELSE NULL END,
        CASE WHEN last_known_rank BETWEEN 1 AND 32767 THEN last_known_rank::smallint ELSE NULL END
      ) IS NOT NULL
      THEN COALESCE(auth_last_seen_at, crawled_at, first_seen_at)
      ELSE NULL
    END
  ),
  best_guest_rank = LEAST(
    best_guest_rank,
    CASE WHEN guest_rank_position BETWEEN 1 AND 32767 THEN guest_rank_position::smallint ELSE NULL END,
    CASE WHEN prev_guest_rank_position BETWEEN 1 AND 32767 THEN prev_guest_rank_position::smallint ELSE NULL END,
    CASE WHEN last_known_guest_rank BETWEEN 1 AND 32767 THEN last_known_guest_rank::smallint ELSE NULL END
  ),
  best_guest_rank_at = COALESCE(
    best_guest_rank_at,
    CASE
      WHEN LEAST(
        CASE WHEN guest_rank_position BETWEEN 1 AND 32767 THEN guest_rank_position::smallint ELSE NULL END,
        CASE WHEN prev_guest_rank_position BETWEEN 1 AND 32767 THEN prev_guest_rank_position::smallint ELSE NULL END,
        CASE WHEN last_known_guest_rank BETWEEN 1 AND 32767 THEN last_known_guest_rank::smallint ELSE NULL END
      ) IS NOT NULL
      THEN COALESCE(guest_last_seen_at, guest_first_seen_at, crawled_at)
      ELSE NULL
    END
  )
WHERE (rank_position IS NOT NULL OR prev_rank_position IS NOT NULL OR last_known_rank IS NOT NULL
   OR guest_rank_position IS NOT NULL OR prev_guest_rank_position IS NOT NULL OR last_known_guest_rank IS NOT NULL)
  AND (best_auth_rank IS NULL OR best_guest_rank IS NULL);

-- 7. Orphan workspace_keywords -> "General Campaign" folder backfill + legacy newborn dismissals
DO $$
DECLARE
  v_ws RECORD;
  v_folder_id INTEGER;
BEGIN
  FOR v_ws IN
    SELECT DISTINCT wk.workspace_id
    FROM public.workspace_keywords wk
    WHERE NOT EXISTS (
      SELECT 1 FROM public.keyword_folder_items kfi
      WHERE kfi.workspace_id = wk.workspace_id
        AND kfi.keyword_id = wk.keyword_id
    )
    ORDER BY wk.workspace_id ASC
  LOOP
    SELECT id INTO v_folder_id
    FROM public.keyword_folders
    WHERE workspace_id = v_ws.workspace_id
      AND LOWER(BTRIM(name)) = 'general campaign'
    ORDER BY id ASC
    LIMIT 1;

    IF v_folder_id IS NULL THEN
      INSERT INTO public.keyword_folders (workspace_id, name, description, project_id)
      VALUES (v_ws.workspace_id, 'General Campaign', 'Default campaign for tracked workspace keywords', 'default')
      RETURNING id INTO v_folder_id;
    END IF;

    INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active, added_at)
    SELECT v_folder_id, wk.workspace_id, wk.keyword_id, wk.is_active, COALESCE(wk.first_tracked_at, wk.created_at, NOW())
    FROM public.workspace_keywords wk
    WHERE wk.workspace_id = v_ws.workspace_id
      AND NOT EXISTS (
        SELECT 1 FROM public.keyword_folder_items kfi
        WHERE kfi.workspace_id = wk.workspace_id
          AND kfi.keyword_id = wk.keyword_id
      )
    ON CONFLICT (folder_id, keyword_id) DO NOTHING;
  END LOOP;
END $$;

INSERT INTO public.campaign_dismissed_pins (workspace_id, folder_id, pin_id, dismissed_source, dismissed_at)
SELECT DISTINCT
  wnp.workspace_id,
  kf.id AS folder_id,
  wnp.pin_id,
  'newborn_legacy' AS dismissed_source,
  COALESCE(wnp.updated_at, NOW()) AS dismissed_at
FROM public.workspace_newborn_pins wnp
CROSS JOIN LATERAL jsonb_array_elements_text(wnp.metadata->'dismissed_folder_ids') AS elem(fid_text)
JOIN public.keyword_folders kf
  ON kf.workspace_id = wnp.workspace_id
 AND BTRIM(elem.fid_text) ~ '^[0-9]+$'
 AND kf.id = BTRIM(elem.fid_text)::integer
WHERE wnp.pin_id ~ '^[0-9]{10,30}$'
  AND jsonb_typeof(wnp.metadata) = 'object'
  AND wnp.metadata ? 'dismissed_folder_ids'
  AND jsonb_typeof(wnp.metadata->'dismissed_folder_ids') = 'array'
ON CONFLICT (workspace_id, folder_id, pin_id) DO NOTHING;

-- 8. Guarded workspace_keywords.popular_pins backfill & DROP COLUMN (keeps tracked_keywords.category)
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'workspace_keywords'
      AND column_name = 'popular_pins'
  ) THEN
    INSERT INTO public.keyword_popular_pins_history (
      keyword_id, country, recorded_date, slot_rank, image_signature, image_url, resolved_pin_id, recorded_at
    )
    SELECT
      parsed.keyword_id,
      'US'::char(2) AS country,
      parsed.recorded_date,
      parsed.slot_rank::smallint,
      parsed.image_signature::char(32),
      parsed.image_url,
      parsed.resolved_pin_id,
      parsed.recorded_at
    FROM (
      SELECT DISTINCT ON (
        wk.keyword_id,
        (COALESCE(wk.last_crawled_at, wk.updated_at, wk.created_at, NOW()) AT TIME ZONE 'UTC')::date,
        elem.ord
      )
        wk.keyword_id,
        (COALESCE(wk.last_crawled_at, wk.updated_at, wk.created_at, NOW()) AT TIME ZONE 'UTC')::date AS recorded_date,
        elem.ord AS slot_rank,
        SUBSTRING(
          LOWER(
            CASE
              WHEN jsonb_typeof(elem.val) = 'string' THEN elem.val #>> '{}'
              WHEN jsonb_typeof(elem.val) = 'object' THEN COALESCE(elem.val->>'image_url', elem.val->>'image', '')
              ELSE ''
            END
          )
          FROM '([0-9a-f]{32})'
        ) AS image_signature,
        CASE
          WHEN jsonb_typeof(elem.val) = 'string' THEN BTRIM(elem.val #>> '{}')
          WHEN jsonb_typeof(elem.val) = 'object' THEN BTRIM(COALESCE(elem.val->>'image_url', elem.val->>'image', ''))
          ELSE ''
        END AS image_url,
        CASE
          WHEN jsonb_typeof(elem.val) = 'object'
            AND BTRIM(COALESCE(elem.val->>'pin_id', elem.val->>'id', '')) ~ '^[0-9]{10,30}$'
          THEN BTRIM(COALESCE(elem.val->>'pin_id', elem.val->>'id', ''))
          ELSE NULL
        END AS resolved_pin_id,
        COALESCE(wk.last_crawled_at, wk.updated_at, wk.created_at, NOW()) AS recorded_at
      FROM public.workspace_keywords wk
      CROSS JOIN LATERAL jsonb_array_elements(wk.popular_pins) WITH ORDINALITY AS elem(val, ord)
      WHERE jsonb_typeof(wk.popular_pins) = 'array'
        AND jsonb_array_length(wk.popular_pins) > 0
        AND elem.ord BETWEEN 1 AND 25
      ORDER BY wk.keyword_id,
               (COALESCE(wk.last_crawled_at, wk.updated_at, wk.created_at, NOW()) AT TIME ZONE 'UTC')::date,
               elem.ord,
               COALESCE(wk.last_crawled_at, wk.updated_at, wk.created_at, NOW()) DESC
    ) parsed
    WHERE parsed.image_signature ~ '^[0-9a-f]{32}$'
      AND parsed.image_url <> ''
    ON CONFLICT (keyword_id, country, recorded_date, slot_rank) DO NOTHING;

    ALTER TABLE public.workspace_keywords DROP COLUMN IF EXISTS popular_pins;
  END IF;
END $$;

-- 9. Drop retired Visual Lens cache table (36 + 3 - 1 = 38 public base tables)
DROP TABLE IF EXISTS public.pin_visual_search_cache CASCADE;

-- 10. Clean 'seed:' prefixes, deduplicate collisions, and enforce numeric CHECK constraints
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.cluster_seeds
    WHERE pin_id ~* '^seed:' OR pin_id !~ '^[0-9]{10,30}$'
  ) THEN
    DELETE FROM public.cluster_seeds
    WHERE REGEXP_REPLACE(pin_id, '^seed:', '', 'i') !~ '^[0-9]{10,30}$';

    INSERT INTO public.cluster_seeds (
      pin_id, label, is_competitor, velocity, last_crawled_at, created_at, crawl_lease_token, crawl_lease_until
    )
    SELECT DISTINCT ON (REGEXP_REPLACE(pin_id, '^seed:', '', 'i'))
      REGEXP_REPLACE(pin_id, '^seed:', '', 'i'),
      label, is_competitor, velocity, last_crawled_at, created_at, crawl_lease_token, crawl_lease_until
    FROM public.cluster_seeds
    WHERE pin_id ~* '^seed:[0-9]{10,30}$'
    ORDER BY REGEXP_REPLACE(pin_id, '^seed:', '', 'i'), last_crawled_at DESC NULLS LAST, created_at DESC
    ON CONFLICT (pin_id) DO NOTHING;

    UPDATE public.cluster_arbitrage_metrics
    SET seed_pin_id = REGEXP_REPLACE(seed_pin_id, '^seed:', '', 'i')
    WHERE seed_pin_id ~* '^seed:[0-9]{10,30}$';

    DELETE FROM public.cluster_seeds
    WHERE pin_id ~* '^seed:';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_cs_pin_id_numeric'
      AND conrelid = 'public.cluster_seeds'::regclass
  ) THEN
    ALTER TABLE public.cluster_seeds
      ADD CONSTRAINT chk_cs_pin_id_numeric CHECK (pin_id ~ '^[0-9]{10,30}$');
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.campaign_pin_graph_seeds
    WHERE seed_pin_id ~* '^seed:' OR seed_pin_id !~ '^[0-9]{10,30}$'
  ) THEN
    DELETE FROM public.campaign_pin_graph_seeds
    WHERE REGEXP_REPLACE(seed_pin_id, '^seed:', '', 'i') !~ '^[0-9]{10,30}$';

    DELETE FROM public.campaign_pin_graph_seeds target
    WHERE target.seed_pin_id ~* '^seed:'
      AND EXISTS (
        SELECT 1 FROM public.campaign_pin_graph_seeds existing
        WHERE existing.folder_id = target.folder_id
          AND existing.seed_pin_id = REGEXP_REPLACE(target.seed_pin_id, '^seed:', '', 'i')
      );

    UPDATE public.campaign_pin_graph_seeds
    SET seed_pin_id = REGEXP_REPLACE(seed_pin_id, '^seed:', '', 'i')
    WHERE seed_pin_id ~* '^seed:';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_cpgs_seed_pin_id_numeric'
      AND conrelid = 'public.campaign_pin_graph_seeds'::regclass
  ) THEN
    ALTER TABLE public.campaign_pin_graph_seeds
      ADD CONSTRAINT chk_cpgs_seed_pin_id_numeric CHECK (seed_pin_id ~ '^[0-9]{10,30}$');
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.candidate_graph_nodes
    WHERE seed_pin_id ~* '^seed:' OR candidate_pin_id ~* '^seed:'
       OR seed_pin_id !~ '^[0-9]{10,30}$' OR candidate_pin_id !~ '^[0-9]{10,30}$'
  ) THEN
    DELETE FROM public.candidate_graph_nodes
    WHERE REGEXP_REPLACE(seed_pin_id, '^seed:', '', 'i') !~ '^[0-9]{10,30}$'
       OR REGEXP_REPLACE(candidate_pin_id, '^seed:', '', 'i') !~ '^[0-9]{10,30}$';

    WITH ranked AS (
      SELECT id,
        ROW_NUMBER() OVER (
          PARTITION BY REGEXP_REPLACE(seed_pin_id, '^seed:', '', 'i'), REGEXP_REPLACE(candidate_pin_id, '^seed:', '', 'i')
          ORDER BY (seed_pin_id !~* '^seed:' AND candidate_pin_id !~* '^seed:') DESC, extracted_at DESC NULLS LAST, id DESC
        ) AS rn
      FROM public.candidate_graph_nodes
    )
    DELETE FROM public.candidate_graph_nodes target
    USING ranked r
    WHERE target.id = r.id
      AND r.rn > 1;

    UPDATE public.candidate_graph_nodes
    SET seed_pin_id = REGEXP_REPLACE(seed_pin_id, '^seed:', '', 'i'),
        candidate_pin_id = REGEXP_REPLACE(candidate_pin_id, '^seed:', '', 'i')
    WHERE seed_pin_id ~* '^seed:' OR candidate_pin_id ~* '^seed:';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_cgn_seed_pin_id_numeric'
      AND conrelid = 'public.candidate_graph_nodes'::regclass
  ) THEN
    ALTER TABLE public.candidate_graph_nodes
      ADD CONSTRAINT chk_cgn_seed_pin_id_numeric CHECK (seed_pin_id ~ '^[0-9]{10,30}$');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_cgn_candidate_pin_id_numeric'
      AND conrelid = 'public.candidate_graph_nodes'::regclass
  ) THEN
    ALTER TABLE public.candidate_graph_nodes
      ADD CONSTRAINT chk_cgn_candidate_pin_id_numeric CHECK (candidate_pin_id ~ '^[0-9]{10,30}$');
  END IF;
END $$;

-- 11. Trim > 9 visual_annotations & annotations_with_links and strip exact 13 forbidden metadata keys
UPDATE public.universal_master_pins
SET visual_annotations = COALESCE(
  (
    SELECT jsonb_agg(e.val ORDER BY e.ord)
    FROM jsonb_array_elements(visual_annotations) WITH ORDINALITY AS e(val, ord)
    WHERE e.ord <= 9
  ),
  '[]'::jsonb
)
WHERE jsonb_typeof(visual_annotations) = 'array'
  AND jsonb_array_length(visual_annotations) > 9;

UPDATE public.universal_master_pins
SET metadata = (
  CASE
    WHEN jsonb_typeof(metadata->'annotations_with_links') = 'array'
     AND jsonb_array_length(metadata->'annotations_with_links') > 9
    THEN jsonb_set(
      metadata,
      '{annotations_with_links}',
      COALESCE(
        (
          SELECT jsonb_agg(e.val ORDER BY e.ord)
          FROM jsonb_array_elements(metadata->'annotations_with_links') WITH ORDINALITY AS e(val, ord)
          WHERE e.ord <= 9
        ),
        '[]'::jsonb
      ),
      false
    )
    ELSE metadata
  END
) - ARRAY[
  'save_count', 'repin_count', 'comment_count', 'reaction_count', 'share_count',
  'is_new', 'prev_rank', 'rank_delta', 'daily_save_velocity', 'daily_repin_velocity',
  'saves_24h_delta', 'saves_3d_delta', 'saves_7d_delta'
]
WHERE jsonb_typeof(metadata) = 'object'
  AND (
    (jsonb_typeof(metadata->'annotations_with_links') = 'array' AND jsonb_array_length(metadata->'annotations_with_links') > 9)
    OR metadata ?| ARRAY[
      'save_count', 'repin_count', 'comment_count', 'reaction_count', 'share_count',
      'is_new', 'prev_rank', 'rank_delta', 'daily_save_velocity', 'daily_repin_velocity',
      'saves_24h_delta', 'saves_3d_delta', 'saves_7d_delta'
    ]
  );
