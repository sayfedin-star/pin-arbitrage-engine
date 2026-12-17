/**
 * src/modules/newborn/harvester.mjs
 *
 * Newborn Multi-Surface Discovery Harvester & Orchestrator Entrypoint (`< 90 LOC`).
 * Exports `runNewbornDiscovery`, `executeNewbornHarvestPipeline`, and `applyWorkspaceExtractionTargetsToSettings`
 * cleanly without cyclic dependencies.
 */

import { invalidateWorkspaceEdgeCache } from '../../http/security-and-response.mjs';
import { isNewbornFolderPaused } from '../../lib/sql-guards.mjs';
import {
  resolveVerifiedFolder,
  buildRelatedPinsStatus,
  getWorkspaceSettings
} from '../workspaces/context.mjs';
import {
  executeNewbornHarvestPipeline,
  applyWorkspaceExtractionTargetsToSettings
} from './harvester-pipeline.mjs';
import { promoteNewbornCandidates } from './promotions.mjs';

export { executeNewbornHarvestPipeline, applyWorkspaceExtractionTargetsToSettings };

async function assertNewbornCrawlEnabledForFolder(sql, folderId, workspaceId, verifiedFolder = null) {
  const numericFolderId = folderId !== null && folderId !== undefined && Number(folderId) > 0 ? Number(folderId) : null;
  if (numericFolderId === null || !sql || typeof sql !== 'function') return { folderId: numericFolderId, folderRow: null };
  const folderRow = await resolveVerifiedFolder(sql, numericFolderId, workspaceId, verifiedFolder);
  if (isNewbornFolderPaused(folderRow)) {
    const isDisabled = folderRow?.newborn_crawl_enabled === false;
    const err = new Error(
      isDisabled
        ? `Newborn discovery crawling is disabled for campaign folder ${numericFolderId}.`
        : `Crawling is paused or fleet ingestion is blocked for campaign folder ${numericFolderId}.`
    );
    err.status = 409;
    err.code = isDisabled ? 'CAMPAIGN_NEWBORN_CRAWL_DISABLED' : 'FOLDER_CRAWLING_PAUSED';
    throw err;
  }
  return { folderId: numericFolderId, folderRow };
}

/**
 * Runs the Multi-Surface Newborn Discovery pipeline + autonomous pin rule evaluation.
 */
export async function runNewbornDiscovery(sql, options = {}) {
  const wid = Number.isInteger(Number(options.workspaceId)) && Number(options.workspaceId) > 0
    ? Number(options.workspaceId)
    : 1;
  const { folderRow } = await assertNewbornCrawlEnabledForFolder(sql, options.folderId ?? null, wid, options.verifiedFolder ?? null);

  const res = await executeNewbornHarvestPipeline(sql, {
    ...options,
    verifiedFolder: folderRow || options.verifiedFolder || null,
    workspaceId: wid,
    runType: options.runType || 'discovery',
    onAutoPromotePins: async (pinIds, settings) => {
      return await promoteNewbornCandidates(sql, {
        pinIds,
        workspaceId: wid,
        destinations: settings.automation.pin_promotion_rules.destinations,
        source: 'auto_rule',
        env: options.env,
        ctx: options.ctx
      });
    }
  });

  await invalidateWorkspaceEdgeCache(wid, 'newborn');

  if (!res.related_pins_status) {
    const wsSettings = options.wsSettings || (
      sql && typeof sql === 'function'
        ? await getWorkspaceSettings(sql, wid)
        : null
    );
    res.related_pins_status = buildRelatedPinsStatus(wsSettings?.pin_graph_rules);
  }
  return res;
}
