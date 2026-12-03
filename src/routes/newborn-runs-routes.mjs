/**
 * src/routes/newborn-runs-routes.mjs
 * Native Fastify Route Plugin for Newborn Runs, Idea Intelligence, Cluster Hunts, Discover, Snowball & Fleet Dispatch (`< 500 LOC`).
 */

import { dispatchGitHubWorkflow, validateWorkflowChoiceInputs } from '../http/github-workflow.mjs';
import { toSafePrimitiveString } from '../domain/normalizers.mjs';
import { normalizeTrendCountry } from '../modules/keywords/trends-service.mjs';
import { buildRelatedPinsStatus, getWorkspaceSettings } from '../modules/workspaces/context.mjs';
import { parseStrictPositiveInt } from '../modules/workspaces/entity-lifecycle.mjs';
import { parseSmartHuntInput } from '../modules/newborn/surface-normalizers.mjs';
import { sanitizeNewbornRunRow, listNewbornRuns, deleteNewbornRun, deleteNewbornRunsBulk, clearFailedAndEmptyNewbornRuns } from '../modules/newborn/queries.mjs';
import { getNewbornIdeaPageIntelligence } from '../modules/newborn/launchpad.mjs';
import { buildNewbornKeywordCluster, enrichClusterRemainingVolumes } from '../modules/newborn/cluster-builder.mjs';
import { getNewbornRunById, enqueueNewbornRun, cancelNewbornRun, createFleetBackedNewbornRun } from '../modules/newborn/run-queue.mjs';
import { jsonResponse, methodNotAllowedResponse, clampLimit, checkPinterestCircuitBreaker, redactSecrets } from '../http/security-and-response.mjs';
import {
  deepMergePlain, buildHuntOverridesFromBody, computeEstimatedPinBudget, resolveExecutionMode,
  resolveOptionalFolderInWorkspace, resolveNewbornFolderInput, resolveNewbornRunInput, resolveNewbornClusterInput,
  sendDirectModeCircuitBreaker, handleNewbornRouteError, validateNewbornQueryOwnership,
  assertOptionalSettingsPlainObject, validateOptionalNewbornRuleProfile, parseDeleteNewbornRunsTarget
} from './newborn-helpers.mjs';

const buildRouterOpts = (env) => ({ env, ...(typeof env?.NEWBORN_FETCH_IMPL === 'function' ? { fetchImpl: env.NEWBORN_FETCH_IMPL } : {}) });
const invalidRunIdResp = (rawRunId) => jsonResponse({ success: false, error: 'BAD_REQUEST', message: `Invalid run ID "${rawRunId}". Expected a positive integer.` }, 400, -1);
const sanitizeDispatchPayload = (res) => (res && typeof res === 'object' && res.run ? { ...res, run: sanitizeNewbornRunRow(res.run) } : res);

