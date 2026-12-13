/**
 * src/modules/creators/competitors-profile-sync.mjs
 *
 * Layer 1 helper for tracking and live-syncing creator profiles with an immediate
 * zero-tolerance (0, 0) & (1, 1) dead-account Ingest Gate and HTML entity decoding.
 */

import {
  fetchUserResource,
  PINTEREST_CEILING_VALUE
} from '../../core/pinterest/index.mjs';
import {
  decodeHtmlEntities,
  normalizePinterestUsername,
  isDeadZeroOrOneCreator
} from '../../domain/normalizers.mjs';
import { jsonbParam } from '../../db/client.mjs';
import {
  enrollCreatorWorkspaceLink,
  sanitizeCreatorProfileWire
} from './competitors-seeds-and-admin.mjs';
import {
  makeTransientCreatorVerificationError,
  pruneOrReportDeadCreator,
  resolveCompetitorSyncCookie,
  loadCompetitorHistoryBaselines,
  computeCompetitorProfileMetrics
} from './competitors-profile-sync-helpers.mjs';
import { persistCompetitorSyncArtifacts } from './competitors-sync-persist.mjs';
import { syncCompetitorBoardsMetadata } from './boards-metadata-sync.mjs';
import {
  classifyFetchedCreatorProfile,
  lookupCreatorNonBusinessCacheBatch,
  upsertCreatorNonBusinessCacheBatch,
  deleteCreatorNonBusinessCacheBatch
} from '../fanout/creator-metrics-due-sql.mjs';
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
  const [existing] = await sql`SELECT id, activity_status, metadata FROM competitor_profiles WHERE LOWER(username) = ${cleanUsername} LIMIT 1;`;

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

  let evaluatedReach = monthly_reach, evaluatedViews = profile_views, liveNotFound = false, liveHttpStatus = 404;
  let hasSyncedTelemetry = Boolean(is_synced) && evaluatedReach != null && evaluatedViews != null;

  if (fetchLive) {
    const fetchFn = typeof fetchUserOverride === 'function' ? fetchUserOverride : fetchUserResource;
    const res = await fetchFn(cleanUsername, '');
    const classified = classifyFetchedCreatorProfile(res, cleanUsername);
    if (classified.classification === 'not_found') {
      liveNotFound = true;
      liveHttpStatus = classified.httpStatus || 404;
    } else if (classified.classification === 'personal') {
      await upsertCreatorNonBusinessCacheBatch(sql, [classified]);
      throw makePersonalAccountRejectionError(cleanUsername);
    } else if (classified.classification === 'dead_shell') {
      if (!existing?.id) await upsertCreatorNonBusinessCacheBatch(sql, [classified]);
      evaluatedReach = Number(res?.monthly_reach ?? res?.total_audience ?? 0);
      evaluatedViews = Number(res?.profile_views ?? res?.monthly_views ?? 0);
      hasSyncedTelemetry = true;
    } else if (res?.ok) {
      evaluatedReach = Number(res.monthly_reach ?? res.total_audience ?? 0);
      evaluatedViews = Number(res.profile_views ?? res.monthly_views ?? 0);
      hasSyncedTelemetry = true;
      if (!display_name && res.display_name) display_name = res.display_name;
      await deleteCreatorNonBusinessCacheBatch(sql, [cleanUsername]);
    } else if (!existing?.id && classified.classification === 'transient_error') {
      throw makeTransientCreatorVerificationError(cleanUsername, classified.httpStatus);
    }
  }

  if (liveNotFound || (hasSyncedTelemetry && isDeadZeroOrOneCreator({ monthly_reach: evaluatedReach, profile_views: evaluatedViews, is_synced: true }))) {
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
    ? decodeHtmlEntities(display_name.trim())
    : '';
  const insertDisplayName = explicitDisplayName || cleanUsername;
  const insertMetaPayload = {
    auto_archive_winning: auto_archive_winning !== false
  };
  const metaPatch = {
    ...(auto_archive_winning !== undefined ? { auto_archive_winning: Boolean(auto_archive_winning) } : {})
  };
  const boundReach = hasSyncedTelemetry ? Math.max(0, Number(evaluatedReach || 0)) : 0;
  const boundViews = hasSyncedTelemetry ? Math.max(0, Number(evaluatedViews || 0)) : 0;

  const forceTrackRefresh = Boolean(forceRefresh);
  const [row] = await sql`
    WITH upserted AS (
      INSERT INTO competitor_profiles (
        username, display_name,
        monthly_reach, profile_views, last_synced_at, metadata, updated_at
      ) VALUES (
        ${cleanUsername}, ${insertDisplayName},
        ${boundReach}, ${boundViews}, CASE WHEN ${hasSyncedTelemetry} THEN NOW() ELSE NULL END,
        ${jsonbParam(sql, insertMetaPayload)}, NOW()
      )
      ON CONFLICT (username) DO UPDATE SET
        display_name = COALESCE(NULLIF(${explicitDisplayName}, ''), competitor_profiles.display_name),
        monthly_reach = CASE WHEN ${hasSyncedTelemetry} THEN EXCLUDED.monthly_reach ELSE competitor_profiles.monthly_reach END,
        profile_views = CASE WHEN ${hasSyncedTelemetry} THEN EXCLUDED.profile_views ELSE competitor_profiles.profile_views END,
        last_synced_at = COALESCE(EXCLUDED.last_synced_at, competitor_profiles.last_synced_at),
        metadata = ((CASE WHEN jsonb_typeof(competitor_profiles.metadata) = 'object' THEN competitor_profiles.metadata ELSE '{}'::jsonb END) - 'profile_pulse_only') || ${jsonbParam(sql, metaPatch)},
        updated_at = NOW()
      WHERE ${forceTrackRefresh} = TRUE
        OR COALESCE(NULLIF(${explicitDisplayName}, ''), competitor_profiles.display_name) IS DISTINCT FROM competitor_profiles.display_name
        OR (CASE WHEN ${hasSyncedTelemetry} THEN EXCLUDED.monthly_reach ELSE competitor_profiles.monthly_reach END) IS DISTINCT FROM competitor_profiles.monthly_reach
        OR (CASE WHEN ${hasSyncedTelemetry} THEN EXCLUDED.profile_views ELSE competitor_profiles.profile_views END) IS DISTINCT FROM competitor_profiles.profile_views
        OR (((CASE WHEN jsonb_typeof(competitor_profiles.metadata) = 'object' THEN competitor_profiles.metadata ELSE '{}'::jsonb END) - 'profile_pulse_only') || ${jsonbParam(sql, metaPatch)}) IS DISTINCT FROM competitor_profiles.metadata
        OR (
          ${hasSyncedTelemetry} = TRUE
          AND (
            competitor_profiles.last_synced_at IS NULL
            OR competitor_profiles.last_synced_at <= NOW() - INTERVAL '15 minutes'
          )
        )
      RETURNING *
    )
    SELECT * FROM upserted
    UNION ALL
    SELECT cp.*
    FROM competitor_profiles cp
    WHERE LOWER(cp.username) = LOWER(${cleanUsername})
      AND NOT EXISTS (SELECT 1 FROM upserted);
  `;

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
           activity_status, metadata
    FROM competitor_profiles
    WHERE LOWER(username) = ${cleanUsername}
    LIMIT 1;
  `;

  // Drive pulse-only strictly from caller options / workspace watchlist sweep_mode — never from sticky shared profile metadata
  const isPulseOnly = Boolean(
    options.pulseOnly === true ||
    options.tracking_mode === 'pulse_only' ||
    options.sweepMode === 'metrics_only'
  );

  const formattedCookie = await resolveCompetitorSyncCookie(sql, cookie, options);
  const rawSyncWid = options.workspaceId ?? options.workspace_id ?? null;
  const parsedSyncWid = Number.isInteger(Number(rawSyncWid)) && Number(rawSyncWid) > 0 ? Number(rawSyncWid) : null;

  const fetchUserFn = typeof options.fetchUserResource === 'function' ? options.fetchUserResource : fetchUserResource;
  const res = await fetchUserFn(cleanUsername, formattedCookie);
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

  const rawReach = Number(res.monthly_reach ?? res.total_audience ?? 0);
  const rawViews = Number(res.profile_views ?? res.monthly_views ?? 0);

  if (!existingProfile?.id) {
    const classified = classifyFetchedCreatorProfile(res, cleanUsername);
    if (classified.classification === 'personal') {
      await upsertCreatorNonBusinessCacheBatch(sql, [classified]);
      return {
        pruned: true,
        deleted: true,
        unlinked_only: false,
        is_personal_account: true,
        classification: 'personal',
        username: cleanUsername,
        monthly_reach: rawReach,
        profile_views: rawViews,
        reason: 'PERSONAL_ACCOUNT_NOT_ELIGIBLE'
      };
    }
    if (classified.classification === 'dead_shell') {
      await upsertCreatorNonBusinessCacheBatch(sql, [classified]);
      return pruneOrReportDeadCreator(sql, {
        existingId: null,
        username: cleanUsername,
        workspaceId: parsedSyncWid,
        deadReason: 'inactive',
        monthlyReach: rawReach,
        profileViews: rawViews
      });
    }
  }

  // Single-strike dead-account gate for live (0,0)/(1,1) shells: protects watchlisted & removed_404 rows.
  if (isDeadZeroOrOneCreator({ monthly_reach: rawReach, profile_views: rawViews, is_synced: true })) {
    return pruneOrReportDeadCreator(sql, {
      existingId: existingProfile?.id || null,
      username: cleanUsername,
      workspaceId: parsedSyncWid,
      deadReason: 'inactive',
      monthlyReach: rawReach,
      profileViews: rawViews
    });
  }

  const { prior24h, baseline7d } = await loadCompetitorHistoryBaselines(sql, existingProfile?.id || null);
  const {
    avatarUrl, displayName, decodedBio, decodedWebsite,
    monthlyReach, profileViews, totalPins, totalBoards, followers, following,
    deltaReach24h, deltaViews24h, deltaPins24h, deltaBoards24h,
    reachDelta7d, viewsDelta7d, pinsDelta7d, boardsDelta7d,
    metaUpdate, activityStatus
  } = computeCompetitorProfileMetrics({
    res,
    rawReach,
    rawViews,
    existingProfile,
    cleanUsername,
    prior24h,
    baseline7d
  });

  const forceRefresh = Boolean(options.forceRefresh || options.force_refresh || options.force);
  const [updated] = await sql`
    WITH upserted AS (
      INSERT INTO competitor_profiles (
        username, display_name, avatar_url, bio, website_url,
        monthly_reach, delta_reach_24h, reach_delta_7d,
        profile_views, delta_views_24h, views_delta_7d,
        total_pins, delta_pins_24h, pins_delta_7d,
        total_boards, delta_boards_24h, boards_delta_7d,
        follower_count, following_count, activity_status,
        last_synced_at, metadata, created_at, updated_at
      ) VALUES (
        ${cleanUsername}, ${displayName}, ${avatarUrl}, ${decodedBio}, ${decodedWebsite},
        ${monthlyReach}, ${deltaReach24h}, ${reachDelta7d},
        ${profileViews}, ${deltaViews24h}, ${viewsDelta7d},
        ${totalPins}, ${deltaPins24h}, ${pinsDelta7d},
        ${totalBoards}, ${deltaBoards24h}, ${boardsDelta7d},
        ${followers}, ${following}, ${activityStatus},
        NOW(), ${jsonbParam(sql, metaUpdate)}, NOW(), NOW()
      )
      ON CONFLICT (username) DO UPDATE SET
        display_name = EXCLUDED.display_name,
        avatar_url = COALESCE(EXCLUDED.avatar_url, competitor_profiles.avatar_url),
        bio = COALESCE(EXCLUDED.bio, competitor_profiles.bio),
        website_url = COALESCE(EXCLUDED.website_url, competitor_profiles.website_url),
        monthly_reach = CASE
          WHEN EXCLUDED.monthly_reach = ${PINTEREST_CEILING_VALUE} AND competitor_profiles.monthly_reach > ${PINTEREST_CEILING_VALUE} THEN competitor_profiles.monthly_reach
          WHEN EXCLUDED.monthly_reach > 0 THEN EXCLUDED.monthly_reach
          ELSE competitor_profiles.monthly_reach
        END,
        delta_reach_24h = EXCLUDED.delta_reach_24h,
        reach_delta_7d = EXCLUDED.reach_delta_7d,
        profile_views = CASE
          WHEN EXCLUDED.profile_views = ${PINTEREST_CEILING_VALUE} AND competitor_profiles.profile_views > ${PINTEREST_CEILING_VALUE} THEN competitor_profiles.profile_views
          WHEN EXCLUDED.profile_views > 0 THEN EXCLUDED.profile_views
          ELSE competitor_profiles.profile_views
        END,
        delta_views_24h = EXCLUDED.delta_views_24h,
        views_delta_7d = EXCLUDED.views_delta_7d,
        total_pins = CASE WHEN EXCLUDED.total_pins > 0 THEN EXCLUDED.total_pins ELSE competitor_profiles.total_pins END,
        delta_pins_24h = EXCLUDED.delta_pins_24h,
        pins_delta_7d = EXCLUDED.pins_delta_7d,
        total_boards = CASE WHEN EXCLUDED.total_boards > 0 THEN EXCLUDED.total_boards ELSE competitor_profiles.total_boards END,
        delta_boards_24h = EXCLUDED.delta_boards_24h,
        boards_delta_7d = EXCLUDED.boards_delta_7d,
        follower_count = CASE WHEN EXCLUDED.follower_count > 0 THEN EXCLUDED.follower_count ELSE competitor_profiles.follower_count END,
        following_count = CASE WHEN EXCLUDED.following_count > 0 THEN EXCLUDED.following_count ELSE competitor_profiles.following_count END,
        activity_status = ${activityStatus},
        metadata = ((CASE WHEN jsonb_typeof(competitor_profiles.metadata) = 'object' THEN competitor_profiles.metadata ELSE '{}'::jsonb END) - 'profile_pulse_only') || ${jsonbParam(sql, metaUpdate)},
        last_synced_at = NOW(),
        updated_at = NOW()
      WHERE ${forceRefresh} = TRUE
        OR competitor_profiles.last_synced_at IS NULL
        OR competitor_profiles.last_synced_at <= NOW() - INTERVAL '15 minutes'
        OR EXCLUDED.display_name IS DISTINCT FROM competitor_profiles.display_name
        OR COALESCE(EXCLUDED.avatar_url, competitor_profiles.avatar_url) IS DISTINCT FROM competitor_profiles.avatar_url
        OR COALESCE(EXCLUDED.bio, competitor_profiles.bio) IS DISTINCT FROM competitor_profiles.bio
        OR COALESCE(EXCLUDED.website_url, competitor_profiles.website_url) IS DISTINCT FROM competitor_profiles.website_url
        OR (CASE
          WHEN EXCLUDED.monthly_reach = ${PINTEREST_CEILING_VALUE} AND competitor_profiles.monthly_reach > ${PINTEREST_CEILING_VALUE} THEN competitor_profiles.monthly_reach
          WHEN EXCLUDED.monthly_reach > 0 THEN EXCLUDED.monthly_reach
          ELSE competitor_profiles.monthly_reach
        END) IS DISTINCT FROM competitor_profiles.monthly_reach
        OR EXCLUDED.delta_reach_24h IS DISTINCT FROM competitor_profiles.delta_reach_24h
        OR EXCLUDED.reach_delta_7d IS DISTINCT FROM competitor_profiles.reach_delta_7d
        OR (CASE
          WHEN EXCLUDED.profile_views = ${PINTEREST_CEILING_VALUE} AND competitor_profiles.profile_views > ${PINTEREST_CEILING_VALUE} THEN competitor_profiles.profile_views
          WHEN EXCLUDED.profile_views > 0 THEN EXCLUDED.profile_views
          ELSE competitor_profiles.profile_views
        END) IS DISTINCT FROM competitor_profiles.profile_views
        OR EXCLUDED.delta_views_24h IS DISTINCT FROM competitor_profiles.delta_views_24h
        OR EXCLUDED.views_delta_7d IS DISTINCT FROM competitor_profiles.views_delta_7d
        OR (CASE WHEN EXCLUDED.total_pins > 0 THEN EXCLUDED.total_pins ELSE competitor_profiles.total_pins END) IS DISTINCT FROM competitor_profiles.total_pins
        OR EXCLUDED.delta_pins_24h IS DISTINCT FROM competitor_profiles.delta_pins_24h
        OR EXCLUDED.pins_delta_7d IS DISTINCT FROM competitor_profiles.pins_delta_7d
        OR (CASE WHEN EXCLUDED.total_boards > 0 THEN EXCLUDED.total_boards ELSE competitor_profiles.total_boards END) IS DISTINCT FROM competitor_profiles.total_boards
        OR EXCLUDED.delta_boards_24h IS DISTINCT FROM competitor_profiles.delta_boards_24h
        OR EXCLUDED.boards_delta_7d IS DISTINCT FROM competitor_profiles.boards_delta_7d
        OR (CASE WHEN EXCLUDED.follower_count > 0 THEN EXCLUDED.follower_count ELSE competitor_profiles.follower_count END) IS DISTINCT FROM competitor_profiles.follower_count
        OR (CASE WHEN EXCLUDED.following_count > 0 THEN EXCLUDED.following_count ELSE competitor_profiles.following_count END) IS DISTINCT FROM competitor_profiles.following_count
        OR ${activityStatus} IS DISTINCT FROM competitor_profiles.activity_status
        OR (((CASE WHEN jsonb_typeof(competitor_profiles.metadata) = 'object' THEN competitor_profiles.metadata ELSE '{}'::jsonb END) - 'profile_pulse_only') || ${jsonbParam(sql, metaUpdate)}) IS DISTINCT FROM competitor_profiles.metadata
      RETURNING
        id, username, display_name, avatar_url, bio, website_url,
        monthly_reach, reach_delta_7d, delta_reach_24h,
        profile_views, views_delta_7d, delta_views_24h,
        follower_count, following_count,
        total_pins, pins_delta_7d, delta_pins_24h,
        total_boards, boards_delta_7d, delta_boards_24h,
        activity_status,
        metadata,
        last_synced_at, created_at, updated_at
    )
    SELECT * FROM upserted
    UNION ALL
    SELECT
      cp.id, cp.username, cp.display_name, cp.avatar_url, cp.bio, cp.website_url,
      cp.monthly_reach, cp.reach_delta_7d, cp.delta_reach_24h,
      cp.profile_views, cp.views_delta_7d, cp.delta_views_24h,
      cp.follower_count, cp.following_count,
      cp.total_pins, cp.pins_delta_7d, cp.delta_pins_24h,
      cp.total_boards, cp.boards_delta_7d, cp.delta_boards_24h,
      cp.activity_status,
      cp.metadata,
      cp.last_synced_at, cp.created_at, cp.updated_at
    FROM competitor_profiles cp
    WHERE LOWER(cp.username) = LOWER(${cleanUsername})
      AND NOT EXISTS (SELECT 1 FROM upserted);
  `;

  if (updated) {
    await deleteCreatorNonBusinessCacheBatch(sql, [cleanUsername]);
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
        reachDelta7d,
        deltaViews24h,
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
