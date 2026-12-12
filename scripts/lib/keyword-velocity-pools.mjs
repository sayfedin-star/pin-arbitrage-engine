/**
 * scripts/lib/keyword-velocity-pools.mjs
 *
 * Sharded Standalone Pin Pool Queries for the 20-Runner Daily Velocity Fleet:
 * - `fetchCampaignTrackedPinsForWorker` (gated with `activeVelocityCampaignFilterSql`)
 * - `fetchWatchlistPinsForWorker` (gated with `COALESCE(ww.is_paused, FALSE) = FALSE`)
 * - `fetchNewbornInboxPinsForWorker` (`workspace_newborn_pins` sharded via `shardModSql` / `idx_wnp_active_mod20`)
 */

import {
  activeVelocityCampaignFilterSql,
  shardModSql
} from '../../src/lib/sql-guards.mjs';
import { liveMasterPinPredicateSql } from '../../src/lib/live-pin-sql.mjs';

/**
 * Fetches active Campaign tracked pins (`campaign_tracked_pins`: search/newborn/related)
 * shard-partitioned across the 20-runner Daily Pulse fleet, gated with `activeVelocityCampaignFilterSql`.
 */
export async function fetchCampaignTrackedPinsForWorker(targetSql, { workerIndex = 0, workerTotal = 20, folderId = null, workspaceId = null } = {}) {
  if (!targetSql || typeof targetSql !== 'function') return [];
  const wTotal = Math.max(1, Number(workerTotal) || 20);
  const wIdx = Math.max(0, Math.min(wTotal - 1, Number(workerIndex) || 0));
  const cleanFolderId = Number.isInteger(Number(folderId)) && Number(folderId) > 0 ? Number(folderId) : null;
  const cleanWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;

  try {
    return await targetSql`
      SELECT DISTINCT ON (ctp.pin_id)
        ctp.pin_id,
        NULL::int AS keyword_id,
        NULL::int AS rank_position,
        NULL::int AS last_known_rank,
        NULL::int AS guest_rank_position,
        NULL::int AS last_known_guest_rank,
        ump.creator_username,
        ump.board_name,
        ump.description,
        ump.alt_text,
        ump.dominant_color,
        ump.comment_count,
        ump.share_count,
        ump.save_count,
        ump.repin_count,
        ump.daily_save_velocity,
        ump.daily_repin_velocity,
        ump.created_at_pinterest,
        ump.creation_method,
        COALESCE(ump.is_hydrated, FALSE) AS is_hydrated,
        COALESCE(ump.is_hydrated, FALSE) AS is_deep_hydrated,
        ump.last_scraped_at,
        ump.visual_annotations,
        ump.image_signature,
        ump.metadata,
        ump.title,
        COALESCE(ump.clean_domain, ump.domain, '') AS domain,
        ump.destination_url,
        ump.image_url,
        COALESCE(ump.last_scraped_at, ctp.added_at) AS crawled_at,
        ctp.added_at AS updated_at,
        FALSE AS is_displaced,
        TRUE AS is_campaign_tracked,
        CASE
          WHEN ump.last_scraped_at IS NOT NULL
           AND (ump.last_scraped_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
          THEN ump.save_count
          ELSE NULL
        END AS baseline_day_saves,
        CASE
          WHEN ump.last_scraped_at IS NOT NULL
           AND (ump.last_scraped_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
          THEN (ump.last_scraped_at AT TIME ZONE 'UTC')::date
          ELSE NULL
        END AS baseline_day_date,
        '[]'::jsonb AS folder_positions
      FROM campaign_tracked_pins ctp
      JOIN keyword_folders kf ON kf.id = ctp.folder_id AND kf.workspace_id = ctp.workspace_id
      LEFT JOIN universal_master_pins ump ON ump.pin_id = ctp.pin_id
      WHERE ctp.is_active = TRUE
        AND ctp.pin_id ~ '^[0-9]{10,30}$'
        AND ${liveMasterPinPredicateSql(targetSql, 'ump')}
        AND ${activeVelocityCampaignFilterSql(targetSql, 'kf')}
        AND ${shardModSql(targetSql, 'ctp.pin_id', wIdx, wTotal)}
        AND (${cleanFolderId}::int IS NULL OR ctp.folder_id = ${cleanFolderId})
        AND (${cleanWid}::int IS NULL OR kf.workspace_id = ${cleanWid})
      ORDER BY ctp.pin_id ASC, ctp.added_at DESC;
    `;
  } catch (err) {
    console.error('[keyword-velocity-crawler] fetchCampaignTrackedPinsForWorker SQL error:', err?.message || err);
    throw err;
  }
}

