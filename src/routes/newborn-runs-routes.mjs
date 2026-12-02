/**
 * src/routes/newborn-runs-routes.mjs
 * Native Fastify Route Plugin for Newborn Runs, Idea Intelligence, Cluster Hunts, Discover, Snowball & Fleet Dispatch.
 */

import { CircuitBreakerOpenError } from '../core/pinterest/client.mjs';
import { dispatchGitHubWorkflow, resolveGitHubAuth } from '../http/github-workflow.mjs';
import { normalizeTrendCountry } from '../modules/keywords/trends-service.mjs';
import { assertFolderInWorkspace, getWorkspaceSettings } from '../modules/workspaces/context.mjs';
import { parseSmartHuntInput } from '../modules/newborn/surface-normalizers.mjs';
import { assertRunInWorkspace, listNewbornRuns, deleteNewbornRun, deleteNewbornRunsBulk, clearFailedAndEmptyNewbornRuns } from '../modules/newborn/queries.mjs';
import { getNewbornIdeaPageIntelligence } from '../modules/newborn/launchpad.mjs';
import { buildNewbornKeywordCluster, enrichClusterRemainingVolumes, getNewbornKeywordClusterById } from '../modules/newborn/cluster-builder.mjs';
import { getNewbornRunById, enqueueNewbornRun, cancelNewbornRun, createFleetBackedNewbornRun } from '../modules/newborn/run-queue.mjs';
import { jsonResponse, methodNotAllowedResponse, clampLimit, checkPinterestCircuitBreaker, tripPinterestCircuitBreaker, redactSecrets } from '../http/security-and-response.mjs';
import { deepMergePlain, buildHuntOverridesFromBody, computeEstimatedPinBudget, resolveExecutionMode, validateNewbornQueryOwnership } from './newborn-helpers.mjs';

function buildRouterOpts(env) {
  return { env, ...(typeof env?.NEWBORN_FETCH_IMPL === 'function' ? { fetchImpl: env.NEWBORN_FETCH_IMPL } : {}) };
}

function invalidRunIdResp(rawRunId) {
  return jsonResponse({ success: false, error: 'BAD_REQUEST', message: `Invalid run ID "${rawRunId}". Expected a positive integer.` }, 400, -1);
}

function sendDirectModeCircuitBreaker(cb, reply) {
  if (reply && typeof reply.header === 'function') {
    reply.header('Retry-After', String(cb.remaining_seconds));
    reply.header('X-Circuit-Breaker', 'OPEN');
  }
  return jsonResponse({
    success: false,
    error: 'PINTEREST_RATE_LIMITED',
    message: `Pinterest rate-limit circuit breaker is active. Operations cooling down for ${cb.remaining_seconds}s.`,
    retry_after: cb.remaining_seconds,
    reason: cb.reason
  }, 429, -1);
}

async function handleCrawlerRouteError(err, env) {
  if (err?.status >= 400 && err?.status < 500) {
    return jsonResponse({ success: false, error: err.code || (err.status === 404 ? 'NOT_FOUND' : 'REQUEST_ERROR'), message: redactSecrets(err.message || 'Request error.') }, err.status, -1);
  }
  if (err?.status === 503 || err?.code === 'QUEUE_SATURATED') {
    return jsonResponse({ success: false, error: err.code || 'SERVICE_UNAVAILABLE', message: redactSecrets(err.message || 'Newborn queue is busy. Please retry shortly.') }, 503, -1);
  }
  if (err instanceof CircuitBreakerOpenError || err?.name === 'CircuitBreakerOpenError') {
    await tripPinterestCircuitBreaker(env, 'Newborn CircuitBreakerOpenError', 300).catch(() => {});
    return jsonResponse({ success: false, error: 'PINTEREST_RATE_LIMITED', message: redactSecrets(err.message || 'Pinterest rate-limit circuit breaker is open.') }, 429, -1);
  }
  throw err;
}

