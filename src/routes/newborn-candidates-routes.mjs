/**
 * src/routes/newborn-candidates-routes.mjs
 *
 * Native Fastify Route Plugin for Newborn Overview, Candidates, Crossover, Promotions & Clusters (`< 500 LOC`).
 * Zero rookie subsystem routes or branches.
 */

import { parseStrictPositiveInt } from '../modules/workspaces/entity-lifecycle.mjs';
import {
  getNewbornOverview,
  listNewbornCandidates,
  listNewbornDailyCatch,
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
import { promoteNewbornCandidates } from '../modules/newborn/promotions.mjs';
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

  const hasBadPinIds = (raw) => {
    const arr = Array.isArray(raw) ? raw : [raw];
    return arr.some((id) => id !== null && id !== undefined && typeof id !== 'string' && typeof id !== 'number');
  };

  // 2A-bis. GET /api/newborn/daily-catch (Zero-Cost Daily Page-1 Newborn Catch stream)
  app.get('/api/newborn/daily-catch', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const ownership = await validateNewbornQueryOwnership(sql, searchParams, workspaceId);
    if (!ownership.ok) {
      return jsonResponse({ success: false, error: ownership.error, message: ownership.message }, ownership.status, -1);
    }
    const folderId = searchParams.get('folder_id') || null;
    const limit = clampLimit(searchParams.get('limit'), 50, 500);
    const offset = Math.max(0, parseInt(searchParams.get('offset') || '0', 10) || 0);
    const data = await listNewbornDailyCatch(sql, { workspaceId, folderId, limit, offset });
    return jsonResponse({ success: true, ...data }, 200, -1);
  });

  // 2B. POST /api/newborn/candidates/stage
  app.post('/api/newborn/candidates/stage', async (request) => {
    const { sql, workspaceId, env } = request.paeApi;
    const body = await request.json();
    const rawPins = body?.pin_ids ?? body?.pinIds ?? (body?.pin_id !== undefined ? [body.pin_id] : []);
    if (hasBadPinIds(rawPins) || typeof body?.stage !== 'string') {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid pin_ids and stage string are required.' }, 400, -1);
    }
    try {
      const result = await updateNewbornCandidateStage(sql, rawPins, body.stage, { workspaceId });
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
      if (hasBadPinIds(pinIds)) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid pin_ids are required.' }, 400, -1);
      }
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
      return await handleNewbornRouteError(err, env);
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
      return await handleNewbornRouteError(err, env);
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
    const { sql, workspaceId, env } = request.paeApi;
    const pinId = String(request.params?.pin_id || '');
    if (pinId === 'stage' || pinId === 'fetch-accounts') {
      return methodNotAllowedResponse('POST, OPTIONS');
    }
    const body = await request.json();
    if (typeof body?.stage !== 'string') {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid stage string is required.' }, 400, -1);
    }
    try {
      const result = await updateNewbornCandidateStage(sql, [pinId], body.stage, { workspaceId });
      return jsonResponse({ success: true, ...result }, 200, -1);
    } catch (err) {
      return await handleNewbornRouteError(err, env);
    }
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
      workspaceId, runId, folderId, stage, goldenOnly, linkFilter, linklessOnly,
      surface, creationMethod, repinFilter, search, limit
    };
    const cacheKey = buildCanonicalCacheKey(`ws:${workspaceId}:newborn:crossover`, searchParams);
    const bypassCache = Boolean(
      runId || folderId || (linkFilter && linkFilter !== 'all') ||
      linklessOnly || surface || creationMethod || repinFilter || search
    );
    const report = bypassCache
      ? await getNewbornCrossoverReport(sql, reportOpts)
      : await getCachedOrFetch(cacheKey, () => getNewbornCrossoverReport(sql, reportOpts), 15_000);
    return jsonResponse({ success: true, ...report }, 200, bypassCache ? -1 : 15);
  });

  // 4. POST /api/newborn/promote (Pins only — Rookie subsystem removed)
  app.post('/api/newborn/promote', async (request) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const body = await request.json();
    const pinIds = body?.pin_ids ?? body?.pinIds ?? (body?.pin_id !== undefined ? [body.pin_id] : []);

    if (Object.prototype.hasOwnProperty.call(body || {}, 'destinations') && body.destinations !== undefined
      && (!body.destinations || typeof body.destinations !== 'object' || Array.isArray(body.destinations))) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: '"destinations" must be a JSON object.' }, 400, -1);
    }
    try {
      await resolveNewbornFolderInput(sql, body, null, workspaceId, {
        keys: ['folder_id', 'folderId', 'promote_to_campaign_folder_id'],
        additionalSources: [body?.destinations]
      });
      await resolveNewbornRunInput(sql, body, null, workspaceId);
    } catch (err) {
      return await handleNewbornRouteError(err, env);
    }

    if (!Array.isArray(pinIds) || pinIds.length === 0 || hasBadPinIds(pinIds)) {
      return jsonResponse({
        success: false,
        error: 'BAD_REQUEST',
        message: 'Provide at least one valid "pin_ids" entry to promote.'
      }, 400, -1);
    }
    const nonStrOpt = (v) => v !== undefined && v !== null && typeof v !== 'string';
    if (nonStrOpt(body?.source) || nonStrOpt(body?.notes) || nonStrOpt(body?.keyword) || nonStrOpt(body?.destinations?.keyword)) {
      return jsonResponse({
        success: false,
        error: 'BAD_REQUEST',
        message: 'source, notes, and keyword must be strings.'
      }, 400, -1);
    }

    let pinsResult;
    try {
      pinsResult = await promoteNewbornCandidates(sql, {
        pinIds,
        workspaceId,
        destinations: body?.destinations || {
          promote_to_daily_ssot: body?.promote_to_daily_ssot !== false,
          promote_to_campaign_folder_id: body?.folder_id ?? body?.folderId ?? body?.promote_to_campaign_folder_id ?? null,
          promote_top_annotation_as_keyword: Boolean(body?.promote_top_annotation_as_keyword || body?.keyword),
          keyword: body?.keyword || null,
          promote_to_cluster_seeds: Boolean(body?.promote_to_cluster_seeds)
        },
        source: body?.source || 'manual',
        notes: body?.notes || '',
        env,
        ctx
      });
    } catch (err) {
      if (err?.status === 400 || err?.status === 404 || err?.status === 409) {
        const code = err.code || (err.status === 400 ? 'BAD_REQUEST' : (err.status === 404 ? 'NOT_FOUND' : 'CONFLICT'));
        return jsonResponse({ success: false, error: code, message: redactSecrets(err.message) }, err.status, -1);
      }
      throw err;
    }

    if (pinsResult?.status === 404) {
      return jsonResponse({ success: false, error: 'NOT_FOUND', message: pinsResult.message }, 404, -1);
    }

    const effectiveWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : 1;
    await Promise.all([
      Promise.resolve(invalidateEdgeCache(`ws:${effectiveWid}:newborn`)).catch(() => {}),
      Promise.resolve(invalidateEdgeCache(`ws:${effectiveWid}:folders`)).catch(() => {}),
      ...pinIds.slice(0, 100).map((pid) => {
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
      pins: pinsResult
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
    const clusterId = parseStrictPositiveInt(rawId);
    if (clusterId === null) {
      return jsonResponse({
        success: false,
        error: 'BAD_REQUEST',
        message: `Invalid cluster ID "${rawId}". Expected a positive integer.`
      }, 400, -1);
    }
    const ownership = await validateNewbornQueryOwnership(sql, searchParams, workspaceId);
    if (!ownership.ok) {
      return jsonResponse({ success: false, error: ownership.error, message: ownership.message }, ownership.status, -1);
    }
    const cluster = await getNewbornKeywordClusterById(sql, clusterId, { workspaceId });
    if (!cluster) {
      return jsonResponse({
        success: false,
        error: 'NOT_FOUND',
        message: `Keyword cluster #${clusterId} not found.`
      }, 404, -1);
    }
    return jsonResponse({ success: true, cluster }, 200, -1);
  });
}
