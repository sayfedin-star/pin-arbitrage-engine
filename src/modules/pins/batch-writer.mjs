/**
 * src/modules/pins/batch-writer.mjs
 *
 * Layer L3 Atomic Batch Writer (`ingestPinsBatch` - Unified CTE SSOT).
 * Upserts `universal_master_pins` (all 13 canonical structural DNA columns),
 * `pins_daily_metrics` (including `is_hydrated`), `keyword_serp_positions`,
 * and `competitor_board_pins` in a single transaction with 100% SQL parity
 * for 3-State Hydration vs Organic Zero-Save velocity math.
 */

import { jsonbParam } from '../../db/client.mjs';
import { prepareBatchIngestionPayload } from './ingest-normalizer.mjs';

/**
 * Atomic Batch Ingest (`ingestPinsBatch`)
 *
 * @param {Function} sql - Unified PostgreSQL client
 * @param {Array<object>} pins - Array of pins from crawlers/scrapers
 * @param {string|object} [accountUsernameOrOptions={}] - Account username or options object
 * @param {object} [maybeOptions={}] - Additional options when username is passed as string
 * @returns {Promise<{ ok: boolean, ingested: number, inserted: number, updated: number, added: number, filtered: number, total: number }>}
 */
export async function ingestPinsBatch(sql, pins = [], accountUsernameOrOptions = {}, maybeOptions = {}) {
  if (!Array.isArray(pins) || pins.length === 0) {
    return { ok: true, ingested: 0, inserted: 0, updated: 0, added: 0, filtered: 0, total: 0 };
  }

  const { rows, serpRows, competitorRows, filteredCount, options } = prepareBatchIngestionPayload(
    pins,
    accountUsernameOrOptions,
    maybeOptions
  );

  if (rows.length === 0 && serpRows.length === 0 && competitorRows.length === 0) {
    return { ok: true, ingested: 0, inserted: 0, updated: 0, added: 0, filtered: filteredCount, total: pins.length };
  }

  const isLiveSync = Boolean(options.isLiveSync);

  const executeAtomicBatch = async (tx) => {
    // 1. Execute upsert_pins (universal_master_pins + pins_daily_metrics) FIRST before child FK tables
    const res = rows.length > 0 ? await tx`
      WITH raw_batch AS (
        SELECT *
        FROM jsonb_to_recordset(${jsonbParam(tx, rows)}) AS u(
          pin_id text, creator_username text, pinner_username text, origin_creator_username text,
          board_id text, board_name text, board_slug text, board_url text, board_order_modified_at text,
          title text, domain text, clean_domain text, destination_url text, is_linkless boolean,
          image_url text, description text, alt_text text, dominant_color text,
          visual_annotations jsonb, created_at_pinterest text,
          save_count bigint, repin_count bigint, comment_count int, share_count int, reaction_count int,
          is_hydrated boolean, daily_save_velocity double precision, daily_repin_velocity double precision,
          delta_saves_24h bigint, delta_repins_24h bigint,
          gains_5d bigint, gains_7d bigint, gains_10d bigint, gains_15d bigint,
          is_product boolean, is_video boolean, is_carousel boolean, has_ai_disclosure boolean, is_repin boolean,
          creation_method text, upload_provenance text, image_signature text, seo_noindex_reason text,
          canonical_pin_id text, root_pin_id text, root_age_verified boolean,
          first_discovered_pillar text, was_live_scraped boolean, is_cached_carryover boolean, metadata jsonb
        )
      ),
      evaluated_batch AS (
        SELECT
          rb.*,
          prev.save_count AS prev_save_count,
          prev.repin_count AS prev_repin_count,
          prev.is_hydrated AS prev_is_hydrated,
          prev.recorded_date AS prev_recorded_date,
          (
            (prev.recorded_date IS NOT NULL AND (prev.save_count IS NULL OR COALESCE(prev.is_hydrated, FALSE) = FALSE))
            OR (prev.recorded_date IS NULL AND ump_prev.pin_id IS NOT NULL AND (ump_prev.save_count IS NULL OR COALESCE(ump_prev.is_hydrated, FALSE) = FALSE))
          ) AS is_unhydrated_baseline,
          CASE
            WHEN (
              (prev.recorded_date IS NOT NULL AND (prev.save_count IS NULL OR COALESCE(prev.is_hydrated, FALSE) = FALSE))
              OR (prev.recorded_date IS NULL AND ump_prev.pin_id IS NOT NULL AND (ump_prev.save_count IS NULL OR COALESCE(ump_prev.is_hydrated, FALSE) = FALSE))
            ) AND rb.save_count IS NOT NULL AND rb.save_count >= 0 THEN true
            WHEN prev.save_count = 0 AND COALESCE(prev.is_hydrated, FALSE) = TRUE AND rb.save_count IS NOT NULL AND rb.save_count > 0 THEN
              NOT (
                (rb.recorded_date - prev.recorded_date) >= 1
                AND COALESCE(rb.repin_count, 0) < 25
                AND (
                  rb.save_count < 25
                  OR (
                    COALESCE(NULLIF(TRIM(rb.created_at_pinterest), '')::timestamptz, ump_prev.created_at_pinterest) IS NOT NULL
                    AND EXTRACT(EPOCH FROM (NOW() - COALESCE(NULLIF(TRIM(rb.created_at_pinterest), '')::timestamptz, ump_prev.created_at_pinterest))) >= 0
                    AND EXTRACT(EPOCH FROM (NOW() - COALESCE(NULLIF(TRIM(rb.created_at_pinterest), '')::timestamptz, ump_prev.created_at_pinterest))) / 86400.0 <= 14
                    AND rb.save_count < 50
                  )
                )
              )
            WHEN prev.save_count IS NOT NULL AND rb.save_count IS NOT NULL AND rb.save_count > prev.save_count AND (
              prev.save_count < 0
              OR (COALESCE(prev.repin_count, 0) > 0 AND prev.save_count = prev.repin_count AND rb.save_count > COALESCE(NULLIF(rb.repin_count, 0), prev.repin_count) * 1.35)
              OR (COALESCE(prev.repin_count, 0) = 0 AND COALESCE(rb.repin_count, 0) >= 25 AND rb.save_count >= prev.save_count * 2.5)
              OR (prev.save_count > 0 AND rb.save_count >= prev.save_count * 4 AND (rb.save_count - prev.save_count) >= 2500)
              OR (prev.save_count < 500 AND (rb.save_count - prev.save_count) > 2000 AND (prev.save_count <= 0 OR (rb.save_count::numeric / GREATEST(1, prev.save_count)) > 20))
            ) THEN true ELSE false
          END AS is_save_jump,
          CASE
            WHEN (
              (prev.recorded_date IS NOT NULL AND (prev.repin_count IS NULL OR COALESCE(prev.is_hydrated, FALSE) = FALSE))
              OR (prev.recorded_date IS NULL AND ump_prev.pin_id IS NOT NULL AND (ump_prev.repin_count IS NULL OR COALESCE(ump_prev.is_hydrated, FALSE) = FALSE))
            ) AND rb.repin_count IS NOT NULL AND rb.repin_count >= 0 THEN true
            WHEN prev.repin_count IS NOT NULL AND rb.repin_count IS NOT NULL AND rb.repin_count > prev.repin_count AND (
              (prev.repin_count <= 0 AND rb.repin_count >= 25)
              OR (prev.repin_count > 0 AND prev.repin_count < 100 AND rb.repin_count >= 500
                  AND (rb.save_count IS NULL OR prev.save_count IS NULL OR GREATEST(0, rb.save_count - prev.save_count) < (rb.repin_count - prev.repin_count) * 0.25))
              OR (prev.repin_count > 0 AND rb.repin_count >= prev.repin_count * 4 AND (rb.repin_count - prev.repin_count) >= 200
                  AND (rb.save_count IS NULL OR prev.save_count IS NULL OR GREATEST(0, rb.save_count - prev.save_count) < (rb.repin_count - prev.repin_count) * 0.15))
            ) THEN true ELSE false
          END AS is_repin_jump
        FROM (
          SELECT rb_sub.*, (NOW() AT TIME ZONE 'UTC')::date AS recorded_date
          FROM raw_batch rb_sub
        ) rb
        LEFT JOIN universal_master_pins ump_prev ON ump_prev.pin_id = rb.pin_id
        LEFT JOIN LATERAL (
          SELECT pm.save_count, pm.repin_count, pm.is_hydrated, pm.recorded_date
          FROM pins_daily_metrics pm
          WHERE pm.pin_id = rb.pin_id
            AND pm.recorded_date < rb.recorded_date
          ORDER BY pm.recorded_date DESC
          LIMIT 1
        ) prev ON TRUE
      ),
      computed_batch AS (
        SELECT
          eb.*,
          CASE
            WHEN eb.was_live_scraped = FALSE OR COALESCE(eb.is_cached_carryover, FALSE) = TRUE THEN NULL::double precision
            WHEN eb.save_count IS NULL THEN NULL
            WHEN eb.is_unhydrated_baseline THEN 0::double precision
            WHEN eb.is_save_jump THEN 0::double precision
            WHEN eb.prev_save_count IS NOT NULL
             AND (eb.prev_save_count > 0 OR (eb.prev_save_count = 0 AND COALESCE(eb.prev_is_hydrated, FALSE) = TRUE))
             AND (eb.recorded_date - eb.prev_recorded_date) >= 1 THEN
              LEAST(25000::double precision, ROUND(GREATEST(0, eb.save_count - eb.prev_save_count)::numeric / GREATEST(1, (eb.recorded_date - eb.prev_recorded_date)), 2)::double precision)
            WHEN eb.prev_save_count IS NULL THEN NULL::double precision
            WHEN eb.daily_save_velocity IS NOT NULL THEN LEAST(25000::double precision, GREATEST(0::double precision, eb.daily_save_velocity))
            ELSE NULL::double precision
          END AS effective_save_velocity,
          CASE
            WHEN eb.was_live_scraped = FALSE OR COALESCE(eb.is_cached_carryover, FALSE) = TRUE THEN NULL::double precision
            WHEN eb.repin_count IS NULL THEN NULL
            WHEN eb.is_unhydrated_baseline OR eb.is_repin_jump OR eb.is_save_jump THEN 0::double precision
            WHEN eb.prev_repin_count IS NOT NULL
             AND (eb.prev_repin_count > 0 OR (eb.prev_repin_count = 0 AND COALESCE(eb.prev_is_hydrated, FALSE) = TRUE))
             AND (eb.recorded_date - eb.prev_recorded_date) >= 1 THEN
              LEAST(25000::double precision, ROUND(GREATEST(0, eb.repin_count - eb.prev_repin_count)::numeric / GREATEST(1, (eb.recorded_date - eb.prev_recorded_date)), 2)::double precision)
            WHEN eb.prev_save_count IS NULL THEN NULL::double precision
            WHEN eb.daily_repin_velocity IS NOT NULL THEN LEAST(25000::double precision, GREATEST(0::double precision, eb.daily_repin_velocity))
            ELSE NULL::double precision
          END AS effective_repin_velocity,
          CASE
            WHEN eb.was_live_scraped = FALSE OR COALESCE(eb.is_cached_carryover, FALSE) = TRUE THEN NULL::bigint
            WHEN eb.save_count IS NULL THEN NULL
            WHEN eb.is_unhydrated_baseline THEN NULL::bigint
            WHEN eb.is_save_jump THEN 0::bigint
            WHEN eb.prev_save_count IS NOT NULL
             AND (eb.prev_save_count > 0 OR (eb.prev_save_count = 0 AND COALESCE(eb.prev_is_hydrated, FALSE) = TRUE))
             AND (eb.recorded_date - eb.prev_recorded_date) >= 1 THEN
              LEAST(25000::bigint, ROUND(GREATEST(0, eb.save_count - eb.prev_save_count)::numeric / GREATEST(1, (eb.recorded_date - eb.prev_recorded_date)))::bigint)
            WHEN eb.prev_save_count IS NULL THEN NULL::bigint
            WHEN eb.delta_saves_24h IS NOT NULL THEN LEAST(25000::bigint, GREATEST(0::bigint, eb.delta_saves_24h))
            WHEN eb.daily_save_velocity IS NOT NULL THEN LEAST(25000::bigint, ROUND(GREATEST(0::numeric, eb.daily_save_velocity::numeric))::bigint)
            ELSE NULL::bigint
          END AS true_delta_saves_24h,
          CASE
            WHEN eb.was_live_scraped = FALSE OR COALESCE(eb.is_cached_carryover, FALSE) = TRUE THEN NULL::bigint
            WHEN eb.repin_count IS NULL THEN NULL
            WHEN eb.is_unhydrated_baseline THEN NULL::bigint
            WHEN eb.is_repin_jump OR eb.is_save_jump THEN 0::bigint
            WHEN eb.prev_repin_count IS NOT NULL
             AND (eb.prev_repin_count > 0 OR (eb.prev_repin_count = 0 AND COALESCE(eb.prev_is_hydrated, FALSE) = TRUE))
             AND (eb.recorded_date - eb.prev_recorded_date) >= 1 THEN
              LEAST(25000::bigint, ROUND(GREATEST(0, eb.repin_count - eb.prev_repin_count)::numeric / GREATEST(1, (eb.recorded_date - eb.prev_recorded_date)))::bigint)
            WHEN eb.prev_save_count IS NULL THEN NULL::bigint
            WHEN eb.delta_repins_24h IS NOT NULL THEN LEAST(25000::bigint, GREATEST(0::bigint, eb.delta_repins_24h::bigint))
            ELSE NULL::bigint
          END AS true_delta_repins_24h
        FROM evaluated_batch eb
      ),
      upsert_pins AS (
        INSERT INTO universal_master_pins (
          pin_id, creator_username, pinner_username, origin_creator_username,
          board_id, board_name, board_slug, board_url, board_order_modified_at,
          title, domain, clean_domain, destination_url, is_linkless,
          image_url, description, alt_text, dominant_color, visual_annotations, created_at_pinterest,
          save_count, repin_count, comment_count, share_count, reaction_count, is_hydrated,
          daily_save_velocity, daily_repin_velocity, delta_saves_24h, delta_repins_24h,
          gains_5d, gains_7d, gains_10d, gains_15d,
          is_product, is_video, is_carousel, has_ai_disclosure, is_repin,
          creation_method, upload_provenance, image_signature, seo_noindex_reason,
          canonical_pin_id, root_pin_id, root_age_verified,
          first_discovered_pillar, first_discovered_at, last_scraped_at, updated_at, metadata
        )
        SELECT
          cb.pin_id, cb.creator_username, cb.pinner_username, cb.origin_creator_username,
          cb.board_id, cb.board_name, cb.board_slug, cb.board_url,
          NULLIF(TRIM(cb.board_order_modified_at), '')::timestamptz,
          cb.title, cb.domain,
          COALESCE(NULLIF(cb.clean_domain, ''), LOWER(REGEXP_REPLACE(TRIM(COALESCE(cb.domain, '')), '^www\\.', ''))),
          cb.destination_url, COALESCE(cb.is_linkless, FALSE),
          cb.image_url, cb.description, cb.alt_text, cb.dominant_color, cb.visual_annotations,
          NULLIF(TRIM(cb.created_at_pinterest), '')::timestamptz,
          cb.save_count, cb.repin_count, cb.comment_count, cb.share_count, cb.reaction_count,
          (cb.is_hydrated OR cb.save_count IS NOT NULL),
          cb.effective_save_velocity, cb.effective_repin_velocity, cb.true_delta_saves_24h, cb.true_delta_repins_24h,
          cb.gains_5d, cb.gains_7d, cb.gains_10d, cb.gains_15d,
          COALESCE(cb.is_product, FALSE), COALESCE(cb.is_video, FALSE), COALESCE(cb.is_carousel, FALSE),
          COALESCE(cb.has_ai_disclosure, FALSE), COALESCE(cb.is_repin, FALSE),
          cb.creation_method, COALESCE(NULLIF(TRIM(cb.upload_provenance), ''), 'UNKNOWN'),
          cb.image_signature, NULLIF(TRIM(cb.seo_noindex_reason), ''),
          NULLIF(TRIM(cb.canonical_pin_id), ''), NULLIF(TRIM(cb.root_pin_id), ''), COALESCE(cb.root_age_verified, FALSE),
          cb.first_discovered_pillar, NOW(),
          CASE WHEN cb.was_live_scraped = TRUE THEN NOW() ELSE NULL END,
          NOW(), cb.metadata
        FROM computed_batch cb
        ORDER BY cb.pin_id ASC
        ON CONFLICT (pin_id) DO UPDATE SET
          creator_username = COALESCE(NULLIF(EXCLUDED.creator_username, ''), universal_master_pins.creator_username),
          pinner_username = COALESCE(NULLIF(EXCLUDED.pinner_username, ''), universal_master_pins.pinner_username),
          origin_creator_username = COALESCE(NULLIF(EXCLUDED.origin_creator_username, ''), universal_master_pins.origin_creator_username),
          board_id = COALESCE(NULLIF(EXCLUDED.board_id, ''), universal_master_pins.board_id),
          board_name = COALESCE(NULLIF(EXCLUDED.board_name, ''), universal_master_pins.board_name),
          board_slug = COALESCE(NULLIF(EXCLUDED.board_slug, ''), universal_master_pins.board_slug),
          board_url = COALESCE(NULLIF(EXCLUDED.board_url, ''), universal_master_pins.board_url),
          board_order_modified_at = COALESCE(EXCLUDED.board_order_modified_at, universal_master_pins.board_order_modified_at),
          title = CASE
            WHEN EXCLUDED.title IS NOT NULL AND BTRIM(EXCLUDED.title) <> ''
             AND EXCLUDED.title !~* '(^|\\s)(Inspiration|Idea)$'
             AND EXCLUDED.title !~* '^(Untitled(\\s+Pin)?|Pin(\\s*#?\\s*\\w+)?|Pinterest\\s+(Visual\\s+Guide|Pin\\s+Idea))$'
            THEN EXCLUDED.title
            ELSE COALESCE(NULLIF(universal_master_pins.title, ''), EXCLUDED.title)
          END,
          domain = COALESCE(NULLIF(EXCLUDED.domain, ''), universal_master_pins.domain),
          clean_domain = COALESCE(NULLIF(EXCLUDED.clean_domain, ''), universal_master_pins.clean_domain),
          destination_url = COALESCE(NULLIF(EXCLUDED.destination_url, ''), universal_master_pins.destination_url),
          is_linkless = (universal_master_pins.is_linkless OR COALESCE(EXCLUDED.is_linkless, FALSE)),
          image_url = COALESCE(NULLIF(EXCLUDED.image_url, ''), universal_master_pins.image_url),
          description = COALESCE(NULLIF(EXCLUDED.description, ''), universal_master_pins.description),
          alt_text = COALESCE(NULLIF(EXCLUDED.alt_text, ''), universal_master_pins.alt_text),
          dominant_color = CASE WHEN EXCLUDED.dominant_color NOT IN ('', '#888888') THEN EXCLUDED.dominant_color ELSE universal_master_pins.dominant_color END,
          visual_annotations = CASE WHEN jsonb_array_length(COALESCE(EXCLUDED.visual_annotations, '[]'::jsonb)) > 0 THEN EXCLUDED.visual_annotations ELSE universal_master_pins.visual_annotations END,
          created_at_pinterest = COALESCE(EXCLUDED.created_at_pinterest, universal_master_pins.created_at_pinterest),
          save_count = CASE
            WHEN COALESCE(EXCLUDED.save_count, 0) > 0 THEN EXCLUDED.save_count
            WHEN COALESCE(universal_master_pins.save_count, 0) > 0 THEN universal_master_pins.save_count
            ELSE COALESCE(EXCLUDED.save_count, universal_master_pins.save_count)
          END,
          repin_count = CASE
            WHEN COALESCE(EXCLUDED.repin_count, 0) > 0 THEN EXCLUDED.repin_count
            WHEN COALESCE(universal_master_pins.repin_count, 0) > 0 THEN universal_master_pins.repin_count
            ELSE COALESCE(EXCLUDED.repin_count, universal_master_pins.repin_count)
          END,
          comment_count = GREATEST(universal_master_pins.comment_count, EXCLUDED.comment_count),
          share_count = GREATEST(universal_master_pins.share_count, EXCLUDED.share_count),
          reaction_count = GREATEST(COALESCE(universal_master_pins.reaction_count, 0), COALESCE(EXCLUDED.reaction_count, 0)),
          is_hydrated = (universal_master_pins.is_hydrated OR EXCLUDED.is_hydrated OR EXCLUDED.save_count IS NOT NULL),
          daily_save_velocity = COALESCE(EXCLUDED.daily_save_velocity, universal_master_pins.daily_save_velocity),
          daily_repin_velocity = COALESCE(EXCLUDED.daily_repin_velocity, universal_master_pins.daily_repin_velocity),
          delta_saves_24h = COALESCE(EXCLUDED.delta_saves_24h, universal_master_pins.delta_saves_24h),
          delta_repins_24h = COALESCE(EXCLUDED.delta_repins_24h, universal_master_pins.delta_repins_24h),
          gains_5d = COALESCE(EXCLUDED.gains_5d, universal_master_pins.gains_5d),
          gains_7d = COALESCE(EXCLUDED.gains_7d, universal_master_pins.gains_7d),
          gains_10d = COALESCE(EXCLUDED.gains_10d, universal_master_pins.gains_10d),
          gains_15d = COALESCE(EXCLUDED.gains_15d, universal_master_pins.gains_15d),
          is_product = (universal_master_pins.is_product OR COALESCE(EXCLUDED.is_product, FALSE)),
          is_video = (universal_master_pins.is_video OR COALESCE(EXCLUDED.is_video, FALSE)),
          is_carousel = (universal_master_pins.is_carousel OR COALESCE(EXCLUDED.is_carousel, FALSE)),
          has_ai_disclosure = (universal_master_pins.has_ai_disclosure OR COALESCE(EXCLUDED.has_ai_disclosure, FALSE)),
          is_repin = (universal_master_pins.is_repin OR COALESCE(EXCLUDED.is_repin, FALSE)),
          creation_method = CASE
            WHEN NULLIF(TRIM(EXCLUDED.creation_method), '') IS NOT NULL AND LOWER(TRIM(EXCLUDED.creation_method)) NOT IN ('pinterest_platform', 'unhydrated_stub') THEN EXCLUDED.creation_method
            WHEN LOWER(TRIM(COALESCE(universal_master_pins.creation_method, ''))) = 'unhydrated_stub' AND NULLIF(TRIM(EXCLUDED.creation_method), '') IS NOT NULL THEN EXCLUDED.creation_method
            ELSE COALESCE(NULLIF(universal_master_pins.creation_method, ''), EXCLUDED.creation_method)
          END,
          upload_provenance = CASE
            WHEN NULLIF(TRIM(EXCLUDED.upload_provenance), '') IS NOT NULL AND UPPER(TRIM(EXCLUDED.upload_provenance)) <> 'UNKNOWN' THEN EXCLUDED.upload_provenance
            ELSE COALESCE(NULLIF(TRIM(universal_master_pins.upload_provenance), ''), 'UNKNOWN')
          END,
          image_signature = COALESCE(NULLIF(EXCLUDED.image_signature, ''), universal_master_pins.image_signature),
          seo_noindex_reason = COALESCE(NULLIF(EXCLUDED.seo_noindex_reason, ''), universal_master_pins.seo_noindex_reason),
          canonical_pin_id = COALESCE(NULLIF(EXCLUDED.canonical_pin_id, ''), universal_master_pins.canonical_pin_id),
          root_pin_id = COALESCE(NULLIF(EXCLUDED.root_pin_id, ''), universal_master_pins.root_pin_id),
          root_age_verified = (universal_master_pins.root_age_verified OR COALESCE(EXCLUDED.root_age_verified, FALSE)),
          metadata = (
            (
              (CASE WHEN jsonb_typeof(universal_master_pins.metadata) = 'object' THEN universal_master_pins.metadata ELSE '{}'::jsonb END)
              - ARRAY['rich_metadata','story_pin_data','carousel_data','embed_data','native_pin_stats','pin_join_annotations','shopping_data','videos','images','raw_pin']::text[]
            )
            || COALESCE(EXCLUDED.metadata, '{}'::jsonb)
            || jsonb_build_object(
                 'reactions', CASE
                   WHEN jsonb_typeof(EXCLUDED.metadata->'reactions') = 'object' AND EXCLUDED.metadata->'reactions' <> '{}'::jsonb THEN EXCLUDED.metadata->'reactions'
                   WHEN jsonb_typeof(universal_master_pins.metadata->'reactions') = 'object' AND universal_master_pins.metadata->'reactions' <> '{}'::jsonb THEN universal_master_pins.metadata->'reactions'
                   ELSE '{}'::jsonb
                 END,
                 'reaction_count', GREATEST(
                   CASE WHEN (universal_master_pins.metadata->>'reaction_count') ~ '^\\d+$' THEN (universal_master_pins.metadata->>'reaction_count')::int ELSE 0 END,
                   CASE WHEN jsonb_typeof(universal_master_pins.metadata->'reactions') = 'number' THEN (universal_master_pins.metadata->'reactions')::int ELSE 0 END,
                   CASE WHEN (EXCLUDED.metadata->>'reaction_count') ~ '^\\d+$' THEN (EXCLUDED.metadata->>'reaction_count')::int ELSE 0 END,
                   COALESCE(universal_master_pins.reaction_count, 0),
                   COALESCE(EXCLUDED.reaction_count, 0)
                 )
               )
            || CASE
                 WHEN COALESCE(NULLIF(universal_master_pins.metadata->>'creation_method', ''), NULLIF(universal_master_pins.metadata->>'method', '')) IS NOT NULL
                  AND LOWER(TRIM(COALESCE(NULLIF(universal_master_pins.metadata->>'creation_method', ''), NULLIF(universal_master_pins.metadata->>'method', '')))) NOT IN ('pinterest_platform', 'unhydrated_stub')
                  AND (COALESCE(NULLIF(EXCLUDED.metadata->>'creation_method', ''), NULLIF(EXCLUDED.metadata->>'method', '')) IS NULL
                       OR LOWER(TRIM(COALESCE(NULLIF(EXCLUDED.metadata->>'creation_method', ''), NULLIF(EXCLUDED.metadata->>'method', '')))) IN ('pinterest_platform', 'unhydrated_stub'))
                 THEN jsonb_build_object(
                   'creation_method', COALESCE(NULLIF(universal_master_pins.metadata->>'creation_method', ''), NULLIF(universal_master_pins.metadata->>'method', '')),
                   'method', COALESCE(NULLIF(universal_master_pins.metadata->>'creation_method', ''), NULLIF(universal_master_pins.metadata->>'method', ''))
                 )
                 ELSE '{}'::jsonb
               END
            || CASE
                 WHEN ${isLiveSync} = TRUE AND COALESCE(universal_master_pins.save_count, 0) > 0
                  AND universal_master_pins.last_scraped_at IS NOT NULL
                  AND (universal_master_pins.last_scraped_at AT TIME ZONE 'UTC')::date = (NOW() AT TIME ZONE 'UTC')::date
                  AND ((EXCLUDED.save_count IS NOT NULL AND universal_master_pins.save_count IS DISTINCT FROM EXCLUDED.save_count)
                       OR (EXCLUDED.repin_count IS NOT NULL AND universal_master_pins.repin_count IS DISTINCT FROM EXCLUDED.repin_count))
                 THEN jsonb_build_object('intraday_snapshots', (
                   SELECT COALESCE(jsonb_agg(elem ORDER BY ord), '[]'::jsonb) FROM (
                     SELECT elem, ord FROM jsonb_array_elements(
                       (CASE WHEN jsonb_typeof(universal_master_pins.metadata->'intraday_snapshots') = 'array' THEN universal_master_pins.metadata->'intraday_snapshots' ELSE '[]'::jsonb END)
                       || jsonb_build_array(jsonb_build_object(
                         'id', 'intra_' || (FLOOR(EXTRACT(EPOCH FROM universal_master_pins.last_scraped_at) * 1000))::bigint::text || '_' || (FLOOR(EXTRACT(EPOCH FROM clock_timestamp()) * 1000) % 10000)::int::text,
                         'snapshot_date', ((NOW() AT TIME ZONE 'UTC')::date)::text,
                         'recorded_at', to_char(universal_master_pins.last_scraped_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
                         'save_count', COALESCE(universal_master_pins.save_count, 0), 'repin_count', COALESCE(universal_master_pins.repin_count, 0),
                         'comment_count', COALESCE(universal_master_pins.comment_count, 0), 'share_count', COALESCE(universal_master_pins.share_count, 0)
                       ))
                     ) WITH ORDINALITY AS t(elem, ord) ORDER BY ord DESC LIMIT 24
                   ) recent_intra
                 )) ELSE '{}'::jsonb
               END
          ) - CASE WHEN ${isLiveSync} = TRUE THEN 'deleted_snapshot_dates' ELSE '' END
            || CASE
                 WHEN ${isLiveSync} = TRUE THEN jsonb_build_object('deleted_snapshot_dates', (
                   SELECT COALESCE(jsonb_agg(elem), '[]'::jsonb)
                   FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(universal_master_pins.metadata->'deleted_snapshot_dates') = 'array' THEN universal_master_pins.metadata->'deleted_snapshot_dates' ELSE '[]'::jsonb END) AS elem
                   WHERE elem <> (NOW() AT TIME ZONE 'UTC')::date::text
                 )) ELSE '{}'::jsonb
               END,
          last_scraped_at = COALESCE(EXCLUDED.last_scraped_at, universal_master_pins.last_scraped_at),
          updated_at = NOW()
        WHERE EXCLUDED.last_scraped_at IS NOT NULL OR ${isLiveSync} = TRUE
          OR (NULLIF(EXCLUDED.title, '') IS NOT NULL AND EXCLUDED.title IS DISTINCT FROM universal_master_pins.title)
          OR (NULLIF(EXCLUDED.clean_domain, '') IS NOT NULL AND EXCLUDED.clean_domain IS DISTINCT FROM universal_master_pins.clean_domain)
          OR (NULLIF(EXCLUDED.destination_url, '') IS NOT NULL AND EXCLUDED.destination_url IS DISTINCT FROM universal_master_pins.destination_url)
          OR (NULLIF(EXCLUDED.image_url, '') IS NOT NULL AND EXCLUDED.image_url IS DISTINCT FROM universal_master_pins.image_url)
          OR (NULLIF(EXCLUDED.creator_username, '') IS NOT NULL AND EXCLUDED.creator_username IS DISTINCT FROM universal_master_pins.creator_username)
          OR (NULLIF(EXCLUDED.pinner_username, '') IS NOT NULL AND EXCLUDED.pinner_username IS DISTINCT FROM universal_master_pins.pinner_username)
          OR (NULLIF(EXCLUDED.origin_creator_username, '') IS NOT NULL AND EXCLUDED.origin_creator_username IS DISTINCT FROM universal_master_pins.origin_creator_username)
          OR (NULLIF(EXCLUDED.board_url, '') IS NOT NULL AND EXCLUDED.board_url IS DISTINCT FROM universal_master_pins.board_url)
          OR (EXCLUDED.board_order_modified_at IS NOT NULL AND EXCLUDED.board_order_modified_at IS DISTINCT FROM universal_master_pins.board_order_modified_at)
          OR (NULLIF(EXCLUDED.canonical_pin_id, '') IS NOT NULL AND EXCLUDED.canonical_pin_id IS DISTINCT FROM universal_master_pins.canonical_pin_id)
          OR (NULLIF(EXCLUDED.root_pin_id, '') IS NOT NULL AND EXCLUDED.root_pin_id IS DISTINCT FROM universal_master_pins.root_pin_id)
          OR (NULLIF(EXCLUDED.seo_noindex_reason, '') IS NOT NULL AND EXCLUDED.seo_noindex_reason IS DISTINCT FROM universal_master_pins.seo_noindex_reason)
          OR (NULLIF(EXCLUDED.upload_provenance, '') IS NOT NULL AND UPPER(TRIM(EXCLUDED.upload_provenance)) <> 'UNKNOWN' AND EXCLUDED.upload_provenance IS DISTINCT FROM universal_master_pins.upload_provenance)
          OR (EXCLUDED.root_age_verified = TRUE AND universal_master_pins.root_age_verified = FALSE)
          OR (EXCLUDED.is_repin = TRUE AND universal_master_pins.is_repin = FALSE)
          OR (EXCLUDED.is_linkless = TRUE AND universal_master_pins.is_linkless = FALSE)
          OR (EXCLUDED.is_carousel = TRUE AND universal_master_pins.is_carousel = FALSE)
          OR (EXCLUDED.has_ai_disclosure = TRUE AND universal_master_pins.has_ai_disclosure = FALSE)
          OR (EXCLUDED.save_count IS NOT NULL AND EXCLUDED.save_count IS DISTINCT FROM universal_master_pins.save_count)
          OR (EXCLUDED.repin_count IS NOT NULL AND EXCLUDED.repin_count IS DISTINCT FROM universal_master_pins.repin_count)
          OR (EXCLUDED.comment_count IS NOT NULL AND EXCLUDED.comment_count > COALESCE(universal_master_pins.comment_count, -1))
          OR (EXCLUDED.share_count IS NOT NULL AND EXCLUDED.share_count > COALESCE(universal_master_pins.share_count, -1))
          OR (EXCLUDED.daily_save_velocity IS NOT NULL AND EXCLUDED.daily_save_velocity IS DISTINCT FROM universal_master_pins.daily_save_velocity)
          OR (EXCLUDED.daily_repin_velocity IS NOT NULL AND EXCLUDED.daily_repin_velocity IS DISTINCT FROM universal_master_pins.daily_repin_velocity)
          OR (EXCLUDED.delta_saves_24h IS NOT NULL AND EXCLUDED.delta_saves_24h IS DISTINCT FROM universal_master_pins.delta_saves_24h)
          OR (EXCLUDED.delta_repins_24h IS NOT NULL AND EXCLUDED.delta_repins_24h IS DISTINCT FROM universal_master_pins.delta_repins_24h)
          OR (EXCLUDED.gains_5d IS NOT NULL AND EXCLUDED.gains_5d IS DISTINCT FROM universal_master_pins.gains_5d)
          OR (EXCLUDED.gains_7d IS NOT NULL AND EXCLUDED.gains_7d IS DISTINCT FROM universal_master_pins.gains_7d)
          OR (EXCLUDED.gains_10d IS NOT NULL AND EXCLUDED.gains_10d IS DISTINCT FROM universal_master_pins.gains_10d)
          OR (EXCLUDED.gains_15d IS NOT NULL AND EXCLUDED.gains_15d IS DISTINCT FROM universal_master_pins.gains_15d)
          OR (EXCLUDED.is_hydrated = TRUE AND universal_master_pins.is_hydrated = FALSE)
        RETURNING pin_id, (xmax = 0) AS is_insert
      ),
      upsert_daily AS (
        INSERT INTO pins_daily_metrics (
          pin_id, recorded_date, is_hydrated, save_count, repin_count, comment_count, share_count, reaction_count,
          daily_save_velocity, daily_repin_velocity, updated_at
        )
        SELECT cb.pin_id, cb.recorded_date, (cb.is_hydrated OR cb.save_count IS NOT NULL),
          cb.save_count, cb.repin_count, cb.comment_count, cb.share_count, cb.reaction_count,
          cb.effective_save_velocity, cb.effective_repin_velocity, NOW()
        FROM computed_batch cb
        WHERE (cb.was_live_scraped = TRUE AND COALESCE(cb.is_cached_carryover, FALSE) = FALSE)
           OR (cb.save_count IS NOT NULL AND cb.prev_recorded_date IS NULL
               AND NOT EXISTS (SELECT 1 FROM pins_daily_metrics pdm_ex WHERE pdm_ex.pin_id = cb.pin_id))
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
      )
      SELECT pin_id, is_insert FROM upsert_pins;
    ` : [];

    // 2. SERP Positions upsert (runs strictly AFTER upsert_pins so FK pin_id exists)
    if (!options.skipSerpUpsert && serpRows.length > 0) {
      await tx`
        INSERT INTO keyword_serp_positions (
          keyword_id, pin_id, rank_position, is_displaced, displaced_date,
          last_known_rank, vacuum_opportunity_score, prev_rank_position, crawled_at, updated_at
        )
        SELECT DISTINCT ON (u.keyword_id, u.pin_id)
          u.keyword_id, u.pin_id,
          CASE WHEN COALESCE(u.is_displaced, FALSE) THEN NULL ELSE u.rank_position END,
          COALESCE(u.is_displaced, FALSE),
          CASE WHEN COALESCE(u.is_displaced, FALSE) THEN NOW() ELSE NULL END,
          COALESCE(u.last_known_rank, CASE WHEN COALESCE(u.is_displaced, FALSE) THEN COALESCE(k_ex.rank_position, k_ex.last_known_rank) ELSE NULL END),
          u.vacuum_opportunity_score, NULL,
          CASE
            WHEN COALESCE(u.is_cached_carryover, FALSE) = TRUE AND COALESCE(u.was_live_scraped, FALSE) = FALSE
             AND k_ex.pin_id IS NOT NULL AND k_ex.is_displaced IS NOT DISTINCT FROM COALESCE(u.is_displaced, FALSE)
             AND k_ex.rank_position IS NOT DISTINCT FROM (CASE WHEN COALESCE(u.is_displaced, FALSE) THEN NULL ELSE u.rank_position END)
            THEN k_ex.crawled_at ELSE NOW()
          END, NOW()
        FROM jsonb_to_recordset(${jsonbParam(tx, serpRows)}) AS u(
          pin_id text, keyword_id int, rank_position int, is_displaced boolean, last_known_rank int, vacuum_opportunity_score double precision,
          was_live_scraped boolean, is_cached_carryover boolean
        )
        LEFT JOIN keyword_serp_positions k_ex ON k_ex.keyword_id = u.keyword_id AND k_ex.pin_id = u.pin_id
        WHERE u.keyword_id IS NOT NULL AND u.keyword_id > 0
          AND ((CASE WHEN COALESCE(u.is_displaced, FALSE) THEN NULL ELSE u.rank_position END) >= 1
               OR COALESCE(u.last_known_rank, k_ex.rank_position, k_ex.last_known_rank) >= 1)
          AND EXISTS (SELECT 1 FROM universal_master_pins ump WHERE ump.pin_id = u.pin_id)
        ORDER BY u.keyword_id ASC, u.pin_id ASC
        ON CONFLICT (keyword_id, pin_id) DO UPDATE SET
          prev_rank_position = CASE WHEN EXCLUDED.is_displaced = FALSE AND keyword_serp_positions.rank_position IS NOT NULL THEN keyword_serp_positions.rank_position ELSE keyword_serp_positions.prev_rank_position END,
          rank_position = CASE WHEN EXCLUDED.is_displaced = TRUE THEN NULL ELSE EXCLUDED.rank_position END,
          is_displaced = EXCLUDED.is_displaced,
          displaced_date = CASE WHEN EXCLUDED.is_displaced = FALSE THEN NULL ELSE COALESCE(keyword_serp_positions.displaced_date, EXCLUDED.displaced_date, NOW()) END,
          last_known_rank = COALESCE(EXCLUDED.last_known_rank, keyword_serp_positions.last_known_rank),
          vacuum_opportunity_score = COALESCE(EXCLUDED.vacuum_opportunity_score, keyword_serp_positions.vacuum_opportunity_score),
          crawled_at = COALESCE(EXCLUDED.crawled_at, keyword_serp_positions.crawled_at),
          updated_at = NOW()
        WHERE EXCLUDED.crawled_at IS DISTINCT FROM keyword_serp_positions.crawled_at
          OR EXCLUDED.is_displaced IS DISTINCT FROM keyword_serp_positions.is_displaced
          OR (CASE WHEN EXCLUDED.is_displaced = TRUE THEN NULL ELSE EXCLUDED.rank_position END) IS DISTINCT FROM keyword_serp_positions.rank_position
          OR COALESCE(EXCLUDED.last_known_rank, keyword_serp_positions.last_known_rank) IS DISTINCT FROM keyword_serp_positions.last_known_rank
          OR COALESCE(EXCLUDED.vacuum_opportunity_score, keyword_serp_positions.vacuum_opportunity_score) IS DISTINCT FROM keyword_serp_positions.vacuum_opportunity_score;
      `;
    }

    // 3. Competitor board pins join table upsert (runs strictly AFTER upsert_pins so FK pin_id exists)
    if (competitorRows.length > 0) {
      await tx`
        INSERT INTO competitor_board_pins (competitor_id, board_id, pin_id, position, discovered_at)
        SELECT DISTINCT ON (u.competitor_id, COALESCE(u.board_id, ''), u.pin_id)
          u.competitor_id, COALESCE(u.board_id, ''), u.pin_id, u.rank_position, NOW()
        FROM jsonb_to_recordset(${jsonbParam(tx, competitorRows)}) AS u(
          pin_id text, competitor_id int, board_id text, rank_position int
        )
        WHERE u.competitor_id IS NOT NULL AND u.competitor_id > 0
          AND EXISTS (SELECT 1 FROM universal_master_pins ump WHERE ump.pin_id = u.pin_id)
        ORDER BY u.competitor_id ASC, COALESCE(u.board_id, '') ASC, u.pin_id ASC
        ON CONFLICT (competitor_id, board_id, pin_id) DO UPDATE SET
          position = COALESCE(EXCLUDED.position, competitor_board_pins.position);
      `;
    }

    return res;
  };

  const res = options.inTransaction
    ? await executeAtomicBatch(sql)
    : (typeof sql.begin === 'function'
      ? await sql.begin(executeAtomicBatch)
      : (typeof sql.transaction === 'function' ? await sql.transaction(executeAtomicBatch) : await executeAtomicBatch(sql)));

  const inserted = Array.isArray(res) ? res.filter((r) => r.is_insert).length : 0;
  const updated = Array.isArray(res) ? res.filter((r) => !r.is_insert).length : 0;
  return { ok: true, ingested: Array.isArray(res) ? res.length : 0, inserted, updated, added: inserted, filtered: filteredCount, total: pins.length };
}
