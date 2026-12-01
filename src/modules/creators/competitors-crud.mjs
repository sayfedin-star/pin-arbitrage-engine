/**
 * Competitors CRUD, Profile Sync, Rules & Seeds Service
 * Split from src/modules/creators/service.mjs (Layer 1 — Zero internal creator-module deps)
 */

import { formatPinterestCookie, escapeSqlWildcards } from '../../utils.mjs';
import {
  fetchUserResource,
  PINTEREST_CEILING_VALUE,
  normalizeCeilingMetric,
  sanitizeCeilingDelta,
  sanitizeStoredCeilingDelta
} from '../../core/pinterest/index.mjs';
import {
  STANDARD_QUALIFICATION_DEFAULTS,
  DEFAULT_QUALIFICATION_RULES,
  normalizePinterestUsername,
  isDeadZeroOrOneCreator,
  resolveQualificationRules
} from '../../domain/normalizers.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  parsePositiveWorkspaceId,
  resolveActivePinterestCookie
} from '../workspaces/context.mjs';
import { jsonbParam, runInTx } from '../../db/client.mjs';
import { pruneOrphanCandidateGraphNodes } from '../related-pins/graph-writer.mjs';

export { sanitizeStoredCeilingDelta };

function resolveCreatorWorkspaceId(optionsOrWid) {
  const raw = (optionsOrWid && typeof optionsOrWid === 'object')
    ? (optionsOrWid.workspaceId ?? optionsOrWid.workspace_id)
    : optionsOrWid;
  return parsePositiveWorkspaceId(raw) || DEFAULT_WORKSPACE_ID;
}

/**
 * Atomically and permanently purges synced non-own/non-system competitor profiles
 * matching (monthly_reach = 0 AND profile_views = 0) OR (monthly_reach = 1 AND profile_views = 1),
 * cascading all child tables and cleaning matching creator workspace_watchlist rows.
 */
export async function pruneDeadZeroOneCreators(sql, { competitorIds = null, requireMultiStrike = true } = {}) {
  if (!sql) return { deleted_count: 0, deleted_ids: [], deleted_usernames: [], deleted_watchlist_count: 0 };

  const scopedIds = Array.isArray(competitorIds)
    ? [...new Set(competitorIds.map(Number).filter((id) => Number.isInteger(id) && id > 0))]
    : null;
  if (Array.isArray(competitorIds) && scopedIds.length === 0) {
    return { deleted_count: 0, deleted_ids: [], deleted_usernames: [], deleted_watchlist_count: 0 };
  }

  const runInTx = async (fn) => (typeof sql?.begin === 'function' ? sql.begin(fn) : fn(sql));
  let deletedRows = [];
  let deletedWatchlistCount = 0;
  const minStrikes = requireMultiStrike ? 2 : 0;

  await runInTx(async (tx) => {
    const doomedRows = scopedIds
      ? await tx`
          SELECT id, username
          FROM competitor_profiles
          WHERE id = ANY(${scopedIds}::int[])
            AND last_synced_at IS NOT NULL
            AND COALESCE(account_type, 'competitor') NOT IN ('own', 'my_account', 'system')
            AND COALESCE(NULLIF(metadata->>'dead_zero_one_strikes', '')::int, 0) >= ${minStrikes}
            AND (
              (COALESCE(monthly_reach, 0) = 0 AND COALESCE(profile_views, 0) = 0)
              OR (COALESCE(monthly_reach, 0) = 1 AND COALESCE(profile_views, 0) = 1)
            );
        `
      : await tx`
          SELECT id, username
          FROM competitor_profiles
          WHERE last_synced_at IS NOT NULL
            AND COALESCE(account_type, 'competitor') NOT IN ('own', 'my_account', 'system')
            AND COALESCE(NULLIF(metadata->>'dead_zero_one_strikes', '')::int, 0) >= ${minStrikes}
            AND (
              (COALESCE(monthly_reach, 0) = 0 AND COALESCE(profile_views, 0) = 0)
              OR (COALESCE(monthly_reach, 0) = 1 AND COALESCE(profile_views, 0) = 1)
            );
        `;

    if (!Array.isArray(doomedRows) || doomedRows.length === 0) {
      return;
    }

    const idsToDelete = doomedRows.map((r) => Number(r.id)).filter((id) => Number.isInteger(id) && id > 0);
    const usernamesToDelete = [...new Set(
      doomedRows.map((r) => normalizePinterestUsername(r.username)).filter(Boolean)
    )];

    if (idsToDelete.length > 0) {
      const deletedSeeds = await tx`
        DELETE FROM competitor_seed_pins
        WHERE competitor_id = ANY(${idsToDelete}::int[])
        RETURNING pin_id;
      `;
      if (Array.isArray(deletedSeeds) && deletedSeeds.length > 0) {
        await pruneOrphanCandidateGraphNodes(tx, deletedSeeds.map((r) => r.pin_id));
      }

      await tx`
        UPDATE newborn_rookie_accounts
        SET promoted_competitor_id = NULL, updated_at = NOW()
        WHERE promoted_competitor_id = ANY(${idsToDelete}::int[]);
      `;

      if (usernamesToDelete.length > 0) {
        const wwDeleted = await tx`
          DELETE FROM workspace_watchlist
          WHERE entity_type = 'creator'
            AND LOWER(LTRIM(BTRIM(entity_key), '@')) = ANY(${usernamesToDelete}::text[])
          RETURNING id;
        `;
        deletedWatchlistCount = Array.isArray(wwDeleted) ? wwDeleted.length : 0;
      }

      deletedRows = await tx`
        DELETE FROM competitor_profiles
        WHERE id = ANY(${idsToDelete}::int[])
        RETURNING id, username;
      `;
    }
  });

  return {
    deleted_count: Array.isArray(deletedRows) ? deletedRows.length : 0,
    deleted_ids: (Array.isArray(deletedRows) ? deletedRows : []).map((r) => Number(r.id)),
    deleted_usernames: (Array.isArray(deletedRows) ? deletedRows : [])
      .map((r) => normalizePinterestUsername(r.username))
      .filter(Boolean),
    deleted_watchlist_count: deletedWatchlistCount
  };
}


/**
 * Format large numbers with commas or abbreviation (e.g. 10.5M, 42.8K)
 */
export function formatMetric(num, abbrev = false) {
  if (num === null || num === undefined) return '0';
  const val = Number(num);
  if (isNaN(val)) return '0';
  if (abbrev) {
    if (val >= 1000000) return (val / 1000000).toFixed(1) + 'M';
    if (val >= 1000) return (val / 1000).toFixed(1) + 'K';
    return String(val);
  }
  return val.toLocaleString();
}


/**
 * Get aggregated KPIs across tracked competitor profiles (workspace-scoped when workspaceId is provided).
 */
