/**
 * scripts/lib/creator-fleet-helpers.mjs
 *
 * Extracted SQL queries, ceiling healing, pause guards, and telemetry counters
 * for `scripts/creator-fleet.mjs`.
 */

import { PINTEREST_CLAMP_VALUE, PINTEREST_CEILING_VALUE } from '../../src/core/pinterest/pin-metrics.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { normalizePinterestUsername } from '../../src/domain/normalizers.mjs';
import {
  activeCreatorFolderFilterSql,
  watchlistCreatorActivePredicateSql
} from '../../src/lib/sql-guards.mjs';
import { creatorNotRemoved404Sql, lookupCreatorNonBusinessCacheBatch } from '../../src/modules/workspaces/creator-metrics-due-sql.mjs';
import { creatorNotPersonalStatusSql } from '../../src/modules/workspaces/entity-status-sql.mjs';
import { redactCreator } from '../../src/lib/ci-redaction.mjs';
import { toPositiveIntOrNull } from './fleet-matrix.mjs';
import {
  stage2TrackedPinEligibilitySql,
  stage2FolderEligibilityJoinsSql,
  stage2FolderEligibilityWhereSql
} from './creator-velocity-context.mjs';
import {
  parseTargetAccountsCsv,
  queryConsolidateCreatorMatrix,
  queryConsolidateTopRisingPins
} from './creator-fleet-consolidate-queries.mjs';

export { parseTargetAccountsCsv, queryConsolidateCreatorMatrix, queryConsolidateTopRisingPins };