/**
 * Fetches Saved Pins tracked in `workspace_watchlist` (`entity_type = 'pin'`)
 * shard-partitioned across the 20-runner Daily Pulse fleet, skipping paused rows.
 */
export async function fetchWatchlistPinsForWorker(targetSql, { workerIndex = 0, workerTotal = 20, workspaceId = null } = {}) {
  if (!targetSql || typeof targetSql !== 'function') return [];
  const wTotal = Math.max(1, Number(workerTotal) || 20);
  const wIdx = Math.max(0, Math.min(wTotal - 1, Number(workerIndex) || 0));
  const cleanWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;

  try {
    return await targetSql`
      SELECT DISTINCT ON (ww.entity_key)
        ww.entity_key AS pin_id,
        NULL::int AS keyword_id,
        NULL::int AS rank_position,
        NULL::int AS last_known_rank,
        NULL::int AS guest_rank_position,
        NULL::int AS last_known_guest_rank,
        ump.creator_username,
        ump.board_name,
        ump.description,
        ump.alt_text,
        ump.dominant_color,
        ump.comment_count,
        ump.share_count,
        ump.save_count,
        ump.repin_count,
        ump.daily_save_velocity,
        ump.daily_repin_velocity,
        ump.created_at_pinterest,
        ump.creation_method,
        COALESCE(ump.is_hydrated, FALSE) AS is_hydrated,
        COALESCE(ump.is_hydrated, FALSE) AS is_deep_hydrated,
        ump.last_scraped_at,
        ump.visual_annotations,
        ump.image_signature,
        ump.metadata,
        ump.title,
        COALESCE(ump.clean_domain, ump.domain, '') AS domain,
        ump.destination_url,
        ump.image_url,
        COALESCE(ump.last_scraped_at, ww.created_at) AS crawled_at,
        ww.updated_at AS updated_at,
        FALSE AS is_displaced,
        TRUE AS is_watchlist_pin,
        CASE
          WHEN ump.last_scraped_at IS NOT NULL
           AND (ump.last_scraped_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
          THEN ump.save_count
          ELSE NULL
        END AS baseline_day_saves,
        CASE
          WHEN ump.last_scraped_at IS NOT NULL
           AND (ump.last_scraped_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
          THEN (ump.last_scraped_at AT TIME ZONE 'UTC')::date
          ELSE NULL
        END AS baseline_day_date,
        '[]'::jsonb AS folder_positions
      FROM workspace_watchlist ww
      LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
      LEFT JOIN universal_master_pins ump ON ump.pin_id = ww.entity_key
      WHERE ww.entity_type = 'pin'
        AND ww.is_paused = FALSE
        AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
        AND ww.entity_key ~ '^[0-9]{10,30}$'
        AND ${liveMasterPinPredicateSql(targetSql, 'ump')}
        AND ${shardModSql(targetSql, 'ww.entity_key', wIdx, wTotal)}
        AND (${cleanWid}::int IS NULL OR ww.workspace_id = ${cleanWid})
      ORDER BY ww.entity_key ASC, ww.updated_at DESC;
    `;
  } catch (err) {
    console.error('[keyword-velocity-crawler] fetchWatchlistPinsForWorker SQL error:', err?.message || err);
    throw err;
  }
}

/**
 * Fetches active Newborn Inbox pins (`workspace_newborn_pins`, `stage IN ('discovered', 'watchlist', 'promoted')`)
 * shard-partitioned via `shardModSql` (matching `idx_wnp_active_mod20`), filtering campaigns where
 * `wnp.folder_id IS NULL` or campaign passes `activeVelocityCampaignFilterSql`.
 * Supports both `(sql, workerIndex, workerTotal, extraOpts)` and `(sql, { workerIndex, workerTotal, folderId, workspaceId })`.
 */