export async function getCompetitorsOverview(sql, options = {}) {
  const rawWid = (options && typeof options === 'object') ? (options.workspaceId ?? options.workspace_id) : options;
  const wid = Number.isInteger(Number(rawWid)) && Number(rawWid) > 0 ? Number(rawWid) : null;
  try {
    const totalsRes = wid !== null
      ? await sql`
          SELECT
            COUNT(*)::int AS total_profiles,
            COUNT(CASE WHEN cp.is_active = TRUE THEN 1 END)::int AS active_count,
            COUNT(CASE WHEN cp.is_active = FALSE THEN 1 END)::int AS paused_count,
            COUNT(CASE WHEN cp.account_type = 'competitor' THEN 1 END)::int AS competitor_count,
            COUNT(CASE WHEN cp.account_type = 'own' THEN 1 END)::int AS own_count,
            COALESCE(SUM(cp.monthly_reach), 0)::bigint AS total_audience,
            COALESCE(SUM(cp.profile_views), 0)::bigint AS total_impressions,
            COALESCE(SUM(cp.monthly_reach), 0)::bigint AS combined_reach,
            COALESCE(SUM(cp.total_pins), 0)::bigint AS total_pins_tracked
          FROM competitor_profiles cp
          WHERE COALESCE(cp.account_type, 'competitor') <> 'system'
            AND (
              EXISTS (
                SELECT 1
                FROM folder_competitor_items fci
                JOIN keyword_folders kf ON kf.id = fci.folder_id
                WHERE fci.competitor_id = cp.id AND kf.workspace_id = ${wid}
              )
              OR EXISTS (
                SELECT 1
                FROM workspace_watchlist ww
                WHERE ww.workspace_id = ${wid}
                  AND ww.entity_type = 'creator'
                  AND LOWER(ww.entity_key) = LOWER(cp.username)
              )
            );
        `
      : await sql`
          SELECT
            COUNT(*)::int AS total_profiles,
            COUNT(CASE WHEN is_active = TRUE THEN 1 END)::int AS active_count,
            COUNT(CASE WHEN is_active = FALSE THEN 1 END)::int AS paused_count,
            COUNT(CASE WHEN account_type = 'competitor' THEN 1 END)::int AS competitor_count,
            COUNT(CASE WHEN account_type = 'own' THEN 1 END)::int AS own_count,
            -- [INVARIANT: PINTEREST-BUSINESS-ANALYTICS-PARITY]
            -- Align metrics with official Pinterest analytics: monthly_reach -> Total audience, profile_views -> Impressions
            COALESCE(SUM(monthly_reach), 0)::bigint AS total_audience,
            COALESCE(SUM(profile_views), 0)::bigint AS total_impressions,
            COALESCE(SUM(monthly_reach), 0)::bigint AS combined_reach,
            COALESCE(SUM(total_pins), 0)::bigint AS total_pins_tracked
          FROM competitor_profiles
          WHERE COALESCE(account_type, 'competitor') <> 'system';
        `;
    const totals = totalsRes?.[0] || {};

    const topProfileRes = wid !== null
      ? await sql`
          SELECT cp.username, cp.monthly_reach
          FROM competitor_profiles cp
          WHERE cp.monthly_reach > 0
            AND COALESCE(cp.account_type, 'competitor') <> 'system'
            AND (
              EXISTS (
                SELECT 1
                FROM folder_competitor_items fci
                JOIN keyword_folders kf ON kf.id = fci.folder_id
                WHERE fci.competitor_id = cp.id AND kf.workspace_id = ${wid}
              )
              OR EXISTS (
                SELECT 1
                FROM workspace_watchlist ww
                WHERE ww.workspace_id = ${wid}
                  AND ww.entity_type = 'creator'
                  AND LOWER(ww.entity_key) = LOWER(cp.username)
              )
            )
          ORDER BY cp.monthly_reach DESC
          LIMIT 1;
        `
      : await sql`
          SELECT username, monthly_reach
          FROM competitor_profiles
          WHERE monthly_reach > 0
            AND COALESCE(account_type, 'competitor') <> 'system'
          ORDER BY monthly_reach DESC
          LIMIT 1;
        `;
    const topProfile = topProfileRes?.[0] || null;

    const totalProfiles = Number(totals.total_profiles ?? totals.tracked_profiles ?? 0);
    return {
      tracked_profiles: totalProfiles,
      total_scoped_creators: totalProfiles,
      active_count: totals.active_count || 0,
      paused_count: totals.paused_count || 0,
      competitor_count: totals.competitor_count || 0,
      own_count: totals.own_count || 0,
      total_audience: Number(totals.total_audience || 0),
      total_impressions: Number(totals.total_impressions || 0),
      combined_reach: Number(totals.combined_reach || totals.total_audience || 0),
      pins_tracked: Number(totals.total_pins_tracked ?? totals.pins_tracked ?? 0),
      top_competitor: topProfile ? {
        handle: `@${topProfile.username}`,
        reach: formatMetric(topProfile.monthly_reach, true)
      } : null
    };
  } catch (err) {
    console.warn('[getCompetitorsOverview] Query failed:', err.message);
    throw err;
  }
}


/**
 * List tracked profiles with reach/view deltas and board stats
 */
export async function listCompetitors(sql, { account_type = 'all', search = '', limit = 1000, offset = 0 } = {}) {
  try {
    let query;
    const lim = Math.max(1, Math.min(isNaN(Number(limit)) ? 1000 : Number(limit), 5000));
    const off = Math.max(0, isNaN(Number(offset)) ? 0 : Number(offset));
    const cleanSearch = (search && typeof search === 'string' && search.trim()) ? escapeSqlWildcards(search.toLowerCase().replace('@', '').trim()) : null;
    const searchPattern = cleanSearch ? `%${cleanSearch}%` : null;

    if (account_type && account_type !== 'all') {
      if (searchPattern) {
        query = await sql`
          SELECT
            id, username, display_name, avatar_url, website_url,
            account_type, is_active, tracking_mode, source_folder_id, custom_label,
            monthly_reach, delta_reach_24h, reach_delta_7d,
            profile_views, delta_views_24h, views_delta_7d,
            total_pins, delta_pins_24h, pins_delta_7d,
            total_boards, delta_boards_24h, boards_delta_7d,
            follower_count, activity_status, last_synced_at, updated_at, created_at
          FROM competitor_profiles
          WHERE COALESCE(account_type, 'competitor') <> 'system'
            AND account_type = ${account_type}
            AND (LOWER(username) LIKE ${searchPattern} ESCAPE '\\' OR LOWER(COALESCE(display_name, '')) LIKE ${searchPattern} ESCAPE '\\')
          ORDER BY monthly_reach DESC
          LIMIT ${lim} OFFSET ${off};
        `;
      } else {
        query = await sql`
          SELECT
            id, username, display_name, avatar_url, website_url,
            account_type, is_active, tracking_mode, source_folder_id, custom_label,
            monthly_reach, delta_reach_24h, reach_delta_7d,
            profile_views, delta_views_24h, views_delta_7d,
            total_pins, delta_pins_24h, pins_delta_7d,
            total_boards, delta_boards_24h, boards_delta_7d,
            follower_count, activity_status, last_synced_at, updated_at, created_at
          FROM competitor_profiles
          WHERE COALESCE(account_type, 'competitor') <> 'system'
            AND account_type = ${account_type}
          ORDER BY monthly_reach DESC
          LIMIT ${lim} OFFSET ${off};
        `;
      }
    } else {
      if (searchPattern) {
        query = await sql`
          SELECT
            id, username, display_name, avatar_url, website_url,
            account_type, is_active, tracking_mode, source_folder_id, custom_label,
            monthly_reach, delta_reach_24h, reach_delta_7d,
            profile_views, delta_views_24h, views_delta_7d,
            total_pins, delta_pins_24h, pins_delta_7d,
            total_boards, delta_boards_24h, boards_delta_7d,
            follower_count, activity_status, last_synced_at, updated_at, created_at
          FROM competitor_profiles
          WHERE COALESCE(account_type, 'competitor') <> 'system'
            AND (LOWER(username) LIKE ${searchPattern} ESCAPE '\\' OR LOWER(COALESCE(display_name, '')) LIKE ${searchPattern} ESCAPE '\\')
          ORDER BY monthly_reach DESC
          LIMIT ${lim} OFFSET ${off};
        `;
      } else {
        query = await sql`
          SELECT
            id, username, display_name, avatar_url, website_url,
            account_type, is_active, tracking_mode, source_folder_id, custom_label,
            monthly_reach, delta_reach_24h, reach_delta_7d,
            profile_views, delta_views_24h, views_delta_7d,
            total_pins, delta_pins_24h, pins_delta_7d,
            total_boards, delta_boards_24h, boards_delta_7d,
            follower_count, activity_status, last_synced_at, updated_at, created_at
          FROM competitor_profiles
          WHERE COALESCE(account_type, 'competitor') <> 'system'
          ORDER BY monthly_reach DESC
          LIMIT ${lim} OFFSET ${off};
        `;
      }
    }

    if (!Array.isArray(query)) return [];

    return query.map(p => {
      const mReach = Number(p.monthly_reach || 0);
      const dReach24h = sanitizeStoredCeilingDelta(mReach, p.delta_reach_24h);
      const dReach7d = sanitizeStoredCeilingDelta(mReach, p.reach_delta_7d);

      const pViews = Number(p.profile_views || 0);
      const dViews24h = sanitizeStoredCeilingDelta(pViews, p.delta_views_24h);
      const dViews7d = sanitizeStoredCeilingDelta(pViews, p.views_delta_7d);

      return {
        ...p,
        handle: `@${p.username}`,
        monthly_reach: mReach,
        delta_reach_24h: dReach24h,
        reach_delta_7d: dReach7d,
        profile_views: pViews,
        delta_views_24h: dViews24h,
        views_delta_7d: dViews7d,
        total_pins: Number(p.total_pins || 0),
        delta_pins_24h: Number(p.delta_pins_24h || 0),
        pins_delta_7d: Number(p.pins_delta_7d || 0),
        total_boards: Number(p.total_boards || 0),
        delta_boards_24h: Number(p.delta_boards_24h || 0),
        boards_delta_7d: Number(p.boards_delta_7d || 0),
        follower_count: Number(p.follower_count || 0)
      };
    });
  } catch (err) {
    console.warn('[listCompetitors] Query failed:', err.message);
    throw err;
  }
}


/**
 * Track a new competitor handle
 */
