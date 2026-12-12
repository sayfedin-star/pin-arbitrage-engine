/**
 * src/routes/keywords-dispatch-route.mjs
 *
 * Extracted `POST /api/keywords/dispatch-workflow` route registration (`< 195 LOC`).
 * Enforces 100% symmetric multi-workspace keyword ownership (`WS1 === WSN`) across
 * both campaign-linked (`keyword_folder_items`) and ungrouped (`workspace_keywords`) rows.
 */

import { normalizeFolderMetadata } from '../modules/keywords/folders-crossover-helpers.mjs';
import { validateIntakeBatchId } from '../modules/keywords/intake-helpers.mjs';
import { isCampaignFolderMetadataPaused } from '../lib/sql-guards.mjs';
import { DEFAULT_WORKSPACE_ID, assertFolderInWorkspace } from '../modules/workspaces/context.mjs';
import { parseStrictPositiveInt } from '../modules/workspaces/entity-lifecycle.mjs';
import { dispatchGitHubWorkflow, parseStrictWorkflowBoolean } from '../http/github-workflow.mjs';
import { jsonResponse, handleScopedHttpError } from '../http/security-and-response.mjs';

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
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const batchCheck = validateIntakeBatchId(body.intake_batch_id, numericWid);
    if (!batchCheck.ok) {
      return jsonResponse({ success: false, error: batchCheck.code || 'BAD_REQUEST', message: batchCheck.message }, 400);
    }
    const intakeBatchIdInput = batchCheck.batchId;

    let explicitSerpHarvest = null;
    if (body.enable_serp_harvest !== undefined && body.enable_serp_harvest !== null && body.enable_serp_harvest !== '') {
      const parsedSerp = parseStrictWorkflowBoolean(body.enable_serp_harvest);
      if (!parsedSerp.ok) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Invalid enable_serp_harvest: must be a boolean (true/false/1/0).' }, 400);
      }
      explicitSerpHarvest = parsedSerp.value === 'true';
    }
    const parseRequestedSerpHarvest = (_raw, fallback = true) => (
      explicitSerpHarvest !== null ? explicitSerpHarvest : Boolean(fallback)
    );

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
        return handleScopedHttpError(err);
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
      intake_batch_id: intakeBatchIdInput,
      folder_id: folderIdInput,
      workspace_id: String(numericWid),
      max_pins: maxPinsInput,
      max_serp_pins: maxSerpPinsInput,
      max_catalog_inspect: maxCatalogInspectInput,
      enable_serp_harvest: enableSerpHarvestInput
    };
    if (body.force_refresh !== undefined && body.force_refresh !== null && body.force_refresh !== '') {
      const parsedForceRefresh = parseStrictWorkflowBoolean(body.force_refresh);
      if (!parsedForceRefresh.ok) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Invalid force_refresh: must be a boolean (true/false/1/0).' }, 400);
      }
      inputs.force_refresh = parsedForceRefresh.value;
    }
    if (body.force_deep_refresh !== undefined && body.force_deep_refresh !== null && body.force_deep_refresh !== '') {
      const parsedDeepRefresh = parseStrictWorkflowBoolean(body.force_deep_refresh);
      if (!parsedDeepRefresh.ok) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Invalid force_deep_refresh: must be a boolean (true/false/1/0).' }, 400);
      }
      inputs.force_deep_refresh = parsedDeepRefresh.value;
    }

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
