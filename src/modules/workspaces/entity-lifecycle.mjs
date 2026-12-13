/**
 * Centralized Multi-Workspace Entity Lifecycle, ID Parsers & Symmetric Orphan-Reaping Helpers
 * (`src/modules/workspaces/entity-lifecycle.mjs`)
 *
 * Layer-3 leaf within `src/modules/workspaces/` (imports `../../lib/validators.mjs`, `../../db/client.mjs`, `./settings-helpers.mjs`).
 * Enforces:
 * - Strict positive safe integer parsing (`parseStrictPositiveInt`, `parseStrictPositiveIntList`)
 * - Fail-closed folder ownership verification (`assertFolderInWorkspace`, `resolveVerifiedFolder`)
 * - 100% Symmetric atomic post-unlink orphan reaping across ALL workspaces (`WS1 === WSN`) for
 *   `tracked_keywords` and `competitor_profiles` strictly scoped to genuinely unlinked IDs.
 * - Atomic workspace deletion with pre-cascade link capture and orphan reaping.
 */

import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { assertSafeTableAlias } from '../../lib/sql-guards.mjs';
import { normalizePinterestUsername } from '../../domain/normalizers.mjs';
import { jsonbParam, runInTx } from '../../db/client.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  MAX_DISMISSED_CREATOR_HANDLES,
  normalizeDismissedCreatorHandles,
  parsePositiveWorkspaceId
} from './settings-helpers.mjs';
import { clusterSeedHasAnyOwnerSql } from './seed-ownership-sql.mjs';
import {
  lockTrackedKeywordsForUpdateTx,
  findUnreferencedTrackedKeywordIdsTx,
  reapUnreferencedTrackedKeywordsTx
} from './tracked-keyword-reaper.mjs';

export { parseStrictPositiveInt };

/**
 * Canonical 1-to-1 active discovery-surface creator retention predicate shared by
 * Prong 1 (`creator-profile-metrics.mjs`) and `reapOrphanedCreatorsAfterUnlink`.
 * Preserves creators referenced by Active SERP & Displaced Vault (`keyword_serp_positions`
 * for owned keywords minus ignored pins), active `campaign_tracked_pins`, non-discarded
 * `workspace_newborn_pins`, and watchlisted pins, while STRICTLY EXCLUDING raw unpromoted `candidate_graph_nodes`.
 */
