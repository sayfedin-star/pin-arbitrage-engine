/**
 * src/modules/pins/repository-daily-metrics.mjs
 *
 * Extracted Layer L3 SQL CTE builders for `ingestPinsBatch` (`< 165 LOC`, 0 SCCs):
 * - `buildPinIngestVelocityCtesSql`: 3-State Hydration vs Organic Zero-Save + `has_explicit_repins` DB guard
 * - `buildUpsertDailyMetricsCteSql`: `upsert_daily` CTE into `pins_daily_metrics`
 */

import { jsonbParam } from '../../db/client.mjs';
import { liveMasterPinPredicateSql, isPinTombstoned } from '../../lib/live-pin-sql.mjs';

function normalizeMetricBatchRows(rows) {
  return (Array.isArray(rows) ? rows : []).map((r) => {
    if (!r || typeof r !== 'object') return r;
    const rawStatus = String(r.pin_status || '').trim().toLowerCase();
    const fallbackStatus = String(r.metadata?.deleted_status || r.deleted_status || 'archived_404').trim().toLowerCase();
    const resolved = (rawStatus === 'archived_404' || rawStatus === 'deleted_404' || rawStatus === 'deleted_410')
      ? rawStatus
      : (isPinTombstoned(r)
        ? ((fallbackStatus === 'archived_404' || fallbackStatus === 'deleted_404' || fallbackStatus === 'deleted_410') ? fallbackStatus : 'archived_404')
        : 'live');
    if (r.pin_status === resolved) return r;
    return { ...r, pin_status: resolved };
  });
}

