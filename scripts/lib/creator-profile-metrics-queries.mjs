/**
 * scripts/lib/creator-profile-metrics-queries.mjs
 *
 * Prong 1 Zero-Cookie Creator Profile Metrics SQL Discovery, History Baseline Loader,
 * and Atomic Profile + Snapshot Upsert Helpers.
 *
 * Strictly scoped to accepted/active discovery surfaces (1-to-1 parity with
 * `entity-lifecycle.mjs` and `reconcile-v6-wave4-dml.mjs`):
 *   - `folder_competitor_items`, `workspace_watchlist` (`creator`, `pin`),
 *     `workspace_creator_tracked_pins`, active SERP & Displaced Vault `keyword_serp_positions`,
 *     active `campaign_tracked_pins`, non-discarded `workspace_newborn_pins`.
 * STRICTLY EXCLUDES raw unpromoted `candidate_graph_nodes` and NEVER writes `workspace_watchlist`.
 */

import { jsonbParam } from '../../src/db/client.mjs';
import { liveMasterPinPredicateSql } from '../../src/lib/live-pin-sql.mjs';
import {
  decodeHtmlEntities,
  isDeadZeroOrOneCreator,
  isValidCreatorHandle,
  normalizePinterestUsername
} from '../../src/domain/normalizers.mjs';
import { sanitizeDestinationUrl, sanitizeHttpUrl } from '../../src/domain/wire-sanitizer.mjs';
import {
  PINTEREST_CLAMP_VALUE,
  PINTEREST_CEILING_VALUE,
  isPinterestClampSentinel,
  normalizeCeilingMetric,
  sanitizeCeilingDelta
} from '../../src/core/pinterest/pin-metrics.mjs';
import { buildNotDismissedInFolderSql } from '../../src/modules/newborn/provenance-sql-helpers.mjs';
import {
  buildValidCreatorHandleWhereSql,
  buildCreatorProfileDueWhereSql,
  deleteCreatorProfileNegCacheBatch
} from '../../src/modules/fanout/creator-metrics-due-sql.mjs';
import { clampInt, toPositiveIntOrNull, toTimestampMs } from './fleet-matrix.mjs';

export const MAX_CREATOR_METRICS_SHARDS = 20;
const SYNC_META_KEYS = [
  'account_created_at', 'last_pin_save_time', 'pinterest_id', 'group_board_count',
  'domain_verified', 'is_verified_merchant', 'is_partner', 'has_catalog', 'video_pin_count', 'story_pin_count'
];

function computeActivityStatus(lastPinSaveTime) {
  const tsMs = toTimestampMs(lastPinSaveTime);
  if (!Number.isFinite(tsMs)) return 'just now';
  const diffMs = Date.now() - tsMs;
  if (!Number.isFinite(diffMs) || diffMs <= 0) return 'just now';
  const diffHours = Math.floor(diffMs / 3_600_000);
  const diffDays = Math.floor(diffHours / 24);
  return diffDays >= 1 ? `${diffDays}d ago` : (diffHours >= 1 ? `${diffHours}h ago` : 'just now');
}

