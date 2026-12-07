/**
 * Centralized Multi-Workspace Entity Lifecycle, ID Parsers & Symmetric Orphan-Reaping Helpers
 * (`src/modules/workspaces/entity-lifecycle.mjs`)
 *
 * Layer-3 leaf within `src/modules/workspaces/` (imports ONLY `../../db/client.mjs`).
 * Enforces:
 * - Strict positive safe integer parsing (`parseStrictPositiveInt`, `parseStrictPositiveIntList`)
 * - 100% Symmetric atomic post-unlink orphan reaping across ALL workspaces (`WS1 === WSN`) for
 *   `tracked_keywords` and `competitor_profiles` strictly scoped to genuinely unlinked IDs.
 * - Atomic workspace deletion with pre-cascade link capture and orphan reaping.
 */

import { runInTx } from '../../db/client.mjs';

const DEFAULT_WORKSPACE_ID = 1;
const STRICT_POS_INT_STR_RE = /^[1-9]\d{0,14}$/;

/**
 * Strictly parses a positive safe integer (rejecting `0`, negatives, floats, booleans,
 * empty strings, objects, and non-numeric strings).
 */
export function parseStrictPositiveInt(raw) {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!STRICT_POS_INT_STR_RE.test(trimmed)) return null;
    const n = Number(trimmed);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  return null;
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

  // Lock candidate tracked_keywords rows in ascending PK order before NOT EXISTS orphan reap
  await tx`
    SELECT tk.id
    FROM tracked_keywords tk
    WHERE tk.id = ANY(${cleanIds}::int[])
    ORDER BY tk.id ASC
    FOR UPDATE;
  `;

  // Reap global tracked_keywords rows left with 0 workspace owners across BOTH folder items AND ungrouped workspace_keywords
  const orphanRows = await tx`
    SELECT tk.id
    FROM tracked_keywords tk
    WHERE tk.id = ANY(${cleanIds}::int[])
      AND NOT EXISTS (
        SELECT 1 FROM keyword_folder_items kfi
        WHERE kfi.keyword_id = tk.id
      )
      AND NOT EXISTS (
        SELECT 1 FROM workspace_keywords wk
        WHERE wk.keyword_id = tk.id
      )
    ORDER BY tk.id ASC;
  `;
  const orphanIds = normalizePositiveIdArray((orphanRows || []).map((r) => r?.id));
  if (orphanIds.length === 0) return [];

  await tx`UPDATE keyword_expansions SET seed_keyword_id = NULL WHERE seed_keyword_id = ANY(${orphanIds}::int[]) AND workspace_id <> ${wid};`;
  await tx`DELETE FROM tracked_keywords WHERE id = ANY(${orphanIds}::int[]);`;
  return orphanIds;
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
      )
      AND NOT EXISTS (
        SELECT 1 FROM workspace_watchlist ww
        WHERE ww.entity_type = 'creator'
          AND LOWER(ww.entity_key) = LOWER(cp.username)
      )
      AND NOT EXISTS (
        SELECT 1 FROM workspace_creator_tracked_pins wctp
        WHERE wctp.competitor_id = cp.id
      )
    ORDER BY cp.id ASC;
  `;
  const orphanIds = normalizePositiveIdArray((orphanRows || []).map((r) => r?.id));
  if (orphanIds.length === 0) return [];

  await tx`DELETE FROM competitor_board_pins WHERE competitor_id = ANY(${orphanIds}::int[]);`;
  await tx`DELETE FROM competitor_boards WHERE competitor_id = ANY(${orphanIds}::int[]);`;
  await tx`DELETE FROM competitor_history_snapshots WHERE competitor_id = ANY(${orphanIds}::int[]);`;
  await tx`DELETE FROM competitor_seed_pins WHERE competitor_id = ANY(${orphanIds}::int[]);`;
  await tx`DELETE FROM competitor_profiles WHERE id = ANY(${orphanIds}::int[]);`;
  return orphanIds;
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
      WHERE cpgs.workspace_id = ${wid}
      UNION
      SELECT DISTINCT csp.pin_id AS pin_id
      FROM competitor_seed_pins csp
      WHERE csp.workspace_id = ${wid};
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
      await tx`DELETE FROM workspace_watchlist WHERE workspace_id = ${wid};`;
      await tx`DELETE FROM workspace_creator_tracked_pins WHERE workspace_id = ${wid};`;
    }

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
          AND NOT EXISTS (SELECT 1 FROM campaign_pin_graph_seeds cpgs WHERE cpgs.seed_pin_id = cs.pin_id)
          AND NOT EXISTS (SELECT 1 FROM competitor_seed_pins csp WHERE csp.pin_id = cs.pin_id);
      `;
    }
    return deleted;
  });
}
