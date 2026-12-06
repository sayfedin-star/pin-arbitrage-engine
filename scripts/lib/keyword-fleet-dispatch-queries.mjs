/**
 * scripts/lib/keyword-fleet-dispatch-queries.mjs
 *
 * Database queries & pause/quota guards for Stage 0 `keyword-fleet-dispatch.mjs` (`< 300 LOC`).
 * - Gates active SERP campaigns via `activeSerpCampaignFilterSql(sql, 'kf')`.
 * - Gates Velocity tracking counts via `activeVelocityCampaignFilterSql(sql, 'kf')`.
 * - Inherits SERP Top-N via `COALESCE(kfi.serp_top_n, kf.serp_top_n, ws.default_serp_top_n, 25)`.
 * - Re-exports folder/standalone query helpers from `./keyword-fleet-dispatch-folder-queries.mjs`.
 */

import {
  activeSerpCampaignFilterSql,
  activeVelocityCampaignFilterSql
} from '../../src/lib/sql-guards.mjs';
import { clampSerpTopN } from './keyword-fleet-dispatch-folder-queries.mjs';

export {
  clampSerpTopN,
  parseOptionalWorkspaceId,
  isFolderMetadataPaused,
  resolveStage0ExpansionConfig,
  fetchStandaloneVelocityCounts,
  fetchFolderRowForDispatch,
  fetchFolderKeywordsForDispatch,
  fetchFolderExistingPinCount,
  fetchKeywordExistingPinCount
} from './keyword-fleet-dispatch-folder-queries.mjs';

export async function ensureKeywordRow(sql, kwStr, defaultTargetPins, workspaceId = null) {
  let [row] = await sql`
    SELECT id, keyword, category, metadata
    FROM tracked_keywords WHERE LOWER(keyword) = ${kwStr};
  `;
  if (!row) {
    [row] = await sql`
      INSERT INTO tracked_keywords (keyword, category)
      VALUES (${kwStr}, 'General')
      ON CONFLICT (keyword) DO UPDATE SET updated_at = NOW()
      RETURNING id, keyword, category, metadata;
    `;
  }
  if (row && workspaceId !== null && Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0) {
    await sql`
      INSERT INTO workspace_keywords (workspace_id, keyword_id, updated_at)
      VALUES (${Number(workspaceId)}, ${row.id}, NOW())
      ON CONFLICT (workspace_id, keyword_id) DO NOTHING;
    `;
  }
  return row ? { ...row, target_pin_count: clampSerpTopN(defaultTargetPins, 25) } : null;
}

