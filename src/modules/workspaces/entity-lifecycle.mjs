/**
 * Centralized Multi-Workspace Entity Lifecycle, ID Parsers & Orphan-Reaping Helpers
 * (`src/modules/workspaces/entity-lifecycle.mjs`)
 *
 * Layer-3 leaf within `src/modules/workspaces/` (imports ONLY `./context.mjs` and `../../db/client.mjs`).
 * Enforces:
 * - Strict positive safe integer parsing (`parseStrictPositiveInt`, `parseStrictPositiveIntList`)
 * - Atomic post-unlink orphan reaping for `tracked_keywords` and `competitor_profiles`
 *   strictly scoped to IDs ACTUALLY unlinked from `workspace_id > 1` (never deleting genuine WS1 entities).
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
 * Reaps orphaned `tracked_keywords` rows left with 0 remaining `keyword_folder_items` links
 * after an actual `workspace_id > 1` unlink/delete operation.
 *
 * INVARIANT: `actuallyUnlinkedKeywordIds` MUST ONLY contain IDs genuinely removed from `workspaceId`
 * (e.g. from `DELETE ... RETURNING keyword_id`), NEVER raw request IDs, and NEVER runs for WS1.
 */
export async function reapOrphanedKeywordsAfterUnlink(tx, actuallyUnlinkedKeywordIds, workspaceId) {
  const wid = parseStrictPositiveInt(workspaceId) || DEFAULT_WORKSPACE_ID;
  if (wid <= DEFAULT_WORKSPACE_ID || !tx || typeof tx !== 'function') return [];
  const cleanIds = normalizePositiveIdArray(actuallyUnlinkedKeywordIds);
  if (cleanIds.length === 0) return [];

  const orphanRows = await tx`
    SELECT tk.id
    FROM tracked_keywords tk
    WHERE tk.id = ANY(${cleanIds}::int[])
      AND NOT EXISTS (
        SELECT 1 FROM keyword_folder_items kfi
        WHERE kfi.keyword_id = tk.id
      );
  `;
  const orphanIds = normalizePositiveIdArray((orphanRows || []).map((r) => r?.id));
  if (orphanIds.length === 0) return [];

  await tx`DELETE FROM keyword_serp_positions WHERE keyword_id = ANY(${orphanIds}::int[]);`;
  await tx`DELETE FROM keyword_ignored_pins WHERE keyword_id = ANY(${orphanIds}::int[]);`;
  await tx`DELETE FROM keyword_expansions WHERE seed_keyword_id = ANY(${orphanIds}::int[]) AND workspace_id = ${wid};`;
  await tx`UPDATE keyword_expansions SET seed_keyword_id = NULL WHERE seed_keyword_id = ANY(${orphanIds}::int[]) AND workspace_id <> ${wid};`;
  await tx`DELETE FROM tracked_keywords WHERE id = ANY(${orphanIds}::int[]);`;
  return orphanIds;
}

/**
 * Clears dangling `competitor_profiles.source_folder_id` owned by `workspaceId` (or missing folders)
 * and atomically reaps any affected `competitor_profiles` rows left with 0 remaining links across
 * ALL 4 workspace ownership tables (`folder_competitor_items`, `workspace_watchlist`,
 * `keyword_folders.source_folder_id`, `workspace_creator_tracked_pins`).
 *
 * INVARIANT: `actuallyUnlinkedCompetitorIds` MUST ONLY contain IDs genuinely unlinked from `workspaceId`
 * and NEVER runs for WS1 (`workspace_id = 1`).
 */
export async function reapOrphanedCreatorsAfterUnlink(tx, actuallyUnlinkedCompetitorIds, workspaceId) {
  const wid = parseStrictPositiveInt(workspaceId) || DEFAULT_WORKSPACE_ID;
  if (wid <= DEFAULT_WORKSPACE_ID || !tx || typeof tx !== 'function') return [];
  const cleanIds = normalizePositiveIdArray(actuallyUnlinkedCompetitorIds);
  if (cleanIds.length === 0) return [];

  await tx`
    UPDATE competitor_profiles cp
    SET source_folder_id = NULL, updated_at = NOW()
    WHERE cp.id = ANY(${cleanIds}::int[])
      AND cp.source_folder_id IS NOT NULL
      AND (
        NOT EXISTS (SELECT 1 FROM keyword_folders kf WHERE kf.id = cp.source_folder_id)
        OR EXISTS (
          SELECT 1 FROM keyword_folders kf
          WHERE kf.id = cp.source_folder_id
            AND kf.workspace_id = ${wid}
            AND NOT EXISTS (
              SELECT 1 FROM folder_competitor_items fci
              WHERE fci.folder_id = cp.source_folder_id AND fci.competitor_id = cp.id
            )
        )
      );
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
        SELECT 1 FROM keyword_folders kf
        WHERE kf.id = cp.source_folder_id
      )
      AND NOT EXISTS (
        SELECT 1 FROM workspace_creator_tracked_pins wctp
        WHERE wctp.competitor_id = cp.id
      );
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
      WHERE kf.workspace_id = ${wid};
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
      SELECT DISTINCT cp.id
      FROM competitor_profiles cp
      JOIN keyword_folders kf ON kf.id = cp.source_folder_id
      WHERE kf.workspace_id = ${wid}
      UNION
      SELECT DISTINCT wctp.competitor_id AS id
      FROM workspace_creator_tracked_pins wctp
      WHERE wctp.workspace_id = ${wid};
    `;
    const affectedCompetitorIds = normalizePositiveIdArray((crRows || []).map((r) => r?.id));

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
    }
    if (affectedCompetitorIds.length > 0) {
      await tx`DELETE FROM folder_competitor_items WHERE workspace_id = ${wid};`;
      await tx`DELETE FROM workspace_watchlist WHERE workspace_id = ${wid};`;
      await tx`DELETE FROM workspace_creator_tracked_pins WHERE workspace_id = ${wid};`;
    }

    await reapOrphanedKeywordsAfterUnlink(tx, affectedKeywordIds, wid);
    await reapOrphanedCreatorsAfterUnlink(tx, affectedCompetitorIds, wid);
    return deleted;
  });
}
