/**
 * src/modules/creators/competitors-profile-sync-helpers.mjs
 *
 * Profile sync cookie resolution, dead-account pruning, historical baseline loading,
 * and ceiling-safe delta computation helpers extracted from `competitors-profile-sync.mjs`.
 */

import {
  markCompetitorRemoved404,
  pruneDeadZeroOneCreators
} from './competitors-seeds-and-admin.mjs';
import { computeCanonicalCreatorProfileMetrics } from './creator-profile-metric-builder.mjs';
import { upsertCreatorNonBusinessCacheBatch } from '../workspaces/creator-metrics-due-sql.mjs';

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
  return computeCanonicalCreatorProfileMetrics({
    res,
    rawReach,
    rawViews,
    existingProfile,
    cleanUsername,
    prior24h,
    baseline3d,
    baseline7d,
    mode: 'sync'
  });
}
