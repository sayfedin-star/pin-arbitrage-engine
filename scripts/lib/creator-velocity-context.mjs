/**
 * scripts/lib/creator-velocity-context.mjs
 *
 * Shared constants, watchlist sweep context loaders, sweep timestamp stamping,
 * profile chunk flushing, and master-catalog sync for `creator-velocity-crawler.mjs`.
 */

import { withDbRetry, jsonbParam } from '../../src/db/client.mjs';
import {
  isPinTombstoned,
  buildCanonicalTombstoneMetadata
} from '../../src/lib/live-pin-sql.mjs';
import { PINTEREST_CEILING_VALUE } from '../../src/core/pinterest/index.mjs';
import { ingestPinsBatch } from '../../src/modules/pins/repository.mjs';
import { MAX_VISUAL_ANNOTATION_TAGS, sanitizeVisualAnnotations } from '../../src/domain/pin-intelligence.mjs';
import {
  isWatchlistFullSweepDue,
  loadWatchlistCreatorContext,
  stampWatchlistCreatorSweep
} from './creator-velocity-sweep-helpers.mjs';

export {
  isWatchlistFullSweepDue,
  loadWatchlistCreatorContext,
  stampWatchlistCreatorSweep
};

export const CREATOR_PIDGETS_DEDUP_WINDOW_MS = 10 * 60 * 1000;
export const PHASE2_PIDGETS_DEDUP_MINUTES = Math.max(1, Math.round(CREATOR_PIDGETS_DEDUP_WINDOW_MS / 60000));
export const INCREMENTAL_SWEEP_CUTOFF_DAYS = 7;

/**
 * Resolves bounded `syncFullCreatorCatalog` operational caps (`maxBoards`,
 * `maxDurationMs`, `maxPages`, `maxPagesPerBoard`). Zero cookie requirement.
 */
export function resolveCreatorSyncBounds(env = process.env, { defaultMaxPages = 500 } = {}) {
  const targetPages = Math.min(2000, Math.max(1, Number(defaultMaxPages) || 500));
  const rawMaxBoards = Number(env?.CREATOR_MAX_BOARDS || 60);
  const maxBoards = Number.isFinite(rawMaxBoards) && rawMaxBoards > 0 ? Math.min(250, Math.round(rawMaxBoards)) : 60;
  const rawMaxDurationMs = Number(env?.CREATOR_MAX_DURATION_MS || (6 * 60 * 1000));
  const maxDurationMs = Number.isFinite(rawMaxDurationMs) && rawMaxDurationMs >= 30000
    ? Math.min(20 * 60 * 1000, Math.round(rawMaxDurationMs))
    : 6 * 60 * 1000;

  return {
    maxPages: targetPages,
    maxPagesPerBoard: 50,
    maxBoards,
    maxDurationMs
  };
}

/**
 * Atomically merges run-namespaced Phase 1 barrier telemetry into
 * `competitor_profiles.metadata->'phase1_runs'-><runToken>` (`W2`), pruning
 * stale entries older than 24h while preserving concurrent swarm runs.
 */
export async function updateCreatorPhase1Metadata(targetSql, targetId, status, runToken) {
  const cleanToken = String(runToken || 'default').trim() || 'default';
  const nowIso = new Date().toISOString();
  const entryPatch = { [cleanToken]: { status: String(status), updated_at: nowIso } };
  return targetSql`
    UPDATE competitor_profiles
    SET metadata = jsonb_set(
      (CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata ELSE '{}'::jsonb END),
      '{phase1_runs}',
      COALESCE(
        (
          SELECT jsonb_object_agg(k, v)
          FROM jsonb_each(
            CASE WHEN jsonb_typeof(metadata->'phase1_runs') = 'object' THEN metadata->'phase1_runs' ELSE '{}'::jsonb END
          ) AS e(k, v)
          WHERE k <> ${cleanToken}
            AND jsonb_typeof(v) = 'object'
            AND (v->>'updated_at') ~ '^\\d{4}-\\d{2}-\\d{2}T'
            AND (v->>'updated_at')::timestamptz >= NOW() - INTERVAL '24 hours'
        ),
        '{}'::jsonb
      ) || ${jsonbParam(targetSql, entryPatch)},
      true
    )
    WHERE id = ${targetId};
  `;
}

/**
 * Bulk-flushes a sorted chunk of creator profile updates with monotonic `GREATEST` counters
 * (`total_pins`, `total_boards`, `following_count`), `bio`/`website_url` preservation (`W4`),
 * and safe JSONB-object metadata merge guards.
 */
