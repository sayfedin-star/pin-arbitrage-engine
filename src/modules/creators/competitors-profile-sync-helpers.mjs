/**
 * src/modules/creators/competitors-profile-sync-helpers.mjs
 *
 * Profile sync cookie resolution, dead-account pruning, historical baseline loading,
 * and ceiling-safe delta computation helpers extracted from `competitors-profile-sync.mjs`.
 */

import {
  normalizeCeilingMetric,
  sanitizeCeilingDelta
} from '../../core/pinterest/index.mjs';
import { decodeHtmlEntities, normalizeUtcTimestampIso } from '../../domain/normalizers.mjs';
import { clampPgBigInt, clampPgInt4, clampPgVarchar } from '../../domain/pg-payload-guards.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { decodeOptionalUrl } from './creator-detail-helpers.mjs';
import {
  markCompetitorRemoved404,
  pruneDeadZeroOneCreators
} from './competitors-seeds-and-admin.mjs';
import { upsertCreatorNonBusinessCacheBatch } from '../workspaces/creator-metrics-due-sql.mjs';

function sanitizeOptionalImageUrl(raw) {
  if (!raw || typeof raw !== 'string') return null;
  return sanitizeHttpUrl(raw, { allowRelative: false }) || null;
}

export function isNonActiveProfileSyncResult(r) {
  return Boolean(
    r && (
      r.pruned || r.protected || r.strike_recorded || r.same_day_skipped ||
      r.reason === 'DEAD_STRIKE_RECORDED' || r.tombstoned || r.is_removed_404 || r.is_personal_account
    )
  );
}

export function buildNonActiveSweepOutcome(r, { mode = null, username = '' } = {}) {
  const src = r && typeof r === 'object' ? r : {};
  return {
    ok: true,
    ...(mode ? { mode } : {}),
    pruned: Boolean(src.pruned),
    deleted: Boolean(src.deleted),
    unlinked_only: Boolean(src.unlinked_only),
    protected: Boolean(src.protected),
    strike_recorded: Boolean(src.strike_recorded),
    same_day_skipped: Boolean(src.same_day_skipped),
    tombstoned: Boolean(src.tombstoned),
    is_removed_404: Boolean(src.is_removed_404),
    is_personal_account: Boolean(src.is_personal_account),
    ...(src.profile_status ? { profile_status: src.profile_status } : {}),
    ...(src.removed_at ? { removed_at: src.removed_at } : {}),
    ...(src.http_status ? { http_status: src.http_status } : {}),
    ...(src.reason ? { reason: src.reason } : {}),
    monthly_reach: 0,
    profile_views: 0,
    username: username || src.username || '',
    profile: src.profile && isNonActiveProfileSyncResult(src.profile) ? src.profile : src
  };
}

export function makeTransientCreatorVerificationError(cleanUsername, httpStatus = null) {
  const status = Number(httpStatus) === 429 ? 429 : 503;
  const msg = status === 429
    ? `Pinterest rate limit reached (HTTP 429) while verifying @${cleanUsername}. Please retry shortly.`
    : `Unable to verify @${cleanUsername} on Pinterest right now (HTTP ${httpStatus || 503}). Please retry shortly.`;
  return Object.assign(new Error(msg), {
    status,
    statusCode: status,
    code: status === 429 ? 'PINTEREST_RATE_LIMITED' : 'CREATOR_VERIFICATION_UNAVAILABLE'
  });
}