export async function trackCompetitor(sql, { username, display_name, account_type = 'competitor', is_active = true, auto_archive_winning = true, tracking_mode = null }) {
  const cleanUsername = normalizePinterestUsername(username);
  if (!cleanUsername) throw new Error('Username is required.');
  if (cleanUsername.startsWith('__system_')) throw new Error('Reserved system profile.');
  const normalizedAccountType = String(account_type || 'competitor').trim().toLowerCase();
  if (normalizedAccountType === 'system') {
    const err = new Error('Reserved account_type "system" cannot be created via trackCompetitor.');
    err.status = 400;
    throw err;
  }
  const safeAccountType = (normalizedAccountType === 'own' || normalizedAccountType === 'my_account') ? normalizedAccountType : 'competitor';

  const resolvedTrackingMode = (tracking_mode === 'pulse_only' || tracking_mode === 'full')
    ? tracking_mode
    : 'full';
  const metaPayload = {
    auto_archive_winning: auto_archive_winning !== false,
    ...(resolvedTrackingMode === 'pulse_only' ? { profile_pulse_only: true } : {})
  };

  const [row] = await sql`
    INSERT INTO competitor_profiles (
      username,
      display_name,
      account_type,
      tracking_mode,
      is_active,
      metadata,
      updated_at
    ) VALUES (
      ${cleanUsername},
      ${display_name || cleanUsername},
      ${safeAccountType},
      ${resolvedTrackingMode},
      ${is_active !== false},
      ${jsonbParam(sql, metaPayload)},
      NOW()
    )
    ON CONFLICT (username) DO UPDATE SET
      account_type = EXCLUDED.account_type,
      tracking_mode = COALESCE(NULLIF(${tracking_mode || ''}, ''), competitor_profiles.tracking_mode, EXCLUDED.tracking_mode),
      is_active = EXCLUDED.is_active,
      metadata = (CASE WHEN jsonb_typeof(competitor_profiles.metadata) = 'object' THEN competitor_profiles.metadata ELSE '{}'::jsonb END) || (CASE WHEN jsonb_typeof(EXCLUDED.metadata) = 'object' THEN EXCLUDED.metadata ELSE '{}'::jsonb END),
      updated_at = NOW()
    RETURNING *;
  `;

  return row;
}


