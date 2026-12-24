/**
 * Deadlock-Free Multi-Workspace Creator Orphan Reaper & Stage 6 Batch Sweeper
 * (`src/modules/workspaces/creator-orphan-reaper.mjs`, Layer-3 `< 220 NL`, 0 SCCs).
 *
 * - Locks `competitor_profiles` strictly in `ORDER BY cp.username ASC` order.
 * - Shares one 3-ownership-table + dismissal-aware 5-surface x 4-col retention predicate
 *   (`buildActiveNonDismissedDiscoveryHandlesSql`, `WS1 === WSN`) across inline post-unlink
 *   reaping (`reapOrphanedCreatorsAfterUnlink`) and Stage 6 `SKIP LOCKED` sweeps (`sweepOrphanedCreatorsBatch`).
 */

import { runInTx } from '../../db/client.mjs';
import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { buildActiveNonDismissedDiscoveryHandlesSql } from '../keywords/campaign-creators-surface-sql.mjs';

const DEFAULT_SWEEP_LIMIT = 200;
const MAX_SWEEP_LIMIT = 1000;

function normalizePositiveIdArray(ids) {
  return Array.from(new Set(
    (Array.isArray(ids) ? ids : [])
      .map((id) => parseStrictPositiveInt(id))
      .filter((n) => n !== null)
  )).sort((a, b) => a - b);
}