export async function pruneOrReportDeadCreator(
  sql,
  { existingId, username, workspaceId, deadReason, httpStatus = 404, monthlyReach = 0, profileViews = 0 }
) {
  const isNotFound = deadReason === 'not_found' || deadReason === 'gone' || deadReason === 'removed_404';
  const resolvedHttpStatus = Number(httpStatus) === 410 || deadReason === 'gone' ? 410 : 404;
  if (isNotFound) {
    if (existingId) {
      const tombRes = await markCompetitorRemoved404(sql, {
        competitorIds: [existingId],
        httpStatus: resolvedHttpStatus
      });
      if (Number(tombRes?.tombstoned_count || 0) === 0) {
        return {
          ok: true,
          pruned: false,
          deleted: false,
          unlinked_only: false,
          tombstoned: false,
          is_removed_404: false,
          strike_recorded: (tombRes?.strike_recorded_ids?.length || 0) > 0,
          same_day_skipped: (tombRes?.same_day_skipped_ids?.length || 0) > 0,
          profile_status: 'active',
          status: resolvedHttpStatus,
          http_status: resolvedHttpStatus,
          username,
          reason: 'DEAD_STRIKE_RECORDED'
        };
      }
      if (username) {
        await upsertCreatorNonBusinessCacheBatch(sql, [{
          handle: username,
          classification: 'not_found',
          is_personal_account: false,
          httpStatus: resolvedHttpStatus
        }]);
      }
      const removedAt = tombRes?.tombstoned_rows?.[0]?.removed_at || new Date().toISOString();
      return {
        ok: true,
        pruned: false,
        deleted: false,
        unlinked_only: false,
        tombstoned: true,
        is_removed_404: true,
        profile_status: 'removed_404',
        removed_at: removedAt,
        username,
        status: resolvedHttpStatus,
        http_status: resolvedHttpStatus,
        reason: 'REMOVED_404_TOMBSTONE'
      };
    }
    if (username) {
      await upsertCreatorNonBusinessCacheBatch(sql, [{
        handle: username,
        classification: 'not_found',
        is_personal_account: false,
        httpStatus: resolvedHttpStatus
      }]);
    }
    return {
      pruned: true,
      deleted: true,
      unlinked_only: false,
      username,
      monthly_reach: 0,
      profile_views: 0,
      status: resolvedHttpStatus,
      http_status: resolvedHttpStatus,
      reason: 'USER_NOT_FOUND_404'
    };
  }

  const reasonCode = 'DEAD_ZERO_OR_ONE_CREATOR';
  if (existingId) {
    const pruneRes = await pruneDeadZeroOneCreators(sql, {
      competitorIds: [existingId],
      includeUnsynced: true,
      confirmedDead: true,
      deadReason: 'inactive',
      ...(workspaceId !== null ? { workspaceId } : {})
    });
    const wasPurged = Number(pruneRes?.deleted_count || 0) > 0;
    const wasUnlinkedOnly = !wasPurged && Number(pruneRes?.unlinked_count || 0) > 0;
    const isProtected = Array.isArray(pruneRes?.protected_ids) && pruneRes.protected_ids.length > 0;
    const strikeRecorded = Array.isArray(pruneRes?.strike_recorded_ids) && pruneRes.strike_recorded_ids.length > 0;
    return {
      pruned: wasPurged || wasUnlinkedOnly,
      deleted: wasPurged,
      unlinked_only: wasUnlinkedOnly,
      strike_recorded: strikeRecorded,
      ...(isProtected ? { protected: true } : {}),
      username,
      monthly_reach: Number(monthlyReach || 0),
      profile_views: Number(profileViews || 0),
      reason: reasonCode
    };
  }
  return {
    pruned: true,
    deleted: true,
    unlinked_only: false,
    username,
    monthly_reach: Number(monthlyReach || 0),
    profile_views: Number(profileViews || 0),
    reason: reasonCode
  };
}

