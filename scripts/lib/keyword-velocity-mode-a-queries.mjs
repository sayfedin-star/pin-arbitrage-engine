/**
 * scripts/lib/keyword-velocity-mode-a-queries.mjs
 *
 * Extracted Mode A campaign-scoped keyword ID queries and Phase 1B Dual-SERP pin pool query
 * (`< 185 LOC`) to keep `keyword-velocity-mode-a.mjs` comfortably below `< 485 LOC`.
 */

import { withDbRetry } from '../../src/db/client.mjs';
import {
  shardModSql,
  activeSerpCampaignFilterSql,
  activeScopedKeywordWhereSql,
  trackedCreatorPinWatchlistGuardSql
} from '../../src/lib/sql-guards.mjs';

export async function queryModeACampaignScopedKeywordIds(sql, { workspaceIdInput = null, filterSqlFn }) {
  const whereSql = activeScopedKeywordWhereSql(sql, { workspaceId: workspaceIdInput, filterSqlFn });
  const rows = await sql`
    SELECT tk.id
    FROM tracked_keywords tk
    WHERE ${whereSql}
    ORDER BY tk.id ASC;
  `;
  return (rows || []).map((r) => Number(r.id));
}

export async function queryModeATargetedKeywordIds(sql, { workspaceIdInput = null, filterSqlFn, terms = [] }) {
  const whereSql = activeScopedKeywordWhereSql(sql, { workspaceId: workspaceIdInput, filterSqlFn });
  const rows = await sql`
    SELECT tk.id
    FROM tracked_keywords tk
    WHERE LOWER(tk.keyword) = ANY(${terms})
      AND ${whereSql}
    ORDER BY tk.id ASC;
  `;
  return (rows || []).map((r) => Number(r.id));
}

/**
 * Deterministic PG16 `ROW_NUMBER() OVER (ORDER BY tk.id ASC) - 1` modulo `workerTotal`
 * keyword slice for compact Mode A (`> 40` keywords / `>= 220 KB` matrix runs).
 */
export async function queryModeACompactSerpSlice(sql, {
  workspaceIdInput = null,
  filterSqlFn = activeSerpCampaignFilterSql,
  terms = [],
  workerIndex = 0,
  workerTotal = 1
} = {}) {
  const safeTotal = Math.max(1, Math.trunc(Number(workerTotal) || 1));
  const safeIndex = Math.max(0, Math.min(safeTotal - 1, Math.trunc(Number(workerIndex) || 0)));
  const whereSql = activeScopedKeywordWhereSql(sql, { workspaceId: workspaceIdInput, filterSqlFn });
  const cleanTerms = Array.isArray(terms) ? terms.filter(Boolean) : [];
  const rows = cleanTerms.length > 0
    ? await sql`
        WITH ordered_kw AS (
          SELECT tk.id, (ROW_NUMBER() OVER (ORDER BY tk.id ASC) - 1) AS row_idx
          FROM tracked_keywords tk
          WHERE LOWER(tk.keyword) = ANY(${cleanTerms})
            AND ${whereSql}
        )
        SELECT id FROM ordered_kw WHERE (row_idx % ${safeTotal}) = ${safeIndex} ORDER BY id ASC;
      `
    : await sql`
        WITH ordered_kw AS (
          SELECT tk.id, (ROW_NUMBER() OVER (ORDER BY tk.id ASC) - 1) AS row_idx
          FROM tracked_keywords tk
          WHERE ${whereSql}
        )
        SELECT id FROM ordered_kw WHERE (row_idx % ${safeTotal}) = ${safeIndex} ORDER BY id ASC;
      `;
  return (rows || []).map((r) => Number(r.id)).filter((n) => Number.isInteger(n) && n > 0);
}

/**
 * Deterministic PG16 `ROW_NUMBER() OVER (ORDER BY tk.id ASC) - 1` modulo `workerTotal`
 * folder SERP keyword slice for compact Mode C runs.
 */
