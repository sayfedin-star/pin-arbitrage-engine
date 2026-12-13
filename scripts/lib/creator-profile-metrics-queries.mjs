/**
 * scripts/lib/creator-profile-metrics-queries.mjs
 *
 * Prong 1 Zero-Cookie Creator Profile Metrics SQL Discovery, History Baseline Loader,
 * and Atomic Profile + Snapshot Upsert Helpers (`< 300 LOC`).
 *
 * Strictly scoped to accepted/active discovery surfaces (1-to-1 parity with
 * `entity-lifecycle.mjs` and `reconcile-v6-wave4-dml.mjs`):
 *   - `folder_competitor_items`
 *   - `workspace_watchlist` (`entity_type IN ('creator', 'pin')`)
 *   - `workspace_creator_tracked_pins`
 *   - Active SERP & Displaced Vault `keyword_serp_positions` (owned via `workspace_keywords`
 *     or `keyword_folder_items` + `keyword_folders`, excluding `keyword_ignored_pins`)
 *   - Active `campaign_tracked_pins` (`is_active = TRUE`)
 *   - Non-discarded `workspace_newborn_pins` (`COALESCE(stage, '') <> 'discarded'`)
 * STRICTLY EXCLUDES raw unpromoted `candidate_graph_nodes` and NEVER writes `workspace_watchlist`.
 */

import { liveMasterPinPredicateSql } from '../../src/lib/live-pin-sql.mjs';
import {
  isValidCreatorHandle,
  normalizePinterestUsername
} from '../../src/domain/normalizers.mjs';
import { buildNotDismissedInFolderSql } from '../../src/modules/newborn/provenance-sql-helpers.mjs';
import {
  buildValidCreatorHandleWhereSql,
  buildCreatorProfileDueWhereSql
} from '../../src/modules/fanout/creator-metrics-due-sql.mjs';

export { upsertCreatorProfileMetricsBatch } from './creator-profile-metrics-persist.mjs';

export const MAX_CREATOR_METRICS_SHARDS = 6;

export function computeCreatorMetricsShardCount(dueCount) {
  const n = Math.max(0, Math.floor(Number(dueCount) || 0));
  if (n === 0) return 0;
  if (n <= 50) return 1;
  return Math.min(MAX_CREATOR_METRICS_SHARDS, Math.max(1, Math.ceil(n / 60)));
}

