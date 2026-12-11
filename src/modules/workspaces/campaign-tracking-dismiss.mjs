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
 * Atomically removes / dismisses a tracked pin from a single Campaign (`folderId`) WITHOUT
 * globally discarding `workspace_newborn_pins.stage`:
 * - Deactivates matching `campaign_tracked_pins` rows (`is_active = FALSE`) for `(workspace_id, folder_id, pin_id)`.
 * - Appends `folderId` into `workspace_newborn_pins.metadata.dismissed_folder_ids` JSONB array via
 *   `jsonbParam(tx, ...)` (OID-3802 binding, `0` raw `::jsonb` casts) while leaving `stage` untouched so
 *   the pin remains visible at the unscoped workspace level and in other campaigns.
 * - Never writes to `workspace_watchlist`.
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
  let folderDismissedCount = 0;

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

    const hasDeactivated = Array.isArray(deactivated) && deactivated.length > 0;
    const dismissMetaPatch = { dismissed_at: dismissedIso, dismissed_from_folder_id: fid };
    const fidArrParam = jsonbParam(tx, [fid]);
    const nbOwnSql = buildFolderNewbornOwnershipSql(tx, wid, fid, { includeDismissed: true });

    const nbUpdated = await tx`
      UPDATE workspace_newborn_pins wnp
      SET metadata = (
            CASE WHEN jsonb_typeof(wnp.metadata) = 'object' THEN wnp.metadata ELSE '{}'::jsonb END
          )
          || ${jsonbParam(tx, dismissMetaPatch)}
          || jsonb_build_object(
            'dismissed_folder_ids',
            CASE
              WHEN jsonb_typeof(wnp.metadata->'dismissed_folder_ids') = 'array'
                AND (wnp.metadata->'dismissed_folder_ids') @> ${fidArrParam}
              THEN wnp.metadata->'dismissed_folder_ids'
              WHEN jsonb_typeof(wnp.metadata->'dismissed_folder_ids') = 'array'
              THEN (wnp.metadata->'dismissed_folder_ids') || ${fidArrParam}
              ELSE ${fidArrParam}
            END
          ),
          updated_at = NOW()
      WHERE wnp.workspace_id = ${wid}
        AND wnp.pin_id = ${cleanPinId}
        AND (${hasDeactivated}::boolean = TRUE OR (${nbOwnSql}))
      RETURNING wnp.pin_id;
    `;
    folderDismissedCount += Array.isArray(nbUpdated) ? nbUpdated.length : 0;
  });

  invalidateFolderCache(fid, wid);
  invalidateWorkspaceCaches(wid);
  await invalidateGlobalPulseCache(wid, fid).catch(() => {});
  const deactivatedRows = Array.isArray(deactivated) ? deactivated : [];
  const removedCount = deactivatedRows.length > 0 ? deactivatedRows.length : (folderDismissedCount > 0 ? 1 : 0);
  return {
    removed: removedCount,
    deactivated_sources: deactivatedRows.map((r) => r.source_type).filter(Boolean),
    dismissed_folder_id: fid,
    folder_scoped_dismiss: folderDismissedCount > 0,
    discarded_newborn: false,
    pin_id: cleanPinId,
    preserved_folder_id: fid
  };
}
