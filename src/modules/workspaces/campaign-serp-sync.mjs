/**
 * src/modules/workspaces/campaign-serp-sync.mjs
 *
 * Dual-SERP Campaign Top-N Sync (`syncCampaignTopNSerpPins`) with automatic initial SERP
 * harvesting dispatch when keywords lack a SERP snapshot yet (`< 120 LOC`).
 * Organic SERP Top-N pins live in `keyword_serp_positions` and are NEVER auto-cloned into
 * manual `campaign_tracked_pins`.
 * Re-exported via `campaign-tracking-service.mjs` and `tracking.mjs`.
 */

import { invalidateFolderCache, invalidateGlobalPulseCache } from '../../lib/cache-registry.mjs';
import { dispatchGitHubWorkflow, resolveGitHubAuth } from '../../http/github-workflow.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  parsePositiveWorkspaceId,
  resolveVerifiedFolder,
  getWorkspaceSettings
} from './context.mjs';

export async function resolveEffectiveCampaignSerpTopN(sql, folder, workspaceId) {
  if (folder?.serp_top_n !== null && folder?.serp_top_n !== undefined && folder?.serp_top_n !== '') {
    const parsed = Math.round(Number(folder.serp_top_n));
    if (Number.isFinite(parsed) && parsed >= 5) {
      return Math.min(100, Math.max(5, parsed));
    }
  }
  const settings = await getWorkspaceSettings(sql, workspaceId);
  const wsDefault = Math.round(Number(settings?.default_serp_top_n ?? 25));
  return Number.isFinite(wsDefault) ? Math.min(100, Math.max(5, wsDefault)) : 25;
}

/**
 * Checks active keywords in a Campaign for missing initial SERP snapshots and dispatches
 * `keyword-intelligence-velocity.yml` cleanly when uncrawled keywords exist.
 * Organic SERP Top-N pins are served natively via `keyword_serp_positions` and are NEVER
 * auto-cloned into `campaign_tracked_pins`.
 */
export async function syncCampaignTopNSerpPins(sql, {
  folderId,
  workspaceId,
  topN = null,
  triggerCrawl = true,
  env = null,
  verifiedFolder = null
} = {}) {
  const folder = await resolveVerifiedFolder(sql, folderId, workspaceId, verifiedFolder);
  const fid = Number(folderId);
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;

  const hasExplicitTopN = topN !== null && topN !== undefined && topN !== '';
  const explicitTopN = hasExplicitTopN
    ? (() => {
        const parsed = Math.round(Number(topN));
        return Number.isFinite(parsed) ? Math.min(100, Math.max(5, parsed)) : 25;
      })()
    : null;
  const effectiveFolderTopN = explicitTopN ?? await resolveEffectiveCampaignSerpTopN(sql, folder, wid);

  const uncrawledRows = await sql`
    SELECT kfi.keyword_id, tk.keyword
    FROM keyword_folder_items kfi
    JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
    LEFT JOIN workspace_keywords wk
      ON wk.workspace_id = kfi.workspace_id
     AND wk.keyword_id = kfi.keyword_id
    WHERE kfi.folder_id = ${fid}
      AND kfi.workspace_id = ${wid}
      AND kfi.is_active = TRUE
      AND wk.last_crawled_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM keyword_serp_positions ksp
        WHERE ksp.workspace_id = kfi.workspace_id
          AND ksp.keyword_id = kfi.keyword_id
      )
    ORDER BY kfi.keyword_id ASC;
  `;

  const uncrawledKeywords = Array.isArray(uncrawledRows) ? uncrawledRows : [];

  // Trigger initial SERP harvesting when keywords have no SERP snapshot yet
  let crawlTriggered = false;
  let crawlStatus = null;
  if (triggerCrawl && uncrawledKeywords.length > 0 && folder?.serp_crawl_enabled !== false) {
    const ghAuth = resolveGitHubAuth(env, { allowPat: true });
    if (ghAuth?.token) {
      const dispatchRes = await dispatchGitHubWorkflow(env, {
        workflowFile: 'keyword-intelligence-velocity.yml',
        allowPat: true,
        timeoutMs: 8000,
        inputs: {
          target_keyword: '',
          folder_id: String(fid),
          workspace_id: String(wid),
          intake_batch_id: '',
          max_pins: String(effectiveFolderTopN),
          max_serp_pins: String(effectiveFolderTopN),
          max_catalog_inspect: '0',
          enable_serp_harvest: 'true'
        }
      }).catch((err) => ({ ok: false, error: err?.message || String(err) }));
      crawlTriggered = Boolean(dispatchRes?.ok);
      crawlStatus = crawlTriggered ? 'fleet_dispatched' : (dispatchRes?.error || 'dispatch_failed');
    } else {
      crawlStatus = 'github_token_missing';
    }
  }

  invalidateFolderCache(fid, wid);
  await invalidateGlobalPulseCache(wid, fid).catch(() => {});

  return {
    synced: 0,
    deactivated: 0,
    auto_clone_disabled: true,
    top_n: effectiveFolderTopN,
    folder_id: fid,
    workspace_id: wid,
    source_type: 'search',
    uncrawled_keywords_count: uncrawledKeywords.length,
    crawl_triggered: crawlTriggered,
    crawl_status: crawlStatus
  };
}