/**
 * Resilient live crawl of a Pinterest user profile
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
    SELECT id, account_type, tracking_mode, custom_label, source_folder_id,
           avatar_url, display_name, monthly_reach, profile_views,
           total_pins, total_boards, follower_count,
           (metadata->>'profile_pulse_only')::boolean AS profile_pulse_only,
           COALESCE(NULLIF(metadata->>'dead_zero_one_strikes', '')::int, 0) AS dead_zero_one_strikes,
           metadata
    FROM competitor_profiles
    WHERE LOWER(username) = ${cleanUsername}
    LIMIT 1;
  `;

  const isPulseOnly = Boolean(
    options.pulseOnly ||
    options.tracking_mode === 'pulse_only' ||
    existingProfile?.tracking_mode === 'pulse_only' ||
    existingProfile?.profile_pulse_only === true ||
    existingProfile?.metadata?.profile_pulse_only === true
  );

  let resolvedCookie = typeof cookie === 'string' ? cookie.trim() : '';
  if (!resolvedCookie && !options.disableGlobalCookieFallback) {
    const active = await resolveActivePinterestCookie(sql, {
      workspaceId: options.workspaceId || DEFAULT_WORKSPACE_ID,
      env: options.env || null
    }).catch(() => ({ rawCookie: '' }));
    resolvedCookie = active?.rawCookie || '';
  }
  const formattedCookie = formatPinterestCookie(resolvedCookie);
  const res = await fetchUserResource(cleanUsername, formattedCookie);
  if (!res.ok) {
    if (res.status === 404) {
      throw new Error(`Competitor @${cleanUsername} does not exist or was renamed on Pinterest.`);
    } else if (res.status === 429) {
      throw new Error(`Pinterest rate limit reached (HTTP 429). Please wait a moment before syncing again.`);
    } else if (res.status === 403) {
      throw new Error(`Pinterest access denied (HTTP 403). Consider updating your PINTEREST_COOKIE in Settings.`);
    }
    throw new Error(`Pinterest API returned error for @${cleanUsername}: ${res.error || res.status}`);
  }

  const rawReach = Number(res.monthly_reach ?? res.total_audience ?? 0);
  const rawViews = Number(res.profile_views ?? res.monthly_views ?? 0);
  const rawPins = Number(res.total_pins ?? res.pin_count ?? 0);
  const rawBoards = Number(res.total_boards ?? res.board_count ?? 0);
  const rawFollowers = Number(res.follower_count ?? 0);
  const avatarUrl = res.avatar_url || existingProfile?.avatar_url || null;
  const displayName = res.display_name || existingProfile?.display_name || cleanUsername;

  // [INVARIANT: PINTEREST-10M-CEILING-GUARD & ZERO-DROP-SHIELD]
  // Never overwrite positive historical metrics with transient 0 values or unauthenticated 10,000,001 caps.
  const prevExistingReach = Number(existingProfile?.monthly_reach || 0);
  const prevExistingViews = Number(existingProfile?.profile_views || 0);
  const prevExistingPins = Number(existingProfile?.total_pins || 0);
  const prevExistingBoards = Number(existingProfile?.total_boards || 0);
  const prevExistingFollowers = Number(existingProfile?.follower_count || 0);

  let monthlyReach = normalizeCeilingMetric(rawReach, prevExistingReach);
  let profileViews = normalizeCeilingMetric(rawViews, prevExistingViews);
  const totalPins = rawPins > 0 ? Math.max(rawPins, prevExistingPins) : prevExistingPins;
  const totalBoards = rawBoards > 0 ? Math.max(rawBoards, prevExistingBoards) : prevExistingBoards;
  const followers = rawFollowers > 0 ? rawFollowers : prevExistingFollowers;

  // Multi-strike dead-creator guard: require 2 consecutive synced (0,0)/(1,1) scrapes before pruning
  const effectiveAccountType = existingProfile?.account_type || options.account_type || 'competitor';
  const isDeadZeroOne = isDeadZeroOrOneCreator({
    monthly_reach: monthlyReach,
    profile_views: profileViews,
    account_type: effectiveAccountType,
    is_synced: true
  });
  const prevDeadStrikes = Number(
    existingProfile?.dead_zero_one_strikes ??
    existingProfile?.metadata?.dead_zero_one_strikes ??
    0
  );
  const nextDeadStrikes = isDeadZeroOne
    ? (Number.isFinite(prevDeadStrikes) && prevDeadStrikes > 0 ? prevDeadStrikes + 1 : 1)
    : 0;
  if (isDeadZeroOne && (nextDeadStrikes >= 2 || options.forceImmediatePrune === true)) {
    const rawSyncWid = options?.workspaceId ?? options?.workspace_id ?? null;
    const syncWid = Number.isInteger(Number(rawSyncWid)) && Number(rawSyncWid) > 0 ? Number(rawSyncWid) : null;
    if (existingProfile?.id) {
      await deleteCompetitor(sql, existingProfile.id, syncWid !== null ? { workspaceId: syncWid } : {});
    }
    return {
      pruned: true,
      deleted: true,
      username: cleanUsername,
      monthly_reach: monthlyReach,
      profile_views: profileViews,
      strikes: nextDeadStrikes,
      reason: 'DEAD_ZERO_OR_ONE_CREATOR'
    };
  }

  // [INVARIANT: LIGHTWEIGHT-CREATOR-PULSE]
  // 1. Query prior 24h snapshot and 7d baseline in 1 single roundtrip via CTE
  let prior24h = null;
  let baseline7d = null;
  if (existingProfile?.id) {
    const [historyRow] = await sql`
      WITH p24 AS (
        SELECT monthly_reach, profile_views, total_pins, total_boards, recorded_date
        FROM competitor_history_snapshots
        WHERE competitor_id = ${existingProfile.id}
          AND recorded_date < CURRENT_DATE
        ORDER BY recorded_date DESC
        LIMIT 1
      ),
      b7d AS (
        SELECT monthly_reach, profile_views, total_pins, total_boards, recorded_date
        FROM competitor_history_snapshots
        WHERE competitor_id = ${existingProfile.id}
          AND recorded_date <= CURRENT_DATE - INTERVAL '6 days'
        ORDER BY recorded_date DESC
        LIMIT 1
      ),
      earliest AS (
        SELECT monthly_reach, profile_views, total_pins, total_boards, recorded_date
        FROM competitor_history_snapshots
        WHERE competitor_id = ${existingProfile.id}
          AND recorded_date < CURRENT_DATE
        ORDER BY recorded_date ASC
        LIMIT 1
      )
      SELECT
        (SELECT row_to_json(p24) FROM p24) AS prior_24h,
        COALESCE((SELECT row_to_json(b7d) FROM b7d), (SELECT row_to_json(earliest) FROM earliest)) AS baseline_7d;
    `;
    prior24h = historyRow?.prior_24h || null;
    baseline7d = historyRow?.baseline_7d || null;
  }

  const priorReach = Number(prior24h?.monthly_reach || 0);
  const priorViews = Number(prior24h?.profile_views || 0);
  const baselineReach = Number(baseline7d?.monthly_reach || 0);
  const baselineViews = Number(baseline7d?.profile_views || 0);

  if (rawReach === PINTEREST_CEILING_VALUE) {
    monthlyReach = normalizeCeilingMetric(rawReach, monthlyReach, priorReach, baselineReach);
  }
  if (rawViews === PINTEREST_CEILING_VALUE) {
    profileViews = normalizeCeilingMetric(rawViews, profileViews, priorViews, baselineViews);
  }

  const deltaReach24h = prior24h ? sanitizeCeilingDelta(monthlyReach, priorReach, rawReach) : 0;
  const deltaViews24h = prior24h ? sanitizeCeilingDelta(profileViews, priorViews, rawViews) : 0;
  const deltaPins24h = (prior24h && totalPins > 0) ? (totalPins - Number(prior24h.total_pins || 0)) : 0;
  const deltaBoards24h = (prior24h && totalBoards > 0) ? (totalBoards - Number(prior24h.total_boards || 0)) : 0;

  const reachDelta7d = baseline7d ? sanitizeCeilingDelta(monthlyReach, baselineReach, rawReach) : 0;
  const viewsDelta7d = baseline7d ? sanitizeCeilingDelta(profileViews, baselineViews, rawViews) : 0;
  const pinsDelta7d = (baseline7d && totalPins > 0) ? (totalPins - Number(baseline7d.total_pins || 0)) : 0;
  const boardsDelta7d = (baseline7d && totalBoards > 0) ? (totalBoards - Number(baseline7d.total_boards || 0)) : 0;

  const metaUpdate = {
    dead_zero_one_strikes: nextDeadStrikes
  };
  if (res.account_created_at) metaUpdate.account_created_at = res.account_created_at;
  if (res.last_pin_save_time) metaUpdate.last_pin_save_time = res.last_pin_save_time;
  if (res.pinterest_id) metaUpdate.pinterest_id = res.pinterest_id;
  if (res.group_board_count !== undefined) metaUpdate.group_board_count = res.group_board_count;
  if (res.domain_verified !== undefined) metaUpdate.domain_verified = res.domain_verified;
  if (res.is_verified_merchant !== undefined) metaUpdate.is_verified_merchant = res.is_verified_merchant;
  if (res.has_catalog !== undefined) metaUpdate.has_catalog = res.has_catalog;
  if (res.video_pin_count !== undefined) metaUpdate.video_pin_count = res.video_pin_count;
  if (res.story_pin_count !== undefined) metaUpdate.story_pin_count = res.story_pin_count;

  let activityStatus = 'just now';
  const lastActivityTime = res.last_pin_save_time;
  if (lastActivityTime) {
    const diffMs = Date.now() - new Date(lastActivityTime).getTime();
    if (!isNaN(diffMs) && diffMs > 0) {
      const diffHours = Math.floor(diffMs / (1000 * 60 * 60));
      const diffDays = Math.floor(diffHours / 24);
      if (diffDays >= 1) {
        activityStatus = `${diffDays}d ago`;
      } else if (diffHours >= 1) {
        activityStatus = `${diffHours}h ago`;
      } else {
        activityStatus = 'just now';
      }
    }
  }

  const effectiveTrackingMode = options.tracking_mode || (isPulseOnly ? 'pulse_only' : 'full');
  const effectiveCustomLabel = options.custom_label || existingProfile?.custom_label || '';
  const effectiveSourceFolderId = options.source_folder_id || existingProfile?.source_folder_id || null;

  // Atomic Upsert: ensures profile is created even if sync is called before tracking
  const [updated] = await sql`
    INSERT INTO competitor_profiles (
      username,
      display_name,
      avatar_url,
      monthly_reach,
      delta_reach_24h,
      reach_delta_7d,
      profile_views,
      delta_views_24h,
      views_delta_7d,
      total_pins,
      delta_pins_24h,
      pins_delta_7d,
      total_boards,
      delta_boards_24h,
      boards_delta_7d,
      follower_count,
      activity_status,
      account_type,
      tracking_mode,
      custom_label,
      source_folder_id,
      last_synced_at,
      is_active,
      metadata,
      created_at,
      updated_at
    ) VALUES (
      ${cleanUsername},
      ${displayName},
      ${avatarUrl},
      ${monthlyReach},
      ${deltaReach24h},
      ${reachDelta7d},
      ${profileViews},
      ${deltaViews24h},
      ${viewsDelta7d},
      ${totalPins},
      ${deltaPins24h},
      ${pinsDelta7d},
      ${totalBoards},
      ${deltaBoards24h},
      ${boardsDelta7d},
      ${followers},
      ${activityStatus},
      'competitor',
      ${effectiveTrackingMode},
      ${effectiveCustomLabel},
      ${effectiveSourceFolderId},
      NOW(),
      TRUE,
      ${jsonbParam(sql, metaUpdate)},
      NOW(),
      NOW()
    )
    ON CONFLICT (username) DO UPDATE SET
      display_name = EXCLUDED.display_name,
      avatar_url = COALESCE(EXCLUDED.avatar_url, competitor_profiles.avatar_url),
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
      total_pins = GREATEST(competitor_profiles.total_pins, EXCLUDED.total_pins),
      delta_pins_24h = EXCLUDED.delta_pins_24h,
      pins_delta_7d = EXCLUDED.pins_delta_7d,
      total_boards = GREATEST(competitor_profiles.total_boards, EXCLUDED.total_boards),
      delta_boards_24h = EXCLUDED.delta_boards_24h,
      boards_delta_7d = EXCLUDED.boards_delta_7d,
      follower_count = CASE WHEN EXCLUDED.follower_count > 0 THEN EXCLUDED.follower_count ELSE competitor_profiles.follower_count END,
      activity_status = ${activityStatus},
      tracking_mode = COALESCE(NULLIF(EXCLUDED.tracking_mode, ''), competitor_profiles.tracking_mode),
      custom_label = CASE WHEN competitor_profiles.custom_label IS NULL OR competitor_profiles.custom_label = '' THEN EXCLUDED.custom_label ELSE competitor_profiles.custom_label END,
      source_folder_id = COALESCE(competitor_profiles.source_folder_id, EXCLUDED.source_folder_id),
      metadata = (CASE WHEN jsonb_typeof(competitor_profiles.metadata) = 'object' THEN competitor_profiles.metadata ELSE '{}'::jsonb END) || ${jsonbParam(sql, metaUpdate)},
      last_synced_at = NOW(),
      updated_at = NOW()
    RETURNING
      id, username, display_name, avatar_url, website_url,
      monthly_reach, reach_delta_7d, delta_reach_24h,
      profile_views, views_delta_7d, delta_views_24h,
      follower_count,
      total_pins, pins_delta_7d, delta_pins_24h,
      total_boards, boards_delta_7d, delta_boards_24h,
      activity_status, account_type, tracking_mode, custom_label, source_folder_id, is_active,
      last_synced_at, created_at, updated_at,
      (metadata->>'profile_pulse_only')::boolean AS profile_pulse_only;
  `;

  // Record daily history snapshot
  if (updated) {
    let pinAgg = {
      total_saves: 0,
      total_repins: 0,
      delta_reach_24h: deltaReach24h,
      reach_delta_7d: reachDelta7d,
      delta_views_24h: deltaViews24h,
      views_delta_7d: viewsDelta7d,
      delta_pins_24h: deltaPins24h,
      pins_delta_7d: pinsDelta7d,
      delta_boards_24h: deltaBoards24h,
      boards_delta_7d: boardsDelta7d
    };

    if (!isPulseOnly) {
      try {
        const [agg] = await sql`
          SELECT COALESCE(SUM(ump.save_count), 0)::bigint AS total_saves, COALESCE(SUM(ump.repin_count), 0)::bigint AS total_repins
          FROM competitor_board_pins cbp
          JOIN universal_master_pins ump ON ump.pin_id = cbp.pin_id
          WHERE cbp.competitor_id = ${updated.id};
        `;
        if (agg) {
          pinAgg.total_saves = Number(agg.total_saves || 0);
          pinAgg.total_repins = Number(agg.total_repins || 0);
        }
      } catch (_) {}
    }

    await sql`
      INSERT INTO competitor_history_snapshots (
        competitor_id,
        monthly_reach,
        profile_views,
        follower_count,
        total_pins,
        total_boards,
        recorded_date,
        metadata
      ) VALUES (
        ${updated.id},
        ${Number(updated.monthly_reach || monthlyReach || 0)},
        ${Number(updated.profile_views || profileViews || 0)},
        ${Number(updated.follower_count || followers || 0)},
        ${Number(updated.total_pins || totalPins || 0)},
        ${Number(updated.total_boards || totalBoards || 0)},
        CURRENT_DATE,
        ${jsonbParam(sql, pinAgg)}
      )
      ON CONFLICT (competitor_id, recorded_date) DO UPDATE SET
        monthly_reach = CASE 
          WHEN EXCLUDED.monthly_reach = ${PINTEREST_CEILING_VALUE} AND competitor_history_snapshots.monthly_reach > ${PINTEREST_CEILING_VALUE} THEN competitor_history_snapshots.monthly_reach
          WHEN EXCLUDED.monthly_reach > 0 THEN EXCLUDED.monthly_reach 
          ELSE competitor_history_snapshots.monthly_reach 
        END,
        profile_views = CASE 
          WHEN EXCLUDED.profile_views = ${PINTEREST_CEILING_VALUE} AND competitor_history_snapshots.profile_views > ${PINTEREST_CEILING_VALUE} THEN competitor_history_snapshots.profile_views
          WHEN EXCLUDED.profile_views > 0 THEN EXCLUDED.profile_views 
          ELSE competitor_history_snapshots.profile_views 
        END,
        follower_count = CASE WHEN EXCLUDED.follower_count > 0 THEN EXCLUDED.follower_count ELSE competitor_history_snapshots.follower_count END,
        total_pins = GREATEST(competitor_history_snapshots.total_pins, EXCLUDED.total_pins),
        total_boards = GREATEST(competitor_history_snapshots.total_boards, EXCLUDED.total_boards),
        metadata = (CASE WHEN jsonb_typeof(competitor_history_snapshots.metadata) = 'object' THEN competitor_history_snapshots.metadata ELSE '{}'::jsonb END) || ${jsonbParam(sql, pinAgg)}
      WHERE 
        competitor_history_snapshots.monthly_reach IS DISTINCT FROM EXCLUDED.monthly_reach
        OR competitor_history_snapshots.profile_views IS DISTINCT FROM EXCLUDED.profile_views
        OR competitor_history_snapshots.follower_count IS DISTINCT FROM EXCLUDED.follower_count
        OR competitor_history_snapshots.total_pins IS DISTINCT FROM EXCLUDED.total_pins
        OR competitor_history_snapshots.total_boards IS DISTINCT FROM EXCLUDED.total_boards;
    `;

    // Atomic batch upsert for initial boards via jsonb_to_recordset (1 single roundtrip instead of N queries)
    // Strictly skipped when pulse_only is active
    if (!isPulseOnly && Array.isArray(res.initial_boards) && res.initial_boards.length > 0) {
      try {
        const boardDedupMap = new Map();
        for (const b of res.initial_boards) {
          const boardId = String(b?.board_id || '').trim();
          if (!boardId) continue;
          let parsedLastPinned = null;
          if (b.last_pinned_at) {
            const d = new Date(b.last_pinned_at);
            if (Number.isFinite(d.getTime())) parsedLastPinned = d.toISOString();
          }
          boardDedupMap.set(boardId, {
            competitor_id: updated.id,
            board_id: boardId,
            name: String(b.name || ''),
            url: String(b.url || ''),
            pin_count: Number(b.pin_count || 0),
            follower_count: Number(b.follower_count || 0),
            last_pinned_at: parsedLastPinned
          });
        }
        const boardsPayload = Array.from(boardDedupMap.values()).sort((a, b) => a.board_id.localeCompare(b.board_id));

        if (boardsPayload.length > 0) {
          await sql`
            INSERT INTO competitor_boards (
              competitor_id, board_id, name, url, pin_count, follower_count,
              last_pinned_at, updated_at
            )
            SELECT 
              r.competitor_id,
              r.board_id,
              r.name,
              r.url,
              r.pin_count,
              r.follower_count,
              r.last_pinned_at::timestamptz,
              NOW()
            FROM jsonb_to_recordset(${jsonbParam(sql, boardsPayload)}) AS r(
              competitor_id int,
              board_id text,
              name text,
              url text,
              pin_count int,
              follower_count int,
              last_pinned_at text
            )
            ON CONFLICT (competitor_id, board_id) DO UPDATE SET
              name = EXCLUDED.name,
              url = EXCLUDED.url,
              pin_count = EXCLUDED.pin_count,
              follower_count = EXCLUDED.follower_count,
              last_pinned_at = COALESCE(EXCLUDED.last_pinned_at, competitor_boards.last_pinned_at),
              updated_at = NOW()
            WHERE competitor_boards.name IS DISTINCT FROM EXCLUDED.name
               OR competitor_boards.pin_count IS DISTINCT FROM EXCLUDED.pin_count
               OR competitor_boards.follower_count IS DISTINCT FROM EXCLUDED.follower_count
               OR competitor_boards.last_pinned_at IS DISTINCT FROM EXCLUDED.last_pinned_at;
          `;
        }
      } catch (boardErr) {
        console.warn('[syncCompetitorProfile] Batch initial_boards upsert warning:', boardErr?.message || boardErr);
      }
    }
  }

  return updated;
}


/**
 * Verify that a competitor profile belongs to the specified workspace via folder_competitor_items,
 * workspace_watchlist, or source_folder_id. Returns `{ id, username, otherWorkspaceCount }` or throws 404.
 */