export async function flushCreatorProfilesChunk(targetSql, sortedChunk) {
  return targetSql`
    UPDATE competitor_profiles AS cp
    SET
      display_name = COALESCE(NULLIF(u.display_name, ''), cp.display_name),
      avatar_url = COALESCE(NULLIF(u.avatar_url, ''), cp.avatar_url),
      bio = COALESCE(NULLIF(u.bio, ''), cp.bio),
      website_url = COALESCE(NULLIF(u.website_url, ''), cp.website_url),
      monthly_reach = CASE
        WHEN u.monthly_reach = ${PINTEREST_CEILING_VALUE} AND cp.monthly_reach > ${PINTEREST_CEILING_VALUE} THEN cp.monthly_reach
        WHEN u.monthly_reach > 0 THEN u.monthly_reach
        ELSE cp.monthly_reach
      END,
      delta_reach_24h = u.delta_reach_24h,
      reach_delta_7d = u.reach_delta_7d,
      profile_views = CASE
        WHEN u.profile_views = ${PINTEREST_CEILING_VALUE} AND cp.profile_views > ${PINTEREST_CEILING_VALUE} THEN cp.profile_views
        WHEN u.profile_views > 0 THEN u.profile_views
        ELSE cp.profile_views
      END,
      delta_views_24h = u.delta_views_24h,
      views_delta_7d = u.views_delta_7d,
      total_pins = GREATEST(cp.total_pins, COALESCE(u.total_pins, 0)),
      delta_pins_24h = u.delta_pins_24h,
      pins_delta_7d = u.pins_delta_7d,
      total_boards = GREATEST(cp.total_boards, COALESCE(u.total_boards, 0)),
      delta_boards_24h = u.delta_boards_24h,
      boards_delta_7d = u.boards_delta_7d,
      follower_count = CASE WHEN u.follower_count > 0 THEN u.follower_count ELSE cp.follower_count END,
      following_count = GREATEST(cp.following_count, COALESCE(u.following_count, 0)),
      activity_status = COALESCE(NULLIF(u.activity_status, ''), cp.activity_status),
      metadata = ((CASE WHEN jsonb_typeof(cp.metadata) = 'object' THEN cp.metadata ELSE '{}'::jsonb END) - 'profile_status') || (CASE WHEN jsonb_typeof(u.meta_update) = 'object' THEN u.meta_update ELSE '{}'::jsonb END),
      last_synced_at = NOW(),
      updated_at = NOW()
    FROM jsonb_to_recordset(${jsonbParam(targetSql, sortedChunk)}) AS u(
      competitor_id int,
      display_name text,
      avatar_url text,
      bio text,
      website_url text,
      monthly_reach bigint,
      delta_reach_24h bigint,
      reach_delta_7d bigint,
      profile_views bigint,
      delta_views_24h bigint,
      views_delta_7d bigint,
      total_pins int,
      delta_pins_24h int,
      pins_delta_7d int,
      total_boards int,
      delta_boards_24h int,
      boards_delta_7d int,
      follower_count int,
      following_count int,
      activity_status text,
      meta_update jsonb
    )
    WHERE cp.id = u.competitor_id;
  `;
}

/**
 * Route enriched pins to universal_master_pins and pins_daily_metrics via canonical PinRepository.ingestPinsBatch SSOT.
 * [INVARIANT: UNIFIED-MASTER-CATALOG]
 * [INVARIANT: UNIFIED-POSTGRES-SNAPSHOTS]
 */
