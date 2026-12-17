/**
 * src/routes/newborn-runs-routes.mjs
 *
 * Native Fastify Route Plugin for Newborn Runs, Scheduled Re-Hunt Dispatch, Discover,
 * Fleet Dispatch, and mounted Launchpad + Cluster routes.
 */

import { dispatchGitHubWorkflow, validateWorkflowChoiceInputs } from '../http/github-workflow.mjs';
import { toSafePrimitiveString } from '../domain/normalizers.mjs';
import { buildRelatedPinsStatus, getWorkspaceSettingsBundle } from '../modules/workspaces/context.mjs';
import { parseStrictPositiveInt } from '../modules/workspaces/entity-lifecycle.mjs';
import { parseSmartHuntInput } from '../modules/newborn/surface-normalizers.mjs';
import { sanitizeNewbornRunRow, listNewbornRuns, countNewbornRuns, deleteNewbornRun, deleteNewbornRunsBulk, clearFailedAndEmptyNewbornRuns } from '../modules/newborn/queries.mjs';
import { getNewbornRunById, cancelNewbornRun, enqueueNewbornRun, createFleetBackedNewbornRun } from '../modules/newborn/run-queue.mjs';
import { triggerDueNewbornRehunts, validateNewbornPreflightSurfaces } from '../modules/newborn/rehunt-scheduler.mjs';
import { jsonResponse, clampLimit, redactSecrets, checkPinterestCircuitBreaker } from '../http/security-and-response.mjs';
import {
  deepMergePlain, buildHuntOverridesFromBody, computeEstimatedPinBudget, resolveExecutionMode,
  resolveOptionalFolderInWorkspace, resolveNewbornFolderInput, resolveNewbornRunInput, resolveNewbornClusterInput,
  sendDirectModeCircuitBreaker, handleNewbornRouteError, validateNewbornQueryOwnership,
  assertOptionalSettingsPlainObject, parseDeleteNewbornRunsTarget
} from './newborn-helpers.mjs';
import { guardMachineOnlyRoute, parseOptionalPositiveIntField, parsePaginationParams } from './route-helpers.mjs';
import { registerNewbornClusterRoutes } from './newborn-cluster-routes.mjs';

const invalidRunIdResp = (rawRunId) => jsonResponse({ success: false, error: 'BAD_REQUEST', message: `Invalid run ID "${rawRunId}". Expected a positive integer.` }, 400, -1);
const MAX_DISCOVER_BATCH_KEYWORDS = 500;
const ALLOWED_FLEET_DISPATCH_MODES = new Set(['discovery', 'db_run']);
const RETIRED_FLEET_DISPATCH_MODES = new Set(['auto_cycle', 'snowball', 'watchlist_poll']);
const RETIRED_RUN_SUBPATHS = new Set(['clear-empty', 'bulk-delete']);
const buildRouterOpts = (env) => ({ env, ...(typeof env?.NEWBORN_FETCH_IMPL === 'function' ? { fetchImpl: env.NEWBORN_FETCH_IMPL } : {}) });
const sanitizeDispatchPayload = (res) => (res && typeof res === 'object' && res.run ? { ...res, run: sanitizeNewbornRunRow(res.run) } : res);