export async function queryModeCCompactFolderSerpSlice(sql, {
  folderId,
  workspaceId = null,
  terms = [],
  workerIndex = 0,
  workerTotal = 1
} = {}) {
  const fid = Number(folderId);
  if (!Number.isInteger(fid) || fid <= 0) return [];
  const wid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;
  const safeTotal = Math.max(1, Math.trunc(Number(workerTotal) || 1));
  const safeIndex = Math.max(0, Math.min(safeTotal - 1, Math.trunc(Number(workerIndex) || 0)));
  const cleanTerms = Array.isArray(terms) ? terms.filter(Boolean) : [];
  const rows = cleanTerms.length > 0
    ? await sql`
        WITH ordered_kw AS (
          SELECT tk.id, (ROW_NUMBER() OVER (ORDER BY tk.id ASC) - 1) AS row_idx
          FROM keyword_folder_items kfi
          JOIN keyword_folders kf ON kf.id = kfi.folder_id
          JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
          WHERE kfi.folder_id = ${fid}
            AND kfi.is_active = TRUE
            AND (${wid}::int IS NULL OR kf.workspace_id = ${wid}::int)
            AND LOWER(tk.keyword) = ANY(${cleanTerms})
            AND ${activeSerpCampaignFilterSql(sql, 'kf')}
        )
        SELECT id FROM ordered_kw WHERE (row_idx % ${safeTotal}) = ${safeIndex} ORDER BY id ASC;
      `
    : await sql`
        WITH ordered_kw AS (
          SELECT tk.id, (ROW_NUMBER() OVER (ORDER BY tk.id ASC) - 1) AS row_idx
          FROM keyword_folder_items kfi
          JOIN keyword_folders kf ON kf.id = kfi.folder_id
          JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
          WHERE kfi.folder_id = ${fid}
            AND kfi.is_active = TRUE
            AND (${wid}::int IS NULL OR kf.workspace_id = ${wid}::int)
            AND ${activeSerpCampaignFilterSql(sql, 'kf')}
        )
        SELECT id FROM ordered_kw WHERE (row_idx % ${safeTotal}) = ${safeIndex} ORDER BY id ASC;
      `;
  return (rows || []).map((r) => Number(r.id)).filter((n) => Number.isInteger(n) && n > 0);
}

export async function queryModeAGlobalSerpPins(phase1bSqlA, {
  velocityKeywordIds = [],
  workspaceIdInput = null,
  workerIndex = 0,
  workerTotal = 1,
  retryOpts = { maxRetries: 2, baseDelayMs: 1500, maxDelayMs: 6000, retryOnStatementTimeout: true }
}) {
  if (!Array.isArray(velocityKeywordIds) || velocityKeywordIds.length === 0) return [];
  return await withDbRetry(() => phase1bSqlA`
    WITH global_ksp AS (
      SELECT
        ksp.pin_id, ksp.keyword_id,
        ksp.rank_position, ksp.last_known_rank,
        ksp.guest_rank_position, ksp.last_known_guest_rank,
        ump.creator_username, ump.board_name, ump.description, ump.alt_text, ump.dominant_color,
        ump.comment_count, ump.share_count,
        ump.save_count, ump.repin_count, ump.daily_save_velocity,
        ump.created_at_pinterest, ump.creation_method,
        ump.is_hydrated, ump.is_hydrated AS is_deep_hydrated,
        ump.last_scraped_at, ump.visual_annotations, ump.image_signature, ump.metadata, ump.title,
        COALESCE(ump.clean_domain, ump.domain, '') AS domain, ump.destination_url, ump.image_url,
        ksp.crawled_at, ksp.updated_at, ksp.is_displaced,
        CASE WHEN ump.last_scraped_at IS NOT NULL AND (ump.last_scraped_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date THEN ump.save_count ELSE NULL END AS baseline_day_saves,
        CASE WHEN ump.last_scraped_at IS NOT NULL AND (ump.last_scraped_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date THEN (ump.last_scraped_at AT TIME ZONE 'UTC')::date ELSE NULL END AS baseline_day_date
      FROM keyword_serp_positions ksp
      JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
      WHERE ksp.keyword_id = ANY(${velocityKeywordIds})
        AND (${workspaceIdInput}::int IS NULL OR ksp.workspace_id = ${workspaceIdInput})
        AND ksp.pin_id IS NOT NULL AND ksp.pin_id <> ''
        AND COALESCE(ump.metadata->>'is_deleted', 'false') <> 'true'
        AND COALESCE(ump.metadata->>'deleted_status', '') <> 'archived_404'
        AND ${shardModSql(phase1bSqlA, 'ksp.pin_id', workerIndex, workerTotal)}
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ksp.workspace_id
            AND kip.keyword_id = ksp.keyword_id
            AND kip.pin_id = ksp.pin_id
        )
    ),
    aggregated_positions AS (
      SELECT
        pin_id,
        jsonb_agg(jsonb_build_object(
          'keyword_id', keyword_id,
          'rank_position', rank_position,
          'guest_rank_position', guest_rank_position,
          'is_displaced', is_displaced,
          'last_known_rank', last_known_rank,
          'last_known_guest_rank', last_known_guest_rank
        )) AS folder_positions
      FROM global_ksp
      GROUP BY pin_id
    )
    SELECT DISTINCT ON (g.pin_id)
      g.pin_id, g.keyword_id, g.rank_position, g.last_known_rank, g.guest_rank_position, g.last_known_guest_rank,
      g.creator_username, g.board_name, g.description, g.alt_text, g.dominant_color,
      g.comment_count, g.share_count,
      g.save_count, g.repin_count, g.daily_save_velocity,
      g.created_at_pinterest, g.creation_method,
      g.is_hydrated, g.is_deep_hydrated, g.last_scraped_at, g.visual_annotations, g.image_signature, g.metadata, g.title, g.domain, g.destination_url, g.image_url,
      g.crawled_at, g.updated_at, g.is_displaced,
      g.baseline_day_saves, g.baseline_day_date,
      ap.folder_positions
    FROM global_ksp g
    JOIN aggregated_positions ap ON ap.pin_id = g.pin_id
    ORDER BY g.pin_id, g.is_displaced ASC, LEAST(COALESCE(g.rank_position, 9999), COALESCE(g.guest_rank_position, 9999)) ASC;
  `, retryOpts);
}

