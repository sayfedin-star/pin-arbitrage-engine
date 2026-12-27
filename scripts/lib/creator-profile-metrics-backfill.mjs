/**
 * scripts/lib/creator-profile-metrics-backfill.mjs
 *
 * Idempotent Zero-Crawl Unified 5-Surface x 4-Column Campaign Creators Backfill & Ghost-Cleanup Helpers
 * (`<= 290 NL`, 0 SCCs, full `WS1 === WSN` symmetry):
 *   1. Forward-links already-synced active `competitor_profiles` across all 5 promoted surfaces
 *      x all 4 pin creator attributions (`creator_username`, `origin_creator_username`,
 *      `pinner_username`, `metadata->'domain_official_user'`) for eligible `auto_track_serp_creators`
 *      campaigns without re-fetching Pinterest.
 *   2. Safely cleans up genuine zero-pin stale `serp_auto` links (`is_active = TRUE`,
 *      `source = 'serp_auto'`, `tracking_mode = 'metrics_only'`, zero live pins across the unified
 *      5-surface x 4-column SSOT — NEVER deleting valid `domain_official_user` publishers) while
 *      STRICTLY PRESERVING manually linked rows, `full_sweep` rows, and Watchlisted creators, and
 *      running symmetric orphan reaping when unreferenced elsewhere across all workspaces.
 */

import { runInTx } from '../../src/db/client.mjs';
import { invalidateFolderCache } from '../../src/lib/cache-registry.mjs';
import { liveMasterPinPredicateSql } from '../../src/lib/live-pin-sql.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from '../../src/modules/workspaces/settings-helpers.mjs';
import { buildCampaignFiveSurfacePinsSql } from '../../src/modules/workspaces/campaign-scope-sql.mjs';
import { reapOrphanedCreatorsAfterUnlink } from '../../src/modules/workspaces/entity-lifecycle.mjs';
import {
  parseOptionalPositiveIntId,
  buildPinCreatorHandlesLateralSql,
  buildFolderFiveSurfaceCreatorHandlesSql
} from '../../src/modules/workspaces/campaign-creators-surface-sql.mjs';
import { linkEligibleCampaignCreatorsToFoldersSql } from '../../src/modules/keywords/campaign-creators-autolink-sql.mjs';
import { markFolderSummaryDirty } from '../../src/modules/keywords/folder-summary-stats.mjs';

/**
 * Diagnostic zero-crawl inspection of distinct valid 5-surface x 4-col handles for one folder.
 */
async function inspectFolderFiveSurfaceHandles(sql, {
  workspaceId,
  folderId,
  keywordId = null,
  excludeExistingProfiles = false
} = {}) {
  const wid = parseOptionalPositiveIntId(workspaceId);
  const fid = parseOptionalPositiveIntId(folderId);
  if (typeof sql !== 'function' || !wid || !fid) return [];
  const rows = await sql`
    ${buildFolderFiveSurfaceCreatorHandlesSql(sql, { workspaceId: wid, folderId: fid, keywordId, excludeExistingProfiles })}
    ORDER BY username ASC;
  `;
  return (Array.isArray(rows) ? rows : []).map((r) => String(r?.username || '').trim()).filter(Boolean);
}

/**
 * Safely previews (`dryRun: true`) or deletes (`dryRun: false`) genuine zero-pin stale `serp_auto`
 * rows (`is_active = TRUE`, `source = 'serp_auto'`, `tracking_mode = 'metrics_only'`, zero live pins
 * across the unified 5-surface x 4-column SSOT), strictly preserving valid `domain_official_user`
 * publishers, manual links, `full_sweep` links, and Watchlisted creators, followed by symmetric
 * orphan reaping across all workspaces.
 */
