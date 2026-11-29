-- ============================================================================
-- scripts/migrations/027a_integrity_and_schema_hardening.sql
-- Version: 027a (integrity_and_schema_hardening)
--
-- Wave 2 Transactional Data Repair & Schema Hardening (PostgreSQL 16):
--   1. Clean-DB replay parity: drop candidate_graph_nodes_seed_pin_id_fkey.
--   2. Repair non-object competitor_profiles.metadata rows (incl. IDs 189, 204,
--      274, 331) into valid JSONB objects + add object CHECK constraint.
--   3. Reconcile competitor_board_pins.board_id legacy slug/'default' rows:
--      add nullable board_slug VARCHAR(64) and remap matchable rows to
--      canonical numeric competitor_boards.board_id without PK collisions.
--   4. Unify Organic Vault casing to canonical lowercase 'uploaded by user'
--      across universal_master_pins and domain_intelligence_rollup.
--   5. Repair UMP/PDM velocity drift, zero Day-1 velocity (incl. pin
--      4598597515474969152), null orphan newborn_keyword_clusters.last_run_id,
--      clear poisoned zero-volume newborn_keyword_clusters rows, and purge
--      expired pin_visual_search_cache rows.
--   6. Add uq_kf_id_workspace UNIQUE (id, workspace_id) on keyword_folders
--      and composite (folder_id, workspace_id) FKs on campaign_tracked_pins,
--      campaign_pin_graph_seeds, newborn_runs, newborn_keyword_clusters,
--      and newborn_rule_profiles.
--   7. Add missing safe FKs (campaign_tracked_pins.pin_id,
--      campaign_pin_graph_seeds.seed_pin_id, newborn_keyword_clusters.last_run_id,
--      competitor_profiles.source_folder_id) and numeric Snowflake pin_id CHECK
--      constraints on universal_master_pins & pin_visual_search_cache
--      (explicitly NO FK on pin_visual_search_cache).
--   8. Fix pae_sync_canonical_keyword() truncation and set UTC default on
--      competitor_history_snapshots.recorded_date.
--
-- Strictly transactional (zero non-transactional index DDL), LF-only,
-- zero BEGIN/COMMIT, zero DELETE FROM schema_migrations, 100% idempotent.
-- ============================================================================

-- ============================================================================
-- 1. CLEAN-DB REPLAY PARITY (001:450 vs 007:37)
-- ============================================================================

ALTER TABLE public.candidate_graph_nodes
  DROP CONSTRAINT IF EXISTS candidate_graph_nodes_seed_pin_id_fkey;

-- ============================================================================
-- 2. REPAIR CORRUPTED JSONB-ARRAY competitor_profiles.metadata &
--    last_harvest_metadata + OBJECT CHECK CONSTRAINTS
-- ============================================================================

DO $$
DECLARE
  rec RECORD;
  elem JSONB;
  merged JSONB;
  unwrapped JSONB;
