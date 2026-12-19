/**
 * Workspace Watchlist Bulk Mutations & Orphan Reaping (`src/modules/workspaces/watchlist-bulk.mjs`)
 *
 * Layer-4 sibling module extracted from `watchlist-service.mjs` (`< 460 LOC` discipline, 0 SCC cycles):
 * - Strictly workspace-scoped bulk mode/pause/tag/notes updates (`bulkUpdateWatchlistItems`)
 * - Strictly workspace-scoped bulk ID deletion (`removeWatchlistItemsBulk`) with atomic orphan reaping
 */

import { runInTx, jsonbParam } from '../../db/client.mjs';
import { normalizePinterestUsername } from '../../domain/normalizers.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  parsePositiveWorkspaceId,
  normalizeWatchlistSweepMode
} from './context.mjs';
import { reapOrphanedCreatorsAfterUnlink } from './entity-lifecycle.mjs';
import { clusterSeedHasAnyOwnerSql } from './seed-ownership-sql.mjs';
import { formatWatchlistMutationRow } from './watchlist-formatter.mjs';
import {
  normalizeWatchlistTag,
  appendHashtagToNotes,
  removeHashtagFromNotes
} from './watchlist-helpers.mjs';

const MAX_BULK_IDS = 200;
const badWatchReq = (msg, status = 400) => Object.assign(new Error(msg), { status, statusCode: status });

export function attachDispatchTransitionFlag(formattedRow, shouldDispatch) {
  if (formattedRow && typeof formattedRow === 'object') {
    Object.defineProperty(formattedRow, 'should_dispatch_full_sweep', {
      value: Boolean(shouldDispatch),
      enumerable: false,
      configurable: true
    });
  }
  return formattedRow;
}

export function parseBulkWatchlistIds(rawIds) {
  if (!Array.isArray(rawIds) || rawIds.length === 0) {
    throw badWatchReq('Valid non-empty array of watchlist item IDs is required.');
  }
  const seen = new Set();
  const cleanIds = [];
  for (const raw of rawIds) {
    const n = (typeof raw === 'number' || typeof raw === 'string') ? Number(raw) : NaN;
    if (!Number.isInteger(n) || n <= 0) {
      throw badWatchReq('All watchlist item IDs must be positive integers.');
    }
    if (!seen.has(n)) {
      seen.add(n);
      cleanIds.push(n);
    }
  }
  if (cleanIds.length > MAX_BULK_IDS) {
    throw badWatchReq(`Bulk watchlist operations are limited to at most ${MAX_BULK_IDS} items.`);
  }
  return cleanIds;
}

async function reapOrphanedPinClusterSeedTx(tx, pinId) {
  const cleanPinId = String(pinId || '').trim();
  if (!cleanPinId) return;
  await tx`SELECT pin_id FROM cluster_seeds WHERE pin_id = ${cleanPinId} FOR UPDATE;`;
  await tx`
    DELETE FROM cluster_seeds cs
    WHERE cs.pin_id = ${cleanPinId}
      AND NOT ${clusterSeedHasAnyOwnerSql(tx, 'cs')};
  `;
}

export async function reapDeletedWatchlistEntityTx(tx, deletedRow, wid) {
  if (!deletedRow) return;
  const deletedType = String(deletedRow.entity_type || '').toLowerCase();
  if (deletedType === 'creator') {
    const cleanUser = String(deletedRow.entity_key || '').replace(/^@+/, '').trim().toLowerCase();
    const [cp] = cleanUser ? await tx`SELECT id FROM competitor_profiles WHERE username = ${cleanUser} LIMIT 1;` : [];
    if (cp?.id) await reapOrphanedCreatorsAfterUnlink(tx, [Number(cp.id)], wid);
  } else if (deletedType === 'pin') {
    await reapOrphanedPinClusterSeedTx(tx, deletedRow.entity_key);
  }
}