export async function assertCompetitorInWorkspace(sql, idOrUsername, workspaceId) {
  const wid = Number(workspaceId);
  if (!Number.isInteger(wid) || wid <= 0) {
    const err = new Error('Valid positive integer workspaceId is required');
    err.status = 400;
    throw err;
  }
  const raw = String(idOrUsername ?? '').trim().replace(/^serp_/i, '');
  const isNumeric = /^\d+$/.test(raw);
  const numId = isNumeric ? parseInt(raw, 10) : NaN;
  const cleanUser = !isNumeric ? normalizePinterestUsername(raw) : '';
  if (!numId && !cleanUser) {
    const err = new Error('Valid creator id or username is required');
    err.status = 400;
    throw err;
  }

  let profile = null;
  if (!isNaN(numId) && numId > 0) {
    const [row] = await sql`SELECT id, username, source_folder_id FROM competitor_profiles WHERE id = ${numId} LIMIT 1;`;
    profile = row || null;
  } else if (cleanUser) {
    const [row] = await sql`SELECT id, username, source_folder_id FROM competitor_profiles WHERE LOWER(username) = ${cleanUser} LIMIT 1;`;
    profile = row || null;
  }

  const targetId = profile?.id ? Number(profile.id) : (!isNaN(numId) && numId > 0 ? numId : null);
  const targetUser = cleanUser || (profile?.username ? normalizePinterestUsername(profile.username) : '');

  const rows = await sql`
    WITH creator_workspaces AS (
      SELECT DISTINCT kf.workspace_id AS wid
      FROM folder_competitor_items fci
      JOIN keyword_folders kf ON kf.id = fci.folder_id
      WHERE (${targetId}::int IS NOT NULL AND fci.competitor_id = ${targetId})
      UNION
      SELECT DISTINCT ww.workspace_id AS wid
      FROM workspace_watchlist ww
      WHERE ww.entity_type = 'creator'
        AND (${targetUser}::text <> '' AND LOWER(ww.entity_key) = ${targetUser})
      UNION
      SELECT DISTINCT kf.workspace_id AS wid
      FROM competitor_profiles cp
      JOIN keyword_folders kf ON kf.id = cp.source_folder_id
      WHERE (${targetId}::int IS NOT NULL AND cp.id = ${targetId})
    )
    SELECT
      BOOL_OR(wid = ${wid}) AS owned,
      COUNT(*) FILTER (WHERE wid <> ${wid})::int AS other_workspace_count
    FROM creator_workspaces;
  `;

  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row?.owned) {
    const err = new Error(`Creator ${targetUser || targetId} not found in current workspace`);
    err.status = 404;
    throw err;
  }

  return {
    id: targetId,
    username: targetUser,
    otherWorkspaceCount: Number(row.other_workspace_count || 0)
  };
}


/**
 * Delete a single snapshot by ID (workspace-scoped when options.workspaceId is provided)
 */
export async function deleteCompetitorSnapshot(sql, snapshotId, options = {}) {
  if (!snapshotId) throw new Error('snapshotId is required');
  const numId = parseInt(snapshotId, 10);
  const rawWid = options?.workspaceId ?? options?.workspace_id ?? null;
  const wid = Number.isInteger(Number(rawWid)) && Number(rawWid) > 0 ? Number(rawWid) : null;
  if (!isNaN(numId)) {
    if (wid !== null) {
      const [snap] = await sql`SELECT id, competitor_id FROM competitor_history_snapshots WHERE id = ${numId} LIMIT 1;`;
      if (!snap) {
        const err = new Error('Creator snapshot not found in current workspace');
        err.status = 404;
        throw err;
      }
      const ownership = await assertCompetitorInWorkspace(sql, snap.competitor_id, wid);
      if (Number(ownership?.otherWorkspaceCount || 0) > 0) {
        const err = new Error('Creator is shared across multiple workspaces; historical snapshots cannot be deleted globally.');
        err.status = 409;
        err.code = 'CREATOR_SNAPSHOT_SHARED';
        throw err;
      }
    }
    await sql`DELETE FROM competitor_history_snapshots WHERE id = ${numId};`;
  }
  return { success: true };
}


