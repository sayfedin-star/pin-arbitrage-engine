/**
 * src/modules/creators/competitors-profile-sync.mjs
 *
 * Layer 1 helper for tracking and live-syncing creator profiles with an immediate
 * zero-tolerance (0, 0) & (1, 1) dead-account Ingest Gate and HTML entity decoding.
 */

import { fetchUserResource } from '../../core/pinterest/index.mjs';
import { normalizeCeilingMetric } from '../../core/pinterest/pin-metrics.mjs';
import {
  decodeHtmlEntities,
  normalizePinterestUsername,
  normalizeUtcTimestampIso,
  isDeadZeroOrOneCreator,
  toNonNegativeTelemetryMetric
} from '../../domain/normalizers.mjs';
import { clampPgBigInt, clampPgVarchar } from '../../domain/pg-payload-guards.mjs';
import {
  enrollCreatorWorkspaceLink,
  markExistingCreatorsPersonalChurn,
  sanitizeCreatorProfileWire
} from './competitors-seeds-and-admin.mjs';
import {
  makeTransientCreatorVerificationError,
  pruneOrReportDeadCreator,
  loadCompetitorHistoryBaselines,
  computeCompetitorProfileMetrics
} from './competitors-profile-sync-helpers.mjs';
import {
  upsertTrackedCompetitorProfileSql,
  upsertSyncedCompetitorProfileSql
} from './competitors-profile-upsert-sql.mjs';
import { persistCompetitorSyncArtifacts } from './competitors-sync-persist.mjs';
import { syncCompetitorBoardsMetadata } from './boards-metadata-sync.mjs';
import {
  classifyFetchedCreatorProfile, isExistingBusinessProfileRow,
  lookupCreatorNonBusinessCacheBatch, upsertCreatorNonBusinessCacheBatch,
  deleteCreatorNonBusinessCacheBatch, deleteCreatorProfileNegCacheBatch
} from '../workspaces/creator-metrics-due-sql.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';

function makePersonalAccountRejectionError(cleanUsername) {
  return Object.assign(
    new Error(`@${cleanUsername} is a Pinterest Personal Account lacking business reach metrics and cannot be tracked as a business competitor.`),
    { status: 422, statusCode: 422, code: 'PERSONAL_ACCOUNT_NOT_ELIGIBLE', is_personal_account: true }
  );
}

/**
 * Track a new creator handle.
 * Enforces the Pre-Insertion Personal Account & Dead-Shell Gate (consulting 30-day `trends_cache`
 * `'creator_non_business'` and live zero-cookie profile headers when `fetchLive: true`).
 */
