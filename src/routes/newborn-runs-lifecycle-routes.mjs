/**
 * src/routes/newborn-runs-lifecycle-routes.mjs
 *
 * Extracted Newborn Run lifecycle routes (`GET/DELETE /api/newborn/runs`,
 * `GET/DELETE /api/newborn/runs/:id`, `POST /api/newborn/runs/:id/cancel`,
 * `POST /api/newborn/runs/:id/resume`), mounted internally by `./newborn-runs-routes.mjs`.
 */

import { parseStrictPositiveInt } from '../modules/workspaces/entity-lifecycle.mjs';
import { listNewbornRuns, deleteNewbornRun, deleteNewbornRunsBulk, clearFailedAndEmptyNewbornRuns } from '../modules/newborn/queries.mjs';
import { getNewbornRunById, cancelNewbornRun } from '../modules/newborn/run-queue.mjs';
import { resumePartialNewbornRun } from '../modules/newborn/run-resume-service.mjs';
import { projectWireNewbornRun } from '../modules/newborn/run-queue-wire.mjs';
import { applyOvernightCollisionGuard } from '../modules/overnight/overnight-collision-guard.mjs';
import { enforceArrayWireBudget } from '../lib/wire-budget.mjs';
import { jsonResponse } from '../http/security-and-response.mjs';
import {
  bustNewbornMutationCaches,
  resolveOptionalFolderInWorkspace,
  handleNewbornRouteError,
  validateNewbornQueryOwnership,
  parseDeleteNewbornRunsTarget
} from './newborn-helpers.mjs';
import { parsePaginationParams, resolveBodyWorkspaceOverride } from './route-helpers.mjs';

const RETIRED_RUN_SUBPATHS = new Set(['clear-empty', 'bulk-delete']);
const invalidRunIdResp = (rawRunId) => jsonResponse({
  success: false,
  error: 'BAD_REQUEST',
  message: `Invalid run ID "${rawRunId}". Expected a positive integer.`
}, 400, -1);

