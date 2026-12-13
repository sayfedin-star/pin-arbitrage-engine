/**
 * src/modules/creators/competitors-profile-sync-helpers.mjs
 *
 * Profile sync cookie resolution, dead-account pruning, historical baseline loading,
 * and ceiling-safe delta computation helpers extracted from `competitors-profile-sync.mjs`.
 */

import { formatPinterestCookie } from '../../utils.mjs';
import {
  PINTEREST_CEILING_VALUE,
  normalizeCeilingMetric,
  sanitizeCeilingDelta
} from '../../core/pinterest/index.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { DEFAULT_WORKSPACE_ID, resolveActivePinterestCookie } from '../workspaces/context.mjs';
import { validateNonEmptyDecryptedCookie } from '../workspaces/auth-session-guard.mjs';
import { decodeOptionalUrl } from './creator-detail-helpers.mjs';
import {
  markCompetitorRemoved404,
  pruneDeadZeroOneCreators
} from './competitors-seeds-and-admin.mjs';
import { upsertCreatorNonBusinessCacheBatch } from '../fanout/creator-metrics-due-sql.mjs';

function sanitizeOptionalImageUrl(raw) {
  if (!raw || typeof raw !== 'string') return null;
  return sanitizeHttpUrl(raw, { allowRelative: false }) || null;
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
      const removedAt = tombRes?.tombstoned_rows?.[0]?.removed_at || new Date().toISOString();
      return {
        ok: true,
        pruned: false,
        deleted: false,
        unlinked_only: false,
        tombstoned: true,
        is_removed_404: true,
        activity_status: 'removed_404',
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
    return {
      pruned: wasPurged || wasUnlinkedOnly,
      deleted: wasPurged,
      unlinked_only: wasUnlinkedOnly,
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

export async function resolveCompetitorSyncCookie(sql, cookie, options = {}) {
  let resolvedCookie = '';
  const requireAuthCookie = options.requireAuthCookie === true;
  if (cookie !== undefined && cookie !== null) {
    const rawSupplied = typeof cookie === 'string' ? cookie.trim() : '';
    if (rawSupplied !== '' || requireAuthCookie) {
      const check = validateNonEmptyDecryptedCookie(cookie);
      if (!check.ok) {
        const err = new Error(`Invalid Pinterest session cookie (${check.reason}).`);
        err.status = 400;
        err.code = 'INVALID_AUTH_COOKIE';
        err.cookieReason = check.reason;
        throw err;
      }
      resolvedCookie = check.rawCookie;
    }
  } else {
    const active = await resolveActivePinterestCookie(sql, {
      workspaceId: options.workspaceId || DEFAULT_WORKSPACE_ID,
      env: options.env || null
    });
    if (active?.decryptFailed) {
      const err = new Error('Workspace Pinterest session cookie failed decryption.');
      err.status = 503;
      err.code = 'COOKIE_DECRYPT_FAILED';
      err.cookieReason = 'decrypt_failed';
      throw err;
    }
    if (active?.hasCookie || requireAuthCookie) {
      const check = validateNonEmptyDecryptedCookie(active);
      if (!check.ok) {
        const err = new Error(`Valid non-empty decrypted Pinterest session cookie is required (${check.reason}).`);
        err.status = 400;
        err.code = 'INVALID_AUTH_COOKIE';
        err.cookieReason = check.reason;
        throw err;
      }
      resolvedCookie = check.rawCookie;
    }
  }
  return resolvedCookie ? formatPinterestCookie(resolvedCookie) : '';
}

export async function loadCompetitorHistoryBaselines(sql, competitorId) {
  if (!competitorId) {
    return { prior24h: null, baseline7d: null };
  }
  const [historyRow] = await sql`
    WITH p24 AS (
      SELECT monthly_reach, profile_views, total_pins, total_boards, recorded_date
      FROM competitor_history_snapshots
      WHERE competitor_id = ${competitorId} AND recorded_date < (NOW() AT TIME ZONE 'UTC')::date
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
           COALESCE((SELECT row_to_json(b7d) FROM b7d), (SELECT row_to_json(earliest) FROM earliest)) AS baseline_7d;
  `;
  return {
    prior24h: historyRow?.prior_24h || null,
    baseline7d: historyRow?.baseline_7d || null
  };
}

const SYNC_META_KEYS = [
  'account_created_at', 'last_pin_save_time', 'pinterest_id',
  'group_board_count', 'domain_verified', 'is_verified_merchant',
  'is_partner', 'has_catalog', 'video_pin_count', 'story_pin_count'
];

export function computeCompetitorProfileMetrics({
  res,
  rawReach,
  rawViews,
  existingProfile,
  cleanUsername,
  prior24h,
  baseline7d
}) {
  const rawPins = Number(res.total_pins ?? res.pin_count ?? 0);
  const rawBoards = Number(res.total_boards ?? res.board_count ?? 0);
  const rawFollowers = Number(res.follower_count ?? 0);
  const rawFollowing = Number(res.following_count ?? 0);
  const avatarUrl = sanitizeOptionalImageUrl(res.avatar_url) || sanitizeOptionalImageUrl(existingProfile?.avatar_url);
  const displayName = decodeHtmlEntities(res.display_name || existingProfile?.display_name || cleanUsername);
  const decodedBio = res.bio != null
    ? decodeHtmlEntities(res.bio)
    : (existingProfile?.bio ? decodeHtmlEntities(existingProfile.bio) : null);
  const decodedWebsite = decodeOptionalUrl(res.website_url) || decodeOptionalUrl(existingProfile?.website_url);

  const prevExistingReach = Number(existingProfile?.monthly_reach || 0);
  const prevExistingViews = Number(existingProfile?.profile_views || 0);
  const prevExistingPins = Number(existingProfile?.total_pins || 0);
  const prevExistingBoards = Number(existingProfile?.total_boards || 0);
  const prevExistingFollowers = Number(existingProfile?.follower_count || 0);
  const prevExistingFollowing = Number(existingProfile?.following_count || 0);

  let monthlyReach = normalizeCeilingMetric(rawReach, prevExistingReach);
  let profileViews = normalizeCeilingMetric(rawViews, prevExistingViews);
  const totalPins = rawPins > 0 ? rawPins : prevExistingPins;
  const totalBoards = rawBoards > 0 ? rawBoards : prevExistingBoards;
  const followers = rawFollowers > 0 ? rawFollowers : prevExistingFollowers;
  const following = rawFollowing > 0 ? rawFollowing : prevExistingFollowing;

  const priorReach = Number(prior24h?.monthly_reach || 0);
  const priorViews = Number(prior24h?.profile_views || 0);
  const baselineReach = Number(baseline7d?.monthly_reach || 0);
  const baselineViews = Number(baseline7d?.profile_views || 0);
  if (rawReach === PINTEREST_CEILING_VALUE) monthlyReach = normalizeCeilingMetric(rawReach, monthlyReach, priorReach, baselineReach);
  if (rawViews === PINTEREST_CEILING_VALUE) profileViews = normalizeCeilingMetric(rawViews, profileViews, priorViews, baselineViews);

  const deltaReach24h = prior24h ? sanitizeCeilingDelta(monthlyReach, priorReach, rawReach) : 0;
  const deltaViews24h = prior24h ? sanitizeCeilingDelta(profileViews, priorViews, rawViews) : 0;
  const deltaPins24h = (prior24h && totalPins > 0) ? (totalPins - Number(prior24h.total_pins || 0)) : 0;
  const deltaBoards24h = (prior24h && totalBoards > 0) ? (totalBoards - Number(prior24h.total_boards || 0)) : 0;
  const reachDelta7d = baseline7d ? sanitizeCeilingDelta(monthlyReach, baselineReach, rawReach) : 0;
  const viewsDelta7d = baseline7d ? sanitizeCeilingDelta(profileViews, baselineViews, rawViews) : 0;
  const pinsDelta7d = (baseline7d && totalPins > 0) ? (totalPins - Number(baseline7d.total_pins || 0)) : 0;
  const boardsDelta7d = (baseline7d && totalBoards > 0) ? (totalBoards - Number(baseline7d.total_boards || 0)) : 0;

  const metaUpdate = {};
  for (const k of SYNC_META_KEYS) {
    if (res[k] !== undefined && res[k] !== null && res[k] !== '') metaUpdate[k] = res[k];
  }

  const prevMeta = (existingProfile?.metadata && typeof existingProfile.metadata === 'object' && !Array.isArray(existingProfile.metadata))
    ? existingProfile.metadata
    : {};
  const prevProfileStatus = String(prevMeta.profile_status || '').trim().toLowerCase();
  const wasRemoved404 = (
    String(existingProfile?.activity_status || '').trim().toLowerCase() === 'removed_404' ||
    prevProfileStatus === 'removed_404' ||
    prevProfileStatus === 'not_found' ||
    prevProfileStatus === 'gone'
  );

  let activityStatus = 'just now';
  if (wasRemoved404) {
    const nowIso = new Date().toISOString();
    activityStatus = 'active';
    metaUpdate.profile_status = 'active';
    metaUpdate.removed_at = null;
    metaUpdate.http_status = 200;
    metaUpdate.restored_at = nowIso;
  } else if (res.last_pin_save_time) {
    const diffMs = Date.now() - new Date(res.last_pin_save_time).getTime();
    if (!isNaN(diffMs) && diffMs > 0) {
      const diffHours = Math.floor(diffMs / (1000 * 60 * 60));
      const diffDays = Math.floor(diffHours / 24);
      activityStatus = diffDays >= 1 ? `${diffDays}d ago` : (diffHours >= 1 ? `${diffHours}h ago` : 'just now');
    }
  }

  return {
    avatarUrl, displayName, decodedBio, decodedWebsite,
    monthlyReach, profileViews, totalPins, totalBoards, followers, following,
    deltaReach24h, deltaViews24h, deltaPins24h, deltaBoards24h,
    reachDelta7d, viewsDelta7d, pinsDelta7d, boardsDelta7d,
    metaUpdate, activityStatus
  };
}
