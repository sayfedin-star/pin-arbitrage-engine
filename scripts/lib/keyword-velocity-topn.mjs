/**
 * scripts/lib/keyword-velocity-topn.mjs
 *
 * Extracted Phase 1A SERP Top-N inheritance, campaign sync, and keyword workspace
 * ownership resolvers (`< 230 LOC`) keeping `keyword-velocity-db.mjs` cleanly `< 300 LOC`.
 */

import { runInTx } from '../../src/db/client.mjs';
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
 * After Daily Pulse harvests SERP positions for a keyword, syncs each active SERP
 * campaign's inherited Top `serp_top_n` active SERP pins into `campaign_tracked_pins`
 * (`source_type = 'search'`).
 */
export async function syncKeywordTopNIntoCampaigns(targetSql, keywordId, { workspaceId = null } = {}) {
  const kid = Number(keywordId);
  if (!targetSql || typeof targetSql !== 'function' || !kid) {
    return { campaigns: 0, synced: 0 };
  }
  const cleanWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;
  const campaigns = await targetSql`
    SELECT
      kf.id AS folder_id,
      kf.workspace_id::int AS workspace_id,
      LEAST(100, GREATEST(5, COALESCE(kfi.serp_top_n, kf.serp_top_n, ws.default_serp_top_n, 25)))::int AS serp_top_n
    FROM keyword_folder_items kfi
    JOIN keyword_folders kf ON kf.id = kfi.folder_id
    LEFT JOIN workspace_settings ws ON ws.workspace_id = kf.workspace_id
    WHERE kfi.keyword_id = ${kid}
      AND kfi.is_active = TRUE
      AND (${cleanWid}::int IS NULL OR kf.workspace_id = ${cleanWid})
      AND ${activeSerpCampaignFilterSql(targetSql, 'kf')}
    ORDER BY kf.id ASC;
  `;
  if (!Array.isArray(campaigns) || campaigns.length === 0) {
    return { campaigns: 0, synced: 0 };
  }
  let totalSynced = 0;
  const sourceRef = `kw:${kid}`;
  const [kwMeta] = await targetSql`
    SELECT keyword FROM tracked_keywords WHERE id = ${kid} LIMIT 1;
  `;
  const kwTerm = kwMeta?.keyword ? String(kwMeta.keyword).trim() : null;
  for (const c of campaigns) {
    const fid = Number(c.folder_id);
    const wid = Number(c.workspace_id);
    const topN = Math.min(100, Math.max(5, Math.round(Number(c.serp_top_n || 25))));
    const inserted = await runInTx(targetSql, async (tx) => {
      if (typeof targetSql.begin === 'function') {
        await tx`SELECT pg_advisory_xact_lock(hashtext(${`sync_kw_topn_${fid}`}));`;
      }
      const rows = await tx`
        WITH top_pins AS (
          SELECT ksp.pin_id,
            LEAST(COALESCE(ksp.rank_position, 9999), COALESCE(ksp.guest_rank_position, 9999)) AS best_rank
          FROM keyword_serp_positions ksp
          WHERE ksp.workspace_id = ${wid}
            AND ksp.keyword_id = ${kid}
            AND ksp.is_displaced = FALSE
            AND (
              (ksp.rank_position IS NOT NULL AND ksp.rank_position >= 1 AND ksp.rank_position <= ${topN})
              OR (ksp.guest_rank_position IS NOT NULL AND ksp.guest_rank_position >= 1 AND ksp.guest_rank_position <= ${topN})
            )
            AND ksp.pin_id IS NOT NULL
            AND ksp.pin_id <> ''
            AND NOT EXISTS (
              SELECT 1 FROM keyword_ignored_pins kip
              WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
            )
          ORDER BY best_rank ASC, ksp.pin_id ASC
          LIMIT ${topN}
        )
        INSERT INTO campaign_tracked_pins (folder_id, workspace_id, pin_id, source_type, source_ref, seed_query, is_active, added_at)
        SELECT ${fid}, ${wid}, tp.pin_id, 'search', ${sourceRef}, ${kwTerm}, TRUE, NOW()
        FROM top_pins tp
        WHERE tp.best_rank <= ${topN}
        ORDER BY tp.pin_id ASC
        ON CONFLICT (folder_id, pin_id, source_type) DO UPDATE SET
          is_active = TRUE,
          source_ref = EXCLUDED.source_ref,
          seed_query = COALESCE(NULLIF(EXCLUDED.seed_query, ''), campaign_tracked_pins.seed_query)
        WHERE campaign_tracked_pins.is_active IS DISTINCT FROM TRUE
           OR campaign_tracked_pins.source_ref IS DISTINCT FROM EXCLUDED.source_ref
           OR campaign_tracked_pins.seed_query IS DISTINCT FROM EXCLUDED.seed_query
        RETURNING pin_id;
      `;
      await tx`
        UPDATE campaign_tracked_pins ctp
        SET is_active = FALSE
        WHERE ctp.folder_id = ${fid}
          AND ctp.workspace_id = ${wid}
          AND ctp.source_type = 'search'
          AND (ctp.source_ref = ${sourceRef} OR ctp.source_ref IS NULL)
          AND ctp.is_active = TRUE
          AND NOT EXISTS (
            SELECT 1
            FROM keyword_folder_items kfi
            JOIN keyword_serp_positions ksp
              ON ksp.workspace_id = ${wid}
             AND ksp.keyword_id = kfi.keyword_id
             AND ksp.pin_id = ctp.pin_id
            WHERE kfi.folder_id = ${fid}
              AND kfi.workspace_id = ${wid}
              AND kfi.is_active = TRUE
              AND ksp.is_displaced = FALSE
              AND (
                (ksp.rank_position IS NOT NULL AND ksp.rank_position >= 1 AND ksp.rank_position <= ${topN})
                OR (ksp.guest_rank_position IS NOT NULL AND ksp.guest_rank_position >= 1 AND ksp.guest_rank_position <= ${topN})
              )
          );
      `;
      return rows;
    });
    totalSynced += Array.isArray(inserted) ? inserted.length : 0;
  }
  return { campaigns: campaigns.length, synced: totalSynced };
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