export function registerNewbornRunsLifecycleRoutes(app) {
  // 1. GET & DELETE /api/newborn/runs
  app.get('/api/newborn/runs', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const ownership = await validateNewbornQueryOwnership(sql, searchParams, workspaceId);
    if (!ownership.ok) return jsonResponse({ success: false, error: ownership.error, message: ownership.message }, ownership.status, -1);
    const { limit, offset } = parsePaginationParams(searchParams, { defaultLimit: 10, maxLimit: 100 });
    const folderId = searchParams.get('folder_id') || null;
    const forceRefresh = searchParams.get('refresh') === '1' || searchParams.get('refresh') === 'true';
    const { runs, total } = await listNewbornRuns(sql, {
      limit, offset, folderId, workspaceId, allowReadCache: !forceRefresh
    });
    return jsonResponse(
      enforceArrayWireBudget({ success: true, runs, total, limit, offset }, {
        listPaths: ['runs'],
        compactSteps: [
          (p) => {
            if (Array.isArray(p?.runs)) p.runs = p.runs.map((r) => projectWireNewbornRun(r, { maxSeedPreview: 5 }));
          },
          (p) => {
            if (Array.isArray(p?.runs)) {
              p.runs = p.runs.map((r) => {
                if (!r || typeof r !== 'object') return r;
                const { telemetry: _t, ...slim } = projectWireNewbornRun(r, { maxSeedPreview: 0 });
                return slim;
              });
            }
          }
        ]
      }),
      200,
      5
    );
  });

  app.delete('/api/newborn/runs', async (request) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const body = request.body === null ? null : await request.json().catch(() => null);
    try {
      const target = parseDeleteNewbornRunsTarget(body, searchParams);
      if (target.mode === 'invalid') return jsonResponse({ success: false, error: 'BAD_REQUEST', message: target.message }, 400, -1);
      const ownership = await validateNewbornQueryOwnership(sql, searchParams, workspaceId);
      if (!ownership.ok) return jsonResponse({ success: false, error: ownership.error, message: ownership.message }, ownership.status, -1);
      const folderRow = await resolveOptionalFolderInWorkspace(sql, target.folderId, workspaceId);
      if (target.mode === 'bulk') {
        const bulkRes = await deleteNewbornRunsBulk(sql, target.runIds, { workspaceId });
        if (!bulkRes.ok) return jsonResponse({ success: false, error: bulkRes.error || 'BAD_REQUEST', message: bulkRes.message || 'Failed to delete runs.' }, bulkRes.status || 400, -1);
        await bustNewbornMutationCaches(workspaceId, { folderId: folderRow ? folderRow.id : null });
        return jsonResponse({ success: true, ...bulkRes }, 200, -1);
      }
      if (target.mode === 'single') {
        const delRes = await deleteNewbornRun(sql, target.runId, { workspaceId });
        if (!delRes.ok) return jsonResponse({ success: false, error: delRes.error || 'DELETE_FAILED', message: delRes.message || `Failed to delete Hunt #${target.runId}.` }, delRes.status || 400, -1);
        await bustNewbornMutationCaches(workspaceId, { folderId: folderRow ? folderRow.id : null });
        return jsonResponse({ success: true, ...delRes }, 200, -1);
      }
      const res = await clearFailedAndEmptyNewbornRuns(sql, { workspaceId, folderId: folderRow ? folderRow.id : null });
      await bustNewbornMutationCaches(workspaceId, { folderId: folderRow ? folderRow.id : null });
      return jsonResponse({ success: true, ...res }, 200, -1);
    } catch (err) {
      return await handleNewbornRouteError(err, env);
    }
  });

  // 1D. POST /api/newborn/runs/:id/cancel
  app.post('/api/newborn/runs/:id/cancel', async (request) => {
    const { sql, workspaceId, env } = request.paeApi;
    const rawRunId = String(request.params?.id || '').trim();
    const runId = parseStrictPositiveInt(rawRunId);
    if (runId === null) return invalidRunIdResp(rawRunId);
    const cancelRes = await cancelNewbornRun(sql, runId, { env, workspaceId });
    if (!cancelRes.ok) {
      return jsonResponse({ success: false, error: cancelRes.error || 'NOT_FOUND', message: cancelRes.message || `Newborn run #${runId} not found.` }, cancelRes.status || 404, -1);
    }
    await bustNewbornMutationCaches(workspaceId);
    return jsonResponse({ success: true, ...cancelRes }, 200, -1);
  });

  // 1D-b. POST /api/newborn/runs/:id/resume (Server-PAT atomic 'partial' -> 'queued' auto-resume)
  app.post('/api/newborn/runs/:id/resume', async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    const rawRunId = String(request.params?.id || '').trim();
    const runId = parseStrictPositiveInt(rawRunId);
    if (runId === null) return invalidRunIdResp(rawRunId);
    const body = await request.json().catch(() => ({}));
    const wsRes = resolveBodyWorkspaceOverride(request, body?.workspace_id, workspaceId, { errorCode: 'CROSS_WORKSPACE_RESUME_FORBIDDEN', actionLabel: 'resume runs' });
    if (!wsRes.ok) return wsRes.response;
    const targetWid = wsRes.workspaceId;
    try {
      const overnightGuard = await applyOvernightCollisionGuard(sql, {
        workflow: 'newborn',
        workflowFile: 'newborn-hunter.yml',
        triggerSource: 'manual',
        workspaceId: targetWid,
        isScoped: true,
        isZoneA: true,
        force: body?.force_overnight === true || body?.forceOvernight === true || body?.force === true
      }, reply);
      if (overnightGuard.blocked) return overnightGuard.response;

      const resumeRes = await resumePartialNewbornRun(sql, runId, {
        workspaceId: targetWid,
        env,
        source: typeof body?.source === 'string' && body.source.trim() ? body.source.trim() : 'api_resume'
      });
      if (!resumeRes.ok) {
        return jsonResponse({
          success: false, error: resumeRes.error || 'RESUME_FAILED', message: resumeRes.message || `Failed to resume Newborn run #${runId}.`,
          ...(resumeRes.rolled_back_to_partial ? { rolled_back_to_partial: true } : {}),
          ...(resumeRes.resume_attempt !== undefined ? { resume_attempt: resumeRes.resume_attempt, max_attempts: resumeRes.max_attempts } : {})
        }, resumeRes.status || 409, -1);
      }
      await bustNewbornMutationCaches(resumeRes.workspace_id || targetWid);
      return jsonResponse({ success: true, ...resumeRes }, 202, -1);
    } catch (err) {
      return await handleNewbornRouteError(err, env);
    }
  });

  // 1E. GET & DELETE /api/newborn/runs/:id
  const resolveOwnedRunIdParam = async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const rawRunId = String(request.params?.id || '').trim();
    if (RETIRED_RUN_SUBPATHS.has(rawRunId.toLowerCase())) {
      return { response: jsonResponse({ success: false, error: 'NOT_FOUND', message: 'Route not found.' }, 404, -1) };
    }
    const ownership = await validateNewbornQueryOwnership(sql, searchParams, workspaceId);
    if (!ownership.ok) return { response: jsonResponse({ success: false, error: ownership.error, message: ownership.message }, ownership.status, -1) };
    const runId = parseStrictPositiveInt(rawRunId);
    if (runId === null) return { response: invalidRunIdResp(rawRunId) };
    return { runId };
  };

  app.get('/api/newborn/runs/:id', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const resolved = await resolveOwnedRunIdParam(request);
    if (resolved.response) return resolved.response;
    const lite = searchParams.get('lite') === '1' || searchParams.get('lite') === 'true';
    const forceRefresh = searchParams.get('refresh') === '1' || searchParams.get('refresh') === 'true';
    const run = await getNewbornRunById(sql, resolved.runId, { lite, workspaceId, allowReadCache: !forceRefresh });
    if (!run) return jsonResponse({ success: false, error: 'NOT_FOUND', message: `Newborn run #${resolved.runId} not found.` }, 404, -1);
    return jsonResponse({ success: true, run: lite ? run : projectWireNewbornRun(run) }, 200, 5);
  });

  app.delete('/api/newborn/runs/:id', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const resolved = await resolveOwnedRunIdParam(request);
    if (resolved.response) return resolved.response;
    const delRes = await deleteNewbornRun(sql, resolved.runId, { workspaceId });
    if (!delRes.ok) {
      return jsonResponse({ success: false, error: delRes.error || 'DELETE_FAILED', message: delRes.message || `Failed to delete Hunt #${resolved.runId}.` }, delRes.status || 400, -1);
    }
    await bustNewbornMutationCaches(workspaceId);
    return jsonResponse({ success: true, ...delRes }, 200, -1);
  });
}
