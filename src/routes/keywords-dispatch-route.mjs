/**
 * src/routes/keywords-dispatch-route.mjs
 *
 * Extracted `POST /api/keywords/dispatch-workflow` route registration (`< 195 LOC`).
 * Enforces 100% symmetric multi-workspace keyword ownership (`WS1 === WSN`) across
 * both campaign-linked (`keyword_folder_items`) and ungrouped (`workspace_keywords`) rows.
 */

import { normalizeFolderMetadata } from '../modules/keywords/folders-crossover-helpers.mjs';
import { isCampaignFolderMetadataPaused } from '../lib/sql-guards.mjs';
import { DEFAULT_WORKSPACE_ID, assertFolderInWorkspace } from '../modules/workspaces/context.mjs';
import { parseStrictPositiveInt } from '../modules/workspaces/entity-lifecycle.mjs';
import { dispatchGitHubWorkflow, validateWorkflowChoiceInputs } from '../http/github-workflow.mjs';
import { jsonResponse, redactSecrets } from '../http/security-and-response.mjs';

function handleScopedDispatchErr(err) {
  const status = err?.status ?? err?.statusCode;
  if (status === 400 || status === 404) {
    return jsonResponse({ success: false, error: status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message: redactSecrets(err.message) }, status);
  }
  throw err;
}