async function cleanupGhostAutoLinkedCreatorsSql(sql, {
  workspaceId = null,
  folderId = null,
  dryRun = true,
  markDirty = true,
  affectedFoldersByWs = null
} = {}) {
  const isDry = dryRun !== false;
  if (typeof sql !== 'function') {
    return { dry_run: isDry, candidates: 0, deleted: 0, orphans_reaped: 0, reaped_competitor_ids: [], folder_ids: [], sample_usernames: [] };
  }
  const cleanWid = parseOptionalPositiveIntId(workspaceId);
  const cleanFid = parseOptionalPositiveIntId(folderId);
  const surfacePinsSql = buildCampaignFiveSurfacePinsSql(sql, { foldersCteAlias: 'target_folders' });
  const livePinSql = liveMasterPinPredicateSql(sql, 'ump');
  const pinHandlesSql = buildPinCreatorHandlesLateralSql(sql, { umpAlias: 'ump', lateralAlias: 'h' });

  const ghostCtesSql = sql`
    WITH candidate_fci AS MATERIALIZED (
      SELECT fci.id AS fci_id, fci.folder_id, fci.workspace_id, fci.competitor_id, cp.username
      FROM folder_competitor_items fci
      JOIN competitor_profiles cp ON cp.id = fci.competitor_id
      WHERE fci.is_active = TRUE
        AND fci.source = 'serp_auto'
        AND fci.tracking_mode = 'metrics_only'
        AND (${cleanWid}::int IS NULL OR fci.workspace_id = ${cleanWid})
        AND (${cleanFid}::int IS NULL OR fci.folder_id = ${cleanFid})
        AND NOT EXISTS (
          SELECT 1 FROM workspace_watchlist ww
          WHERE ww.workspace_id = fci.workspace_id
            AND ww.entity_type = 'creator'
            AND ww.entity_key = cp.username
        )
        AND NOT EXISTS (
          SELECT 1 FROM workspace_creator_tracked_pins wctp
          WHERE wctp.workspace_id = fci.workspace_id
            AND wctp.competitor_id = fci.competitor_id
            AND wctp.is_active = TRUE
            AND wctp.enrollment_source = 'manual_filter'
        )
    ),
    target_folders AS MATERIALIZED (
      SELECT DISTINCT cf.folder_id, cf.workspace_id FROM candidate_fci cf
    ),
    surface_folder_pins AS MATERIALIZED (${surfacePinsSql}),
    distinct_surface_pins AS MATERIALIZED (
      SELECT DISTINCT sp.pin_id FROM surface_folder_pins sp
    ),
    pin_handles AS MATERIALIZED (
      SELECT DISTINCT dsp.pin_id, LOWER(TRIM(BOTH FROM REPLACE(COALESCE(h.raw_username, ''), '@', ''))) AS username
      FROM distinct_surface_pins dsp
      JOIN universal_master_pins ump ON ump.pin_id = dsp.pin_id
      ${pinHandlesSql}
      WHERE ${livePinSql}
        AND h.raw_username IS NOT NULL AND BTRIM(h.raw_username) <> ''
    ),
    folder_active_handles AS MATERIALIZED (
      SELECT DISTINCT sfp.folder_id, sfp.workspace_id, ph.username
      FROM surface_folder_pins sfp
      JOIN pin_handles ph ON ph.pin_id = sfp.pin_id
      WHERE ph.username <> ''
    ),
    ghost_rows AS (
      SELECT cf.fci_id, cf.folder_id, cf.workspace_id, cf.competitor_id, cf.username
      FROM candidate_fci cf
      WHERE NOT EXISTS (
        SELECT 1 FROM folder_active_handles fah
        WHERE fah.folder_id = cf.folder_id
          AND fah.workspace_id = cf.workspace_id
          AND fah.username = cf.username
      )
    )
  `;

  if (isDry) {
    const preview = await sql`
      ${ghostCtesSql}
      SELECT g.fci_id, g.folder_id, g.workspace_id, g.competitor_id, g.username
      FROM ghost_rows g
      ORDER BY g.folder_id ASC, g.competitor_id ASC;
    `;
    const list = Array.isArray(preview) ? preview : [];
    const folderIds = Array.from(new Set(list.map((r) => Number(r?.folder_id)).filter((n) => Number.isInteger(n) && n > 0))).sort((a, b) => a - b);
    const sampleUsernames = Array.from(new Set(list.map((r) => String(r?.username || '').trim()).filter(Boolean))).slice(0, 25);
    return {
      dry_run: true,
      candidates: list.length,
      deleted: 0,
      orphans_reaped: 0,
      reaped_competitor_ids: [],
      folder_ids: folderIds,
      sample_usernames: sampleUsernames
    };
  }

  const deletedRows = await sql`
    ${ghostCtesSql}
    DELETE FROM folder_competitor_items fci
    USING (SELECT g.fci_id FROM ghost_rows g ORDER BY g.fci_id ASC) target
    WHERE fci.id = target.fci_id
    RETURNING fci.id AS fci_id, fci.folder_id, fci.workspace_id, fci.competitor_id;
  `;

  const delList = Array.isArray(deletedRows) ? deletedRows : [];
  const allDeletedCompIds = new Set();
  const affectedWids = new Set();
  const seenFolders = new Map();
  const foldersByWs = affectedFoldersByWs instanceof Map ? affectedFoldersByWs : new Map();
  for (const r of delList) {
    const fid = Number(r?.folder_id);
    const wid = parsePositiveWorkspaceId(r?.workspace_id) || DEFAULT_WORKSPACE_ID;
    const cid = parseOptionalPositiveIntId(r?.competitor_id);
    affectedWids.add(wid);
    if (Number.isInteger(fid) && fid > 0) {
      if (!seenFolders.has(fid)) seenFolders.set(fid, wid);
      if (!foldersByWs.has(wid)) foldersByWs.set(wid, new Set());
      foldersByWs.get(wid).add(fid);
    }
    if (cid !== null) allDeletedCompIds.add(cid);
  }

  const reapedSet = new Set();
  if (allDeletedCompIds.size > 0) {
    const primaryWid = cleanWid || (affectedWids.size > 0 ? Math.min(...affectedWids) : DEFAULT_WORKSPACE_ID);
    const reapedIds = await reapOrphanedCreatorsAfterUnlink(sql, [...allDeletedCompIds].sort((a, b) => a - b), primaryWid);
    for (const id of (Array.isArray(reapedIds) ? reapedIds : [])) {
      const n = parseOptionalPositiveIntId(id);
      if (n !== null) reapedSet.add(n);
    }
  }

  if (markDirty && foldersByWs.size > 0) {
    for (const wid of [...foldersByWs.keys()].sort((a, b) => a - b)) {
      await markFolderSummaryDirty(sql, wid, [...foldersByWs.get(wid)].sort((a, b) => a - b));
    }
  }

  for (const [fid, wid] of seenFolders.entries()) invalidateFolderCache(fid, wid);

  const reapedCompetitorIds = [...reapedSet].sort((a, b) => a - b);
  return {
    dry_run: false,
    candidates: delList.length,
    deleted: delList.length,
    orphans_reaped: reapedCompetitorIds.length,
    reaped_competitor_ids: reapedCompetitorIds,
    folder_ids: [...seenFolders.keys()].sort((a, b) => a - b),
    sample_usernames: []
  };
}