export async function loadCompetitorHistoryBaselines(sql, competitorId) {
  if (!competitorId) {
    return { prior24h: null, baseline3d: null, baseline7d: null };
  }
  const [historyRow] = await sql`
    WITH p24 AS (
      SELECT monthly_reach, profile_views, total_pins, total_boards, recorded_date
      FROM competitor_history_snapshots
      WHERE competitor_id = ${competitorId} AND recorded_date < (NOW() AT TIME ZONE 'UTC')::date
      ORDER BY recorded_date DESC LIMIT 1
    ),
    b3d AS (
      SELECT monthly_reach, profile_views, total_pins, total_boards, recorded_date
      FROM competitor_history_snapshots
      WHERE competitor_id = ${competitorId} AND recorded_date <= ((NOW() AT TIME ZONE 'UTC')::date - INTERVAL '3 days')::date
      ORDER BY recorded_date DESC LIMIT 1
    ),
    b7d AS (
      SELECT monthly_reach, profile_views, total_pins, total_boards, recorded_date
      FROM competitor_history_snapshots
      WHERE competitor_id = ${competitorId} AND recorded_date <= ((NOW() AT TIME ZONE 'UTC')::date - INTERVAL '6 days')::date
      ORDER BY recorded_date DESC LIMIT 1
    ),
    earliest AS (
      SELECT monthly_reach, profile_views, total_pins, total_boards, recorded_date
      FROM competitor_history_snapshots
      WHERE competitor_id = ${competitorId} AND recorded_date < (NOW() AT TIME ZONE 'UTC')::date
      ORDER BY recorded_date ASC LIMIT 1
    )
    SELECT (SELECT row_to_json(p24) FROM p24) AS prior_24h,
           (SELECT row_to_json(b3d) FROM b3d) AS baseline_3d,
           COALESCE((SELECT row_to_json(b7d) FROM b7d), (SELECT row_to_json(earliest) FROM earliest)) AS baseline_7d;
  `;
  return {
    prior24h: historyRow?.prior_24h || null,
    baseline3d: historyRow?.baseline_3d || null,
    baseline7d: historyRow?.baseline_7d || null
  };
}

const SYNC_META_KEYS = [
  'account_created_at', 'pinterest_id',
  'group_board_count', 'domain_verified', 'is_verified_merchant',
  'is_partner', 'has_catalog', 'video_pin_count', 'story_pin_count'
];

const PG_INT4_MIN = -2147483648;
const PG_BIGINT_MIN = -Number.MAX_SAFE_INTEGER;