/**
 * Fetches active `workspace_creator_tracked_pins` sharded across workers for uninterrupted
 * daily snapshots even when a workspace has `0` active SERP keywords.
 */
export async function fetchCreatorTrackedPinsForWorker(targetSql, { workerIndex = 0, workerTotal = 20, workspaceId = null } = {}) {
  if (!targetSql || typeof targetSql !== 'function') return [];
  const wTotal = Math.max(1, Number(workerTotal) || 20);
  const wIdx = Math.max(0, Math.min(wTotal - 1, Number(workerIndex) || 0));
  const cleanWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;
  return await targetSql`
    SELECT DISTINCT ON (wctp.pin_id)
      wctp.pin_id, NULL::int AS keyword_id,
      NULL::int AS rank_position, NULL::int AS last_known_rank,
      NULL::int AS guest_rank_position, NULL::int AS last_known_guest_rank,
      ump.creator_username, ump.board_name, ump.description, ump.alt_text, ump.dominant_color,
      ump.comment_count, ump.share_count, ump.save_count, ump.repin_count,
      ump.daily_save_velocity, ump.daily_repin_velocity, ump.created_at_pinterest, ump.creation_method,
      COALESCE(ump.is_hydrated, FALSE) AS is_hydrated, COALESCE(ump.is_hydrated, FALSE) AS is_deep_hydrated,
      ump.last_scraped_at, ump.visual_annotations, ump.image_signature, ump.metadata, ump.title,
      COALESCE(ump.clean_domain, ump.domain, '') AS domain, ump.destination_url, ump.image_url,
      COALESCE(ump.last_scraped_at, wctp.enrolled_at) AS crawled_at, wctp.enrolled_at AS updated_at,
      FALSE AS is_displaced, TRUE AS is_creator_tracked_pin,
      CASE WHEN ump.last_scraped_at IS NOT NULL AND (ump.last_scraped_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date THEN ump.save_count ELSE NULL END AS baseline_day_saves,
      CASE WHEN ump.last_scraped_at IS NOT NULL AND (ump.last_scraped_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date THEN (ump.last_scraped_at AT TIME ZONE 'UTC')::date ELSE NULL END AS baseline_day_date,
      '[]'::jsonb AS folder_positions
    FROM public.workspace_creator_tracked_pins wctp
    INNER JOIN public.competitor_profiles cp ON cp.id = wctp.competitor_id
    LEFT JOIN universal_master_pins ump ON ump.pin_id = wctp.pin_id
    WHERE wctp.is_active = TRUE
      AND wctp.pin_id ~ '^[0-9]{10,30}$'
      AND COALESCE(ump.metadata->>'is_deleted', 'false') <> 'true'
      AND COALESCE(ump.metadata->>'deleted_status', '') <> 'archived_404'
      AND ${trackedCreatorPinWatchlistGuardSql(targetSql, { wctpAlias: 'wctp', cpAlias: 'cp' })}
      AND ${shardModSql(targetSql, 'wctp.pin_id', wIdx, wTotal)}
      AND (${cleanWid}::int IS NULL OR wctp.workspace_id = ${cleanWid})
    ORDER BY wctp.pin_id ASC, wctp.enrolled_at DESC;
  `;
}

