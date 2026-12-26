/**
 * src/routes/newborn-runs-routes.mjs
 *
 * Native Fastify Route Plugin for Newborn Runs, Scheduled Re-Hunt Dispatch, Discover,
 * and mounted Launchpad + Cluster routes.
 */

import { getWorkspaceSettingsBundle } from '../modules/workspaces/context.mjs';
import { parseStrictPositiveInt } from '../modules/workspaces/entity-lifecycle.mjs';
import { parseSmartHuntInput } from '../modules/newborn/surface-normalizers.mjs';
import { listNewbornRuns, deleteNewbornRun, deleteNewbornRunsBulk, clearFailedAndEmptyNewbornRuns } from '../modules/newborn/queries.mjs';
import { getNewbornRunById, cancelNewbornRun, enqueueNewbornRun, createFleetBackedNewbornRun } from '../modules/newborn/run-queue.mjs';
import { invalidateNewbornRunCache } from '../modules/newborn/run-read-cache.mjs';
import { resumePartialNewbornRun } from '../modules/newborn/run-resume-service.mjs';
import { projectWireNewbornRun } from '../modules/newborn/run-queue-wire.mjs';
import { triggerDueNewbornRehunts, validateNewbornPreflightSurfaces } from '../modules/newborn/rehunt-scheduler.mjs';
import { runOvernightTailDrain } from './overnight-routes.mjs';
import { enforceArrayWireBudget } from '../lib/wire-budget.mjs';
import { jsonResponse, clampLimit, checkPinterestCircuitBreaker } from '../http/security-and-response.mjs';
import { buildCircuitBreakerErrorPayload } from '../http/circuit-breaker-guard.mjs';
import { createIdempotencyStore, runWithIdempotency } from '../http/idempotency.mjs';
import {
  bustNewbornMutationCaches,
  buildHuntOverridesFromBody, computeEstimatedPinBudget, resolveExecutionMode,
  resolveOptionalFolderInWorkspace, resolveNewbornFolderInput, resolveNewbornDedupWindowHours,
  handleNewbornRouteError, validateNewbornQueryOwnership,
  assertOptionalSettingsPlainObject, parseDeleteNewbornRunsTarget
} from './newborn-helpers.mjs';
import { guardMachineOnlyRoute, parseOptionalPositiveIntField, parsePaginationParams, resolveBodyWorkspaceOverride } from './route-helpers.mjs';
import { registerNewbornClusterRoutes } from './newborn-cluster-routes.mjs';

const invalidRunIdResp = (rawRunId) => jsonResponse({ success: false, error: 'BAD_REQUEST', message: `Invalid run ID "${rawRunId}". Expected a positive integer.` }, 400, -1);
const MAX_DISCOVER_BATCH_KEYWORDS = 500;
const RETIRED_RUN_SUBPATHS = new Set(['clear-empty', 'bulk-delete']);
const buildRouterOpts = (env) => ({ env, ...(typeof env?.NEWBORN_FETCH_IMPL === 'function' ? { fetchImpl: env.NEWBORN_FETCH_IMPL } : {}) });
const sanitizeDispatchPayload = (res) => (res && typeof res === 'object' && res.run ? { ...res, run: projectWireNewbornRun(res.run) } : res);
const discoverIdempotencyStore = createIdempotencyStore({ maxEntries: 500, ttlMs: 10 * 60 * 1000 });

