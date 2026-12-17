/**
 * src/routes/newborn-candidates-routes.mjs
 *
 * Native Fastify Route Plugin for Newborn Overview, Candidates, Promotions & Clusters.
 * Zero rookie subsystem routes or branches.
 */

import { parseStrictPositiveInt } from '../modules/workspaces/entity-lifecycle.mjs';
import {
  getNewbornOverview,
  listNewbornCandidates,
  listNewbornDailyCatch,
  updateNewbornCandidateStage,
  deleteNewbornCandidate
} from '../modules/newborn/queries.mjs';
import { fetchNewbornCandidateAccounts } from '../modules/newborn/launchpad.mjs';
import {
  listNewbornKeywordClusters,
  getNewbornKeywordClusterById
} from '../modules/newborn/cluster-builder.mjs';
import { promoteNewbornCandidates } from '../modules/newborn/promotions.mjs';
import { runModularKeywordIntake } from '../modules/keywords/intake-orchestrator.mjs';
import { invalidateWorkspaceCaches } from '../lib/cache-registry.mjs';
import { hasForceRefreshQuery } from '../http/conditional-cache.mjs';
import {
  jsonResponse,
  methodNotAllowedResponse,
  clampLimit,
  buildCanonicalCacheKey,
  getCachedOrFetch,
  invalidateEdgeCache,
  redactSecrets
} from '../http/security-and-response.mjs';
import {
  validateNewbornQueryOwnership,
  resolveNewbornFolderInput,
  resolveNewbornRunInput,
  handleNewbornRouteError
} from './newborn-helpers.mjs';
import {
  getSqlInstanceTag,
  hasNonPrimitivePinList,
  hasOwn,
  isPlainObj,
  parsePaginationParams,
  resolveEffectiveWorkspaceId
} from './route-helpers.mjs';

async function bustNewbornMutationCaches(workspaceId) {
  const effectiveWid = resolveEffectiveWorkspaceId(workspaceId);
  invalidateWorkspaceCaches(effectiveWid, { scopes: ['folders', 'newborn'] });
  await invalidateEdgeCache(`ws:${effectiveWid}:newborn`, `ws:${effectiveWid}:folders`).catch(() => {});
}