/**
 * Delete a competitor profile (workspace-scoped unlink when options.workspaceId is provided;
 * cascades global profile purge only when caller is the sole owner or when invoked internally without workspaceId).
 */
export async function deleteCompetitor(sql, idOrUsername, options = {}) {
  if (!sql) throw new Error('Database client is required');
  const raw = String(idOrUsername ?? '').trim().replace(/^serp_/i, '');
  const isNumeric = /^\d+$/.test(raw);
  const numId = isNumeric ? parseInt(raw, 10) : NaN;
  const cleanUser = !isNumeric ? normalizePinterestUsername(raw) : '';
  const rawWid = options?.workspaceId ?? options?.workspace_id ?? null;
  const wid = Number.isInteger(Number(rawWid)) && Number(rawWid) > 0 ? Number(rawWid) : null;

  let ownership = null;
  if (wid !== null) {
    ownership = await assertCompetitorInWorkspace(sql, idOrUsername, wid);
  }
  const isSoleOwner = wid === null || Number(ownership?.otherWorkspaceCount || 0) === 0;

  const runInTx = async (fn) => (typeof sql?.begin === 'function' ? sql.begin(fn) : fn(sql));
  let targetUsername = ownership?.username || cleanUser;
  let targetId = ownership?.id || ((!isNaN(numId) && numId > 0) ? numId : null);

  await runInTx(async (tx) => {
    let targetProfile = null;
    if (!isNaN(numId) && numId > 0) {
      const [row] = await tx`
        SELECT id, username FROM competitor_profiles WHERE id = ${numId} LIMIT 1;
      `;
      targetProfile = row || { id: numId, username: targetUsername };
    } else if (cleanUser) {
      const [row] = await tx`
        SELECT id, username FROM competitor_profiles WHERE LOWER(username) = ${cleanUser} LIMIT 1;
      `;
      targetProfile = row || { id: targetId, username: cleanUser };
    }

    targetId = targetProfile?.id ? Number(targetProfile.id) : targetId;
    targetUsername = cleanUser || (targetProfile?.username ? normalizePinterestUsername(targetProfile.username) : targetUsername);

    if (wid !== null) {
      // Unlink strictly caller's workspace associations
      if (targetId) {
        await tx`
          DELETE FROM folder_competitor_items fci
          USING keyword_folders kf
          WHERE fci.folder_id = kf.id
            AND kf.workspace_id = ${wid}
            AND fci.competitor_id = ${targetId};
        `;
        await tx`
          UPDATE newborn_rookie_accounts
          SET promoted_competitor_id = NULL, updated_at = NOW()
          WHERE workspace_id = ${wid}
            AND promoted_competitor_id = ${targetId};
        `;
      }
      if (targetUsername) {
        await tx`
          DELETE FROM workspace_watchlist
          WHERE workspace_id = ${wid}
            AND entity_type = 'creator'
            AND LOWER(entity_key) = ${targetUsername};
        `;
      }
    }

    if (isSoleOwner) {
      if (targetId) {
        await tx`DELETE FROM competitor_board_pins WHERE competitor_id = ${targetId};`;
        await tx`DELETE FROM competitor_boards WHERE competitor_id = ${targetId};`;
        await tx`DELETE FROM competitor_history_snapshots WHERE competitor_id = ${targetId};`;
        const deletedSeeds = await tx`
          DELETE FROM competitor_seed_pins
          WHERE competitor_id = ${targetId}
          RETURNING pin_id;
        `;
        if (Array.isArray(deletedSeeds) && deletedSeeds.length > 0) {
          await pruneOrphanCandidateGraphNodes(tx, deletedSeeds.map(r => r.pin_id));
        }
        await tx`DELETE FROM folder_competitor_items WHERE competitor_id = ${targetId};`;
        await tx`
          UPDATE newborn_rookie_accounts
          SET promoted_competitor_id = NULL, updated_at = NOW()
          WHERE promoted_competitor_id = ${targetId};
        `;
      }

      if (targetUsername) {
        await tx`
          DELETE FROM workspace_watchlist
          WHERE entity_type = 'creator' AND LOWER(entity_key) = ${targetUsername};
        `;
        await tx`DELETE FROM competitor_profiles WHERE LOWER(username) = ${targetUsername};`;
      }
      if (targetId) {
        await tx`DELETE FROM competitor_profiles WHERE id = ${targetId};`;
      }

      // Also purge any stray corrupted rows with empty usernames
      await tx`DELETE FROM competitor_profiles WHERE username IS NULL OR TRIM(username) = '';`;
    }
  });

  return {
    ok: true,
    deleted: targetUsername || targetId,
    purged: isSoleOwner,
    unlinked_only: !isSoleOwner
  };
}


/**
 * Update competitor active status (pause / resume)
 */
export async function updateCompetitorStatus(sql, idOrUsername, isActive, options = {}) {
  const rawWid = options?.workspaceId ?? options?.workspace_id ?? null;
  const wid = Number.isInteger(Number(rawWid)) && Number(rawWid) > 0 ? Number(rawWid) : null;
  if (wid !== null) {
    await assertCompetitorInWorkspace(sql, idOrUsername, wid);
  }
  const rawStr = String(idOrUsername ?? '').trim().replace(/^serp_/i, '');
  const isNumericId = /^\d+$/.test(rawStr);
  const numId = isNumericId ? parseInt(rawStr, 10) : NaN;
  if (isNumericId && numId > 0) {
    const [row] = await sql`
      UPDATE competitor_profiles
      SET is_active = ${Boolean(isActive)}, updated_at = NOW()
      WHERE id = ${numId}
      RETURNING *;
    `;
    return row;
  }
  const clean = normalizePinterestUsername(rawStr);
  const [row] = await sql`
    UPDATE competitor_profiles
    SET is_active = ${Boolean(isActive)}, updated_at = NOW()
    WHERE LOWER(username) = ${clean}
    RETURNING *;
  `;
  return row;
}


export async function getCompetitorRules(sql, competitorId, options = {}) {
  const wid = resolveCreatorWorkspaceId(options);
  const requireWorkspaceMembership = Boolean(options?.requireWorkspaceMembership);
  const numericId = await resolveNumericCompetitorId(sql, competitorId);
  if (!numericId || isNaN(numericId)) {
    const err = new Error(requireWorkspaceMembership ? 'Competitor not found in workspace.' : 'Valid competitorId is required.');
    err.status = requireWorkspaceMembership ? 404 : 400;
    throw err;
  }

  const [profile] = await sql`
    SELECT id, username
    FROM competitor_profiles
    WHERE id = ${numericId}
    LIMIT 1;
  `;

  if (!profile) {
    const err = new Error(`Competitor #${numericId} not found.`);
    err.status = 404;
    throw err;
  }

  const [fciRow] = await sql`
    SELECT fci.folder_id, fci.qualification_rules AS rules
    FROM folder_competitor_items fci
    WHERE fci.workspace_id = ${wid}
      AND fci.competitor_id = ${numericId}
    ORDER BY (
      CASE
        WHEN jsonb_typeof(fci.qualification_rules) = 'object' AND fci.qualification_rules <> '{}'::jsonb THEN 0
        ELSE 1
      END
    ) ASC, fci.id ASC
    LIMIT 1;
  `;

  let wwRow = null;
  if (!fciRow) {
    [wwRow] = await sql`
      SELECT metadata->'qualification_rules' AS rules
      FROM workspace_watchlist
      WHERE workspace_id = ${wid}
        AND entity_type = 'creator'
        AND LOWER(LTRIM(BTRIM(entity_key), '@')) = LOWER(LTRIM(BTRIM(${profile.username || ''}), '@'))
      LIMIT 1;
    `;
    if (!wwRow && requireWorkspaceMembership) {
      const err = new Error(`Competitor #${numericId} not found in workspace ${wid}.`);
      err.status = 404;
      throw err;
    }
  }

  const rawRuleSource = fciRow?.rules ?? wwRow?.rules;
  const rawRules = typeof rawRuleSource === 'string'
    ? (() => { try { return JSON.parse(rawRuleSource); } catch (_) { return {}; } })()
    : (rawRuleSource && typeof rawRuleSource === 'object' ? rawRuleSource : {});

  const resolved = resolveQualificationRules(rawRules, {
    base: STANDARD_QUALIFICATION_DEFAULTS,
    defaultArticlesOnly: true
  });

  return {
    competitor_id: profile.id,
    username: profile.username,
    workspace_id: wid,
    rules: {
      ...STANDARD_QUALIFICATION_DEFAULTS,
      ...rawRules,
      tier1_min_saves: resolved.tier1_min_saves,
      tier2_min_repins: resolved.tier2_min_repins,
      tier2_min_velocity: resolved.tier2_min_velocity,
      tier2_max_age_days: resolved.tier2_max_age_days,
      tier2_min_shares: resolved.tier2_min_shares,
      tier3_fresh_days: resolved.tier3_fresh_days,
      tier3_max_age_days: resolved.tier3_max_age_days,
      tier3_min_saves: resolved.tier3_min_saves,
      articles_only: resolved.articles_only,
      auto_pipeline: resolved.auto_pipeline,
      max_pages: resolved.max_pages,
      early_stop_pages: resolved.early_stop_pages
    }
  };
}