/** Shared profile-metric, 10M+ ceiling guard, 24h/7d delta, and 404 self-healing record builder. */
export function buildCreatorProfileMetricRecord(acc, res, hist = {}, { mode = 'metrics' } = {}) {
  const isPulse = mode === 'pulse';
  const cleanUser = String(acc.username || '').replace(/^@+/, '').trim();
  const rawReach = Number(res.monthly_reach ?? res.total_audience ?? 0);
  const rawViews = Number(res.profile_views ?? res.monthly_views ?? 0);
  const rawPins = (res.total_pins != null || res.pin_count != null) ? Math.max(0, Number(res.total_pins ?? res.pin_count ?? 0)) : null;
  const rawBoards = (res.total_boards != null || res.board_count != null) ? Math.max(0, Number(res.total_boards ?? res.board_count ?? 0)) : null;
  const rawFollowers = isPulse ? Number(res.follower_count ?? 0) : Math.max(0, Number(res.follower_count ?? 0));
  const rawFollowing = isPulse ? Number(res.following_count ?? 0) : Math.max(0, Number(res.following_count ?? 0));
  if (isDeadZeroOrOneCreator({ monthly_reach: rawReach, profile_views: rawViews, is_synced: true })) return { dead: true, deadReason: 'inactive' };

  const [prevReach, prevViews, prevPins, prevBoards, prevFollowers, prevFollowing] = [
    Number(acc.monthly_reach || 0), Number(acc.profile_views || 0), Number(acc.total_pins || 0),
    Number(acc.total_boards || 0), Number(acc.follower_count || 0), Number(acc.following_count || 0)
  ];
  const prior24h = hist.prior24h || null;
  const baseline7d = hist.baseline7d || null;
  const [priorReach, priorViews, baseReach, baseViews] = [
    Number(prior24h?.monthly_reach || 0), Number(prior24h?.profile_views || 0),
    Number(baseline7d?.monthly_reach || 0), Number(baseline7d?.profile_views || 0)
  ];
  const monthlyReach = normalizeCeilingMetric(rawReach, prevReach, priorReach, baseReach);
  const profileViews = normalizeCeilingMetric(rawViews, prevViews, priorViews, baseViews);
  if (isDeadZeroOrOneCreator({ monthly_reach: monthlyReach, profile_views: profileViews, is_synced: true })) return { dead: true, deadReason: 'inactive' };

  const totalPins = (rawPins !== null && Number.isFinite(rawPins)) ? (isPulse ? Math.max(rawPins, prevPins) : (rawPins > 0 ? rawPins : prevPins)) : prevPins;
  const totalBoards = (rawBoards !== null && Number.isFinite(rawBoards)) ? (isPulse ? Math.max(rawBoards, prevBoards) : (rawBoards > 0 ? rawBoards : prevBoards)) : prevBoards;
  const followers = rawFollowers > 0 ? rawFollowers : prevFollowers;
  const following = rawFollowing > 0 ? (isPulse ? Math.max(rawFollowing, prevFollowing) : rawFollowing) : prevFollowing;
  const deltaReach24h = prior24h ? sanitizeCeilingDelta(monthlyReach, priorReach, rawReach) : 0;
  const deltaViews24h = prior24h ? sanitizeCeilingDelta(profileViews, priorViews, rawViews) : 0;
  const deltaPins24h = (prior24h && (isPulse || totalPins > 0)) ? (totalPins - Number(prior24h.total_pins || 0)) : 0;
  const deltaBoards24h = (prior24h && (isPulse || totalBoards > 0)) ? (totalBoards - Number(prior24h.total_boards || 0)) : 0;
  const reachDelta7d = baseline7d ? sanitizeCeilingDelta(monthlyReach, baseReach, rawReach) : 0;
  const viewsDelta7d = baseline7d ? sanitizeCeilingDelta(profileViews, baseViews, rawViews) : 0;
  const pinsDelta7d = (baseline7d && (isPulse || totalPins > 0)) ? (totalPins - Number(baseline7d.total_pins || 0)) : 0;
  const boardsDelta7d = (baseline7d && (isPulse || totalBoards > 0)) ? (totalBoards - Number(baseline7d.total_boards || 0)) : 0;

  const avatarUrl = isPulse
    ? (res.avatar_url || acc.avatar_url || null)
    : ((res.avatar_url ? sanitizeHttpUrl(String(res.avatar_url), { allowRelative: false }) : null)
      || (acc.avatar_url ? sanitizeHttpUrl(String(acc.avatar_url), { allowRelative: false }) : null) || null);
  const displayName = isPulse ? (res.display_name || acc.display_name || cleanUser) : (decodeHtmlEntities(res.display_name || acc.display_name || cleanUser) || cleanUser);
  const hasBio = res.bio != null && String(res.bio).trim() !== '';
  const bio = hasBio ? (isPulse ? String(res.bio) : decodeHtmlEntities(String(res.bio))) : (acc.bio || null);
  const websiteUrl = (res.website_url ? (sanitizeDestinationUrl(String(res.website_url)) || null) : null)
    || (isPulse ? (acc.website_url || null) : (acc.website_url ? sanitizeDestinationUrl(String(acc.website_url)) : null)) || null;

  const metaUpdate = {};
  for (const k of SYNC_META_KEYS) if (res[k] !== undefined && res[k] !== null && res[k] !== '') metaUpdate[k] = res[k];
  const prevStatus = String(acc?.profile_status || acc?.metadata?.profile_status || '').trim().toLowerCase();
  const wasRemoved404 = prevStatus === 'removed_404' || prevStatus === 'not_found' || prevStatus === 'gone';
  let profileStatus = computeActivityStatus(res.last_pin_save_time);
  if (wasRemoved404) {
    profileStatus = 'active';
    Object.assign(metaUpdate, { profile_status: 'active', removed_at: null, http_status: 200, restored_at: new Date().toISOString() });
  }
  const snapMeta = {
    delta_reach_24h: deltaReach24h, reach_delta_7d: reachDelta7d, delta_views_24h: deltaViews24h, views_delta_7d: viewsDelta7d,
    delta_pins_24h: deltaPins24h, pins_delta_7d: pinsDelta7d, delta_boards_24h: deltaBoards24h, boards_delta_7d: boardsDelta7d
  };
  return {
    dead: false, ceilingSuppressed: isPinterestClampSentinel(rawReach) || isPinterestClampSentinel(rawViews),
    record: {
      username: cleanUser, display_name: displayName, avatar_url: avatarUrl, bio, website_url: websiteUrl,
      monthly_reach: monthlyReach, profile_views: profileViews, total_pins: totalPins, total_boards: totalBoards,
      follower_count: followers, following_count: following, profile_status: profileStatus,
      ...snapMeta, meta_update: metaUpdate, snap_meta: snapMeta
    }
  };
}