export async function bulkUpdateWatchlistItems(sql, {
  workspaceId = DEFAULT_WORKSPACE_ID,
  ids,
  sweepMode,
  creatorTrackingMode,
  isPaused,
  addTag,
  removeTag,
  notes
} = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const cleanIds = parseBulkWatchlistIds(ids);

  const rawMode = sweepMode !== undefined ? sweepMode : creatorTrackingMode;
  let cleanMode = null;
  if (rawMode !== undefined) {
    if (rawMode === null || typeof rawMode !== 'string' || !rawMode.trim()) {
      throw badWatchReq('Invalid sweep_mode. Allowed values: metrics_only, full_sweep');
    }
    cleanMode = normalizeWatchlistSweepMode(rawMode);
  }

  let cleanIsPaused = null;
  if (isPaused !== undefined) {
    if (typeof isPaused !== 'boolean') throw badWatchReq('is_paused must be a boolean.');
    cleanIsPaused = isPaused;
  }

  const cleanAddTag = addTag !== undefined ? normalizeWatchlistTag(addTag) : '';
  if (addTag !== undefined && !cleanAddTag) {
    throw badWatchReq('Valid #tag is required (letters, numbers, hyphen, or underscore).');
  }
  const cleanRemoveTag = removeTag !== undefined ? normalizeWatchlistTag(removeTag) : '';
  if (removeTag !== undefined && !cleanRemoveTag) {
    throw badWatchReq('Valid #tag is required.');
  }
  if (notes !== undefined && notes !== null && typeof notes !== 'string') {
    throw badWatchReq('notes must be a string.');
  }
  const hasExplicitNotes = notes !== undefined;
  if (cleanMode === null && cleanIsPaused === null && !cleanAddTag && !cleanRemoveTag && !hasExplicitNotes) {
    throw badWatchReq('At least one bulk update field (sweep_mode, is_paused, add_tag, remove_tag, or notes) is required.');
  }

  const updatedRows = await runInTx(sql, async (tx) => {
    const existingRows = await tx`
      SELECT id, workspace_id, entity_type, entity_key, sweep_mode, is_paused, notes,
             added_from_folder_id, last_swept_at, next_sweep_at, created_at, updated_at
      FROM workspace_watchlist
      WHERE workspace_id = ${wid}
        AND id = ANY(${cleanIds}::bigint[])
      ORDER BY id ASC;
    `;
    const list = Array.isArray(existingRows) ? existingRows : [];
    if (list.length === 0) return [];
    const prevById = new Map();
    const updates = [];
    for (const row of list) {
      const rowId = Number(row.id);
      const isCreator = String(row.entity_type || '').toLowerCase() === 'creator';
      const nextMode = isCreator && cleanMode !== null ? cleanMode : row.sweep_mode;
      const nextPaused = cleanIsPaused !== null ? cleanIsPaused : Boolean(row.is_paused);
      let nextNotes = hasExplicitNotes ? (notes === null ? '' : notes.trim().slice(0, 1000)) : String(row.notes || '');
      if (cleanAddTag) nextNotes = appendHashtagToNotes(nextNotes, cleanAddTag);
      if (cleanRemoveTag) nextNotes = removeHashtagFromNotes(nextNotes, cleanRemoveTag);
      prevById.set(rowId, { row, nextMode });
      updates.push({ id: rowId, sweep_mode: nextMode, is_paused: nextPaused, notes: nextNotes });
    }
    updates.sort((a, b) => a.id - b.id);

    const savedRows = await tx`
      UPDATE workspace_watchlist ww
      SET sweep_mode = u.sweep_mode, is_paused = u.is_paused, notes = u.notes, updated_at = NOW()
      FROM jsonb_to_recordset(${jsonbParam(tx, updates)}) AS u(
        id bigint, sweep_mode text, is_paused boolean, notes text
      )
      WHERE ww.id = u.id AND ww.workspace_id = ${wid}
      RETURNING ww.*;
    `;
    const sortedSaved = (Array.isArray(savedRows) ? [...savedRows] : []).sort((a, b) => Number(a.id) - Number(b.id));
    const results = [];
    for (const saved of sortedSaved) {
      const prev = prevById.get(Number(saved.id));
      const row = prev?.row || saved;
      const nextMode = prev?.nextMode ?? saved.sweep_mode;
      const formatted = formatWatchlistMutationRow(saved, wid, nextMode || 'metrics_only');
      const transitioned = Boolean(
        formatted &&
        formatted.entity_type === 'creator' &&
        formatted.sweep_mode === 'full_sweep' &&
        !formatted.is_paused &&
        ((cleanMode !== null && row.sweep_mode !== 'full_sweep') || (cleanIsPaused === false && Boolean(row.is_paused) === true))
      );
      results.push(attachDispatchTransitionFlag(formatted, transitioned));
    }
    return results;
  });

  return { updated_count: updatedRows.length, items: updatedRows };
}