export async function resolveKeywordCampaignSwitches(sql, kwLower, workspaceId = null) {
  const rows = workspaceId !== null
    ? await sql`
        SELECT
          COUNT(*) FILTER (WHERE kf.workspace_id = ${workspaceId})::int AS linked_count,
          COUNT(*)::int AS total_linked_count,
          COALESCE(BOOL_OR(${activeSerpCampaignFilterSql(sql, 'kf')} AND kfi.is_active = TRUE) FILTER (WHERE kf.workspace_id = ${workspaceId}), FALSE) AS has_active_serp,
          COALESCE(BOOL_OR(${activeVelocityCampaignFilterSql(sql, 'kf')} AND kfi.is_active = TRUE) FILTER (WHERE kf.workspace_id = ${workspaceId}), FALSE) AS has_active_velocity,
          EXISTS (
            SELECT 1 FROM workspace_keywords wk
            JOIN tracked_keywords tk_w ON tk_w.id = wk.keyword_id
            WHERE wk.workspace_id = ${workspaceId} AND LOWER(tk_w.keyword) = ${kwLower}
          ) AS has_workspace_keyword,
          EXISTS (
            SELECT 1 FROM workspace_keywords wk
            JOIN tracked_keywords tk_w ON tk_w.id = wk.keyword_id
            WHERE wk.workspace_id = ${workspaceId} AND wk.is_active = TRUE AND LOWER(tk_w.keyword) = ${kwLower}
          ) AS has_active_workspace_keyword
        FROM tracked_keywords tk
        LEFT JOIN keyword_folder_items kfi ON kfi.keyword_id = tk.id
        LEFT JOIN keyword_folders kf ON kf.id = kfi.folder_id
        WHERE LOWER(tk.keyword) = ${kwLower};
      `
    : await sql`
        SELECT
          COUNT(kfi.id)::int AS linked_count,
          COUNT(kfi.id)::int AS total_linked_count,
          COALESCE(BOOL_OR(${activeSerpCampaignFilterSql(sql, 'kf')} AND kfi.is_active = TRUE), FALSE) AS has_active_serp,
          COALESCE(BOOL_OR(${activeVelocityCampaignFilterSql(sql, 'kf')} AND kfi.is_active = TRUE), FALSE) AS has_active_velocity,
          EXISTS (
            SELECT 1 FROM workspace_keywords wk
            JOIN tracked_keywords tk_w ON tk_w.id = wk.keyword_id
            WHERE LOWER(tk_w.keyword) = ${kwLower}
          ) AS has_workspace_keyword,
          EXISTS (
            SELECT 1 FROM workspace_keywords wk
            JOIN tracked_keywords tk_w ON tk_w.id = wk.keyword_id
            WHERE wk.is_active = TRUE AND LOWER(tk_w.keyword) = ${kwLower}
          ) AS has_active_workspace_keyword,
          EXISTS (
            SELECT 1 FROM workspace_keywords wk_u
            JOIN tracked_keywords tk_u ON tk_u.id = wk_u.keyword_id
            WHERE wk_u.is_active = TRUE
              AND LOWER(tk_u.keyword) = ${kwLower}
              AND NOT EXISTS (
                SELECT 1 FROM keyword_folder_items kfi_u
                JOIN keyword_folders kf_u ON kf_u.id = kfi_u.folder_id
                WHERE kfi_u.keyword_id = wk_u.keyword_id
                  AND kf_u.workspace_id = wk_u.workspace_id
              )
          ) AS has_active_ungrouped_workspace_keyword
        FROM tracked_keywords tk
        LEFT JOIN keyword_folder_items kfi ON kfi.keyword_id = tk.id
        LEFT JOIN keyword_folders kf ON kf.id = kfi.folder_id
        WHERE LOWER(tk.keyword) = ${kwLower};
      `;
  const row = rows?.[0];
  const linkedCount = Number(row?.linked_count || 0);
  if (linkedCount === 0) {
    if (workspaceId !== null && !row?.has_workspace_keyword) {
      return { serpAllowed: false, velocityAllowed: false, blocked: true, foreignBlocked: true };
    }
    if (row?.has_workspace_keyword && !row?.has_active_workspace_keyword) {
      return { serpAllowed: false, velocityAllowed: false, blocked: true, foreignBlocked: false };
    }
    return { serpAllowed: true, velocityAllowed: true, blocked: false, foreignBlocked: false };
  }
  const hasActiveUngrouped = workspaceId === null && row?.has_active_ungrouped_workspace_keyword === true;
  const serpAllowed = row?.has_active_serp === true || hasActiveUngrouped;
  const velocityAllowed = row?.has_active_velocity === true || hasActiveUngrouped;
  return { serpAllowed, velocityAllowed, blocked: !serpAllowed && !velocityAllowed, foreignBlocked: false };
}