async function dispatchHuntExecution({
  sql, workspaceId, env, ctx, reply, body,
  runType, keywordsCount, estimatedPins, defaultShards,
  fleetOpts, directOpts, fleetErrorMsg, extraFields = {}
}) {
  const wsSettings = sql ? await getWorkspaceSettings(sql, workspaceId).catch(() => null) : null;
  const computedEstimatedPins = typeof estimatedPins === 'function' ? estimatedPins(wsSettings) : estimatedPins;
  const explicitRequestedMode = body?.execution_mode ?? body?.executionMode ?? null;
  const ghAuth = resolveGitHubAuth(env, { allowPat: true });
  const effectiveRequestedMode = explicitRequestedMode || (ghAuth?.token ? (wsSettings?.execution_mode || 'fleet') : 'auto');
  const modeDecision = resolveExecutionMode({ requestedMode: effectiveRequestedMode, keywordsCount, estimatedPins: computedEstimatedPins, env });
  if (modeDecision.error) {
    return jsonResponse({ success: false, error: modeDecision.error, message: modeDecision.message }, modeDecision.status || 400, -1);
  }
  const profileId = body?.profile_id ?? body?.profile ?? null;
  const folderId = body?.folder_id ?? null;

  if (modeDecision.mode === 'fleet') {
    const requestedShards = body?.shards != null && Number(body.shards) > 0
      ? Math.min(20, Math.max(1, Number(body.shards)))
      : Math.min(20, Math.max(1, defaultShards));
    const fleetRes = await createFleetBackedNewbornRun(sql, { runType, profileId, folderId, workspaceId, shards: requestedShards, env, ...fleetOpts });
    if (!fleetRes.ok) {
      return jsonResponse({ success: false, error: fleetRes.error || 'DISPATCH_FAILED', message: fleetRes.message || fleetErrorMsg }, fleetRes.status || 502, -1);
    }
    return jsonResponse({ success: true, estimated_pins: computedEstimatedPins, ...extraFields, ...fleetRes }, 202, -1);
  }

  const cb = await checkPinterestCircuitBreaker(env);
  if (cb?.active) return sendDirectModeCircuitBreaker(cb, reply);

  const queued = await enqueueNewbornRun(sql, { runType, profileId, folderId, workspaceId, routerOptions: buildRouterOpts(env), env, ctx, ...directOpts });
  return jsonResponse({ success: true, estimated_pins: computedEstimatedPins, ...extraFields, ...queued }, 202, -1);
}

