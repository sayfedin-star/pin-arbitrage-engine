/**
 * scripts/lib/creator-fleet-helpers.mjs
 *
 * Extracted SQL queries, ceiling healing, pause guards, and telemetry counters
 * for `scripts/creator-fleet.mjs`.
 */

import { PINTEREST_CLAMP_VALUE, PINTEREST_CEILING_VALUE } from '../../src/core/pinterest/pin-metrics.mjs';
import { normalizePinterestUsername } from '../../src/domain/normalizers.mjs';
import {
  activeCreatorFolderFilterSql,
  isCreatorFolderMetadataPaused,
  watchlistCreatorActivePredicateSql,
  trackedCreatorPinWatchlistGuardSql
} from '../../src/lib/sql-guards.mjs';
import { liveMasterPinPredicateSql } from '../../src/lib/live-pin-sql.mjs';
import { creatorNotRemoved404Sql, lookupCreatorNonBusinessCacheBatch } from '../../src/modules/fanout/creator-metrics-due-sql.mjs';
import { creatorNotPersonalStatusSql } from '../../src/modules/workspaces/entity-status-sql.mjs';
import { redactCreator } from '../../src/lib/ci-redaction.mjs';
import { toPositiveIntOrNull } from './fleet-matrix.mjs';

export function parseTargetAccountsCsv(rawTargetAccount = '') {
  const seen = new Set();
  const handles = [];
  for (const raw of (Array.isArray(rawTargetAccount) ? rawTargetAccount : String(rawTargetAccount || '').split(','))) {
    const clean = normalizePinterestUsername(raw);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    handles.push(clean);
  }
  return handles;
}