/**
 * Save custom qualification rules for a specific competitor in workspace-scoped
 * `folder_competitor_items.qualification_rules` (or `workspace_watchlist.metadata` for
 * watchlist-only creators) inside a transaction.
 * NEVER mutates global `competitor_profiles.metadata`.
 */
export async function saveCompetitorRules(sql, competitorId, newRules = {}, options = {}) {
  const wid = resolveCreatorWorkspaceId(options);
  const requireWorkspaceMembership = Boolean(options?.requireWorkspaceMembership);
  const numericId = await resolveNumericCompetitorId(sql, competitorId);
  if (!numericId || isNaN(numericId)) {
    const err = new Error(requireWorkspaceMembership ? 'Competitor not found in workspace.' : 'Valid competitorId is required.');
    err.status = requireWorkspaceMembership ? 404 : 400;
    throw err;
  }

  const resolved = resolveQualificationRules(newRules, {
    base: STANDARD_QUALIFICATION_DEFAULTS,
    defaultArticlesOnly: true
  });
  const sanitizedRules = {
    tier1_min_saves: resolved.tier1_min_saves,
    tier2_min_repins: resolved.tier2_min_repins,
    tier2_min_velocity: resolved.tier2_min_velocity,
    tier2_max_age_days: resolved.tier2_max_age_days,
    tier2_min_shares: resolved.tier2_min_shares,
    tier3_fresh_days: resolved.tier3_fresh_days,
    tier3_max_age_days: resolved.tier3_max_age_days,
    tier3_min_saves: resolved.tier3_min_saves,
    articles_only: resolved.articles_only,
    auto_pipeline: resolved.auto_pipeline,
    max_pages: resolved.max_pages,
    early_stop_pages: resolved.early_stop_pages
  };

  return await runInTx(sql, async (tx) => {
    const [profile] = await tx`
      SELECT id, username
      FROM competitor_profiles
      WHERE id = ${numericId}
      LIMIT 1;
    `;
    if (requireWorkspaceMembership && !profile) {
      const err = new Error(`Competitor #${numericId} not found.`);
      err.status = 404;
      throw err;
    }

    const updatedFolders = await tx`
      UPDATE folder_competitor_items
      SET qualification_rules = ${jsonbParam(tx, sanitizedRules)}
      WHERE workspace_id = ${wid}
        AND competitor_id = ${numericId}
      RETURNING folder_id, qualification_rules AS rules;
    `;

    let updatedWatchlist = [];
    if (!Array.isArray(updatedFolders) || updatedFolders.length === 0) {
      updatedWatchlist = await tx`
        UPDATE workspace_watchlist
        SET
          metadata = jsonb_set(
            CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata ELSE '{}'::jsonb END,
            '{qualification_rules}',
            ${jsonbParam(tx, sanitizedRules)},
            true
          ),
          updated_at = NOW()
        WHERE workspace_id = ${wid}
          AND entity_type = 'creator'
          AND LOWER(LTRIM(BTRIM(entity_key), '@')) = LOWER(LTRIM(BTRIM(${profile?.username || ''}), '@'))
        RETURNING metadata->'qualification_rules' AS rules;
      `;
      if ((!Array.isArray(updatedWatchlist) || updatedWatchlist.length === 0) && requireWorkspaceMembership) {
        const err = new Error(`Competitor #${numericId} not found in workspace ${wid}.`);
        err.status = 404;
        throw err;
      }
    }

    return {
      ok: true,
      competitor_id: profile?.id ?? numericId,
      username: profile?.username ?? null,
      workspace_id: wid,
      rules: updatedFolders?.[0]?.rules || updatedWatchlist?.[0]?.rules || sanitizedRules
    };
  });
}


/**
 * Hardened Natural-Key Shard ID Resolver
 * Resolves local database surrogate ID from canonical immutable username or validates local numeric ID.
 * Guarantees zero cross-shard surrogate key mismatch.
 */
export async function resolveLocalCompetitorId(sql, competitorIdentifier, { expectedUsername = '', throwOnError = false } = {}) {
  if (!competitorIdentifier || !sql) return null;
  if (typeof competitorIdentifier !== 'string' && typeof competitorIdentifier !== 'number') return null;
  if (expectedUsername && typeof expectedUsername !== 'string') return null;
  const raw = String(competitorIdentifier).trim();
  const isNumeric = /^\d+$/.test(raw);

  // If canonical username is known, ALWAYS prioritize resolving local surrogate ID by username
  const cleanExpected = expectedUsername ? normalizePinterestUsername(expectedUsername) : null;
  if (cleanExpected) {
    try {
      const [c] = await sql`SELECT id FROM competitor_profiles WHERE LOWER(username) = ${cleanExpected} LIMIT 1;`;
      if (c?.id) return c.id;
    } catch (err) {
      if (throwOnError) throw err;
      console.warn(`[resolveLocalCompetitorId] Failed to resolve ID for expected @${cleanExpected}:`, err.message);
    }
  }

  if (!isNumeric) {
    const cleanUser = normalizePinterestUsername(raw);
    if (!cleanUser) return null;
    try {
      const [row] = await sql`
        SELECT id FROM competitor_profiles WHERE LOWER(username) = ${cleanUser} LIMIT 1;
      `;
      return row?.id || null;
    } catch (err) {
      if (throwOnError) throw err;
      console.warn(`[resolveLocalCompetitorId] Query error for @${cleanUser}:`, err.message);
      return null;
    }
  }

  // If numeric ID was passed, verify it exists in this specific database instance
  const numId = parseInt(raw, 10);
  if (isNaN(numId)) return null;
  try {
    const [verified] = await sql`
      SELECT id FROM competitor_profiles WHERE id = ${numId} LIMIT 1;
    `;
    return verified?.id || null;
  } catch (err) {
    if (throwOnError) throw err;
    console.warn(`[resolveLocalCompetitorId] Numeric check failed for ID ${numId}:`, err.message);
    return null;
  }
}


export async function resolveNumericCompetitorId(sql, competitorId) {
  return resolveLocalCompetitorId(sql, competitorId);
}


/**
 * Get registered seed pins for an account along with discovered related candidate counts,
 * strictly scoped by `workspace_id`.
 */
export async function getCompetitorSeeds(sql, competitorId, options = {}) {
  const wid = resolveCreatorWorkspaceId(options);
  const numericId = await resolveNumericCompetitorId(sql, competitorId);
  if (!numericId || isNaN(numericId)) throw new Error('Valid competitorId is required.');

  const rows = await sql`
    SELECT 
      csp.id,
      csp.workspace_id,
      csp.competitor_id,
      csp.pin_id,
      csp.title,
      csp.image_url,
      csp.board_name,
      csp.save_count,
      csp.created_at,
      csp.last_crawled_at,
      COUNT(cgn.id)::int AS related_count
    FROM competitor_seed_pins csp
    LEFT JOIN candidate_graph_nodes cgn
      ON cgn.seed_pin_id = csp.pin_id
    WHERE csp.workspace_id = ${wid}
      AND csp.competitor_id = ${numericId}
    GROUP BY
      csp.workspace_id,
      csp.competitor_id,
      csp.pin_id,
      csp.id,
      csp.title,
      csp.image_url,
      csp.board_name,
      csp.save_count,
      csp.created_at,
      csp.last_crawled_at
    ORDER BY csp.created_at DESC;
  `;

  return { seeds: rows };
}


/**
 * Add pin IDs as seeds for a competitor, populating titles and thumbnails from 4-table SSOT if available.
 * Fully atomic, deadlock-free monotonic batch upsert via jsonb_to_recordset scoped by `workspace_id`.
 */