export function computeCreatorMetricsShardCount(dueCount) {
  const parsed = Number(dueCount);
  if (!Number.isFinite(parsed)) return 0;
  const n = Math.floor(parsed);
  if (n <= 0) return 0;
  return Math.min(MAX_CREATOR_METRICS_SHARDS, n);
}

function buildActiveSurfaceHandlesCteSql(sql, { workspaceId = null, folderId = null, includePausedWatchlist = false } = {}) {
  const wid = toPositiveIntOrNull(workspaceId);
  const fid = toPositiveIntOrNull(folderId);
  const incPaused = Boolean(includePausedWatchlist);
  const livePinSql = liveMasterPinPredicateSql(sql, 'ump');

  const fciFolder = fid !== null ? sql`AND fci.folder_id = ${fid}` : sql``;
  const wctpFolder = fid !== null ? sql`AND wctp.source_folder_id = ${fid}` : sql``;
  const wwFolder = fid !== null ? sql`AND ww.added_from_folder_id = ${fid}` : sql``;
  const ctpFolder = fid !== null ? sql`AND ctp.folder_id = ${fid}` : sql``;
  const wnpFolder = fid !== null ? sql`AND wnp.folder_id = ${fid} AND ${buildNotDismissedInFolderSql(sql, fid, 'wnp')}` : sql``;
  const serpBranch = fid !== null
    ? sql`
        SELECT ump.creator_username
        FROM keyword_folder_items kfi
        JOIN keyword_folders kf ON kf.id = kfi.folder_id
        JOIN keyword_serp_positions ksp ON ksp.workspace_id = kfi.workspace_id AND ksp.keyword_id = kfi.keyword_id
        JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
        WHERE kfi.folder_id = ${fid} AND kfi.is_active = TRUE AND ${livePinSql}
          AND (${wid}::int IS NULL OR (kfi.workspace_id = ${wid} AND kf.workspace_id = ${wid}))
          AND NOT EXISTS (
            SELECT 1 FROM keyword_ignored_pins kip
            WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
          )
      `
    : sql`
        SELECT ump.creator_username
        FROM keyword_serp_positions ksp
        JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
        WHERE (${wid}::int IS NULL OR ksp.workspace_id = ${wid}) AND ${livePinSql}
          AND NOT EXISTS (
            SELECT 1 FROM keyword_ignored_pins kip
            WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
          )
          AND (
            EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = ksp.workspace_id AND wk.keyword_id = ksp.keyword_id AND wk.is_active = TRUE)
            OR EXISTS (
              SELECT 1 FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id
              WHERE kfi.workspace_id = ksp.workspace_id AND kfi.keyword_id = ksp.keyword_id AND kfi.is_active = TRUE AND kf.workspace_id = ksp.workspace_id
            )
          )
      `;

  return sql`
    raw_handles(raw_username) AS (
      SELECT cp.username
      FROM folder_competitor_items fci
      JOIN competitor_profiles cp ON cp.id = fci.competitor_id
      WHERE fci.is_active = TRUE ${fciFolder} AND (${wid}::int IS NULL OR fci.workspace_id = ${wid})
      UNION
      SELECT cp.username
      FROM workspace_creator_tracked_pins wctp
      JOIN competitor_profiles cp ON cp.id = wctp.competitor_id
      WHERE wctp.is_active = TRUE ${wctpFolder} AND (${wid}::int IS NULL OR wctp.workspace_id = ${wid})
        AND (
          EXISTS (SELECT 1 FROM folder_competitor_items fci_w WHERE fci_w.workspace_id = wctp.workspace_id AND fci_w.competitor_id = wctp.competitor_id AND fci_w.is_active = TRUE)
          OR EXISTS (SELECT 1 FROM workspace_watchlist ww_w WHERE ww_w.workspace_id = wctp.workspace_id AND ww_w.entity_type = 'creator' AND LOWER(ww_w.entity_key) = LOWER(cp.username))
        )
      UNION
      SELECT ww.entity_key
      FROM workspace_watchlist ww
      WHERE ww.entity_type = 'creator' ${wwFolder} AND (${wid}::int IS NULL OR ww.workspace_id = ${wid})
        AND (${incPaused}::boolean = TRUE OR COALESCE(ww.is_paused, FALSE) = FALSE)
      UNION
      ${serpBranch}
      UNION
      SELECT ump.creator_username
      FROM campaign_tracked_pins ctp
      JOIN universal_master_pins ump ON ump.pin_id = ctp.pin_id
      WHERE ctp.is_active = TRUE ${ctpFolder} AND ${livePinSql} AND (${wid}::int IS NULL OR ctp.workspace_id = ${wid})
      UNION
      SELECT ump.creator_username
      FROM workspace_newborn_pins wnp
      JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
      WHERE COALESCE(wnp.stage, '') <> 'discarded' ${wnpFolder} AND ${livePinSql} AND (${wid}::int IS NULL OR wnp.workspace_id = ${wid})
      UNION
      SELECT ump.creator_username
      FROM workspace_watchlist ww
      JOIN universal_master_pins ump ON ww.entity_type = 'pin' AND ww.entity_key = ump.pin_id
      WHERE (${wid}::int IS NULL OR ww.workspace_id = ${wid}) ${wwFolder}
        AND (${incPaused}::boolean = TRUE OR COALESCE(ww.is_paused, FALSE) = FALSE) AND ${livePinSql}
    )
  `;
}