function buildActiveSurfaceHandlesCteSql(sql, { workspaceId = null, folderId = null, includePausedWatchlist = false } = {}) {
  const wid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;
  const fid = Number.isInteger(Number(folderId)) && Number(folderId) > 0 ? Number(folderId) : null;
  const incPaused = Boolean(includePausedWatchlist);
  const livePinSql = liveMasterPinPredicateSql(sql, 'ump');

  if (fid !== null) {
    return sql`
      raw_handles(raw_username) AS (
        SELECT cp.username
        FROM folder_competitor_items fci
        JOIN competitor_profiles cp ON cp.id = fci.competitor_id
        WHERE fci.folder_id = ${fid}
          AND fci.is_active = TRUE
          AND (${wid}::int IS NULL OR fci.workspace_id = ${wid})
        UNION
        SELECT cp.username
        FROM workspace_creator_tracked_pins wctp
        JOIN competitor_profiles cp ON cp.id = wctp.competitor_id
        WHERE wctp.source_folder_id = ${fid}
          AND wctp.is_active = TRUE
          AND (${wid}::int IS NULL OR wctp.workspace_id = ${wid})
          AND (
            EXISTS (SELECT 1 FROM folder_competitor_items fci_w WHERE fci_w.workspace_id = wctp.workspace_id AND fci_w.competitor_id = wctp.competitor_id AND fci_w.is_active = TRUE)
            OR EXISTS (SELECT 1 FROM workspace_watchlist ww_w WHERE ww_w.workspace_id = wctp.workspace_id AND ww_w.entity_type = 'creator' AND LOWER(ww_w.entity_key) = LOWER(cp.username))
          )
        UNION
        SELECT ww.entity_key
        FROM workspace_watchlist ww
        WHERE ww.entity_type = 'creator'
          AND ww.added_from_folder_id = ${fid}
          AND (${wid}::int IS NULL OR ww.workspace_id = ${wid})
          AND (${incPaused}::boolean = TRUE OR COALESCE(ww.is_paused, FALSE) = FALSE)
        UNION
        SELECT ump.creator_username
        FROM keyword_folder_items kfi
        JOIN keyword_folders kf ON kf.id = kfi.folder_id
        JOIN keyword_serp_positions ksp
          ON ksp.workspace_id = kfi.workspace_id
         AND ksp.keyword_id = kfi.keyword_id
        JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
        WHERE kfi.folder_id = ${fid}
          AND kfi.is_active = TRUE
          AND ${livePinSql}
          AND (${wid}::int IS NULL OR (kfi.workspace_id = ${wid} AND kf.workspace_id = ${wid}))
          AND NOT EXISTS (
            SELECT 1 FROM keyword_ignored_pins kip
            WHERE kip.workspace_id = ksp.workspace_id
              AND kip.keyword_id = ksp.keyword_id
              AND kip.pin_id = ksp.pin_id
          )
        UNION
        SELECT ump.creator_username
        FROM campaign_tracked_pins ctp
        JOIN universal_master_pins ump ON ump.pin_id = ctp.pin_id
        WHERE ctp.folder_id = ${fid}
          AND ctp.is_active = TRUE
          AND ${livePinSql}
          AND (${wid}::int IS NULL OR ctp.workspace_id = ${wid})
        UNION
        SELECT ump.creator_username
        FROM workspace_newborn_pins wnp
        JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
        WHERE wnp.folder_id = ${fid}
          AND COALESCE(wnp.stage, '') <> 'discarded'
          ${fid !== null ? sql`AND ${buildNotDismissedInFolderSql(sql, fid, 'wnp')}` : sql``}
          AND ${livePinSql}
          AND (${wid}::int IS NULL OR wnp.workspace_id = ${wid})
        UNION
        SELECT ump.creator_username
        FROM workspace_watchlist ww
        JOIN universal_master_pins ump
          ON ww.entity_type = 'pin' AND ww.entity_key = ump.pin_id
        WHERE ww.added_from_folder_id = ${fid}
          AND (${incPaused}::boolean = TRUE OR COALESCE(ww.is_paused, FALSE) = FALSE)
          AND ${livePinSql}
          AND (${wid}::int IS NULL OR ww.workspace_id = ${wid})
      )
    `;
  }

  return sql`
    raw_handles(raw_username) AS (
      SELECT cp.username
      FROM folder_competitor_items fci
      JOIN competitor_profiles cp ON cp.id = fci.competitor_id
      WHERE fci.is_active = TRUE
        AND (${wid}::int IS NULL OR fci.workspace_id = ${wid})
      UNION
      SELECT ww.entity_key
      FROM workspace_watchlist ww
      WHERE ww.entity_type = 'creator'
        AND (${wid}::int IS NULL OR ww.workspace_id = ${wid})
        AND (${incPaused}::boolean = TRUE OR COALESCE(ww.is_paused, FALSE) = FALSE)
      UNION
      SELECT cp.username
      FROM workspace_creator_tracked_pins wctp
      JOIN competitor_profiles cp ON cp.id = wctp.competitor_id
      WHERE wctp.is_active = TRUE
        AND (${wid}::int IS NULL OR wctp.workspace_id = ${wid})
        AND (
          EXISTS (SELECT 1 FROM folder_competitor_items fci_w WHERE fci_w.workspace_id = wctp.workspace_id AND fci_w.competitor_id = wctp.competitor_id AND fci_w.is_active = TRUE)
          OR EXISTS (SELECT 1 FROM workspace_watchlist ww_w WHERE ww_w.workspace_id = wctp.workspace_id AND ww_w.entity_type = 'creator' AND LOWER(ww_w.entity_key) = LOWER(cp.username))
        )
      UNION
      SELECT ump.creator_username
      FROM keyword_serp_positions ksp
      JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
      WHERE (${wid}::int IS NULL OR ksp.workspace_id = ${wid})
        AND ${livePinSql}
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ksp.workspace_id
            AND kip.keyword_id = ksp.keyword_id
            AND kip.pin_id = ksp.pin_id
        )
        AND (
          EXISTS (
            SELECT 1 FROM workspace_keywords wk
            WHERE wk.workspace_id = ksp.workspace_id
              AND wk.keyword_id = ksp.keyword_id
              AND wk.is_active = TRUE
          )
          OR EXISTS (
            SELECT 1 FROM keyword_folder_items kfi
            JOIN keyword_folders kf ON kf.id = kfi.folder_id
            WHERE kfi.workspace_id = ksp.workspace_id
              AND kfi.keyword_id = ksp.keyword_id
              AND kfi.is_active = TRUE
              AND kf.workspace_id = ksp.workspace_id
          )
        )
      UNION
      SELECT ump.creator_username
      FROM campaign_tracked_pins ctp
      JOIN universal_master_pins ump ON ump.pin_id = ctp.pin_id
      WHERE ctp.is_active = TRUE
        AND ${livePinSql}
        AND (${wid}::int IS NULL OR ctp.workspace_id = ${wid})
      UNION
      SELECT ump.creator_username
      FROM workspace_newborn_pins wnp
      JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
      WHERE COALESCE(wnp.stage, '') <> 'discarded'
        AND ${livePinSql}
        AND (${wid}::int IS NULL OR wnp.workspace_id = ${wid})
      UNION
      SELECT ump.creator_username
      FROM workspace_watchlist ww
      JOIN universal_master_pins ump
        ON ww.entity_type = 'pin' AND ww.entity_key = ump.pin_id
      WHERE (${wid}::int IS NULL OR ww.workspace_id = ${wid})
        AND (${incPaused}::boolean = TRUE OR COALESCE(ww.is_paused, FALSE) = FALSE)
        AND ${livePinSql}
    )
  `;
}

