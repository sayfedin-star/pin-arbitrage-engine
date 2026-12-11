/**
 * src/modules/creators/competitors-profile-sync.mjs
 *
 * Layer 1 helper for tracking and live-syncing creator profiles with an immediate
 * zero-tolerance (0, 0) & (1, 1) dead-account Ingest Gate and HTML entity decoding.
 */

import { formatPinterestCookie } from '../../utils.mjs';
import {
  fetchUserResource,
  PINTEREST_CEILING_VALUE,
  normalizeCeilingMetric,
  sanitizeCeilingDelta
} from '../../core/pinterest/index.mjs';
import {
  decodeHtmlEntities,
  normalizePinterestUsername,
  isDeadZeroOrOneCreator
} from '../../domain/normalizers.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { DEFAULT_WORKSPACE_ID, resolveActivePinterestCookie } from '../workspaces/context.mjs';
import { validateNonEmptyDecryptedCookie } from '../workspaces/auth-session-guard.mjs';
import { jsonbParam } from '../../db/client.mjs';
import { decodeOptionalUrl } from './creator-detail-helpers.mjs';
import {
  enrollCreatorWorkspaceLink,
  pruneDeadZeroOneCreators,
  sanitizeCreatorProfileWire
} from './competitors-seeds-and-admin.mjs';
import { persistCompetitorSyncArtifacts } from './competitors-sync-persist.mjs';
import { syncCompetitorBoardsMetadata } from './boards-metadata-sync.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';

function sanitizeOptionalImageUrl(raw) {
  if (!raw || typeof raw !== 'string') return null;
  return sanitizeHttpUrl(raw, { allowRelative: false }) || null;
}