function buildValidHandlesCteSql(sql, opts) {
  const handlesCte = buildActiveSurfaceHandlesCteSql(sql, opts);
  return sql`${handlesCte}, valid_handles AS (
    SELECT DISTINCT LOWER(TRIM(REPLACE(COALESCE(raw_username, ''), '@', ''))) AS username
    FROM raw_handles WHERE BTRIM(COALESCE(raw_username, '')) <> ''
  )`;
}

export async function countDueCreatorMetricsTargets(sql, { workspaceId = null, folderId = null, forceAll = false } = {}) {
  const [row] = await sql`
    WITH ${buildValidHandlesCteSql(sql, { workspaceId, folderId, includePausedWatchlist: forceAll })}
    SELECT COUNT(*)::int AS cnt FROM valid_handles vh LEFT JOIN competitor_profiles cp ON LOWER(cp.username) = vh.username
    WHERE ${buildValidCreatorHandleWhereSql(sql)} AND ${buildCreatorProfileDueWhereSql(sql, { forceRefresh: forceAll })};`;
  return Number(row?.cnt || 0);
}

export async function loadDueCreatorMetricsTargets(sql, {
  workspaceId = null, folderId = null, forceAll = false, workerIndex = 0, workerTotal = 1
} = {}) {
  const wTotal = clampInt(workerTotal, 1, 1, MAX_CREATOR_METRICS_SHARDS);
  const wIdx = clampInt(workerIndex, 0, 0, wTotal - 1);
  const shardPred = wTotal > 1 ? sql`AND (ABS(hashtext(vh.username)::bigint) % ${wTotal}) = ${wIdx}` : sql``;
  const rows = await sql`
    WITH ${buildValidHandlesCteSql(sql, { workspaceId, folderId, includePausedWatchlist: forceAll })}
    SELECT vh.username, cp.id, cp.display_name, cp.avatar_url, cp.bio, cp.website_url,
           cp.monthly_reach, cp.profile_views, cp.total_pins, cp.total_boards,
           cp.follower_count, cp.following_count, cp.profile_status, cp.deleted_at, cp.metadata, cp.last_synced_at
    FROM valid_handles vh LEFT JOIN competitor_profiles cp ON LOWER(cp.username) = vh.username
    WHERE ${buildValidCreatorHandleWhereSql(sql)} AND ${buildCreatorProfileDueWhereSql(sql, { forceRefresh: forceAll })} ${shardPred}
    ORDER BY (cp.last_synced_at IS NULL) DESC, cp.last_synced_at ASC NULLS FIRST, vh.username ASC;`;
  return (Array.isArray(rows) ? rows : []).map((r) => {
    const clean = normalizePinterestUsername(r?.username);
    return (clean && isValidCreatorHandle(clean)) ? { ...r, username: clean, id: r?.id != null ? Number(r.id) : null } : null;
  }).filter(Boolean);
}

