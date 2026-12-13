/**
 * src/modules/pins/repository.mjs
 *
 * Layer L3 Atomic Batch Writer (`ingestPinsBatch` - Unified CTE SSOT, `< 360 LOC`).
 * Upserts `universal_master_pins` (all 13 canonical structural DNA columns, `has_explicit_repins`
 * DB guard, L0 `title_tier` ON CONFLICT healing, false `idea_pin` healing),
 * `pins_daily_metrics` (via `repository-daily-metrics.mjs`), `keyword_serp_positions`,
 * and `competitor_board_pins` in a single atomic transaction.
 */

import { liveMasterPinPredicateSql, isPinTombstoned } from '../../lib/live-pin-sql.mjs';
import { prepareBatchIngestionPayload } from './ingest-normalizer.mjs';
import {
  displaceTombstonedSerpPositionsTx,
  resolveCanonicalDeletedStatus
} from './catalog-hydration.mjs';
import {
  buildPinIngestVelocityCtesSql,
  buildUpsertDailyMetricsCteSql
} from './repository-daily-metrics.mjs';
import {
  upsertSerpPositionsBatch,
  upsertCompetitorBoardPinsBatch,
  promoteUnresolvedGuestPinsBatch
} from './batch-writer-joins.mjs';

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
  const liveTombstoneOverrides = new Map();
  for (const p of pins) {
    if (!p || typeof p !== 'object' || Array.isArray(p)) continue;
    const rawHttp = Number(p.status ?? p.http_status ?? p.metadata?.http_status ?? 0);
    if (!isPinTombstoned(p) && p.confirmed_deleted !== true && rawHttp !== 404 && rawHttp !== 410) continue;
    const rawId = String(p.pin_id ?? p.id ?? '').trim();
    if (!/^[0-9]{10,30}$/.test(rawId)) continue;
    const isCached = Boolean(p.from_hydration_cache === true || p.scrape_failed === true || p.fromCache === true);
    const liveScraped = !isCached;
    const delStatus = resolveCanonicalDeletedStatus(p);
    const prev = liveTombstoneOverrides.get(rawId);
    liveTombstoneOverrides.set(rawId, {
      wasLiveScraped: Boolean(prev?.wasLiveScraped || liveScraped),
      deletedStatus: delStatus !== 'archived_404' ? delStatus : (prev?.deletedStatus || delStatus)
    });
  }
  for (const r of rows) {
    if (isPinTombstoned(r)) {
      const ov = liveTombstoneOverrides.get(r.pin_id);
      if (ov?.wasLiveScraped || !r.is_cached_carryover) r.was_live_scraped = true;
      if (ov?.deletedStatus && r.metadata && typeof r.metadata === 'object') {
        r.metadata.deleted_status = ov.deletedStatus;
      }
    } else if (isLiveSync && !r.is_cached_carryover) {
      r.was_live_scraped = true;
    }
  }

  const executeAtomicBatch = async (tx) => {
    const res = rows.length > 0 ? await tx`
      WITH ${buildPinIngestVelocityCtesSql(tx, rows)},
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
          cb.title, NULLIF(BTRIM(cb.domain), ''), NULLIF(BTRIM(cb.clean_domain), ''),
          cb.destination_url, COALESCE(cb.is_linkless, FALSE),
          cb.image_url, cb.description, cb.alt_text, cb.dominant_color, cb.visual_annotations,
          NULLIF(TRIM(cb.created_at_pinterest), '')::timestamptz,
          cb.effective_save_count, cb.effective_repin_count, cb.effective_comment_count, cb.effective_share_count, cb.effective_reaction_count,
          cb.effective_is_hydrated,
          cb.effective_save_velocity, cb.effective_repin_velocity, cb.true_delta_saves_24h, cb.true_delta_repins_24h,
          cb.effective_gains_5d, cb.effective_gains_7d, cb.effective_gains_10d, cb.effective_gains_15d,
          COALESCE(cb.is_product, FALSE), COALESCE(cb.is_video, FALSE), COALESCE(cb.is_carousel, FALSE),
          COALESCE(cb.has_ai_disclosure, FALSE), COALESCE(cb.is_repin, FALSE),
          cb.creation_method, COALESCE(NULLIF(TRIM(cb.upload_provenance), ''), 'UNKNOWN'),
          cb.image_signature, NULLIF(TRIM(cb.seo_noindex_reason), ''),
          NULLIF(TRIM(cb.canonical_pin_id), ''), NULLIF(TRIM(cb.root_pin_id), ''), COALESCE(cb.root_age_verified, FALSE),
          cb.first_discovered_pillar, NOW(),
          CASE WHEN cb.was_live_scraped = TRUE THEN NOW() ELSE NULL END,
          NOW(), cb.effective_metadata
        FROM computed_batch cb
        ORDER BY cb.pin_id ASC
        ON CONFLICT (pin_id) DO UPDATE SET
          creator_username = CASE
            WHEN COALESCE(EXCLUDED.metadata->>'is_deleted', 'false') = 'true' THEN universal_master_pins.creator_username
            WHEN COALESCE(NULLIF(EXCLUDED.origin_creator_username, ''), NULLIF(universal_master_pins.origin_creator_username, '')) IS NOT NULL
              THEN COALESCE(NULLIF(EXCLUDED.origin_creator_username, ''), NULLIF(universal_master_pins.origin_creator_username, ''))
            WHEN (universal_master_pins.is_repin OR COALESCE(EXCLUDED.is_repin, FALSE))
              THEN NULL
            ELSE COALESCE(NULLIF(EXCLUDED.creator_username, ''), universal_master_pins.creator_username)
          END,
          pinner_username = CASE WHEN COALESCE(EXCLUDED.metadata->>'is_deleted', 'false') = 'true' THEN universal_master_pins.pinner_username ELSE COALESCE(NULLIF(EXCLUDED.pinner_username, ''), universal_master_pins.pinner_username) END,
          origin_creator_username = CASE WHEN COALESCE(EXCLUDED.metadata->>'is_deleted', 'false') = 'true' THEN universal_master_pins.origin_creator_username ELSE COALESCE(NULLIF(EXCLUDED.origin_creator_username, ''), universal_master_pins.origin_creator_username) END,
          board_id = CASE WHEN COALESCE(EXCLUDED.metadata->>'is_deleted', 'false') = 'true' THEN universal_master_pins.board_id ELSE COALESCE(NULLIF(EXCLUDED.board_id, ''), universal_master_pins.board_id) END,
          board_name = CASE WHEN COALESCE(EXCLUDED.metadata->>'is_deleted', 'false') = 'true' THEN universal_master_pins.board_name ELSE COALESCE(NULLIF(EXCLUDED.board_name, ''), universal_master_pins.board_name) END,
          board_slug = CASE WHEN COALESCE(EXCLUDED.metadata->>'is_deleted', 'false') = 'true' THEN universal_master_pins.board_slug ELSE COALESCE(NULLIF(EXCLUDED.board_slug, ''), universal_master_pins.board_slug) END,
          board_url = CASE WHEN COALESCE(EXCLUDED.metadata->>'is_deleted', 'false') = 'true' THEN universal_master_pins.board_url ELSE COALESCE(NULLIF(EXCLUDED.board_url, ''), universal_master_pins.board_url) END,
          board_order_modified_at = CASE WHEN COALESCE(EXCLUDED.metadata->>'is_deleted', 'false') = 'true' THEN universal_master_pins.board_order_modified_at ELSE COALESCE(EXCLUDED.board_order_modified_at, universal_master_pins.board_order_modified_at) END,
          title = CASE
            WHEN COALESCE(EXCLUDED.metadata->>'is_deleted', 'false') = 'true' THEN universal_master_pins.title
            WHEN EXCLUDED.title IS NOT NULL AND BTRIM(EXCLUDED.title) <> ''
             AND EXCLUDED.title !~* '(^|\\s)(Inspiration|Idea)$'
             AND EXCLUDED.title !~* '^(Untitled(\\s+Pin)?|Pin(\\s*#?\\s*\\w+)?|Pinterest\\s+(Visual\\s+Guide|Pin\\s+Idea))$'
             AND (
               universal_master_pins.title IS NULL
               OR BTRIM(universal_master_pins.title) = ''
               OR universal_master_pins.title ~ '^[\\s.,!?:;\\-_~|•·/\\\\()\\[\\]{}]+$'
               OR universal_master_pins.title ~* '^(Untitled(\\s+Pin)?|Pin(\\s*#?\\s*\\w+)?|Pinterest\\s+(Visual\\s+Guide|Pin\\s+Idea))$'
               OR universal_master_pins.title ~* '(^|\\s)(Inspiration|Idea)$'
               OR universal_master_pins.title ~* '^(this\\s+is\\s+)?(an?\\s+)?(close[- ]?up\\s+|overhead\\s+|top[- ]?down\\s+)?(image|photo|picture|photograph|collage|screenshot|poster|infographic)\\s+(of|with|showing|featuring|depicting|containing)\\b'
               OR universal_master_pins.title ~* '^(someone|a\\s+person|a\\s+woman|a\\s+man|hands?)\\s+(is\\s+|are\\s+)?(holding|wearing|standing|sitting|making|pouring|cooking|baking|cutting|eating|drinking|showing)\\b'
               OR (CASE WHEN (EXCLUDED.metadata->>'title_tier') ~ '^\\d+$' THEN (EXCLUDED.metadata->>'title_tier')::int ELSE 0 END)
                  >= (CASE WHEN (universal_master_pins.metadata->>'title_tier') ~ '^\\d+$' THEN (universal_master_pins.metadata->>'title_tier')::int ELSE 0 END)
             )
            THEN EXCLUDED.title
            ELSE COALESCE(NULLIF(universal_master_pins.title, ''), EXCLUDED.title)
          END,
          domain = CASE
            WHEN COALESCE(EXCLUDED.metadata->>'is_deleted', 'false') = 'true' THEN universal_master_pins.domain
            WHEN NULLIF(BTRIM(EXCLUDED.domain), '') IS NOT NULL
             AND LOWER(BTRIM(EXCLUDED.domain)) NOT IN ('uploaded by user', 'uploaded-by-user', 'uploaded by pinner', 'organic', 'none', 'null', 'undefined', 'unknown', 'n/a', 'localhost')
             AND LOWER(BTRIM(EXCLUDED.domain)) !~ '(^|\\.)(pinterest\\.[a-z.]+|pinimg\\.[a-z.]+|pin\\.it)$'
            THEN EXCLUDED.domain
            ELSE universal_master_pins.domain
          END,
          clean_domain = CASE
            WHEN COALESCE(EXCLUDED.metadata->>'is_deleted', 'false') = 'true' THEN universal_master_pins.clean_domain
            WHEN NULLIF(BTRIM(EXCLUDED.clean_domain), '') IS NOT NULL
             AND LOWER(BTRIM(EXCLUDED.clean_domain)) NOT IN ('uploaded by user', 'uploaded-by-user', 'uploaded by pinner', 'organic', 'none', 'null', 'undefined', 'unknown', 'n/a', 'localhost')
             AND LOWER(BTRIM(EXCLUDED.clean_domain)) !~ '(^|\\.)(pinterest\\.[a-z.]+|pinimg\\.[a-z.]+|pin\\.it)$'
            THEN EXCLUDED.clean_domain
            ELSE universal_master_pins.clean_domain
          END,
          destination_url = CASE
            WHEN COALESCE(EXCLUDED.metadata->>'is_deleted', 'false') = 'true' THEN universal_master_pins.destination_url
            ELSE COALESCE(NULLIF(BTRIM(EXCLUDED.destination_url), ''), universal_master_pins.destination_url)
          END,
          is_linkless = CASE
            WHEN COALESCE(EXCLUDED.metadata->>'is_deleted', 'false') = 'true' THEN universal_master_pins.is_linkless
            WHEN NULLIF(BTRIM(COALESCE(EXCLUDED.destination_url, universal_master_pins.destination_url, '')), '') IS NOT NULL
             AND LOWER(COALESCE(SUBSTRING(BTRIM(COALESCE(EXCLUDED.destination_url, universal_master_pins.destination_url, '')) FROM '^https?://(?:www\\.)?([^/?#:\\s]+)'), '')) <> ''
             AND LOWER(SUBSTRING(BTRIM(COALESCE(EXCLUDED.destination_url, universal_master_pins.destination_url, '')) FROM '^https?://(?:www\\.)?([^/?#:\\s]+)')) !~ '(^|\\.)(pinterest\\.[a-z.]+|pinimg\\.[a-z.]+|pin\\.it)$'
            THEN FALSE
            WHEN NULLIF(BTRIM(COALESCE(
              CASE
                WHEN NULLIF(BTRIM(EXCLUDED.clean_domain), '') IS NOT NULL
                 AND LOWER(BTRIM(EXCLUDED.clean_domain)) NOT IN ('uploaded by user', 'uploaded-by-user', 'uploaded by pinner', 'organic', 'none', 'null', 'undefined', 'unknown', 'n/a', 'localhost')
                 AND LOWER(BTRIM(EXCLUDED.clean_domain)) !~ '(^|\\.)(pinterest\\.[a-z.]+|pinimg\\.[a-z.]+|pin\\.it)$'
                THEN EXCLUDED.clean_domain
                ELSE NULL
              END,
              universal_master_pins.clean_domain, ''
            )), '') IS NOT NULL THEN FALSE
            ELSE TRUE
          END,
          image_url = CASE WHEN COALESCE(EXCLUDED.metadata->>'is_deleted', 'false') = 'true' THEN universal_master_pins.image_url ELSE COALESCE(NULLIF(EXCLUDED.image_url, ''), universal_master_pins.image_url) END,
          description = CASE WHEN COALESCE(EXCLUDED.metadata->>'is_deleted', 'false') = 'true' THEN universal_master_pins.description ELSE COALESCE(NULLIF(EXCLUDED.description, ''), universal_master_pins.description) END,
          alt_text = CASE WHEN COALESCE(EXCLUDED.metadata->>'is_deleted', 'false') = 'true' THEN universal_master_pins.alt_text ELSE COALESCE(NULLIF(EXCLUDED.alt_text, ''), universal_master_pins.alt_text) END,
          dominant_color = CASE WHEN COALESCE(EXCLUDED.metadata->>'is_deleted', 'false') = 'true' THEN universal_master_pins.dominant_color WHEN EXCLUDED.dominant_color NOT IN ('', '#888888') THEN EXCLUDED.dominant_color ELSE universal_master_pins.dominant_color END,
          visual_annotations = CASE WHEN COALESCE(EXCLUDED.metadata->>'is_deleted', 'false') = 'true' THEN universal_master_pins.visual_annotations WHEN jsonb_array_length(COALESCE(EXCLUDED.visual_annotations, '[]'::jsonb)) > 0 THEN EXCLUDED.visual_annotations ELSE universal_master_pins.visual_annotations END,
          created_at_pinterest = COALESCE(EXCLUDED.created_at_pinterest, universal_master_pins.created_at_pinterest),
          save_count = CASE
            WHEN COALESCE(EXCLUDED.metadata->>'is_deleted', 'false') = 'true' THEN universal_master_pins.save_count
            WHEN COALESCE(EXCLUDED.save_count, 0) > 0 THEN EXCLUDED.save_count
            WHEN COALESCE(universal_master_pins.save_count, 0) > 0 THEN universal_master_pins.save_count
            ELSE COALESCE(EXCLUDED.save_count, universal_master_pins.save_count)
          END,
          repin_count = CASE
            WHEN COALESCE(EXCLUDED.metadata->>'is_deleted', 'false') = 'true' THEN universal_master_pins.repin_count
            WHEN COALESCE(EXCLUDED.repin_count, 0) > 0 THEN EXCLUDED.repin_count
            WHEN COALESCE(universal_master_pins.repin_count, 0) > 0 THEN universal_master_pins.repin_count
            ELSE COALESCE(EXCLUDED.repin_count, universal_master_pins.repin_count)
          END,
          comment_count = GREATEST(universal_master_pins.comment_count, EXCLUDED.comment_count),
          share_count = GREATEST(universal_master_pins.share_count, EXCLUDED.share_count),
          reaction_count = GREATEST(COALESCE(universal_master_pins.reaction_count, 0), COALESCE(EXCLUDED.reaction_count, 0)),
          is_hydrated = CASE
            WHEN COALESCE(EXCLUDED.metadata->>'is_deleted', 'false') = 'true' THEN universal_master_pins.is_hydrated
            ELSE (universal_master_pins.is_hydrated OR EXCLUDED.is_hydrated OR EXCLUDED.save_count IS NOT NULL)
          END,
          daily_save_velocity = CASE WHEN COALESCE(EXCLUDED.metadata->>'is_deleted', 'false') = 'true' THEN NULL::double precision ELSE COALESCE(EXCLUDED.daily_save_velocity, universal_master_pins.daily_save_velocity) END,
          daily_repin_velocity = CASE WHEN COALESCE(EXCLUDED.metadata->>'is_deleted', 'false') = 'true' THEN NULL::double precision ELSE COALESCE(EXCLUDED.daily_repin_velocity, universal_master_pins.daily_repin_velocity) END,
          delta_saves_24h = CASE WHEN COALESCE(EXCLUDED.metadata->>'is_deleted', 'false') = 'true' THEN NULL::bigint ELSE COALESCE(EXCLUDED.delta_saves_24h, universal_master_pins.delta_saves_24h) END,
          delta_repins_24h = CASE WHEN COALESCE(EXCLUDED.metadata->>'is_deleted', 'false') = 'true' THEN NULL::bigint ELSE COALESCE(EXCLUDED.delta_repins_24h, universal_master_pins.delta_repins_24h) END,
          gains_5d = CASE WHEN COALESCE(EXCLUDED.metadata->>'is_deleted', 'false') = 'true' THEN NULL::bigint ELSE COALESCE(EXCLUDED.gains_5d, universal_master_pins.gains_5d) END,
          gains_7d = CASE WHEN COALESCE(EXCLUDED.metadata->>'is_deleted', 'false') = 'true' THEN NULL::bigint ELSE COALESCE(EXCLUDED.gains_7d, universal_master_pins.gains_7d) END,
          gains_10d = CASE WHEN COALESCE(EXCLUDED.metadata->>'is_deleted', 'false') = 'true' THEN NULL::bigint ELSE COALESCE(EXCLUDED.gains_10d, universal_master_pins.gains_10d) END,
          gains_15d = CASE WHEN COALESCE(EXCLUDED.metadata->>'is_deleted', 'false') = 'true' THEN NULL::bigint ELSE COALESCE(EXCLUDED.gains_15d, universal_master_pins.gains_15d) END,
          is_product = (universal_master_pins.is_product OR COALESCE(EXCLUDED.is_product, FALSE)),
          is_video = (universal_master_pins.is_video OR COALESCE(EXCLUDED.is_video, FALSE)),
          is_carousel = (universal_master_pins.is_carousel OR COALESCE(EXCLUDED.is_carousel, FALSE)),
          has_ai_disclosure = (universal_master_pins.has_ai_disclosure OR COALESCE(EXCLUDED.has_ai_disclosure, FALSE)),
          is_repin = (universal_master_pins.is_repin OR COALESCE(EXCLUDED.is_repin, FALSE)),
          creation_method = CASE
            WHEN COALESCE(EXCLUDED.metadata->>'is_deleted', 'false') = 'true' THEN universal_master_pins.creation_method
            WHEN NULLIF(TRIM(EXCLUDED.creation_method), '') IS NOT NULL AND LOWER(TRIM(EXCLUDED.creation_method)) NOT IN ('pinterest_platform', 'unhydrated_stub') THEN EXCLUDED.creation_method
            WHEN LOWER(TRIM(COALESCE(universal_master_pins.creation_method, ''))) = 'idea_pin'
             AND COALESCE(EXCLUDED.is_linkless, universal_master_pins.is_linkless, FALSE) = FALSE
             AND NULLIF(TRIM(EXCLUDED.creation_method), '') IS NOT NULL THEN EXCLUDED.creation_method
            WHEN LOWER(TRIM(COALESCE(universal_master_pins.creation_method, ''))) = 'unhydrated_stub' AND NULLIF(TRIM(EXCLUDED.creation_method), '') IS NOT NULL THEN EXCLUDED.creation_method
            ELSE COALESCE(NULLIF(universal_master_pins.creation_method, ''), EXCLUDED.creation_method)
          END,
          upload_provenance = CASE
            WHEN COALESCE(EXCLUDED.metadata->>'is_deleted', 'false') = 'true' THEN universal_master_pins.upload_provenance
            WHEN NULLIF(TRIM(EXCLUDED.upload_provenance), '') IS NOT NULL AND UPPER(TRIM(EXCLUDED.upload_provenance)) <> 'UNKNOWN' THEN EXCLUDED.upload_provenance
            ELSE COALESCE(NULLIF(TRIM(universal_master_pins.upload_provenance), ''), 'UNKNOWN')
          END,
          image_signature = CASE WHEN COALESCE(EXCLUDED.metadata->>'is_deleted', 'false') = 'true' THEN universal_master_pins.image_signature ELSE COALESCE(NULLIF(EXCLUDED.image_signature, ''), universal_master_pins.image_signature) END,
          seo_noindex_reason = CASE WHEN COALESCE(EXCLUDED.metadata->>'is_deleted', 'false') = 'true' THEN universal_master_pins.seo_noindex_reason ELSE COALESCE(NULLIF(EXCLUDED.seo_noindex_reason, ''), universal_master_pins.seo_noindex_reason) END,
          canonical_pin_id = CASE WHEN COALESCE(EXCLUDED.metadata->>'is_deleted', 'false') = 'true' THEN universal_master_pins.canonical_pin_id ELSE COALESCE(NULLIF(EXCLUDED.canonical_pin_id, ''), universal_master_pins.canonical_pin_id) END,
          root_pin_id = CASE WHEN COALESCE(EXCLUDED.metadata->>'is_deleted', 'false') = 'true' THEN universal_master_pins.root_pin_id ELSE COALESCE(NULLIF(EXCLUDED.root_pin_id, ''), universal_master_pins.root_pin_id) END,
          root_age_verified = (universal_master_pins.root_age_verified OR COALESCE(EXCLUDED.root_age_verified, FALSE)),
          metadata = CASE
            WHEN COALESCE(EXCLUDED.metadata->>'is_deleted', 'false') = 'true' THEN
              (CASE WHEN jsonb_typeof(universal_master_pins.metadata) = 'object' THEN universal_master_pins.metadata ELSE '{}'::jsonb END)
              || jsonb_build_object(
                'is_deleted', true,
                'deleted_status', COALESCE(NULLIF(BTRIM(EXCLUDED.metadata->>'deleted_status'), ''), 'archived_404'),
                'deleted_at', COALESCE(
                  CASE WHEN jsonb_typeof(universal_master_pins.metadata) = 'object' THEN NULLIF(BTRIM(universal_master_pins.metadata->>'deleted_at'), '') ELSE NULL END,
                  NULLIF(BTRIM(EXCLUDED.metadata->>'deleted_at'), ''),
                  to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                )
              )
            ELSE (
            (
              (
                CASE WHEN EXCLUDED.last_scraped_at IS NOT NULL
                  THEN (
                    (CASE WHEN jsonb_typeof(universal_master_pins.metadata) = 'object' THEN universal_master_pins.metadata ELSE '{}'::jsonb END)
                    - ARRAY['is_deleted','deleted_status','deleted_at']::text[]
                  ) - CASE
                    WHEN LOWER(BTRIM(COALESCE(universal_master_pins.metadata->>'status', ''))) IN ('archived_404', 'deleted_404', 'deleted_410')
                    THEN 'status' ELSE ''
                  END
                  ELSE (CASE WHEN jsonb_typeof(universal_master_pins.metadata) = 'object' THEN universal_master_pins.metadata ELSE '{}'::jsonb END)
                END
              )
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
                 ),
                 'title_tier', GREATEST(
                   CASE WHEN (universal_master_pins.metadata->>'title_tier') ~ '^\\d+$' THEN (universal_master_pins.metadata->>'title_tier')::int ELSE 0 END,
                   CASE WHEN (EXCLUDED.metadata->>'title_tier') ~ '^\\d+$' THEN (EXCLUDED.metadata->>'title_tier')::int ELSE 0 END
                 )
               )
            || CASE
                 WHEN COALESCE(NULLIF(universal_master_pins.metadata->>'creation_method', ''), NULLIF(universal_master_pins.metadata->>'method', '')) IS NOT NULL
                  AND LOWER(TRIM(COALESCE(NULLIF(universal_master_pins.metadata->>'creation_method', ''), NULLIF(universal_master_pins.metadata->>'method', '')))) NOT IN ('pinterest_platform', 'unhydrated_stub', 'idea_pin')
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
                         'save_count', COALESCE(universal_master_pins.save_count, 0), 'repin_count', universal_master_pins.repin_count,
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
               END
          END,
          last_scraped_at = COALESCE(EXCLUDED.last_scraped_at, universal_master_pins.last_scraped_at),
          updated_at = NOW()
        WHERE (
          COALESCE(EXCLUDED.metadata->>'is_deleted', 'false') = 'true'
          AND (
            ${liveMasterPinPredicateSql(tx, 'universal_master_pins')}
            OR universal_master_pins.daily_save_velocity IS NOT NULL
            OR universal_master_pins.daily_repin_velocity IS NOT NULL
            OR universal_master_pins.delta_saves_24h IS NOT NULL
            OR universal_master_pins.delta_repins_24h IS NOT NULL
            OR universal_master_pins.gains_5d IS NOT NULL
            OR universal_master_pins.gains_7d IS NOT NULL
            OR universal_master_pins.gains_10d IS NOT NULL
            OR universal_master_pins.gains_15d IS NOT NULL
            OR COALESCE(universal_master_pins.metadata->>'is_deleted', 'false') <> 'true'
            OR COALESCE(universal_master_pins.metadata->>'deleted_status', '') IS DISTINCT FROM COALESCE(EXCLUDED.metadata->>'deleted_status', 'archived_404')
            OR NULLIF(BTRIM(COALESCE(universal_master_pins.metadata->>'deleted_at', '')), '') IS NULL
            OR EXCLUDED.last_scraped_at IS NOT NULL
          )
        ) OR (
          COALESCE(EXCLUDED.metadata->>'is_deleted', 'false') <> 'true'
          AND (
            (EXCLUDED.last_scraped_at IS NOT NULL AND NOT ${liveMasterPinPredicateSql(tx, 'universal_master_pins')})
          OR (NULLIF(EXCLUDED.title, '') IS NOT NULL AND EXCLUDED.title IS DISTINCT FROM universal_master_pins.title)
          OR (NULLIF(EXCLUDED.clean_domain, '') IS NOT NULL AND EXCLUDED.clean_domain IS DISTINCT FROM universal_master_pins.clean_domain)
          OR (NULLIF(EXCLUDED.destination_url, '') IS NOT NULL AND EXCLUDED.destination_url IS DISTINCT FROM universal_master_pins.destination_url)
          OR (NULLIF(EXCLUDED.image_url, '') IS NOT NULL AND EXCLUDED.image_url IS DISTINCT FROM universal_master_pins.image_url)
          OR (NULLIF(EXCLUDED.description, '') IS NOT NULL AND EXCLUDED.description IS DISTINCT FROM universal_master_pins.description)
          OR (NULLIF(EXCLUDED.alt_text, '') IS NOT NULL AND EXCLUDED.alt_text IS DISTINCT FROM universal_master_pins.alt_text)
          OR (NULLIF(EXCLUDED.dominant_color, '') IS NOT NULL AND EXCLUDED.dominant_color <> '#888888' AND EXCLUDED.dominant_color IS DISTINCT FROM universal_master_pins.dominant_color)
          OR (NULLIF(EXCLUDED.creator_username, '') IS NOT NULL AND EXCLUDED.creator_username IS DISTINCT FROM universal_master_pins.creator_username)
          OR (NULLIF(EXCLUDED.pinner_username, '') IS NOT NULL AND EXCLUDED.pinner_username IS DISTINCT FROM universal_master_pins.pinner_username)
          OR (NULLIF(EXCLUDED.origin_creator_username, '') IS NOT NULL AND EXCLUDED.origin_creator_username IS DISTINCT FROM universal_master_pins.origin_creator_username)
          OR (NULLIF(EXCLUDED.board_id, '') IS NOT NULL AND EXCLUDED.board_id IS DISTINCT FROM universal_master_pins.board_id)
          OR (NULLIF(EXCLUDED.board_name, '') IS NOT NULL AND EXCLUDED.board_name IS DISTINCT FROM universal_master_pins.board_name)
          OR (NULLIF(EXCLUDED.board_slug, '') IS NOT NULL AND EXCLUDED.board_slug IS DISTINCT FROM universal_master_pins.board_slug)
          OR (NULLIF(EXCLUDED.board_url, '') IS NOT NULL AND EXCLUDED.board_url IS DISTINCT FROM universal_master_pins.board_url)
          OR (EXCLUDED.board_order_modified_at IS NOT NULL AND EXCLUDED.board_order_modified_at IS DISTINCT FROM universal_master_pins.board_order_modified_at)
          OR (NULLIF(EXCLUDED.canonical_pin_id, '') IS NOT NULL AND EXCLUDED.canonical_pin_id IS DISTINCT FROM universal_master_pins.canonical_pin_id)
          OR (NULLIF(EXCLUDED.root_pin_id, '') IS NOT NULL AND EXCLUDED.root_pin_id IS DISTINCT FROM universal_master_pins.root_pin_id)
          OR (NULLIF(EXCLUDED.seo_noindex_reason, '') IS NOT NULL AND EXCLUDED.seo_noindex_reason IS DISTINCT FROM universal_master_pins.seo_noindex_reason)
          OR (NULLIF(EXCLUDED.upload_provenance, '') IS NOT NULL AND UPPER(TRIM(EXCLUDED.upload_provenance)) <> 'UNKNOWN' AND EXCLUDED.upload_provenance IS DISTINCT FROM universal_master_pins.upload_provenance)
          OR (EXCLUDED.root_age_verified = TRUE AND universal_master_pins.root_age_verified = FALSE)
          OR (NULLIF(EXCLUDED.image_signature, '') IS NOT NULL AND EXCLUDED.image_signature IS DISTINCT FROM universal_master_pins.image_signature)
          OR (EXCLUDED.is_product = TRUE AND universal_master_pins.is_product = FALSE)
          OR (EXCLUDED.is_video = TRUE AND universal_master_pins.is_video = FALSE)
          OR (EXCLUDED.is_repin = TRUE AND universal_master_pins.is_repin = FALSE)
          OR (EXCLUDED.is_linkless = FALSE AND universal_master_pins.is_linkless = TRUE)
          OR (EXCLUDED.is_linkless = TRUE AND universal_master_pins.is_linkless = FALSE AND NULLIF(BTRIM(COALESCE(universal_master_pins.clean_domain, universal_master_pins.destination_url, '')), '') IS NULL)
          OR (EXCLUDED.is_carousel = TRUE AND universal_master_pins.is_carousel = FALSE)
          OR (EXCLUDED.has_ai_disclosure = TRUE AND universal_master_pins.has_ai_disclosure = FALSE)
          OR (LOWER(TRIM(COALESCE(universal_master_pins.creation_method, ''))) = 'idea_pin' AND COALESCE(EXCLUDED.is_linkless, FALSE) = FALSE AND EXCLUDED.creation_method IS DISTINCT FROM universal_master_pins.creation_method)
          OR (EXCLUDED.save_count IS NOT NULL AND (CASE WHEN COALESCE(EXCLUDED.save_count, 0) > 0 THEN EXCLUDED.save_count WHEN COALESCE(universal_master_pins.save_count, 0) > 0 THEN universal_master_pins.save_count ELSE COALESCE(EXCLUDED.save_count, universal_master_pins.save_count) END) IS DISTINCT FROM universal_master_pins.save_count)
          OR (EXCLUDED.repin_count IS NOT NULL AND (CASE WHEN COALESCE(EXCLUDED.repin_count, 0) > 0 THEN EXCLUDED.repin_count WHEN COALESCE(universal_master_pins.repin_count, 0) > 0 THEN universal_master_pins.repin_count ELSE COALESCE(EXCLUDED.repin_count, universal_master_pins.repin_count) END) IS DISTINCT FROM universal_master_pins.repin_count)
          OR (EXCLUDED.comment_count IS NOT NULL AND EXCLUDED.comment_count > COALESCE(universal_master_pins.comment_count, -1))
          OR (EXCLUDED.share_count IS NOT NULL AND EXCLUDED.share_count > COALESCE(universal_master_pins.share_count, -1))
          OR (COALESCE(EXCLUDED.reaction_count, 0) > COALESCE(universal_master_pins.reaction_count, 0))
          OR (EXCLUDED.daily_save_velocity IS NOT NULL AND EXCLUDED.daily_save_velocity IS DISTINCT FROM universal_master_pins.daily_save_velocity)
          OR (EXCLUDED.daily_repin_velocity IS NOT NULL AND EXCLUDED.daily_repin_velocity IS DISTINCT FROM universal_master_pins.daily_repin_velocity)
          OR (EXCLUDED.delta_saves_24h IS NOT NULL AND EXCLUDED.delta_saves_24h IS DISTINCT FROM universal_master_pins.delta_saves_24h)
          OR (EXCLUDED.delta_repins_24h IS NOT NULL AND EXCLUDED.delta_repins_24h IS DISTINCT FROM universal_master_pins.delta_repins_24h)
          OR (EXCLUDED.gains_5d IS NOT NULL AND EXCLUDED.gains_5d IS DISTINCT FROM universal_master_pins.gains_5d)
          OR (EXCLUDED.gains_7d IS NOT NULL AND EXCLUDED.gains_7d IS DISTINCT FROM universal_master_pins.gains_7d)
          OR (EXCLUDED.gains_10d IS NOT NULL AND EXCLUDED.gains_10d IS DISTINCT FROM universal_master_pins.gains_10d)
          OR (EXCLUDED.gains_15d IS NOT NULL AND EXCLUDED.gains_15d IS DISTINCT FROM universal_master_pins.gains_15d)
          OR (EXCLUDED.is_hydrated = TRUE AND universal_master_pins.is_hydrated = FALSE)
          OR (jsonb_typeof(EXCLUDED.visual_annotations) = 'array' AND jsonb_array_length(EXCLUDED.visual_annotations) > 0
              AND EXCLUDED.visual_annotations IS DISTINCT FROM universal_master_pins.visual_annotations)
          OR (EXCLUDED.created_at_pinterest IS NOT NULL
              AND EXCLUDED.created_at_pinterest IS DISTINCT FROM universal_master_pins.created_at_pinterest)
          OR (NULLIF(TRIM(EXCLUDED.creation_method), '') IS NOT NULL
              AND LOWER(TRIM(EXCLUDED.creation_method)) NOT IN ('pinterest_platform', 'unhydrated_stub')
              AND EXCLUDED.creation_method IS DISTINCT FROM universal_master_pins.creation_method)
          OR (NULLIF(EXCLUDED.metadata->>'deep_dna_checked_at', '') IS NOT NULL
              AND EXCLUDED.metadata->>'deep_dna_checked_at' IS DISTINCT FROM universal_master_pins.metadata->>'deep_dna_checked_at')
          OR (NULLIF(EXCLUDED.metadata->>'empty_annotation_retried_at', '') IS NOT NULL
              AND EXCLUDED.metadata->>'empty_annotation_retried_at' IS DISTINCT FROM universal_master_pins.metadata->>'empty_annotation_retried_at')
          OR (jsonb_typeof(EXCLUDED.metadata->'annotations_with_links') = 'array'
              AND jsonb_array_length(EXCLUDED.metadata->'annotations_with_links') > 0
              AND EXCLUDED.metadata->'annotations_with_links' IS DISTINCT FROM universal_master_pins.metadata->'annotations_with_links')
          OR (NULLIF(EXCLUDED.metadata->>'repin_backfill_checked_at', '') IS NOT NULL
              AND EXCLUDED.metadata->>'repin_backfill_checked_at' IS DISTINCT FROM universal_master_pins.metadata->>'repin_backfill_checked_at')
          OR (EXCLUDED.metadata->'domain_official_user' IS NOT NULL
              AND jsonb_typeof(EXCLUDED.metadata->'domain_official_user') = 'object'
              AND (universal_master_pins.metadata->'domain_official_user' IS NULL
                   OR EXCLUDED.metadata->'domain_official_user' IS DISTINCT FROM universal_master_pins.metadata->'domain_official_user'))
          )
        ) OR (
          EXCLUDED.last_scraped_at IS NOT NULL
          AND (
            ${isLiveSync} = TRUE
            OR universal_master_pins.last_scraped_at IS NULL
            OR universal_master_pins.last_scraped_at <= NOW() - INTERVAL '15 minutes'
          )
        )
        RETURNING pin_id, (xmax = 0) AS is_insert
      ),
      ${buildUpsertDailyMetricsCteSql(tx)}
      SELECT pin_id, is_insert FROM upsert_pins;
    ` : [];

    if (!options.skipSerpUpsert && serpRows.length > 0) {
      await upsertSerpPositionsBatch(tx, serpRows);
    }
    const tombstonedPinIds = rows.filter((r) => isPinTombstoned(r)).map((r) => r.pin_id);
    if (tombstonedPinIds.length > 0) {
      await displaceTombstonedSerpPositionsTx(tx, tombstonedPinIds);
    }
    if (competitorRows.length > 0) {
      await upsertCompetitorBoardPinsBatch(tx, competitorRows);
    }
    const liveRowsForPromo = rows.filter(
      (r) => !isPinTombstoned(r) && typeof r.image_signature === 'string' && /^[0-9a-f]{32}$/.test(r.image_signature)
    );
    if (!options.skipGuestPromotion && liveRowsForPromo.length > 0) {
      await promoteUnresolvedGuestPinsBatch(tx, liveRowsForPromo);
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
