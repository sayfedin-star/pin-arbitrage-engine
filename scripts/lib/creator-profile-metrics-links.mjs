/**
 * scripts/lib/creator-profile-metrics-links.mjs
 *
 * End-of-run Stage-4 campaign creator auto-link finalize (`runCreatorMetricsFinalize`).
 */

import {
  linkEligibleCampaignCreatorsToFoldersSql,
  linkSpecificCreatorsToEligibleFoldersSql
} from '../../src/modules/keywords/campaign-creators-autolink-sql.mjs';
import { toPositiveIntOrNull } from './fleet-matrix.mjs';

/**
 * End-of-run Stage-4 campaign creator auto-link finalize (`WS1 === WSN` scoped).
 * Delegates to `linkSpecificCreatorsToEligibleFoldersSql` when `Array.isArray(cfg.activeRows)`
 * is supplied, and otherwise runs the unified single-pass `linkEligibleCampaignCreatorsToFoldersSql`.
 */
export async function runCreatorMetricsFinalize(sql, cfg = {}) {
  const workspaceId = toPositiveIntOrNull(cfg?.workspaceId ?? cfg?.workspace_id);
  const folderId = toPositiveIntOrNull(cfg?.folderId ?? cfg?.folder_id);
  if (Array.isArray(cfg?.activeRows)) {
    const linked = await linkSpecificCreatorsToEligibleFoldersSql(sql, cfg.activeRows, { workspaceId, folderId });
    return { linked: Number(linked || 0), folder_ids: [] };
  }
  const res = await linkEligibleCampaignCreatorsToFoldersSql(sql, { workspaceId, folderId });
  console.log(
    `[CreatorProfileMetrics:Finalize] ws=${workspaceId ?? 'all'} folder=${folderId ?? 'all'} ` +
    `linked=${res.linked} folders=${res.folder_ids.length}`
  );
  return res;
}