export async function trackCompetitor(
  sql,
  {
    username, display_name, is_active = undefined, auto_archive_winning = undefined,
    tracking_mode = null, sweep_mode = null, monthly_reach = null, profile_views = null,
    is_synced = false, fetchLive = false, workspaceId = null, folderId = null,
    addToWatchlist = false, add_to_watchlist = false, forceRefresh = false,
    fetchUserResource: fetchUserOverride = null
  } = {}
) {
  const cleanUsername = normalizePinterestUsername(username);
  if (!cleanUsername) throw new Error('Username is required.');
  if (cleanUsername.startsWith('__system_')) throw new Error('Reserved system profile.');

  const parsedTrackWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;
  const [existing] = await sql`SELECT id, profile_status, monthly_reach, profile_views, metadata FROM competitor_profiles WHERE username = ${cleanUsername} LIMIT 1;`;

  if (existing?.id && String(existing.profile_status || '').trim().toLowerCase() === 'personal' && !fetchLive) {
    throw makePersonalAccountRejectionError(cleanUsername);
  }

  if (!existing?.id && !fetchLive) {
    const negCacheMap = await lookupCreatorNonBusinessCacheBatch(sql, [cleanUsername]);
    const cachedNonBiz = negCacheMap.get(cleanUsername);
    if (cachedNonBiz) {
      const cls = String(cachedNonBiz.classification || '').toLowerCase();
      if (cls === 'personal' || cachedNonBiz.is_personal_account === true) {
        throw makePersonalAccountRejectionError(cleanUsername);
      }
      if (cls === 'not_found') {
        throw Object.assign(new Error(`Competitor @${cleanUsername} does not exist on Pinterest.`), { status: 404, statusCode: 404, code: 'USER_NOT_FOUND_404' });
      }
      if (cls === 'dead_shell') {
        return pruneOrReportDeadCreator(sql, {
          existingId: null, username: cleanUsername, workspaceId: parsedTrackWid,
          deadReason: 'inactive', monthlyReach: 0, profileViews: 0
        });
      }
    }
  }

  let evaluatedReach = monthly_reach, evaluatedViews = profile_views, liveNotFound = false, liveDeadShell = false, liveHttpStatus = 404, liveLastPinAt = null;
  let hasSyncedTelemetry = Boolean(is_synced) && evaluatedReach != null && evaluatedViews != null;

  if (fetchLive) {
    const fetchFn = typeof fetchUserOverride === 'function' ? fetchUserOverride : fetchUserResource;
    const res = await fetchFn(cleanUsername, '');
    const isExistingBiz = isExistingBusinessProfileRow(existing);
    const classified = classifyFetchedCreatorProfile(res, cleanUsername, { isExistingBusinessProfile: isExistingBiz });
    if (classified.classification === 'not_found') {
      liveNotFound = true;
      liveHttpStatus = classified.httpStatus || 404;
    } else if (classified.classification === 'personal') {
      if (existing?.id && isExistingBiz) {
        const churnRes = await markExistingCreatorsPersonalChurn(sql, [existing.id]);
        if (Number(churnRes?.churned_count || 0) === 0) {
          return {
            ok: true, pruned: false, deleted: false, unlinked_only: false, is_personal_account: false,
            strike_recorded: (churnRes?.strike_recorded_ids?.length || 0) > 0,
            same_day_skipped: (churnRes?.same_day_skipped_ids?.length || 0) > 0,
            profile_status: 'active', username: cleanUsername, reason: 'DEAD_STRIKE_RECORDED'
          };
        }
      }
      await upsertCreatorNonBusinessCacheBatch(sql, [classified]);
      throw makePersonalAccountRejectionError(cleanUsername);
    } else if (classified.classification === 'dead_shell') {
      if (classified.shouldCache30d && !existing?.id) await upsertCreatorNonBusinessCacheBatch(sql, [classified]);
      liveDeadShell = true;
      evaluatedReach = toNonNegativeTelemetryMetric(res?.monthly_reach ?? res?.total_audience ?? 0);
      evaluatedViews = toNonNegativeTelemetryMetric(res?.profile_views ?? res?.monthly_views ?? 0);
      hasSyncedTelemetry = true;
    } else if (res?.ok) {
      evaluatedReach = toNonNegativeTelemetryMetric(res.monthly_reach ?? res.total_audience ?? 0);
      evaluatedViews = toNonNegativeTelemetryMetric(res.profile_views ?? res.monthly_views ?? 0);
      hasSyncedTelemetry = true;
      liveLastPinAt = normalizeUtcTimestampIso(res.last_pin_save_time);
      if (!display_name && res.display_name) display_name = res.display_name;
      await deleteCreatorNonBusinessCacheBatch(sql, [cleanUsername]);
      await deleteCreatorProfileNegCacheBatch(sql, [cleanUsername]);
    } else if (!existing?.id && classified.classification === 'transient_error') {
      throw makeTransientCreatorVerificationError(cleanUsername, classified.httpStatus);
    }
  }

  if (hasSyncedTelemetry) {
    evaluatedReach = toNonNegativeTelemetryMetric(evaluatedReach);
    evaluatedViews = toNonNegativeTelemetryMetric(evaluatedViews);
  }

  if (liveNotFound || liveDeadShell || (hasSyncedTelemetry && isDeadZeroOrOneCreator({ monthly_reach: evaluatedReach, profile_views: evaluatedViews, is_synced: true }))) {
    return pruneOrReportDeadCreator(sql, {
      existingId: existing?.id || null,
      username: cleanUsername,
      workspaceId: parsedTrackWid,
      deadReason: liveNotFound ? 'not_found' : 'inactive',
      httpStatus: liveHttpStatus,
      monthlyReach: liveNotFound ? 0 : evaluatedReach,
      profileViews: liveNotFound ? 0 : evaluatedViews
    });
  }

  const requestedMode = sweep_mode !== null && sweep_mode !== undefined ? sweep_mode : tracking_mode;
  const explicitDisplayName = (typeof display_name === 'string' && display_name.trim())
    ? clampPgVarchar(decodeHtmlEntities(display_name.trim()), 255, { trim: true })
    : '';
  const insertDisplayName = explicitDisplayName || clampPgVarchar(cleanUsername, 255, { trim: true });
  const insertMetaPayload = {
    auto_archive_winning: auto_archive_winning !== false
  };
  const metaPatch = {
    ...(auto_archive_winning !== undefined ? { auto_archive_winning: Boolean(auto_archive_winning) } : {})
  };
  const boundReach = hasSyncedTelemetry
    ? clampPgBigInt(normalizeCeilingMetric(evaluatedReach, Number(existing?.monthly_reach || 0)), { fallback: 0, min: 0 })
    : 0;
  const boundViews = hasSyncedTelemetry
    ? clampPgBigInt(normalizeCeilingMetric(evaluatedViews, Number(existing?.profile_views || 0)), { fallback: 0, min: 0 })
    : 0;

  const forceTrackRefresh = Boolean(forceRefresh);
  const row = await upsertTrackedCompetitorProfileSql(sql, {
    cleanUsername,
    insertDisplayName,
    explicitDisplayName,
    boundReach,
    boundViews,
    hasSyncedTelemetry,
    lastPinAt: liveLastPinAt,
    insertMetaPayload,
    metaPatch,
    forceTrackRefresh
  });

  let enrollRes = null;
  if (Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 && row?.id) {
    const resolvedAddToWatchlist = addToWatchlist === true || add_to_watchlist === true;
    enrollRes = await enrollCreatorWorkspaceLink(sql, {
      workspaceId: Number(workspaceId),
      folderId,
      username: cleanUsername,
      competitorId: Number(row.id),
      sweepMode: requestedMode,
      addToWatchlist: resolvedAddToWatchlist
    });
  }
  return row ? {
    ...sanitizeCreatorProfileWire(row, { skipDisplayNameDecode: Boolean(explicitDisplayName) }),
    is_active: is_active !== false,
    ...(enrollRes ? { is_watchlisted: Boolean(enrollRes.linkedWatchlist), tracking_mode: enrollRes.sweepMode } : {})
  } : row;
}