BEGIN
  FOR rec IN
    SELECT id, metadata
    FROM public.competitor_profiles
    WHERE metadata IS NOT NULL
      AND jsonb_typeof(metadata) <> 'object'
  LOOP
    merged := '{}'::jsonb;
    IF jsonb_typeof(rec.metadata) = 'array' THEN
      FOR elem IN
        SELECT value
        FROM jsonb_array_elements(rec.metadata) WITH ORDINALITY AS t(value, ord)
        ORDER BY ord ASC
      LOOP
        IF jsonb_typeof(elem) = 'object' THEN
          merged := merged || elem;
        ELSIF jsonb_typeof(elem) = 'string'
              AND LEFT(BTRIM(elem #>> '{}'), 1) = '{' THEN
          BEGIN
            unwrapped := (elem #>> '{}')::jsonb;
            IF jsonb_typeof(unwrapped) = 'object' THEN
              merged := merged || unwrapped;
            END IF;
          EXCEPTION WHEN OTHERS THEN
            NULL;
          END;
        END IF;
      END LOOP;
    ELSIF jsonb_typeof(rec.metadata) = 'string'
          AND LEFT(BTRIM(rec.metadata #>> '{}'), 1) = '{' THEN
      BEGIN
        unwrapped := (rec.metadata #>> '{}')::jsonb;
        IF jsonb_typeof(unwrapped) = 'object' THEN
          merged := unwrapped;
        END IF;
      EXCEPTION WHEN OTHERS THEN
        merged := '{}'::jsonb;
      END;
    END IF;

    UPDATE public.competitor_profiles
    SET metadata = merged,
        updated_at = NOW()
    WHERE id = rec.id;
  END LOOP;
END $$;

ALTER TABLE public.competitor_profiles
  DROP CONSTRAINT IF EXISTS chk_cp_metadata_is_object,
  ADD CONSTRAINT chk_cp_metadata_is_object
  CHECK (metadata IS NULL OR jsonb_typeof(metadata) = 'object');

DO $$
DECLARE
  rec RECORD;
  elem JSONB;
  merged JSONB;
  unwrapped JSONB;
BEGIN
  FOR rec IN
    SELECT id, last_harvest_metadata
    FROM public.competitor_profiles
    WHERE last_harvest_metadata IS NOT NULL
      AND jsonb_typeof(last_harvest_metadata) <> 'object'
  LOOP
    merged := '{}'::jsonb;
    IF jsonb_typeof(rec.last_harvest_metadata) = 'array' THEN
      FOR elem IN
        SELECT value
        FROM jsonb_array_elements(rec.last_harvest_metadata) WITH ORDINALITY AS t(value, ord)
        ORDER BY ord ASC
      LOOP
        IF jsonb_typeof(elem) = 'object' THEN
          merged := merged || elem;
        ELSIF jsonb_typeof(elem) = 'string'
              AND LEFT(BTRIM(elem #>> '{}'), 1) = '{' THEN
          BEGIN
            unwrapped := (elem #>> '{}')::jsonb;
            IF jsonb_typeof(unwrapped) = 'object' THEN
              merged := merged || unwrapped;
            END IF;
          EXCEPTION WHEN OTHERS THEN
            NULL;
          END;
        END IF;
      END LOOP;
    ELSIF jsonb_typeof(rec.last_harvest_metadata) = 'string'
          AND LEFT(BTRIM(rec.last_harvest_metadata #>> '{}'), 1) = '{' THEN
      BEGIN
        unwrapped := (rec.last_harvest_metadata #>> '{}')::jsonb;
        IF jsonb_typeof(unwrapped) = 'object' THEN
          merged := unwrapped;
        END IF;
      EXCEPTION WHEN OTHERS THEN
        merged := '{}'::jsonb;
      END;
    END IF;

    UPDATE public.competitor_profiles
    SET last_harvest_metadata = merged,
        updated_at = NOW()
    WHERE id = rec.id;
  END LOOP;
END $$;

ALTER TABLE public.competitor_profiles
  DROP CONSTRAINT IF EXISTS chk_cp_last_harvest_metadata_is_object,
  ADD CONSTRAINT chk_cp_last_harvest_metadata_is_object
  CHECK (last_harvest_metadata IS NULL OR jsonb_typeof(last_harvest_metadata) = 'object');

-- ============================================================================
-- 3. RECONCILE competitor_board_pins.board_id LEGACY SLUG/'default' ROWS
-- ============================================================================

ALTER TABLE public.competitor_board_pins
  ADD COLUMN IF NOT EXISTS board_slug VARCHAR(64);

UPDATE public.competitor_board_pins
SET board_slug = LEFT(BTRIM(board_id), 64)
WHERE board_slug IS NULL
  AND board_id IS NOT NULL
  AND BTRIM(board_id) <> ''
  AND board_id !~ '^[0-9]+$';

DO $$
BEGIN
  CREATE TEMP TABLE _tmp_cbp_board_remap ON COMMIT DROP AS
  WITH cb_indexed AS (
    SELECT
      cb.id,
      cb.competitor_id,
      cb.board_id,
      cb.pin_count,
      LOWER(BTRIM(COALESCE(cb.name, ''))) AS norm_name,
      LOWER(REGEXP_REPLACE(REGEXP_REPLACE(BTRIM(COALESCE(cb.name, '')), '[^a-zA-Z0-9]+', '-', 'g'), '^-+|-+$', '', 'g')) AS name_slug,
      LOWER(BTRIM(REGEXP_REPLACE(REGEXP_REPLACE(REGEXP_REPLACE(COALESCE(cb.url, ''), '[?#].*$', ''), '/+$', ''), '^.*/', ''))) AS url_slug
    FROM public.competitor_boards cb
    WHERE cb.board_id ~ '^[0-9]+$'
  )
  SELECT
    cbp.competitor_id,
    cbp.board_id AS old_board_id,
    matched.board_id AS target_board_id,
    cbp.pin_id,
    cbp."position",
    cbp.discovered_at,
    COALESCE(cbp.board_slug, LEFT(NULLIF(BTRIM(cbp.board_id), ''), 64)) AS preserved_slug
  FROM public.competitor_board_pins cbp
  LEFT JOIN public.universal_master_pins ump
    ON ump.pin_id = cbp.pin_id
  JOIN LATERAL (
    SELECT
      cb.board_id,
      CASE
        WHEN ump.board_id IS NOT NULL
             AND ump.board_id ~ '^[0-9]+$'
             AND cb.board_id = ump.board_id THEN 1
        WHEN cb.url_slug <> ''
             AND (
               cb.url_slug = LOWER(BTRIM(cbp.board_id))
               OR (
                 NULLIF(LOWER(BTRIM(COALESCE(ump.board_slug, ''))), '') IS NOT NULL
                 AND cb.url_slug = LOWER(BTRIM(ump.board_slug))
               )
             ) THEN 2
        WHEN cb.norm_name <> ''
             AND NULLIF(LOWER(BTRIM(COALESCE(ump.board_name, ''))), '') IS NOT NULL
             AND cb.norm_name = LOWER(BTRIM(ump.board_name)) THEN 3
        WHEN cb.name_slug <> ''
             AND (
               cb.name_slug = LOWER(BTRIM(cbp.board_id))
               OR (
                 NULLIF(LOWER(BTRIM(COALESCE(ump.board_slug, ''))), '') IS NOT NULL
                 AND cb.name_slug = LOWER(BTRIM(ump.board_slug))
               )
             ) THEN 4
        ELSE 99
      END AS match_priority,
      cb.pin_count,
      cb.id
    FROM cb_indexed cb
    WHERE cb.competitor_id = cbp.competitor_id
      AND (
        (ump.board_id IS NOT NULL AND ump.board_id ~ '^[0-9]+$' AND cb.board_id = ump.board_id)
        OR (
          cb.url_slug <> ''
          AND (
            cb.url_slug = LOWER(BTRIM(cbp.board_id))
            OR (
              NULLIF(LOWER(BTRIM(COALESCE(ump.board_slug, ''))), '') IS NOT NULL
              AND cb.url_slug = LOWER(BTRIM(ump.board_slug))
            )
          )
        )
        OR (
          cb.norm_name <> ''
          AND NULLIF(LOWER(BTRIM(COALESCE(ump.board_name, ''))), '') IS NOT NULL
          AND cb.norm_name = LOWER(BTRIM(ump.board_name))
        )
        OR (
          cb.name_slug <> ''
          AND (
            cb.name_slug = LOWER(BTRIM(cbp.board_id))
            OR (
              NULLIF(LOWER(BTRIM(COALESCE(ump.board_slug, ''))), '') IS NOT NULL
              AND cb.name_slug = LOWER(BTRIM(ump.board_slug))
            )
          )
        )
      )
    ORDER BY match_priority ASC, cb.pin_count DESC NULLS LAST, cb.id ASC
    LIMIT 1
  ) matched ON TRUE
  WHERE cbp.board_id !~ '^[0-9]+$';

  INSERT INTO public.competitor_board_pins (
    competitor_id,
    board_id,
    pin_id,
    "position",
    discovered_at,
    board_slug
  )
  SELECT DISTINCT ON (r.competitor_id, r.target_board_id, r.pin_id)
    r.competitor_id,
    r.target_board_id,
    r.pin_id,
    r."position",
    r.discovered_at,
    r.preserved_slug
  FROM _tmp_cbp_board_remap r
  ORDER BY r.competitor_id ASC, r.target_board_id ASC, r.pin_id ASC, r.discovered_at ASC
  ON CONFLICT (competitor_id, board_id, pin_id) DO UPDATE SET
    "position" = COALESCE(competitor_board_pins."position", EXCLUDED."position"),
    discovered_at = LEAST(competitor_board_pins.discovered_at, EXCLUDED.discovered_at),
    board_slug = COALESCE(competitor_board_pins.board_slug, EXCLUDED.board_slug);

  DELETE FROM public.competitor_board_pins cbp
  USING _tmp_cbp_board_remap r
  WHERE cbp.competitor_id = r.competitor_id
    AND cbp.board_id = r.old_board_id
    AND cbp.pin_id = r.pin_id
    AND r.old_board_id <> r.target_board_id;
END $$;

-- ============================================================================
-- 4. UNIFY ORGANIC VAULT CASING TO CANONICAL LOWERCASE 'uploaded by user'
-- ============================================================================

UPDATE public.universal_master_pins
SET
  clean_domain = CASE
    WHEN LOWER(BTRIM(COALESCE(clean_domain, ''))) IN ('uploaded by user', 'uploaded-by-user')
    THEN 'uploaded by user'
    ELSE clean_domain
  END,
  domain = CASE
    WHEN LOWER(BTRIM(COALESCE(domain, ''))) IN ('uploaded by user', 'uploaded-by-user')
    THEN 'uploaded by user'
    ELSE domain
  END,
  updated_at = NOW()
WHERE (
    LOWER(BTRIM(COALESCE(clean_domain, ''))) IN ('uploaded by user', 'uploaded-by-user')
    AND clean_domain IS DISTINCT FROM 'uploaded by user'
  )
  OR (
    LOWER(BTRIM(COALESCE(domain, ''))) IN ('uploaded by user', 'uploaded-by-user')
    AND domain IS DISTINCT FROM 'uploaded by user'
  );

DO $$
DECLARE
  rec RECORD;
  v_has_canonical BOOLEAN;
BEGIN
  FOR rec IN
    SELECT *
    FROM public.domain_intelligence_rollup
    WHERE LOWER(BTRIM(domain)) IN ('uploaded by user', 'uploaded-by-user')
      AND domain <> 'uploaded by user'
  LOOP
    SELECT EXISTS (
      SELECT 1 FROM public.domain_intelligence_rollup WHERE domain = 'uploaded by user'
    ) INTO v_has_canonical;

    IF NOT v_has_canonical THEN
      UPDATE public.domain_intelligence_rollup
      SET domain = 'uploaded by user',
          unique_urls = 0,
          age_status = 'organic_unlinked',
          ad_network = 'unmonetized',
          updated_at = NOW()
      WHERE domain = rec.domain;
    ELSE
      UPDATE public.domain_intelligence_rollup
      SET total_pins = GREATEST(total_pins, rec.total_pins),
          unique_urls = 0,
          active_serp_pins = GREATEST(active_serp_pins, rec.active_serp_pins),
          top3_pins = GREATEST(top3_pins, rec.top3_pins),
          top10_pins = GREATEST(top10_pins, rec.top10_pins),
          rank_11_50_pins = GREATEST(rank_11_50_pins, rec.rank_11_50_pins),
          displaced_pins = GREATEST(displaced_pins, rec.displaced_pins),
          total_saves = GREATEST(total_saves, rec.total_saves),
          total_repins = GREATEST(total_repins, rec.total_repins),
          age_status = 'organic_unlinked',
          ad_network = 'unmonetized',
          updated_at = NOW()
      WHERE domain = 'uploaded by user';

      DELETE FROM public.domain_intelligence_rollup
      WHERE domain = rec.domain;
    END IF;
  END LOOP;
END $$;

-- ============================================================================
-- 5. DATA HYGIENE REPAIRS (VELOCITY DRIFT, DAY-1 PIN, ORPHAN NKC, ZERO-VOL, PVSC)
-- ============================================================================

-- 5a. Remove strictly all-NULL empty pins_daily_metrics stub rows
DELETE FROM public.pins_daily_metrics
WHERE save_count IS NULL
  AND repin_count IS NULL
  AND comment_count IS NULL
  AND share_count IS NULL
  AND reaction_count IS NULL
  AND daily_save_velocity IS NULL
  AND daily_repin_velocity IS NULL;

-- 5b. Zero Day-1 single-snapshot velocity in pins_daily_metrics and universal_master_pins
--     (explicitly heals pin 4598597515474969152 and any other Day-1 pin)
WITH single_day_pins AS (
  SELECT pin_id
  FROM public.pins_daily_metrics
  GROUP BY pin_id
  HAVING COUNT(DISTINCT recorded_date) <= 1
)
UPDATE public.pins_daily_metrics pdm
SET
  daily_save_velocity = 0,
  daily_repin_velocity = 0,
  updated_at = NOW()
FROM single_day_pins sdp
WHERE pdm.pin_id = sdp.pin_id
  AND (
    COALESCE(pdm.daily_save_velocity, 0) <> 0
    OR COALESCE(pdm.daily_repin_velocity, 0) <> 0
  );

WITH single_day_master AS (
  SELECT ump.pin_id
  FROM public.universal_master_pins ump
  LEFT JOIN public.pins_daily_metrics pdm ON pdm.pin_id = ump.pin_id
  GROUP BY ump.pin_id
  HAVING COUNT(DISTINCT pdm.recorded_date) <= 1
)
UPDATE public.universal_master_pins ump
SET
  daily_save_velocity = 0,
  daily_repin_velocity = 0,
  delta_saves_24h = NULL,
  delta_repins_24h = NULL,
  updated_at = NOW()
FROM single_day_master sdm
WHERE ump.pin_id = sdm.pin_id
  AND (
    COALESCE(ump.daily_save_velocity, 0) <> 0
    OR COALESCE(ump.daily_repin_velocity, 0) <> 0
    OR ump.delta_saves_24h IS NOT NULL
    OR ump.delta_repins_24h IS NOT NULL
  );

UPDATE public.pins_daily_metrics
SET
  daily_save_velocity = 0,
  daily_repin_velocity = 0,
  updated_at = NOW()
WHERE pin_id = '4598597515474969152'
  AND (
    SELECT COUNT(DISTINCT recorded_date)
    FROM public.pins_daily_metrics
    WHERE pin_id = '4598597515474969152'
      AND save_count IS NOT NULL
  ) <= 1
  AND (
    COALESCE(daily_save_velocity, 0) <> 0
    OR COALESCE(daily_repin_velocity, 0) <> 0
  );

UPDATE public.universal_master_pins
SET
  daily_save_velocity = 0,
  daily_repin_velocity = 0,
  delta_saves_24h = NULL,
  delta_repins_24h = NULL,
  updated_at = NOW()
WHERE pin_id = '4598597515474969152'
  AND (
    SELECT COUNT(DISTINCT recorded_date)
    FROM public.pins_daily_metrics
    WHERE pin_id = '4598597515474969152'
      AND save_count IS NOT NULL
  ) <= 1
  AND (
    COALESCE(daily_save_velocity, 0) <> 0
    OR COALESCE(daily_repin_velocity, 0) <> 0
    OR delta_saves_24h IS NOT NULL
    OR delta_repins_24h IS NOT NULL
  );

-- 5c. Reconcile multi-day UMP/PDM velocity drift authoritatively from pins_daily_metrics
WITH ranked_snaps AS (
  SELECT
    pin_id,
    recorded_date,
    save_count,
    repin_count,
    ROW_NUMBER() OVER (PARTITION BY pin_id ORDER BY recorded_date DESC) AS rn
  FROM public.pins_daily_metrics
  WHERE save_count IS NOT NULL
),
paired AS (
  SELECT
    curr.pin_id,
    curr.recorded_date AS curr_date,
    curr.save_count AS curr_saves,
    curr.repin_count AS curr_repins,
    prev.save_count AS prev_saves,
    prev.repin_count AS prev_repins,
    GREATEST(1, (curr.recorded_date - prev.recorded_date)) AS elapsed_days,
    CASE
      WHEN prev.save_count IS NOT NULL AND curr.save_count IS NOT NULL AND curr.save_count > prev.save_count AND (
        prev.save_count <= 0
        OR (COALESCE(prev.repin_count, 0) > 0 AND prev.save_count = prev.repin_count AND curr.save_count > COALESCE(NULLIF(curr.repin_count, 0), prev.repin_count) * 1.35)
        OR (COALESCE(prev.repin_count, 0) = 0 AND COALESCE(curr.repin_count, 0) >= 25 AND curr.save_count >= prev.save_count * 2.5)
        OR (prev.save_count > 0 AND curr.save_count >= prev.save_count * 4 AND (curr.save_count - prev.save_count) >= 2500)
        OR (prev.save_count < 500 AND (curr.save_count - prev.save_count) > 2000 AND (prev.save_count <= 0 OR (curr.save_count::numeric / GREATEST(1, prev.save_count)) > 20))
      ) THEN TRUE ELSE FALSE
    END AS is_save_jump,
    CASE
      WHEN prev.repin_count IS NOT NULL AND curr.repin_count IS NOT NULL AND curr.repin_count > prev.repin_count AND (
        (prev.repin_count <= 0 AND curr.repin_count >= 10)
        OR (
          prev.repin_count > 0
          AND prev.repin_count < 100
          AND curr.repin_count >= 500
          AND (curr.save_count IS NULL OR prev.save_count IS NULL OR GREATEST(0, curr.save_count - prev.save_count) < (curr.repin_count - prev.repin_count) * 0.25)
        )
        OR (
          prev.repin_count > 0
          AND curr.repin_count >= prev.repin_count * 4
          AND (curr.repin_count - prev.repin_count) >= 200
          AND (curr.save_count IS NULL OR prev.save_count IS NULL OR GREATEST(0, curr.save_count - prev.save_count) < (curr.repin_count - prev.repin_count) * 0.15)
        )
      ) THEN TRUE ELSE FALSE
    END AS is_repin_jump
  FROM ranked_snaps curr
  INNER JOIN ranked_snaps prev
    ON prev.pin_id = curr.pin_id
   AND prev.rn = 2
   AND prev.recorded_date < curr.recorded_date
  WHERE curr.rn = 1
),
recomputed AS (
  SELECT
    p.pin_id,
    p.curr_date,
    CASE
      WHEN p.is_save_jump THEN 0::double precision
      WHEN p.prev_saves > 0 THEN
        LEAST(25000::double precision, ROUND(GREATEST(0, p.curr_saves - p.prev_saves)::numeric / p.elapsed_days, 2)::double precision)
      ELSE 0::double precision
    END AS true_save_vel,
    CASE
      WHEN p.is_save_jump THEN 0::bigint
      WHEN p.prev_saves > 0 THEN
        LEAST(25000::bigint, ROUND(GREATEST(0, p.curr_saves - p.prev_saves)::numeric / p.elapsed_days)::bigint)
      ELSE 0::bigint
    END AS true_delta_saves,
    CASE
      WHEN p.curr_repins IS NULL OR p.prev_repins IS NULL THEN NULL::double precision
      WHEN p.is_repin_jump OR p.is_save_jump THEN 0::double precision
      WHEN p.prev_repins > 0 THEN
        LEAST(25000::double precision, ROUND(GREATEST(0, p.curr_repins - p.prev_repins)::numeric / p.elapsed_days, 2)::double precision)
      ELSE 0::double precision
    END AS true_repin_vel,
    CASE
      WHEN p.curr_repins IS NULL OR p.prev_repins IS NULL THEN NULL::bigint
      WHEN p.is_repin_jump OR p.is_save_jump THEN 0::bigint
      WHEN p.prev_repins > 0 THEN
        LEAST(25000::bigint, ROUND(GREATEST(0, p.curr_repins - p.prev_repins)::numeric / p.elapsed_days)::bigint)
      ELSE 0::bigint
    END AS true_delta_repins
  FROM paired p
),
upd_pdm AS (
  UPDATE public.pins_daily_metrics pdm
  SET
    daily_save_velocity = r.true_save_vel,
    daily_repin_velocity = COALESCE(r.true_repin_vel, pdm.daily_repin_velocity),
    updated_at = NOW()
  FROM recomputed r
  WHERE pdm.pin_id = r.pin_id
    AND pdm.recorded_date = r.curr_date
    AND (
      pdm.daily_save_velocity IS DISTINCT FROM r.true_save_vel
      OR (r.true_repin_vel IS NOT NULL AND pdm.daily_repin_velocity IS DISTINCT FROM r.true_repin_vel)
    )
  RETURNING pdm.pin_id
)
UPDATE public.universal_master_pins ump
SET
  daily_save_velocity = r.true_save_vel,
  delta_saves_24h = r.true_delta_saves,
  daily_repin_velocity = COALESCE(r.true_repin_vel, ump.daily_repin_velocity),
  delta_repins_24h = COALESCE(r.true_delta_repins, ump.delta_repins_24h),
  updated_at = NOW()
FROM recomputed r
WHERE ump.pin_id = r.pin_id
  AND (
    ump.daily_save_velocity IS DISTINCT FROM r.true_save_vel
    OR ump.delta_saves_24h IS DISTINCT FROM r.true_delta_saves
    OR (r.true_repin_vel IS NOT NULL AND ump.daily_repin_velocity IS DISTINCT FROM r.true_repin_vel)
    OR (r.true_delta_repins IS NOT NULL AND ump.delta_repins_24h IS DISTINCT FROM r.true_delta_repins)
  );

-- Final parity sweep ensuring zero UMP/PDM velocity drift against latest pins_daily_metrics row
WITH latest_pdm AS (
  SELECT DISTINCT ON (pin_id)
    pin_id,
    daily_save_velocity,
    daily_repin_velocity
  FROM public.pins_daily_metrics
  ORDER BY pin_id, recorded_date DESC
)
UPDATE public.universal_master_pins ump
SET
  daily_save_velocity = lp.daily_save_velocity,
  delta_saves_24h = CASE
    WHEN lp.daily_save_velocity IS NULL THEN NULL
    ELSE ROUND(lp.daily_save_velocity)::bigint
  END,
  daily_repin_velocity = COALESCE(lp.daily_repin_velocity, ump.daily_repin_velocity),
  updated_at = NOW()
FROM latest_pdm lp
WHERE ump.pin_id = lp.pin_id
  AND ump.daily_save_velocity IS DISTINCT FROM lp.daily_save_velocity;

-- 5d. Null out orphan newborn_keyword_clusters.last_run_id rows
UPDATE public.newborn_keyword_clusters nkc
SET
  last_run_id = NULL,
  updated_at = NOW()
WHERE nkc.last_run_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1
    FROM public.newborn_runs nr
    WHERE nr.id = nkc.last_run_id
  );

-- 5e. Release poisoned zero-volume newborn_keyword_clusters keywords
WITH released AS (
  SELECT
    nkc.id,
    (
      SELECT COALESCE(
        jsonb_agg(
          CASE
            WHEN LOWER(COALESCE(elem->>'volume_enriched', '')) = 'true'
              AND (
                NULLIF(TRIM(COALESCE(elem->>'volume', '')), '') IS NULL
                OR (TRIM(elem->>'volume') ~ '^-?[0-9]+(\.[0-9]+)?$' AND (TRIM(elem->>'volume'))::numeric <= 0)
              )
            THEN jsonb_set(
              jsonb_set(elem, '{volume_enriched}', 'false'::jsonb, TRUE),
              '{volume_rechecked_v2}',
              'false'::jsonb,
              TRUE
            )
            ELSE elem
          END
          ORDER BY ord
        ),
        '[]'::jsonb
      )
      FROM jsonb_array_elements(COALESCE(nkc.keywords, '[]'::jsonb)) WITH ORDINALITY AS t(elem, ord)
    ) AS new_keywords
  FROM public.newborn_keyword_clusters nkc
  WHERE jsonb_typeof(COALESCE(nkc.keywords, '[]'::jsonb)) = 'array'
    AND EXISTS (
      SELECT 1
      FROM jsonb_array_elements(COALESCE(nkc.keywords, '[]'::jsonb)) AS elem
      WHERE LOWER(COALESCE(elem->>'volume_enriched', '')) = 'true'
        AND (
          NULLIF(TRIM(COALESCE(elem->>'volume', '')), '') IS NULL
          OR (TRIM(elem->>'volume') ~ '^-?[0-9]+(\.[0-9]+)?$' AND (TRIM(elem->>'volume'))::numeric <= 0)
        )
    )
),
recounted AS (
  SELECT
    r.id,
    r.new_keywords,
    jsonb_array_length(r.new_keywords) AS total_cnt,
    (
      SELECT COUNT(*)::int
      FROM jsonb_array_elements(r.new_keywords) AS e
      WHERE LOWER(COALESCE(e->>'volume_enriched', '')) = 'true'
    ) AS enriched_cnt
  FROM released r
)
UPDATE public.newborn_keyword_clusters nkc
SET
  keywords = rc.new_keywords,
  keyword_count = rc.total_cnt,
  enriched_count = rc.enriched_cnt,
  metadata = jsonb_set(
    CASE
      WHEN nkc.metadata IS NOT NULL AND jsonb_typeof(nkc.metadata) = 'object' THEN nkc.metadata
      ELSE '{}'::jsonb
    END,
    '{remaining_unenriched_count}',
    to_jsonb(GREATEST(0, rc.total_cnt - rc.enriched_cnt)),
    TRUE
  ),
  updated_at = NOW()
FROM recounted rc
WHERE nkc.id = rc.id;

-- 5f. Purge expired (and non-numeric invalid) pin_visual_search_cache rows
DELETE FROM public.pin_visual_search_cache
WHERE (expires_at IS NOT NULL AND expires_at <= NOW())
   OR pin_id !~ '^[0-9]{10,30}$';

-- ============================================================================
-- 6. COMPOSITE TENANT UNIQUE KEY & (folder_id, workspace_id) FKS
-- ============================================================================

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.keyword_folders'::regclass
      AND conname = 'uq_kf_id_workspace'
  ) THEN
    ALTER TABLE public.keyword_folders
      ADD CONSTRAINT uq_kf_id_workspace UNIQUE (id, workspace_id);
  END IF;
END $$;

-- Align any legacy workspace_id/folder_id mismatches prior to enforcing composite FKs
UPDATE public.campaign_tracked_pins ctp
SET workspace_id = kf.workspace_id
FROM public.keyword_folders kf
WHERE kf.id = ctp.folder_id
  AND ctp.workspace_id IS DISTINCT FROM kf.workspace_id;

UPDATE public.campaign_pin_graph_seeds cpgs
SET workspace_id = kf.workspace_id
FROM public.keyword_folders kf
WHERE kf.id = cpgs.folder_id
  AND cpgs.workspace_id IS DISTINCT FROM kf.workspace_id;

UPDATE public.newborn_runs nr
SET folder_id = NULL
WHERE nr.folder_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1
    FROM public.keyword_folders kf
    WHERE kf.id = nr.folder_id
      AND kf.workspace_id = nr.workspace_id
  );

UPDATE public.newborn_keyword_clusters nkc
SET folder_id = NULL,
    updated_at = NOW()
WHERE nkc.folder_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1
    FROM public.keyword_folders kf
    WHERE kf.id = nkc.folder_id
      AND kf.workspace_id = nkc.workspace_id
  );

UPDATE public.newborn_rule_profiles nrp
SET folder_id = NULL,
    updated_at = NOW()
WHERE nrp.folder_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1
    FROM public.keyword_folders kf
    WHERE kf.id = nrp.folder_id
      AND kf.workspace_id = nrp.workspace_id
  );

-- Composite (folder_id, workspace_id) FKs (PG16 column-specific ON DELETE SET NULL (folder_id) preserves NOT NULL workspace_id)
ALTER TABLE public.campaign_tracked_pins
  DROP CONSTRAINT IF EXISTS campaign_tracked_pins_folder_id_fkey,
  DROP CONSTRAINT IF EXISTS fk_ctp_folder_workspace,
  ADD CONSTRAINT fk_ctp_folder_workspace
  FOREIGN KEY (folder_id, workspace_id)
  REFERENCES public.keyword_folders (id, workspace_id)
  ON DELETE CASCADE;

ALTER TABLE public.campaign_pin_graph_seeds
  DROP CONSTRAINT IF EXISTS campaign_pin_graph_seeds_folder_id_fkey,
  DROP CONSTRAINT IF EXISTS fk_cpgs_folder_workspace,
  ADD CONSTRAINT fk_cpgs_folder_workspace
  FOREIGN KEY (folder_id, workspace_id)
  REFERENCES public.keyword_folders (id, workspace_id)
  ON DELETE CASCADE;

ALTER TABLE public.newborn_runs
  DROP CONSTRAINT IF EXISTS newborn_runs_folder_id_fkey,
  DROP CONSTRAINT IF EXISTS fk_nruns_folder_workspace,
  ADD CONSTRAINT fk_nruns_folder_workspace
  FOREIGN KEY (folder_id, workspace_id)
  REFERENCES public.keyword_folders (id, workspace_id)
  ON DELETE SET NULL (folder_id);

ALTER TABLE public.newborn_keyword_clusters
  DROP CONSTRAINT IF EXISTS newborn_keyword_clusters_folder_id_fkey,
  DROP CONSTRAINT IF EXISTS fk_nkc_folder_workspace,
  ADD CONSTRAINT fk_nkc_folder_workspace
  FOREIGN KEY (folder_id, workspace_id)
  REFERENCES public.keyword_folders (id, workspace_id)
  ON DELETE SET NULL (folder_id);

ALTER TABLE public.newborn_rule_profiles
  DROP CONSTRAINT IF EXISTS newborn_rule_profiles_folder_id_fkey,
  DROP CONSTRAINT IF EXISTS fk_nrp_folder_workspace,
  ADD CONSTRAINT fk_nrp_folder_workspace
  FOREIGN KEY (folder_id, workspace_id)
  REFERENCES public.keyword_folders (id, workspace_id)
  ON DELETE SET NULL (folder_id);

-- ============================================================================
-- 7. MISSING SAFE FKS & NUMERIC SNOWFLAKE PIN_ID CHECK CONSTRAINTS
--    (Explicitly NO FK on pin_visual_search_cache -> universal_master_pins:
--     Visual Lens intentionally caches on-demand lookups for unstored pins.)
-- ============================================================================

DELETE FROM public.campaign_tracked_pins ctp
WHERE NOT EXISTS (
  SELECT 1 FROM public.universal_master_pins ump WHERE ump.pin_id = ctp.pin_id
);

DELETE FROM public.campaign_pin_graph_seeds cpgs
WHERE NOT EXISTS (
  SELECT 1 FROM public.universal_master_pins ump WHERE ump.pin_id = cpgs.seed_pin_id
);

UPDATE public.competitor_profiles cp
SET source_folder_id = NULL,
    updated_at = NOW()
WHERE cp.source_folder_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM public.keyword_folders kf WHERE kf.id = cp.source_folder_id
  );

ALTER TABLE public.campaign_tracked_pins
  DROP CONSTRAINT IF EXISTS fk_ctp_pin_id,
  ADD CONSTRAINT fk_ctp_pin_id
  FOREIGN KEY (pin_id)
  REFERENCES public.universal_master_pins (pin_id)
  ON DELETE CASCADE;

ALTER TABLE public.campaign_pin_graph_seeds
  DROP CONSTRAINT IF EXISTS fk_cpgs_seed_pin_id,
  ADD CONSTRAINT fk_cpgs_seed_pin_id
  FOREIGN KEY (seed_pin_id)
  REFERENCES public.universal_master_pins (pin_id)
  ON DELETE CASCADE;

ALTER TABLE public.newborn_keyword_clusters
  DROP CONSTRAINT IF EXISTS fk_nkc_last_run_id,
  ADD CONSTRAINT fk_nkc_last_run_id
  FOREIGN KEY (last_run_id)
  REFERENCES public.newborn_runs (id)
  ON DELETE SET NULL;

ALTER TABLE public.competitor_profiles
  DROP CONSTRAINT IF EXISTS fk_cp_source_folder_id,
  ADD CONSTRAINT fk_cp_source_folder_id
  FOREIGN KEY (source_folder_id)
  REFERENCES public.keyword_folders (id)
  ON DELETE SET NULL;

ALTER TABLE public.universal_master_pins
  DROP CONSTRAINT IF EXISTS chk_ump_pin_id_numeric,
  ADD CONSTRAINT chk_ump_pin_id_numeric
  CHECK (pin_id ~ '^[0-9]{10,30}$');

ALTER TABLE public.pin_visual_search_cache
  DROP CONSTRAINT IF EXISTS chk_pvsc_pin_id_numeric,
  ADD CONSTRAINT chk_pvsc_pin_id_numeric
  CHECK (pin_id ~ '^[0-9]{10,30}$');

-- ============================================================================
-- 8. FIX pae_sync_canonical_keyword() TRUNCATION & UTC SNAPSHOT DATE DEFAULT
-- ============================================================================

CREATE OR REPLACE FUNCTION public.pae_sync_canonical_keyword()
RETURNS trigger
LANGUAGE plpgsql
AS $_$
DECLARE
  raw_input text;
  base_slug text;
  suffix text;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.keyword IS DISTINCT FROM OLD.keyword AND NEW.canonical_keyword IS NOT DISTINCT FROM OLD.canonical_keyword THEN
    raw_input := NEW.keyword;
  ELSE
    raw_input := COALESCE(NULLIF(TRIM(NEW.canonical_keyword), ''), NEW.keyword);
  END IF;
  base_slug := COALESCE(
    NULLIF(LOWER(REGEXP_REPLACE(REGEXP_REPLACE(TRIM(COALESCE(raw_input, '')), '[^a-zA-Z0-9]+', '-', 'g'), '^-+|-+$', '', 'g')), ''),
    NULLIF(LOWER(REGEXP_REPLACE(REGEXP_REPLACE(TRIM(COALESCE(NEW.keyword, '')), '[^a-zA-Z0-9]+', '-', 'g'), '^-+|-+$', '', 'g')), ''),
    'kw'
  );
  PERFORM pg_advisory_xact_lock(hashtext('kw_canon:' || LEFT(base_slug, 255)));
  IF EXISTS (
    SELECT 1 FROM public.tracked_keywords
    WHERE canonical_keyword = LEFT(base_slug, 255)
      AND (NEW.id IS NULL OR id <> NEW.id)
  ) THEN
    suffix := COALESCE(NEW.id::text, (FLOOR(RANDOM() * 900000 + 100000))::text);
    NEW.canonical_keyword := LEFT(base_slug, GREATEST(1, 255 - LENGTH(suffix) - 1)) || '-' || suffix;
  ELSE
    NEW.canonical_keyword := LEFT(base_slug, 255);
  END IF;
  RETURN NEW;
END;
$_$;

ALTER TABLE public.competitor_history_snapshots
  ALTER COLUMN recorded_date SET DEFAULT ((NOW() AT TIME ZONE 'UTC')::date);
