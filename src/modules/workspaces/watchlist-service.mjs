/**
 * Unified Workspace Watchlist Service (`src/modules/workspaces/watchlist-service.mjs`)
 *
 * Layer-4 service:
 * - Strictly tenant-isolated `workspace_watchlist` (`creator`, `domain`, `pin`)
 * - Uses canonical `sweep_mode` (`metrics_only` | `full_sweep`), `is_paused`, `last_swept_at`, `next_sweep_at`
 * - Tracks state transitions accurately so notes-only PATCH edits never trigger spurious GHA dispatches (`F-16`)
 * - Zero cross-tenant mutations on `competitor_profiles`
 */

import { runInTx } from '../../db/client.mjs';
import { normalizeExternalDomain } from '../../domain/pin-intelligence.mjs';
import {
  decodeHtmlEntities,
  isValidCreatorHandle,
  normalizePinterestUsername
} from '../../domain/normalizers.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  VALID_WATCHLIST_TYPES,
  parsePositiveWorkspaceId,
  normalizeWatchlistSweepMode
} from './context.mjs';
import { reapOrphanedCreatorsAfterUnlink } from './entity-lifecycle.mjs';
import { clusterSeedHasAnyOwnerSql } from './seed-ownership-sql.mjs';
import {
  assertPinAdmissibleInWorkspace,
  assertDomainAdmissibleInWorkspace
} from './pin-admission-sql.mjs';
import { lookupCreatorNonBusinessCacheBatch } from '../fanout/creator-metrics-due-sql.mjs';
import { formatWatchlistMutationRow } from './watchlist-formatter.mjs';

export { listWatchlist } from './watchlist-queries.mjs';

const badWatchReq = (msg, status = 400) => Object.assign(new Error(msg), { status, statusCode: status });

function attachDispatchTransitionFlag(formattedRow, shouldDispatch) {
  if (formattedRow && typeof formattedRow === 'object') {
    Object.defineProperty(formattedRow, 'should_dispatch_full_sweep', {
      value: Boolean(shouldDispatch),
      enumerable: false,
      configurable: true
    });
  }
  return formattedRow;
}

