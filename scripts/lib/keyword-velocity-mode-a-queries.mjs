/**
 * scripts/lib/keyword-velocity-mode-a-queries.mjs
 *
 * Extracted Mode A campaign-scoped keyword ID queries and Phase 1B Dual-SERP pin pool query
 * (`< 185 LOC`) to keep `keyword-velocity-mode-a.mjs` comfortably below `< 485 LOC`.
 */

import { withDbRetry } from '../../src/db/client.mjs';
import { shardModSql } from '../../src/lib/sql-guards.mjs';

export async function queryModeACampaignScopedKeywordIds(sql, { workspaceIdInput = null, filterSqlFn }) {
  const rows = workspaceIdInput !== null
    ? await sql`
        SELECT tk.id
        FROM tracked_keywords tk
        WHERE (
            EXISTS (
              SELECT 1
              FROM keyword_folder_items kfi
              JOIN keyword_folders kf ON kf.id = kfi.folder_id
              WHERE kfi.keyword_id = tk.id
                AND kfi.is_active = TRUE
                AND kf.workspace_id = ${workspaceIdInput}
                AND ${filterSqlFn(sql, 'kf')}
            )
            OR (
              EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = ${workspaceIdInput} AND wk.keyword_id = tk.id AND wk.is_active = TRUE)
              AND NOT EXISTS (
                SELECT 1 FROM keyword_folder_items kfi_any
                JOIN keyword_folders kf_any ON kf_any.id = kfi_any.folder_id
                WHERE kfi_any.keyword_id = tk.id AND kf_any.workspace_id = ${workspaceIdInput}
              )
            )
          )
        ORDER BY tk.id ASC;
      `
    : await sql`
        SELECT tk.id
        FROM tracked_keywords tk
        WHERE (
            EXISTS (
              SELECT 1
              FROM keyword_folder_items kfi
              JOIN keyword_folders kf ON kf.id = kfi.folder_id
              WHERE kfi.keyword_id = tk.id
                AND kfi.is_active = TRUE
                AND ${filterSqlFn(sql, 'kf')}
            )
            OR EXISTS (
              SELECT 1 FROM workspace_keywords wk
              WHERE wk.keyword_id = tk.id
                AND wk.is_active = TRUE
                AND NOT EXISTS (
                  SELECT 1 FROM keyword_folder_items kfi_u
                  JOIN keyword_folders kf_u ON kf_u.id = kfi_u.folder_id
                  WHERE kfi_u.keyword_id = tk.id AND kf_u.workspace_id = wk.workspace_id
                )
            )
          )
        ORDER BY tk.id ASC;
      `;
  return (rows || []).map((r) => Number(r.id));
}

export async function queryModeATargetedKeywordIds(sql, { workspaceIdInput = null, filterSqlFn, terms = [] }) {
  const rows = workspaceIdInput !== null
    ? await sql`
        SELECT tk.id
        FROM tracked_keywords tk
        WHERE LOWER(tk.keyword) = ANY(${terms})
          AND (
            EXISTS (
              SELECT 1 FROM keyword_folder_items kfi
              JOIN keyword_folders kf ON kf.id = kfi.folder_id
              WHERE kfi.keyword_id = tk.id
                AND kfi.is_active = TRUE
                AND kf.workspace_id = ${workspaceIdInput}
                AND ${filterSqlFn(sql, 'kf')}
            )
            OR (
              EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = ${workspaceIdInput} AND wk.keyword_id = tk.id AND wk.is_active = TRUE)
              AND NOT EXISTS (
                SELECT 1 FROM keyword_folder_items kfi_any
                JOIN keyword_folders kf_any ON kf_any.id = kfi_any.folder_id
                WHERE kfi_any.keyword_id = tk.id AND kf_any.workspace_id = ${workspaceIdInput}
              )
            )
          )
        ORDER BY tk.id ASC;
      `
    : await sql`
        SELECT tk.id
        FROM tracked_keywords tk
        WHERE LOWER(tk.keyword) = ANY(${terms})
          AND (
            EXISTS (
              SELECT 1 FROM keyword_folder_items kfi
              JOIN keyword_folders kf ON kf.id = kfi.folder_id
              WHERE kfi.keyword_id = tk.id
                AND kfi.is_active = TRUE
                AND ${filterSqlFn(sql, 'kf')}
            )
            OR EXISTS (
              SELECT 1 FROM workspace_keywords wk
              WHERE wk.keyword_id = tk.id
                AND wk.is_active = TRUE
                AND NOT EXISTS (
                  SELECT 1 FROM keyword_folder_items kfi_u
                  JOIN keyword_folders kf_u ON kf_u.id = kfi_u.folder_id
                  WHERE kfi_u.keyword_id = tk.id AND kf_u.workspace_id = wk.workspace_id
                )
            )
          )
        ORDER BY tk.id ASC;
      `;
  return (rows || []).map((r) => Number(r.id));
}

export async function queryModeAGlobalSerpPins(phase1bSqlA, {
  velocityKeywordIds = [],
  workspaceIdInput = null,
  crawlScope = 'all_pins',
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
        AND (${crawlScope === 'active_serp'}::boolean = FALSE OR ksp.is_displaced = FALSE)
        AND ${shardModSql(phase1bSqlA, 'ksp.pin_id', workerIndex, workerTotal)}
        AND (
          ksp.is_displaced = FALSE
          OR LEAST(COALESCE(ksp.last_known_rank, 999), COALESCE(ksp.last_known_guest_rank, 999)) <= 50
          OR COALESCE(ump.daily_save_velocity, 0) >= 5
          OR ksp.updated_at >= NOW() - INTERVAL '3 days'
          OR MOD(EXTRACT(DOY FROM (NOW() AT TIME ZONE 'UTC')::date)::int + ksp.keyword_id, 5) = 0
        )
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