async function pruneOrReportDeadCreator(sql, { existingId, username, workspaceId, deadReason, monthlyReach = 0, profileViews = 0 }) {
  const reasonCode = deadReason === 'not_found' ? 'USER_NOT_FOUND_404' : 'DEAD_ZERO_OR_ONE_CREATOR';
  if (existingId) {
    const pruneRes = await pruneDeadZeroOneCreators(sql, {
      competitorIds: [existingId],
      includeUnsynced: true,
      confirmedDead: true,
      deadReason,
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
      ...(deadReason === 'not_found' ? { status: 404 } : {}),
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
    ...(deadReason === 'not_found' ? { status: 404 } : {}),
    reason: reasonCode
  };
}

/**
 * Track a new creator handle.
 * When live telemetry is fetched (or provided alongside `is_synced: true`), enforces
 * the immediate (0, 0) / (1, 1) dead-account Ingest Gate and never inserts dead rows.
 */
export async function trackCompetitor(
  sql,
  {
    username, display_name, is_active = undefined, auto_archive_winning = undefined,
    tracking_mode = null, sweep_mode = null, monthly_reach = null, profile_views = null,
    is_synced = false, fetchLive = false, workspaceId = null, folderId = null,
    addToWatchlist = undefined, add_to_watchlist = undefined
  } = {}
) {
  const cleanUsername = normalizePinterestUsername(username);
  if (!cleanUsername) throw new Error('Username is required.');
  if (cleanUsername.startsWith('__system_')) throw new Error('Reserved system profile.');

  let evaluatedReach = monthly_reach, evaluatedViews = profile_views, liveNotFound = false;
  let hasSyncedTelemetry = Boolean(is_synced) && evaluatedReach != null && evaluatedViews != null;

  if (fetchLive) {
    const res = await fetchUserResource(cleanUsername, '');
    if (res?.ok) {
      evaluatedReach = Number(res.monthly_reach ?? res.total_audience ?? 0);
      evaluatedViews = Number(res.profile_views ?? res.monthly_views ?? 0);
      hasSyncedTelemetry = true;
      if (!display_name && res.display_name) display_name = res.display_name;
    } else if (res?.notFound === true || res?.status === 404) {
      liveNotFound = true;
    }
  }

  const parsedTrackWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;
  if (liveNotFound || (hasSyncedTelemetry && isDeadZeroOrOneCreator({ monthly_reach: evaluatedReach, profile_views: evaluatedViews, is_synced: true }))) {
    const [existing] = await sql`SELECT id FROM competitor_profiles WHERE LOWER(username) = ${cleanUsername} LIMIT 1;`;
    return pruneOrReportDeadCreator(sql, {
      existingId: existing?.id || null,
      username: cleanUsername,
      workspaceId: parsedTrackWid,
      deadReason: liveNotFound ? 'not_found' : 'inactive',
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

  const [row] = await sql`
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
    RETURNING *;
  `;

  if (Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 && row?.id) {
    const resolvedAddToWatchlist = addToWatchlist !== undefined
      ? Boolean(addToWatchlist)
      : (add_to_watchlist !== undefined ? Boolean(add_to_watchlist) : true);
    await enrollCreatorWorkspaceLink(sql, {
      workspaceId: Number(workspaceId),
      folderId,
      username: cleanUsername,
      competitorId: Number(row.id),
      sweepMode: requestedMode,
      addToWatchlist: resolvedAddToWatchlist
    });
  }
  return row ? { ...sanitizeCreatorProfileWire(row, { skipDisplayNameDecode: Boolean(explicitDisplayName) }), is_active: is_active !== false } : row;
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
           metadata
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
  const formattedCookie = resolvedCookie ? formatPinterestCookie(resolvedCookie) : '';
  const rawSyncWid = options.workspaceId ?? options.workspace_id ?? null;
  const parsedSyncWid = Number.isInteger(Number(rawSyncWid)) && Number(rawSyncWid) > 0 ? Number(rawSyncWid) : null;

  const fetchUserFn = typeof options.fetchUserResource === 'function' ? options.fetchUserResource : fetchUserResource;
  const res = await fetchUserFn(cleanUsername, formattedCookie);
  if (!res.ok) {
    if (res.notFound === true || res.status === 404) {
      if (existingProfile?.id) {
        return pruneOrReportDeadCreator(sql, {
          existingId: existingProfile.id,
          username: cleanUsername,
          workspaceId: parsedSyncWid,
          deadReason: 'not_found'
        });
      }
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

  // Single-strike dead-account gate: protects ONLY explicit user-watchlisted creators.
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

  const rawPins = Number(res.total_pins ?? res.pin_count ?? 0);
  const rawBoards = Number(res.total_boards ?? res.board_count ?? 0);
  const rawFollowers = Number(res.follower_count ?? 0);
  const rawFollowing = Number(res.following_count ?? 0);
  const avatarUrl = sanitizeOptionalImageUrl(res.avatar_url) || sanitizeOptionalImageUrl(existingProfile?.avatar_url);
  const displayName = decodeHtmlEntities(res.display_name || existingProfile?.display_name || cleanUsername);
  const decodedBio = res.bio != null ? decodeHtmlEntities(res.bio) : (existingProfile?.bio ? decodeHtmlEntities(existingProfile.bio) : null);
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

  let prior24h = null;
  let baseline7d = null;
  if (existingProfile?.id) {
    const [historyRow] = await sql`
      WITH p24 AS (
        SELECT monthly_reach, profile_views, total_pins, total_boards, recorded_date
        FROM competitor_history_snapshots
        WHERE competitor_id = ${existingProfile.id} AND recorded_date < (NOW() AT TIME ZONE 'UTC')::date
        ORDER BY recorded_date DESC LIMIT 1
      ),
      b7d AS (
        SELECT monthly_reach, profile_views, total_pins, total_boards, recorded_date
        FROM competitor_history_snapshots
        WHERE competitor_id = ${existingProfile.id} AND recorded_date <= ((NOW() AT TIME ZONE 'UTC')::date - INTERVAL '6 days')::date
        ORDER BY recorded_date DESC LIMIT 1
      ),
      earliest AS (
        SELECT monthly_reach, profile_views, total_pins, total_boards, recorded_date
        FROM competitor_history_snapshots
        WHERE competitor_id = ${existingProfile.id} AND recorded_date < (NOW() AT TIME ZONE 'UTC')::date
        ORDER BY recorded_date ASC LIMIT 1
      )
      SELECT (SELECT row_to_json(p24) FROM p24) AS prior_24h,
             COALESCE((SELECT row_to_json(b7d) FROM b7d), (SELECT row_to_json(earliest) FROM earliest)) AS baseline_7d;
    `;
    prior24h = historyRow?.prior_24h || null;
    baseline7d = historyRow?.baseline_7d || null;
  }

  const priorReach = Number(prior24h?.monthly_reach || 0), priorViews = Number(prior24h?.profile_views || 0);
  const baselineReach = Number(baseline7d?.monthly_reach || 0), baselineViews = Number(baseline7d?.profile_views || 0);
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
  for (const k of ['account_created_at', 'last_pin_save_time', 'pinterest_id', 'group_board_count', 'domain_verified', 'is_verified_merchant', 'has_catalog', 'video_pin_count', 'story_pin_count']) {
    if (res[k] !== undefined && res[k] !== null && res[k] !== '') metaUpdate[k] = res[k];
  }

  let activityStatus = 'just now';
  if (res.last_pin_save_time) {
    const diffMs = Date.now() - new Date(res.last_pin_save_time).getTime();
    if (!isNaN(diffMs) && diffMs > 0) {
      const diffHours = Math.floor(diffMs / (1000 * 60 * 60));
      const diffDays = Math.floor(diffHours / 24);
      activityStatus = diffDays >= 1 ? `${diffDays}d ago` : (diffHours >= 1 ? `${diffHours}h ago` : 'just now');
    }
  }

  const [updated] = await sql`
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
    RETURNING
      id, username, display_name, avatar_url, bio, website_url,
      monthly_reach, reach_delta_7d, delta_reach_24h,
      profile_views, views_delta_7d, delta_views_24h,
      follower_count, following_count,
      total_pins, pins_delta_7d, delta_pins_24h,
      total_boards, boards_delta_7d, delta_boards_24h,
      activity_status,
      last_synced_at, created_at, updated_at;
  `;

  if (updated) {
    await persistCompetitorSyncArtifacts(sql, {
      updated,
      isPulseOnly,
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