function creatorReferencedByActiveDiscoverySurfaceSql(tx, cpAlias = 'cp') {
  const a = assertSafeTableAlias(cpAlias);
  const cleanUmpUserExpr = `LOWER(TRIM(REPLACE(COALESCE(ump_act.creator_username, ''), '@', '')))`;
  if (typeof tx === 'function' && typeof tx.unsafe === 'function') {
    const userCol = tx.unsafe(`${a}.username`);
    const umpExpr = tx.unsafe(cleanUmpUserExpr);
    return tx`(
      EXISTS (
        SELECT 1 FROM universal_master_pins ump_act
        JOIN keyword_serp_positions ksp_act ON ksp_act.pin_id = ump_act.pin_id
        WHERE ${umpExpr} = LOWER(${userCol})
          AND NOT EXISTS (
            SELECT 1 FROM keyword_ignored_pins kip_act
            WHERE kip_act.workspace_id = ksp_act.workspace_id
              AND kip_act.keyword_id = ksp_act.keyword_id AND kip_act.pin_id = ksp_act.pin_id
          )
          AND (
            EXISTS (SELECT 1 FROM workspace_keywords wk_act WHERE wk_act.workspace_id = ksp_act.workspace_id AND wk_act.keyword_id = ksp_act.keyword_id)
            OR EXISTS (
              SELECT 1 FROM keyword_folder_items kfi_act
              JOIN keyword_folders kf_act ON kf_act.id = kfi_act.folder_id
              WHERE kfi_act.workspace_id = ksp_act.workspace_id AND kfi_act.keyword_id = ksp_act.keyword_id AND kf_act.workspace_id = ksp_act.workspace_id
            )
          )
      )
      OR EXISTS (
        SELECT 1 FROM universal_master_pins ump_act
        JOIN campaign_tracked_pins ctp_act ON ctp_act.pin_id = ump_act.pin_id
        WHERE ${umpExpr} = LOWER(${userCol}) AND ctp_act.is_active = TRUE
      )
      OR EXISTS (
        SELECT 1 FROM universal_master_pins ump_act
        JOIN workspace_newborn_pins wnp_act ON wnp_act.pin_id = ump_act.pin_id
        WHERE ${umpExpr} = LOWER(${userCol}) AND COALESCE(wnp_act.stage, '') <> 'discarded'
      )
      OR EXISTS (
        SELECT 1 FROM universal_master_pins ump_act
        JOIN workspace_watchlist ww_pin_act ON ww_pin_act.entity_type = 'pin' AND LOWER(ww_pin_act.entity_key) = LOWER(ump_act.pin_id)
        WHERE ${umpExpr} = LOWER(${userCol})
      )
    )`;
  }
  const raw = `(EXISTS (SELECT 1 FROM universal_master_pins ump_act JOIN keyword_serp_positions ksp_act ON ksp_act.pin_id = ump_act.pin_id WHERE ${cleanUmpUserExpr} = LOWER(${a}.username) AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip_act WHERE kip_act.workspace_id = ksp_act.workspace_id AND kip_act.keyword_id = ksp_act.keyword_id AND kip_act.pin_id = ksp_act.pin_id) AND (EXISTS (SELECT 1 FROM workspace_keywords wk_act WHERE wk_act.workspace_id = ksp_act.workspace_id AND wk_act.keyword_id = ksp_act.keyword_id) OR EXISTS (SELECT 1 FROM keyword_folder_items kfi_act JOIN keyword_folders kf_act ON kf_act.id = kfi_act.folder_id WHERE kfi_act.workspace_id = ksp_act.workspace_id AND kfi_act.keyword_id = ksp_act.keyword_id AND kf_act.workspace_id = ksp_act.workspace_id))) OR EXISTS (SELECT 1 FROM universal_master_pins ump_act JOIN campaign_tracked_pins ctp_act ON ctp_act.pin_id = ump_act.pin_id WHERE ${cleanUmpUserExpr} = LOWER(${a}.username) AND ctp_act.is_active = TRUE) OR EXISTS (SELECT 1 FROM universal_master_pins ump_act JOIN workspace_newborn_pins wnp_act ON wnp_act.pin_id = ump_act.pin_id WHERE ${cleanUmpUserExpr} = LOWER(${a}.username) AND COALESCE(wnp_act.stage, '') <> 'discarded') OR EXISTS (SELECT 1 FROM universal_master_pins ump_act JOIN workspace_watchlist ww_pin_act ON ww_pin_act.entity_type = 'pin' AND LOWER(ww_pin_act.entity_key) = LOWER(ump_act.pin_id) WHERE ${cleanUmpUserExpr} = LOWER(${a}.username)))`;
  return { __sqlFrag: true, strings: [raw], raw: [raw], args: [], toString: () => raw };
}

/**
 * Fail-closed ownership guard verifying that `folderId` belongs to `workspaceId`.
 * Returns the folder metadata row if owned, or throws a 404 Error if missing/cross-workspace.
 */
export async function assertFolderInWorkspace(sql, folderId, workspaceId) {
  const fid = parseStrictPositiveInt(folderId);
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  if (!fid) { const err = new Error('Valid numeric folder ID is required.'); err.status = 400; throw err; }
  if (!sql || typeof sql !== 'function') { const err = new Error(`Folder ${fid} not found in workspace ${wid}.`); err.status = 404; throw err; }

  const rows = await sql`
    SELECT id, name, workspace_id, serp_top_n, serp_crawl_enabled, newborn_crawl_enabled, velocity_tracking_enabled, pin_graph_rules, metadata
    FROM keyword_folders
    WHERE id = ${fid} AND workspace_id = ${wid}
    LIMIT 1;
  `;

  const row = rows?.[0];
  if (!row) { const notFound = new Error(`Folder ${fid} not found.`); notFound.status = 404; throw notFound; }
  return {
    ...row,
    id: Number(row.id),
    name: row.name,
    workspace_id: Number(row.workspace_id ?? wid),
    serp_top_n: row.serp_top_n === undefined ? null : row.serp_top_n,
    serp_crawl_enabled: row.serp_crawl_enabled ?? true,
    newborn_crawl_enabled: row.newborn_crawl_enabled ?? true,
    velocity_tracking_enabled: row.velocity_tracking_enabled ?? true,
    pin_graph_rules: row.pin_graph_rules && typeof row.pin_graph_rules === 'object' ? row.pin_graph_rules : {},
    metadata: row.metadata && typeof row.metadata === 'object' ? row.metadata : {}
  };
}

