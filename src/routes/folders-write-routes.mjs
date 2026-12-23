/**
 * src/routes/folders-write-routes.mjs
 *
 * Extracted write routes for Campaign Folders (`/api/folders`, `/api/folders/:id`,
 * `/api/folders/:id/dispatch-audit`) keeping `src/routes/folders.mjs <= 360 NL`.
 * Enforces P1-10 `409 FOLDER_NAME_EXISTS` (preserving `existing_folder`) via `handleFolderErr`
 * and KW-4 empty-campaign GHA dispatch rejection.
 */

import {
  createFolder,
  updateFolder,
  deleteFolder
} from '../modules/keywords/folders-crud.mjs';
import { decodeHtmlEntities } from '../domain/normalizers.mjs';
import { normalizeFolderMetadata } from '../modules/keywords/folders-crossover-helpers.mjs';
import { dispatchGitHubWorkflow } from '../http/github-workflow.mjs';
import { clampSerpTopN } from '../lib/validators.mjs';
import { assertFolderInWorkspace } from '../modules/workspaces/context.mjs';
import { parseStrictPositiveInt } from '../modules/workspaces/entity-lifecycle.mjs';
import { jsonResponse } from '../http/security-and-response.mjs';
import { primStr } from './route-helpers.mjs';
import {
  acquireFleetDispatchCooldown,
  parseStrictClampedMaxSerpPins,
  parseStrictClampedMaxCatalogInspect
} from './fleet-dispatch-cooldown.mjs';
import { applyOvernightCollisionGuard } from '../modules/overnight/overnight-collision-guard.mjs';

const ALLOWED_FOLDER_STATUSES = new Set(['active', 'archived', 'paused', 'completed']);

/**
 * Registers Campaign Folder write & audit-dispatch routes onto the Fastify instance.
 */