export async function loadCreatorHistoryBaselinesBatch(sql, competitorIds = []) {
  const cleanIds = Array.from(new Set(
    (Array.isArray(competitorIds) ? competitorIds : []).map(toPositiveIntOrNull).filter((n) => n !== null)
  )).sort((a, b) => a - b);
  const historyMap = new Map();
  if (cleanIds.length === 0) return historyMap;

  const rows = await sql`
    WITH p24 AS (
      SELECT DISTINCT ON (competitor_id) competitor_id, monthly_reach, profile_views, total_pins, total_boards
      FROM competitor_history_snapshots
      WHERE competitor_id = ANY(${cleanIds}::int[]) AND recorded_date < (NOW() AT TIME ZONE 'UTC')::date
      ORDER BY competitor_id, recorded_date DESC
    ),
    b7d AS (
      SELECT DISTINCT ON (competitor_id) competitor_id, monthly_reach, profile_views, total_pins, total_boards
      FROM competitor_history_snapshots
      WHERE competitor_id = ANY(${cleanIds}::int[]) AND recorded_date <= ((NOW() AT TIME ZONE 'UTC')::date - INTERVAL '6 days')::date
      ORDER BY competitor_id, recorded_date DESC
    ),
    earliest AS (
      SELECT DISTINCT ON (competitor_id) competitor_id, monthly_reach, profile_views, total_pins, total_boards
      FROM competitor_history_snapshots
      WHERE competitor_id = ANY(${cleanIds}::int[]) AND recorded_date < (NOW() AT TIME ZONE 'UTC')::date
      ORDER BY competitor_id, recorded_date ASC
    )
    SELECT u.cid AS competitor_id, row_to_json(p24) AS prior_24h,
           COALESCE(row_to_json(b7d), row_to_json(earliest)) AS baseline_7d
    FROM unnest(${cleanIds}::int[]) AS u(cid)
    LEFT JOIN p24 ON p24.competitor_id = u.cid
    LEFT JOIN b7d ON b7d.competitor_id = u.cid
    LEFT JOIN earliest ON earliest.competitor_id = u.cid;
  `;
  for (const r of (Array.isArray(rows) ? rows : [])) {
    historyMap.set(Number(r.competitor_id), { prior24h: r.prior_24h || null, baseline7d: r.baseline_7d || null });
  }
  return historyMap;
}