function normalizeDiscoverKeywordsField(raw) {
  if (raw === undefined || raw === null) return [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') return raw.split(/[\n,;]+/).map((s) => s.trim()).filter(Boolean);
  return [raw];
}

async function dispatchHuntExecution({
  sql, workspaceId, env, ctx, body,
  runType, keywordsCount, estimatedPins, defaultShards = null,
  fleetOpts, directOpts, fleetErrorMsg, extraFields = {}
}) {
  assertOptionalSettingsPlainObject(body);
  const bundle = sql
    ? await getWorkspaceSettingsBundle(sql, workspaceId, { includeNewborn: true, includeCookieEnc: true, env })
    : null;
  const wsSettings = bundle?.wsSettings || null;
  const pinGraphRules = wsSettings?.pin_graph_rules || null;

  const preflight = await validateNewbornPreflightSurfaces(sql, {
    workspaceId, env,
    settingsOverrides: fleetOpts?.settingsOverrides ?? directOpts?.settingsOverrides ?? null,
    wsSettings,
    resolvedCookie: bundle?.resolvedCookie || null,
    cookiePoolSummary: bundle?.cookiePoolSummary || null,
    preloadedRow: bundle ? bundle.newbornSettings : undefined
  });
  if (!preflight.ok) {
    return {
      status: preflight.status || 400,
      body: {
        success: false, error: preflight.error, message: preflight.message,
        guest_dead_surfaces: preflight.guest_dead_surfaces || []
      }
    };
  }
  const preflightMeta = preflight.warnings.length > 0
    ? { preflight_warnings: preflight.warnings, stripped_surfaces: preflight.stripped_surfaces }
    : {};
  const computedEstimatedPins = typeof estimatedPins === 'function' ? estimatedPins(wsSettings) : estimatedPins;
  const modeDecision = resolveExecutionMode({
    requestedMode: body?.execution_mode ?? null,
    keywordsCount,
    estimatedPins: computedEstimatedPins,
    env
  });
  if (modeDecision.error) {
    return { status: modeDecision.status || 400, body: { success: false, error: modeDecision.error, message: modeDecision.message } };
  }
  const folderId = body?.folder_id ?? null;

  if (modeDecision.mode === 'fleet') {
    const rawBodyShards = body?.shards;
    const hasBodyShards = rawBodyShards !== undefined && rawBodyShards !== null && rawBodyShards !== '';
    const parsedShards = hasBodyShards && (typeof rawBodyShards === 'number' || typeof rawBodyShards === 'string') ? Number(rawBodyShards) : NaN;
    const fallbackShards = (defaultShards !== undefined && defaultShards !== null && Number.isFinite(Number(defaultShards)) && Number(defaultShards) > 0)
      ? Math.min(20, Math.max(1, Math.round(Number(defaultShards))))
      : null;
    const requestedShards = (Number.isFinite(parsedShards) && parsedShards > 0)
      ? Math.min(20, Math.max(1, Math.round(parsedShards)))
      : fallbackShards;
    const dedupWindowHours = resolveNewbornDedupWindowHours(body);
    const fleetRes = await createFleetBackedNewbornRun(sql, {
      runType, folderId, workspaceId, shards: requestedShards, env,
      ...(dedupWindowHours !== null ? { dedupActiveFolderWindowHours: dedupWindowHours } : {}),
      ...(fleetOpts ? { ...fleetOpts, settingsOverrides: preflight.sanitized_overrides, wsSettings, cookiePoolSummary: bundle?.cookiePoolSummary || null } : fleetOpts)
    });
    if (!fleetRes.ok) {
      return {
        status: fleetRes.status || 502,
        body: { success: false, error: fleetRes.error || 'DISPATCH_FAILED', message: fleetRes.message || fleetErrorMsg }
      };
    }
    await bustNewbornMutationCaches(workspaceId, { folderId, scopes: ['newborn', 'folders', 'pins', 'domains', 'taxonomy'] });
    return {
      status: 202,
      body: {
        success: true, estimated_pins: computedEstimatedPins,
        pin_graph_rules: fleetRes.pin_graph_rules || pinGraphRules,
        ...preflightMeta, ...extraFields, ...sanitizeDispatchPayload(fleetRes)
      }
    };
  }

  const cb = await checkPinterestCircuitBreaker(env);
  if (cb?.active) {
    const { body: cbBody, headers: cbHeaders } = buildCircuitBreakerErrorPayload(cb);
    return { status: 429, body: cbBody, headers: cbHeaders };
  }

  const queued = await enqueueNewbornRun(sql, {
    runType, folderId, workspaceId,
    routerOptions: buildRouterOpts(env), env, ctx,
    ...(directOpts
      ? {
          ...directOpts, settingsOverrides: preflight.sanitized_overrides, wsSettings,
          resolvedCookie: bundle?.resolvedCookie || null,
          preloadedRow: bundle ? bundle.newbornSettings : undefined
        }
      : directOpts)
  });
  await bustNewbornMutationCaches(workspaceId, { folderId, scopes: ['newborn', 'folders', 'pins', 'domains', 'taxonomy'] });
  return {
    status: 202,
    body: {
      success: true, estimated_pins: computedEstimatedPins,
      pin_graph_rules: queued.pin_graph_rules || pinGraphRules,
      ...preflightMeta, ...extraFields, ...sanitizeDispatchPayload(queued)
    }
  };
}

export async function newbornRunsRoutesPlugin(app) {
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
  app.post('/api/newborn/runs/:id/resume', async (request) => {
    const { sql, workspaceId, env } = request.paeApi;
    const rawRunId = String(request.params?.id || '').trim();
    const runId = parseStrictPositiveInt(rawRunId);
    if (runId === null) return invalidRunIdResp(rawRunId);
    const body = await request.json().catch(() => ({}));
    const wsRes = resolveBodyWorkspaceOverride(request, body?.workspace_id, workspaceId, { errorCode: 'CROSS_WORKSPACE_RESUME_FORBIDDEN', actionLabel: 'resume runs' });
    if (!wsRes.ok) return wsRes.response;
    const targetWid = wsRes.workspaceId;
    try {
      const resumeRes = await resumePartialNewbornRun(sql, runId, {
        workspaceId: targetWid,
        env,
        source: typeof body?.source === 'string' && body.source.trim() ? body.source.trim() : 'api_resume'
      });
      if (!resumeRes.ok) {
        return jsonResponse({
          success: false,
          error: resumeRes.error || 'RESUME_FAILED',
          message: resumeRes.message || `Failed to resume Newborn run #${runId}.`,
          ...(resumeRes.rolled_back_to_partial ? { rolled_back_to_partial: true } : {}),
          ...(resumeRes.resume_attempt !== undefined ? { resume_attempt: resumeRes.resume_attempt, max_attempts: resumeRes.max_attempts } : {})
        }, resumeRes.status || 409, -1);
      }
      invalidateNewbornRunCache(runId, resumeRes.workspace_id || targetWid);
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
      const idem = await runWithIdempotency(
        request,
        { workspaceId, scope: 'POST:/api/newborn/discover', body, store: discoverIdempotencyStore },
        () => dispatchHuntExecution({
          sql, workspaceId, env, ctx, reply, body: effectiveBody,
          runType: 'discovery',
          keywordsCount: dedupedQueries.length,
          estimatedPins: (wsSettings) => computeEstimatedPinBudget(effectiveBody, Math.max(1, dedupedQueries.length), wsSettings),
          defaultShards: null,
          fleetOpts: { seedQueries: dedupedQueries, seedBoards: parsedBoards, seedPinIds: parsedPinIds, selectedKeywords: dedupedQueries, settingsOverrides: mergedOverrides, verifiedFolder: folderRow },
          directOpts: { seedQueries: dedupedQueries, seedPinIds: parsedPinIds, seedBoards: parsedBoards, settingsOverrides: mergedOverrides, verifiedFolder: folderRow },
          fleetErrorMsg: 'Failed to dispatch Fleet Discovery Hunt.'
        })
      );
      return jsonResponse(idem.body, idem.status, -1, idem.headers);
    } catch (err) {
      return await handleNewbornRouteError(err, env);
    }
  });

  // 4B. POST /api/newborn/scheduled-rehunt/trigger (strictly machine-only)
  app.post('/api/newborn/scheduled-rehunt/trigger', async (request) => {
    const blocked = guardMachineOnlyRoute(request, '/api/newborn/scheduled-rehunt/trigger');
    if (blocked) return blocked;

    const { sql, env, searchParams } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const rawWsInput = body?.workspace_id !== undefined ? body.workspace_id : searchParams?.get('workspace_id');
    const wsCheck = parseOptionalPositiveIntField(rawWsInput, 'workspace_id', { allowAll: true });
    if (!wsCheck.ok) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: wsCheck.message }, 400, -1);
    const source = String(searchParams?.get('source') || body?.source || 'manual').trim().slice(0, 64) || 'manual';
    const lowerSource = source.toLowerCase();
    const triggerSource = String(searchParams?.get('trigger_source') || body?.trigger_source || '').trim() || null;
    const isOvernightChain = lowerSource === 'rehunt_chain' || lowerSource === 'overnight_tail' || triggerSource === 'overnight_tail';

    try {
      if (isOvernightChain) {
        const explicitGlobal = body?.global_handoff ?? body?.globalHandoff;
        const tailRes = await runOvernightTailDrain(sql, {
          env,
          workspaceId: wsCheck.value,
          globalHandoff: typeof explicitGlobal === 'boolean' ? explicitGlobal : lowerSource === 'rehunt_chain',
          source,
          triggerSource: triggerSource || 'overnight_tail',
          dryRun: body?.dry_run === true || body?.dryRun === true,
          limit: clampLimit(body?.limit, 25, 100),
          staleMinutes: body?.stale_minutes ?? body?.staleMinutes ?? 0
        });
        return jsonResponse({
          success: true,
          ...(tailRes.newborn || {}),
          stage: tailRes.stage,
          cutoff_reached: tailRes.cutoff_reached,
          cutoff_utc: tailRes.cutoff_utc,
          current_utc: tailRes.current_utc,
          handoff_to_related_pins: tailRes.handoff_to_related_pins,
          related_pins: tailRes.related_pins
        }, 200, -1);
      }
      const result = await triggerDueNewbornRehunts(sql, {
        env,
        workspaceId: wsCheck.value,
        limit: clampLimit(body?.limit, 25, 100),
        dryRun: body?.dry_run === true || body?.dryRun === true,
        source,
        triggerSource
      });
      return jsonResponse({ success: true, ...result }, 200, -1);
    } catch (err) {
      return await handleNewbornRouteError(err, env);
    }
  });
}