export async function healCreatorCeilings(sql, { includeSnapshots = false } = {}) {
  try {
    await sql`
      UPDATE competitor_profiles
      SET
        monthly_reach = CASE
          WHEN monthly_reach = ${PINTEREST_CLAMP_VALUE} THEN ${PINTEREST_CEILING_VALUE}
          ELSE monthly_reach
        END,
        profile_views = CASE
          WHEN profile_views = ${PINTEREST_CLAMP_VALUE} THEN ${PINTEREST_CEILING_VALUE}
          ELSE profile_views
        END,
        delta_reach_24h = CASE
          WHEN (monthly_reach IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) AND delta_reach_24h <> 0)
            OR (monthly_reach - delta_reach_24h) IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE})
          THEN 0
          ELSE delta_reach_24h
        END,
        reach_delta_7d = CASE
          WHEN (monthly_reach IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) AND reach_delta_7d <> 0)
            OR (monthly_reach - reach_delta_7d) IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE})
          THEN 0
          ELSE reach_delta_7d
        END,
        delta_views_24h = CASE
          WHEN (profile_views IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) AND delta_views_24h <> 0)
            OR (profile_views - delta_views_24h) IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE})
          THEN 0
          ELSE delta_views_24h
        END,
        views_delta_7d = CASE
          WHEN (profile_views IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) AND views_delta_7d <> 0)
            OR (profile_views - views_delta_7d) IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE})
          THEN 0
          ELSE views_delta_7d
        END
      WHERE
        monthly_reach = ${PINTEREST_CLAMP_VALUE}
        OR profile_views = ${PINTEREST_CLAMP_VALUE}
        OR (monthly_reach IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) AND (delta_reach_24h <> 0 OR reach_delta_7d <> 0))
        OR (monthly_reach - delta_reach_24h) IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE})
        OR (monthly_reach - reach_delta_7d) IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE})
        OR (profile_views IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) AND (delta_views_24h <> 0 OR views_delta_7d <> 0))
        OR (profile_views - delta_views_24h) IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE})
        OR (profile_views - views_delta_7d) IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE});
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
            'reach_delta_7d', COALESCE(cp.reach_delta_7d, 0),
            'delta_views_24h', COALESCE(cp.delta_views_24h, 0),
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
        ON CONFLICT (competitor_id, recorded_date) DO NOTHING;
      `;
    }
  } catch (healErr) {
    console.warn('[!] Creator sequence/ceiling heal warning:', healErr.message);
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
        AND LOWER(ww.entity_key) = LOWER(cp.username)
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
  const folderScopeSql = cleanFid !== null
    ? sql`EXISTS (
        SELECT 1
        FROM folder_competitor_items fci
        JOIN keyword_folders kf ON kf.id = fci.folder_id AND kf.workspace_id = fci.workspace_id
        WHERE fci.competitor_id = cp.id
          AND fci.folder_id = ${cleanFid}
          AND fci.is_active = TRUE
          AND (${workspaceId}::int IS NULL OR kf.workspace_id = ${workspaceId})
          AND ${activeCreatorFolderFilterSql(sql, 'kf')}
      )`
    : sql`(
        EXISTS (
          SELECT 1 FROM workspace_watchlist ww
          LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
          WHERE ww.entity_type = 'creator'
            AND (${workspaceId}::int IS NULL OR ww.workspace_id = ${workspaceId})
            AND ww.is_paused = FALSE
            AND LOWER(ww.entity_key) = LOWER(cp.username)
            AND ${watchlistCreatorActivePredicateSql(sql, { wwAlias: 'ww', wsAlias: 'ws' })}
        )
        OR EXISTS (
          SELECT 1
          FROM folder_competitor_items fci
          JOIN keyword_folders kf ON kf.id = fci.folder_id AND kf.workspace_id = fci.workspace_id
          WHERE fci.competitor_id = cp.id
            AND fci.is_active = TRUE
            AND (${workspaceId}::int IS NULL OR kf.workspace_id = ${workspaceId})
            AND ${activeCreatorFolderFilterSql(sql, 'kf')}
        )
        OR EXISTS (
          SELECT 1 FROM workspace_creator_tracked_pins wctp
          WHERE (${workspaceId}::int IS NULL OR wctp.workspace_id = ${workspaceId})
            AND wctp.competitor_id = cp.id
            AND wctp.is_active = TRUE
            AND (
              EXISTS (SELECT 1 FROM folder_competitor_items fci_w WHERE fci_w.workspace_id = wctp.workspace_id AND fci_w.competitor_id = cp.id AND fci_w.is_active = TRUE)
              OR EXISTS (SELECT 1 FROM workspace_watchlist ww_w WHERE ww_w.workspace_id = wctp.workspace_id AND ww_w.entity_type = 'creator' AND LOWER(ww_w.entity_key) = LOWER(cp.username))
            )
            AND ${trackedCreatorPinWatchlistGuardSql(sql, { wctpAlias: 'wctp', cpAlias: 'cp' })}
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
      AND ${trackedCreatorPinWatchlistGuardSql(sql, { wctpAlias: 'wctp', cpAlias: 'cp' })};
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
            AND LOWER(cp.username) = LOWER(ww.entity_key)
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
          AND LOWER(ww_d.entity_key) = LOWER(cp.username)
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
  let [accRow] = await sql`
    SELECT id, username, display_name, monthly_reach, profile_views, total_pins, profile_status
    FROM competitor_profiles
    WHERE LOWER(LTRIM(BTRIM(username), '@')) = LOWER(${cleanTargetAccount})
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
        AND LOWER(entity_key) = ${cleanTargetAccount}
        AND (${workspaceId}::int IS NULL OR workspace_id = ${workspaceId});
    `;
    const hasActiveWatchlist = Array.isArray(wwRows) && wwRows.some((r) => !r.is_paused);
    const hasPausedWatchlistOnly = Array.isArray(wwRows) && wwRows.length > 0 && !hasActiveWatchlist;

    if (!hasActiveWatchlist) {
      const linkedFolders = await sql`
        SELECT kf.metadata
        FROM folder_competitor_items fci
        JOIN keyword_folders kf ON kf.id = fci.folder_id
        WHERE fci.competitor_id = ${accRow.id}
          AND fci.is_active = TRUE
          AND (${workspaceId}::int IS NULL OR kf.workspace_id = ${workspaceId});
      `;
      const hasLinkedFolders = Array.isArray(linkedFolders) && linkedFolders.length > 0;
      const allLinkedPaused = hasLinkedFolders && linkedFolders.every((row) => isCreatorFolderMetadataPaused(row?.metadata));
      if ((hasLinkedFolders && allLinkedPaused) || (!hasLinkedFolders && hasPausedWatchlistOnly)) {
        return { paused: true, accRow };
      }
    }

    return { paused: false, accRow };
  }

  const nonBiz = await lookupCreatorNonBusinessCacheBatch(sql, [cleanTargetAccount]);
  const cached = nonBiz.get(cleanTargetAccount);
  if (cached && (String(cached.classification || '').toLowerCase() === 'personal' || cached.is_personal_account === true)) {
    return { paused: true, is_personal_account: true, accRow: null };
  }

  console.log(`  [+] Auto-registering new creator profile: ${redactCreator(cleanTargetAccount, { env })}...`);
  [accRow] = await sql`
    INSERT INTO competitor_profiles (username, display_name, profile_status, created_at, updated_at)
    VALUES (${cleanTargetAccount}, ${cleanTargetAccount}, 'active', NOW(), NOW())
    ON CONFLICT (username) DO UPDATE SET
      updated_at = NOW()
    RETURNING id, username, display_name, monthly_reach, profile_views, total_pins;
  `;
  return { paused: false, accRow };
}

export async function queryConsolidateCreatorMatrix(sql, targetAccount = '') {
  const targetAccounts = parseTargetAccountsCsv(targetAccount);
  const hasTargets = targetAccounts.length > 0;
  const liveUmpSql = liveMasterPinPredicateSql(sql, 'ump');
  const notPersonalSql = creatorNotPersonalStatusSql(sql, 'cp');
  return sql`
    WITH winners_agg AS (
      SELECT LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) AS account_username, COUNT(*)::int AS qualified_winners
      FROM universal_master_pins ump
      WHERE ${liveUmpSql} AND ump.is_hydrated = TRUE AND (COALESCE(ump.save_count, 0) >= 500 OR COALESCE(ump.daily_save_velocity, 0) >= 5)
      GROUP BY 1
    ),
    catalog_agg AS (
      SELECT cp.id AS competitor_id, COUNT(cbp.pin_id)::int AS catalog_pins
      FROM competitor_profiles cp
      LEFT JOIN competitor_board_pins cbp ON cbp.competitor_id = cp.id
      GROUP BY cp.id
    )
    SELECT
      cp.id, cp.username, cp.display_name,
      CASE
        WHEN EXISTS (
          SELECT 1 FROM workspace_watchlist ww
          WHERE ww.entity_type = 'creator' AND LOWER(ww.entity_key) = LOWER(cp.username)
            AND ww.sweep_mode = 'full_sweep' AND ww.is_paused = FALSE
        ) OR EXISTS (
          SELECT 1 FROM folder_competitor_items fci
          WHERE fci.competitor_id = cp.id AND fci.is_active = TRUE
            AND LOWER(COALESCE(fci.tracking_mode, '')) = 'full_sweep'
        ) THEN 'full_sweep'
        ELSE 'metrics_only'
      END AS tracking_mode,
      COALESCE(cp.profile_views, 0)::bigint AS impressions,
      COALESCE(cp.views_delta_7d, 0)::bigint AS views_delta_7d,
      COALESCE(cp.monthly_reach, 0)::bigint AS total_audience,
      COALESCE(cp.reach_delta_7d, 0)::bigint AS reach_delta_7d,
      COALESCE(cp.total_pins, 0)::int AS total_pins,
      COALESCE(cp.total_boards, 0)::int AS total_boards,
      COALESCE(cp.follower_count, 0)::int AS follower_count,
      cp.last_synced_at,
      COALESCE(wa.qualified_winners, 0) AS qualified_winners,
      COALESCE(ca.catalog_pins, 0) AS catalog_pins
    FROM competitor_profiles cp
    LEFT JOIN winners_agg wa ON wa.account_username = LOWER(TRIM(BOTH FROM REPLACE(COALESCE(cp.username, ''), '@', '')))
    LEFT JOIN catalog_agg ca ON ca.competitor_id = cp.id
    WHERE ${notPersonalSql}
      AND (${!hasTargets} OR LOWER(TRIM(BOTH FROM REPLACE(COALESCE(cp.username, ''), '@', ''))) = ANY(${targetAccounts}::text[]))
    ORDER BY cp.monthly_reach DESC NULLS LAST, cp.id ASC;
  `;
}

export async function queryConsolidateTopRisingPins(sql, targetAccount = '') {
  const targetAccounts = parseTargetAccountsCsv(targetAccount);
  const hasTargets = targetAccounts.length > 0;
  return sql`
    SELECT
      ump.pin_id,
      ump.creator_username AS account_username,
      ump.title,
      ump.domain,
      ump.destination_url AS link,
      ump.save_count AS saves,
      ump.repin_count AS repins,
      ump.daily_save_velocity AS velocity,
      ump.updated_at AS last_updated_at
    FROM universal_master_pins ump
    WHERE ${liveMasterPinPredicateSql(sql, 'ump')}
      AND (${!hasTargets} OR LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = ANY(${targetAccounts}::text[]))
      AND ump.daily_save_velocity > 0
      AND COALESCE(ump.save_count, 0) < ${PINTEREST_CEILING_VALUE}
      AND ump.updated_at >= NOW() - INTERVAL '48 hours'
    ORDER BY ump.daily_save_velocity DESC NULLS LAST
    LIMIT 10;
  `;
}

export { matchesTargetBoard } from '../../src/domain/board-matcher.mjs';