/**
 * Fetches active `full_sweep` watchlist creator board pins sharded across workers for
 * uninterrupted daily snapshots even when a workspace has `0` active SERP keywords.
 */
export async function fetchFullSweepWatchlistBoardPinsForWorker(targetSql, { workerIndex = 0, workerTotal = 20, workspaceId = null } = {}) {
  if (!targetSql || typeof targetSql !== 'function') return [];
  const wTotal = Math.max(1, Number(workerTotal) || 20);
  const wIdx = Math.max(0, Math.min(wTotal - 1, Number(workerIndex) || 0));
  const cleanWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;
  return await targetSql`
    SELECT DISTINCT ON (cbp.pin_id)
      cbp.pin_id, NULL::int AS keyword_id,
      NULL::int AS rank_position, NULL::int AS last_known_rank,
      NULL::int AS guest_rank_position, NULL::int AS last_known_guest_rank,
      ump.creator_username, ump.board_name, ump.description, ump.alt_text, ump.dominant_color,
      ump.comment_count, ump.share_count, ump.save_count, ump.repin_count,
      ump.daily_save_velocity, ump.daily_repin_velocity, ump.created_at_pinterest, ump.creation_method,
      COALESCE(ump.is_hydrated, FALSE) AS is_hydrated, COALESCE(ump.is_hydrated, FALSE) AS is_deep_hydrated,
      ump.last_scraped_at, ump.visual_annotations, ump.image_signature, ump.metadata, ump.title,
      COALESCE(ump.clean_domain, ump.domain, '') AS domain, ump.destination_url, ump.image_url,
      COALESCE(ump.last_scraped_at, cbp.updated_at) AS crawled_at, cbp.updated_at AS updated_at,
      FALSE AS is_displaced, TRUE AS is_full_sweep_board_pin,
      CASE WHEN ump.last_scraped_at IS NOT NULL AND (ump.last_scraped_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date THEN ump.save_count ELSE NULL END AS baseline_day_saves,
      CASE WHEN ump.last_scraped_at IS NOT NULL AND (ump.last_scraped_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date THEN (ump.last_scraped_at AT TIME ZONE 'UTC')::date ELSE NULL END AS baseline_day_date,
      '[]'::jsonb AS folder_positions
    FROM competitor_board_pins cbp
    JOIN competitor_profiles cp ON cp.id = cbp.competitor_id
    JOIN workspace_watchlist ww
      ON ww.entity_type = 'creator'
     AND LOWER(ww.entity_key) = LOWER(cp.username)
    LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
    LEFT JOIN universal_master_pins ump ON ump.pin_id = cbp.pin_id
    WHERE ww.is_paused = FALSE
      AND ww.sweep_mode = 'full_sweep'
      AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
      AND cbp.pin_id ~ '^[0-9]{10,30}$'
      AND COALESCE(ump.metadata->>'is_deleted', 'false') <> 'true'
      AND COALESCE(ump.metadata->>'deleted_status', '') <> 'archived_404'
      AND ${shardModSql(targetSql, 'cbp.pin_id', wIdx, wTotal)}
      AND (${cleanWid}::int IS NULL OR ww.workspace_id = ${cleanWid})
    ORDER BY cbp.pin_id ASC, cbp.updated_at DESC;
  `;
}
