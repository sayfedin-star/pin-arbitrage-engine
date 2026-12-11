/**
 * scripts/lib/keyword-velocity-topn.mjs
 *
 * Extracted Phase 1A SERP Top-N inheritance, campaign sync, and keyword workspace
 * ownership resolvers (`< 230 LOC`) keeping `keyword-velocity-db.mjs` cleanly `< 300 LOC`.
 */

import { activeSerpCampaignFilterSql } from '../../src/lib/sql-guards.mjs';

/**
 * Resolves dynamic Daily Pulse SERP fetch depth for a keyword via
 * `MAX(COALESCE(kfi.serp_top_n, kf.serp_top_n, ws.default_serp_top_n, 25))`
 * across all active SERP campaigns containing it, clamped strictly within `[5, 100]`.
 */
export async function resolveKeywordMaxSerpTopN(targetSql, keywordId, { min = 5, max = 100, workspaceId = null } = {}) {
  const kid = Number(keywordId);
  if (!targetSql || typeof targetSql !== 'function' || !kid) return null;
  const lo = Math.max(1, Number(min) || 5);
  const hi = Math.max(lo, Number(max) || 100);
  const cleanWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;
  const rows = await targetSql`
    SELECT MAX(top_n)::int AS max_top_n
    FROM (
      SELECT COALESCE(kfi.serp_top_n, kf.serp_top_n, ws.default_serp_top_n, 25)::int AS top_n
      FROM keyword_folder_items kfi
      JOIN keyword_folders kf ON kf.id = kfi.folder_id
      LEFT JOIN workspace_settings ws ON ws.workspace_id = kf.workspace_id
      WHERE kfi.keyword_id = ${kid}
        AND kfi.is_active = TRUE
        AND (${cleanWid}::int IS NULL OR kf.workspace_id = ${cleanWid})
        AND ${activeSerpCampaignFilterSql(targetSql, 'kf')}
      UNION ALL
      SELECT COALESCE(ws_u.default_serp_top_n, 25)::int AS top_n
      FROM workspace_keywords wk_u
      LEFT JOIN workspace_settings ws_u ON ws_u.workspace_id = wk_u.workspace_id
      WHERE wk_u.keyword_id = ${kid}
        AND wk_u.is_active = TRUE
        AND (${cleanWid}::int IS NULL OR wk_u.workspace_id = ${cleanWid})
        AND NOT EXISTS (
          SELECT 1 FROM keyword_folder_items kfi_u
          JOIN keyword_folders kf_u ON kf_u.id = kfi_u.folder_id
          WHERE kfi_u.keyword_id = wk_u.keyword_id
            AND kf_u.workspace_id = wk_u.workspace_id
        )
    ) effective_quotas;
  `;
  const raw = rows?.[0]?.max_top_n;
  if (raw === null || raw === undefined || !Number.isFinite(Number(raw))) {
    return null;
  }
  return Math.min(hi, Math.max(lo, Math.round(Number(raw))));
}

/**
 * Organic SERP Top-N pins live canonically in `keyword_serp_positions` and are NEVER
 * auto-cloned into manual `campaign_tracked_pins` (`source_type = 'search'`).
 * Preserves the exported signature as a clean no-clone no-op for existing callers.
 */
export async function syncKeywordTopNIntoCampaigns(targetSql, keywordId, { workspaceId = null } = {}) {
  const kid = Number(keywordId);
  if (!targetSql || typeof targetSql !== 'function' || !kid) {
    return { campaigns: 0, synced: 0, auto_clone_disabled: true };
  }
  const cleanWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;
  return { campaigns: 0, synced: 0, workspace_id: cleanWid, keyword_id: kid, auto_clone_disabled: true };
}

export async function resolveKeywordOwnerWorkspaces(
  targetSql,
  keywordId,
  { explicitFolderId = null, explicitWorkspaceId = null, activeOnly = false } = {}
) {
  const widExplicit = Number.isInteger(Number(explicitWorkspaceId)) && Number(explicitWorkspaceId) > 0
    ? Number(explicitWorkspaceId)
    : null;
  if (widExplicit !== null) return [widExplicit];
  if (!targetSql || typeof targetSql !== 'function') return [];

  const fid = Number(explicitFolderId);
  if (Number.isInteger(fid) && fid > 0) {
    const rows = await targetSql`
      SELECT workspace_id::int AS workspace_id
      FROM keyword_folders
      WHERE id = ${fid}
      LIMIT 1;
    `;
    return (rows || []).map((r) => Number(r.workspace_id)).filter((n) => Number.isInteger(n) && n > 0);
  }

  const kid = Number(keywordId);
  if (!Number.isInteger(kid) || kid <= 0) return [];
  const rows = activeOnly
    ? await targetSql`
        SELECT DISTINCT ws_id::int AS workspace_id
        FROM (
          SELECT kf.workspace_id AS ws_id
          FROM keyword_folder_items kfi
          JOIN keyword_folders kf ON kf.id = kfi.folder_id
          WHERE kfi.keyword_id = ${kid}
            AND kfi.is_active = TRUE
            AND ${activeSerpCampaignFilterSql(targetSql, 'kf')}
          UNION
          SELECT wk.workspace_id AS ws_id
          FROM workspace_keywords wk
          WHERE wk.keyword_id = ${kid}
            AND wk.is_active = TRUE
            AND NOT EXISTS (
              SELECT 1 FROM keyword_folder_items kfi_u
              WHERE kfi_u.workspace_id = wk.workspace_id
                AND kfi_u.keyword_id = wk.keyword_id
            )
        ) owners
        ORDER BY workspace_id ASC;
      `
    : await targetSql`
        SELECT DISTINCT ws_id::int AS workspace_id
        FROM (
          SELECT kf.workspace_id AS ws_id
          FROM keyword_folder_items kfi
          JOIN keyword_folders kf ON kf.id = kfi.folder_id
          WHERE kfi.keyword_id = ${kid}
          UNION
          SELECT wk.workspace_id AS ws_id
          FROM workspace_keywords wk
          WHERE wk.keyword_id = ${kid}
        ) owners
        ORDER BY workspace_id ASC;
      `;
  return (rows || []).map((r) => Number(r.workspace_id)).filter((n) => Number.isInteger(n) && n > 0);
}