export function computeCompetitorProfileMetrics({
  res,
  rawReach,
  rawViews,
  existingProfile,
  cleanUsername,
  prior24h,
  baseline3d = null,
  baseline7d
}) {
  const rawPins = clampPgInt4(res.total_pins ?? res.pin_count, { fallback: 0, min: 0 });
  const rawBoards = clampPgInt4(res.total_boards ?? res.board_count, { fallback: 0, min: 0 });
  const rawFollowers = clampPgInt4(res.follower_count, { fallback: 0, min: 0 });
  const rawFollowing = clampPgInt4(res.following_count, { fallback: 0, min: 0 });
  const avatarUrl = sanitizeOptionalImageUrl(res.avatar_url) || sanitizeOptionalImageUrl(existingProfile?.avatar_url);
  const displayName = clampPgVarchar(
    decodeHtmlEntities(res.display_name || existingProfile?.display_name || cleanUsername),
    255,
    { trim: true }
  ) || clampPgVarchar(cleanUsername, 255, { trim: true });
  const decodedBio = res.bio != null
    ? decodeHtmlEntities(res.bio)
    : (existingProfile?.bio ? decodeHtmlEntities(existingProfile.bio) : null);
  const decodedWebsite = decodeOptionalUrl(res.website_url) || decodeOptionalUrl(existingProfile?.website_url);

  const prevExistingReach = clampPgBigInt(existingProfile?.monthly_reach, { fallback: 0, min: 0 });
  const prevExistingViews = clampPgBigInt(existingProfile?.profile_views, { fallback: 0, min: 0 });
  const prevExistingPins = clampPgInt4(existingProfile?.total_pins, { fallback: 0, min: 0 });
  const prevExistingBoards = clampPgInt4(existingProfile?.total_boards, { fallback: 0, min: 0 });
  const prevExistingFollowers = clampPgInt4(existingProfile?.follower_count, { fallback: 0, min: 0 });
  const prevExistingFollowing = clampPgInt4(existingProfile?.following_count, { fallback: 0, min: 0 });

  const priorReach = clampPgBigInt(prior24h?.monthly_reach, { fallback: 0, min: 0 });
  const priorViews = clampPgBigInt(prior24h?.profile_views, { fallback: 0, min: 0 });
  const base3dReach = clampPgBigInt(baseline3d?.monthly_reach, { fallback: 0, min: 0 });
  const base3dViews = clampPgBigInt(baseline3d?.profile_views, { fallback: 0, min: 0 });
  const baselineReach = clampPgBigInt(baseline7d?.monthly_reach, { fallback: 0, min: 0 });
  const baselineViews = clampPgBigInt(baseline7d?.profile_views, { fallback: 0, min: 0 });
  const monthlyReach = clampPgBigInt(
    normalizeCeilingMetric(rawReach, prevExistingReach, priorReach, base3dReach, baselineReach),
    { fallback: 0, min: 0 }
  );
  const profileViews = clampPgBigInt(
    normalizeCeilingMetric(rawViews, prevExistingViews, priorViews, base3dViews, baselineViews),
    { fallback: 0, min: 0 }
  );
  const totalPins = rawPins > 0 ? rawPins : prevExistingPins;
  const totalBoards = rawBoards > 0 ? rawBoards : prevExistingBoards;
  const followers = rawFollowers > 0 ? rawFollowers : prevExistingFollowers;
  const following = rawFollowing > 0 ? rawFollowing : prevExistingFollowing;

  const deltaReach24h = prior24h ? clampPgBigInt(sanitizeCeilingDelta(monthlyReach, priorReach, rawReach), { fallback: 0, min: PG_BIGINT_MIN }) : 0;
  const deltaViews24h = prior24h ? clampPgBigInt(sanitizeCeilingDelta(profileViews, priorViews, rawViews), { fallback: 0, min: PG_BIGINT_MIN }) : 0;
  const deltaReach3d = baseline3d ? clampPgBigInt(sanitizeCeilingDelta(monthlyReach, base3dReach, rawReach), { fallback: 0, min: PG_BIGINT_MIN }) : null;
  const deltaViews3d = baseline3d ? clampPgBigInt(sanitizeCeilingDelta(profileViews, base3dViews, rawViews), { fallback: 0, min: PG_BIGINT_MIN }) : null;
  const deltaPins24h = (prior24h && totalPins > 0) ? clampPgInt4(totalPins - clampPgInt4(prior24h.total_pins, { fallback: 0, min: 0 }), { fallback: 0, min: PG_INT4_MIN }) : 0;
  const deltaBoards24h = (prior24h && totalBoards > 0) ? clampPgInt4(totalBoards - clampPgInt4(prior24h.total_boards, { fallback: 0, min: 0 }), { fallback: 0, min: PG_INT4_MIN }) : 0;
  const reachDelta7d = baseline7d ? clampPgBigInt(sanitizeCeilingDelta(monthlyReach, baselineReach, rawReach), { fallback: 0, min: PG_BIGINT_MIN }) : 0;
  const viewsDelta7d = baseline7d ? clampPgBigInt(sanitizeCeilingDelta(profileViews, baselineViews, rawViews), { fallback: 0, min: PG_BIGINT_MIN }) : 0;
  const pinsDelta7d = (baseline7d && totalPins > 0) ? clampPgInt4(totalPins - clampPgInt4(baseline7d.total_pins, { fallback: 0, min: 0 }), { fallback: 0, min: PG_INT4_MIN }) : 0;
  const boardsDelta7d = (baseline7d && totalBoards > 0) ? clampPgInt4(totalBoards - clampPgInt4(baseline7d.total_boards, { fallback: 0, min: 0 }), { fallback: 0, min: PG_INT4_MIN }) : 0;

  const metaUpdate = {};
  for (const k of SYNC_META_KEYS) {
    if (res[k] !== undefined && res[k] !== null && res[k] !== '') metaUpdate[k] = res[k];
  }

  const prevProfileStatus = String(existingProfile?.profile_status || '').trim().toLowerCase();
  const wasRemoved404 = prevProfileStatus === 'removed_404';

  if (wasRemoved404) {
    metaUpdate.http_status = 200;
    metaUpdate.restored_at = new Date().toISOString();
  }

  return {
    avatarUrl, displayName, decodedBio, decodedWebsite,
    monthlyReach, profileViews, totalPins, totalBoards, followers, following,
    deltaReach24h, deltaViews24h, deltaReach3d, deltaViews3d, deltaPins24h, deltaBoards24h,
    reachDelta7d, viewsDelta7d, pinsDelta7d, boardsDelta7d,
    lastPinAt: normalizeUtcTimestampIso(res.last_pin_save_time),
    metaUpdate
  };
}