function extractOrderedPositiveIds(rows) {
  const seen = new Set();
  const out = [];
  for (const row of (Array.isArray(rows) ? rows : [])) {
    const id = parseStrictPositiveInt(row?.id);
    if (id !== null && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

async function deleteOrphanedCreatorProfilesTx(tx, orphanIds) {
  const cleanIds = normalizePositiveIdArray(orphanIds);
  if (cleanIds.length === 0) return [];
  await tx`DELETE FROM folder_competitor_items WHERE competitor_id = ANY(${cleanIds}::int[]) AND is_active = FALSE;`;
  await tx`DELETE FROM workspace_creator_tracked_pins WHERE competitor_id = ANY(${cleanIds}::int[]) AND is_active = FALSE;`;
  await tx`DELETE FROM competitor_board_pins WHERE competitor_id = ANY(${cleanIds}::int[]);`;
  await tx`DELETE FROM competitor_boards WHERE competitor_id = ANY(${cleanIds}::int[]);`;
  await tx`DELETE FROM competitor_history_snapshots WHERE competitor_id = ANY(${cleanIds}::int[]);`;
  await tx`DELETE FROM competitor_seed_pins WHERE competitor_id = ANY(${cleanIds}::int[]);`;
  await tx`DELETE FROM competitor_profiles WHERE id = ANY(${cleanIds}::int[]);`;
  return cleanIds;
}

/**
 * Symmetrically reaps any affected `competitor_profiles` rows left with 0 remaining active
 * links across ALL 3 canonical V6 ownership tables (`folder_competitor_items`,
 * `workspace_watchlist`, `workspace_creator_tracked_pins`) AND 0 non-dismissed 5-surface x 4-col
 * discovery appearances across ALL workspaces (`WS1 === WSN`).
 */
export async function reapOrphanedCreatorsAfterUnlink(tx, actuallyUnlinkedCompetitorIds, workspaceId) {
  const wid = parseStrictPositiveInt(workspaceId);
  if (!wid || !tx || typeof tx !== 'function') return [];
  const cleanIds = normalizePositiveIdArray(actuallyUnlinkedCompetitorIds);
  if (cleanIds.length === 0) return [];

  // Lock candidate competitor_profiles rows in ascending username order BEFORE checking
  // ownership or discovery surfaces (matches Stage 4 / auto-discovery lock ordering).
  await tx`
    SELECT cp.id
    FROM competitor_profiles cp
    WHERE cp.id = ANY(${cleanIds}::int[])
    ORDER BY cp.username ASC
    FOR UPDATE;
  `;

  // Fast index-only pre-check: short-circuit before scanning discovery pin surfaces when
  // all candidates remain actively owned in any workspace ownership table (WS1 === WSN).
  const unlinkedRows = await tx`
    SELECT cp.id
    FROM competitor_profiles cp
    WHERE cp.id = ANY(${cleanIds}::int[])
      AND NOT EXISTS (SELECT 1 FROM folder_competitor_items fci WHERE fci.competitor_id = cp.id AND fci.is_active = TRUE)
      AND NOT EXISTS (SELECT 1 FROM workspace_watchlist ww WHERE ww.entity_type = 'creator' AND ww.entity_key = cp.username)
      AND NOT EXISTS (SELECT 1 FROM workspace_creator_tracked_pins wctp WHERE wctp.competitor_id = cp.id AND wctp.is_active = TRUE)
    ORDER BY cp.username ASC;
  `;
  const unlinkedIds = normalizePositiveIdArray((unlinkedRows || []).map((r) => r?.id));
  if (unlinkedIds.length === 0) return [];

  // Per-workspace dismissal-aware 5-surface x 4-col retention check strictly for unlinked IDs.
  const activeHandlesSql = buildActiveNonDismissedDiscoveryHandlesSql(tx, {
    workspaceId: null,
    folderId: null,
    includeWatchlistPins: true,
    activeKeywordsOnly: false
  });
  const orphanRows = await tx`
    WITH active_surface_handles AS MATERIALIZED (
      ${activeHandlesSql}
    )
    SELECT cp.id
    FROM competitor_profiles cp
    WHERE cp.id = ANY(${unlinkedIds}::int[])
      AND NOT EXISTS (SELECT 1 FROM folder_competitor_items fci WHERE fci.competitor_id = cp.id AND fci.is_active = TRUE)
      AND NOT EXISTS (SELECT 1 FROM workspace_watchlist ww WHERE ww.entity_type = 'creator' AND ww.entity_key = cp.username)
      AND NOT EXISTS (SELECT 1 FROM workspace_creator_tracked_pins wctp WHERE wctp.competitor_id = cp.id AND wctp.is_active = TRUE)
      AND NOT EXISTS (SELECT 1 FROM active_surface_handles ash WHERE ash.username = cp.username)
    ORDER BY cp.username ASC;
  `;
  const orphanIds = normalizePositiveIdArray((orphanRows || []).map((r) => r?.id));
  if (orphanIds.length === 0) return [];

  return await deleteOrphanedCreatorProfilesTx(tx, orphanIds);
}

/**
 * Bounded Stage 6 periodic orphan-creator sweep using the EXACT same 3-ownership-table +
 * per-workspace dismissal-aware 5-surface x 4-col retention predicate (`WS1 === WSN`).
 * Locks candidate rows in `ORDER BY cp.username ASC FOR UPDATE SKIP LOCKED LIMIT ${cleanLimit}`
 * inside `runInTx` when `!dryRun`, or runs a read-only probe when `dryRun: true`.
 */
export async function sweepOrphanedCreatorsBatch(sql, { limit = DEFAULT_SWEEP_LIMIT, dryRun = false } = {}) {
  if (!sql || typeof sql !== 'function') {
    return { scanned: 0, deleted: 0, orphanIds: [], hasMore: false };
  }
  const parsedLimit = parseStrictPositiveInt(limit);
  const cleanLimit = Math.min(MAX_SWEEP_LIMIT, Math.max(1, parsedLimit ?? DEFAULT_SWEEP_LIMIT));
  const isDryRun = dryRun === true;

  if (isDryRun) {
    const activeHandlesSql = buildActiveNonDismissedDiscoveryHandlesSql(sql, {
      workspaceId: null,
      folderId: null,
      includeWatchlistPins: true,
      activeKeywordsOnly: false
    });
    const probeLimit = cleanLimit + 1;
    const rows = await sql`
      WITH active_surface_handles AS MATERIALIZED (
        ${activeHandlesSql}
      )
      SELECT cp.id
      FROM competitor_profiles cp
      WHERE NOT EXISTS (SELECT 1 FROM folder_competitor_items fci WHERE fci.competitor_id = cp.id AND fci.is_active = TRUE)
        AND NOT EXISTS (SELECT 1 FROM workspace_watchlist ww WHERE ww.entity_type = 'creator' AND ww.entity_key = cp.username)
        AND NOT EXISTS (SELECT 1 FROM workspace_creator_tracked_pins wctp WHERE wctp.competitor_id = cp.id AND wctp.is_active = TRUE)
        AND NOT EXISTS (SELECT 1 FROM active_surface_handles ash WHERE ash.username = cp.username)
      ORDER BY cp.username ASC
      LIMIT ${probeLimit};
    `;
    const orderedIds = extractOrderedPositiveIds(rows);
    const hasMore = orderedIds.length > cleanLimit;
    const orphanIds = normalizePositiveIdArray(hasMore ? orderedIds.slice(0, cleanLimit) : orderedIds);
    return {
      scanned: orphanIds.length,
      deleted: 0,
      orphanIds,
      hasMore
    };
  }

  return await runInTx(sql, async (tx) => {
    const activeHandlesSql = buildActiveNonDismissedDiscoveryHandlesSql(tx, {
      workspaceId: null,
      folderId: null,
      includeWatchlistPins: true,
      activeKeywordsOnly: false
    });
    const candidateRows = await tx`
      WITH active_surface_handles AS MATERIALIZED (
        ${activeHandlesSql}
      )
      SELECT cp.id
      FROM competitor_profiles cp
      WHERE NOT EXISTS (SELECT 1 FROM folder_competitor_items fci WHERE fci.competitor_id = cp.id AND fci.is_active = TRUE)
        AND NOT EXISTS (SELECT 1 FROM workspace_watchlist ww WHERE ww.entity_type = 'creator' AND ww.entity_key = cp.username)
        AND NOT EXISTS (SELECT 1 FROM workspace_creator_tracked_pins wctp WHERE wctp.competitor_id = cp.id AND wctp.is_active = TRUE)
        AND NOT EXISTS (SELECT 1 FROM active_surface_handles ash WHERE ash.username = cp.username)
      ORDER BY cp.username ASC
      FOR UPDATE SKIP LOCKED
      LIMIT ${cleanLimit};
    `;
    const candidateIds = extractOrderedPositiveIds(candidateRows);
    const scanned = candidateIds.length;
    if (scanned === 0) {
      return { scanned: 0, deleted: 0, orphanIds: [], hasMore: false };
    }

    // Fresh post-lock MVCC re-check under READ COMMITTED: subtract any candidate concurrently
    // enrolled into any ownership table OR appearing on any active non-dismissed discovery surface
    // just before FOR UPDATE acquired the row lock.
    const reownedRows = await tx`
      WITH active_surface_handles AS MATERIALIZED (
        ${activeHandlesSql}
      )
      SELECT cp.id
      FROM competitor_profiles cp
      WHERE cp.id = ANY(${candidateIds}::int[])
        AND (
          EXISTS (SELECT 1 FROM folder_competitor_items fci WHERE fci.competitor_id = cp.id AND fci.is_active = TRUE)
          OR EXISTS (SELECT 1 FROM workspace_watchlist ww WHERE ww.entity_type = 'creator' AND ww.entity_key = cp.username)
          OR EXISTS (SELECT 1 FROM workspace_creator_tracked_pins wctp WHERE wctp.competitor_id = cp.id AND wctp.is_active = TRUE)
          OR EXISTS (SELECT 1 FROM active_surface_handles ash WHERE ash.username = cp.username)
        );
    `;
    const reownedSet = new Set(extractOrderedPositiveIds(reownedRows));
    const confirmedOrphanIds = normalizePositiveIdArray(candidateIds.filter((id) => !reownedSet.has(id)));
    const deletedIds = confirmedOrphanIds.length > 0
      ? await deleteOrphanedCreatorProfilesTx(tx, confirmedOrphanIds)
      : [];

    return {
      scanned,
      deleted: deletedIds.length,
      orphanIds: deletedIds,
      hasMore: scanned >= cleanLimit
    };
  });
}
