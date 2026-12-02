/**
 * src/routes/newborn-candidates-routes.mjs
 *
 * Native Fastify Route Plugin for Newborn Overview, Candidates, Crossover, Promotions & Clusters:
 * - GET /api/newborn, GET /api/newborn/overview
 * - GET /api/newborn/candidates
 * - POST /api/newborn/candidates/stage
 * - POST /api/newborn/candidates/fetch-accounts
 * - POST /api/newborn/candidates/:pin_id/fetch-account
 * - GET / PATCH / DELETE /api/newborn/candidates/:pin_id
 * - GET /api/newborn/crossover
 * - POST /api/newborn/promote
 * - GET /api/newborn/clusters, GET /api/newborn/clusters/:id
 * (Retired `/api/newborn/rookies` and `/api/newborn/anchors` omitted.)
 */

import { CircuitBreakerOpenError } from '../core/pinterest/client.mjs';
import { assertFolderInWorkspace } from '../modules/workspaces/context.mjs';
import {
  getNewbornOverview,
  listNewbornCandidates,
  getNewbornCandidateDossier,
  updateNewbornCandidateStage,
  deleteNewbornCandidate,
  getNewbornCrossoverReport
} from '../modules/newborn/queries.mjs';
import { fetchNewbornCandidateAccounts } from '../modules/newborn/launchpad.mjs';
import {
  listNewbornKeywordClusters,
  getNewbornKeywordClusterById
} from '../modules/newborn/cluster-builder.mjs';
import {
  promoteNewbornCandidates,
  promoteNewbornRookies
} from '../modules/newborn/promotions.mjs';
import {
  jsonResponse,
  methodNotAllowedResponse,
  clampLimit,
  buildCanonicalCacheKey,
  getCachedOrFetch,
  invalidateEdgeCache,
  tripPinterestCircuitBreaker,
  redactSecrets
} from '../http/security-and-response.mjs';
import { validateNewbornQueryOwnership } from './newborn-helpers.mjs';

