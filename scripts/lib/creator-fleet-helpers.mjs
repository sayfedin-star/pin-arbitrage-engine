/**
 * scripts/lib/creator-fleet-helpers.mjs
 *
 * Extracted SQL queries, ceiling healing, pause guards, and telemetry counters
 * for `scripts/creator-fleet.mjs`.
 */

import { PINTEREST_CEILING_VALUE } from '../../src/core/pinterest/index.mjs';
import { normalizeFolderMetadata } from '../../src/modules/keywords/folders-crossover-helpers.mjs';
import { activeCreatorFolderFilterSql } from '../../src/lib/sql-guards.mjs';
import { redactCreator } from './ci-redaction.mjs';

export function parseOptionalWorkspaceId(rawVal) {
  const clean = String(rawVal || '').trim();
  if (!clean || clean.toLowerCase() === 'all') return null;
  if (!/^\d+$/.test(clean)) {
    throw new RangeError(`Invalid WORKSPACE_ID "${rawVal}": must be a positive integer or "all".`);
  }
  const parsed = Number(clean);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new RangeError(`Invalid WORKSPACE_ID "${rawVal}": must be a positive integer or "all".`);
  }
  return parsed;
}

export function isFolderMetadataPaused(metadata) {
  const folderMeta = normalizeFolderMetadata(metadata);
  return Boolean(
    folderMeta.pause_competitors ||
    folderMeta.block_fleet ||
    folderMeta.block_gha_fleet ||
    ['paused', 'archived'].includes(String(folderMeta.status || '').toLowerCase())
  );
}

