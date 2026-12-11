/**
 * src/modules/creators/competitors-unlink-admin.mjs
 *
 * Workspace-scoped competitor unlink & atomic deletion helpers extracted from
 * `competitors-seeds-and-admin.mjs` (re-exported via `deleteCompetitor`).
 */

import { runInTx } from '../../db/client.mjs';
import { normalizePinterestUsername } from '../../domain/normalizers.mjs';
import { pruneOrphanCandidateGraphNodes } from '../related-pins/graph-writer.mjs';
import {
  parseStrictPositiveInt,
  reapOrphanedCreatorsAfterUnlink
} from '../workspaces/entity-lifecycle.mjs';

async function unlinkCompetitorLinksTx(tx, { targetId, targetUsername, wid }) {
  if (targetId) {
    if (wid !== null) {
      await tx`
        DELETE FROM folder_competitor_items fci
        USING keyword_folders kf
        WHERE fci.folder_id = kf.id AND kf.workspace_id = ${wid} AND fci.competitor_id = ${targetId};
      `;
      await tx`DELETE FROM workspace_creator_tracked_pins WHERE workspace_id = ${wid} AND competitor_id = ${targetId};`;
    } else {
      await tx`DELETE FROM competitor_board_pins WHERE competitor_id = ${targetId};`;
      await tx`DELETE FROM competitor_boards WHERE competitor_id = ${targetId};`;
      await tx`DELETE FROM competitor_history_snapshots WHERE competitor_id = ${targetId};`;
      await tx`DELETE FROM workspace_creator_tracked_pins WHERE competitor_id = ${targetId};`;
      await tx`DELETE FROM folder_competitor_items WHERE competitor_id = ${targetId};`;
    }
    const deletedSeeds = wid !== null
      ? await tx`DELETE FROM competitor_seed_pins WHERE workspace_id = ${wid} AND competitor_id = ${targetId} RETURNING pin_id;`
      : await tx`DELETE FROM competitor_seed_pins WHERE competitor_id = ${targetId} RETURNING pin_id;`;
    if (Array.isArray(deletedSeeds) && deletedSeeds.length > 0) {
      await pruneOrphanCandidateGraphNodes(tx, deletedSeeds.map((r) => r.pin_id));
    }
  }
  if (targetUsername) {
    if (wid !== null) {
      await tx`DELETE FROM workspace_watchlist WHERE workspace_id = ${wid} AND entity_type = 'creator' AND LOWER(entity_key) = ${targetUsername};`;
    } else {
      await tx`DELETE FROM workspace_watchlist WHERE entity_type = 'creator' AND LOWER(entity_key) = ${targetUsername};`;
    }
  }
}

/**
 * Delete a competitor profile (workspace-scoped atomic unlink + in-tx orphan reap when
 * `options.workspaceId` is provided; global purge only when invoked internally without `workspaceId`).
 */
export async function deleteCompetitorWithGuard(sql, idOrUsername, options = {}, { assertCompetitorInWorkspaceFn = null } = {}) {
  if (!sql) throw new Error('Database client is required');
  const raw = String(idOrUsername ?? '').trim().replace(/^serp_/i, '');
  const isNumeric = /^\d+$/.test(raw);
  const numId = isNumeric ? parseInt(raw, 10) : NaN;
  const cleanUser = !isNumeric ? normalizePinterestUsername(raw) : '';
  const rawWid = options?.workspaceId ?? options?.workspace_id ?? null;
  const wid = Number.isInteger(Number(rawWid)) && Number(rawWid) > 0 ? Number(rawWid) : null;
  const rawFid = options?.folderId ?? options?.folder_id ?? null;
  const fid = parseStrictPositiveInt(rawFid);

  let ownership = null;
  if (wid !== null) {
    if (typeof assertCompetitorInWorkspaceFn !== 'function') {
      throw new Error('assertCompetitorInWorkspaceFn is required for workspace-scoped deleteCompetitor');
    }
    ownership = await assertCompetitorInWorkspaceFn(sql, idOrUsername, wid);
  }
  let targetUsername = ownership?.username || cleanUser;
  let targetId = ownership?.id || ((!isNaN(numId) && numId > 0) ? numId : null);
  let purged = false;

  await runInTx(sql, async (tx) => {
    let targetProfile = null;
    if (!isNaN(numId) && numId > 0) {
      const [row] = await tx`SELECT id, username FROM competitor_profiles WHERE id = ${numId} LIMIT 1;`;
      targetProfile = row || { id: numId, username: targetUsername };
    } else if (cleanUser) {
      const [row] = await tx`SELECT id, username FROM competitor_profiles WHERE LOWER(username) = ${cleanUser} LIMIT 1;`;
      targetProfile = row || { id: targetId, username: cleanUser };
    }

    targetId = targetProfile?.id ? Number(targetProfile.id) : targetId;
    targetUsername = cleanUser || (targetProfile?.username ? normalizePinterestUsername(targetProfile.username) : targetUsername);

    if (wid !== null && fid !== null) {
      if (targetId) {
        await tx`
          DELETE FROM folder_competitor_items
          WHERE folder_id = ${fid} AND workspace_id = ${wid} AND competitor_id = ${targetId};
        `;
        await tx`UPDATE keyword_folders SET updated_at = NOW() WHERE id = ${fid} AND workspace_id = ${wid};`;
        const reaped = await reapOrphanedCreatorsAfterUnlink(tx, [targetId], wid);
        purged = reaped.includes(targetId);
      }
      return;
    }

    await unlinkCompetitorLinksTx(tx, { targetId, targetUsername, wid });

    if (wid !== null) {
      if (targetId) {
        const reaped = await reapOrphanedCreatorsAfterUnlink(tx, [targetId], wid);
        purged = reaped.includes(targetId);
      }
    } else {
      purged = true;
      if (targetUsername) await tx`DELETE FROM competitor_profiles WHERE LOWER(username) = ${targetUsername};`;
      if (targetId) await tx`DELETE FROM competitor_profiles WHERE id = ${targetId};`;
      await tx`DELETE FROM competitor_profiles WHERE username IS NULL OR TRIM(username) = '';`;
    }
  });

  return {
    ok: true,
    deleted: targetUsername || targetId,
    purged,
    unlinked_only: !purged,
    ...(fid !== null ? { unlinked_folder_id: fid } : {})
  };
}