export async function countDueCreatorMetricsTargets(sql, {
  workspaceId = null, folderId = null, forceAll = false
} = {}) {
  const handlesCte = buildActiveSurfaceHandlesCteSql(sql, {
    workspaceId, folderId, includePausedWatchlist: forceAll
  });
  const validPred = buildValidCreatorHandleWhereSql(sql);
  const duePred = buildCreatorProfileDueWhereSql(sql, { forceRefresh: forceAll });
  const [row] = await sql`
    WITH ${handlesCte},
    valid_handles AS (
      SELECT DISTINCT LOWER(TRIM(REPLACE(COALESCE(raw_username, ''), '@', ''))) AS username
      FROM raw_handles
      WHERE BTRIM(COALESCE(raw_username, '')) <> ''
    )
    SELECT COUNT(*)::int AS cnt
    FROM valid_handles vh
    LEFT JOIN competitor_profiles cp ON LOWER(cp.username) = vh.username
    WHERE ${validPred}
      AND ${duePred};
  `;
  return Number(row?.cnt || 0);
}

export async function loadDueCreatorMetricsTargets(sql, {
  workspaceId = null, folderId = null, forceAll = false,
  workerIndex = 0, workerTotal = 1
} = {}) {
  const wTotal = Math.max(1, Math.min(MAX_CREATOR_METRICS_SHARDS, Number(workerTotal) || 1));
  const wIdx = Math.max(0, Math.min(wTotal - 1, Number(workerIndex) || 0));
  const handlesCte = buildActiveSurfaceHandlesCteSql(sql, {
    workspaceId, folderId, includePausedWatchlist: forceAll
  });
  const validPred = buildValidCreatorHandleWhereSql(sql);
  const duePred = buildCreatorProfileDueWhereSql(sql, { forceRefresh: forceAll });
  const shardPred = wTotal > 1
    ? sql`AND (ABS(hashtext(vh.username)::bigint) % ${wTotal}) = ${wIdx}`
    : sql``;

  const rows = await sql`
    WITH ${handlesCte},
    valid_handles AS (
      SELECT DISTINCT LOWER(TRIM(REPLACE(COALESCE(raw_username, ''), '@', ''))) AS username
      FROM raw_handles
      WHERE BTRIM(COALESCE(raw_username, '')) <> ''
    )
    SELECT
      vh.username,
      cp.id,
      cp.display_name,
      cp.avatar_url,
      cp.bio,
      cp.website_url,
      cp.monthly_reach,
      cp.profile_views,
      cp.total_pins,
      cp.total_boards,
      cp.follower_count,
      cp.following_count,
      cp.activity_status,
      cp.metadata,
      cp.last_synced_at
    FROM valid_handles vh
    LEFT JOIN competitor_profiles cp ON LOWER(cp.username) = vh.username
    WHERE ${validPred}
      AND ${duePred}
      ${shardPred}
    ORDER BY (cp.last_synced_at IS NULL) DESC, cp.last_synced_at ASC NULLS FIRST, vh.username ASC;
  `;

  return (Array.isArray(rows) ? rows : [])
    .map((r) => {
      const clean = normalizePinterestUsername(r?.username);
      if (!clean || !isValidCreatorHandle(clean)) return null;
      return { ...r, username: clean, id: r?.id != null ? Number(r.id) : null };
    })
    .filter(Boolean);
}