export async function syncPinsToMasterCatalog(hubSql, enrichedPins, extraOptions = {}) {
  if (!Array.isArray(enrichedPins) || enrichedPins.length === 0) return 0;
  const dbSql = hubSql?.noRetry || hubSql;
  const ingestFn = typeof extraOptions.ingestPinsBatchFn === 'function'
    ? extraOptions.ingestPinsBatchFn
    : ingestPinsBatch;
  const normalizedMap = new Map();

  for (const p of enrichedPins) {
    const pid = String(p?.pin_id || '').trim();
    if (!pid) continue;

    let reactionCount = null;
    if (p.reaction_count != null) {
      reactionCount = Math.max(0, Number(p.reaction_count));
    } else if (p.reactions && typeof p.reactions === 'object' && Object.keys(p.reactions).length > 0) {
      reactionCount = Object.values(p.reactions).reduce((acc, v) => acc + (Number(v) || 0), 0);
    } else if (p.reactions != null && !isNaN(Number(p.reactions))) {
      reactionCount = Math.max(0, Number(p.reactions));
    }

    const rawHttpStatus = Number(p.status ?? p.http_status ?? p.metadata?.http_status ?? 0);
    const isDeletedPin = Boolean(
      p.confirmed_deleted === true ||
      rawHttpStatus === 404 ||
      rawHttpStatus === 410 ||
      isPinTombstoned(p)
    );
    const hasSaves = !isDeletedPin && (p.saves != null || p.save_count != null);
    const saveCount = hasSaves ? Math.max(0, Number(p.saves ?? p.save_count)) : null;
    const repinCount = !isDeletedPin && (p.repins != null || p.repin_count != null) ? Math.max(0, Number(p.repins ?? p.repin_count)) : null;
    const vel = !isDeletedPin && (p.velocity != null || p.daily_save_velocity != null) ? Number(p.velocity ?? p.daily_save_velocity) : null;
    const repinVel = !isDeletedPin && (p.repin_velocity != null || p.daily_repin_velocity != null || p.delta_repins_24h != null || p.delta_repins != null)
      ? Number(p.repin_velocity ?? p.daily_repin_velocity ?? p.delta_repins_24h ?? p.delta_repins)
      : null;
    const resolvedCompId = p.competitor_id != null
      ? Number(p.competitor_id)
      : (extraOptions.competitor_id != null ? Number(extraOptions.competitor_id) : null);
    const resolvedBoardId = String(p.board_id || extraOptions.board_id || '').trim() || null;
    const deletedMeta = isDeletedPin
      ? buildCanonicalTombstoneMetadata(
          p.metadata,
          p.metadata?.deleted_at || p.deleted_at || new Date().toISOString(),
          {
            deletedStatus: rawHttpStatus === 410
              ? 'deleted_410'
              : (p.deleted_status || p.metadata?.deleted_status || p.status || p.metadata?.status || null)
          }
        )
      : p.metadata;

    normalizedMap.set(pid, {
      ...p,
      pin_id: pid,
      competitor_id: resolvedCompId,
      board_id: resolvedBoardId,
      creator_username: String(p.account_username || p.creator_username || ''),
      save_count: saveCount,
      has_explicit_saves: saveCount !== null,
      repin_count: repinCount,
      has_explicit_repins: repinCount !== null,
      comment_count: (p.comments != null || p.comment_count != null) ? Math.max(0, Number(p.comments ?? p.comment_count)) : null,
      share_count: (p.shares != null || p.share_count != null) ? Math.max(0, Number(p.shares ?? p.share_count)) : null,
      reaction_count: reactionCount,
      visual_annotations: sanitizeVisualAnnotations(p.visual_annotations, { maxItems: MAX_VISUAL_ANNOTATION_TAGS }),
      is_hydrated: Boolean(p.is_hydrated || (hasSaves && saveCount !== null)),
      ...(isDeletedPin ? { is_deleted: true, deleted_status: deletedMeta.deleted_status } : {}),
      ...(deletedMeta !== undefined ? { metadata: deletedMeta } : {}),
      was_live_scraped: isDeletedPin
        ? false
        : (p.was_live_scraped !== undefined
          ? Boolean(p.was_live_scraped) && saveCount !== null
          : Boolean(!p.from_hydration_cache && saveCount !== null)),
      daily_save_velocity: vel,
      daily_repin_velocity: repinVel,
      delta_repins_24h: (() => {
        const raw = p.delta_repins_24h ?? p.delta_repins;
        if (raw == null || raw === '') return null;
        const num = Number(raw);
        return Number.isFinite(num) ? Math.max(0, Math.round(num)) : null;
      })()
    });
  }

  const normalized = Array.from(normalizedMap.values()).sort((a, b) => String(a.pin_id).localeCompare(String(b.pin_id)));
  let totalSynced = 0;
  for (let i = 0; i < normalized.length; i += 500) {
    const chunk = normalized.slice(i, i + 500);
    await withDbRetry(() => ingestFn(dbSql, chunk, {
      pillar: 'creator_hub',
      ...(extraOptions.competitor_id != null ? { competitor_id: Number(extraOptions.competitor_id) } : {}),
      ...(extraOptions.board_id ? { board_id: String(extraOptions.board_id) } : {})
    }), {
      maxRetries: 2,
      baseDelayMs: 500,
      maxDelayMs: 2000
    });
    totalSynced += chunk.length;
  }
  return totalSynced;
}