export async function addCompetitorSeeds(sql, competitorId, pinIds = [], options = {}) {
  const wid = resolveCreatorWorkspaceId(options);
  const numericId = await resolveNumericCompetitorId(sql, competitorId);
  if (!numericId || isNaN(numericId)) throw new Error('Valid competitorId is required.');
  if (!Array.isArray(pinIds) || pinIds.length === 0) return { ok: true, added_count: 0 };

  const extractSnowflakePinId = (input) => {
    const s = String(input ?? '').trim();
    if (!s) return '';
    if (/^\d{6,25}$/.test(s)) return s;
    const urlMatch = s.match(/\/pin\/(\d{6,25})(?:\/|\?|#|$)/i);
    return urlMatch ? urlMatch[1] : '';
  };

  const cleanIds = [...new Set(pinIds.map(extractSnowflakePinId).filter(Boolean))];
  if (cleanIds.length === 0) return { ok: true, added_count: 0 };

  // Monotonic sorting strictly eliminates PostgreSQL row-level deadlock cycles between concurrent workers
  cleanIds.sort();

  const metaRows = await sql`
    SELECT 
      cbp.pin_id,
      ump.title,
      ump.image_url,
      cb.name AS board_name,
      ump.save_count
    FROM competitor_board_pins cbp
    JOIN universal_master_pins ump ON ump.pin_id = cbp.pin_id
    LEFT JOIN competitor_boards cb ON cb.competitor_id = cbp.competitor_id AND cb.board_id = cbp.board_id
    WHERE cbp.competitor_id = ${numericId} AND cbp.pin_id = ANY(${cleanIds});
  `;

  const metaMap = new Map();
  for (const m of metaRows) metaMap.set(m.pin_id, m);

  const seedRecords = cleanIds.map(pid => {
    const meta = metaMap.get(pid);
    return {
      workspace_id: wid,
      competitor_id: numericId,
      pin_id: pid,
      title: (meta?.title || `Pin #${pid}`).slice(0, 500),
      image_url: meta?.image_url || null,
      board_name: (meta?.board_name || null)?.slice(0, 255),
      save_count: Number(meta?.save_count || 0)
    };
  });

  await sql`
    INSERT INTO universal_master_pins (pin_id, first_discovered_pillar)
    SELECT x.pin_id, 'creator'
    FROM jsonb_to_recordset(${jsonbParam(sql, seedRecords)}) AS x(pin_id varchar)
    ON CONFLICT (pin_id) DO NOTHING;
  `;

  const inserted = await sql`
    INSERT INTO competitor_seed_pins (workspace_id, competitor_id, pin_id, title, image_url, board_name, save_count)
    SELECT
      x.workspace_id, x.competitor_id, x.pin_id, x.title, x.image_url, x.board_name, x.save_count
    FROM jsonb_to_recordset(${jsonbParam(sql, seedRecords)}) AS x(
      workspace_id int, competitor_id int, pin_id varchar, title text, image_url text, board_name varchar, save_count bigint
    )
    ON CONFLICT (workspace_id, competitor_id, pin_id) DO UPDATE SET
      title = CASE WHEN EXCLUDED.title <> '' AND EXCLUDED.title NOT LIKE 'Pin #%' THEN EXCLUDED.title ELSE competitor_seed_pins.title END,
      image_url = COALESCE(EXCLUDED.image_url, competitor_seed_pins.image_url),
      board_name = COALESCE(EXCLUDED.board_name, competitor_seed_pins.board_name),
      save_count = GREATEST(competitor_seed_pins.save_count, EXCLUDED.save_count)
    RETURNING pin_id;
  `;

  return { ok: true, added_count: inserted.length };
}


/**
 * Delete a seed pin (or multiple seed pins) in `workspace_id` and orphan-safely prune associated graph edges.
 */
export async function deleteCompetitorSeed(sql, competitorId, pinId, options = {}) {
  const wid = resolveCreatorWorkspaceId(options);
  const numericId = await resolveNumericCompetitorId(sql, competitorId);
  if (!numericId || isNaN(numericId)) throw new Error('Valid competitorId is required.');
  const pins = Array.isArray(pinId)
    ? pinId.map(p => String(p).trim()).filter(Boolean)
    : String(pinId || '').split(/[\s,]+/).map(p => p.trim().replace(/\D+/g, '')).filter(Boolean);
  if (pins.length === 0) throw new Error('Valid pinId is required.');

  await sql`
    DELETE FROM competitor_seed_pins 
    WHERE workspace_id = ${wid}
      AND competitor_id = ${numericId}
      AND pin_id = ANY(${pins});
  `;
  // Only delete candidate_graph_nodes edges if no cluster_seeds or remaining competitor_seed_pins reference them
  await pruneOrphanCandidateGraphNodes(sql, pins);

  return { ok: true, deleted_pin_ids: pins, deleted_pin_id: pins[0] };
}


/**
 * Get active Pin Qualification Rules from workspace-scoped `workspace_settings.qualification_rules`.
 */
export async function getQualificationRules(sql, options = {}) {
  const wid = resolveCreatorWorkspaceId(options);
  try {
    const [row] = await sql`
      SELECT qualification_rules AS rules, updated_at
      FROM workspace_settings
      WHERE workspace_id = ${wid}
      LIMIT 1;
    `;
    const parsedRules = typeof row?.rules === 'string'
      ? (() => { try { return JSON.parse(row.rules); } catch (_) { return null; } })()
      : row?.rules;
    if (parsedRules && typeof parsedRules === 'object') {
      const resolved = resolveQualificationRules(parsedRules, { base: DEFAULT_QUALIFICATION_RULES });
      return {
        id: wid,
        workspace_id: wid,
        tier1_min_saves: resolved.tier1_min_saves,
        tier2_min_repins: resolved.tier2_min_repins,
        tier2_min_velocity: resolved.tier2_min_velocity,
        tier2_max_age_days: resolved.tier2_max_age_days,
        tier3_max_age_days: resolved.tier3_max_age_days,
        tier3_min_saves: resolved.tier3_min_saves,
        master_ingest_enabled: resolved.master_ingest_enabled,
        cron_enabled: resolved.cron_enabled,
        early_stop_pages: resolved.early_stop_pages,
        max_batch_pins: resolved.max_batch_pins,
        discovery_max_pages: resolved.discovery_max_pages,
        refresh_max_pins: resolved.refresh_max_pins,
        paused_policy: resolved.paused_policy,
        updated_at: row.updated_at
      };
    }
  } catch (err) {
    if (options.throwOnError) throw err;
  }
  return { ...DEFAULT_QUALIFICATION_RULES, id: wid, workspace_id: wid, cron_enabled: true };
}


/**
 * Update and persist Pin Qualification Rules in workspace-scoped `workspace_settings.qualification_rules`.
 */
export async function updateQualificationRules(sql, rules = {}, options = {}) {
  const wid = resolveCreatorWorkspaceId(
    (options && (options.workspaceId !== undefined || options.workspace_id !== undefined))
      ? options
      : (rules?.workspaceId ?? rules?.workspace_id ?? options)
  );
  const current = await getQualificationRules(sql, { workspaceId: wid });
  const resolved = resolveQualificationRules(rules, {
    base: current,
    minVelocityFloor: 0.1
  });
  const masterEnabled = resolved.master_ingest_enabled;

  const sanitizedRules = {
    tier1_min_saves: resolved.tier1_min_saves,
    tier2_min_repins: resolved.tier2_min_repins,
    tier2_min_velocity: resolved.tier2_min_velocity,
    tier2_max_age_days: resolved.tier2_max_age_days,
    tier3_max_age_days: resolved.tier3_max_age_days,
    tier3_min_saves: resolved.tier3_min_saves,
    master_ingest_enabled: masterEnabled,
    early_stop_pages: Math.min(resolved.early_stop_pages, 100),
    max_batch_pins: Math.min(resolved.max_batch_pins, 5000),
    discovery_max_pages: Math.min(resolved.discovery_max_pages, 2000),
    refresh_max_pins: resolved.refresh_max_pins,
    paused_policy: resolved.paused_policy
  };

  const [updated] = await sql`
    INSERT INTO workspace_settings (workspace_id, qualification_rules, updated_at)
    VALUES (
      ${wid},
      ${jsonbParam(sql, sanitizedRules)},
      NOW()
    )
    ON CONFLICT (workspace_id) DO UPDATE SET
      qualification_rules = EXCLUDED.qualification_rules,
      updated_at = NOW()
    RETURNING qualification_rules AS rules, updated_at;
  `;

  const savedObj = typeof updated?.rules === 'string'
    ? (() => { try { return JSON.parse(updated.rules); } catch (_) { return null; } })()
    : updated?.rules;

  return {
    id: wid,
    workspace_id: wid,
    ...sanitizedRules,
    ...(savedObj && typeof savedObj === 'object' ? savedObj : {}),
    master_ingest_enabled: masterEnabled,
    cron_enabled: masterEnabled,
    updated_at: updated?.updated_at || new Date().toISOString()
  };
}