/**
 * Resilient live crawl of a Pinterest user profile with immediate zero-tolerance
 * (0, 0) & (1, 1) dead-account Ingest Gate (zero multi-strike, zero exemptions).
 */
export async function syncCompetitorProfile(sql, username, cookie = '', options = {}) {
  if (typeof cookie === 'object' && cookie !== null) {
    options = cookie;
    cookie = '';
  }
  options = options || {};

  const cleanUsername = normalizePinterestUsername(username);
  if (!cleanUsername) throw new Error('Username is required.');

  const [existingProfile] = await sql`
    SELECT id,
           avatar_url, display_name, bio, website_url, monthly_reach, profile_views,
           total_pins, total_boards, follower_count, following_count,
           profile_status, deleted_at, metadata
    FROM competitor_profiles
    WHERE username = ${cleanUsername}
    LIMIT 1;
  `;

  // Drive pulse-only strictly from caller options / workspace watchlist sweep_mode — never from sticky shared profile metadata
  const isPulseOnly = Boolean(
    options.pulseOnly === true ||
    options.tracking_mode === 'pulse_only' ||
    options.sweepMode === 'metrics_only'
  );

  const rawSyncWid = options.workspaceId ?? options.workspace_id ?? null;
  const parsedSyncWid = Number.isInteger(Number(rawSyncWid)) && Number(rawSyncWid) > 0 ? Number(rawSyncWid) : null;

  const fetchUserFn = typeof options.fetchUserResource === 'function' ? options.fetchUserResource : fetchUserResource;
  const res = await fetchUserFn(cleanUsername, '');
  if (!res.ok) {
    const rawStatus = Number(res.httpStatus ?? res.status ?? 0);
    if (res.notFound === true || rawStatus === 404 || rawStatus === 410) {
      const httpStatus = rawStatus === 410 ? 410 : 404;
      if (existingProfile?.id) {
        return pruneOrReportDeadCreator(sql, {
          existingId: existingProfile.id,
          username: cleanUsername,
          workspaceId: parsedSyncWid,
          deadReason: 'not_found',
          httpStatus
        });
      }
      await upsertCreatorNonBusinessCacheBatch(sql, [{
        handle: cleanUsername,
        classification: 'not_found',
        is_personal_account: false,
        httpStatus
      }]);
      throw new Error(`Competitor @${cleanUsername} does not exist or was renamed on Pinterest.`);
    } else if (res.status === 429) {
      throw new Error('Pinterest rate limit reached (HTTP 429). Please wait a moment before syncing again.');
    } else if (res.status === 403) {
      throw new Error('Pinterest access denied (HTTP 403). Consider updating your Pinterest cookie in Workspace Settings.');
    }
    throw new Error(`Pinterest API returned error for @${cleanUsername}: ${res.error || res.status}`);
  }

  const rawReach = toNonNegativeTelemetryMetric(res.monthly_reach ?? res.total_audience ?? 0);
  const rawViews = toNonNegativeTelemetryMetric(res.profile_views ?? res.monthly_views ?? 0);

  const isExistingBizProfile = isExistingBusinessProfileRow(existingProfile);
  const classified = classifyFetchedCreatorProfile(res, cleanUsername, { isExistingBusinessProfile: isExistingBizProfile });
  if (classified.classification === 'personal') {
    if (existingProfile?.id && isExistingBizProfile) {
      const churnRes = await markExistingCreatorsPersonalChurn(sql, [existingProfile.id]);
      if (Number(churnRes?.churned_count || 0) === 0) {
        return {
          ok: true, pruned: false, deleted: false, unlinked_only: false, is_personal_account: false,
          strike_recorded: (churnRes?.strike_recorded_ids?.length || 0) > 0,
          same_day_skipped: (churnRes?.same_day_skipped_ids?.length || 0) > 0,
          profile_status: 'active', username: cleanUsername,
          monthly_reach: rawReach, profile_views: rawViews, reason: 'DEAD_STRIKE_RECORDED'
        };
      }
    }
    await upsertCreatorNonBusinessCacheBatch(sql, [classified]);
    return {
      pruned: !existingProfile?.id, deleted: !existingProfile?.id, unlinked_only: false,
      is_personal_account: true, profile_status: 'personal', classification: 'personal',
      username: cleanUsername, monthly_reach: rawReach, profile_views: rawViews,
      reason: 'PERSONAL_ACCOUNT_NOT_ELIGIBLE'
    };
  }

  // 3-strike dead-account gate for live (0,0)/(1,1)/dead_shell: protects watchlisted, personal & removed_404 rows.
  if (classified.classification === 'dead_shell' || isDeadZeroOrOneCreator({ monthly_reach: rawReach, profile_views: rawViews, is_synced: true })) {
    if (classified.shouldCache30d && !existingProfile?.id) {
      await upsertCreatorNonBusinessCacheBatch(sql, [classified]);
    }
    return pruneOrReportDeadCreator(sql, {
      existingId: existingProfile?.id || null,
      username: cleanUsername,
      workspaceId: parsedSyncWid,
      deadReason: 'inactive',
      monthlyReach: rawReach,
      profileViews: rawViews
    });
  }

  const { prior24h, baseline3d, baseline7d } = await loadCompetitorHistoryBaselines(sql, existingProfile?.id || null);
  const {
    avatarUrl, displayName, decodedBio, decodedWebsite,
    monthlyReach, profileViews, totalPins, totalBoards, followers, following,
    deltaReach24h, deltaViews24h, deltaReach3d, deltaViews3d, deltaPins24h, deltaBoards24h,
    reachDelta7d, viewsDelta7d, pinsDelta7d, boardsDelta7d,
    lastPinAt, metaUpdate
  } = computeCompetitorProfileMetrics({
    res,
    rawReach,
    rawViews,
    existingProfile,
    cleanUsername,
    prior24h,
    baseline3d,
    baseline7d
  });

  const forceRefresh = Boolean(options.forceRefresh || options.force_refresh || options.force);
  const updated = await upsertSyncedCompetitorProfileSql(sql, {
    cleanUsername,
    displayName,
    avatarUrl,
    decodedBio,
    decodedWebsite,
    monthlyReach,
    deltaReach24h,
    deltaReach3d,
    reachDelta7d,
    profileViews,
    deltaViews24h,
    deltaViews3d,
    viewsDelta7d,
    totalPins,
    deltaPins24h,
    pinsDelta7d,
    totalBoards,
    deltaBoards24h,
    boardsDelta7d,
    followers,
    following,
    lastPinAt,
    metaUpdate,
    forceRefresh
  });

  if (updated) {
    await deleteCreatorNonBusinessCacheBatch(sql, [cleanUsername]);
    await deleteCreatorProfileNegCacheBatch(sql, [cleanUsername]);
    await persistCompetitorSyncArtifacts(sql, {
      updated,
      isPulseOnly,
      forceRefresh,
      monthlyReach,
      profileViews,
      followers,
      totalPins,
      totalBoards,
      deltas: {
        deltaReach24h,
        deltaReach3d,
        reachDelta7d,
        deltaViews24h,
        deltaViews3d,
        viewsDelta7d,
        deltaPins24h,
        pinsDelta7d,
        deltaBoards24h,
        boardsDelta7d
      },
      initialBoards: res.initial_boards
    });
    const shouldRunPulseBoardsMeta = isPulseOnly && options.skipBoardsMetadata !== true && (
      typeof options.syncBoardsMetadataFn === 'function' ||
      options.syncBoardsMetadata === true ||
      typeof options.fetchUserResource !== 'function'
    );
    if (shouldRunPulseBoardsMeta && updated.id) {
      const syncBoardsMetaFn = typeof options.syncBoardsMetadataFn === 'function'
        ? options.syncBoardsMetadataFn
        : syncCompetitorBoardsMetadata;
      try {
        await syncBoardsMetaFn(sql, {
          competitorId: updated.id,
          username: cleanUsername,
          ...(options.signal ? { signal: options.signal } : {})
        });
      } catch (bmErr) {
        if (isFatalPgSqlError(bmErr)) throw bmErr;
        console.warn('[syncCompetitorProfile] Zero-cookie boards metadata sync warning:', redactSecrets(bmErr?.message || String(bmErr)));
      }
    }
  }

  return updated ? sanitizeCreatorProfileWire(updated, { skipDisplayNameDecode: true, skipBioDecode: true }) : updated;
}