async function dispatchHuntExecution({
  sql, workspaceId, env, ctx, reply, body,
  runType, keywordsCount, estimatedPins, defaultShards,
  fleetOpts, directOpts, fleetErrorMsg, extraFields = {}
}) {
  assertOptionalSettingsPlainObject(body);
  const profileId = await validateOptionalNewbornRuleProfile(sql, body, workspaceId, {
    additionalSources: [body?.settings, body?.settings_overrides, body?.overrides]
  });
  const wsSettings = sql ? await getWorkspaceSettings(sql, workspaceId).catch(() => null) : null;
  const relatedPinsStatus = buildRelatedPinsStatus(wsSettings?.pin_graph_rules);
  const enableRelatedPins = body?.enable_related_pins !== undefined
    ? Boolean(body.enable_related_pins)
    : (body?.enableRelatedPins !== undefined ? Boolean(body.enableRelatedPins) : null);

  const computedEstimatedPins = typeof estimatedPins === 'function' ? estimatedPins(wsSettings) : estimatedPins;
  const explicitRequestedMode = body?.execution_mode ?? body?.executionMode ?? null;
  const effectiveRequestedMode = explicitRequestedMode || wsSettings?.execution_mode || 'fleet';
  const modeDecision = resolveExecutionMode({ requestedMode: effectiveRequestedMode, keywordsCount, estimatedPins: computedEstimatedPins, env });
  if (modeDecision.error) {
    return jsonResponse({ success: false, error: modeDecision.error, message: modeDecision.message }, modeDecision.status || 400, -1);
  }
  const folderId = body?.folder_id ?? null;

  if (modeDecision.mode === 'fleet') {
    const parsedShards = (typeof body?.shards === 'number' || typeof body?.shards === 'string') ? Number(body.shards) : NaN;
    const requestedShards = Number.isFinite(parsedShards) && parsedShards > 0
      ? Math.min(20, Math.max(1, parsedShards))
      : Math.min(20, Math.max(1, defaultShards));
    const fleetRes = await createFleetBackedNewbornRun(sql, { runType, profileId, folderId, workspaceId, shards: requestedShards, env, ...fleetOpts });
    if (!fleetRes.ok) {
      return jsonResponse({ success: false, error: fleetRes.error || 'DISPATCH_FAILED', message: fleetRes.message || fleetErrorMsg }, fleetRes.status || 502, -1);
    }
    return jsonResponse({
      success: true,
      estimated_pins: computedEstimatedPins,
      related_pins_status: fleetRes.related_pins_status || relatedPinsStatus,
      ...extraFields,
      ...sanitizeDispatchPayload(fleetRes)
    }, 202, -1);
  }

  const cb = await checkPinterestCircuitBreaker(env);
  if (cb?.active) return sendDirectModeCircuitBreaker(cb, reply);

  const queued = await enqueueNewbornRun(sql, {
    runType, profileId, folderId, workspaceId, enableRelatedPins,
    routerOptions: buildRouterOpts(env), env, ctx, ...directOpts
  });
  return jsonResponse({
    success: true,
    estimated_pins: computedEstimatedPins,
    related_pins_status: queued.related_pins_status || relatedPinsStatus,
    ...extraFields,
    ...sanitizeDispatchPayload(queued)
  }, 202, -1);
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
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const body = request.body === null ? null : await request.json().catch(() => null);
    try {
      const target = parseDeleteNewbornRunsTarget(body, searchParams);
      if (target.mode === 'invalid') {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: target.message }, 400, -1);
      }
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

  // 1B. POST /api/newborn/runs/clear-empty
  app.post('/api/newborn/runs/clear-empty', async (request) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    try {
      const folderRow = await resolveNewbornFolderInput(sql, body, searchParams, workspaceId);
      const res = await clearFailedAndEmptyNewbornRuns(sql, { workspaceId, folderId: folderRow ? folderRow.id : null });
      return jsonResponse({ success: true, ...res }, 200, -1);
    } catch (err) {
      return await handleNewbornRouteError(err, env);
    }
  });

  // 1C. POST /api/newborn/runs/bulk-delete
  app.post('/api/newborn/runs/bulk-delete', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const target = parseDeleteNewbornRunsTarget(body, null);
    if (target.mode !== 'bulk') {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: target.message || 'Provide a non-empty array of valid positive integer run IDs.' }, 400, -1);
    }
    const res = await deleteNewbornRunsBulk(sql, target.runIds, { workspaceId });
    if (!res.ok) {
      return jsonResponse({ success: false, error: res.error || 'BAD_REQUEST', message: res.message || 'Failed to bulk-delete selected Past Hunts.' }, res.status || 400, -1);
    }
    return jsonResponse({ success: true, ...res }, 200, -1);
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
  app.get('/api/newborn/runs/:id', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const rawRunId = String(request.params?.id || '').trim();
    if (rawRunId === 'clear-empty' || rawRunId === 'bulk-delete') return methodNotAllowedResponse('POST, OPTIONS');
    const ownership = await validateNewbornQueryOwnership(sql, searchParams, workspaceId);
    if (!ownership.ok) return jsonResponse({ success: false, error: ownership.error, message: ownership.message }, ownership.status, -1);
    const runId = parseStrictPositiveInt(rawRunId);
    if (runId === null) return invalidRunIdResp(rawRunId);
    const lite = searchParams.get('lite') === '1' || searchParams.get('lite') === 'true';
    const run = await getNewbornRunById(sql, runId, { lite, workspaceId });
    if (!run) return jsonResponse({ success: false, error: 'NOT_FOUND', message: `Newborn run #${runId} not found.` }, 404, -1);
    return jsonResponse({ success: true, run: sanitizeNewbornRunRow(run) }, 200, -1);
  });

  app.delete('/api/newborn/runs/:id', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const rawRunId = String(request.params?.id || '').trim();
    if (rawRunId === 'clear-empty' || rawRunId === 'bulk-delete') return methodNotAllowedResponse('POST, OPTIONS');
    const ownership = await validateNewbornQueryOwnership(sql, searchParams, workspaceId);
    if (!ownership.ok) return jsonResponse({ success: false, error: ownership.error, message: ownership.message }, ownership.status, -1);
    const runId = parseStrictPositiveInt(rawRunId);
    if (runId === null) return invalidRunIdResp(rawRunId);
    const delRes = await deleteNewbornRun(sql, runId, { workspaceId });
    if (!delRes.ok) {
      return jsonResponse({ success: false, error: delRes.error || 'DELETE_FAILED', message: delRes.message || `Failed to delete Hunt #${runId}.` }, delRes.status || 400, -1);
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
    const folderId = searchParams.get('folder_id') || null;
    const result = await getNewbornIdeaPageIntelligence(q, {
      country,
      routerOptions: buildRouterOpts(env),
      env,
      sql,
      workspaceId,
      folderId
    });
    return jsonResponse({ success: true, ...result }, 200, -1);
  });

  // 3A. POST /api/newborn/cluster/build
  app.post('/api/newborn/cluster/build', async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    try {
      const folderRow = await resolveNewbornFolderInput(sql, body, null, workspaceId);
      const seedKeyword = toSafePrimitiveString(body?.seed_keyword ?? body?.keyword ?? body?.query).trim();
      if (!seedKeyword) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Provide a non-empty "seed_keyword" to build a keyword cluster.' }, 400, -1);
      const clusterCountry = (body?.country === undefined || body?.country === null || typeof body.country === 'string') ? normalizeTrendCountry(body?.country, { defaultCountry: 'US' }) : null;
      if (!clusterCountry) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Invalid country code. Must be a 2-letter ISO-3166 alpha-2 code (e.g. US).' }, 400, -1);
      const cb = await checkPinterestCircuitBreaker(env);
      if (cb?.active) return sendDirectModeCircuitBreaker(cb, reply);
      const cluster = await buildNewbornKeywordCluster(sql, {
        workspaceId, folderId: folderRow ? folderRow.id : null, seedKeyword, country: clusterCountry,
        l1Interest: body?.l1_interest ?? body?.interest ?? 'all',
        includeTerms: body?.include_terms ?? body?.includeTerms ?? [],
        excludeTerms: body?.exclude_terms ?? body?.excludeTerms ?? [],
        enrichLimit: body?.enrich_limit ?? body?.enrichLimit ?? 20, routerOptions: buildRouterOpts(env), env
      });
      return jsonResponse({ success: true, cluster, related_pins_status: cluster.related_pins_status }, 200, -1);
    } catch (err) {
      return await handleNewbornRouteError(err, env);
    }
  });

  // 3B. POST /api/newborn/cluster/enrich
  app.post('/api/newborn/cluster/enrich', async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    try {
      const rawBatchLimit = body?.batch_limit ?? body?.limit;
      if (rawBatchLimit !== undefined && rawBatchLimit !== null && rawBatchLimit !== '' && parseStrictPositiveInt(rawBatchLimit) === null) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer batch_limit is required.' }, 400, -1);
      }
      const clusterRow = await resolveNewbornClusterInput(sql, body, null, workspaceId, { required: true });
      const cb = await checkPinterestCircuitBreaker(env);
      if (cb?.active) return sendDirectModeCircuitBreaker(cb, reply);
      const cluster = await enrichClusterRemainingVolumes(sql, clusterRow.id, {
        workspaceId, batchLimit: rawBatchLimit ?? 40,
        retryKeywords: Array.isArray(body?.retry_keywords) ? body.retry_keywords : (Array.isArray(body?.retryKeywords) ? body.retryKeywords : null),
        retryErrorsOnly: Boolean(body?.retry_errors ?? body?.retryErrors), routerOptions: buildRouterOpts(env), env
      });
      return jsonResponse({ success: true, cluster }, 200, -1);
    } catch (err) {
      return await handleNewbornRouteError(err, env);
    }
  });

  // 3C. POST /api/newborn/cluster/hunt
  app.post('/api/newborn/cluster/hunt', async (request, reply) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    try {
      const clusterRow = await resolveNewbornClusterInput(sql, body, null, workspaceId, { required: false });
      const clusterId = clusterRow ? clusterRow.id : null;
      const folderRow = await resolveNewbornFolderInput(sql, body, null, workspaceId, {
        requireEnabled: true,
        fallbackFolderId: clusterRow?.folder_id ?? null
      });
      const effectiveFolderId = folderRow ? folderRow.id : null;
      const rawSelected = Array.isArray(body?.keywords)
        ? body.keywords
        : (Array.isArray(body?.seed_queries)
          ? body.seed_queries
          : (Array.isArray(clusterRow?.keywords) ? clusterRow.keywords : []));
      const selectedKeywords = Array.from(new Set(
        rawSelected.map((k) => toSafePrimitiveString(typeof k === 'string' ? k : (k?.keyword || k?.term)).trim().toLowerCase()).filter(Boolean)
      ));
      if (selectedKeywords.length === 0) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Select at least 1 keyword to launch a Cluster Newborn Hunt.' }, 400, -1);
      }
      const effectiveBody = effectiveFolderId !== null ? { ...body, folder_id: effectiveFolderId } : { ...body, folder_id: null };
      const baseOverrides = buildHuntOverridesFromBody(effectiveBody, { isSnowball: false }) || {};
      const clusterOverrides = deepMergePlain(baseOverrides, { discovery: { max_queries_per_run: Math.max(selectedKeywords.length, 25) } });
      return await dispatchHuntExecution({
        sql, workspaceId, env, ctx, reply, body: effectiveBody,
        runType: 'discovery',
        keywordsCount: selectedKeywords.length,
        estimatedPins: (wsSettings) => computeEstimatedPinBudget(effectiveBody, selectedKeywords.length, wsSettings),
        defaultShards: selectedKeywords.length,
        fleetOpts: { seedQueries: selectedKeywords, selectedKeywords, clusterId, settingsOverrides: clusterOverrides },
        directOpts: { seedQueries: selectedKeywords, clusterId, settingsOverrides: clusterOverrides },
        fleetErrorMsg: 'Failed to dispatch Fleet Cluster Hunt.',
        extraFields: { cluster_id: clusterId, selected_keywords_count: selectedKeywords.length }
      });
    } catch (err) {
      return await handleNewbornRouteError(err, env);
    }
  });

  // 4A. POST /api/newborn/discover
  app.post('/api/newborn/discover', async (request, reply) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    try {
      const folderRow = await resolveNewbornFolderInput(sql, body, null, workspaceId, { requireEnabled: true });
      const effectiveBody = folderRow ? { ...body, folder_id: folderRow.id } : body;
      const rawInputs = [
        ...(Array.isArray(body?.seed_queries) ? body.seed_queries : []),
        ...(Array.isArray(body?.queries) ? body.queries : []),
        ...(body?.query !== undefined && body?.query !== null ? [body.query] : []),
        ...(body?.seed_input !== undefined && body?.seed_input !== null ? [body.seed_input] : [])
      ];
      if (rawInputs.some((item) => item !== null && item !== undefined && typeof item !== 'string' && typeof item !== 'number')) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Invalid query or seed_queries input.' }, 400, -1);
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
      const mergedOverrides = buildHuntOverridesFromBody(effectiveBody, { isSnowball: false });
      const effectiveOverrides = dedupedQueries.length > 25
        ? deepMergePlain(mergedOverrides || {}, { discovery: { max_queries_per_run: dedupedQueries.length } })
        : mergedOverrides;
      return await dispatchHuntExecution({
        sql, workspaceId, env, ctx, reply, body: effectiveBody,
        runType: 'discovery',
        keywordsCount: parsedQueries.length,
        estimatedPins: (wsSettings) => computeEstimatedPinBudget(effectiveBody, Math.max(1, parsedQueries.length), wsSettings),
        defaultShards: Math.max(1, dedupedQueries.length || parsedBoards.length || 1),
        fleetOpts: { seedQueries: dedupedQueries, seedBoards: parsedBoards, seedPinIds: parsedPinIds, selectedKeywords: dedupedQueries, settingsOverrides: effectiveOverrides },
        directOpts: { seedQueries: dedupedQueries, seedPinIds: parsedPinIds, seedBoards: parsedBoards, settingsOverrides: effectiveOverrides },
        fleetErrorMsg: 'Failed to dispatch Fleet Discovery Hunt.'
      });
    } catch (err) {
      return await handleNewbornRouteError(err, env);
    }
  });

  // 4B. POST /api/newborn/snowball
  app.post('/api/newborn/snowball', async (request, reply) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    try {
      const folderRow = await resolveNewbornFolderInput(sql, body, null, workspaceId, { requireEnabled: true });
      const effectiveBody = folderRow ? { ...body, folder_id: folderRow.id } : body;
      const rawPinIds = body?.seed_pin_ids ?? body?.pin_ids ?? (body?.pin_id !== undefined ? [body.pin_id] : []);
      const pinArr = Array.isArray(rawPinIds) ? rawPinIds : [rawPinIds];
      if (pinArr.some((id) => id !== null && id !== undefined && typeof id !== 'string' && typeof id !== 'number')) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Invalid pin_id value.' }, 400, -1);
      }
      const seedPinIds = Array.from(new Set(pinArr.map((id) => toSafePrimitiveString(id).trim()).filter(Boolean)));
      const mergedOverrides = buildHuntOverridesFromBody(effectiveBody, { isSnowball: true });
      const rawTargetPerSeed = body?.target_pins ?? body?.paths?.related?.target_pins ?? body?.paths?.related_pins?.target_pins ?? 200;
      const targetPerSeed = Math.max(10, Math.min(2000, ((typeof rawTargetPerSeed === 'number' || typeof rawTargetPerSeed === 'string') && Number(rawTargetPerSeed)) || 200));
      return await dispatchHuntExecution({
        sql, workspaceId, env, ctx, reply, body: effectiveBody,
        runType: 'snowball',
        keywordsCount: seedPinIds.length,
        estimatedPins: Math.max(1, seedPinIds.length || 1) * targetPerSeed,
        defaultShards: Math.max(1, seedPinIds.length || 1),
        fleetOpts: { seedPinIds, settingsOverrides: mergedOverrides },
        directOpts: { seedPinIds, settingsOverrides: mergedOverrides },
        fleetErrorMsg: 'Failed to dispatch Fleet Related Pins Snowball.'
      });
    } catch (err) {
      return await handleNewbornRouteError(err, env);
    }
  });

  // 4C. POST /api/newborn/auto-run
  app.post('/api/newborn/auto-run', async (request, reply) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    try {
      const folderRow = await resolveNewbornFolderInput(sql, body, null, workspaceId, { requireEnabled: true });
      const effectiveBody = folderRow ? { ...body, folder_id: folderRow.id } : body;
      const seedQueries = Array.isArray(body?.seed_queries) ? body.seed_queries : [];
      if (seedQueries.some((q) => q !== null && q !== undefined && typeof q !== 'string' && typeof q !== 'number')) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Invalid seed_queries input.' }, 400, -1);
      }
      const mergedOverrides = buildHuntOverridesFromBody(effectiveBody, { isSnowball: false });
      return await dispatchHuntExecution({
        sql, workspaceId, env, ctx, reply, body: effectiveBody,
        runType: 'auto_cycle',
        keywordsCount: seedQueries.length,
        estimatedPins: (wsSettings) => computeEstimatedPinBudget(effectiveBody, Math.max(1, seedQueries.length), wsSettings),
        defaultShards: Math.max(1, seedQueries.length || 1),
        fleetOpts: { seedQueries, settingsOverrides: mergedOverrides },
        directOpts: {
          force: Boolean(body?.force),
          forceDiscovery: Boolean(body?.force_discovery),
          forceWatchlist: Boolean(body?.force_watchlist),
          seedQueries
        },
        fleetErrorMsg: 'Failed to dispatch Fleet Autonomous Newborn Cycle.'
      });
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
    const modeInput = body?.mode ? body.mode.trim() : 'auto_cycle';
    const modeCheck = validateWorkflowChoiceInputs('newborn-hunter.yml', { mode: modeInput });
    if (!modeCheck.ok) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: modeCheck.message }, 400, -1);
    }
    let validatedRunId = '';
    let validatedClusterId = '';
    let validatedProfileSlug = '';
    try {
      assertOptionalSettingsPlainObject(body);
      const runRow = await resolveNewbornRunInput(sql, body, null, workspaceId);
      if (runRow) validatedRunId = String(runRow.id);
      const clusterRow = await resolveNewbornClusterInput(sql, body, null, workspaceId, { required: false });
      if (clusterRow) validatedClusterId = String(clusterRow.id);
      const resolvedProfile = await validateOptionalNewbornRuleProfile(sql, body, workspaceId, {
        returnDetails: true,
        additionalSources: [body?.settings, body?.settings_overrides, body?.overrides]
      });
      if (resolvedProfile) validatedProfileSlug = String(resolvedProfile.slug || resolvedProfile.id || '');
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
        profile: validatedProfileSlug || toSafePrimitiveString(body?.profile), query: toSafePrimitiveString(body?.query),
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