export async function resolveKeywordEffectiveSerpTopN(sql, keywordId, fallback = 25, { workspaceId = null } = {}) {
  const safeFallback = clampSerpTopN(fallback, 25);
  const cleanWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0
    ? Number(workspaceId)
    : null;
  const rows = cleanWid !== null
    ? await sql`
        SELECT COALESCE(
          (
            SELECT MAX(COALESCE(kfi.serp_top_n, kf.serp_top_n, ws.default_serp_top_n, 25))::int
            FROM keyword_folder_items kfi
            JOIN keyword_folders kf ON kf.id = kfi.folder_id
            LEFT JOIN workspace_settings ws ON ws.workspace_id = kf.workspace_id
            WHERE kfi.keyword_id = ${keywordId}
              AND kfi.is_active = TRUE
              AND kf.workspace_id = ${cleanWid}
              AND ${activeSerpCampaignFilterSql(sql, 'kf')}
          ),
          (
            SELECT ws_cur.default_serp_top_n::int
            FROM workspace_settings ws_cur
            WHERE ws_cur.workspace_id = ${cleanWid}
            LIMIT 1
          )
        )::int AS effective_serp_top_n;
      `
    : await sql`
        SELECT MAX(top_n)::int AS effective_serp_top_n
        FROM (
          SELECT COALESCE(kfi.serp_top_n, kf.serp_top_n, ws.default_serp_top_n, 25)::int AS top_n
          FROM keyword_folder_items kfi
          JOIN keyword_folders kf ON kf.id = kfi.folder_id
          LEFT JOIN workspace_settings ws ON ws.workspace_id = kf.workspace_id
          WHERE kfi.keyword_id = ${keywordId}
            AND kfi.is_active = TRUE
            AND ${activeSerpCampaignFilterSql(sql, 'kf')}
          UNION ALL
          SELECT COALESCE(ws_u.default_serp_top_n, 25)::int AS top_n
          FROM workspace_keywords wk_u
          LEFT JOIN workspace_settings ws_u ON ws_u.workspace_id = wk_u.workspace_id
          WHERE wk_u.keyword_id = ${keywordId}
            AND wk_u.is_active = TRUE
            AND NOT EXISTS (
              SELECT 1 FROM keyword_folder_items kfi_u
              JOIN keyword_folders kf_u ON kf_u.id = kfi_u.folder_id
              WHERE kfi_u.keyword_id = wk_u.keyword_id
                AND kf_u.workspace_id = wk_u.workspace_id
            )
        ) effective_quotas;
      `;
  const raw = rows?.[0]?.effective_serp_top_n;
  return raw !== null && raw !== undefined ? clampSerpTopN(raw, safeFallback) : safeFallback;
}

