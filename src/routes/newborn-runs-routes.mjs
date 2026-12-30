/**
 * src/routes/newborn-runs-routes.mjs
 *
 * Native Fastify Route Plugin for Newborn Runs, Scheduled Re-Hunt Dispatch, Discover,
 * and mounted Lifecycle + Launchpad + Cluster routes.
 */

import { getWorkspaceSettingsBundle } from '../modules/workspaces/context.mjs';
import { parseSmartHuntInput } from '../modules/newborn/surface-normalizers.mjs';
import { enqueueNewbornRun, createFleetBackedNewbornRun } from '../modules/newborn/run-queue.mjs';
import { projectWireNewbornRun } from '../modules/newborn/run-queue-wire.mjs';
import { triggerDueNewbornRehunts, validateNewbornPreflightSurfaces } from '../modules/newborn/rehunt-scheduler.mjs';
import { applyOvernightCollisionGuard } from '../modules/overnight/overnight-collision-guard.mjs';
import { runOvernightTailDrain } from './overnight-routes.mjs';
import { jsonResponse, clampLimit, checkPinterestCircuitBreaker } from '../http/security-and-response.mjs';
import { buildCircuitBreakerErrorPayload } from '../http/circuit-breaker-guard.mjs';
import { createIdempotencyStore, runWithIdempotency } from '../http/idempotency.mjs';
import {
  bustNewbornMutationCaches,
  buildHuntOverridesFromBody, computeEstimatedPinBudget, resolveExecutionMode,
  resolveNewbornFolderInput, resolveNewbornDedupWindowHours,
  handleNewbornRouteError, assertOptionalSettingsPlainObject
} from './newborn-helpers.mjs';
import { guardMachineOnlyRoute, parseOptionalPositiveIntField } from './route-helpers.mjs';
import { registerNewbornRunsLifecycleRoutes } from './newborn-runs-lifecycle-routes.mjs';
import { registerNewbornClusterRoutes } from './newborn-cluster-routes.mjs';

const MAX_DISCOVER_BATCH_KEYWORDS = 500;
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
    return { status: preflight.status || 400, body: { success: false, error: preflight.error, message: preflight.message, guest_dead_surfaces: preflight.guest_dead_surfaces || [] } };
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
    const overnightGuard = await applyOvernightCollisionGuard(sql, {
      workflow: 'newborn',
      workflowFile: 'newborn-hunter.yml',
      triggerSource: 'manual',
      workspaceId,
      isScoped: true,
      isZoneA: true,
      guestOnlyDiscovery: Boolean(wsSettings?.guest_only_discovery === true || bundle?.cookiePoolSummary?.guest_only_discovery === true),
      cookiePoolSummary: bundle?.cookiePoolSummary || null,
      workspaceSettings: wsSettings,
      force: body?.force_overnight === true || body?.forceOvernight === true || body?.force === true
    });
    if (overnightGuard.blocked) {
      const retrySec = Math.max(1, Number(overnightGuard.decision?.retry_after_seconds) || 60);
      const blockBody = await overnightGuard.response.json();
      return {
        status: overnightGuard.decision?.http_status || 409,
        body: blockBody,
        headers: { 'Retry-After': String(retrySec) }
      };
    }

    const rawBodyShards = body?.shards;
    const hasBodyShards = rawBodyShards !== undefined && rawBodyShards !== null && rawBodyShards !== '';
    const parsedShards = hasBodyShards && (typeof rawBodyShards === 'number' || typeof rawBodyShards === 'string') ? Number(rawBodyShards) : NaN;
    const fallbackShards = (defaultShards !== undefined && defaultShards !== null && Number.isFinite(Number(defaultShards)) && Number(defaultShards) > 0)
      ? Math.min(20, Math.max(1, Math.round(Number(defaultShards))))
      : null;
    let requestedShards = (Number.isFinite(parsedShards) && parsedShards > 0)
      ? Math.min(20, Math.max(1, Math.round(parsedShards)))
      : fallbackShards;
    const overnightCap = overnightGuard.decision?.shard_cap;
    if (overnightGuard.decision?.overnight_active && Number.isInteger(overnightCap) && overnightCap > 0) {
      requestedShards = requestedShards !== null ? Math.min(requestedShards, overnightCap) : overnightCap;
    }
    const dedupWindowHours = resolveNewbornDedupWindowHours(body);
    const fleetRes = await createFleetBackedNewbornRun(sql, {
      runType, folderId, workspaceId, shards: requestedShards, env,
      ...(dedupWindowHours !== null ? { dedupActiveFolderWindowHours: dedupWindowHours } : {}),
      ...(fleetOpts ? { ...fleetOpts, settingsOverrides: preflight.sanitized_overrides, wsSettings, cookiePoolSummary: bundle?.cookiePoolSummary || null } : fleetOpts)
    });
    if (!fleetRes.ok) {
      return { status: fleetRes.status || 502, body: { success: false, error: fleetRes.error || 'DISPATCH_FAILED', message: fleetRes.message || fleetErrorMsg } };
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
  // 1. Newborn Runs CRUD, Cancel & Resume
  registerNewbornRunsLifecycleRoutes(app);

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
  app.post('/api/newborn/scheduled-rehunt/trigger', async (request, reply) => {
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
          limit: clampLimit(body?.limit, 25, 100)
        });
        return jsonResponse({
          success: true,
          ...(tailRes.newborn || {}),
          stage: tailRes.stage,
          dispatched_count: tailRes.dispatched_count,
          ...(tailRes.active_overnight_stage ? { active_overnight_stage: tailRes.active_overnight_stage } : {})
        }, 200, -1);
      }

      const overnightGuard = await applyOvernightCollisionGuard(sql, {
        workflow: 'newborn',
        workflowFile: 'newborn-hunter.yml',
        triggerSource: triggerSource || 'manual',
        workspaceId: wsCheck.value,
        isScoped: wsCheck.value !== null,
        blockAllOvernightStages: wsCheck.value === null,
        isZoneA: true,
        force: body?.force_overnight === true || body?.forceOvernight === true || body?.force === true
      }, reply);
      if (overnightGuard.blocked) return overnightGuard.response;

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