export function registerKeywordsDispatchWorkflowRoute(app) {
  app.post('/api/keywords/dispatch-workflow', async (request) => {
    const { sql, workspaceId, env } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const primStr = (v) => (typeof v === 'string' || typeof v === 'number' ? String(v) : '');
    const rawTargetKw = body.target_keyword ?? body.keyword;
    if (rawTargetKw !== undefined && rawTargetKw !== null && typeof rawTargetKw !== 'string') {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'target_keyword must be a string.' }, 400);
    }
    const targetKw = rawTargetKw || '';
    if (body.folder_id !== undefined && body.folder_id !== null && typeof body.folder_id !== 'string' && typeof body.folder_id !== 'number') {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer folder_id is required' }, 400);
    }
    const folderIdInput = primStr(body.folder_id).trim();
    if (body.crawl_scope !== undefined && body.crawl_scope !== null && (typeof body.crawl_scope !== 'string' || !body.crawl_scope.trim())) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Invalid crawl_scope.' }, 400);
    }
    const crawlScopeInput = (body.crawl_scope ? body.crawl_scope.trim() : '') || 'all_pins';
    const scopeCheck = validateWorkflowChoiceInputs('keyword-intelligence-velocity.yml', { crawl_scope: crawlScopeInput });
    if (!scopeCheck.ok) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: scopeCheck.message }, 400);
    }

    const parseRequestedSerpHarvest = (raw, fallback = true) => {
      if (raw === undefined || raw === null || raw === '') return Boolean(fallback);
      if (raw === false || raw === 0) return false;
      const s = primStr(raw).trim().toLowerCase();
      return s !== 'false' && s !== '0';
    };

    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    let resolvedSerpEnabled = parseRequestedSerpHarvest(body.enable_serp_harvest, true);
    if (folderIdInput) {
      const parsedFolder = parseStrictPositiveInt(folderIdInput);
      if (!parsedFolder) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer folder_id is required' }, 400);
      }
      let folderRow = null;
      try {
        folderRow = await assertFolderInWorkspace(sql, parsedFolder, workspaceId);
      } catch (err) {
        return handleScopedDispatchErr(err);
      }
      const folderMeta = normalizeFolderMetadata(folderRow?.metadata);
      const serpEnabled = folderRow?.serp_crawl_enabled !== false;
      const velocityEnabled = folderRow?.velocity_tracking_enabled !== false;
      const requestedSerpHarvest = parseRequestedSerpHarvest(
        body.enable_serp_harvest,
        folderMeta.enable_serp_harvest !== undefined ? Boolean(folderMeta.enable_serp_harvest) : true
      );
      const effectiveSerpEnabled = serpEnabled && requestedSerpHarvest;
      const isPaused = isCampaignFolderMetadataPaused(folderMeta);
      if (isPaused || (!effectiveSerpEnabled && !velocityEnabled)) {
        return jsonResponse({
          success: false,
          error: 'FOLDER_CRAWLING_PAUSED',
          message: 'Crawling is paused or fleet ingestion is blocked for this campaign. Update Settings & Pruning to resume.'
        }, 409);
      }
      resolvedSerpEnabled = effectiveSerpEnabled;
    } else if (String(targetKw || '').trim()) {
      const targetKwList = [...new Set(
        String(targetKw)
          .split(',')
          .map((s) => s.trim().toLowerCase())
          .filter((s) => Boolean(s) && s !== 'all' && s !== 'cron' && s !== '*')
      )];
      const requestedSerpHarvest = parseRequestedSerpHarvest(body.enable_serp_harvest, true);
      if (targetKwList.length > 0) {
        const [linkedRows, wsKwRows] = await Promise.all([
          sql`
            SELECT
              LOWER(tk.keyword) AS kw,
              kf.metadata,
              COALESCE(kfi.is_active, TRUE) AS item_active,
              COALESCE(kf.serp_crawl_enabled, TRUE) AS serp_crawl_enabled,
              COALESCE(kf.velocity_tracking_enabled, TRUE) AS velocity_tracking_enabled
            FROM tracked_keywords tk
            JOIN keyword_folder_items kfi ON kfi.keyword_id = tk.id
            JOIN keyword_folders kf ON kf.id = kfi.folder_id
            WHERE LOWER(tk.keyword) = ANY(${targetKwList})
              AND kfi.workspace_id = ${numericWid}
              AND kf.workspace_id = ${numericWid};
          `,
          sql`
            SELECT LOWER(tk.keyword) AS kw, COALESCE(wk.is_active, TRUE) AS is_active
            FROM workspace_keywords wk
            JOIN tracked_keywords tk ON tk.id = wk.keyword_id
            WHERE wk.workspace_id = ${numericWid}
              AND LOWER(tk.keyword) = ANY(${targetKwList});
          `
        ]);
        const callerByKw = new Map();
        for (const row of (Array.isArray(linkedRows) ? linkedRows : [])) {
          const key = String(row?.kw || '').trim().toLowerCase();
          if (!key) continue;
          if (!callerByKw.has(key)) callerByKw.set(key, []);
          const paused = isCampaignFolderMetadataPaused(normalizeFolderMetadata(row.metadata)) || row.item_active === false;
          callerByKw.get(key).push({
            paused,
            serpCrawlEnabled: !paused && row.serp_crawl_enabled !== false && requestedSerpHarvest,
            velocityTrackingEnabled: !paused && row.velocity_tracking_enabled !== false
          });
        }
        const wsKwActiveByKw = new Map();
        for (const row of (Array.isArray(wsKwRows) ? wsKwRows : [])) {
          const key = String(row?.kw || '').trim().toLowerCase();
          if (key) wsKwActiveByKw.set(key, row.is_active !== false);
        }
        const ownedTargets = targetKwList.filter((kw) => callerByKw.has(kw) || wsKwActiveByKw.has(kw));
        if (ownedTargets.length === 0) {
          return jsonResponse({
            success: false,
            error: 'NOT_FOUND',
            message: 'Target keyword not found in current workspace.'
          }, 404);
        }
        const hasAnyCrawlableTarget = ownedTargets.some((kw) => {
          const entries = callerByKw.get(kw);
          if (entries && entries.length > 0) {
            return entries.some((entry) => entry.serpCrawlEnabled || entry.velocityTrackingEnabled);
          }
          return wsKwActiveByKw.get(kw) === true;
        });
        if (!hasAnyCrawlableTarget) {
          return jsonResponse({
            success: false,
            error: 'FOLDER_CRAWLING_PAUSED',
            message: 'Crawling is paused or fleet ingestion is blocked for all campaigns linked to the target keyword(s). Update Settings & Pruning to resume.'
          }, 409);
        }
        resolvedSerpEnabled = ownedTargets.some((kw) => {
          const entries = callerByKw.get(kw);
          if (entries && entries.length > 0) {
            return entries.some((entry) => entry.serpCrawlEnabled);
          }
          return wsKwActiveByKw.get(kw) === true && requestedSerpHarvest;
        });
      }
    }

    const maxPinsInput = primStr(body.max_pins).trim();
    const maxSerpPinsInput = primStr(body.max_serp_pins).trim() || maxPinsInput;
    const maxCatalogInspectInput = primStr(body.max_catalog_inspect).trim() || '0';
    const enableSerpHarvestInput = resolvedSerpEnabled ? 'true' : 'false';

    const inputs = {
      target_keyword: targetKw,
      folder_id: folderIdInput,
      workspace_id: String(numericWid),
      crawl_scope: crawlScopeInput,
      max_pins: maxPinsInput,
      max_serp_pins: maxSerpPinsInput,
      max_catalog_inspect: maxCatalogInspectInput,
      enable_serp_harvest: enableSerpHarvestInput
    };
    if (body.force_refresh !== undefined) inputs.force_refresh = String(Boolean(body.force_refresh));
    if (body.force_deep_refresh !== undefined) inputs.force_deep_refresh = String(Boolean(body.force_deep_refresh));

    const dRes = await dispatchGitHubWorkflow(env, {
      workflowFile: 'keyword-intelligence-velocity.yml',
      allowPat: true,
      timeoutMs: 8000,
      inputs
    });
    if (!dRes.ok) {
      return jsonResponse({ success: false, error: dRes.missingToken ? 'GITHUB_TOKEN_MISSING' : dRes.error, message: dRes.error }, dRes.missingToken ? 503 : (dRes.status || 502));
    }
    return jsonResponse({ success: true, message: 'Workflow dispatched successfully' });
  });
}