/**
 * Fail-closed pass-through guard: skips duplicate `keyword_folders` PK query ONLY when
 * caller supplies a pre-verified folder object whose numeric `(id, workspace_id)` exactly matches.
 * Never reuse `verifiedFolder` after mutating `keyword_folders`.
 */
export async function resolveVerifiedFolder(sql, folderId, workspaceId, verifiedFolder = null) {
  const fid = parseStrictPositiveInt(folderId);
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  if (
    fid &&
    verifiedFolder &&
    typeof verifiedFolder === 'object' &&
    Number(verifiedFolder.id) === fid &&
    Number(verifiedFolder.workspace_id) === wid
  ) {
    return verifiedFolder;
  }
  return await assertFolderInWorkspace(sql, folderId, wid);
}

/**
 * Strictly parses a non-empty array of positive safe integers.
 * Fails closed (`ok: false`) if `rawList` is not a non-empty array or if ANY element is invalid.
 */
export function parseStrictPositiveIntList(rawList, { maxItems = 500 } = {}) {
  if (!Array.isArray(rawList) || rawList.length === 0) {
    return { ok: false, ids: [] };
  }
  const seen = new Set();
  const ids = [];
  for (const item of rawList) {
    const n = parseStrictPositiveInt(item);
    if (n === null) return { ok: false, ids: [] };
    if (!seen.has(n)) {
      seen.add(n);
      ids.push(n);
      if (ids.length >= maxItems) break;
    }
  }
  return { ok: ids.length > 0, ids };
}

function normalizePositiveIdArray(ids) {
  return Array.from(new Set(
    (Array.isArray(ids) ? ids : [])
      .map((id) => parseStrictPositiveInt(id))
      .filter((n) => n !== null)
  )).sort((a, b) => a - b);
}

/**
 * Cleans workspace-scoped SERP/state rows for unlinked keywords in `workspaceId` (when no other
 * folder in `workspaceId` still links them) and symmetrically reaps orphaned `tracked_keywords`
 * rows left with 0 remaining `keyword_folder_items` AND 0 remaining `workspace_keywords` links
 * across ALL workspaces (`WS1 === WSN`).
 */
export async function reapOrphanedKeywordsAfterUnlink(tx, actuallyUnlinkedKeywordIds, workspaceId) {
  const wid = parseStrictPositiveInt(workspaceId);
  if (!wid || !tx || typeof tx !== 'function') return [];
  const cleanIds = normalizePositiveIdArray(actuallyUnlinkedKeywordIds);
  if (cleanIds.length === 0) return [];

  // Lock candidate tracked_keywords rows in ascending PK order BEFORE reading/mutating child tables
  await lockTrackedKeywordsForUpdateTx(tx, cleanIds);

  // Clean workspace-scoped keyword overlays for keywords no longer in any folder of `wid`
  const wsUnownedRows = await tx`
    SELECT tk.id
    FROM tracked_keywords tk
    WHERE tk.id = ANY(${cleanIds}::int[])
      AND NOT EXISTS (
        SELECT 1 FROM keyword_folder_items kfi
        WHERE kfi.workspace_id = ${wid} AND kfi.keyword_id = tk.id
      );
  `;
  const wsUnownedIds = normalizePositiveIdArray((wsUnownedRows || []).map((r) => r?.id));
  if (wsUnownedIds.length > 0) {
    await tx`DELETE FROM workspace_keywords WHERE workspace_id = ${wid} AND keyword_id = ANY(${wsUnownedIds}::int[]);`;
    await tx`DELETE FROM keyword_serp_positions WHERE workspace_id = ${wid} AND keyword_id = ANY(${wsUnownedIds}::int[]);`;
    await tx`DELETE FROM keyword_serp_guest_unresolved WHERE workspace_id = ${wid} AND keyword_id = ANY(${wsUnownedIds}::int[]);`;
    await tx`DELETE FROM keyword_serp_promoted_pins WHERE workspace_id = ${wid} AND keyword_id = ANY(${wsUnownedIds}::int[]);`;
    await tx`DELETE FROM keyword_ignored_pins WHERE workspace_id = ${wid} AND keyword_id = ANY(${wsUnownedIds}::int[]);`;
    await tx`DELETE FROM keyword_expansions WHERE workspace_id = ${wid} AND seed_keyword_id = ANY(${wsUnownedIds}::int[]);`;
  }

  // Reap global tracked_keywords rows left with 0 references across ALL 9 referencing FK tables
  const orphanIds = await findUnreferencedTrackedKeywordIdsTx(tx, cleanIds);
  if (orphanIds.length === 0) return [];

  await tx`UPDATE keyword_expansions SET seed_keyword_id = NULL WHERE seed_keyword_id = ANY(${orphanIds}::int[]) AND workspace_id <> ${wid};`;
  const deletedIds = await reapUnreferencedTrackedKeywordsTx(tx, orphanIds, { alreadyLocked: true, useUnaliasedDelete: true });
  return deletedIds.length > 0 ? deletedIds : orphanIds;
}

