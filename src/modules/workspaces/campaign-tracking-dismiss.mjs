/**
 * Campaign Tracked Pin Removal & Dismiss Memory (`src/modules/workspaces/campaign-tracking-dismiss.mjs`)
 *
 * Extracted from `campaign-tracking-service.mjs` (re-exported via `removeCampaignTrackedPin`).
 */

import { runInTx, jsonbParam } from '../../db/client.mjs';
import { invalidateFolderCache, invalidateGlobalPulseCache, invalidateWorkspaceCaches } from '../../lib/cache-registry.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  VALID_TRACKING_SOURCES,
  parsePositiveWorkspaceId,
  resolveVerifiedFolder
} from './context.mjs';
import { buildFolderNewbornOwnershipSql } from '../newborn/provenance-sql-helpers.mjs';

/**
 * Atomically removes / dismisses a non-SERP tracked pin from a Campaign:
 * - Deactivates matching `campaign_tracked_pins` rows (`is_active = FALSE`) across matching campaign sources
 * - Persists permanent workspace-wide Dismiss Memory (`workspace_newborn_pins.stage = 'discarded'`)
 *   while strictly preserving `folder_id` and NEVER inserting into `workspace_watchlist`.
 */
export async function removeCampaignTrackedPin(sql, { folderId, workspaceId, pinId, sourceType = null, verifiedFolder = null } = {}) {
  await resolveVerifiedFolder(sql, folderId, workspaceId, verifiedFolder);
  const fid = Number(folderId);
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const cleanPinId = String(pinId || '').trim();
  const cleanSource = sourceType && VALID_TRACKING_SOURCES.includes(String(sourceType).toLowerCase())
    ? String(sourceType).toLowerCase()
    : null;
  const dismissedIso = new Date().toISOString();

  let deactivated = [];
  let discardedNewborn = 0;

  await runInTx(sql, async (tx) => {
    deactivated = await tx`
      UPDATE campaign_tracked_pins
      SET is_active = FALSE
      WHERE folder_id = ${fid}
        AND workspace_id = ${wid}
        AND pin_id = ${cleanPinId}
        AND is_active = TRUE
        AND (${cleanSource}::text IS NULL OR source_type = ${cleanSource})
      RETURNING pin_id, source_type;
    `;

    const dismissMeta = { dismissed_at: dismissedIso, dismissed_from_folder_id: fid };
    if (Array.isArray(deactivated) && deactivated.length > 0) {
      const nbDiscarded = await tx`
        INSERT INTO workspace_newborn_pins (
          workspace_id, pin_id, folder_id, stage, first_seen_at, last_seen_at, metadata, updated_at
        )
        SELECT ${wid}, ump.pin_id, ${fid}, 'discarded', NOW(), NOW(), ${jsonbParam(tx, dismissMeta)}, NOW()
        FROM universal_master_pins ump
        WHERE ump.pin_id = ${cleanPinId}
        ON CONFLICT (workspace_id, pin_id) DO UPDATE
          SET stage = 'discarded',
              folder_id = COALESCE(workspace_newborn_pins.folder_id, EXCLUDED.folder_id),
              metadata = COALESCE(workspace_newborn_pins.metadata, '{}'::jsonb) || EXCLUDED.metadata,
              updated_at = NOW()
        RETURNING pin_id;
      `;
      discardedNewborn += Array.isArray(nbDiscarded) ? nbDiscarded.length : 0;
    } else {
      const nbOwnSql = buildFolderNewbornOwnershipSql(tx, wid, fid);
      const nbUpdated = await tx`
        UPDATE workspace_newborn_pins wnp
        SET stage = 'discarded',
            folder_id = COALESCE(wnp.folder_id, ${fid}),
            metadata = COALESCE(wnp.metadata, '{}'::jsonb) || ${jsonbParam(tx, dismissMeta)},
            updated_at = NOW()
        WHERE wnp.workspace_id = ${wid}
          AND wnp.pin_id = ${cleanPinId}
          AND wnp.stage <> 'discarded'
          AND (${nbOwnSql})
        RETURNING wnp.pin_id;
      `;
      discardedNewborn += Array.isArray(nbUpdated) ? nbUpdated.length : 0;
    }
  });

  invalidateFolderCache(fid, wid);
  invalidateWorkspaceCaches(wid);
  await invalidateGlobalPulseCache(wid, fid).catch(() => {});
  const deactivatedRows = Array.isArray(deactivated) ? deactivated : [];
  const removedCount = deactivatedRows.length > 0 ? deactivatedRows.length : (discardedNewborn > 0 ? 1 : 0);
  return {
    removed: removedCount,
    deactivated_sources: deactivatedRows.map((r) => r.source_type).filter(Boolean),
    discarded_newborn: discardedNewborn > 0,
    pin_id: cleanPinId,
    preserved_folder_id: fid
  };
}