/**
 * Orchestrates zero-crawl unified 5-surface x 4-col forward creator backfill followed by safe
 * ghost auto-link cleanup + symmetric orphan reaping. Running backfill BEFORE cleanup
 * guarantees creators genuinely present in another campaign are linked before reaping runs.
 */
export async function runCampaignCreatorsBackfillAndCleanup(sql, {
  workspaceId = null,
  folderId = null,
  dryRun = true,
  skipBackfill = false,
  skipCleanup = false,
  inspectFolder = false
} = {}) {
  const isDry = dryRun !== false;
  const cleanWid = parseOptionalPositiveIntId(workspaceId);
  const cleanFid = parseOptionalPositiveIntId(folderId);

  const inspectedHandles = (inspectFolder && cleanWid && cleanFid)
    ? await inspectFolderFiveSurfaceHandles(sql, { workspaceId: cleanWid, folderId: cleanFid })
    : null;

  const execBody = async (db) => {
    const affectedFoldersByWs = new Map();
    const recordFolderWs = (wid, fid) => {
      const w = parsePositiveWorkspaceId(wid);
      const f = parseOptionalPositiveIntId(fid);
      if (!w || !f) return;
      if (!affectedFoldersByWs.has(w)) affectedFoldersByWs.set(w, new Set());
      affectedFoldersByWs.get(w).add(f);
    };
    const backfill = skipBackfill
      ? { linked: 0, candidates: 0, folder_ids: [], dry_run: isDry, skipped: true }
      : await linkEligibleCampaignCreatorsToFoldersSql(db, { workspaceId: cleanWid, folderId: cleanFid, dryRun: isDry });
    const cleanup = skipCleanup
      ? { dry_run: isDry, candidates: 0, deleted: 0, orphans_reaped: 0, reaped_competitor_ids: [], folder_ids: [], sample_usernames: [], skipped: true }
      : await cleanupGhostAutoLinkedCreatorsSql(db, {
          workspaceId: cleanWid,
          folderId: cleanFid,
          dryRun: isDry,
          markDirty: false,
          affectedFoldersByWs
        });
    if (!isDry) {
      const backfillFids = Array.isArray(backfill?.folder_ids) ? backfill.folder_ids.map(parseOptionalPositiveIntId).filter(Boolean) : [];
      if (backfillFids.length > 0) {
        if (cleanWid !== null) {
          for (const fid of backfillFids) recordFolderWs(cleanWid, fid);
        } else {
          const knownFids = new Set();
          for (const s of affectedFoldersByWs.values()) for (const f of s) knownFids.add(f);
          const missingFids = backfillFids.filter((f) => !knownFids.has(f));
          if (missingFids.length > 0) {
            const wsRows = await db`
              SELECT id::int AS folder_id, workspace_id::int AS workspace_id
              FROM keyword_folders
              WHERE id = ANY(${missingFids}::int[])
              ORDER BY workspace_id ASC, id ASC;
            `;
            for (const r of (Array.isArray(wsRows) ? wsRows : [])) recordFolderWs(r?.workspace_id, r?.folder_id);
          }
        }
      }
      for (const wid of [...affectedFoldersByWs.keys()].sort((a, b) => a - b)) {
        await markFolderSummaryDirty(db, wid, [...affectedFoldersByWs.get(wid)].sort((a, b) => a - b));
      }
    }
    return {
      dry_run: isDry,
      workspace_id: cleanWid,
      folder_id: cleanFid,
      backfill,
      cleanup,
      ...(inspectedHandles !== null ? { inspected_handles_count: inspectedHandles.length } : {})
    };
  };

  if (!isDry && typeof sql?.begin === 'function') {
    return await runInTx(sql, (tx) => execBody(tx));
  }
  return await execBody(sql);
}

export {
  inspectFolderFiveSurfaceHandles as inspectFolderFiveSurfaceHandlesForTest,
  cleanupGhostAutoLinkedCreatorsSql as cleanupGhostAutoLinkedCreatorsSqlForTest
};