export async function healCreatorCeilings(sql, { includeSnapshots = false } = {}) {
  try {
    await sql`
      UPDATE competitor_profiles
      SET
        delta_reach_24h = CASE
          WHEN (monthly_reach > ${PINTEREST_CEILING_VALUE} AND (monthly_reach - delta_reach_24h) = ${PINTEREST_CEILING_VALUE})
            OR (monthly_reach = ${PINTEREST_CEILING_VALUE} AND delta_reach_24h < 0)
          THEN 0
          ELSE delta_reach_24h
        END,
        reach_delta_7d = CASE
          WHEN (monthly_reach > ${PINTEREST_CEILING_VALUE} AND (monthly_reach - reach_delta_7d) = ${PINTEREST_CEILING_VALUE})
            OR (monthly_reach = ${PINTEREST_CEILING_VALUE} AND reach_delta_7d < 0)
          THEN 0
          ELSE reach_delta_7d
        END,
        delta_views_24h = CASE
          WHEN (profile_views > ${PINTEREST_CEILING_VALUE} AND (profile_views - delta_views_24h) = ${PINTEREST_CEILING_VALUE})
            OR (profile_views = ${PINTEREST_CEILING_VALUE} AND delta_views_24h < 0)
          THEN 0
          ELSE delta_views_24h
        END,
        views_delta_7d = CASE
          WHEN (profile_views > ${PINTEREST_CEILING_VALUE} AND (profile_views - views_delta_7d) = ${PINTEREST_CEILING_VALUE})
            OR (profile_views = ${PINTEREST_CEILING_VALUE} AND views_delta_7d < 0)
          THEN 0
          ELSE views_delta_7d
        END
      WHERE
        (monthly_reach > ${PINTEREST_CEILING_VALUE} AND ((monthly_reach - delta_reach_24h) = ${PINTEREST_CEILING_VALUE} OR (monthly_reach - reach_delta_7d) = ${PINTEREST_CEILING_VALUE}))
        OR (monthly_reach = ${PINTEREST_CEILING_VALUE} AND (delta_reach_24h < 0 OR reach_delta_7d < 0))
        OR (profile_views > ${PINTEREST_CEILING_VALUE} AND ((profile_views - delta_views_24h) = ${PINTEREST_CEILING_VALUE} OR (profile_views - views_delta_7d) = ${PINTEREST_CEILING_VALUE}))
        OR (profile_views = ${PINTEREST_CEILING_VALUE} AND (delta_views_24h < 0 OR views_delta_7d < 0));
    `;

    if (includeSnapshots) {
      await sql`
        UPDATE competitor_history_snapshots chs
        SET
          monthly_reach = CASE
            WHEN (chs.monthly_reach = 0 AND cp.monthly_reach > 0) THEN cp.monthly_reach
            WHEN chs.monthly_reach = ${PINTEREST_CEILING_VALUE} AND cp.monthly_reach > ${PINTEREST_CEILING_VALUE} THEN cp.monthly_reach
            ELSE chs.monthly_reach
          END,
          profile_views = CASE
            WHEN (chs.profile_views = 0 AND cp.profile_views > 0) THEN cp.profile_views
            WHEN chs.profile_views = ${PINTEREST_CEILING_VALUE} AND cp.profile_views > ${PINTEREST_CEILING_VALUE} THEN cp.profile_views
            ELSE chs.profile_views
          END,
          total_pins = CASE
            WHEN chs.total_pins = 0 AND cp.total_pins > 0 THEN cp.total_pins
            ELSE chs.total_pins
          END,
          total_boards = CASE
            WHEN chs.total_boards = 0 AND cp.total_boards > 0 THEN cp.total_boards
            ELSE chs.total_boards
          END
        FROM competitor_profiles cp
        WHERE chs.competitor_id = cp.id
          AND chs.recorded_date >= ((NOW() AT TIME ZONE 'UTC')::date - 7)
          AND (
            (chs.monthly_reach = 0 AND cp.monthly_reach > 0)
            OR (chs.profile_views = 0 AND cp.profile_views > 0)
            OR (chs.total_pins = 0 AND cp.total_pins > 0)
            OR (chs.total_boards = 0 AND cp.total_boards > 0)
            OR (chs.monthly_reach = ${PINTEREST_CEILING_VALUE} AND cp.monthly_reach > ${PINTEREST_CEILING_VALUE})
            OR (chs.profile_views = ${PINTEREST_CEILING_VALUE} AND cp.profile_views > ${PINTEREST_CEILING_VALUE})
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

export async function queryActiveCreatorsForDispatch(sql, { workspaceId = null, folderId = null } = {}) {
  const cleanFid = Number.isInteger(Number(folderId)) && Number(folderId) > 0 ? Number(folderId) : null;
  if (cleanFid !== null) {
    return sql`
      SELECT
        cp.id,
        cp.username,
        CASE
          WHEN EXISTS (
            SELECT 1 FROM workspace_watchlist ww
            WHERE ww.entity_type = 'creator'
              AND (${workspaceId}::int IS NULL OR COALESCE(ww.workspace_id, 1) = ${workspaceId})
              AND LOWER(LTRIM(BTRIM(ww.entity_key), '@')) = LOWER(LTRIM(BTRIM(cp.username), '@'))
              AND ww.sweep_mode = 'full_sweep'
              AND ww.is_paused = FALSE
              AND (ww.last_swept_at IS NULL OR NOW() >= ww.next_sweep_at)
          ) THEN 'full_sweep'
          ELSE 'metrics_only'
        END AS sweep_mode,
        cp.last_synced_at
      FROM competitor_profiles cp
      WHERE cp.is_active = TRUE
        AND EXISTS (
          SELECT 1
          FROM folder_competitor_items fci
          JOIN keyword_folders kf ON kf.id = fci.folder_id
          WHERE fci.competitor_id = cp.id
            AND fci.folder_id = ${cleanFid}
            AND (${workspaceId}::int IS NULL OR COALESCE(kf.workspace_id, 1) = ${workspaceId})
            AND ${activeCreatorFolderFilterSql(sql, 'kf')}
        )
      ORDER BY
        (CASE
          WHEN EXISTS (
            SELECT 1 FROM workspace_watchlist ww
            WHERE ww.entity_type = 'creator'
              AND (${workspaceId}::int IS NULL OR COALESCE(ww.workspace_id, 1) = ${workspaceId})
              AND LOWER(LTRIM(BTRIM(ww.entity_key), '@')) = LOWER(LTRIM(BTRIM(cp.username), '@'))
              AND ww.sweep_mode = 'full_sweep'
              AND ww.is_paused = FALSE
              AND (ww.last_swept_at IS NULL OR NOW() >= ww.next_sweep_at)
          ) THEN 0 ELSE 1 END) ASC,
        cp.last_synced_at ASC NULLS FIRST,
        cp.id ASC;
    `;
  }

  if (workspaceId !== null) {
    return sql`
      SELECT
        cp.id,
        cp.username,
        CASE
          WHEN EXISTS (
            SELECT 1 FROM workspace_watchlist ww
            WHERE ww.entity_type = 'creator'
              AND COALESCE(ww.workspace_id, 1) = ${workspaceId}
              AND LOWER(LTRIM(BTRIM(ww.entity_key), '@')) = LOWER(LTRIM(BTRIM(cp.username), '@'))
              AND ww.sweep_mode = 'full_sweep'
              AND ww.is_paused = FALSE
              AND (ww.last_swept_at IS NULL OR NOW() >= ww.next_sweep_at)
          ) THEN 'full_sweep'
          ELSE 'metrics_only'
        END AS sweep_mode,
        cp.last_synced_at
      FROM competitor_profiles cp
      WHERE cp.is_active = TRUE
        AND (
          EXISTS (
            SELECT 1 FROM workspace_watchlist ww
            WHERE ww.entity_type = 'creator'
              AND COALESCE(ww.workspace_id, 1) = ${workspaceId}
              AND ww.is_paused = FALSE
              AND LOWER(LTRIM(BTRIM(ww.entity_key), '@')) = LOWER(LTRIM(BTRIM(cp.username), '@'))
          )
          OR EXISTS (
            SELECT 1
            FROM folder_competitor_items fci
            JOIN keyword_folders kf ON kf.id = fci.folder_id
            WHERE fci.competitor_id = cp.id
              AND COALESCE(kf.workspace_id, 1) = ${workspaceId}
              AND ${activeCreatorFolderFilterSql(sql, 'kf')}
          )
        )
      ORDER BY
        (CASE
          WHEN EXISTS (
            SELECT 1 FROM workspace_watchlist ww
            WHERE ww.entity_type = 'creator'
              AND COALESCE(ww.workspace_id, 1) = ${workspaceId}
              AND LOWER(LTRIM(BTRIM(ww.entity_key), '@')) = LOWER(LTRIM(BTRIM(cp.username), '@'))
              AND ww.sweep_mode = 'full_sweep'
              AND ww.is_paused = FALSE
              AND (ww.last_swept_at IS NULL OR NOW() >= ww.next_sweep_at)
          ) THEN 0 ELSE 1 END) ASC,
        cp.last_synced_at ASC NULLS FIRST,
        cp.id ASC;
    `;
  }

  return sql`
    SELECT
      cp.id,
      cp.username,
      CASE
        WHEN EXISTS (
          SELECT 1 FROM workspace_watchlist ww
          WHERE ww.entity_type = 'creator'
            AND LOWER(LTRIM(BTRIM(ww.entity_key), '@')) = LOWER(LTRIM(BTRIM(cp.username), '@'))
            AND ww.sweep_mode = 'full_sweep'
            AND ww.is_paused = FALSE
            AND (ww.last_swept_at IS NULL OR NOW() >= ww.next_sweep_at)
        ) THEN 'full_sweep'
        ELSE 'metrics_only'
      END AS sweep_mode,
      cp.last_synced_at
    FROM competitor_profiles cp
    WHERE cp.is_active = TRUE
      AND (
        EXISTS (
          SELECT 1 FROM workspace_watchlist ww
          WHERE ww.entity_type = 'creator'
            AND ww.is_paused = FALSE
            AND LOWER(LTRIM(BTRIM(ww.entity_key), '@')) = LOWER(LTRIM(BTRIM(cp.username), '@'))
        )
        OR (
          NOT EXISTS (SELECT 1 FROM folder_competitor_items fci WHERE fci.competitor_id = cp.id)
          AND NOT EXISTS (
            SELECT 1 FROM workspace_watchlist ww
            WHERE ww.entity_type = 'creator'
              AND ww.is_paused = TRUE
              AND LOWER(LTRIM(BTRIM(ww.entity_key), '@')) = LOWER(LTRIM(BTRIM(cp.username), '@'))
          )
        )
        OR EXISTS (
          SELECT 1
          FROM folder_competitor_items fci
          JOIN keyword_folders kf ON kf.id = fci.folder_id
          WHERE fci.competitor_id = cp.id
            AND ${activeCreatorFolderFilterSql(sql, 'kf')}
        )
      )
    ORDER BY
      (CASE
        WHEN EXISTS (
          SELECT 1 FROM workspace_watchlist ww
          WHERE ww.entity_type = 'creator'
            AND LOWER(LTRIM(BTRIM(ww.entity_key), '@')) = LOWER(LTRIM(BTRIM(cp.username), '@'))
            AND ww.sweep_mode = 'full_sweep'
            AND ww.is_paused = FALSE
            AND (ww.last_swept_at IS NULL OR NOW() >= ww.next_sweep_at)
        ) THEN 0 ELSE 1 END) ASC,
      cp.last_synced_at ASC NULLS FIRST,
      cp.id ASC;
  `;
}

export async function queryDispatchTelemetryCounts(sql, { workspaceId = null, folderId = null } = {}) {
  const cleanFid = Number.isInteger(Number(folderId)) && Number(folderId) > 0 ? Number(folderId) : null;
  const [trackedRow] = await sql`
    SELECT COUNT(DISTINCT wctp.pin_id)::int AS active_tracked_pins
    FROM public.workspace_creator_tracked_pins wctp
    INNER JOIN public.competitor_profiles cp
      ON cp.id = wctp.competitor_id
    WHERE wctp.is_active = TRUE
      AND cp.is_active = TRUE
      AND (${workspaceId}::int IS NULL OR wctp.workspace_id = ${workspaceId})
      AND (
        ${cleanFid}::int IS NULL
        OR EXISTS (
          SELECT 1
          FROM public.folder_competitor_items fci
          WHERE fci.competitor_id = wctp.competitor_id
            AND fci.folder_id = ${cleanFid}
        )
      )
      AND NOT EXISTS (
        SELECT 1
        FROM public.workspace_watchlist ww
        WHERE ww.workspace_id = wctp.workspace_id
          AND ww.entity_type = 'creator'
          AND LOWER(LTRIM(BTRIM(ww.entity_key), '@')) = LOWER(LTRIM(BTRIM(cp.username), '@'))
          AND ww.is_paused = TRUE
      );
  `;

  const [wlRow] = await sql`
    SELECT
      COUNT(*) FILTER (WHERE ww.is_paused = FALSE)::int AS active_watchlist_creators,
      COUNT(*) FILTER (WHERE ww.is_paused = TRUE)::int AS paused_watchlist_creators,
      COUNT(*) FILTER (
        WHERE ww.sweep_mode = 'full_sweep'
          AND ww.is_paused = FALSE
          AND (ww.last_swept_at IS NULL OR NOW() >= ww.next_sweep_at)
      )::int AS full_sweep_due_creators
    FROM public.workspace_watchlist ww
    WHERE ww.entity_type = 'creator'
      AND (${workspaceId}::int IS NULL OR ww.workspace_id = ${workspaceId})
      AND (
        ${cleanFid}::int IS NULL
        OR EXISTS (
          SELECT 1
          FROM public.folder_competitor_items fci
          JOIN public.competitor_profiles cp ON cp.id = fci.competitor_id
          WHERE fci.folder_id = ${cleanFid}
            AND LOWER(LTRIM(BTRIM(cp.username), '@')) = LOWER(LTRIM(BTRIM(ww.entity_key), '@'))
        )
      );
  `;

  return {
    activeTrackedPinsCount: Number(trackedRow?.active_tracked_pins || 0),
    activeWatchlistCreators: Number(wlRow?.active_watchlist_creators || 0),
    pausedWatchlistCreators: Number(wlRow?.paused_watchlist_creators || 0),
    fullSweepDueCreators: Number(wlRow?.full_sweep_due_creators || 0)
  };
}

export async function resolveOrRegisterTargetCreator(sql, cleanTargetAccount, { workspaceId = null, env = process.env } = {}) {
  let [accRow] = await sql`
    SELECT id, username, display_name, monthly_reach, profile_views, total_pins, is_active
    FROM competitor_profiles
    WHERE LOWER(LTRIM(BTRIM(username), '@')) = LOWER(${cleanTargetAccount})
    LIMIT 1;
  `;

  if (accRow) {
    const wwRows = await sql`
      SELECT COALESCE(is_paused, FALSE) AS is_paused
      FROM workspace_watchlist
      WHERE entity_type = 'creator'
        AND LOWER(LTRIM(BTRIM(entity_key), '@')) = ${cleanTargetAccount}
        AND (${workspaceId}::int IS NULL OR COALESCE(workspace_id, 1) = ${workspaceId});
    `;
    const hasActiveWatchlist = Array.isArray(wwRows) && wwRows.some((r) => !r.is_paused);
    const hasPausedWatchlistOnly = Array.isArray(wwRows) && wwRows.length > 0 && !hasActiveWatchlist;

    if (!hasActiveWatchlist) {
      const linkedFolders = await sql`
        SELECT kf.metadata
        FROM folder_competitor_items fci
        JOIN keyword_folders kf ON kf.id = fci.folder_id
        WHERE fci.competitor_id = ${accRow.id}
          AND (${workspaceId}::int IS NULL OR COALESCE(kf.workspace_id, 1) = ${workspaceId});
      `;
      const hasLinkedFolders = Array.isArray(linkedFolders) && linkedFolders.length > 0;
      const allLinkedPaused = hasLinkedFolders && linkedFolders.every((row) => isFolderMetadataPaused(row?.metadata));
      if ((hasLinkedFolders && allLinkedPaused) || (!hasLinkedFolders && hasPausedWatchlistOnly)) {
        return { paused: true, accRow };
      }
    }

    if (!accRow.is_active) {
      console.log(`  [+] Reactivating profile ${redactCreator(cleanTargetAccount, { id: accRow.id, env })} in Central Hub...`);
      await sql`
        UPDATE competitor_profiles
        SET is_active = TRUE, updated_at = NOW()
        WHERE id = ${accRow.id};
      `;
    }
    return { paused: false, accRow };
  }

  console.log(`  [+] Auto-registering new creator profile: ${redactCreator(cleanTargetAccount, { env })}...`);
  [accRow] = await sql`
    INSERT INTO competitor_profiles (username, display_name, is_active, created_at, updated_at)
    VALUES (${cleanTargetAccount}, ${cleanTargetAccount}, TRUE, NOW(), NOW())
    ON CONFLICT (username) DO UPDATE SET
      is_active = TRUE,
      updated_at = NOW()
    RETURNING id, username, display_name, monthly_reach, profile_views, total_pins, is_active;
  `;
  return { paused: false, accRow };
}

export async function queryConsolidateCreatorMatrix(sql, targetAccount = '') {
  return sql`
    WITH winners_agg AS (
      SELECT LOWER(TRIM(BOTH FROM REPLACE(COALESCE(creator_username, ''), '@', ''))) AS account_username, COUNT(*)::int AS qualified_winners
      FROM universal_master_pins
      WHERE is_hydrated = TRUE AND (COALESCE(save_count, 0) >= 500 OR COALESCE(daily_save_velocity, 0) >= 5)
      GROUP BY 1
    ),
    catalog_agg AS (
      SELECT cp.id AS competitor_id, COUNT(cbp.pin_id)::int AS catalog_pins
      FROM competitor_profiles cp
      LEFT JOIN competitor_board_pins cbp ON cbp.competitor_id = cp.id
      GROUP BY cp.id
    )
    SELECT
      cp.id, cp.username, cp.display_name, cp.tracking_mode,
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
    WHERE (${targetAccount} = '' OR LOWER(TRIM(BOTH FROM REPLACE(COALESCE(cp.username, ''), '@', ''))) = LOWER(${targetAccount}))
      AND cp.is_active = TRUE
    ORDER BY cp.monthly_reach DESC NULLS LAST, cp.id ASC;
  `;
}

export async function queryConsolidateTopRisingPins(sql, targetAccount = '') {
  return sql`
    SELECT
      pin_id,
      creator_username AS account_username,
      title,
      domain,
      destination_url AS link,
      save_count AS saves,
      repin_count AS repins,
      daily_save_velocity AS velocity,
      updated_at AS last_updated_at
    FROM universal_master_pins
    WHERE (${targetAccount} = '' OR LOWER(TRIM(BOTH FROM REPLACE(COALESCE(creator_username, ''), '@', ''))) = LOWER(${targetAccount}))
      AND daily_save_velocity > 0
      AND updated_at >= NOW() - INTERVAL '48 hours'
    ORDER BY daily_save_velocity DESC NULLS LAST
    LIMIT 10;
  `;
}

export { matchesTargetBoard } from './creator-board-matcher.mjs';