export async function upsertCreatorProfileMetricsBatch(sql, records = [], { forceRefresh = false } = {}) {
  if (!Array.isArray(records) || records.length === 0) return 0;
  const sorted = [...records]
    .map((r) => ({ ...r, profile_status: r?.profile_status || 'active' }))
    .sort((a, b) => String(a.username).localeCompare(String(b.username)));
  const force = Boolean(forceRefresh);

  const cpReachExpr = () => sql`CASE WHEN EXCLUDED.monthly_reach IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) AND competitor_profiles.monthly_reach > ${PINTEREST_CEILING_VALUE} THEN competitor_profiles.monthly_reach WHEN EXCLUDED.monthly_reach IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN ${PINTEREST_CEILING_VALUE} WHEN EXCLUDED.monthly_reach > 0 THEN EXCLUDED.monthly_reach ELSE competitor_profiles.monthly_reach END`;
  const cpViewsExpr = () => sql`CASE WHEN EXCLUDED.profile_views IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) AND competitor_profiles.profile_views > ${PINTEREST_CEILING_VALUE} THEN competitor_profiles.profile_views WHEN EXCLUDED.profile_views IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN ${PINTEREST_CEILING_VALUE} WHEN EXCLUDED.profile_views > 0 THEN EXCLUDED.profile_views ELSE competitor_profiles.profile_views END`;
  const cpDeltaReach24hExpr = () => sql`CASE WHEN EXCLUDED.monthly_reach IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN 0 ELSE EXCLUDED.delta_reach_24h END`;
  const cpDeltaReach7dExpr = () => sql`CASE WHEN EXCLUDED.monthly_reach IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN 0 ELSE EXCLUDED.reach_delta_7d END`;
  const cpDeltaViews24hExpr = () => sql`CASE WHEN EXCLUDED.profile_views IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN 0 ELSE EXCLUDED.delta_views_24h END`;
  const cpDeltaViews7dExpr = () => sql`CASE WHEN EXCLUDED.profile_views IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN 0 ELSE EXCLUDED.views_delta_7d END`;
  const cpMetaExpr = () => sql`((CASE WHEN jsonb_typeof(competitor_profiles.metadata) = 'object' THEN competitor_profiles.metadata ELSE '{}'::jsonb END) - 'profile_status' - 'profile_metrics_attempted_at') || (CASE WHEN jsonb_typeof(EXCLUDED.metadata) = 'object' THEN EXCLUDED.metadata ELSE '{}'::jsonb END)`;

  const upsertedRows = await sql`
    WITH incoming AS (
      SELECT *
      FROM jsonb_to_recordset(${jsonbParam(sql, sorted)}) AS u(
        username text, display_name text, avatar_url text, bio text, website_url text,
        monthly_reach bigint, delta_reach_24h bigint, reach_delta_7d bigint,
        profile_views bigint, delta_views_24h bigint, views_delta_7d bigint,
        total_pins int, delta_pins_24h int, pins_delta_7d int,
        total_boards int, delta_boards_24h int, boards_delta_7d int,
        follower_count int, following_count int, profile_status text, meta_update jsonb
      )
    ),
    upserted AS (
      INSERT INTO competitor_profiles (
        username, display_name, avatar_url, bio, website_url,
        monthly_reach, delta_reach_24h, reach_delta_7d, profile_views, delta_views_24h, views_delta_7d,
        total_pins, delta_pins_24h, pins_delta_7d, total_boards, delta_boards_24h, boards_delta_7d,
        follower_count, following_count, profile_status, deleted_at, last_synced_at, metadata, created_at, updated_at
      )
      SELECT
        u.username, u.display_name, u.avatar_url, u.bio, u.website_url,
        CASE WHEN u.monthly_reach IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN ${PINTEREST_CEILING_VALUE} ELSE u.monthly_reach END,
        CASE WHEN u.monthly_reach IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN 0 ELSE u.delta_reach_24h END,
        CASE WHEN u.monthly_reach IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN 0 ELSE u.reach_delta_7d END,
        CASE WHEN u.profile_views IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN ${PINTEREST_CEILING_VALUE} ELSE u.profile_views END,
        CASE WHEN u.profile_views IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN 0 ELSE u.delta_views_24h END,
        CASE WHEN u.profile_views IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN 0 ELSE u.views_delta_7d END,
        u.total_pins, u.delta_pins_24h, u.pins_delta_7d, u.total_boards, u.delta_boards_24h, u.boards_delta_7d,
        u.follower_count, u.following_count, COALESCE(NULLIF(u.profile_status, ''), 'active'), NULL, NOW(), COALESCE(u.meta_update, '{}'::jsonb), NOW(), NOW()
      FROM incoming u
      ORDER BY LOWER(u.username) ASC
      ON CONFLICT (username) DO UPDATE SET
        display_name = COALESCE(NULLIF(EXCLUDED.display_name, ''), competitor_profiles.display_name),
        avatar_url = COALESCE(NULLIF(EXCLUDED.avatar_url, ''), competitor_profiles.avatar_url),
        bio = COALESCE(NULLIF(EXCLUDED.bio, ''), competitor_profiles.bio),
        website_url = COALESCE(NULLIF(EXCLUDED.website_url, ''), competitor_profiles.website_url),
        monthly_reach = ${cpReachExpr()},
        delta_reach_24h = ${cpDeltaReach24hExpr()}, reach_delta_7d = ${cpDeltaReach7dExpr()},
        profile_views = ${cpViewsExpr()},
        delta_views_24h = ${cpDeltaViews24hExpr()}, views_delta_7d = ${cpDeltaViews7dExpr()},
        total_pins = CASE WHEN EXCLUDED.total_pins > 0 THEN EXCLUDED.total_pins ELSE competitor_profiles.total_pins END,
        delta_pins_24h = EXCLUDED.delta_pins_24h, pins_delta_7d = EXCLUDED.pins_delta_7d,
        total_boards = CASE WHEN EXCLUDED.total_boards > 0 THEN EXCLUDED.total_boards ELSE competitor_profiles.total_boards END,
        delta_boards_24h = EXCLUDED.delta_boards_24h, boards_delta_7d = EXCLUDED.boards_delta_7d,
        follower_count = CASE WHEN EXCLUDED.follower_count > 0 THEN EXCLUDED.follower_count ELSE competitor_profiles.follower_count END,
        following_count = CASE WHEN EXCLUDED.following_count > 0 THEN EXCLUDED.following_count ELSE competitor_profiles.following_count END,
        profile_status = CASE
          WHEN competitor_profiles.profile_status = 'personal' OR COALESCE(NULLIF(EXCLUDED.profile_status, ''), '') = 'personal' THEN 'personal'
          ELSE COALESCE(NULLIF(EXCLUDED.profile_status, ''), 'active')
        END,
        deleted_at = NULL,
        metadata = ${cpMetaExpr()},
        last_synced_at = NOW(), updated_at = NOW()
      WHERE ${force} = TRUE
        OR competitor_profiles.last_synced_at IS NULL
        OR competitor_profiles.last_synced_at <= NOW() - INTERVAL '15 minutes'
        OR COALESCE(NULLIF(EXCLUDED.display_name, ''), competitor_profiles.display_name) IS DISTINCT FROM competitor_profiles.display_name
        OR COALESCE(NULLIF(EXCLUDED.avatar_url, ''), competitor_profiles.avatar_url) IS DISTINCT FROM competitor_profiles.avatar_url
        OR COALESCE(NULLIF(EXCLUDED.bio, ''), competitor_profiles.bio) IS DISTINCT FROM competitor_profiles.bio
        OR COALESCE(NULLIF(EXCLUDED.website_url, ''), competitor_profiles.website_url) IS DISTINCT FROM competitor_profiles.website_url
        OR (${cpReachExpr()}) IS DISTINCT FROM competitor_profiles.monthly_reach
        OR (${cpDeltaReach24hExpr()}) IS DISTINCT FROM competitor_profiles.delta_reach_24h
        OR (${cpDeltaReach7dExpr()}) IS DISTINCT FROM competitor_profiles.reach_delta_7d
        OR (${cpViewsExpr()}) IS DISTINCT FROM competitor_profiles.profile_views
        OR (${cpDeltaViews24hExpr()}) IS DISTINCT FROM competitor_profiles.delta_views_24h
        OR (${cpDeltaViews7dExpr()}) IS DISTINCT FROM competitor_profiles.views_delta_7d
        OR (CASE WHEN EXCLUDED.total_pins > 0 THEN EXCLUDED.total_pins ELSE competitor_profiles.total_pins END) IS DISTINCT FROM competitor_profiles.total_pins
        OR EXCLUDED.delta_pins_24h IS DISTINCT FROM competitor_profiles.delta_pins_24h
        OR EXCLUDED.pins_delta_7d IS DISTINCT FROM competitor_profiles.pins_delta_7d
        OR (CASE WHEN EXCLUDED.total_boards > 0 THEN EXCLUDED.total_boards ELSE competitor_profiles.total_boards END) IS DISTINCT FROM competitor_profiles.total_boards
        OR EXCLUDED.delta_boards_24h IS DISTINCT FROM competitor_profiles.delta_boards_24h
        OR EXCLUDED.boards_delta_7d IS DISTINCT FROM competitor_profiles.boards_delta_7d
        OR (CASE WHEN EXCLUDED.follower_count > 0 THEN EXCLUDED.follower_count ELSE competitor_profiles.follower_count END) IS DISTINCT FROM competitor_profiles.follower_count
        OR (CASE WHEN EXCLUDED.following_count > 0 THEN EXCLUDED.following_count ELSE competitor_profiles.following_count END) IS DISTINCT FROM competitor_profiles.following_count
        OR COALESCE(NULLIF(EXCLUDED.profile_status, ''), 'active') IS DISTINCT FROM competitor_profiles.profile_status
        OR (${cpMetaExpr()}) IS DISTINCT FROM competitor_profiles.metadata
      RETURNING id, username, monthly_reach, profile_views, follower_count, total_pins, total_boards
    )
    SELECT id, username, monthly_reach, profile_views, follower_count, total_pins, total_boards FROM upserted
    UNION ALL
    SELECT cp.id, cp.username, cp.monthly_reach, cp.profile_views, cp.follower_count, cp.total_pins, cp.total_boards
    FROM incoming inc
    JOIN competitor_profiles cp ON LOWER(cp.username) = LOWER(inc.username)
    WHERE NOT EXISTS (SELECT 1 FROM upserted up WHERE LOWER(up.username) = LOWER(inc.username));
  `;

  const metaByUser = new Map(sorted.map((r) => [String(r.username || '').toLowerCase(), r.snap_meta || {}]));
  const snapRows = (Array.isArray(upsertedRows) ? upsertedRows : [])
    .map((row) => ({
      competitor_id: Number(row.id),
      monthly_reach: Number(row.monthly_reach || 0),
      profile_views: Number(row.profile_views || 0),
      follower_count: Number(row.follower_count || 0),
      total_pins: Number(row.total_pins || 0),
      total_boards: Number(row.total_boards || 0),
      snap_meta: metaByUser.get(String(row.username || '').toLowerCase()) || {}
    }))
    .filter((s) => Number.isInteger(s.competitor_id) && s.competitor_id > 0)
    .sort((a, b) => a.competitor_id - b.competitor_id);

  if (snapRows.length > 0) {
    const snapReachExpr = () => sql`CASE WHEN EXCLUDED.monthly_reach IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) AND competitor_history_snapshots.monthly_reach > ${PINTEREST_CEILING_VALUE} THEN competitor_history_snapshots.monthly_reach WHEN EXCLUDED.monthly_reach IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN ${PINTEREST_CEILING_VALUE} WHEN EXCLUDED.monthly_reach > 0 THEN EXCLUDED.monthly_reach ELSE competitor_history_snapshots.monthly_reach END`;
    const snapViewsExpr = () => sql`CASE WHEN EXCLUDED.profile_views IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) AND competitor_history_snapshots.profile_views > ${PINTEREST_CEILING_VALUE} THEN competitor_history_snapshots.profile_views WHEN EXCLUDED.profile_views IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN ${PINTEREST_CEILING_VALUE} WHEN EXCLUDED.profile_views > 0 THEN EXCLUDED.profile_views ELSE competitor_history_snapshots.profile_views END`;

    await sql`
      INSERT INTO competitor_history_snapshots (
        competitor_id, monthly_reach, profile_views, follower_count, total_pins, total_boards, recorded_date, metadata
      )
      SELECT
        u.competitor_id, u.monthly_reach, u.profile_views, u.follower_count,
        u.total_pins, u.total_boards, (NOW() AT TIME ZONE 'UTC')::date, COALESCE(u.snap_meta, '{}'::jsonb)
      FROM jsonb_to_recordset(${jsonbParam(sql, snapRows)}) AS u(
        competitor_id int, monthly_reach bigint, profile_views bigint,
        follower_count int, total_pins int, total_boards int, snap_meta jsonb
      )
      ORDER BY u.competitor_id ASC
      ON CONFLICT (competitor_id, recorded_date) DO UPDATE SET
        monthly_reach = ${snapReachExpr()},
        profile_views = ${snapViewsExpr()},
        follower_count = CASE WHEN EXCLUDED.follower_count > 0 THEN EXCLUDED.follower_count ELSE competitor_history_snapshots.follower_count END,
        total_pins = CASE WHEN EXCLUDED.total_pins > 0 THEN EXCLUDED.total_pins ELSE competitor_history_snapshots.total_pins END,
        total_boards = CASE WHEN EXCLUDED.total_boards > 0 THEN EXCLUDED.total_boards ELSE competitor_history_snapshots.total_boards END,
        metadata = (CASE WHEN jsonb_typeof(competitor_history_snapshots.metadata) = 'object' THEN competitor_history_snapshots.metadata ELSE '{}'::jsonb END)
          || (CASE WHEN jsonb_typeof(EXCLUDED.metadata) = 'object' THEN EXCLUDED.metadata ELSE '{}'::jsonb END)
      WHERE (${snapReachExpr()}) IS DISTINCT FROM competitor_history_snapshots.monthly_reach
        OR (${snapViewsExpr()}) IS DISTINCT FROM competitor_history_snapshots.profile_views
        OR (CASE WHEN EXCLUDED.follower_count > 0 THEN EXCLUDED.follower_count ELSE competitor_history_snapshots.follower_count END) IS DISTINCT FROM competitor_history_snapshots.follower_count
        OR (CASE WHEN EXCLUDED.total_pins > 0 THEN EXCLUDED.total_pins ELSE competitor_history_snapshots.total_pins END) IS DISTINCT FROM competitor_history_snapshots.total_pins
        OR (CASE WHEN EXCLUDED.total_boards > 0 THEN EXCLUDED.total_boards ELSE competitor_history_snapshots.total_boards END) IS DISTINCT FROM competitor_history_snapshots.total_boards;
    `;
  }

  await deleteCreatorProfileNegCacheBatch(sql, sorted.map((r) => r.username));
  return snapRows.length;
}