export async function fetchNewbornInboxPinsForWorker(targetSql, workerIndexOrOpts = 0, workerTotalArg = 20, extraOpts = {}) {
  if (!targetSql || typeof targetSql !== 'function') return [];
  const isObj = workerIndexOrOpts !== null && typeof workerIndexOrOpts === 'object';
  const rawIdx = isObj ? workerIndexOrOpts.workerIndex : workerIndexOrOpts;
  const rawTotal = isObj ? workerIndexOrOpts.workerTotal : workerTotalArg;
  const folderId = isObj ? workerIndexOrOpts.folderId : extraOpts?.folderId;
  const workspaceId = isObj ? workerIndexOrOpts.workspaceId : extraOpts?.workspaceId;

  const wTotal = Math.max(1, Number(rawTotal) || 20);
  const wIdx = Math.max(0, Math.min(wTotal - 1, Number(rawIdx) || 0));
  const cleanFolderId = Number.isInteger(Number(folderId)) && Number(folderId) > 0 ? Number(folderId) : null;
  const cleanWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;

  try {
    return await targetSql`
      SELECT DISTINCT ON (wnp.pin_id)
        wnp.pin_id,
        NULL::int AS keyword_id,
        NULL::int AS rank_position,
        NULL::int AS last_known_rank,
        NULL::int AS guest_rank_position,
        NULL::int AS last_known_guest_rank,
        ump.creator_username,
        ump.board_name,
        ump.description,
        ump.alt_text,
        ump.dominant_color,
        ump.comment_count,
        ump.share_count,
        ump.save_count,
        ump.repin_count,
        ump.daily_save_velocity,
        ump.daily_repin_velocity,
        ump.created_at_pinterest,
        ump.creation_method,
        COALESCE(ump.is_hydrated, FALSE) AS is_hydrated,
        COALESCE(ump.is_hydrated, FALSE) AS is_deep_hydrated,
        ump.last_scraped_at,
        ump.visual_annotations,
        ump.image_signature,
        ump.metadata,
        ump.title,
        COALESCE(ump.clean_domain, ump.domain, '') AS domain,
        ump.destination_url,
        ump.image_url,
        COALESCE(ump.last_scraped_at, wnp.first_seen_at) AS crawled_at,
        wnp.updated_at AS updated_at,
        FALSE AS is_displaced,
        TRUE AS is_newborn_inbox_pin,
        CASE
          WHEN ump.last_scraped_at IS NOT NULL
           AND (ump.last_scraped_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
          THEN ump.save_count
          ELSE NULL
        END AS baseline_day_saves,
        CASE
          WHEN ump.last_scraped_at IS NOT NULL
           AND (ump.last_scraped_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
          THEN (ump.last_scraped_at AT TIME ZONE 'UTC')::date
          ELSE NULL
        END AS baseline_day_date,
        '[]'::jsonb AS folder_positions
      FROM workspace_newborn_pins wnp
      JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
      LEFT JOIN keyword_folders kf ON kf.id = wnp.folder_id AND kf.workspace_id = wnp.workspace_id
      WHERE wnp.stage <> 'discarded'
        AND wnp.pin_id ~ '^[0-9]{10,30}$'
        AND ${liveMasterPinPredicateSql(targetSql, 'ump')}
        AND (wnp.folder_id IS NULL OR ${activeVelocityCampaignFilterSql(targetSql, 'kf')})
        AND ${shardModSql(targetSql, 'wnp.pin_id', wIdx, wTotal)}
        AND (${cleanFolderId}::int IS NULL OR wnp.folder_id = ${cleanFolderId})
        AND (${cleanWid}::int IS NULL OR wnp.workspace_id = ${cleanWid})
      ORDER BY wnp.pin_id ASC, wnp.updated_at DESC;
    `;
  } catch (err) {
    console.error('[keyword-velocity-crawler] fetchNewbornInboxPinsForWorker SQL error:', err?.message || err);
    throw err;
  }
}
