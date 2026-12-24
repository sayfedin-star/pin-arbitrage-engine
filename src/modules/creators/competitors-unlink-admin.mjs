/**
 * src/modules/creators/competitors-unlink-admin.mjs
 *
 * Workspace-scoped competitor unlink & atomic deletion helpers extracted from
 * `competitors-seeds-and-admin.mjs` (re-exported via `deleteCompetitor`).
 */

import { runInTx } from '../../db/client.mjs';
import { escapeSqlWildcards } from '../../utils.mjs';
import { normalizePinterestUsername } from '../../domain/normalizers.mjs';
import { pruneOrphanCandidateGraphNodes } from '../related-pins/graph-writer.mjs';
import {
  dismissCreatorInFolder,
  dismissCreatorInWorkspace,
  lockCreatorDismissalTx
} from '../workspaces/creator-dismissals-sql.mjs';
import {
  parseStrictPositiveInt,
  reapOrphanedCreatorsAfterUnlink
} from '../workspaces/entity-lifecycle.mjs';

async function checkRemainingWorkspaceMembershipTx(tx, { wid, targetId, targetUsername }) {
  const [rem] = await tx`
    SELECT
      EXISTS (
        SELECT 1 FROM folder_competitor_items fci
        WHERE fci.workspace_id = ${wid} AND fci.competitor_id = ${targetId} AND fci.is_active = TRUE
      ) AS has_active_folder,
      EXISTS (
        SELECT 1 FROM workspace_watchlist ww
        WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'creator'
          AND (${targetUsername}::text <> '' AND ww.entity_key = ${targetUsername})
      ) AS has_watchlist;
  `;
  return {
    hasActiveFolder: Boolean(rem?.has_active_folder),
    hasWatchlist: Boolean(rem?.has_watchlist)
  };
}