export function buildPinIngestVelocityCtesSql(tx, rows) {
  const safeRows = normalizeMetricBatchRows(rows);
  return tx`
      raw_batch AS (
        SELECT * FROM jsonb_to_recordset(${jsonbParam(tx, safeRows)}) AS u(
          pin_id text, creator_username text, pinner_username text, origin_creator_username text,
          board_id text, board_name text, board_slug text, board_url text, board_order_modified_at text,
          title text, title_tier int, domain text, clean_domain text, destination_url text, is_linkless boolean,
          image_url text, description text, alt_text text, dominant_color text,
          visual_annotations jsonb, created_at_pinterest text,
          save_count bigint, repin_count bigint, has_explicit_repins boolean,
          comment_count int, share_count int, reaction_count int,
          is_hydrated boolean, daily_save_velocity double precision, daily_repin_velocity double precision,
          delta_saves_24h bigint, delta_repins_24h bigint,
          gains_5d bigint, gains_7d bigint, gains_10d bigint, gains_15d bigint,
          is_product boolean, is_video boolean, is_carousel boolean, has_ai_disclosure boolean, is_repin boolean,
          has_explicit_repin_flag boolean,
          creation_method text, upload_provenance text, image_signature text, seo_noindex_reason text,
          canonical_pin_id text, root_pin_id text, root_age_verified boolean,
          first_discovered_pillar text, was_live_scraped boolean, is_cached_carryover boolean,
          pin_status text, deleted_at text, metadata jsonb
        )
      ),
      evaluated_batch AS (
        SELECT
          rb.pin_id, rb.creator_username, rb.pinner_username, rb.origin_creator_username,
          rb.board_id, rb.board_name, rb.board_slug, rb.board_url, rb.board_order_modified_at,
          rb.title, rb.title_tier, rb.domain, rb.clean_domain, rb.destination_url, rb.is_linkless,
          rb.image_url, rb.description, rb.alt_text, rb.dominant_color,
          rb.visual_annotations, rb.created_at_pinterest,
          rb.save_count, rb.repin_count, rb.has_explicit_repins,
          rb.comment_count, rb.share_count, rb.reaction_count,
          rb.is_hydrated, rb.daily_save_velocity, rb.daily_repin_velocity,
          rb.delta_saves_24h, rb.delta_repins_24h,
          rb.gains_5d, rb.gains_7d, rb.gains_10d, rb.gains_15d,
          rb.is_product, rb.is_video, rb.is_carousel, rb.has_ai_disclosure, rb.is_repin,
          rb.has_explicit_repin_flag,
          rb.creation_method, rb.upload_provenance, rb.image_signature, rb.seo_noindex_reason,
          rb.canonical_pin_id, rb.root_pin_id, rb.root_age_verified,
          rb.first_discovered_pillar, rb.was_live_scraped, rb.is_cached_carryover,
          rb.pin_status AS raw_pin_status, rb.deleted_at AS raw_deleted_at,
          rb.metadata, rb.safe_repin_count, rb.recorded_date,
          (
            NOT ${liveMasterPinPredicateSql(tx, 'rb', { hasVelocityColumn: false })}
            OR (
              ump_prev.pin_id IS NOT NULL
              AND NOT ${liveMasterPinPredicateSql(tx, 'ump_prev', { hasVelocityColumn: false })}
              AND NOT (rb.was_live_scraped = TRUE AND COALESCE(rb.is_cached_carryover, FALSE) = FALSE)
            )
          ) AS is_confirmed_deleted,
          COALESCE(
            CASE WHEN ump_prev.deleted_at IS NOT NULL THEN to_char(ump_prev.deleted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') ELSE NULL END,
            CASE WHEN jsonb_typeof(ump_prev.metadata) = 'object' THEN NULLIF(BTRIM(ump_prev.metadata->>'deleted_at'), '') ELSE NULL END
          ) AS prev_deleted_at,
          CASE
            WHEN ump_prev.pin_status IN ('archived_404', 'deleted_404', 'deleted_410')
            THEN ump_prev.pin_status
            WHEN jsonb_typeof(ump_prev.metadata) = 'object'
              AND COALESCE(ump_prev.metadata->>'deleted_status', '') IN ('archived_404', 'deleted_404', 'deleted_410')
            THEN ump_prev.metadata->>'deleted_status'
            ELSE NULL
          END AS prev_deleted_status,
          COALESCE(prev.save_count, prev_s.save_count) AS prev_save_count,
          COALESCE(prev.repin_count, prev_s.repin_count) AS prev_save_row_repin_count,
          prev.is_hydrated AS prev_is_hydrated,
          COALESCE(CASE WHEN prev.save_count IS NOT NULL THEN prev.recorded_date ELSE NULL END, prev_s.recorded_date, prev.recorded_date) AS prev_recorded_date,
          prev_r.repin_count AS prev_repin_count,
          prev_r.save_count AS prev_repin_row_save_count,
          prev_r.is_hydrated AS prev_repin_is_hydrated,
          prev_r.recorded_date AS prev_repin_recorded_date,
          ((prev.recorded_date IS NOT NULL AND prev.save_count IS NULL AND COALESCE(prev.is_hydrated, FALSE) = FALSE)
            OR (prev.recorded_date IS NOT NULL AND prev.save_count = 0 AND COALESCE(prev.is_hydrated, FALSE) = FALSE)
            OR (prev.recorded_date IS NULL AND ump_prev.pin_id IS NOT NULL AND (ump_prev.save_count IS NULL OR COALESCE(ump_prev.is_hydrated, FALSE) = FALSE))) AS is_unhydrated_baseline,
          ((prev_r.recorded_date IS NOT NULL AND prev_r.repin_count = 0 AND COALESCE(prev_r.is_hydrated, FALSE) = FALSE)
            OR (prev_r.recorded_date IS NULL AND ump_prev.pin_id IS NOT NULL AND ump_prev.repin_count IS NULL AND COALESCE(ump_prev.is_hydrated, FALSE) = FALSE)) AS is_repin_unhydrated_baseline,
          CASE
            WHEN ((prev.recorded_date IS NOT NULL AND prev.save_count IS NULL AND COALESCE(prev.is_hydrated, FALSE) = FALSE)
              OR (prev.recorded_date IS NOT NULL AND prev.save_count = 0 AND COALESCE(prev.is_hydrated, FALSE) = FALSE)
              OR (prev.recorded_date IS NULL AND ump_prev.pin_id IS NOT NULL AND (ump_prev.save_count IS NULL OR COALESCE(ump_prev.is_hydrated, FALSE) = FALSE)))
              AND rb.save_count IS NOT NULL AND rb.save_count >= 0 THEN true
            WHEN COALESCE(prev.save_count, prev_s.save_count) = 0 AND rb.save_count IS NOT NULL AND rb.save_count >= 100 THEN true
            WHEN (prev.save_count = 0 AND COALESCE(prev.is_hydrated, FALSE) = TRUE)
              OR (prev.save_count IS NULL AND prev_s.save_count = 0 AND COALESCE(prev_s.is_hydrated, FALSE) = TRUE)
              AND rb.save_count IS NOT NULL AND rb.save_count > 0 THEN
              NOT ((rb.recorded_date - COALESCE(CASE WHEN prev.save_count IS NOT NULL THEN prev.recorded_date ELSE NULL END, prev_s.recorded_date)) >= 1
                AND COALESCE(rb.safe_repin_count, 0) < 25
                AND (rb.save_count < 25 OR (COALESCE(NULLIF(TRIM(rb.created_at_pinterest), '')::timestamptz, ump_prev.created_at_pinterest) IS NOT NULL
                  AND EXTRACT(EPOCH FROM (NOW() - COALESCE(NULLIF(TRIM(rb.created_at_pinterest), '')::timestamptz, ump_prev.created_at_pinterest))) >= 0
                  AND EXTRACT(EPOCH FROM (NOW() - COALESCE(NULLIF(TRIM(rb.created_at_pinterest), '')::timestamptz, ump_prev.created_at_pinterest))) / 86400.0 <= 14
                  AND rb.save_count < 50)))
            WHEN COALESCE(prev.save_count, prev_s.save_count) IS NOT NULL AND rb.save_count IS NOT NULL AND rb.save_count > COALESCE(prev.save_count, prev_s.save_count) AND (
              COALESCE(prev.save_count, prev_s.save_count) < 0
              OR (COALESCE(CASE WHEN prev.save_count IS NOT NULL THEN prev.repin_count ELSE prev_s.repin_count END, 0) > 0
                  AND COALESCE(prev.save_count, prev_s.save_count) = COALESCE(CASE WHEN prev.save_count IS NOT NULL THEN prev.repin_count ELSE prev_s.repin_count END, 0)
                  AND rb.save_count > COALESCE(NULLIF(rb.safe_repin_count, 0), CASE WHEN prev.save_count IS NOT NULL THEN prev.repin_count ELSE prev_s.repin_count END) * 1.35)
              OR (COALESCE(CASE WHEN prev.save_count IS NOT NULL THEN prev.repin_count ELSE prev_s.repin_count END, 0) = 0
                  AND COALESCE(rb.safe_repin_count, 0) >= 25
                  AND rb.save_count >= COALESCE(prev.save_count, prev_s.save_count) * 2.5)
              OR (COALESCE(prev.save_count, prev_s.save_count) > 0 AND rb.save_count >= COALESCE(prev.save_count, prev_s.save_count) * 4
                  AND (rb.save_count - COALESCE(prev.save_count, prev_s.save_count)) >= 2500)
              OR (COALESCE(prev.save_count, prev_s.save_count) < 500 AND (rb.save_count - COALESCE(prev.save_count, prev_s.save_count)) > 2000
                  AND (COALESCE(prev.save_count, prev_s.save_count) <= 0 OR (rb.save_count::numeric / GREATEST(1, COALESCE(prev.save_count, prev_s.save_count))) > 20))
            ) THEN true ELSE false
          END AS is_save_jump,
          CASE
            WHEN ((prev_r.recorded_date IS NOT NULL AND prev_r.repin_count = 0 AND COALESCE(prev_r.is_hydrated, FALSE) = FALSE)
              OR (prev_r.recorded_date IS NULL AND ump_prev.pin_id IS NOT NULL AND ump_prev.repin_count IS NULL AND COALESCE(ump_prev.is_hydrated, FALSE) = FALSE))
              AND rb.safe_repin_count IS NOT NULL AND rb.safe_repin_count >= 0 THEN true
            WHEN prev_r.repin_count IS NOT NULL AND rb.safe_repin_count IS NOT NULL AND rb.safe_repin_count > prev_r.repin_count AND (
              (prev_r.repin_count <= 0 AND rb.safe_repin_count >= 25)
              OR (prev_r.repin_count > 0 AND prev_r.repin_count < 100 AND rb.safe_repin_count >= 500
                  AND (rb.save_count IS NULL OR prev_r.save_count IS NULL OR GREATEST(0, rb.save_count - prev_r.save_count) < (rb.safe_repin_count - prev_r.repin_count) * 0.25))
              OR (prev_r.repin_count > 0 AND rb.safe_repin_count >= prev_r.repin_count * 4 AND (rb.safe_repin_count - prev_r.repin_count) >= 200
                  AND (rb.save_count IS NULL OR prev_r.save_count IS NULL OR GREATEST(0, rb.save_count - prev_r.save_count) < (rb.safe_repin_count - prev_r.repin_count) * 0.15))
            ) THEN true ELSE false
          END AS is_repin_jump
        FROM (
          SELECT rb_sub.*,
            CASE WHEN rb_sub.repin_count IS NULL THEN NULL::bigint WHEN rb_sub.repin_count > 0 THEN rb_sub.repin_count
              WHEN rb_sub.repin_count = 0 AND COALESCE(rb_sub.has_explicit_repins, FALSE) = TRUE THEN 0::bigint ELSE NULL::bigint END AS safe_repin_count,
            (NOW() AT TIME ZONE 'UTC')::date AS recorded_date
          FROM raw_batch rb_sub
        ) rb
        LEFT JOIN universal_master_pins ump_prev ON ump_prev.pin_id = rb.pin_id
        LEFT JOIN LATERAL (
          SELECT pm.save_count, pm.repin_count, pm.is_hydrated, pm.recorded_date FROM pins_daily_metrics pm
          WHERE pm.pin_id = rb.pin_id AND pm.recorded_date < rb.recorded_date
          ORDER BY pm.recorded_date DESC LIMIT 1
        ) prev ON TRUE
        LEFT JOIN LATERAL (
          SELECT pm.save_count, pm.repin_count, pm.is_hydrated, pm.recorded_date FROM pins_daily_metrics pm
          WHERE prev.save_count IS NULL AND COALESCE(prev.is_hydrated, FALSE) = TRUE
            AND pm.pin_id = rb.pin_id AND pm.recorded_date < rb.recorded_date AND pm.save_count IS NOT NULL
          ORDER BY pm.recorded_date DESC LIMIT 1
        ) prev_s ON TRUE
        LEFT JOIN LATERAL (
          SELECT pm.repin_count, pm.save_count, pm.is_hydrated, pm.recorded_date FROM pins_daily_metrics pm
          WHERE pm.pin_id = rb.pin_id AND pm.recorded_date < rb.recorded_date AND pm.repin_count IS NOT NULL
          ORDER BY pm.recorded_date DESC LIMIT 1
        ) prev_r ON TRUE
      ),
      computed_batch AS (
        SELECT eb.*,
          CASE
            WHEN eb.is_confirmed_deleted = TRUE THEN
              CASE
                WHEN eb.raw_pin_status = 'deleted_410' OR eb.prev_deleted_status = 'deleted_410'
                  OR (jsonb_typeof(eb.metadata) = 'object' AND COALESCE(eb.metadata->>'deleted_status', eb.metadata->>'status', '') = 'deleted_410')
                THEN 'deleted_410'
                WHEN eb.raw_pin_status IN ('deleted_404', 'archived_404') THEN eb.raw_pin_status
                WHEN eb.prev_deleted_status IN ('deleted_404', 'archived_404') THEN eb.prev_deleted_status
                WHEN jsonb_typeof(eb.metadata) = 'object' AND COALESCE(eb.metadata->>'deleted_status', '') IN ('deleted_404', 'archived_404') THEN eb.metadata->>'deleted_status'
                ELSE 'archived_404'
              END
            ELSE 'live'
          END AS pin_status,
          CASE
            WHEN eb.is_confirmed_deleted = TRUE THEN
              COALESCE(
                CASE WHEN NULLIF(BTRIM(eb.prev_deleted_at), '') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' THEN NULLIF(BTRIM(eb.prev_deleted_at), '')::timestamptz ELSE NULL END,
                CASE WHEN NULLIF(BTRIM(eb.raw_deleted_at), '') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' THEN NULLIF(BTRIM(eb.raw_deleted_at), '')::timestamptz ELSE NULL END,
                CASE WHEN jsonb_typeof(eb.metadata) = 'object' AND NULLIF(BTRIM(eb.metadata->>'deleted_at'), '') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' THEN (eb.metadata->>'deleted_at')::timestamptz ELSE NULL END,
                NOW()
              )
            ELSE NULL::timestamptz
          END AS effective_deleted_at,
          CASE WHEN eb.is_confirmed_deleted = TRUE THEN NULL::bigint ELSE eb.save_count END AS effective_save_count,
          CASE WHEN eb.is_confirmed_deleted = TRUE THEN NULL::bigint ELSE eb.safe_repin_count END AS effective_repin_count,
          CASE WHEN eb.is_confirmed_deleted = TRUE THEN NULL::int ELSE eb.comment_count END AS effective_comment_count,
          CASE WHEN eb.is_confirmed_deleted = TRUE THEN NULL::int ELSE eb.share_count END AS effective_share_count,
          CASE WHEN eb.is_confirmed_deleted = TRUE THEN NULL::int ELSE eb.reaction_count END AS effective_reaction_count,
          CASE WHEN eb.is_confirmed_deleted = TRUE THEN FALSE ELSE (eb.is_hydrated OR eb.save_count IS NOT NULL) END AS effective_is_hydrated,
          CASE WHEN eb.is_confirmed_deleted = TRUE THEN NULL::bigint ELSE eb.gains_5d END AS effective_gains_5d,
          CASE WHEN eb.is_confirmed_deleted = TRUE THEN NULL::bigint ELSE eb.gains_7d END AS effective_gains_7d,
          CASE WHEN eb.is_confirmed_deleted = TRUE THEN NULL::bigint ELSE eb.gains_10d END AS effective_gains_10d,
          CASE WHEN eb.is_confirmed_deleted = TRUE THEN NULL::bigint ELSE eb.gains_15d END AS effective_gains_15d,
          CASE
            WHEN eb.is_confirmed_deleted = TRUE THEN
              (CASE WHEN jsonb_typeof(eb.metadata) = 'object' THEN eb.metadata ELSE '{}'::jsonb END)
              || jsonb_build_object(
                'is_deleted', true,
                'deleted_status', CASE
                  WHEN jsonb_typeof(eb.metadata) = 'object'
                    AND COALESCE(eb.metadata->>'deleted_status', '') IN ('deleted_410', 'deleted_404')
                  THEN eb.metadata->>'deleted_status'
                  WHEN jsonb_typeof(eb.metadata) = 'object'
                    AND COALESCE(eb.metadata->>'status', '') IN ('deleted_410', 'deleted_404')
                  THEN eb.metadata->>'status'
                  WHEN eb.prev_deleted_status IN ('deleted_410', 'deleted_404')
                  THEN eb.prev_deleted_status
                  ELSE 'archived_404'
                END,
                'deleted_at', COALESCE(
                  eb.prev_deleted_at,
                  NULLIF(BTRIM(CASE WHEN jsonb_typeof(eb.metadata) = 'object' THEN eb.metadata->>'deleted_at' ELSE '' END), ''),
                  to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                )
              )
            ELSE (
              COALESCE(eb.metadata, '{}'::jsonb)
              || CASE WHEN COALESCE(eb.has_explicit_repin_flag, FALSE) = TRUE THEN '{"has_explicit_repin_flag":true}'::jsonb ELSE '{}'::jsonb END
            )
          END AS effective_metadata,
          CASE
            WHEN eb.is_confirmed_deleted = TRUE OR eb.was_live_scraped = FALSE OR COALESCE(eb.is_cached_carryover, FALSE) = TRUE THEN NULL::double precision
            WHEN eb.save_count IS NULL THEN NULL
            WHEN eb.save_count >= 10000001 OR eb.prev_save_count >= 10000001 THEN 0::double precision
            WHEN eb.is_unhydrated_baseline OR eb.is_save_jump THEN 0::double precision
            WHEN eb.prev_save_count IS NOT NULL AND (eb.prev_save_count > 0 OR (eb.prev_save_count = 0 AND COALESCE(eb.prev_is_hydrated, FALSE) = TRUE))
             AND (eb.recorded_date - eb.prev_recorded_date) >= 1 THEN
              LEAST(25000::double precision, ROUND(GREATEST(0, eb.save_count - eb.prev_save_count)::numeric / GREATEST(1, (eb.recorded_date - eb.prev_recorded_date)), 2)::double precision)
            WHEN eb.prev_save_count IS NULL THEN NULL::double precision
            WHEN eb.daily_save_velocity IS NOT NULL THEN LEAST(25000::double precision, GREATEST(0::double precision, eb.daily_save_velocity))
            ELSE NULL::double precision
          END AS effective_save_velocity,
          CASE
            WHEN eb.is_confirmed_deleted = TRUE OR eb.was_live_scraped = FALSE OR COALESCE(eb.is_cached_carryover, FALSE) = TRUE THEN NULL::double precision
            WHEN eb.safe_repin_count IS NULL THEN NULL
            WHEN eb.safe_repin_count >= 10000001 OR eb.prev_repin_count >= 10000001 THEN 0::double precision
            WHEN eb.is_repin_unhydrated_baseline OR eb.is_repin_jump THEN 0::double precision
            WHEN eb.prev_repin_count IS NOT NULL AND (eb.prev_repin_count > 0 OR (eb.prev_repin_count = 0 AND COALESCE(eb.prev_repin_is_hydrated, FALSE) = TRUE))
             AND (eb.recorded_date - eb.prev_repin_recorded_date) >= 1 THEN
              LEAST(25000::double precision, ROUND(GREATEST(0, eb.safe_repin_count - eb.prev_repin_count)::numeric / GREATEST(1, (eb.recorded_date - eb.prev_repin_recorded_date)), 2)::double precision)
            WHEN eb.prev_repin_count IS NULL THEN NULL::double precision
            WHEN eb.daily_repin_velocity IS NOT NULL THEN LEAST(25000::double precision, GREATEST(0::double precision, eb.daily_repin_velocity))
            ELSE NULL::double precision
          END AS effective_repin_velocity,
          CASE
            WHEN eb.is_confirmed_deleted = TRUE OR eb.was_live_scraped = FALSE OR COALESCE(eb.is_cached_carryover, FALSE) = TRUE THEN NULL::bigint
            WHEN eb.save_count IS NULL OR eb.is_unhydrated_baseline THEN NULL::bigint
            WHEN eb.save_count >= 10000001 OR eb.prev_save_count >= 10000001 THEN 0::bigint
            WHEN eb.is_save_jump THEN 0::bigint
            WHEN eb.prev_save_count IS NOT NULL AND (eb.prev_save_count > 0 OR (eb.prev_save_count = 0 AND COALESCE(eb.prev_is_hydrated, FALSE) = TRUE))
             AND (eb.recorded_date - eb.prev_recorded_date) >= 1 THEN
              LEAST(25000::bigint, ROUND(GREATEST(0, eb.save_count - eb.prev_save_count)::numeric / GREATEST(1, (eb.recorded_date - eb.prev_recorded_date)))::bigint)
            WHEN eb.prev_save_count IS NULL THEN NULL::bigint
            WHEN eb.delta_saves_24h IS NOT NULL THEN LEAST(25000::bigint, GREATEST(0::bigint, eb.delta_saves_24h))
            WHEN eb.daily_save_velocity IS NOT NULL THEN LEAST(25000::bigint, ROUND(GREATEST(0::numeric, eb.daily_save_velocity::numeric))::bigint)
            ELSE NULL::bigint
          END AS true_delta_saves_24h,
          CASE
            WHEN eb.is_confirmed_deleted = TRUE OR eb.was_live_scraped = FALSE OR COALESCE(eb.is_cached_carryover, FALSE) = TRUE THEN NULL::bigint
            WHEN eb.safe_repin_count IS NULL OR eb.is_repin_unhydrated_baseline THEN NULL::bigint
            WHEN eb.safe_repin_count >= 10000001 OR eb.prev_repin_count >= 10000001 THEN 0::bigint
            WHEN eb.is_repin_jump THEN 0::bigint
            WHEN eb.prev_repin_count IS NOT NULL AND (eb.prev_repin_count > 0 OR (eb.prev_repin_count = 0 AND COALESCE(eb.prev_repin_is_hydrated, FALSE) = TRUE))
             AND (eb.recorded_date - eb.prev_repin_recorded_date) >= 1 THEN
              LEAST(25000::bigint, ROUND(GREATEST(0, eb.safe_repin_count - eb.prev_repin_count)::numeric / GREATEST(1, (eb.recorded_date - eb.prev_repin_recorded_date)))::bigint)
            WHEN eb.prev_repin_count IS NULL THEN NULL::bigint
            WHEN eb.delta_repins_24h IS NOT NULL THEN LEAST(25000::bigint, GREATEST(0::bigint, eb.delta_repins_24h::bigint))
            ELSE NULL::bigint
          END AS true_delta_repins_24h
        FROM evaluated_batch eb
      )
  `;
}

