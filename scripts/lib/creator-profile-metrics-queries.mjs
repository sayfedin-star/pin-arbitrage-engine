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
import { trackedCreatorPinWatchlistGuardSql } from '../../src/lib/sql-guards.mjs';
import {
  isValidCreatorHandle,
  normalizePinterestUsername
} from '../../src/domain/normalizers.mjs';
import {
  PINTEREST_CLAMP_VALUE,
  PINTEREST_CEILING_VALUE
} from '../../src/core/pinterest/pin-metrics.mjs';
import { buildNotDismissedInFolderSql } from '../../src/modules/newborn/provenance-sql-helpers.mjs';
import {
  buildValidCreatorHandleWhereSql,
  buildCreatorProfileDueWhereSql,
  deleteCreatorProfileNegCacheBatch
} from '../../src/modules/fanout/creator-metrics-due-sql.mjs';
import { clampInt, toPositiveIntOrNull } from './fleet-matrix.mjs';

import { toCanonicalFleetProfileFields } from './creator-profile-metrics-record.mjs';

export { buildCreatorProfileMetricRecord } from './creator-profile-metrics-record.mjs';

export const MAX_CREATOR_METRICS_SHARDS = 20;

export function computeCreatorMetricsShardCount(dueCount) {
  const parsed = Number(dueCount);
  if (!Number.isFinite(parsed)) return 0;
  const n = Math.floor(parsed);
  if (n <= 0) return 0;
  return Math.min(MAX_CREATOR_METRICS_SHARDS, n);
}