async function unlinkCompetitorLinksTx(tx, { targetId, targetUsername, wid, removeFromWatchlist = false }) {
  let removedWatchlist = false;
  if (removeFromWatchlist && targetUsername) {
    const boardPrefixPattern = `${escapeSqlWildcards(targetUsername)}/%`;
    const wlDeleted = wid !== null
      ? await tx`
          DELETE FROM workspace_watchlist
          WHERE workspace_id = ${wid}
            AND (
              (entity_type = 'creator' AND entity_key = ${targetUsername})
              OR (entity_type = 'board' AND (
                entity_key LIKE ${boardPrefixPattern} ESCAPE '\\'
                OR (${targetId}::int IS NOT NULL AND entity_key IN (
                  SELECT cb.board_id FROM competitor_boards cb WHERE cb.competitor_id = ${targetId}
                ))
              ))
            )
          RETURNING id;
        `
      : await tx`
          DELETE FROM workspace_watchlist
          WHERE (entity_type = 'creator' AND entity_key = ${targetUsername})
             OR (entity_type = 'board' AND (
               entity_key LIKE ${boardPrefixPattern} ESCAPE '\\'
               OR (${targetId}::int IS NOT NULL AND entity_key IN (
                 SELECT cb.board_id FROM competitor_boards cb WHERE cb.competitor_id = ${targetId}
               ))
             ))
          RETURNING id;
        `;
    removedWatchlist = Array.isArray(wlDeleted) ? wlDeleted.length > 0 : true;
  }

  let deactivatedFolderIds = [];
  let remainingWatchlist = false;
  if (targetId) {
    if (wid !== null) {
      const deactivatedRows = await tx`
        UPDATE folder_competitor_items fci
        SET is_active = FALSE
        FROM keyword_folders kf
        WHERE fci.folder_id = kf.id AND kf.workspace_id = ${wid} AND fci.competitor_id = ${targetId}
          AND fci.is_active = TRUE
        RETURNING fci.folder_id;
      `;
      deactivatedFolderIds = Array.from(new Set(
        (Array.isArray(deactivatedRows) ? deactivatedRows : [])
          .map((r) => parseStrictPositiveInt(r?.folder_id))
          .filter((id) => id !== null)
      )).sort((a, b) => a - b);
      const rem = await checkRemainingWorkspaceMembershipTx(tx, { wid, targetId, targetUsername: targetUsername || '' });
      remainingWatchlist = rem.hasWatchlist;
      if (!rem.hasWatchlist) {
        await tx`
          UPDATE workspace_creator_tracked_pins
          SET is_active = FALSE, updated_at = NOW()
          WHERE workspace_id = ${wid} AND competitor_id = ${targetId} AND is_active = TRUE;
        `;
      }
    } else if (removeFromWatchlist) {
      await tx`DELETE FROM competitor_board_pins WHERE competitor_id = ${targetId};`;
      await tx`DELETE FROM competitor_boards WHERE competitor_id = ${targetId};`;
      await tx`DELETE FROM competitor_history_snapshots WHERE competitor_id = ${targetId};`;
      await tx`DELETE FROM workspace_creator_tracked_pins WHERE competitor_id = ${targetId};`;
      await tx`DELETE FROM folder_competitor_items WHERE competitor_id = ${targetId};`;
    } else {
      await tx`DELETE FROM workspace_creator_tracked_pins WHERE competitor_id = ${targetId};`;
      await tx`DELETE FROM folder_competitor_items WHERE competitor_id = ${targetId};`;
    }
    const deletedSeeds = wid !== null
      ? await tx`DELETE FROM competitor_seed_pins WHERE workspace_id = ${wid} AND competitor_id = ${targetId} RETURNING pin_id;`
      : await tx`DELETE FROM competitor_seed_pins WHERE competitor_id = ${targetId} RETURNING pin_id;`;
    if (Array.isArray(deletedSeeds) && deletedSeeds.length > 0) {
      await pruneOrphanCandidateGraphNodes(tx, deletedSeeds.map((r) => r.pin_id));
    }
  } else if (wid !== null && !removeFromWatchlist && targetUsername) {
    const [wlCheck] = await tx`
      SELECT EXISTS (
        SELECT 1 FROM workspace_watchlist ww
        WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'creator' AND ww.entity_key = ${targetUsername}
      ) AS has_watchlist;
    `;
    remainingWatchlist = Boolean(wlCheck?.has_watchlist);
  }
  return { removedWatchlist, deactivatedFolderIds, remainingWatchlist };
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
  const removeFromWatchlist = options?.removeFromWatchlist === true || options?.remove_from_watchlist === true;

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
  let removedFromWatchlist = false;

  await runInTx(sql, async (tx) => {
    let targetProfile = null;
    if (!isNaN(numId) && numId > 0) {
      const [row] = await tx`SELECT id, username FROM competitor_profiles WHERE id = ${numId} LIMIT 1;`;
      targetProfile = row || { id: numId, username: targetUsername };
    } else if (cleanUser) {
      const [row] = await tx`SELECT id, username FROM competitor_profiles WHERE username = ${cleanUser} LIMIT 1;`;
      targetProfile = row || { id: targetId, username: cleanUser };
    }

    targetId = targetProfile?.id ? Number(targetProfile.id) : targetId;
    targetUsername = cleanUser || (targetProfile?.username ? normalizePinterestUsername(targetProfile.username) : targetUsername);

    if (wid !== null && targetUsername) {
      await lockCreatorDismissalTx(tx, wid, targetUsername);
    }

    if (wid !== null && fid !== null) {
      if (targetId) {
        await tx`
          UPDATE folder_competitor_items
          SET is_active = FALSE
          WHERE folder_id = ${fid} AND workspace_id = ${wid} AND competitor_id = ${targetId}
            AND is_active = TRUE;
        `;
        await tx`UPDATE keyword_folders SET updated_at = NOW() WHERE id = ${fid} AND workspace_id = ${wid};`;
        if (removeFromWatchlist && targetUsername) {
          const wlDel = await tx`
            DELETE FROM workspace_watchlist
            WHERE workspace_id = ${wid} AND entity_type = 'creator' AND entity_key = ${targetUsername}
            RETURNING id;
          `;
          removedFromWatchlist = Array.isArray(wlDel) && wlDel.length > 0;
        }
        if (targetUsername) await dismissCreatorInFolder(tx, wid, fid, targetUsername);
        const rem = await checkRemainingWorkspaceMembershipTx(tx, { wid, targetId, targetUsername: targetUsername || '' });
        if (!rem.hasActiveFolder && !rem.hasWatchlist) {
          await tx`
            UPDATE workspace_creator_tracked_pins
            SET is_active = FALSE, updated_at = NOW()
            WHERE workspace_id = ${wid} AND competitor_id = ${targetId} AND is_active = TRUE;
          `;
        }
        const reaped = await reapOrphanedCreatorsAfterUnlink(tx, [targetId], wid);
        purged = reaped.includes(targetId);
      } else if (targetUsername) {
        await dismissCreatorInFolder(tx, wid, fid, targetUsername);
      }
      return;
    }

    const unlinkRes = await unlinkCompetitorLinksTx(tx, { targetId, targetUsername, wid, removeFromWatchlist });
    removedFromWatchlist = Boolean(removeFromWatchlist && unlinkRes?.removedWatchlist);

    if (wid !== null) {
      if (targetUsername) {
        if (!removeFromWatchlist && unlinkRes?.remainingWatchlist) {
          for (const deactivatedFid of (unlinkRes.deactivatedFolderIds || [])) {
            await dismissCreatorInFolder(tx, wid, deactivatedFid, targetUsername);
          }
        } else {
          await dismissCreatorInWorkspace(tx, wid, targetUsername);
        }
      }
      if (targetId) {
        const reaped = await reapOrphanedCreatorsAfterUnlink(tx, [targetId], wid);
        purged = reaped.includes(targetId);
      }
    } else if (removeFromWatchlist) {
      purged = true;
      if (targetUsername) await tx`DELETE FROM competitor_profiles WHERE username = ${targetUsername};`;
      if (targetId) await tx`DELETE FROM competitor_profiles WHERE id = ${targetId};`;
      await tx`DELETE FROM competitor_profiles WHERE username IS NULL OR username = '';`;
    } else {
      const notWatchlistedSql = tx`NOT EXISTS (
        SELECT 1 FROM workspace_watchlist ww
        WHERE (ww.entity_type = 'creator' AND ww.entity_key = cp.username)
           OR (ww.entity_type = 'board' AND (
             ww.entity_key LIKE cp.username || '/%'
             OR EXISTS (
               SELECT 1 FROM competitor_boards cb_ww
               WHERE cb_ww.competitor_id = cp.id AND ww.entity_key = LOWER(cb_ww.board_id)
             )
           ))
      )`;
      const deletedProfiles = targetId
        ? await tx`
            DELETE FROM competitor_profiles cp
            WHERE cp.id = ${targetId}
              AND ${notWatchlistedSql}
            RETURNING cp.id;
          `
        : (targetUsername
          ? await tx`
              DELETE FROM competitor_profiles cp
              WHERE cp.username = ${targetUsername}
                AND ${notWatchlistedSql}
              RETURNING cp.id;
            `
          : []);
      purged = Array.isArray(deletedProfiles) && deletedProfiles.length > 0;
    }
  });

  return {
    ok: true,
    deleted: targetUsername || targetId,
    purged,
    unlinked_only: !purged,
    removed_from_watchlist: removedFromWatchlist,
    ...(fid !== null ? { unlinked_folder_id: fid } : {})
  };
}