export async function healCreatorCeilings(sql, { includeSnapshots = false } = {}) {
  try {
    await sql`
      WITH locked AS (
        SELECT id
        FROM competitor_profiles
        WHERE
          monthly_reach = ${PINTEREST_CLAMP_VALUE}
          OR profile_views = ${PINTEREST_CLAMP_VALUE}
          OR (monthly_reach IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) AND (delta_reach_24h <> 0 OR delta_reach_3d <> 0 OR reach_delta_7d <> 0))
          OR (monthly_reach - delta_reach_24h) IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE})
          OR (monthly_reach - delta_reach_3d) IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE})
          OR (monthly_reach - reach_delta_7d) IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE})
          OR (profile_views IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) AND (delta_views_24h <> 0 OR delta_views_3d <> 0 OR views_delta_7d <> 0))
          OR (profile_views - delta_views_24h) IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE})
          OR (profile_views - delta_views_3d) IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE})
          OR (profile_views - views_delta_7d) IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE})
        ORDER BY username ASC
        FOR NO KEY UPDATE
      )
      UPDATE competitor_profiles AS cp
      SET
        monthly_reach = CASE WHEN cp.monthly_reach = ${PINTEREST_CLAMP_VALUE} THEN ${PINTEREST_CEILING_VALUE} ELSE cp.monthly_reach END,
        profile_views = CASE WHEN cp.profile_views = ${PINTEREST_CLAMP_VALUE} THEN ${PINTEREST_CEILING_VALUE} ELSE cp.profile_views END,
        delta_reach_24h = CASE WHEN (cp.monthly_reach IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) AND cp.delta_reach_24h <> 0) OR (cp.monthly_reach - cp.delta_reach_24h) IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN 0 ELSE cp.delta_reach_24h END,
        reach_delta_7d = CASE WHEN (cp.monthly_reach IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) AND cp.reach_delta_7d <> 0) OR (cp.monthly_reach - cp.reach_delta_7d) IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN 0 ELSE cp.reach_delta_7d END,
        delta_views_24h = CASE WHEN (cp.profile_views IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) AND cp.delta_views_24h <> 0) OR (cp.profile_views - cp.delta_views_24h) IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN 0 ELSE cp.delta_views_24h END,
        views_delta_7d = CASE WHEN (cp.profile_views IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) AND cp.views_delta_7d <> 0) OR (cp.profile_views - cp.views_delta_7d) IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN 0 ELSE cp.views_delta_7d END,
        delta_reach_3d = CASE WHEN (cp.monthly_reach IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) AND cp.delta_reach_3d <> 0) OR (cp.monthly_reach - cp.delta_reach_3d) IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN 0 ELSE cp.delta_reach_3d END,
        delta_views_3d = CASE WHEN (cp.profile_views IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) AND cp.delta_views_3d <> 0) OR (cp.profile_views - cp.delta_views_3d) IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN 0 ELSE cp.delta_views_3d END
      FROM locked l
      WHERE cp.id = l.id;
    `;

    if (includeSnapshots) {
      const noLaterSub10mReachSql = sql`NOT EXISTS (
        SELECT 1 FROM competitor_history_snapshots chs_drop
        WHERE chs_drop.competitor_id = chs.competitor_id
          AND chs_drop.recorded_date > chs.recorded_date
          AND chs_drop.monthly_reach > 0
          AND chs_drop.monthly_reach < ${PINTEREST_CLAMP_VALUE}
      )`;
      const noLaterSub10mViewsSql = sql`NOT EXISTS (
        SELECT 1 FROM competitor_history_snapshots chs_drop
        WHERE chs_drop.competitor_id = chs.competitor_id
          AND chs_drop.recorded_date > chs.recorded_date
          AND chs_drop.profile_views > 0
          AND chs_drop.profile_views < ${PINTEREST_CLAMP_VALUE}
      )`;
      await sql`
        UPDATE competitor_history_snapshots chs
        SET
          monthly_reach = CASE
            WHEN chs.monthly_reach = 0 AND cp.monthly_reach > 0 THEN cp.monthly_reach
            WHEN chs.monthly_reach IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE})
              AND cp.monthly_reach > ${PINTEREST_CEILING_VALUE}
              AND ${noLaterSub10mReachSql} THEN cp.monthly_reach
            WHEN chs.monthly_reach = ${PINTEREST_CLAMP_VALUE} THEN ${PINTEREST_CEILING_VALUE}
            ELSE chs.monthly_reach
          END,
          profile_views = CASE
            WHEN chs.profile_views = 0 AND cp.profile_views > 0 THEN cp.profile_views
            WHEN chs.profile_views IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE})
              AND cp.profile_views > ${PINTEREST_CEILING_VALUE}
              AND ${noLaterSub10mViewsSql} THEN cp.profile_views
            WHEN chs.profile_views = ${PINTEREST_CLAMP_VALUE} THEN ${PINTEREST_CEILING_VALUE}
            ELSE chs.profile_views
          END,
          total_pins = CASE WHEN chs.total_pins = 0 AND cp.total_pins > 0 THEN cp.total_pins ELSE chs.total_pins END,
          total_boards = CASE WHEN chs.total_boards = 0 AND cp.total_boards > 0 THEN cp.total_boards ELSE chs.total_boards END
        FROM competitor_profiles cp
        WHERE chs.competitor_id = cp.id
          AND chs.recorded_date >= ((NOW() AT TIME ZONE 'UTC')::date - 7)
          AND (
            (chs.monthly_reach = 0 AND cp.monthly_reach > 0)
            OR (chs.profile_views = 0 AND cp.profile_views > 0)
            OR (chs.total_pins = 0 AND cp.total_pins > 0)
            OR (chs.total_boards = 0 AND cp.total_boards > 0)
            OR chs.monthly_reach = ${PINTEREST_CLAMP_VALUE}
            OR chs.profile_views = ${PINTEREST_CLAMP_VALUE}
            OR (chs.monthly_reach IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) AND cp.monthly_reach > ${PINTEREST_CEILING_VALUE} AND ${noLaterSub10mReachSql})
            OR (chs.profile_views IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) AND cp.profile_views > ${PINTEREST_CEILING_VALUE} AND ${noLaterSub10mViewsSql})
          );
      `;
      await sql`
        INSERT INTO competitor_history_snapshots (
          competitor_id, monthly_reach, profile_views, follower_count,
          total_pins, total_boards, recorded_date, metadata
        )
        SELECT
          cp.id, cp.monthly_reach, cp.profile_views, cp.follower_count,
          cp.total_pins, cp.total_boards, (NOW() AT TIME ZONE 'UTC')::date,
          jsonb_build_object(
            'delta_reach_24h', COALESCE(cp.delta_reach_24h, 0),
            'delta_reach_3d', cp.delta_reach_3d,
            'reach_delta_7d', COALESCE(cp.reach_delta_7d, 0),
            'delta_views_24h', COALESCE(cp.delta_views_24h, 0),
            'delta_views_3d', cp.delta_views_3d,
            'views_delta_7d', COALESCE(cp.views_delta_7d, 0),
            'delta_pins_24h', COALESCE(cp.delta_pins_24h, 0),
            'pins_delta_7d', COALESCE(cp.pins_delta_7d, 0),
            'delta_boards_24h', COALESCE(cp.delta_boards_24h, 0),
            'boards_delta_7d', COALESCE(cp.boards_delta_7d, 0)
          )
        FROM competitor_profiles cp
        WHERE cp.last_synced_at >= (NOW() AT TIME ZONE 'UTC')::date
          AND NOT EXISTS (
            SELECT 1 FROM competitor_history_snapshots chs
            WHERE chs.competitor_id = cp.id AND chs.recorded_date = (NOW() AT TIME ZONE 'UTC')::date
          )
        ORDER BY cp.username ASC
        ON CONFLICT (competitor_id, recorded_date) DO NOTHING;
      `;
    }
  } catch (healErr) {
    if (isFatalPgSqlError(healErr)) throw healErr;
    console.warn('[!] Creator sequence/ceiling heal warning:', redactSecrets(healErr?.message || String(healErr)));
  }
}