export function registerFolderWriteRoutes(app, {
  handleFolderErr,
  invalidateFolderCrossCaches,
  hasFolderTaxonomySettingMutation,
  resolveFolderPathId
}) {
  // POST /api/folders/:id/dispatch-audit
  app.post('/api/folders/:id/dispatch-audit', async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    const folderId = parseStrictPositiveInt(request.params?.id);
    if (!folderId) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer folder_id is required' }, 400);
    }
    try {
      const folderRow = await assertFolderInWorkspace(sql, folderId, workspaceId);
      const body = await request.json().catch(() => ({}));
      const folderMeta = normalizeFolderMetadata(folderRow?.metadata);
      const rawRequestedHarvest = body.enable_serp_harvest ?? folderMeta.enable_serp_harvest;
      const requestedSerpHarvest = (rawRequestedHarvest === undefined || rawRequestedHarvest === null || rawRequestedHarvest === '')
        ? true
        : !(rawRequestedHarvest === false || rawRequestedHarvest === 0 || ['false', '0'].includes(primStr(rawRequestedHarvest).trim().toLowerCase()));
      const effectiveSerpEnabled = folderRow?.serp_crawl_enabled !== false && requestedSerpHarvest;
      const velocityEnabled = folderRow?.velocity_tracking_enabled !== false;
      const isCrawlingPaused = Boolean(
        (!effectiveSerpEnabled && !velocityEnabled)
        || folderMeta.block_fleet || folderMeta.block_gha_fleet || folderMeta.pause_crawlers
        || folderMeta.is_crawler_paused || ['paused', 'archived'].includes(primStr(folderMeta.status).toLowerCase())
      );
      if (isCrawlingPaused) {
        return jsonResponse({
          success: false,
          error: 'FOLDER_CRAWLING_PAUSED',
          message: 'Crawling is paused or fleet ingestion is blocked for this campaign. Update Settings & Pruning to resume.'
        }, 409);
      }

      // KW-4: Reject empty-campaign GHA dispatches before spending a workflow run
      const kwCounts = await sql`
        SELECT
          COUNT(*)::int AS total_cnt,
          COUNT(*) FILTER (WHERE COALESCE(kfi.is_active, TRUE) = TRUE)::int AS active_cnt
        FROM keyword_folder_items kfi
        WHERE kfi.folder_id = ${folderId}
          AND kfi.workspace_id = ${workspaceId};
      `;
      const totalKw = Number(kwCounts?.[0]?.total_cnt ?? 0);
      const activeKw = Number(kwCounts?.[0]?.active_cnt ?? 0);
      if (totalKw === 0) {
        return jsonResponse({
          success: false,
          error: 'EMPTY_CAMPAIGN',
          code: 'EMPTY_CAMPAIGN',
          message: 'Cannot dispatch fleet audit for an empty campaign. Add at least one keyword first.'
        }, 400);
      }
      if (activeKw === 0) {
        return jsonResponse({
          success: false,
          error: 'FOLDER_CRAWLING_PAUSED',
          code: 'FOLDER_CRAWLING_PAUSED',
          message: 'All keywords in this campaign are paused. Resume at least one keyword before dispatching.'
        }, 409);
      }

      const serpCheck = parseStrictClampedMaxSerpPins(body.max_serp_pins);
      if (!serpCheck.ok) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: serpCheck.message }, 400);
      const fallbackSerp = clampSerpTopN(folderRow?.serp_top_n ?? folderMeta.max_serp_pins, null, { allowNull: true });
      const maxSerpPinsInput = serpCheck.value || (fallbackSerp !== null ? String(fallbackSerp) : '');

      const catCheck = parseStrictClampedMaxCatalogInspect(body.max_catalog_inspect);
      if (!catCheck.ok) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: catCheck.message }, 400);
      const metaCatCheck = parseStrictClampedMaxCatalogInspect(folderMeta.max_catalog_inspect);
      const maxCatalogInspectInput = catCheck.value ?? (metaCatCheck.ok && metaCatCheck.value !== null ? metaCatCheck.value : '0');

      const overnightGuard = await applyOvernightCollisionGuard(sql, {
        workflowFile: 'keyword-intelligence-velocity.yml', workspaceId,
        isScoped: true, force: body.force === true || body.force === 'true'
      }, reply);
      if (overnightGuard.blocked) return overnightGuard.response;

      const cooldown = acquireFleetDispatchCooldown(app, {
        env, workspaceId, workflow: 'keyword-intelligence-velocity.yml',
        route: 'folders_dispatch_audit', scopeKey: `folder:${folderId}`
      });
      if (!cooldown.ok) return cooldown.send(reply);

      let dRes;
      try {
        dRes = await dispatchGitHubWorkflow(env, {
          workflowFile: 'keyword-intelligence-velocity.yml',
          allowPat: true,
          timeoutMs: 8000,
          inputs: {
            target_keyword: '',
            intake_batch_id: '',
            folder_id: String(folderId),
            workspace_id: String(Number(workspaceId) || 1),
            max_serp_pins: maxSerpPinsInput,
            max_catalog_inspect: maxCatalogInspectInput,
            enable_serp_harvest: effectiveSerpEnabled ? 'true' : 'false'
          }
        });
      } catch (dispErr) {
        cooldown.release();
        throw dispErr;
      }
      if (!dRes.ok) {
        cooldown.release();
        return jsonResponse({ success: false, error: dRes.missingToken ? 'GITHUB_TOKEN_MISSING' : dRes.error, message: dRes.error }, dRes.missingToken ? 503 : (dRes.status || 502));
      }
      cooldown.commit();
      const safeFolderName = decodeHtmlEntities(String(folderRow.name || ''));
      return jsonResponse({
        success: true,
        folder_id: folderId,
        folder_name: safeFolderName,
        message: `Parallel Fleet Audit dispatched successfully for folder "${safeFolderName}"!`
      });
    } catch (err) {
      return await handleFolderErr(err, env, reply, [400, 404, 409, 502, 503]);
    }
  });

  // POST /api/folders
  app.post('/api/folders', async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    if (body.status && (typeof body.status !== 'string' || !ALLOWED_FOLDER_STATUSES.has(body.status.toLowerCase()))) {
      return jsonResponse({ success: false, error: 'Invalid folder status. Allowed values: active, archived, paused, completed' }, 400);
    }
    const normalizeNullable = (v) => (v === undefined || v === null || v === '' ? null : v);
    try {
      const created = await createFolder(sql, {
        ...body,
        serp_top_n: normalizeNullable(body.serp_top_n),
        newborn_cadence_days: normalizeNullable(body.newborn_cadence_days),
        workspaceId
      });
      await invalidateFolderCrossCaches(workspaceId, created?.id || null, {
        includeWorkspaces: true,
        includeTaxonomy: hasFolderTaxonomySettingMutation(body)
      });
      return jsonResponse({ success: true, folder: created });
    } catch (err) {
      return await handleFolderErr(err, env, reply, [400, 404, 409]);
    }
  });

  // PATCH /api/folders/:id
  app.patch('/api/folders/:id', async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    const idCheck = resolveFolderPathId(request.params?.id);
    if (!idCheck.ok) return idCheck.response;
    const body = await request.json().catch(() => ({}));
    const targetFolderId = idCheck.folderId;
    try {
      await assertFolderInWorkspace(sql, targetFolderId, workspaceId);
      const updatePatch = { ...body, workspaceId };
      if (body.reset_serp_top_n === true || body.serp_top_n === null) {
        updatePatch.serp_top_n = null;
        updatePatch.metadata = { ...normalizeFolderMetadata(body.metadata), serp_top_n_inherited: true };
      } else if (body.serp_top_n !== undefined && body.serp_top_n !== '') {
        const baseMeta = normalizeFolderMetadata(body.metadata);
        if (baseMeta.serp_top_n_inherited === undefined) updatePatch.metadata = { ...baseMeta, serp_top_n_inherited: false };
      }
      if (body.reset_newborn_cadence_days === true || body.newborn_cadence_days === null || body.newborn_cadence_days === '') {
        updatePatch.newborn_cadence_days = null;
      }
      if (body.reset_taxonomy_refresh_days === true || body.taxonomy_refresh_days === null || body.taxonomy_refresh_days === '') {
        updatePatch.taxonomy_refresh_days = null;
        updatePatch.reset_taxonomy_refresh_days = true;
      }
      if (body.reset_taxonomy_scope_include_related === true || body.taxonomy_scope_include_related === null || body.taxonomy_scope_include_related === '') {
        updatePatch.taxonomy_scope_include_related = null;
        updatePatch.reset_taxonomy_scope_include_related = true;
      }
      if (body.reset_pin_graph_rules === true) updatePatch.pin_graph_rules = {};

      const updated = await updateFolder(sql, targetFolderId, updatePatch);
      if (!updated) return jsonResponse({ success: false, error: 'Folder not found' }, 404);
      await invalidateFolderCrossCaches(workspaceId, targetFolderId, {
        includeWorkspaces: true,
        includeTaxonomy: hasFolderTaxonomySettingMutation(body)
      });
      return jsonResponse({ success: true, folder: updated });
    } catch (err) {
      return await handleFolderErr(err, env, reply, [400, 404, 409]);
    }
  });

  // DELETE /api/folders/:id  [INVARIANT: GUARD-ACCIDENTAL-FOLDER-DELETION]
  app.delete('/api/folders/:id', async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    const idCheck = resolveFolderPathId(request.params?.id);
    if (!idCheck.ok) return idCheck.response;
    try {
      const verifiedFolder = await assertFolderInWorkspace(sql, idCheck.folderId, workspaceId);
      const deleted = await deleteFolder(sql, idCheck.folderId, { workspaceId, verifiedFolder });
      await invalidateFolderCrossCaches(workspaceId, idCheck.folderId, { includeWorkspaces: true, includeTaxonomy: true });
      return jsonResponse({ success: true, deleted });
    } catch (err) {
      return await handleFolderErr(err, env, reply, [400, 404, 409]);
    }
  });
}