/**
 * Symmetrically reaps any affected `competitor_profiles` rows left with 0 remaining links across
 * ALL 3 canonical V6 workspace ownership tables (`folder_competitor_items`, `workspace_watchlist`,
 * `workspace_creator_tracked_pins`) across ALL workspaces (`WS1 === WSN`).
 */
export async function reapOrphanedCreatorsAfterUnlink(tx, actuallyUnlinkedCompetitorIds, workspaceId) {
  const wid = parseStrictPositiveInt(workspaceId);
  if (!wid || !tx || typeof tx !== 'function') return [];
  const cleanIds = normalizePositiveIdArray(actuallyUnlinkedCompetitorIds);
  if (cleanIds.length === 0) return [];

  // Lock candidate competitor_profiles rows in ascending PK order before checking polymorphic
  // workspace_watchlist / folder_competitor_items / workspace_creator_tracked_pins links (P1-1.1d)
  await tx`
    SELECT cp.id
    FROM competitor_profiles cp
    WHERE cp.id = ANY(${cleanIds}::int[])
    ORDER BY cp.id ASC
    FOR UPDATE;
  `;

  const orphanRows = await tx`
    SELECT cp.id
    FROM competitor_profiles cp
    WHERE cp.id = ANY(${cleanIds}::int[])
      AND NOT EXISTS (
        SELECT 1 FROM folder_competitor_items fci
        WHERE fci.competitor_id = cp.id
          AND fci.is_active = TRUE
      )
      AND NOT EXISTS (
        SELECT 1 FROM workspace_watchlist ww
        WHERE ww.entity_type = 'creator'
          AND LOWER(ww.entity_key) = LOWER(cp.username)
      )
      AND NOT EXISTS (
        SELECT 1 FROM workspace_creator_tracked_pins wctp
        WHERE wctp.competitor_id = cp.id
          AND wctp.is_active = TRUE
      )
      AND NOT ${creatorReferencedByActiveDiscoverySurfaceSql(tx, 'cp')}
    ORDER BY cp.id ASC;
  `;
  const orphanIds = normalizePositiveIdArray((orphanRows || []).map((r) => r?.id));
  if (orphanIds.length === 0) return [];

  await tx`DELETE FROM folder_competitor_items WHERE competitor_id = ANY(${orphanIds}::int[]) AND is_active = FALSE;`;
  await tx`DELETE FROM workspace_creator_tracked_pins WHERE competitor_id = ANY(${orphanIds}::int[]) AND is_active = FALSE;`;
  await tx`DELETE FROM competitor_board_pins WHERE competitor_id = ANY(${orphanIds}::int[]);`;
  await tx`DELETE FROM competitor_boards WHERE competitor_id = ANY(${orphanIds}::int[]);`;
  await tx`DELETE FROM competitor_history_snapshots WHERE competitor_id = ANY(${orphanIds}::int[]);`;
  await tx`DELETE FROM competitor_seed_pins WHERE competitor_id = ANY(${orphanIds}::int[]);`;
  await tx`DELETE FROM competitor_profiles WHERE id = ANY(${orphanIds}::int[]);`;
  return orphanIds;
}

/**
 * Reads per-workspace `extraction_targets.dismissed_creator_handles` (normalized lowercase, <= 2000).
 */
export async function getWorkspaceDismissedCreatorHandles(sql, workspaceId) {
  const wid = parseStrictPositiveInt(workspaceId);
  if (!wid || typeof sql !== 'function') return [];
  const rows = await sql`
    SELECT extraction_targets->'dismissed_creator_handles' AS dismissed_creator_handles
    FROM workspace_settings
    WHERE workspace_id = ${wid}
    LIMIT 1;
  `;
  return normalizeDismissedCreatorHandles(Array.isArray(rows) ? rows[0]?.dismissed_creator_handles : null, MAX_DISMISSED_CREATOR_HANDLES);
}