function campaignFullSweepDueCondSql(sql, wsAlias = 'ws') {
  const intervalCol = wsAlias === 'ws_fs' ? sql`COALESCE(ws_fs.watchlist_sweep_interval_days, 7)` : sql`COALESCE(ws.watchlist_sweep_interval_days, 7)`;
  return sql`(CASE WHEN COALESCE(cp.metadata->>'campaign_full_sweep_last_swept_at', '') ~ '^\\d{4}-\\d{2}-\\d{2}T' THEN (cp.metadata->>'campaign_full_sweep_last_swept_at')::timestamptz <= NOW() - make_interval(days => ${intervalCol}) ELSE TRUE END)`;
}

function buildFullSweepDuePredicateSql(sql, { workspaceId = null, folderId = null } = {}) {
  return sql`EXISTS (
    SELECT 1 FROM (
      SELECT 1 FROM workspace_watchlist ww
      LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
      WHERE ww.entity_type = 'creator'
        AND (${workspaceId}::int IS NULL OR ww.workspace_id = ${workspaceId})
        AND ww.entity_key = cp.username
        AND ww.sweep_mode = 'full_sweep'
        AND ww.is_paused = FALSE
        AND COALESCE(ws.watchlist_full_sweep_enabled, TRUE) = TRUE
        AND (ww.last_swept_at IS NULL OR NOW() >= ww.next_sweep_at)
      UNION ALL
      SELECT 1
      FROM folder_competitor_items fci_fs
      JOIN keyword_folders kf_fs ON kf_fs.id = fci_fs.folder_id AND kf_fs.workspace_id = fci_fs.workspace_id
      LEFT JOIN workspace_settings ws_fs ON ws_fs.workspace_id = kf_fs.workspace_id
      WHERE fci_fs.competitor_id = cp.id
        AND fci_fs.is_active = TRUE
        AND LOWER(COALESCE(fci_fs.tracking_mode, '')) = 'full_sweep'
        AND (${folderId}::int IS NULL OR fci_fs.folder_id = ${folderId})
        AND (${workspaceId}::int IS NULL OR kf_fs.workspace_id = ${workspaceId})
        AND ${activeCreatorFolderFilterSql(sql, 'kf_fs')}
        AND ${campaignFullSweepDueCondSql(sql, 'ws_fs')}
    ) fs_due
  )`;
}