export function buildUpsertDailyMetricsCteSql(tx) {
  return tx`
      upsert_daily AS (
        INSERT INTO pins_daily_metrics (
          pin_id, recorded_date, is_hydrated, save_count, repin_count, comment_count, share_count, reaction_count,
          daily_save_velocity, daily_repin_velocity, updated_at
        )
        SELECT cb.pin_id, cb.recorded_date, (cb.is_hydrated OR cb.save_count IS NOT NULL),
          cb.save_count, cb.safe_repin_count, cb.comment_count, cb.share_count, cb.reaction_count,
          cb.effective_save_velocity, cb.effective_repin_velocity, NOW()
        FROM computed_batch cb
        WHERE cb.save_count IS NOT NULL
          AND COALESCE(cb.is_confirmed_deleted, FALSE) = FALSE
          AND ${liveMasterPinPredicateSql(tx, 'cb', { hasVelocityColumn: false })}
          AND (
            (cb.was_live_scraped = TRUE AND COALESCE(cb.is_cached_carryover, FALSE) = FALSE)
            OR (cb.prev_recorded_date IS NULL
                AND NOT EXISTS (SELECT 1 FROM pins_daily_metrics pdm_ex WHERE pdm_ex.pin_id = cb.pin_id))
          )
        ORDER BY cb.pin_id ASC
        ON CONFLICT (pin_id, recorded_date) DO UPDATE SET
          is_hydrated = (pins_daily_metrics.is_hydrated OR EXCLUDED.is_hydrated),
          save_count = CASE WHEN COALESCE(EXCLUDED.save_count, 0) > 0 THEN EXCLUDED.save_count WHEN COALESCE(pins_daily_metrics.save_count, 0) > 0 THEN pins_daily_metrics.save_count ELSE COALESCE(EXCLUDED.save_count, pins_daily_metrics.save_count) END,
          repin_count = CASE WHEN COALESCE(EXCLUDED.repin_count, 0) > 0 THEN EXCLUDED.repin_count WHEN COALESCE(pins_daily_metrics.repin_count, 0) > 0 THEN pins_daily_metrics.repin_count ELSE COALESCE(EXCLUDED.repin_count, pins_daily_metrics.repin_count) END,
          comment_count = COALESCE(EXCLUDED.comment_count, pins_daily_metrics.comment_count),
          share_count = COALESCE(EXCLUDED.share_count, pins_daily_metrics.share_count),
          reaction_count = COALESCE(EXCLUDED.reaction_count, pins_daily_metrics.reaction_count),
          daily_save_velocity = COALESCE(EXCLUDED.daily_save_velocity, pins_daily_metrics.daily_save_velocity),
          daily_repin_velocity = COALESCE(EXCLUDED.daily_repin_velocity, pins_daily_metrics.daily_repin_velocity),
          updated_at = NOW()
        WHERE (pins_daily_metrics.is_hydrated OR EXCLUDED.is_hydrated) IS DISTINCT FROM pins_daily_metrics.is_hydrated
          OR (CASE WHEN COALESCE(EXCLUDED.save_count, 0) > 0 THEN EXCLUDED.save_count WHEN COALESCE(pins_daily_metrics.save_count, 0) > 0 THEN pins_daily_metrics.save_count ELSE COALESCE(EXCLUDED.save_count, pins_daily_metrics.save_count) END) IS DISTINCT FROM pins_daily_metrics.save_count
          OR (CASE WHEN COALESCE(EXCLUDED.repin_count, 0) > 0 THEN EXCLUDED.repin_count WHEN COALESCE(pins_daily_metrics.repin_count, 0) > 0 THEN pins_daily_metrics.repin_count ELSE COALESCE(EXCLUDED.repin_count, pins_daily_metrics.repin_count) END) IS DISTINCT FROM pins_daily_metrics.repin_count
          OR COALESCE(EXCLUDED.comment_count, pins_daily_metrics.comment_count) IS DISTINCT FROM pins_daily_metrics.comment_count
          OR COALESCE(EXCLUDED.share_count, pins_daily_metrics.share_count) IS DISTINCT FROM pins_daily_metrics.share_count
          OR COALESCE(EXCLUDED.reaction_count, pins_daily_metrics.reaction_count) IS DISTINCT FROM pins_daily_metrics.reaction_count
          OR COALESCE(EXCLUDED.daily_save_velocity, pins_daily_metrics.daily_save_velocity) IS DISTINCT FROM pins_daily_metrics.daily_save_velocity
          OR COALESCE(EXCLUDED.daily_repin_velocity, pins_daily_metrics.daily_repin_velocity) IS DISTINCT FROM pins_daily_metrics.daily_repin_velocity
      )
  `;
}