export async function newbornCandidatesRoutesPlugin(app) {
  // 1. GET /api/newborn & GET /api/newborn/overview — strictly no-store
  async function handleOverview(request) {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const ownership = await validateNewbornQueryOwnership(sql, searchParams, workspaceId);
    if (!ownership.ok) {
      return jsonResponse({ success: false, error: ownership.error, message: ownership.message }, ownership.status, -1);
    }
    const folderId = searchParams.get('folder_id') || null;
    const payload = await getNewbornOverview(sql, env, { workspaceId, folderId });
    return jsonResponse(payload, 200, -1);
  }
  app.get('/api/newborn', handleOverview);
  app.get('/api/newborn/overview', handleOverview);

  // 2. GET /api/newborn/candidates
  app.get('/api/newborn/candidates', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const ownership = await validateNewbornQueryOwnership(sql, searchParams, workspaceId);
    if (!ownership.ok) {
      return jsonResponse({ success: false, error: ownership.error, message: ownership.message }, ownership.status, -1);
    }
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
      rookie_only: searchParams.get('rookie_only') || searchParams.get('rookie') || null,
      link_filter: searchParams.get('link_filter') || null,
      linkless_only: searchParams.get('linkless_only') || searchParams.get('linkless') || null,
      qualified_only: searchParams.get('qualified_only') || null,
      min_golden_score: searchParams.get('min_golden_score') || null,
      min_repins: searchParams.get('min_repins') || searchParams.get('min_repin_count') || null,
      max_age_days: searchParams.get('max_age_days') || null,
      annotation: searchParams.get('annotation') || null,
      search: searchParams.get('search') || searchParams.get('q') || '',
      sort: searchParams.get('sort') || 'repins',
      limit: clampLimit(searchParams.get('limit'), 50, 500),
      offset: Math.max(0, parseInt(searchParams.get('offset') || '0', 10) || 0)
    };
    const cacheKey = buildCanonicalCacheKey(`ws:${workspaceId}:newborn:candidates`, searchParams);
    const bypassCache = Boolean(
      filters.run_id ||
      filters.folder_id ||
      filters.annotation ||
      (filters.link_filter && filters.link_filter !== 'all') ||
      filters.linkless_only
    );
    const data = bypassCache
      ? await listNewbornCandidates(sql, filters)
      : await getCachedOrFetch(cacheKey, () => listNewbornCandidates(sql, filters), 10_000);
    return jsonResponse({ success: true, ...data }, 200, bypassCache ? -1 : 10);
  });

  // 2B. POST /api/newborn/candidates/stage
  app.post('/api/newborn/candidates/stage', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const body = await request.json();
    const pinIds = body?.pin_ids || body?.pinIds || (body?.pin_id ? [body.pin_id] : []);
    const result = await updateNewbornCandidateStage(sql, pinIds, body?.stage, { workspaceId });
    return jsonResponse({ success: true, ...result }, 200, -1);
  });

  // 2C. POST /api/newborn/candidates/fetch-accounts
  app.post('/api/newborn/candidates/fetch-accounts', async (request) => {
    const { sql, workspaceId, env } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    try {
      const pinIds = body?.pin_ids || body?.pinIds || (body?.pin_id ? [body.pin_id] : []);
      const result = await fetchNewbornCandidateAccounts(sql, pinIds, {
        workspaceId,
        routerOptions: { env, ...(typeof env?.NEWBORN_FETCH_IMPL === 'function' ? { fetchImpl: env.NEWBORN_FETCH_IMPL } : {}) },
        env
      });
      if (!result.ok) {
        return jsonResponse({
          success: false,
          error: result.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST',
          message: result.message
        }, result.status || 400, -1);
      }
      return jsonResponse({ success: true, ...result }, 200, -1);
    } catch (err) {
      if (err?.status >= 400 && err?.status < 500) {
        return jsonResponse({
          success: false,
          error: err.code || (err.status === 404 ? 'NOT_FOUND' : 'REQUEST_ERROR'),
          message: redactSecrets(err.message || 'Request error.')
        }, err.status, -1);
      }
      if (err?.status === 503 || err?.code === 'QUEUE_SATURATED') {
        return jsonResponse({
          success: false,
          error: err.code || 'SERVICE_UNAVAILABLE',
          message: redactSecrets(err.message || 'Newborn queue is busy. Please retry shortly.')
        }, 503, -1);
      }
      if (err instanceof CircuitBreakerOpenError || err?.name === 'CircuitBreakerOpenError') {
        await tripPinterestCircuitBreaker(env, 'Newborn CircuitBreakerOpenError', 300).catch(() => {});
        return jsonResponse({
          success: false,
          error: 'PINTEREST_RATE_LIMITED',
          message: redactSecrets(err.message || 'Pinterest rate-limit circuit breaker is open.')
        }, 429, -1);
      }
      throw err;
    }
  });

  // 2D. POST /api/newborn/candidates/:pin_id/fetch-account
  app.post('/api/newborn/candidates/:pin_id/fetch-account', async (request) => {
    const { sql, workspaceId, env } = request.paeApi;
    const pinId = String(request.params?.pin_id || '').trim();
    try {
      const result = await fetchNewbornCandidateAccounts(sql, [pinId], {
        workspaceId,
        routerOptions: { env, ...(typeof env?.NEWBORN_FETCH_IMPL === 'function' ? { fetchImpl: env.NEWBORN_FETCH_IMPL } : {}) },
        env
      });
      if (!result.ok) {
        return jsonResponse({
          success: false,
          error: result.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST',
          message: result.message
        }, result.status || 400, -1);
      }
      return jsonResponse({ success: true, ...result }, 200, -1);
    } catch (err) {
      if (err instanceof CircuitBreakerOpenError || err?.name === 'CircuitBreakerOpenError') {
        await tripPinterestCircuitBreaker(env, 'Newborn CircuitBreakerOpenError', 300).catch(() => {});
        return jsonResponse({
          success: false,
          error: 'PINTEREST_RATE_LIMITED',
          message: redactSecrets(err.message || 'Pinterest rate-limit circuit breaker is open.')
        }, 429, -1);
      }
      throw err;
    }
  });

  // 2E. GET / PATCH / DELETE /api/newborn/candidates/:pin_id
  app.get('/api/newborn/candidates/:pin_id', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const pinId = String(request.params?.pin_id || '');
    if (pinId === 'stage' || pinId === 'fetch-accounts') {
      return methodNotAllowedResponse('POST, OPTIONS');
    }
    const ownership = await validateNewbornQueryOwnership(sql, searchParams, workspaceId);
    if (!ownership.ok) {
      return jsonResponse({ success: false, error: ownership.error, message: ownership.message }, ownership.status, -1);
    }
    const dossier = await getNewbornCandidateDossier(sql, pinId, { workspaceId });
    if (!dossier) {
      return jsonResponse({
        success: false,
        error: 'NOT_FOUND',
        message: `Newborn candidate "${pinId}" not found.`
      }, 404, -1);
    }
    return jsonResponse({ success: true, ...dossier }, 200, -1);
  });

  app.patch('/api/newborn/candidates/:pin_id', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const pinId = String(request.params?.pin_id || '');
    if (pinId === 'stage' || pinId === 'fetch-accounts') {
      return methodNotAllowedResponse('POST, OPTIONS');
    }
    const body = await request.json();
    const result = await updateNewbornCandidateStage(sql, [pinId], body?.stage, { workspaceId });
    return jsonResponse({ success: true, ...result }, 200, -1);
  });

  app.delete('/api/newborn/candidates/:pin_id', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const pinId = String(request.params?.pin_id || '');
    if (pinId === 'stage' || pinId === 'fetch-accounts') {
      return methodNotAllowedResponse('POST, OPTIONS');
    }
    const ownership = await validateNewbornQueryOwnership(sql, searchParams, workspaceId);
    if (!ownership.ok) {
      return jsonResponse({ success: false, error: ownership.error, message: ownership.message }, ownership.status, -1);
    }
    const result = await deleteNewbornCandidate(sql, [pinId], { workspaceId });
    return jsonResponse({ success: true, ...result }, 200, -1);
  });

  // 3. GET /api/newborn/crossover
  app.get('/api/newborn/crossover', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const ownership = await validateNewbornQueryOwnership(sql, searchParams, workspaceId);
    if (!ownership.ok) {
      return jsonResponse({ success: false, error: ownership.error, message: ownership.message }, ownership.status, -1);
    }
    const runId = searchParams.get('run_id') || null;
    const folderId = searchParams.get('folder_id') || null;
    const stage = searchParams.get('stage') || null;
    const goldenOnly = searchParams.get('golden_only') === 'true';
    const linkFilter = searchParams.get('link_filter') || null;
    const linklessOnly = searchParams.get('linkless_only') === 'true' || searchParams.get('linkless') === 'true';
    const surface = searchParams.get('surface') || null;
    const creationMethod = searchParams.get('creation_method') || null;
    const repinFilter = searchParams.get('repin_filter') || null;
    const search = searchParams.get('search') || searchParams.get('q') || null;
    const limit = clampLimit(searchParams.get('limit'), 30, 100);

    const reportOpts = {
      workspaceId,
      runId,
      folderId,
      stage,
      goldenOnly,
      linkFilter,
      linklessOnly,
      surface,
      creationMethod,
      repinFilter,
      search,
      limit
    };
    const cacheKey = buildCanonicalCacheKey(`ws:${workspaceId}:newborn:crossover`, searchParams);
    const bypassCache = Boolean(
      runId ||
      folderId ||
      (linkFilter && linkFilter !== 'all') ||
      linklessOnly ||
      surface ||
      creationMethod ||
      repinFilter ||
      search
    );
    const report = bypassCache
      ? await getNewbornCrossoverReport(sql, reportOpts)
      : await getCachedOrFetch(cacheKey, () => getNewbornCrossoverReport(sql, reportOpts), 15_000);
    return jsonResponse({ success: true, ...report }, 200, bypassCache ? -1 : 15);
  });

  // 4. POST /api/newborn/promote
  app.post('/api/newborn/promote', async (request) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const body = await request.json();
    const pinIds = body?.pin_ids || body?.pinIds || (body?.pin_id ? [body.pin_id] : []);
    const usernames = body?.usernames || body?.rookies || (body?.username ? [body.username] : []);

    const targetFolderCandidates = [
      body?.folder_id,
      body?.promote_to_campaign_folder_id,
      body?.destinations?.promote_to_campaign_folder_id,
      body?.destinations?.folder_id
    ].filter((v) => v !== undefined && v !== null && String(v).trim() !== '');
    for (const candidateFolderId of targetFolderCandidates) {
      try {
        await assertFolderInWorkspace(sql, candidateFolderId, workspaceId);
      } catch (err) {
        return jsonResponse({
          success: false,
          error: err.status === 400 ? 'BAD_REQUEST' : 'NOT_FOUND',
          message: err.message
        }, err.status || 404, -1);
      }
    }

    if ((!Array.isArray(pinIds) || pinIds.length === 0) && (!Array.isArray(usernames) || usernames.length === 0)) {
      return jsonResponse({
        success: false,
        error: 'BAD_REQUEST',
        message: 'Provide at least one "pin_ids" or "usernames" entry to promote.'
      }, 400, -1);
    }

    const pinsResult = (Array.isArray(pinIds) && pinIds.length > 0)
      ? await promoteNewbornCandidates(sql, {
          pinIds,
          workspaceId,
          destinations: body?.destinations || {
            promote_to_daily_ssot: body?.promote_to_daily_ssot !== false,
            promote_to_campaign_folder_id: body?.folder_id ?? body?.promote_to_campaign_folder_id ?? null,
            promote_top_annotation_as_keyword: Boolean(body?.promote_top_annotation_as_keyword || body?.keyword),
            keyword: body?.keyword || null,
            promote_to_cluster_seeds: Boolean(body?.promote_to_cluster_seeds)
          },
          source: body?.source || 'manual',
          notes: body?.notes || '',
          env,
          ctx
        })
      : null;

    const rookiesResult = (Array.isArray(usernames) && usernames.length > 0)
      ? await promoteNewbornRookies(sql, {
          usernames,
          workspaceId,
          trackingMode: body?.tracking_mode || 'pulse_only',
          folderId: body?.folder_id ?? null,
          source: body?.source || 'manual',
          env,
          ctx
        })
      : null;

    if (pinsResult?.status === 404 && !rookiesResult) {
      return jsonResponse({ success: false, error: 'NOT_FOUND', message: pinsResult.message }, 404, -1);
    }
    if (rookiesResult?.status === 404 && !pinsResult) {
      return jsonResponse({ success: false, error: 'NOT_FOUND', message: rookiesResult.message }, 404, -1);
    }

    const effectiveWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : 1;
    await Promise.all([
      Promise.resolve(invalidateEdgeCache('newborn')).catch(() => {}),
      Promise.resolve(invalidateEdgeCache('folders')).catch(() => {}),
      ...(Array.isArray(pinIds) ? pinIds.slice(0, 100) : []).map((pid) => {
        const cleanPid = String(pid || '').trim();
        if (!cleanPid) return Promise.resolve();
        return Promise.all([
          Promise.resolve(invalidateEdgeCache(`pin:dossier?pin_id=${cleanPid}`)).catch(() => {}),
          Promise.resolve(invalidateEdgeCache(buildCanonicalCacheKey('pin:dossier', { pin_id: cleanPid, workspace_id: effectiveWid }))).catch(() => {})
        ]);
      })
    ]);

    return jsonResponse({
      success: true,
      pins: pinsResult,
      rookies: rookiesResult
    }, 200, -1);
  });

  // 5A. GET /api/newborn/clusters
  app.get('/api/newborn/clusters', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const ownership = await validateNewbornQueryOwnership(sql, searchParams, workspaceId);
    if (!ownership.ok) {
      return jsonResponse({ success: false, error: ownership.error, message: ownership.message }, ownership.status, -1);
    }
    const limit = clampLimit(searchParams.get('limit'), 20, 100);
    const folderId = searchParams.get('folder_id') || null;
    const clusters = await listNewbornKeywordClusters(sql, { limit, workspaceId, folderId });
    return jsonResponse({ success: true, clusters }, 200, -1);
  });

  // 5B. GET /api/newborn/clusters/:id
  app.get('/api/newborn/clusters/:id', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const rawId = String(request.params?.id || '').trim();
    if (!/^\d+$/.test(rawId)) {
      return jsonResponse({
        success: false,
        error: 'NOT_FOUND',
        message: `Endpoint '/api/newborn/clusters/${rawId}' not found on pin-arbitrage-engine API.`
      }, 404, -1);
    }
    const ownership = await validateNewbornQueryOwnership(sql, searchParams, workspaceId);
    if (!ownership.ok) {
      return jsonResponse({ success: false, error: ownership.error, message: ownership.message }, ownership.status, -1);
    }
    const cluster = await getNewbornKeywordClusterById(sql, Number(rawId), { workspaceId });
    if (!cluster) {
      return jsonResponse({
        success: false,
        error: 'NOT_FOUND',
        message: `Keyword cluster #${rawId} not found.`
      }, 404, -1);
    }
    return jsonResponse({ success: true, cluster }, 200, -1);
  });
}