export async function removeWatchlistItemsBulk(sql, { workspaceId = DEFAULT_WORKSPACE_ID, ids } = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const cleanIds = parseBulkWatchlistIds(ids);

  const deletedRows = await runInTx(sql, async (tx) => {
    const rows = await tx`
      DELETE FROM workspace_watchlist
      WHERE workspace_id = ${wid}
        AND id = ANY(${cleanIds}::bigint[])
      RETURNING *;
    `;
    const list = Array.isArray(rows) ? rows : [];
    const creatorUsernames = Array.from(new Set(
      list
        .filter((r) => String(r?.entity_type || '').toLowerCase() === 'creator')
        .map((r) => String(r?.entity_key || '').replace(/^@+/, '').trim().toLowerCase())
        .filter(Boolean)
    )).sort((a, b) => a.localeCompare(b));
    if (creatorUsernames.length > 0) {
      const cpRows = await tx`
        SELECT id FROM competitor_profiles
        WHERE username = ANY(${creatorUsernames}::text[])
        ORDER BY id ASC;
      `;
      const compIds = (Array.isArray(cpRows) ? cpRows : [])
        .map((r) => Number(r.id))
        .filter((id) => Number.isInteger(id) && id > 0);
      if (compIds.length > 0) {
        await reapOrphanedCreatorsAfterUnlink(tx, compIds, wid);
      }
    }

    const pinIds = Array.from(new Set(
      list
        .filter((r) => String(r?.entity_type || '').toLowerCase() === 'pin')
        .map((r) => String(r?.entity_key || '').trim())
        .filter(Boolean)
    )).sort((a, b) => a.localeCompare(b));
    if (pinIds.length > 0) {
      await tx`
        SELECT pin_id FROM cluster_seeds
        WHERE pin_id = ANY(${pinIds}::text[])
        ORDER BY pin_id ASC
        FOR UPDATE;
      `;
      await tx`
        DELETE FROM cluster_seeds cs
        WHERE cs.pin_id = ANY(${pinIds}::text[])
          AND NOT ${clusterSeedHasAnyOwnerSql(tx, 'cs')};
      `;
    }
    return list;
  });

  return {
    removed: deletedRows.length > 0,
    removed_count: deletedRows.length,
    removed_ids: deletedRows.map((r) => Number(r.id)),
    items: deletedRows.map((r) => ({ id: Number(r.id), entity_type: r.entity_type, entity_key: r.entity_key }))
  };
}

export function normalizeBulkUpdatePayload(body = {}) {
  const bulkAction = String(body?.bulk_action || body?.action || '').trim().toLowerCase();
  let sweepMode = body?.sweep_mode !== undefined ? body.sweep_mode : body?.creator_tracking_mode;
  let isPaused = body?.is_paused;
  let addTag = body?.add_tag;
  let removeTag = body?.remove_tag;
  if (bulkAction === 'pause') isPaused = true;
  else if (bulkAction === 'resume') isPaused = false;
  else if (bulkAction === 'add_tag' && addTag === undefined) addTag = body?.tag;
  else if (bulkAction === 'remove_tag' && removeTag === undefined) removeTag = body?.tag;
  else if (bulkAction === 'set_mode' && sweepMode === undefined) sweepMode = body?.mode;
  return { bulkAction, sweepMode, isPaused, addTag, removeTag, notes: body?.notes };
}

export async function ensureWatchlistCompetitorProfileRow(sql, username, { clearPulseOnly = false } = {}) {
  const cleanUsername = normalizePinterestUsername(username);
  if (!cleanUsername) throw badWatchReq('Invalid Pinterest creator handle.', 400);
  if (clearPulseOnly) {
    const rows = await sql`
      INSERT INTO competitor_profiles (username, display_name, updated_at)
      VALUES (${cleanUsername}, ${cleanUsername}, NOW())
      ON CONFLICT (username) DO UPDATE SET
        metadata = (CASE WHEN jsonb_typeof(competitor_profiles.metadata) = 'object' THEN competitor_profiles.metadata ELSE '{}'::jsonb END) - 'profile_pulse_only',
        updated_at = NOW()
      RETURNING id, username;
    `;
    return Number(rows?.[0]?.id) || cleanUsername;
  }
  const rows = await sql`
    INSERT INTO competitor_profiles (username, display_name, updated_at)
    VALUES (${cleanUsername}, ${cleanUsername}, NOW())
    ON CONFLICT (username) DO UPDATE SET updated_at = NOW()
    RETURNING id, username;
  `;
  return Number(rows?.[0]?.id) || cleanUsername;
}
