/**
 * scripts/lib/keyword-fleet-dispatch-queries.mjs
 *
 * Database queries & pause/quota guards for Stage 0 `keyword-fleet-dispatch.mjs` (`< 300 LOC`).
 * - Gates active SERP campaigns via `activeSerpCampaignFilterSql(sql, 'kf')`.
 * - Gates Velocity tracking counts via `activeVelocityCampaignFilterSql(sql, 'kf')`.
 * - Inherits SERP Top-N via `COALESCE(kfi.serp_top_n, kf.serp_top_n, ws.default_serp_top_n, 25)`.
 * - Re-exports folder/standalone query helpers from `./keyword-fleet-dispatch-folder-queries.mjs`.
 */

import { clampSerpTopN } from '../../src/lib/validators.mjs';
import {
  activeCampaignFolderFilterSql,
  activeSerpCampaignFilterSql,
  activeVelocityCampaignFilterSql,
  activeScopedKeywordWhereSql
} from '../../src/lib/sql-guards.mjs';

export { clampSerpTopN };
export { parseOptionalWorkspaceId } from './fleet-runner.mjs';
export {
  resolveStage0ExpansionConfig,
  fetchStandaloneVelocityCounts,
  fetchVelocityKeywordsExistingPinCount,
  fetchFolderRowForDispatch,
  fetchFolderKeywordsForDispatch,
  fetchFolderExistingPinCount,
  fetchKeywordExistingPinCount
} from './keyword-fleet-dispatch-folder-queries.mjs';

/**
 * Resolves all active workspace-isolated keywords stamped with `intake_batch_id`
 * (`intake_ws_<wid>_...`) in `workspace_keywords.metadata`, honoring campaign SERP
 * and Velocity switches (`1..500` keywords in a single query).
 */