export async function queryActiveCreatorsForDispatch(sql, { workspaceId = null, folderId = null } = {}) {
  const cleanFid = toPositiveIntOrNull(folderId);
  const fullSweepDueSql = buildFullSweepDuePredicateSql(sql, { workspaceId, folderId: cleanFid });
  const notRemoved404Sql = creatorNotRemoved404Sql(sql, 'cp');
  const notPersonalSql = creatorNotPersonalStatusSql(sql, 'cp');
  const folderScopeSql = cleanFid !== null
    ? sql`EXISTS (
        SELECT 1
        FROM folder_competitor_items fci
        JOIN keyword_folders kf ON kf.id = fci.folder_id AND kf.workspace_id = fci.workspace_id
        ${stage2FolderEligibilityJoinsSql(sql, { fciAlias: 'fci', cpAlias: 'cp' })}
        WHERE fci.competitor_id = cp.id
          AND fci.folder_id = ${cleanFid}
          AND fci.is_active = TRUE
          AND (${workspaceId}::int IS NULL OR kf.workspace_id = ${workspaceId})
          AND ${activeCreatorFolderFilterSql(sql, 'kf')}
          AND ${stage2FolderEligibilityWhereSql(sql, { fciAlias: 'fci' })}
      )`
    : sql`(
        EXISTS (
          SELECT 1 FROM workspace_watchlist ww
          LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
          WHERE ww.entity_type = 'creator'
            AND (${workspaceId}::int IS NULL OR ww.workspace_id = ${workspaceId})
            AND ww.is_paused = FALSE
            AND ww.entity_key = cp.username
            AND ${watchlistCreatorActivePredicateSql(sql, { wwAlias: 'ww', wsAlias: 'ws' })}
        )
        OR EXISTS (
          SELECT 1
          FROM folder_competitor_items fci
          JOIN keyword_folders kf ON kf.id = fci.folder_id AND kf.workspace_id = fci.workspace_id
          WHERE fci.competitor_id = cp.id
            AND fci.is_active = TRUE
            AND fci.tracking_mode = 'full_sweep'
            AND (${workspaceId}::int IS NULL OR kf.workspace_id = ${workspaceId})
            AND ${activeCreatorFolderFilterSql(sql, 'kf')}
        )
        OR EXISTS (
          SELECT 1 FROM workspace_creator_tracked_pins wctp
          WHERE (${workspaceId}::int IS NULL OR wctp.workspace_id = ${workspaceId})
            AND wctp.competitor_id = cp.id
            AND wctp.is_active = TRUE
            AND ${stage2TrackedPinEligibilitySql(sql, { wctpAlias: 'wctp', cpAlias: 'cp' })}
        )
      )`;

  return sql`
    SELECT
      cp.id,
      cp.username,
      CASE WHEN ${fullSweepDueSql} THEN 'full_sweep' ELSE 'metrics_only' END AS sweep_mode,
      cp.last_synced_at
    FROM competitor_profiles cp
    WHERE ${notRemoved404Sql}
      AND ${notPersonalSql}
      AND ${folderScopeSql}
    ORDER BY
      (CASE WHEN ${fullSweepDueSql} THEN 0 ELSE 1 END) ASC,
      cp.last_synced_at ASC NULLS FIRST,
      cp.id ASC;
  `;
}