function normalizeDiscoverKeywordsField(raw) {
  if (raw === undefined || raw === null) return [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') return raw.split(/[\n,;]+/).map((s) => s.trim()).filter(Boolean);
  return [raw];
}

async function dispatchHuntExecution({
  sql, workspaceId, env, ctx, reply, body,
  runType, keywordsCount, estimatedPins, defaultShards,
  fleetOpts, directOpts, fleetErrorMsg, extraFields = {}
}) {
  assertOptionalSettingsPlainObject(body);
  const bundle = sql
    ? await getWorkspaceSettingsBundle(sql, workspaceId, { includeNewborn: true, includeCookieEnc: true, env })
    : null;
  const wsSettings = bundle?.wsSettings || null;
  const relatedPinsStatus = buildRelatedPinsStatus(wsSettings?.pin_graph_rules);

  const preflight = await validateNewbornPreflightSurfaces(sql, {
    workspaceId, env,
    settingsOverrides: fleetOpts?.settingsOverrides ?? directOpts?.settingsOverrides ?? null,
    wsSettings,
    resolvedCookie: bundle?.resolvedCookie || null,
    preloadedRow: bundle ? bundle.newbornSettings : undefined
  });
  if (!preflight.ok) {
    return jsonResponse({
      success: false, error: preflight.error, message: preflight.message,
      guest_dead_surfaces: preflight.guest_dead_surfaces || []
    }, preflight.status || 400, -1);
  }
  const preflightMeta = preflight.warnings.length > 0
    ? { preflight_warnings: preflight.warnings, stripped_surfaces: preflight.stripped_surfaces }
    : {};
  const computedEstimatedPins = typeof estimatedPins === 'function' ? estimatedPins(wsSettings) : estimatedPins;
  const modeDecision = resolveExecutionMode({
    requestedMode: (body?.execution_mode ?? null) || wsSettings?.execution_mode || 'fleet',
    keywordsCount,
    estimatedPins: computedEstimatedPins,
    env
  });
  if (modeDecision.error) {
    return jsonResponse({ success: false, error: modeDecision.error, message: modeDecision.message }, modeDecision.status || 400, -1);
  }
  const folderId = body?.folder_id ?? null;

  if (modeDecision.mode === 'fleet') {
    const parsedShards = (typeof body?.shards === 'number' || typeof body?.shards === 'string') ? Number(body.shards) : NaN;
    const requestedShards = Math.min(20, Math.max(1, Number.isFinite(parsedShards) && parsedShards > 0 ? parsedShards : defaultShards));
    const fleetRes = await createFleetBackedNewbornRun(sql, {
      runType, folderId, workspaceId, shards: requestedShards, env,
      ...(fleetOpts ? { ...fleetOpts, settingsOverrides: preflight.sanitized_overrides, wsSettings } : fleetOpts)
    });
    if (!fleetRes.ok) {
      return jsonResponse({ success: false, error: fleetRes.error || 'DISPATCH_FAILED', message: fleetRes.message || fleetErrorMsg }, fleetRes.status || 502, -1);
    }
    return jsonResponse({
      success: true, estimated_pins: computedEstimatedPins,
      related_pins_status: fleetRes.related_pins_status || relatedPinsStatus,
      ...preflightMeta, ...extraFields, ...sanitizeDispatchPayload(fleetRes)
    }, 202, -1);
  }

  const cb = await checkPinterestCircuitBreaker(env);
  if (cb?.active) return sendDirectModeCircuitBreaker(cb, reply);

  const queued = await enqueueNewbornRun(sql, {
    runType, folderId, workspaceId, enableRelatedPins: false,
    routerOptions: buildRouterOpts(env), env, ctx,
    ...(directOpts
      ? {
          ...directOpts, settingsOverrides: preflight.sanitized_overrides, wsSettings,
          resolvedCookie: bundle?.resolvedCookie || null,
          preloadedRow: bundle ? bundle.newbornSettings : undefined
        }
      : directOpts)
  });
  return jsonResponse({
    success: true, estimated_pins: computedEstimatedPins,
    related_pins_status: queued.related_pins_status || relatedPinsStatus,
    ...preflightMeta, ...extraFields, ...sanitizeDispatchPayload(queued)
  }, 202, -1);
}

export async function newbornRunsRoutesPlugin(app) {
  // 1. GET & DELETE /api/newborn/runs
  app.get('/api/newborn/runs', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const ownership = await validateNewbornQueryOwnership(sql, searchParams, workspaceId);
    if (!ownership.ok) return jsonResponse({ success: false, error: ownership.error, message: ownership.message }, ownership.status, -1);
    const { limit, offset } = parsePaginationParams(searchParams, { defaultLimit: 10, maxLimit: 100 });
    const folderId = searchParams.get('folder_id') || null;
    const [runs, total] = await Promise.all([
      listNewbornRuns(sql, { limit, offset, folderId, workspaceId }),
      countNewbornRuns(sql, { folderId, workspaceId })
    ]);
    return jsonResponse({ success: true, runs, total, limit, offset }, 200, 5);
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
        return jsonResponse({ success: true, ...bulkRes }, 200, -1);
      }
      if (target.mode === 'single') {
        const delRes = await deleteNewbornRun(sql, target.runId, { workspaceId });
        if (!delRes.ok) return jsonResponse({ success: false, error: delRes.error || 'DELETE_FAILED', message: delRes.message || `Failed to delete Hunt #${target.runId}.` }, delRes.status || 400, -1);
        return jsonResponse({ success: true, ...delRes }, 200, -1);
      }
      const res = await clearFailedAndEmptyNewbornRuns(sql, { workspaceId, folderId: folderRow ? folderRow.id : null });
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
    return jsonResponse({ success: true, ...cancelRes }, 200, -1);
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
    const run = await getNewbornRunById(sql, resolved.runId, { lite, workspaceId });
    if (!run) return jsonResponse({ success: false, error: 'NOT_FOUND', message: `Newborn run #${resolved.runId} not found.` }, 404, -1);
    return jsonResponse({ success: true, run: sanitizeNewbornRunRow(run) }, 200, 5);
  });

  app.delete('/api/newborn/runs/:id', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const resolved = await resolveOwnedRunIdParam(request);
    if (resolved.response) return resolved.response;
    const delRes = await deleteNewbornRun(sql, resolved.runId, { workspaceId });
    if (!delRes.ok) {
      return jsonResponse({ success: false, error: delRes.error || 'DELETE_FAILED', message: delRes.message || `Failed to delete Hunt #${resolved.runId}.` }, delRes.status || 400, -1);
    }
    return jsonResponse({ success: true, ...delRes }, 200, -1);
  });

  // 2 & 3. Trends Launchpad + Idea Intelligence + 4-Source Cluster Build / Enrich / Hunt
  registerNewbornClusterRoutes(app, { dispatchHuntExecution });

  // 4A. POST /api/newborn/discover
  app.post('/api/newborn/discover', async (request, reply) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    try {
      assertOptionalSettingsPlainObject(body);
      const folderRow = await resolveNewbornFolderInput(sql, body, null, workspaceId, { requireEnabled: true });
      const effectiveBody = folderRow ? { ...body, folder_id: folderRow.id } : body;
      const rawInputs = [
        ...normalizeDiscoverKeywordsField(body?.keywords),
        ...(Array.isArray(body?.seed_queries) ? body.seed_queries : []),
        ...(Array.isArray(body?.queries) ? body.queries : []),
        ...(body?.query !== undefined && body?.query !== null ? [body.query] : []),
        ...(body?.seed_input !== undefined && body?.seed_input !== null ? [body.seed_input] : [])
      ];
      if (rawInputs.some((item) => item !== null && item !== undefined && typeof item !== 'string' && typeof item !== 'number')) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Invalid query, keywords, or seed_queries input.' }, 400, -1);
      }
      const parsedQueries = [];
      const parsedPinIds = [...(Array.isArray(body?.seed_pin_ids) ? body.seed_pin_ids : []), ...(Array.isArray(body?.pin_ids) ? body.pin_ids : [])];
      if (parsedPinIds.some((id) => id !== null && id !== undefined && typeof id !== 'string' && typeof id !== 'number')) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Invalid pin_ids input.' }, 400, -1);
      }
      const parsedBoards = Array.isArray(body?.seed_boards) ? [...body.seed_boards] : [];
      for (const item of rawInputs) {
        const parsed = parseSmartHuntInput(item);
        if (!parsed) continue;
        if (parsed.kind === 'pin') parsedPinIds.push(parsed.pinId);
        else if (parsed.kind === 'board') {
          parsedBoards.push(parsed.board);
          if (parsed.query) parsedQueries.push(parsed.query);
        } else if (parsed.query) parsedQueries.push(parsed.query);
      }
      const dedupedQueries = Array.from(new Set(parsedQueries));
      if (dedupedQueries.length > MAX_DISCOVER_BATCH_KEYWORDS) {
        return jsonResponse({
          success: false, error: 'BAD_REQUEST',
          message: `Maximum ${MAX_DISCOVER_BATCH_KEYWORDS} keywords allowed per discovery batch (received ${dedupedQueries.length}).`
        }, 400, -1);
      }
      const mergedOverrides = buildHuntOverridesFromBody(effectiveBody);
      const effectiveOverrides = dedupedQueries.length > 25
        ? deepMergePlain(mergedOverrides || {}, { discovery: { max_queries_per_run: dedupedQueries.length } })
        : mergedOverrides;
      return await dispatchHuntExecution({
        sql, workspaceId, env, ctx, reply, body: effectiveBody,
        runType: 'discovery',
        keywordsCount: dedupedQueries.length,
        estimatedPins: (wsSettings) => computeEstimatedPinBudget(effectiveBody, Math.max(1, dedupedQueries.length), wsSettings),
        defaultShards: Math.max(1, dedupedQueries.length || parsedBoards.length || 1),
        fleetOpts: { seedQueries: dedupedQueries, seedBoards: parsedBoards, seedPinIds: parsedPinIds, selectedKeywords: dedupedQueries, settingsOverrides: effectiveOverrides, verifiedFolder: folderRow },
        directOpts: { seedQueries: dedupedQueries, seedPinIds: parsedPinIds, seedBoards: parsedBoards, settingsOverrides: effectiveOverrides, verifiedFolder: folderRow },
        fleetErrorMsg: 'Failed to dispatch Fleet Discovery Hunt.'
      });
    } catch (err) {
      return await handleNewbornRouteError(err, env);
    }
  });

  // 4B. POST /api/newborn/scheduled-rehunt/trigger (strictly machine-only)
  app.post('/api/newborn/scheduled-rehunt/trigger', async (request) => {
    const blocked = guardMachineOnlyRoute(request, '/api/newborn/scheduled-rehunt/trigger');
    if (blocked) return blocked;

    const { sql, env } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const wsCheck = parseOptionalPositiveIntField(body?.workspace_id, 'workspace_id', { allowAll: true });
    if (!wsCheck.ok) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: wsCheck.message }, 400, -1);

    try {
      const result = await triggerDueNewbornRehunts(sql, {
        env,
        workspaceId: wsCheck.value,
        limit: clampLimit(body?.limit, 25, 100),
        dryRun: body?.dry_run === true || body?.dryRun === true
      });
      return jsonResponse({ success: true, ...result }, 200, -1);
    } catch (err) {
      return await handleNewbornRouteError(err, env);
    }
  });

  // 5. POST /api/newborn/fleet-dispatch
  app.post('/api/newborn/fleet-dispatch', async (request) => {
    const { sql, workspaceId, env } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    if (body?.mode !== undefined && body?.mode !== null && (typeof body.mode !== 'string' || !body.mode.trim())) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Invalid fleet dispatch mode.' }, 400, -1);
    }
    const modeInput = body?.mode ? body.mode.trim().toLowerCase() : 'discovery';
    if (RETIRED_FLEET_DISPATCH_MODES.has(modeInput)) {
      return jsonResponse({
        success: false, error: 'RETIRED_DISPATCH_MODE',
        message: `Dispatch mode "${modeInput}" has been retired. Use "discovery" or "db_run", or dedicated Related Pins routes.`
      }, 400, -1);
    }
    if (!ALLOWED_FLEET_DISPATCH_MODES.has(modeInput)) {
      return jsonResponse({
        success: false, error: 'BAD_REQUEST',
        message: `Invalid fleet dispatch mode "${modeInput}". Allowed modes: discovery, db_run.`
      }, 400, -1);
    }
    const modeCheck = validateWorkflowChoiceInputs('newborn-hunter.yml', { mode: modeInput });
    if (!modeCheck.ok) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: modeCheck.message }, 400, -1);

    let validatedRunId = '';
    let validatedClusterId = '';
    try {
      assertOptionalSettingsPlainObject(body);
      const runRow = await resolveNewbornRunInput(sql, body, null, workspaceId);
      if (runRow) validatedRunId = String(runRow.id);
      const clusterRow = await resolveNewbornClusterInput(sql, body, null, workspaceId, { required: false });
      if (clusterRow) validatedClusterId = String(clusterRow.id);
      await resolveNewbornFolderInput(sql, body, null, workspaceId, {
        requireEnabled: true,
        fallbackFolderId: runRow?.folder_id ?? clusterRow?.folder_id ?? null
      });
    } catch (err) {
      return await handleNewbornRouteError(err, env);
    }
    const ghRes = await dispatchGitHubWorkflow(env, {
      workflowFile: 'newborn-hunter.yml',
      allowPat: true,
      inputs: {
        mode: modeInput, workspace_id: String(workspaceId),
        query: toSafePrimitiveString(body?.query),
        run_id: validatedRunId, cluster_id: validatedClusterId,
        shards: toSafePrimitiveString(body?.shards) || '4', force: body?.force === false ? 'false' : 'true'
      }
    });
    if (!ghRes.ok) {
      return jsonResponse({ success: false, error: ghRes.missingToken ? 'GITHUB_TOKEN_MISSING' : 'DISPATCH_FAILED', message: redactSecrets(ghRes.error || 'Failed to dispatch newborn-hunter.yml workflow.') }, ghRes.missingToken ? 503 : (ghRes.status || 502), -1);
    }
    return jsonResponse({ success: true, dispatched: true, workflow: 'newborn-hunter.yml', repo: ghRes.githubRepo }, 200, -1);
  });
}