/**
 * Persists a dismissed creator handle into `workspace_settings.extraction_targets.dismissed_creator_handles`
 * (normalized lowercase, deduplicated, capped at 2000, zero SSR bootstrap bloat).
 */
export async function addWorkspaceDismissedCreatorHandle(sql, workspaceId, username) {
  const wid = parseStrictPositiveInt(workspaceId);
  const clean = normalizePinterestUsername(username);
  if (!wid || !clean || typeof sql !== 'function') return [];
  const existing = await getWorkspaceDismissedCreatorHandles(sql, wid);
  const next = normalizeDismissedCreatorHandles([...existing.filter((h) => h !== clean), clean], MAX_DISMISSED_CREATOR_HANDLES);
  const patch = { dismissed_creator_handles: next };
  await sql`
    INSERT INTO workspace_settings (workspace_id, extraction_targets, updated_at)
    VALUES (${wid}, ${jsonbParam(sql, patch)}, NOW())
    ON CONFLICT (workspace_id) DO UPDATE SET
      extraction_targets = (CASE WHEN jsonb_typeof(workspace_settings.extraction_targets) = 'object' THEN workspace_settings.extraction_targets ELSE '{}'::jsonb END)
        || ${jsonbParam(sql, patch)},
      updated_at = NOW();
  `;
  return next;
}

/**
 * Removes a creator handle from `workspace_settings.extraction_targets.dismissed_creator_handles`
 * when an operator explicitly re-tracks the creator in `workspaceId`.
 */
export async function removeWorkspaceDismissedCreatorHandle(sql, workspaceId, username) {
  const wid = parseStrictPositiveInt(workspaceId);
  const clean = normalizePinterestUsername(username);
  if (!wid || !clean || typeof sql !== 'function') return [];
  const existing = await getWorkspaceDismissedCreatorHandles(sql, wid);
  if (!existing.includes(clean)) return existing;
  const next = existing.filter((h) => h !== clean);
  const patch = { dismissed_creator_handles: next };
  await sql`
    UPDATE workspace_settings
    SET extraction_targets = (CASE WHEN jsonb_typeof(extraction_targets) = 'object' THEN extraction_targets ELSE '{}'::jsonb END)
          || ${jsonbParam(sql, patch)},
        updated_at = NOW()
    WHERE workspace_id = ${wid};
  `;
  return next;
}

/**
 * Atomically deletes a non-default workspace, captures all keyword/creator links belonging
 * to that workspace before deletion, cleans child links for real-PG and mock-SQL parity,
 * and reaps any orphaned `tracked_keywords` / `competitor_profiles` left with 0 links.
 */