export async function newbornCandidatesRoutesPlugin(app) {
  const guardOwnership = async (sql, searchParams, workspaceId) => {
    const ownership = await validateNewbornQueryOwnership(sql, searchParams, workspaceId);
    return ownership.ok ? null : jsonResponse({ success: false, error: ownership.error, message: ownership.message }, ownership.status, -1);
  };

  const runCandidateAccountsFetch = async (sql, workspaceId, env, pinIds) => {
    const result = await fetchNewbornCandidateAccounts(sql, pinIds, {
      workspaceId,
      routerOptions: { env, ...(typeof env?.NEWBORN_FETCH_IMPL === 'function' ? { fetchImpl: env.NEWBORN_FETCH_IMPL } : {}) },
      env
    });
    if (!result.ok) {
      return jsonResponse({ success: false, error: result.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message: result.message }, result.status || 400, -1);
    }
    return jsonResponse({ success: true, ...result }, 200, -1);
  };

  // 1. GET /api/newborn/overview
  app.get('/api/newborn/overview', async (request) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const errRes = await guardOwnership(sql, searchParams, workspaceId);
    if (errRes) return errRes;
    const folderId = searchParams.get('folder_id') || null;
    const forceRefresh = hasForceRefreshQuery(request);
    const cacheKey = buildCanonicalCacheKey(`ws:${workspaceId}:newborn:overview`, {
      folder_id: folderId || '',
      sql_tag: getSqlInstanceTag(sql)
    });
    const payload = await getCachedOrFetch(
      cacheKey,
      () => getNewbornOverview(sql, env, { workspaceId, folderId }),
      10_000,
      30_000,
      { forceRefresh }
    );
    return jsonResponse(payload, 200, forceRefresh ? 0 : 10);
  });

  // 2. GET /api/newborn/candidates
  app.get('/api/newborn/candidates', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const errRes = await guardOwnership(sql, searchParams, workspaceId);
    if (errRes) return errRes;
    const { limit, offset } = parsePaginationParams(searchParams, { defaultLimit: 10, maxLimit: 500 });
    const filters = {
      workspace_id: workspaceId,
      run_id: searchParams.get('run_id') || null,
      folder_id: searchParams.get('folder_id') || null,
      stage: searchParams.get('stage') || null,
      surface: searchParams.get('surface') || null,
      provenance: searchParams.get('provenance') || null,
      creation_method: searchParams.get('creation_method') || null,
      repin_filter: searchParams.get('repin_filter') || null,
      golden_only: searchParams.get('golden_only') || searchParams.get('golden') || null,
      link_filter: searchParams.get('link_filter') || null,
      linkless_only: searchParams.get('linkless_only') || searchParams.get('linkless') || null,
      qualified_only: searchParams.get('qualified_only') || null,
      min_golden_score: searchParams.get('min_golden_score') || null,
      min_saves: searchParams.get('min_saves') || searchParams.get('min_save_count') || null,
      min_repins: searchParams.get('min_repins') || searchParams.get('min_repin_count') || null,
      max_age_days: searchParams.get('max_age_days') || null,
      annotation: searchParams.get('annotation') || null,
      search: searchParams.get('search') || searchParams.get('q') || '',
      sort: searchParams.get('sort') || 'repins',
      limit,
      offset
    };
    const cacheKey = buildCanonicalCacheKey(`ws:${workspaceId}:newborn:candidates`, searchParams);
    const bypassCache = Boolean(
      filters.run_id || filters.folder_id || filters.annotation ||
      (filters.link_filter && filters.link_filter !== 'all') || filters.linkless_only
    );
    const data = bypassCache
      ? await listNewbornCandidates(sql, filters)
      : await getCachedOrFetch(cacheKey, () => listNewbornCandidates(sql, filters), 10_000);
    return jsonResponse({ success: true, ...data }, 200, 10);
  });

  // 2A-bis. GET /api/newborn/daily-catch
  app.get('/api/newborn/daily-catch', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const errRes = await guardOwnership(sql, searchParams, workspaceId);
    if (errRes) return errRes;
    const { limit, offset } = parsePaginationParams(searchParams, { defaultLimit: 10, maxLimit: 500 });
    const data = await listNewbornDailyCatch(sql, { workspaceId, folderId: searchParams.get('folder_id') || null, limit, offset });
    return jsonResponse({ success: true, ...data }, 200, 15);
  });

  // 2B. POST /api/newborn/candidates/stage
  app.post('/api/newborn/candidates/stage', async (request) => {
    const { sql, workspaceId, env } = request.paeApi;
    const body = await request.json();
    const rawPins = body?.pin_ids ?? body?.pinIds ?? (body?.pin_id !== undefined ? [body.pin_id] : []);
    if (hasNonPrimitivePinList(rawPins) || typeof body?.stage !== 'string') {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid pin_ids and stage string are required.' }, 400, -1);
    }
    try {
      const result = await updateNewbornCandidateStage(sql, rawPins, body.stage, { workspaceId });
      await bustNewbornMutationCaches(workspaceId);
      return jsonResponse({ success: true, ...result }, 200, -1);
    } catch (err) {
      return await handleNewbornRouteError(err, env);
    }
  });

  // 2C. POST /api/newborn/candidates/fetch-accounts
  app.post('/api/newborn/candidates/fetch-accounts', async (request) => {
    const { sql, workspaceId, env } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    try {
      const pinIds = body?.pin_ids ?? body?.pinIds ?? (body?.pin_id !== undefined ? [body.pin_id] : []);
      if (hasNonPrimitivePinList(pinIds)) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid pin_ids are required.' }, 400, -1);
      }
      return await runCandidateAccountsFetch(sql, workspaceId, env, pinIds);
    } catch (err) {
      return await handleNewbornRouteError(err, env);
    }
  });

  // 2D. POST /api/newborn/candidates/:pin_id/fetch-account
  app.post('/api/newborn/candidates/:pin_id/fetch-account', async (request) => {
    const { sql, workspaceId, env } = request.paeApi;
    try {
      return await runCandidateAccountsFetch(sql, workspaceId, env, [String(request.params?.pin_id || '').trim()]);
    } catch (err) {
      return await handleNewbornRouteError(err, env);
    }
  });

  // 2E. PATCH / DELETE /api/newborn/candidates/:pin_id
  app.patch('/api/newborn/candidates/:pin_id', async (request) => {
    const { sql, workspaceId, env } = request.paeApi;
    const pinId = String(request.params?.pin_id || '');
    if (pinId === 'stage' || pinId === 'fetch-accounts') return methodNotAllowedResponse('POST, OPTIONS');
    const body = await request.json();
    if (typeof body?.stage !== 'string') {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid stage string is required.' }, 400, -1);
    }
    try {
      const result = await updateNewbornCandidateStage(sql, [pinId], body.stage, { workspaceId });
      await bustNewbornMutationCaches(workspaceId);
      return jsonResponse({ success: true, ...result }, 200, -1);
    } catch (err) {
      return await handleNewbornRouteError(err, env);
    }
  });

  app.delete('/api/newborn/candidates/:pin_id', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const pinId = String(request.params?.pin_id || '');
    if (pinId === 'stage' || pinId === 'fetch-accounts') return methodNotAllowedResponse('POST, OPTIONS');
    const errRes = await guardOwnership(sql, searchParams, workspaceId);
    if (errRes) return errRes;
    const result = await deleteNewbornCandidate(sql, [pinId], { workspaceId });
    await bustNewbornMutationCaches(workspaceId);
    return jsonResponse({ success: true, ...result }, 200, -1);
  });

  // 3. POST /api/newborn/promote (Pins only — Rookie subsystem removed)
  app.post('/api/newborn/promote', async (request) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const body = await request.json();
    const pinIds = body?.pin_ids ?? body?.pinIds ?? (body?.pin_id !== undefined ? [body.pin_id] : []);

    if (hasOwn(body, 'destinations') && body.destinations !== undefined && !isPlainObj(body.destinations)) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: '"destinations" must be a JSON object.' }, 400, -1);
    }
    let verifiedFolder = null;
    try {
      verifiedFolder = await resolveNewbornFolderInput(sql, body, null, workspaceId, {
        keys: ['folder_id', 'folderId', 'promote_to_campaign_folder_id'],
        additionalSources: [body?.destinations]
      });
      await resolveNewbornRunInput(sql, body, null, workspaceId);
    } catch (err) {
      return await handleNewbornRouteError(err, env);
    }

    if (!Array.isArray(pinIds) || pinIds.length === 0 || hasNonPrimitivePinList(pinIds)) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Provide at least one valid "pin_ids" entry to promote.' }, 400, -1);
    }
    const nonStrOpt = (v) => v !== undefined && v !== null && typeof v !== 'string';
    if (
      nonStrOpt(body?.source) ||
      nonStrOpt(body?.notes) ||
      nonStrOpt(body?.keyword) ||
      nonStrOpt(body?.destinations?.keyword) ||
      nonStrOpt(body?.new_folder_name) ||
      nonStrOpt(body?.newFolderName) ||
      nonStrOpt(body?.destinations?.new_folder_name)
    ) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'source, notes, keyword, and new_folder_name must be strings.' }, 400, -1);
    }
    if (nonStrOpt(body?.execution_mode)) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'execution_mode must be a string.' }, 400, -1);
    }
    const explicitExecMode = typeof body?.execution_mode === 'string' && body.execution_mode.trim() ? body.execution_mode.trim() : null;
    const rawNewFolderName = body?.new_folder_name ?? body?.newFolderName ?? body?.destinations?.new_folder_name ?? null;
    const cleanNewFolderName = typeof rawNewFolderName === 'string' && rawNewFolderName.trim() ? rawNewFolderName.trim() : null;
    const resolvedDestinations = body?.destinations
      ? {
          ...body.destinations,
          ...(cleanNewFolderName ? { new_folder_name: cleanNewFolderName } : {})
        }
      : {
          promote_to_daily_ssot: body?.promote_to_daily_ssot !== false,
          promote_to_campaign_folder_id: body?.folder_id ?? body?.folderId ?? body?.promote_to_campaign_folder_id ?? null,
          ...(cleanNewFolderName ? { new_folder_name: cleanNewFolderName } : {}),
          promote_top_annotation_as_keyword: Boolean(body?.promote_top_annotation_as_keyword || body?.keyword),
          keyword: body?.keyword || null,
          promote_to_cluster_seeds: Boolean(body?.promote_to_cluster_seeds)
        };

    let pinsResult;
    try {
      pinsResult = await promoteNewbornCandidates(sql, {
        pinIds, workspaceId,
        destinations: resolvedDestinations,
        source: body?.source || 'manual',
        notes: body?.notes || '',
        executionMode: explicitExecMode,
        env, ctx, verifiedFolder,
        runKeywordIntakeFn: runModularKeywordIntake
      });
    } catch (err) {
      const status = err?.status ?? err?.statusCode;
      if (status === 429 && err?.code === 'PINTEREST_RATE_LIMITED') {
        return jsonResponse({ success: false, error: 'PINTEREST_RATE_LIMITED', message: redactSecrets(err.message), retry_after: err.retryAfter }, 429, -1);
      }
      if (status === 400 || status === 404 || status === 409 || status === 502 || status === 503) {
        const defaultCode = status === 400 ? 'BAD_REQUEST' : (status === 404 ? 'NOT_FOUND' : (status === 409 ? 'CONFLICT' : (status === 503 ? 'GITHUB_TOKEN_MISSING' : 'GITHUB_DISPATCH_FAILED')));
        return jsonResponse({
          success: false, error: err.code || defaultCode, ...(err?.code ? { code: err.code } : {}), message: redactSecrets(err.message),
          ...(err.partial_dispatch ? { partial_dispatch: true } : {})
        }, status, -1);
      }
      throw err;
    }

    if (pinsResult?.status === 404) {
      return jsonResponse({ success: false, error: 'NOT_FOUND', message: pinsResult.message }, 404, -1);
    }
    const effectiveWid = resolveEffectiveWorkspaceId(workspaceId);
    await Promise.all([
      Promise.resolve(invalidateEdgeCache(`ws:${effectiveWid}:newborn`)).catch(() => {}),
      Promise.resolve(invalidateEdgeCache(`ws:${effectiveWid}:folders`)).catch(() => {})
    ]);
    return jsonResponse({ success: true, pins: pinsResult }, 200, -1);
  });

  // 5A. GET /api/newborn/clusters
  app.get('/api/newborn/clusters', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const errRes = await guardOwnership(sql, searchParams, workspaceId);
    if (errRes) return errRes;
    const clusters = await listNewbornKeywordClusters(sql, {
      limit: clampLimit(searchParams.get('limit'), 20, 100),
      workspaceId,
      folderId: searchParams.get('folder_id') || null
    });
    return jsonResponse({ success: true, clusters }, 200, 15);
  });

  // 5B. GET /api/newborn/clusters/:id
  app.get('/api/newborn/clusters/:id', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const rawId = String(request.params?.id || '').trim();
    const clusterId = parseStrictPositiveInt(rawId);
    if (clusterId === null) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: `Invalid cluster ID "${rawId}". Expected a positive integer.` }, 400, -1);
    }
    const errRes = await guardOwnership(sql, searchParams, workspaceId);
    if (errRes) return errRes;
    const cluster = await getNewbornKeywordClusterById(sql, clusterId, { workspaceId });
    if (!cluster) return jsonResponse({ success: false, error: 'NOT_FOUND', message: `Keyword cluster #${clusterId} not found.` }, 404, -1);
    return jsonResponse({ success: true, cluster }, 200, 15);
  });
}