export async function fetchActiveSerpKeywords(sql, { workspaceId = null, globalFallbackSerpPins = 25 } = {}) {
  return workspaceId !== null
    ? await sql`
        SELECT
          tk.id, tk.keyword, tk.category,
          COALESCE((
            SELECT MAX(COALESCE(kfi2.serp_top_n, kf2.serp_top_n, ws2.default_serp_top_n, 25))::int
            FROM keyword_folder_items kfi2
            JOIN keyword_folders kf2 ON kf2.id = kfi2.folder_id
            LEFT JOIN workspace_settings ws2 ON ws2.workspace_id = kf2.workspace_id
            WHERE kfi2.keyword_id = tk.id
              AND kfi2.is_active = TRUE
              AND kf2.workspace_id = ${workspaceId}
              AND ${activeSerpCampaignFilterSql(sql, 'kf2')}
          ), ws_cur.default_serp_top_n, ${globalFallbackSerpPins})::int AS target_pin_count,
          COALESCE((
            SELECT MAX(COALESCE(kfi2.serp_top_n, kf2.serp_top_n, ws2.default_serp_top_n, 25))::int
            FROM keyword_folder_items kfi2
            JOIN keyword_folders kf2 ON kf2.id = kfi2.folder_id
            LEFT JOIN workspace_settings ws2 ON ws2.workspace_id = kf2.workspace_id
            WHERE kfi2.keyword_id = tk.id
              AND kfi2.is_active = TRUE
              AND kf2.workspace_id = ${workspaceId}
              AND ${activeSerpCampaignFilterSql(sql, 'kf2')}
          ), ws_cur.default_serp_top_n, ${globalFallbackSerpPins})::int AS effective_serp_top_n
        FROM tracked_keywords tk
        LEFT JOIN workspace_keywords wk ON wk.workspace_id = ${workspaceId} AND wk.keyword_id = tk.id
        LEFT JOIN workspace_settings ws_cur ON ws_cur.workspace_id = ${workspaceId}
        WHERE (
            EXISTS (
              SELECT 1
              FROM keyword_folder_items kfi
              JOIN keyword_folders kf ON kf.id = kfi.folder_id
              WHERE kfi.keyword_id = tk.id
                AND kfi.is_active = TRUE
                AND kf.workspace_id = ${workspaceId}
                AND ${activeSerpCampaignFilterSql(sql, 'kf')}
            )
            OR (
              wk.keyword_id IS NOT NULL
              AND wk.is_active = TRUE
              AND NOT EXISTS (
                SELECT 1
                FROM keyword_folder_items kfi_any
                JOIN keyword_folders kf_any ON kf_any.id = kfi_any.folder_id
                WHERE kfi_any.keyword_id = tk.id
                  AND kf_any.workspace_id = ${workspaceId}
              )
            )
          )
        ORDER BY wk.last_crawled_at ASC NULLS FIRST, tk.id ASC;
      `
    : await sql`
        SELECT
          tk.id, tk.keyword, tk.category,
          COALESCE((
            SELECT MAX(top_n)::int
            FROM (
              SELECT COALESCE(kfi2.serp_top_n, kf2.serp_top_n, ws2.default_serp_top_n, 25)::int AS top_n
              FROM keyword_folder_items kfi2
              JOIN keyword_folders kf2 ON kf2.id = kfi2.folder_id
              LEFT JOIN workspace_settings ws2 ON ws2.workspace_id = kf2.workspace_id
              WHERE kfi2.keyword_id = tk.id
                AND kfi2.is_active = TRUE
                AND ${activeSerpCampaignFilterSql(sql, 'kf2')}
              UNION ALL
              SELECT COALESCE(ws_u2.default_serp_top_n, 25)::int AS top_n
              FROM workspace_keywords wk_u2
              LEFT JOIN workspace_settings ws_u2 ON ws_u2.workspace_id = wk_u2.workspace_id
              WHERE wk_u2.keyword_id = tk.id
                AND wk_u2.is_active = TRUE
                AND NOT EXISTS (
                  SELECT 1 FROM keyword_folder_items kfi_u2
                  JOIN keyword_folders kf_u2 ON kf_u2.id = kfi_u2.folder_id
                  WHERE kfi_u2.keyword_id = tk.id AND kf_u2.workspace_id = wk_u2.workspace_id
                )
            ) kw_quotas
          ), ${globalFallbackSerpPins})::int AS target_pin_count,
          COALESCE((
            SELECT MAX(top_n)::int
            FROM (
              SELECT COALESCE(kfi2.serp_top_n, kf2.serp_top_n, ws2.default_serp_top_n, 25)::int AS top_n
              FROM keyword_folder_items kfi2
              JOIN keyword_folders kf2 ON kf2.id = kfi2.folder_id
              LEFT JOIN workspace_settings ws2 ON ws2.workspace_id = kf2.workspace_id
              WHERE kfi2.keyword_id = tk.id
                AND kfi2.is_active = TRUE
                AND ${activeSerpCampaignFilterSql(sql, 'kf2')}
              UNION ALL
              SELECT COALESCE(ws_u2.default_serp_top_n, 25)::int AS top_n
              FROM workspace_keywords wk_u2
              LEFT JOIN workspace_settings ws_u2 ON ws_u2.workspace_id = wk_u2.workspace_id
              WHERE wk_u2.keyword_id = tk.id
                AND wk_u2.is_active = TRUE
                AND NOT EXISTS (
                  SELECT 1 FROM keyword_folder_items kfi_u2
                  JOIN keyword_folders kf_u2 ON kf_u2.id = kfi_u2.folder_id
                  WHERE kfi_u2.keyword_id = tk.id AND kf_u2.workspace_id = wk_u2.workspace_id
                )
            ) kw_quotas
          ), ${globalFallbackSerpPins})::int AS effective_serp_top_n
        FROM tracked_keywords tk
        WHERE (
            EXISTS (
              SELECT 1
              FROM keyword_folder_items kfi
              JOIN keyword_folders kf ON kf.id = kfi.folder_id
              WHERE kfi.keyword_id = tk.id
                AND kfi.is_active = TRUE
                AND ${activeSerpCampaignFilterSql(sql, 'kf')}
            )
            OR EXISTS (
              SELECT 1
              FROM workspace_keywords wk_u
              WHERE wk_u.keyword_id = tk.id
                AND wk_u.is_active = TRUE
                AND NOT EXISTS (
                  SELECT 1 FROM keyword_folder_items kfi_u
                  JOIN keyword_folders kf_u ON kf_u.id = kfi_u.folder_id
                  WHERE kfi_u.keyword_id = tk.id AND kf_u.workspace_id = wk_u.workspace_id
                )
            )
          )
        ORDER BY (SELECT MAX(wk_o.last_crawled_at) FROM workspace_keywords wk_o WHERE wk_o.keyword_id = tk.id) ASC NULLS FIRST, tk.id ASC;
      `;
}