export async function queryDispatchTelemetryCounts(sql, { workspaceId = null, folderId = null } = {}) {
  const cleanFid = toPositiveIntOrNull(folderId);
  const [trackedRow] = await sql`
    SELECT COUNT(DISTINCT wctp.pin_id)::int AS active_tracked_pins
    FROM public.workspace_creator_tracked_pins wctp
    INNER JOIN public.competitor_profiles cp
      ON cp.id = wctp.competitor_id
    WHERE wctp.is_active = TRUE
      AND (${workspaceId}::int IS NULL OR wctp.workspace_id = ${workspaceId})
      AND (
        ${cleanFid}::int IS NULL
        OR EXISTS (
          SELECT 1
          FROM public.folder_competitor_items fci
          WHERE fci.competitor_id = wctp.competitor_id
            AND fci.folder_id = ${cleanFid}
            AND fci.workspace_id = wctp.workspace_id
            AND fci.is_active = TRUE
        )
      )
      AND ${stage2TrackedPinEligibilitySql(sql, { wctpAlias: 'wctp', cpAlias: 'cp' })};
  `;

  const [wlRow] = await sql`
    SELECT
      COUNT(*) FILTER (WHERE ww.is_paused = FALSE AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE)::int AS active_watchlist_creators,
      COUNT(*) FILTER (WHERE ww.is_paused = TRUE OR COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = FALSE)::int AS paused_watchlist_creators,
      COUNT(*) FILTER (
        WHERE ww.sweep_mode = 'full_sweep'
          AND ww.is_paused = FALSE
          AND COALESCE(ws.watchlist_full_sweep_enabled, TRUE) = TRUE
          AND (ww.last_swept_at IS NULL OR NOW() >= ww.next_sweep_at)
      )::int AS full_sweep_due_creators
    FROM public.workspace_watchlist ww
    LEFT JOIN public.workspace_settings ws
      ON ws.workspace_id = ww.workspace_id
    WHERE ww.entity_type = 'creator'
      AND (${workspaceId}::int IS NULL OR ww.workspace_id = ${workspaceId})
      AND (
        ${cleanFid}::int IS NULL
        OR EXISTS (
          SELECT 1
          FROM public.folder_competitor_items fci
          JOIN public.competitor_profiles cp ON cp.id = fci.competitor_id
          WHERE fci.folder_id = ${cleanFid}
            AND fci.workspace_id = ww.workspace_id
            AND fci.is_active = TRUE
            AND cp.username = ww.entity_key
        )
      );
  `;

  const [campFsRow] = await sql`
    SELECT COUNT(DISTINCT cp.id)::int AS campaign_full_sweep_due
    FROM public.folder_competitor_items fci
    JOIN public.competitor_profiles cp ON cp.id = fci.competitor_id
    JOIN public.keyword_folders kf ON kf.id = fci.folder_id AND kf.workspace_id = fci.workspace_id
    LEFT JOIN public.workspace_settings ws ON ws.workspace_id = kf.workspace_id
    WHERE fci.is_active = TRUE
      AND LOWER(COALESCE(fci.tracking_mode, '')) = 'full_sweep'
      AND (${workspaceId}::int IS NULL OR kf.workspace_id = ${workspaceId})
      AND (${cleanFid}::int IS NULL OR fci.folder_id = ${cleanFid})
      AND ${activeCreatorFolderFilterSql(sql, 'kf')}
      AND ${campaignFullSweepDueCondSql(sql, 'ws')}
      AND NOT EXISTS (
        SELECT 1 FROM public.workspace_watchlist ww_d
        LEFT JOIN public.workspace_settings ws_d ON ws_d.workspace_id = ww_d.workspace_id
        WHERE ww_d.entity_type = 'creator'
          AND ww_d.entity_key = cp.username
          AND ww_d.sweep_mode = 'full_sweep'
          AND ww_d.is_paused = FALSE
          AND (${workspaceId}::int IS NULL OR ww_d.workspace_id = ${workspaceId})
          AND COALESCE(ws_d.watchlist_full_sweep_enabled, TRUE) = TRUE
          AND (ww_d.last_swept_at IS NULL OR NOW() >= ww_d.next_sweep_at)
      );
  `;

  return {
    activeTrackedPinsCount: Number(trackedRow?.active_tracked_pins || 0),
    activeWatchlistCreators: Number(wlRow?.active_watchlist_creators || 0),
    pausedWatchlistCreators: Number(wlRow?.paused_watchlist_creators || 0),
    fullSweepDueCreators: Number(wlRow?.full_sweep_due_creators || 0) + Number(campFsRow?.campaign_full_sweep_due || 0)
  };
}