export async function deleteWorkspaceWithOrphanReap(sql, workspaceId, { ownerUserId = null } = {}) {
  const wid = parseStrictPositiveInt(workspaceId);
  if (!wid || wid <= DEFAULT_WORKSPACE_ID) return null;

  return await runInTx(sql, async (tx) => {
    const kwRows = await tx`
      SELECT DISTINCT kfi.keyword_id AS id
      FROM keyword_folder_items kfi
      JOIN keyword_folders kf ON kf.id = kfi.folder_id
      WHERE kf.workspace_id = ${wid}
      UNION
      SELECT DISTINCT wk.keyword_id AS id
      FROM workspace_keywords wk
      WHERE wk.workspace_id = ${wid};
    `;
    const affectedKeywordIds = normalizePositiveIdArray((kwRows || []).map((r) => r?.id));

    const crRows = await tx`
      SELECT DISTINCT fci.competitor_id AS id
      FROM folder_competitor_items fci
      JOIN keyword_folders kf ON kf.id = fci.folder_id
      WHERE kf.workspace_id = ${wid}
      UNION
      SELECT DISTINCT cp.id
      FROM competitor_profiles cp
      JOIN workspace_watchlist ww
        ON ww.entity_type = 'creator' AND LOWER(ww.entity_key) = LOWER(cp.username)
      WHERE ww.workspace_id = ${wid}
      UNION
      SELECT DISTINCT wctp.competitor_id AS id
      FROM workspace_creator_tracked_pins wctp
      WHERE wctp.workspace_id = ${wid};
    `;
    const affectedCompetitorIds = normalizePositiveIdArray((crRows || []).map((r) => r?.id));

    const seedRows = await tx`
      SELECT DISTINCT cpgs.seed_pin_id AS pin_id
      FROM campaign_pin_graph_seeds cpgs
      JOIN cluster_seeds cs ON cs.pin_id = cpgs.seed_pin_id
      WHERE cpgs.workspace_id = ${wid}
      UNION
      SELECT DISTINCT csp.pin_id AS pin_id
      FROM competitor_seed_pins csp
      JOIN cluster_seeds cs ON cs.pin_id = csp.pin_id
      WHERE csp.workspace_id = ${wid}
      UNION
      SELECT DISTINCT cs.pin_id AS pin_id
      FROM workspace_watchlist ww
      JOIN cluster_seeds cs ON LOWER(cs.pin_id) = LOWER(ww.entity_key)
      WHERE ww.workspace_id = ${wid}
        AND ww.entity_type = 'pin'
        AND (ww.is_paused = FALSE OR ww.last_swept_at IS NOT NULL)
      UNION
      SELECT DISTINCT ctp.pin_id AS pin_id
      FROM campaign_tracked_pins ctp
      JOIN cluster_seeds cs ON cs.pin_id = ctp.pin_id
      WHERE ctp.workspace_id = ${wid}
        AND ctp.is_active = TRUE
      UNION
      SELECT DISTINCT wnp.pin_id AS pin_id
      FROM workspace_newborn_pins wnp
      JOIN cluster_seeds cs ON cs.pin_id = wnp.pin_id
      WHERE wnp.workspace_id = ${wid}
        AND wnp.stage <> 'discarded'
      UNION
      SELECT DISTINCT ksp.pin_id AS pin_id
      FROM keyword_serp_positions ksp
      JOIN cluster_seeds cs ON cs.pin_id = ksp.pin_id
      WHERE ksp.workspace_id = ${wid}
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
        )
        AND (
          EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = ${wid} AND wk.keyword_id = ksp.keyword_id)
          OR EXISTS (
            SELECT 1 FROM keyword_folder_items kfi
            JOIN keyword_folders kf ON kf.id = kfi.folder_id
            WHERE kfi.keyword_id = ksp.keyword_id AND kfi.workspace_id = ${wid} AND kf.workspace_id = ${wid}
          )
        );
    `;
    const affectedSeedPinIds = Array.from(new Set(
      (seedRows || []).map((r) => String(r?.pin_id || '').trim()).filter(Boolean)
    )).sort((a, b) => a.localeCompare(b));

    const rows = ownerUserId !== null && ownerUserId !== undefined
      ? await tx`
          DELETE FROM workspaces
          WHERE id = ${wid}
            AND is_default = FALSE
            AND owner_user_id = ${Number(ownerUserId)}
            AND (SELECT COUNT(*) FROM workspaces WHERE owner_user_id = ${Number(ownerUserId)}) > 1
          RETURNING id, name, slug;
        `
      : await tx`
          DELETE FROM workspaces
          WHERE id = ${wid}
            AND is_default = FALSE
            AND (SELECT COUNT(*) FROM workspaces) > 1
          RETURNING id, name, slug;
        `;

    const deleted = rows?.[0] || null;
    if (!deleted) return null;

    if (affectedKeywordIds.length > 0) {
      await tx`DELETE FROM keyword_folder_items WHERE workspace_id = ${wid};`;
      await tx`DELETE FROM workspace_keywords WHERE workspace_id = ${wid};`;
    }
    if (affectedCompetitorIds.length > 0) {
      await tx`DELETE FROM folder_competitor_items WHERE workspace_id = ${wid};`;
      await tx`DELETE FROM workspace_creator_tracked_pins WHERE workspace_id = ${wid};`;
    }
    await tx`DELETE FROM workspace_watchlist WHERE workspace_id = ${wid};`;

    await reapOrphanedKeywordsAfterUnlink(tx, affectedKeywordIds, wid);
    await reapOrphanedCreatorsAfterUnlink(tx, affectedCompetitorIds, wid);
    if (affectedSeedPinIds.length > 0) {
      await tx`
        SELECT pin_id FROM cluster_seeds
        WHERE pin_id = ANY(${affectedSeedPinIds}::text[])
        ORDER BY pin_id ASC
        FOR UPDATE;
      `;
      await tx`
        DELETE FROM cluster_seeds cs
        WHERE cs.pin_id = ANY(${affectedSeedPinIds}::text[])
          AND NOT ${clusterSeedHasAnyOwnerSql(tx, 'cs')};
      `;
    }
    return deleted;
  });
}