export async function newbornRunsRoutesPlugin(app) {
  // 1. GET & DELETE /api/newborn/runs
  app.get('/api/newborn/runs', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const ownership = await validateNewbornQueryOwnership(sql, searchParams, workspaceId);
    if (!ownership.ok) return jsonResponse({ success: false, error: ownership.error, message: ownership.message }, ownership.status, -1);
    const limit = clampLimit(searchParams.get('limit'), 30, 100);
    const folderId = searchParams.get('folder_id') || null;
    const runs = await listNewbornRuns(sql, { limit, folderId, workspaceId });
    return jsonResponse({ success: true, runs }, 200, -1);
  });

  app.delete('/api/newborn/runs', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const ownership = await validateNewbornQueryOwnership(sql, searchParams, workspaceId);
    if (!ownership.ok) return jsonResponse({ success: false, error: ownership.error, message: ownership.message }, ownership.status, -1);
    const folderId = searchParams.get('folder_id') || null;
    const res = await clearFailedAndEmptyNewbornRuns(sql, { workspaceId, folderId });
    return jsonResponse({ success: true, ...res }, 200, -1);
  });

  // 1B. POST /api/newborn/runs/clear-empty
  app.post('/api/newborn/runs/clear-empty', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const folderId = body?.folder_id ?? searchParams.get('folder_id') ?? null;
    if (folderId !== null && folderId !== '') {
      try {
        await assertFolderInWorkspace(sql, folderId, workspaceId);
      } catch (err) {
        return jsonResponse({ success: false, error: err.status === 400 ? 'BAD_REQUEST' : 'NOT_FOUND', message: err.message }, err.status || 404, -1);
      }
    }
    const res = await clearFailedAndEmptyNewbornRuns(sql, { workspaceId, folderId });
    return jsonResponse({ success: true, ...res }, 200, -1);
  });

  // 1C. POST /api/newborn/runs/bulk-delete
  app.post('/api/newborn/runs/bulk-delete', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const res = await deleteNewbornRunsBulk(sql, body?.run_ids ?? body?.runIds ?? [], { workspaceId });
    if (!res.ok) {
      return jsonResponse({ success: false, error: res.error || 'BAD_REQUEST', message: res.message || 'Failed to bulk-delete selected Past Hunts.' }, res.status || 400, -1);
    }
    return jsonResponse({ success: true, ...res }, 200, -1);
  });

  // 1D. POST /api/newborn/runs/:id/cancel
  app.post('/api/newborn/runs/:id/cancel', async (request) => {
    const { sql, workspaceId, env } = request.paeApi;
    const rawRunId = String(request.params?.id || '').trim();
    if (!/^\d+$/.test(rawRunId)) return invalidRunIdResp(rawRunId);
    const cancelRes = await cancelNewbornRun(sql, Number(rawRunId), { env, workspaceId });
    if (!cancelRes.ok) {
      return jsonResponse({ success: false, error: cancelRes.error || 'NOT_FOUND', message: cancelRes.message || `Newborn run #${rawRunId} not found.` }, cancelRes.status || 404, -1);
    }
    return jsonResponse({ success: true, ...cancelRes }, 200, -1);
  });

  // 1E. GET & DELETE /api/newborn/runs/:id
  app.get('/api/newborn/runs/:id', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const rawRunId = String(request.params?.id || '').trim();
    if (rawRunId === 'clear-empty' || rawRunId === 'bulk-delete') return methodNotAllowedResponse('POST, OPTIONS');
    const ownership = await validateNewbornQueryOwnership(sql, searchParams, workspaceId);
    if (!ownership.ok) return jsonResponse({ success: false, error: ownership.error, message: ownership.message }, ownership.status, -1);
    if (!/^\d+$/.test(rawRunId)) return invalidRunIdResp(rawRunId);
    const lite = searchParams.get('lite') === '1' || searchParams.get('lite') === 'true';
    const run = await getNewbornRunById(sql, Number(rawRunId), { lite, workspaceId });
    if (!run) return jsonResponse({ success: false, error: 'NOT_FOUND', message: `Newborn run #${rawRunId} not found.` }, 404, -1);
    return jsonResponse({ success: true, run }, 200, -1);
  });

  app.delete('/api/newborn/runs/:id', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const rawRunId = String(request.params?.id || '').trim();
    if (rawRunId === 'clear-empty' || rawRunId === 'bulk-delete') return methodNotAllowedResponse('POST, OPTIONS');
    const ownership = await validateNewbornQueryOwnership(sql, searchParams, workspaceId);
    if (!ownership.ok) return jsonResponse({ success: false, error: ownership.error, message: ownership.message }, ownership.status, -1);
    if (!/^\d+$/.test(rawRunId)) return invalidRunIdResp(rawRunId);
    const delRes = await deleteNewbornRun(sql, Number(rawRunId), { workspaceId });
    if (!delRes.ok) {
      return jsonResponse({ success: false, error: delRes.error || 'DELETE_FAILED', message: delRes.message || `Failed to delete Hunt #${rawRunId}.` }, delRes.status || 400, -1);
    }
    return jsonResponse({ success: true, ...delRes }, 200, -1);
  });

  // 2. GET /api/newborn/idea-intelligence
  app.get('/api/newborn/idea-intelligence', async (request) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const ownership = await validateNewbornQueryOwnership(sql, searchParams, workspaceId);
    if (!ownership.ok) return jsonResponse({ success: false, error: ownership.error, message: ownership.message }, ownership.status, -1);
    const q = String(searchParams.get('q') || searchParams.get('term') || searchParams.get('keyword') || '').trim();
    if (q.length > 120 || /https?:\/\//i.test(q) || /[\r\n]/.test(q) || q.split(/\s+/).filter(Boolean).length > 12) {
      return jsonResponse({
        success: true, ok: true, found: false, skipped_reason: 'query_too_long_or_not_keyword',
        term: q.slice(0, 120), idea_url: null, internal_search_count: 0, formatted_volume: '0',
        weekly_change: null, monthly_change: null, yearly_change: null,
        seo_breadcrumbs: [], related_interests: [], ideas_pivots: []
      }, 200, -1);
    }
    const country = normalizeTrendCountry(searchParams.get('country'), { defaultCountry: 'US' });
    if (!country) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Invalid country code. Must be a 2-letter ISO-3166 alpha-2 code (e.g. US).' }, 400, -1);
    }
    const result = await getNewbornIdeaPageIntelligence(q, { country, routerOptions: buildRouterOpts(env), env });
    return jsonResponse({ success: true, ...result }, 200, -1);
  });

  // 3A. POST /api/newborn/cluster/build
  app.post('/api/newborn/cluster/build', async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    try {
      if (body?.folder_id != null && body.folder_id !== '') await assertFolderInWorkspace(sql, body.folder_id, workspaceId);
      const cb = await checkPinterestCircuitBreaker(env);
      if (cb?.active) return sendDirectModeCircuitBreaker(cb, reply);
      const clusterCountry = normalizeTrendCountry(body?.country, { defaultCountry: 'US' });
      if (!clusterCountry) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Invalid country code. Must be a 2-letter ISO-3166 alpha-2 code (e.g. US).' }, 400, -1);
      }
      const cluster = await buildNewbornKeywordCluster(sql, {
        workspaceId,
        folderId: body?.folder_id ?? null,
        seedKeyword: body?.seed_keyword ?? body?.keyword ?? body?.query,
        country: clusterCountry,
        l1Interest: body?.l1_interest ?? body?.interest ?? 'all',
        includeTerms: body?.include_terms ?? body?.includeTerms ?? [],
        excludeTerms: body?.exclude_terms ?? body?.excludeTerms ?? [],
        enrichLimit: body?.enrich_limit ?? body?.enrichLimit ?? 20,
        routerOptions: buildRouterOpts(env),
        env
      });
      return jsonResponse({ success: true, cluster }, 200, -1);
    } catch (err) {
      return await handleCrawlerRouteError(err, env);
    }
  });

  // 3B. POST /api/newborn/cluster/enrich
  app.post('/api/newborn/cluster/enrich', async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    try {
      const cb = await checkPinterestCircuitBreaker(env);
      if (cb?.active) return sendDirectModeCircuitBreaker(cb, reply);
      const clusterId = Number(body?.cluster_id ?? body?.id);
      if (!Number.isFinite(clusterId) || clusterId <= 0) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Provide a valid numeric "cluster_id" to enrich remaining volumes.' }, 400, -1);
      }
      const cluster = await enrichClusterRemainingVolumes(sql, clusterId, {
        workspaceId,
        batchLimit: body?.batch_limit ?? body?.limit ?? 40,
        retryKeywords: Array.isArray(body?.retry_keywords) ? body.retry_keywords : (Array.isArray(body?.retryKeywords) ? body.retryKeywords : null),
        retryErrorsOnly: Boolean(body?.retry_errors ?? body?.retryErrors),
        routerOptions: buildRouterOpts(env),
        env
      });
      return jsonResponse({ success: true, cluster }, 200, -1);
    } catch (err) {
      return await handleCrawlerRouteError(err, env);
    }
  });

  // 3C. POST /api/newborn/cluster/hunt
  app.post('/api/newborn/cluster/hunt', async (request, reply) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    try {
      if (body?.folder_id != null && body.folder_id !== '') await assertFolderInWorkspace(sql, body.folder_id, workspaceId);
      const clusterId = body?.cluster_id != null && Number(body.cluster_id) > 0 ? Number(body.cluster_id) : null;
      if (clusterId !== null) {
        const clusterRow = await getNewbornKeywordClusterById(sql, clusterId, { workspaceId });
        if (!clusterRow) return jsonResponse({ success: false, error: 'NOT_FOUND', message: `Keyword cluster #${clusterId} not found in current workspace.` }, 404, -1);
      }
      const rawSelected = Array.isArray(body?.keywords) ? body.keywords : (Array.isArray(body?.seed_queries) ? body.seed_queries : []);
      const selectedKeywords = Array.from(new Set(
        rawSelected.map((k) => String(typeof k === 'string' ? k : (k?.keyword || k?.term || '')).trim().toLowerCase()).filter(Boolean)
      ));
      if (selectedKeywords.length === 0) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Select at least 1 keyword to launch a Cluster Newborn Hunt.' }, 400, -1);
      }
      const baseOverrides = buildHuntOverridesFromBody(body, { isSnowball: false }) || {};
      const clusterOverrides = deepMergePlain(baseOverrides, { discovery: { max_queries_per_run: Math.max(selectedKeywords.length, 25) } });
      return await dispatchHuntExecution({
        sql, workspaceId, env, ctx, reply, body,
        runType: 'discovery',
        keywordsCount: selectedKeywords.length,
        estimatedPins: (wsSettings) => computeEstimatedPinBudget(body, selectedKeywords.length, wsSettings),
        defaultShards: selectedKeywords.length,
        fleetOpts: { seedQueries: selectedKeywords, selectedKeywords, clusterId, settingsOverrides: clusterOverrides },
        directOpts: { seedQueries: selectedKeywords, clusterId, settingsOverrides: clusterOverrides },
        fleetErrorMsg: 'Failed to dispatch Fleet Cluster Hunt.',
        extraFields: { cluster_id: clusterId, selected_keywords_count: selectedKeywords.length }
      });
    } catch (err) {
      return await handleCrawlerRouteError(err, env);
    }
  });

  // 4A. POST /api/newborn/discover
  app.post('/api/newborn/discover', async (request, reply) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    try {
      if (body?.folder_id != null && body.folder_id !== '') await assertFolderInWorkspace(sql, body.folder_id, workspaceId);
      const rawInputs = [
        ...(Array.isArray(body?.seed_queries) ? body.seed_queries : []),
        ...(Array.isArray(body?.queries) ? body.queries : []),
        ...(body?.query ? [body.query] : []),
        ...(body?.seed_input ? [body.seed_input] : [])
      ];
      const parsedQueries = [];
      const parsedPinIds = [...(Array.isArray(body?.seed_pin_ids) ? body.seed_pin_ids : []), ...(Array.isArray(body?.pin_ids) ? body.pin_ids : [])];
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
      const mergedOverrides = buildHuntOverridesFromBody(body, { isSnowball: false });
      const effectiveOverrides = dedupedQueries.length > 25
        ? deepMergePlain(mergedOverrides || {}, { discovery: { max_queries_per_run: dedupedQueries.length } })
        : mergedOverrides;
      return await dispatchHuntExecution({
        sql, workspaceId, env, ctx, reply, body,
        runType: 'discovery',
        keywordsCount: parsedQueries.length,
        estimatedPins: (wsSettings) => computeEstimatedPinBudget(body, Math.max(1, parsedQueries.length), wsSettings),
        defaultShards: Math.max(1, dedupedQueries.length || parsedBoards.length || 1),
        fleetOpts: { seedQueries: dedupedQueries, seedBoards: parsedBoards, seedPinIds: parsedPinIds, selectedKeywords: dedupedQueries, settingsOverrides: effectiveOverrides },
        directOpts: { seedQueries: dedupedQueries, seedPinIds: parsedPinIds, seedBoards: parsedBoards, settingsOverrides: effectiveOverrides },
        fleetErrorMsg: 'Failed to dispatch Fleet Discovery Hunt.'
      });
    } catch (err) {
      return await handleCrawlerRouteError(err, env);
    }
  });

  // 4B. POST /api/newborn/snowball
  app.post('/api/newborn/snowball', async (request, reply) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    try {
      if (body?.folder_id != null && body.folder_id !== '') await assertFolderInWorkspace(sql, body.folder_id, workspaceId);
      const rawPinIds = body?.seed_pin_ids || body?.pin_ids || (body?.pin_id ? [body.pin_id] : []);
      const seedPinIds = Array.from(new Set((Array.isArray(rawPinIds) ? rawPinIds : [rawPinIds]).map((id) => String(id || '').trim()).filter(Boolean)));
      const mergedOverrides = buildHuntOverridesFromBody(body, { isSnowball: true });
      const targetPerSeed = Math.max(10, Math.min(2000, Number(body?.target_pins ?? body?.paths?.related?.target_pins ?? 200) || 200));
      return await dispatchHuntExecution({
        sql, workspaceId, env, ctx, reply, body,
        runType: 'snowball',
        keywordsCount: seedPinIds.length,
        estimatedPins: Math.max(1, seedPinIds.length || 1) * targetPerSeed,
        defaultShards: Math.max(1, seedPinIds.length || 1),
        fleetOpts: { seedPinIds, settingsOverrides: mergedOverrides },
        directOpts: { seedPinIds, settingsOverrides: mergedOverrides },
        fleetErrorMsg: 'Failed to dispatch Fleet Related Pins Snowball.'
      });
    } catch (err) {
      return await handleCrawlerRouteError(err, env);
    }
  });

  // 4C. POST /api/newborn/auto-run
  app.post('/api/newborn/auto-run', async (request) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    try {
      if (body?.folder_id != null && body.folder_id !== '') await assertFolderInWorkspace(sql, body.folder_id, workspaceId);
      const queued = await enqueueNewbornRun(sql, {
        runType: 'auto_cycle',
        force: Boolean(body?.force),
        forceDiscovery: Boolean(body?.force_discovery),
        forceWatchlist: Boolean(body?.force_watchlist),
        seedQueries: body?.seed_queries || [],
        profileId: body?.profile_id ?? null,
        folderId: body?.folder_id ?? null,
        workspaceId,
        routerOptions: buildRouterOpts(env),
        env,
        ctx
      });
      return jsonResponse({ success: true, ...queued }, 202, -1);
    } catch (err) {
      return await handleCrawlerRouteError(err, env);
    }
  });

  // 5. POST /api/newborn/fleet-dispatch
  app.post('/api/newborn/fleet-dispatch', async (request) => {
    const { sql, workspaceId, env } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    if (body?.run_id != null && body.run_id !== '') {
      try {
        await assertRunInWorkspace(sql, body.run_id, workspaceId);
      } catch (err) {
        return jsonResponse({ success: false, error: err.status === 400 ? 'BAD_REQUEST' : 'NOT_FOUND', message: err.message }, err.status || 404, -1);
      }
    }
    if (body?.cluster_id != null && body.cluster_id !== '') {
      const cid = Number(body.cluster_id);
      if (!Number.isInteger(cid) || cid <= 0) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer cluster_id is required.' }, 400, -1);
      }
      const clusterRow = await getNewbornKeywordClusterById(sql, cid, { workspaceId });
      if (!clusterRow) return jsonResponse({ success: false, error: 'NOT_FOUND', message: `Keyword cluster #${cid} not found in current workspace.` }, 404, -1);
    }
    const ghRes = await dispatchGitHubWorkflow(env, {
      workflowFile: 'newborn-hunter.yml',
      allowPat: true,
      inputs: {
        mode: String(body?.mode || 'auto_cycle'),
        workspace_id: String(workspaceId),
        profile: String(body?.profile || ''),
        query: String(body?.query || ''),
        run_id: body?.run_id != null && body.run_id !== '' ? String(body.run_id) : '',
        cluster_id: body?.cluster_id != null && body.cluster_id !== '' ? String(body.cluster_id) : '',
        shards: String(body?.shards || '4'),
        force: body?.force === false ? 'false' : 'true'
      }
    });
    if (!ghRes.ok) {
      return jsonResponse({
        success: false,
        error: ghRes.missingToken ? 'GITHUB_TOKEN_MISSING' : 'DISPATCH_FAILED',
        message: redactSecrets(ghRes.error || 'Failed to dispatch newborn-hunter.yml workflow.')
      }, ghRes.missingToken ? 400 : (ghRes.status || 502), -1);
    }
    return jsonResponse({ success: true, dispatched: true, workflow: 'newborn-hunter.yml', repo: ghRes.githubRepo }, 200, -1);
  });
}