export function normalizeWatchlistEntityKey(entityType, rawKey) {
  if (typeof entityType !== 'string' || (typeof rawKey !== 'string' && typeof rawKey !== 'number')) return '';
  const type = entityType.trim().toLowerCase();
  const raw = String(rawKey).trim();
  if (!raw) return '';
  if (type === 'creator') {
    const u = normalizePinterestUsername(raw);
    return u && isValidCreatorHandle(u) ? u : '';
  }
  if (type === 'domain') {
    if (/[\s[\]{}<>"']/.test(raw)) return '';
    return normalizeExternalDomain(raw) || '';
  }
  if (type === 'pin') {
    if (/^[0-9]{10,30}$/.test(raw)) return raw;
    const urlMatch = raw.match(/(?:^|\/)pin\/([0-9]{10,30})(?:\/|\?|#|$)/i);
    return urlMatch ? urlMatch[1] : '';
  }
  return '';
}

export async function upsertWatchlistItem(sql, {
  workspaceId = DEFAULT_WORKSPACE_ID,
  entityType,
  entityKey,
  sweepMode,
  creatorTrackingMode,
  isPaused,
  notes = '',
  addedFromFolderId = null
} = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const cleanType = typeof entityType === 'string' ? entityType.trim().toLowerCase() : '';
  if (!VALID_WATCHLIST_TYPES.includes(cleanType)) {
    throw badWatchReq(`Invalid entity_type. Allowed values: ${VALID_WATCHLIST_TYPES.join(', ')}`);
  }

  const cleanKey = normalizeWatchlistEntityKey(cleanType, entityKey);
  if (!cleanKey) throw badWatchReq(`Invalid entity_key for ${cleanType}.`);

  if (cleanType === 'pin') {
    await assertPinAdmissibleInWorkspace(sql, cleanKey, wid, { throwOnMissing: true });
  } else if (cleanType === 'domain') {
    await assertDomainAdmissibleInWorkspace(sql, cleanKey, wid);
  } else if (cleanType === 'creator') {
    const nonBizMap = await lookupCreatorNonBusinessCacheBatch(sql, [cleanKey]);
    const cached = nonBizMap.get(cleanKey);
    if (cached) {
      const cls = String(cached.classification || '').trim().toLowerCase();
      if (cls === 'personal' || cached.is_personal_account === true) {
        throw Object.assign(
          new Error(`@${cleanKey} is a Pinterest Personal Account lacking business reach metrics and cannot be watchlisted.`),
          { status: 422, statusCode: 422, code: 'PERSONAL_ACCOUNT_NOT_ELIGIBLE' }
        );
      }
      if (cls === 'dead_shell' || cls === 'not_found') {
        const status = cls === 'not_found' ? 404 : 422;
        throw Object.assign(
          new Error(`@${cleanKey} is not an active Pinterest business account (${cls}) and cannot be watchlisted.`),
          { status, statusCode: status, code: cls === 'not_found' ? 'CREATOR_NOT_FOUND' : 'CREATOR_NOT_ELIGIBLE' }
        );
      }
    }
  }

  const rawMode = sweepMode !== undefined ? sweepMode : creatorTrackingMode;
  const cleanMode = normalizeWatchlistSweepMode(rawMode);
  const hasExplicitPaused = typeof isPaused === 'boolean';
  const cleanIsPaused = hasExplicitPaused ? isPaused : false;
  if (notes !== undefined && notes !== null && typeof notes !== 'string') throw badWatchReq('notes must be a string.');
  const cleanNotes = typeof notes === 'string' ? notes.trim().slice(0, 1000) : '';
  const parsedFolderId = (typeof addedFromFolderId === 'number' || typeof addedFromFolderId === 'string') ? Number(addedFromFolderId) : NaN;
  const cleanFolderId = Number.isInteger(parsedFolderId) && parsedFolderId > 0 ? parsedFolderId : null;

  const { existing, item } = await runInTx(sql, async (tx) => {
    const existingRows = await tx`
      SELECT id, sweep_mode, is_paused
      FROM workspace_watchlist
      WHERE workspace_id = ${wid}
        AND entity_type = ${cleanType}
        AND entity_key = ${cleanKey}
      LIMIT 1;
    `;
    const prev = Array.isArray(existingRows) ? existingRows[0] : null;

    const [upserted] = await tx`
      INSERT INTO workspace_watchlist (
        workspace_id, entity_type, entity_key,
        sweep_mode, is_paused, notes, added_from_folder_id, created_at, updated_at
      ) VALUES (
        ${wid}, ${cleanType}, ${cleanKey},
        ${cleanMode}, ${cleanIsPaused}, ${cleanNotes}, ${cleanFolderId}, NOW(), NOW()
      )
      ON CONFLICT (workspace_id, entity_type, entity_key) DO UPDATE SET
        sweep_mode = CASE
          WHEN workspace_watchlist.entity_type = 'creator' AND workspace_watchlist.sweep_mode = 'full_sweep'
            THEN 'full_sweep'
          ELSE EXCLUDED.sweep_mode
        END,
        is_paused = CASE WHEN ${hasExplicitPaused} THEN EXCLUDED.is_paused ELSE workspace_watchlist.is_paused END,
        notes = CASE WHEN EXCLUDED.notes <> '' THEN EXCLUDED.notes ELSE workspace_watchlist.notes END,
        added_from_folder_id = COALESCE(EXCLUDED.added_from_folder_id, workspace_watchlist.added_from_folder_id),
        updated_at = NOW()
      RETURNING *;
    `;

    if (cleanType === 'creator') {
      await tx`
        INSERT INTO competitor_profiles (username, display_name, updated_at)
        VALUES (${cleanKey}, ${cleanKey}, NOW())
        ON CONFLICT (username) DO NOTHING;
      `;
    }

    return { existing: prev, item: upserted };
  });

  const effectiveSweepMode = (existing && cleanType === 'creator' && existing.sweep_mode === 'full_sweep')
    ? 'full_sweep'
    : (item?.sweep_mode || cleanMode);
  const formatted = formatWatchlistMutationRow(item, wid, effectiveSweepMode);
  const becameActiveFullSweep = Boolean(
    formatted &&
    formatted.entity_type === 'creator' &&
    formatted.sweep_mode === 'full_sweep' &&
    !formatted.is_paused &&
    (!existing || existing.sweep_mode !== 'full_sweep' || existing.is_paused === true)
  );
  return attachDispatchTransitionFlag(formatted, becameActiveFullSweep);
}

export async function updateWatchlistItem(sql, {
  workspaceId = DEFAULT_WORKSPACE_ID,
  id,
  sweepMode,
  creatorTrackingMode,
  isPaused,
  notes,
  addedFromFolderId
} = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const itemId = (typeof id === 'number' || typeof id === 'string') ? Number(id) : NaN;
  if (!Number.isInteger(itemId) || itemId <= 0) throw badWatchReq('Invalid watchlist item ID.');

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

  if (notes !== undefined && notes !== null && typeof notes !== 'string') throw badWatchReq('notes must be a string.');
  const cleanNotes = notes !== undefined ? (notes === null ? '' : notes.trim().slice(0, 1000)) : null;
  const clearFolderRef = addedFromFolderId === null;

  const [updated] = await sql`
    WITH prior AS (
      SELECT id, sweep_mode AS prev_sweep_mode, is_paused AS prev_is_paused
      FROM workspace_watchlist
      WHERE id = ${itemId}
        AND workspace_id = ${wid}
    )
    UPDATE workspace_watchlist w
    SET
      sweep_mode = COALESCE(${cleanMode}, w.sweep_mode),
      is_paused = COALESCE(${cleanIsPaused}, w.is_paused),
      notes = COALESCE(${cleanNotes}, w.notes),
      added_from_folder_id = CASE WHEN ${clearFolderRef} THEN NULL ELSE w.added_from_folder_id END,
      updated_at = NOW()
    FROM prior
    WHERE w.id = prior.id
      AND w.workspace_id = ${wid}
    RETURNING w.*, prior.prev_sweep_mode, prior.prev_is_paused;
  `;

  if (!updated) {
    const err = new Error(`Watchlist item #${itemId} not found in active workspace.`);
    err.status = 404;
    throw err;
  }

  const prevMode = updated.prev_sweep_mode ?? null;
  const prevPaused = Boolean(updated.prev_is_paused);
  const formatted = formatWatchlistMutationRow(updated, wid, cleanMode || 'metrics_only');
  const transitionedToActiveFullSweep = Boolean(
    formatted &&
    formatted.entity_type === 'creator' &&
    formatted.sweep_mode === 'full_sweep' &&
    !formatted.is_paused &&
    (
      (cleanMode !== null && prevMode !== 'full_sweep') ||
      (cleanIsPaused === false && prevPaused === true)
    )
  );
  return attachDispatchTransitionFlag(formatted, transitionedToActiveFullSweep);
}

async function reapOrphanedPinClusterSeedTx(tx, pinId) {
  const cleanPinId = String(pinId || '').trim();
  if (!cleanPinId) return;
  await tx`
    SELECT pin_id
    FROM cluster_seeds
    WHERE pin_id = ${cleanPinId}
    FOR UPDATE;
  `;
  await tx`
    DELETE FROM cluster_seeds cs
    WHERE cs.pin_id = ${cleanPinId}
      AND NOT ${clusterSeedHasAnyOwnerSql(tx, 'cs')};
  `;
}

async function reapDeletedWatchlistEntityTx(tx, deletedRow, wid) {
  if (!deletedRow) return;
  const deletedType = String(deletedRow.entity_type || '').toLowerCase();
  if (deletedType === 'creator') {
    const [cp] = await tx`SELECT id FROM competitor_profiles WHERE LOWER(username) = LOWER(${deletedRow.entity_key}) LIMIT 1;`;
    if (cp?.id) await reapOrphanedCreatorsAfterUnlink(tx, [Number(cp.id)], wid);
  } else if (deletedType === 'pin') {
    await reapOrphanedPinClusterSeedTx(tx, deletedRow.entity_key);
  }
}

export async function removeWatchlistItem(sql, { workspaceId = DEFAULT_WORKSPACE_ID, id } = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const itemId = Number(id);
  if (!Number.isInteger(itemId) || itemId <= 0) throw badWatchReq('Invalid watchlist item ID.', 400);

  const deleted = await runInTx(sql, async (tx) => {
    const [deletedRow] = await tx`
      DELETE FROM workspace_watchlist WHERE id = ${itemId} AND workspace_id = ${wid} RETURNING *;
    `;
    await reapDeletedWatchlistEntityTx(tx, deletedRow, wid);
    return deletedRow || null;
  });

  if (!deleted) throw badWatchReq(`Watchlist item #${itemId} not found in active workspace.`, 404);

  return {
    removed: true,
    id: Number(deleted.id),
    entity_type: deleted.entity_type,
    entity_key: deleted.entity_key,
    ...(typeof deleted.notes === 'string' ? { notes: decodeHtmlEntities(deleted.notes) } : {})
  };
}

export async function removeWatchlistItemByEntity(sql, { workspaceId = DEFAULT_WORKSPACE_ID, entityType, entityKey } = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const cleanType = typeof entityType === 'string' ? entityType.trim().toLowerCase() : '';
  if (!VALID_WATCHLIST_TYPES.includes(cleanType)) {
    throw badWatchReq(`Invalid entity_type. Allowed values: ${VALID_WATCHLIST_TYPES.join(', ')}`);
  }

  const cleanKey = normalizeWatchlistEntityKey(cleanType, entityKey);
  if (!cleanKey) throw badWatchReq(`Invalid entity_key for ${cleanType}.`);

  const deleted = await runInTx(sql, async (tx) => {
    const [deletedRow] = await tx`
      DELETE FROM workspace_watchlist
      WHERE workspace_id = ${wid} AND entity_type = ${cleanType} AND LOWER(entity_key) = LOWER(${cleanKey})
      RETURNING *;
    `;
    await reapDeletedWatchlistEntityTx(tx, deletedRow, wid);
    return deletedRow || null;
  });

  return {
    removed: Boolean(deleted),
    ...(deleted?.id ? { id: Number(deleted.id) } : {}),
    entity_type: cleanType,
    entity_key: cleanKey,
    ...(typeof deleted?.notes === 'string' ? { notes: decodeHtmlEntities(deleted.notes) } : {})
  };
}