function buildActiveSurfaceHandlesCteSql(sql, { workspaceId = null, folderId = null } = {}) {
  const wid = toPositiveIntOrNull(workspaceId);
  const fid = toPositiveIntOrNull(folderId);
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
          OR EXISTS (SELECT 1 FROM workspace_watchlist ww_w WHERE ww_w.workspace_id = wctp.workspace_id AND ww_w.entity_type = 'creator' AND ww_w.entity_key = cp.username AND ww_w.is_paused = FALSE)
        )
        AND ${trackedCreatorPinWatchlistGuardSql(sql, { wctpAlias: 'wctp', cpAlias: 'cp' })}
      UNION
      SELECT ww.entity_key
      FROM workspace_watchlist ww
      WHERE ww.entity_type = 'creator' ${wwFolder} AND (${wid}::int IS NULL OR ww.workspace_id = ${wid})
        AND COALESCE(ww.is_paused, FALSE) = FALSE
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
        AND COALESCE(ww.is_paused, FALSE) = FALSE AND ${livePinSql}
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
    WITH ${buildValidHandlesCteSql(sql, { workspaceId, folderId })}
    SELECT COUNT(*)::int AS cnt FROM valid_handles vh LEFT JOIN competitor_profiles cp ON cp.username = vh.username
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
    WITH ${buildValidHandlesCteSql(sql, { workspaceId, folderId })}
    SELECT vh.username, cp.id, cp.display_name, cp.avatar_url, cp.bio, cp.website_url,
           cp.monthly_reach, cp.profile_views, cp.total_pins, cp.total_boards,
           cp.follower_count, cp.following_count, cp.profile_status, cp.deleted_at, cp.metadata, cp.last_synced_at
    FROM valid_handles vh LEFT JOIN competitor_profiles cp ON cp.username = vh.username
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
    WITH bounds AS (
      SELECT (NOW() AT TIME ZONE 'UTC')::date AS d_today,
             ((NOW() AT TIME ZONE 'UTC')::date - 6) AS d_7d
    ),
    ranked AS (
      SELECT
        chs.competitor_id, chs.monthly_reach, chs.profile_views, chs.total_pins, chs.total_boards,
        (ROW_NUMBER() OVER w_desc = 1) AS is_p24,
        (chs.recorded_date <= b.d_7d AND COALESCE(LAG(chs.recorded_date) OVER w_desc > b.d_7d, TRUE)) AS is_b7d,
        (LEAD(chs.recorded_date) OVER w_desc IS NULL) AS is_earliest
      FROM competitor_history_snapshots chs
      CROSS JOIN bounds b
      WHERE chs.competitor_id = ANY(${cleanIds}::int[])
        AND chs.recorded_date < b.d_today
      WINDOW w_desc AS (PARTITION BY chs.competitor_id ORDER BY chs.recorded_date DESC)
    ),
    picked AS (
      SELECT
        r.competitor_id, r.is_p24, r.is_b7d, r.is_earliest,
        json_build_object(
          'competitor_id', r.competitor_id,
          'monthly_reach', r.monthly_reach,
          'profile_views', r.profile_views,
          'total_pins', r.total_pins,
          'total_boards', r.total_boards
        ) AS snap_json
      FROM ranked r
      WHERE r.is_p24 OR r.is_b7d OR r.is_earliest
    ),
    per_comp AS (
      SELECT
        p.competitor_id,
        (ARRAY_AGG(p.snap_json) FILTER (WHERE p.is_p24))[1] AS prior_24h,
        COALESCE(
          (ARRAY_AGG(p.snap_json) FILTER (WHERE p.is_b7d))[1],
          (ARRAY_AGG(p.snap_json) FILTER (WHERE p.is_earliest))[1]
        ) AS baseline_7d
      FROM picked p
      GROUP BY p.competitor_id
    )
    SELECT u.cid AS competitor_id, pc.prior_24h, pc.baseline_7d
    FROM unnest(${cleanIds}::int[]) AS u(cid)
    LEFT JOIN per_comp pc ON pc.competitor_id = u.cid;
  `;
  for (const r of (Array.isArray(rows) ? rows : [])) {
    historyMap.set(Number(r.competitor_id), { prior24h: r.prior_24h || null, baseline7d: r.baseline_7d || null });
  }
  return historyMap;
}

/**
 * Personal churn (BUG-PERSONAL-CHURN-INTEGRITY fleet sink): flips existing creators to `personal`
 * (`deleted_at = NULL`, row kept as tombstone cache) and atomically unlinks them from every campaign.
 */
export async function markExistingCreatorsPersonalChurn(sql, competitorIds = []) {
  const ids = Array.from(new Set((Array.isArray(competitorIds) ? competitorIds : []).map(toPositiveIntOrNull).filter((n) => n !== null))).sort((a, b) => a - b);
  if (ids.length === 0) return { churned_count: 0, unlinked_count: 0 };
  const [row] = await sql`
    WITH churned AS (
      UPDATE competitor_profiles
      SET profile_status = 'personal', deleted_at = NULL, last_synced_at = NOW(), updated_at = NOW()
      WHERE id = ANY(${ids}::int[])
      RETURNING id
    ), unlinked AS (
      DELETE FROM folder_competitor_items WHERE competitor_id = ANY(${ids}::int[]) RETURNING id
    )
    SELECT (SELECT COUNT(*) FROM churned)::int AS churned_count, (SELECT COUNT(*) FROM unlinked)::int AS unlinked_count;`;
  return { churned_count: Number(row?.churned_count || 0), unlinked_count: Number(row?.unlinked_count || 0) };
}

export async function upsertCreatorProfileMetricsBatch(sql, records = [], { forceRefresh = false } = {}) {
  if (!Array.isArray(records) || records.length === 0) return 0;
  const byUser = new Map();
  for (const r of records) {
    const username = normalizePinterestUsername(r?.username);
    if (username) byUser.set(username, { ...r, username, ...toCanonicalFleetProfileFields(r) });
  }
  const sorted = [...byUser.values()].sort((a, b) => a.username.localeCompare(b.username));
  if (sorted.length === 0) return 0;
  const force = Boolean(forceRefresh);

  const cpReachExpr = () => sql`CASE WHEN EXCLUDED.monthly_reach IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) AND competitor_profiles.monthly_reach > ${PINTEREST_CEILING_VALUE} THEN competitor_profiles.monthly_reach WHEN EXCLUDED.monthly_reach IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN ${PINTEREST_CEILING_VALUE} WHEN EXCLUDED.monthly_reach > 0 THEN EXCLUDED.monthly_reach ELSE competitor_profiles.monthly_reach END`;
  const cpViewsExpr = () => sql`CASE WHEN EXCLUDED.profile_views IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) AND competitor_profiles.profile_views > ${PINTEREST_CEILING_VALUE} THEN competitor_profiles.profile_views WHEN EXCLUDED.profile_views IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN ${PINTEREST_CEILING_VALUE} WHEN EXCLUDED.profile_views > 0 THEN EXCLUDED.profile_views ELSE competitor_profiles.profile_views END`;
  const cpDeltaReach24hExpr = () => sql`CASE WHEN EXCLUDED.monthly_reach IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN 0 ELSE EXCLUDED.delta_reach_24h END`;
  const cpDeltaReach7dExpr = () => sql`CASE WHEN EXCLUDED.monthly_reach IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN 0 ELSE EXCLUDED.reach_delta_7d END`;
  const cpDeltaViews24hExpr = () => sql`CASE WHEN EXCLUDED.profile_views IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN 0 ELSE EXCLUDED.delta_views_24h END`;
  const cpDeltaViews7dExpr = () => sql`CASE WHEN EXCLUDED.profile_views IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN 0 ELSE EXCLUDED.views_delta_7d END`;
  const cpMetaExpr = () => sql`((CASE WHEN jsonb_typeof(competitor_profiles.metadata) = 'object' THEN competitor_profiles.metadata ELSE '{}'::jsonb END) - 'profile_metrics_attempted_at') || (CASE WHEN jsonb_typeof(EXCLUDED.metadata) = 'object' THEN EXCLUDED.metadata ELSE '{}'::jsonb END)`;
  const cpDeletedAtExpr = () => sql`CASE WHEN EXCLUDED.profile_status = 'removed_404' THEN COALESCE(competitor_profiles.deleted_at, NOW()) ELSE NULL END`;
  const cpLastPinExpr = () => sql`GREATEST(competitor_profiles.last_pin_at, EXCLUDED.last_pin_at)`;

  const upsertedRows = await sql`
    WITH incoming AS (
      SELECT *
      FROM jsonb_to_recordset(${jsonbParam(sql, sorted)}) AS u(
        username text, display_name text, avatar_url text, bio text, website_url text,
        monthly_reach bigint, delta_reach_24h bigint, reach_delta_7d bigint,
        profile_views bigint, delta_views_24h bigint, views_delta_7d bigint,
        total_pins int, delta_pins_24h int, pins_delta_7d int,
        total_boards int, delta_boards_24h int, boards_delta_7d int,
        follower_count int, following_count int, profile_status text, last_pin_at timestamptz, meta_update jsonb
      )
    ),
    upserted AS (
      INSERT INTO competitor_profiles (
        username, display_name, avatar_url, bio, website_url,
        monthly_reach, delta_reach_24h, reach_delta_7d, profile_views, delta_views_24h, views_delta_7d,
        total_pins, delta_pins_24h, pins_delta_7d, total_boards, delta_boards_24h, boards_delta_7d,
        follower_count, following_count, profile_status, deleted_at, last_pin_at, last_synced_at, metadata, created_at, updated_at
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
        u.follower_count, u.following_count, u.profile_status, CASE WHEN u.profile_status = 'removed_404' THEN NOW() ELSE NULL END,
        u.last_pin_at, NOW(), COALESCE(u.meta_update, '{}'::jsonb), NOW(), NOW()
      FROM incoming u
      ORDER BY u.username ASC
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
        profile_status = EXCLUDED.profile_status,
        deleted_at = ${cpDeletedAtExpr()},
        last_pin_at = ${cpLastPinExpr()},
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
        OR EXCLUDED.profile_status IS DISTINCT FROM competitor_profiles.profile_status
        OR (${cpDeletedAtExpr()}) IS DISTINCT FROM competitor_profiles.deleted_at
        OR (${cpLastPinExpr()}) IS DISTINCT FROM competitor_profiles.last_pin_at
        OR (${cpMetaExpr()}) IS DISTINCT FROM competitor_profiles.metadata
      RETURNING id, username, monthly_reach, profile_views, follower_count, total_pins, total_boards
    )
    SELECT id, username, monthly_reach, profile_views, follower_count, total_pins, total_boards FROM upserted
    UNION ALL
    SELECT cp.id, cp.username, cp.monthly_reach, cp.profile_views, cp.follower_count, cp.total_pins, cp.total_boards
    FROM incoming inc
    JOIN competitor_profiles cp ON cp.username = inc.username
    WHERE NOT EXISTS (SELECT 1 FROM upserted up WHERE up.username = inc.username);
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