export async function fetchIntakeBatchKeywordsForDispatch(sql, {
  workspaceId,
  intakeBatchId,
  folderId = null,
  globalFallbackSerpPins = 25
} = {}) {
  const wid = Number(workspaceId);
  const cleanBatchId = String(intakeBatchId || '').trim();
  const fid = Number.isInteger(Number(folderId)) && Number(folderId) > 0 ? Number(folderId) : null;
  if (!Number.isSafeInteger(wid) || wid <= 0 || !cleanBatchId) {
    return { batchRows: [], serpTargetRows: [], velocityTargetRows: [] };
  }
  const rows = await sql`
    SELECT
      tk.id,
      tk.keyword,
      tk.category,
      tk.metadata,
      wk.is_active AS wk_is_active,
      wk.metadata AS wk_metadata,
      COALESCE(
        (
          SELECT MAX(COALESCE(kfi2.serp_top_n, kf2.serp_top_n, ws2.default_serp_top_n, 25))::int
          FROM keyword_folder_items kfi2
          JOIN keyword_folders kf2 ON kf2.id = kfi2.folder_id
          LEFT JOIN workspace_settings ws2 ON ws2.workspace_id = kf2.workspace_id
          WHERE kfi2.keyword_id = tk.id
            AND kfi2.is_active = TRUE
            AND kf2.workspace_id = ${wid}
            AND (${fid}::int IS NULL OR kfi2.folder_id = ${fid}::int)
            AND ${activeSerpCampaignFilterSql(sql, 'kf2')}
        ),
        ws_cur.default_serp_top_n,
        ${globalFallbackSerpPins}
      )::int AS effective_serp_top_n,
      (
        SELECT COUNT(*)::int
        FROM keyword_folder_items kfi_c
        JOIN keyword_folders kf_c ON kf_c.id = kfi_c.folder_id
        WHERE kfi_c.keyword_id = tk.id
          AND kf_c.workspace_id = ${wid}
          AND (${fid}::int IS NULL OR kfi_c.folder_id = ${fid}::int)
      ) AS linked_folder_count,
      COALESCE((
        SELECT BOOL_OR(${activeSerpCampaignFilterSql(sql, 'kf_s')} AND kfi_s.is_active = TRUE)
        FROM keyword_folder_items kfi_s
        JOIN keyword_folders kf_s ON kf_s.id = kfi_s.folder_id
        WHERE kfi_s.keyword_id = tk.id
          AND kf_s.workspace_id = ${wid}
          AND (${fid}::int IS NULL OR kfi_s.folder_id = ${fid}::int)
      ), FALSE) AS has_active_serp_folder,
      COALESCE((
        SELECT BOOL_OR(${activeVelocityCampaignFilterSql(sql, 'kf_v')} AND kfi_v.is_active = TRUE)
        FROM keyword_folder_items kfi_v
        JOIN keyword_folders kf_v ON kf_v.id = kfi_v.folder_id
        WHERE kfi_v.keyword_id = tk.id
          AND kf_v.workspace_id = ${wid}
          AND (${fid}::int IS NULL OR kfi_v.folder_id = ${fid}::int)
      ), FALSE) AS has_active_velocity_folder,
      COALESCE((
        SELECT BOOL_OR(${activeCampaignFolderFilterSql(sql, 'kf_e')} AND kfi_e.is_active = TRUE)
        FROM keyword_folder_items kfi_e
        JOIN keyword_folders kf_e ON kf_e.id = kfi_e.folder_id
        WHERE kfi_e.keyword_id = tk.id
          AND kf_e.workspace_id = ${wid}
          AND (${fid}::int IS NULL OR kfi_e.folder_id = ${fid}::int)
      ), FALSE) AS has_active_campaign_folder
    FROM workspace_keywords wk
    JOIN tracked_keywords tk ON tk.id = wk.keyword_id
    LEFT JOIN workspace_settings ws_cur ON ws_cur.workspace_id = wk.workspace_id
    WHERE wk.workspace_id = ${wid}
      AND (
        wk.metadata->>'intake_batch_id' = ${cleanBatchId}
        OR (jsonb_typeof(wk.metadata->'intake_batches') = 'object' AND wk.metadata->'intake_batches' ? ${cleanBatchId})
      )
      AND (
        ${fid}::int IS NULL
        OR EXISTS (
          SELECT 1 FROM keyword_folder_items kfi_f
          WHERE kfi_f.folder_id = ${fid}::int
            AND kfi_f.workspace_id = ${wid}
            AND kfi_f.keyword_id = tk.id
            AND kfi_f.is_active = TRUE
        )
      )
    ORDER BY tk.id ASC;
  `;
  const batchRows = [];
  const serpTargetRows = [];
  const velocityTargetRows = [];
  for (const r of (Array.isArray(rows) ? rows : [])) {
    const effTopN = clampSerpTopN(r.effective_serp_top_n, globalFallbackSerpPins);
    const linked = Number(r.linked_folder_count || 0) > 0;
    const expansionBlockedByFolder = linked && r.has_active_campaign_folder === false;
    const normalized = {
      ...r,
      id: Number(r.id),
      target_pin_count: effTopN,
      effective_serp_top_n: effTopN,
      expansionBlockedByFolder
    };
    batchRows.push(normalized);
    const serpAllowed = linked ? r.has_active_serp_folder === true : r.wk_is_active !== false;
    const velocityAllowed = linked ? r.has_active_velocity_folder === true : r.wk_is_active !== false;
    if (serpAllowed) serpTargetRows.push(normalized);
    if (velocityAllowed) velocityTargetRows.push(normalized);
  }
  return { batchRows, serpTargetRows, velocityTargetRows };
}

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
          COALESCE(BOOL_OR(${activeCampaignFolderFilterSql(sql, 'kf')} AND kfi.is_active = TRUE) FILTER (WHERE kf.workspace_id = ${workspaceId}), FALSE) AS has_active_campaign_folder,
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
          COALESCE(BOOL_OR(${activeCampaignFolderFilterSql(sql, 'kf')} AND kfi.is_active = TRUE), FALSE) AS has_active_campaign_folder,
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
  const expansionBlockedByFolder = !hasActiveUngrouped && row?.has_active_campaign_folder === false;
  return { serpAllowed, velocityAllowed, blocked: !serpAllowed && !velocityAllowed, foreignBlocked: false, expansionBlockedByFolder };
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
  const whereSql = activeScopedKeywordWhereSql(sql, {
    workspaceId,
    filterSqlFn: activeSerpCampaignFilterSql
  });
  return workspaceId !== null
    ? await sql`
        SELECT
          tk.id, tk.keyword, tk.category,
          q.eff_top_n AS target_pin_count,
          q.eff_top_n AS effective_serp_top_n
        FROM tracked_keywords tk
        LEFT JOIN workspace_keywords wk ON wk.workspace_id = ${workspaceId} AND wk.keyword_id = tk.id
        LEFT JOIN workspace_settings ws_cur ON ws_cur.workspace_id = ${workspaceId}
        LEFT JOIN LATERAL (
          SELECT COALESCE((
            SELECT MAX(COALESCE(kfi2.serp_top_n, kf2.serp_top_n, ws2.default_serp_top_n, 25))::int
            FROM keyword_folder_items kfi2
            JOIN keyword_folders kf2 ON kf2.id = kfi2.folder_id
            LEFT JOIN workspace_settings ws2 ON ws2.workspace_id = kf2.workspace_id
            WHERE kfi2.keyword_id = tk.id
              AND kfi2.is_active = TRUE
              AND kf2.workspace_id = ${workspaceId}
              AND ${activeSerpCampaignFilterSql(sql, 'kf2')}
          ), ws_cur.default_serp_top_n, ${globalFallbackSerpPins})::int AS eff_top_n
        ) q ON TRUE
        WHERE ${whereSql}
        ORDER BY wk.last_crawled_at ASC NULLS FIRST, tk.id ASC;
      `
    : await sql`
        SELECT
          tk.id, tk.keyword, tk.category,
          q.eff_top_n AS target_pin_count,
          q.eff_top_n AS effective_serp_top_n
        FROM tracked_keywords tk
        LEFT JOIN LATERAL (
          SELECT COALESCE((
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
          ), ${globalFallbackSerpPins})::int AS eff_top_n
        ) q ON TRUE
        WHERE ${whereSql}
        ORDER BY (SELECT MAX(wk_o.last_crawled_at) FROM workspace_keywords wk_o WHERE wk_o.keyword_id = tk.id) ASC NULLS FIRST, tk.id ASC;
      `;
}

export async function fetchActiveVelocityKeywords(sql, { workspaceId = null } = {}) {
  const whereSql = activeScopedKeywordWhereSql(sql, {
    workspaceId,
    filterSqlFn: activeVelocityCampaignFilterSql
  });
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
        WHERE ${whereSql}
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
        WHERE ${whereSql}
        ORDER BY tk.id ASC;
      `;
}