export async function loadCreatorHistoryBaselinesBatch(sql, competitorIds = []) {
  const cleanIds = Array.from(new Set(
    (Array.isArray(competitorIds) ? competitorIds : [])
      .map(Number)
      .filter((n) => Number.isInteger(n) && n > 0)
  )).sort((a, b) => a - b);
  const historyMap = new Map();
  if (cleanIds.length === 0) return historyMap;

  const rows = await sql`
    WITH p24 AS (
      SELECT DISTINCT ON (competitor_id)
        competitor_id, monthly_reach, profile_views, total_pins, total_boards
      FROM competitor_history_snapshots
      WHERE competitor_id = ANY(${cleanIds}::int[])
        AND recorded_date < (NOW() AT TIME ZONE 'UTC')::date
      ORDER BY competitor_id, recorded_date DESC
    ),
    b7d AS (
      SELECT DISTINCT ON (competitor_id)
        competitor_id, monthly_reach, profile_views, total_pins, total_boards
      FROM competitor_history_snapshots
      WHERE competitor_id = ANY(${cleanIds}::int[])
        AND recorded_date <= ((NOW() AT TIME ZONE 'UTC')::date - INTERVAL '6 days')::date
      ORDER BY competitor_id, recorded_date DESC
    ),
    earliest AS (
      SELECT DISTINCT ON (competitor_id)
        competitor_id, monthly_reach, profile_views, total_pins, total_boards
      FROM competitor_history_snapshots
      WHERE competitor_id = ANY(${cleanIds}::int[])
        AND recorded_date < (NOW() AT TIME ZONE 'UTC')::date
      ORDER BY competitor_id, recorded_date ASC
    )
    SELECT
      u.cid AS competitor_id,
      row_to_json(p24) AS prior_24h,
      COALESCE(row_to_json(b7d), row_to_json(earliest)) AS baseline_7d
    FROM unnest(${cleanIds}::int[]) AS u(cid)
    LEFT JOIN p24 ON p24.competitor_id = u.cid
    LEFT JOIN b7d ON b7d.competitor_id = u.cid
    LEFT JOIN earliest ON earliest.competitor_id = u.cid;
  `;
  for (const r of (Array.isArray(rows) ? rows : [])) {
    historyMap.set(Number(r.competitor_id), {
      prior24h: r.prior_24h || null,
      baseline7d: r.baseline_7d || null
    });
  }
  return historyMap;
}