export async function resolveOrRegisterTargetCreator(sql, cleanTargetAccount, { workspaceId = null, env = process.env } = {}) {
  const normAccount = normalizePinterestUsername(cleanTargetAccount);
  if (!normAccount) return { paused: true, invalid_handle: true, accRow: null };
  let [accRow] = await sql`
    SELECT id, username, display_name, monthly_reach, profile_views, total_pins, profile_status
    FROM competitor_profiles
    WHERE username = ${normAccount}
    LIMIT 1;
  `;
  if (accRow && String(accRow.profile_status || '').toLowerCase() === 'personal') {
    return { paused: true, is_personal_account: true, accRow };
  }

  if (accRow) {
    const wwRows = await sql`
      SELECT COALESCE(is_paused, FALSE) AS is_paused
      FROM workspace_watchlist
      WHERE entity_type = 'creator'
        AND entity_key = ${normAccount}
        AND (${workspaceId}::int IS NULL OR workspace_id = ${workspaceId});
    `;
    const hasActiveWatchlist = Array.isArray(wwRows) && wwRows.some((r) => !r.is_paused);
    const hasPausedWatchlistOnly = Array.isArray(wwRows) && wwRows.length > 0 && !hasActiveWatchlist;

    if (!hasActiveWatchlist) {
      const linkedFolders = await sql`
        SELECT kf.serp_crawl_enabled, kf.newborn_crawl_enabled, kf.velocity_tracking_enabled
        FROM folder_competitor_items fci
        JOIN keyword_folders kf ON kf.id = fci.folder_id
        WHERE fci.competitor_id = ${accRow.id}
          AND fci.is_active = TRUE
          AND (${workspaceId}::int IS NULL OR kf.workspace_id = ${workspaceId});
      `;
      const hasLinkedFolders = Array.isArray(linkedFolders) && linkedFolders.length > 0;
      const allLinkedPaused = hasLinkedFolders && linkedFolders.every(
        (row) => row?.serp_crawl_enabled === false && row?.newborn_crawl_enabled === false && row?.velocity_tracking_enabled === false
      );
      if ((hasLinkedFolders && allLinkedPaused) || (!hasLinkedFolders && hasPausedWatchlistOnly)) {
        return { paused: true, accRow };
      }
    }

    return { paused: false, accRow };
  }

  const nonBiz = await lookupCreatorNonBusinessCacheBatch(sql, [normAccount]);
  const cached = nonBiz.get(normAccount);
  if (cached && (String(cached.classification || '').toLowerCase() === 'personal' || cached.is_personal_account === true)) {
    return { paused: true, is_personal_account: true, accRow: null };
  }

  console.log(`  [+] Auto-registering new creator profile: ${redactCreator(normAccount, { env })}...`);
  [accRow] = await sql`
    INSERT INTO competitor_profiles (username, display_name, profile_status, created_at, updated_at)
    VALUES (${normAccount}, ${normAccount}, 'active', NOW(), NOW())
    ON CONFLICT (username) DO UPDATE SET
      updated_at = NOW()
    RETURNING id, username, display_name, monthly_reach, profile_views, total_pins;
  `;
  return { paused: false, accRow };
}

export { matchesTargetBoard } from '../../src/domain/board-matcher.mjs';