export async function fetchActiveVelocityKeywords(sql, { workspaceId = null } = {}) {
  return workspaceId !== null
    ? await sql`
        SELECT
          tk.id, tk.keyword, tk.category,
          COALESCE((
            SELECT MAX(COALESCE(kfi2.serp_top_n, kf2.serp_top_n, ws2.default_serp_top_n, 25))::int
            FROM keyword_folder_items kfi2
            JOIN keyword_folders kf2 ON kf2.id = kfi2.folder_id
            LEFT JOIN workspace_settings ws2 ON ws2.workspace_id = kf2.workspace_id
            WHERE kfi2.keyword_id = tk.id AND kfi2.is_active = TRUE AND kf2.workspace_id = ${workspaceId}
          ), ws_cur.default_serp_top_n, 25)::int AS target_pin_count
        FROM tracked_keywords tk
        LEFT JOIN workspace_settings ws_cur ON ws_cur.workspace_id = ${workspaceId}
        WHERE (
            EXISTS (
              SELECT 1
              FROM keyword_folder_items kfi
              JOIN keyword_folders kf ON kf.id = kfi.folder_id
              WHERE kfi.keyword_id = tk.id
                AND kfi.is_active = TRUE
                AND kf.workspace_id = ${workspaceId}
                AND ${activeVelocityCampaignFilterSql(sql, 'kf')}
            )
            OR (
              EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = ${workspaceId} AND wk.keyword_id = tk.id AND wk.is_active = TRUE)
              AND NOT EXISTS (
                SELECT 1 FROM keyword_folder_items kfi_any
                JOIN keyword_folders kf_any ON kf_any.id = kfi_any.folder_id
                WHERE kfi_any.keyword_id = tk.id AND kf_any.workspace_id = ${workspaceId}
              )
            )
          )
        ORDER BY tk.id ASC;
      `
    : await sql`
        SELECT
          tk.id, tk.keyword, tk.category,
          COALESCE((
            SELECT MAX(COALESCE(kfi2.serp_top_n, kf2.serp_top_n, ws2.default_serp_top_n, 25))::int
            FROM keyword_folder_items kfi2
            JOIN keyword_folders kf2 ON kf2.id = kfi2.folder_id
            LEFT JOIN workspace_settings ws2 ON ws2.workspace_id = kf2.workspace_id
            WHERE kfi2.keyword_id = tk.id AND kfi2.is_active = TRUE
          ), 25)::int AS target_pin_count
        FROM tracked_keywords tk
        WHERE (
            EXISTS (
              SELECT 1
              FROM keyword_folder_items kfi
              JOIN keyword_folders kf ON kf.id = kfi.folder_id
              WHERE kfi.keyword_id = tk.id
                AND kfi.is_active = TRUE
                AND ${activeVelocityCampaignFilterSql(sql, 'kf')}
            )
            OR EXISTS (
              SELECT 1 FROM workspace_keywords wk_u
              WHERE wk_u.keyword_id = tk.id
                AND wk_u.is_active = TRUE
                AND NOT EXISTS (
                  SELECT 1 FROM keyword_folder_items kfi_u
                  JOIN keyword_folders kf_u ON kf_u.id = kfi_u.folder_id
                  WHERE kfi_u.keyword_id = tk.id AND kf_u.workspace_id = wk_u.workspace_id
                )
            )
          )
        ORDER BY tk.id ASC;
      `;
}
