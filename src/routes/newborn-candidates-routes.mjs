/**
 * src/routes/newborn-candidates-routes.mjs
 *
 * Native Fastify Route Plugin for Newborn Overview, Candidates, Promotions & Clusters.
 * Zero rookie subsystem routes or branches.
 */

import { resolveEffectiveExecutionMode } from '../modules/workspaces/context.mjs';
import { parseStrictPositiveInt } from '../modules/workspaces/entity-lifecycle.mjs';
import {
  getNewbornOverview,
  listNewbornCandidates,
  updateNewbornCandidateStage
} from '../modules/newborn/queries.mjs';
import { fetchNewbornCandidateAccounts } from '../modules/newborn/launchpad.mjs';
import {
  listNewbornKeywordClusters,
  getNewbornKeywordClusterById,
  getNewbornClusterKeywordsPage
} from '../modules/newborn/cluster-builder.mjs';
import { enforceClusterWireBudget } from '../modules/newborn/cluster-keywords-repo.mjs';
import { promoteNewbornCandidates } from '../modules/newborn/promotions.mjs';
import { runModularKeywordIntake } from '../modules/keywords/intake-orchestrator.mjs';
import { hasForceRefreshQuery } from '../http/conditional-cache.mjs';
import {
  jsonResponse,
  clampLimit,
  buildCanonicalCacheKey,
  getCachedOrFetch
} from '../http/security-and-response.mjs';
import { parseCampaignRoomPagination } from '../lib/wire-budget.mjs';
import {
  enforceCandidatesWireBudget,
  enforceNewbornClustersListWireBudget
} from '../lib/wire-budget-compactors.mjs';
import {
  bustNewbornMutationCaches,
  validateNewbornQueryOwnership,
  resolveNewbornFolderInput,
  resolveNewbornRunInput
} from './newborn-helpers.mjs';
import { handleRouteContractError } from './route-contract.mjs';
import {
  getSqlInstanceTag,
  hasNonPrimitivePinList,
  hasOwn,
  isPlainObj,
  parsePaginationParams
} from './route-helpers.mjs';
import { buildOkResponseSchema } from './schemas/shared-primitives.mjs';
import { NEWBORN_CANDIDATES_200_SCHEMA } from './schemas/folders-newborn-schemas.mjs';

const MAX_BULK_PIN_IDS = 500;
const NEWBORN_READ_CACHE_TTL_MS = 60_000;
const NEWBORN_READ_CACHE_STALE_MS = 180_000;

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
    await bustNewbornMutationCaches(workspaceId, {
      scopes: ['newborn', 'folders', 'creators', 'pins'],
      edgePrefixes: ['newborn', 'folders', 'creators', 'pins']
    });
    return jsonResponse({ success: true, ...result }, 200, -1);
  };

  // 1. GET /api/newborn/overview
  app.get('/api/newborn/overview', async (request, reply) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    try {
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
        () => getNewbornOverview(sql, env, { workspaceId, folderId, skipOwnershipCheck: true }),
        NEWBORN_READ_CACHE_TTL_MS,
        NEWBORN_READ_CACHE_STALE_MS,
        { forceRefresh }
      );
      return jsonResponse(payload, 200, forceRefresh ? 0 : 15);
    } catch (err) {
      return await handleRouteContractError(err, { env, reply, cacheSeconds: -1 });
    }
  });

  // 2. GET /api/newborn/candidates
  app.get('/api/newborn/candidates', buildOkResponseSchema(NEWBORN_CANDIDATES_200_SCHEMA), async (request, reply) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    try {
      const errRes = await guardOwnership(sql, searchParams, workspaceId);
      if (errRes) return errRes;
      const { limit, offset } = parseCampaignRoomPagination(searchParams, { defaultLimit: 10, maxLimit: 50 });
      const filters = {
        workspace_id: workspaceId,
        skip_ownership_check: true,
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
      const forceRefresh = hasForceRefreshQuery(request);
      const cacheParams = {};
      for (const [k, v] of searchParams.entries()) {
        if (k === 'refresh' || k === '_') continue;
        cacheParams[k] = v;
      }
      cacheParams.sql_tag = getSqlInstanceTag(sql);
      const cachePrefix = filters.folder_id
        ? `ws:${workspaceId}:newborn:candidates:folder:${filters.folder_id}`
        : `ws:${workspaceId}:newborn:candidates`;
      const cacheKey = buildCanonicalCacheKey(cachePrefix, cacheParams);
      const data = await getCachedOrFetch(
        cacheKey,
        () => listNewbornCandidates(sql, filters),
        NEWBORN_READ_CACHE_TTL_MS,
        NEWBORN_READ_CACHE_STALE_MS,
        { forceRefresh }
      );
      return jsonResponse(enforceCandidatesWireBudget({ success: true, ...data }), 200, forceRefresh ? 0 : 15);
    } catch (err) {
      return await handleRouteContractError(err, { env, reply, cacheSeconds: -1 });
    }
  });

  // 2B. POST /api/newborn/candidates/stage
  app.post('/api/newborn/candidates/stage', async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    const body = await request.json();
    const rawPins = body?.pin_ids ?? body?.pinIds ?? (body?.pin_id !== undefined ? [body.pin_id] : []);
    if (Array.isArray(rawPins) && rawPins.length > MAX_BULK_PIN_IDS) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: `Maximum ${MAX_BULK_PIN_IDS} pin_ids allowed per stage update (received ${rawPins.length}).` }, 400, -1);
    }
    if (hasNonPrimitivePinList(rawPins) || typeof body?.stage !== 'string') {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid pin_ids and stage string are required.' }, 400, -1);
    }
    try {
      const result = await updateNewbornCandidateStage(sql, rawPins, body.stage, { workspaceId });
      await bustNewbornMutationCaches(workspaceId);
      return jsonResponse({ success: true, ...result }, 200, -1);
    } catch (err) {
      return await handleRouteContractError(err, { env, reply, cacheSeconds: -1, allowedStatuses: [400, 404, 409, 502, 503] });
    }
  });

  // 2C. POST /api/newborn/candidates/fetch-accounts
  app.post('/api/newborn/candidates/fetch-accounts', async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    try {
      const pinIds = body?.pin_ids ?? body?.pinIds ?? (body?.pin_id !== undefined ? [body.pin_id] : []);
      if (Array.isArray(pinIds) && pinIds.length > MAX_BULK_PIN_IDS) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: `Maximum ${MAX_BULK_PIN_IDS} pin_ids allowed per request (received ${pinIds.length}).` }, 400, -1);
      }
      if (hasNonPrimitivePinList(pinIds)) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid pin_ids are required.' }, 400, -1);
      }
      return await runCandidateAccountsFetch(sql, workspaceId, env, pinIds);
    } catch (err) {
      return await handleRouteContractError(err, { env, reply, cacheSeconds: -1, allowedStatuses: [400, 404, 409, 502, 503] });
    }
  });

  // 3. POST /api/newborn/promote (Pins only — Rookie subsystem removed)
  app.post('/api/newborn/promote', async (request, reply) => {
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
      return await handleRouteContractError(err, { env, reply, cacheSeconds: -1, allowedStatuses: [400, 404, 409, 502, 503] });
    }

    if (!Array.isArray(pinIds) || pinIds.length === 0) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Provide at least one valid "pin_ids" entry to promote.' }, 400, -1);
    }
    if (pinIds.length > MAX_BULK_PIN_IDS) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: `Maximum ${MAX_BULK_PIN_IDS} pin_ids allowed per promotion batch (received ${pinIds.length}).` }, 400, -1);
    }
    if (hasNonPrimitivePinList(pinIds)) {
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
    let explicitExecMode;
    try {
      explicitExecMode = resolveEffectiveExecutionMode({ requestedMode: body?.execution_mode ?? null, env });
    } catch (err) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: err.message }, 400, -1);
    }
    const rawNewFolderName = body?.new_folder_name ?? body?.newFolderName ?? body?.destinations?.new_folder_name ?? null;
    const cleanNewFolderName = typeof rawNewFolderName === 'string' && rawNewFolderName.trim() ? rawNewFolderName.trim() : null;
    const strictCreate = Boolean(
      body?.strict_create === true || body?.strictCreate === true ||
      body?.destinations?.strict_create === true || body?.destinations?.strictCreate === true
    );
    const resolvedDestinations = body?.destinations
      ? {
          ...body.destinations,
          ...(cleanNewFolderName ? { new_folder_name: cleanNewFolderName } : {}),
          ...(strictCreate ? { strict_create: true } : {})
        }
      : {
          promote_to_daily_ssot: body?.promote_to_daily_ssot !== false,
          promote_to_campaign_folder_id: body?.folder_id ?? body?.folderId ?? body?.promote_to_campaign_folder_id ?? null,
          ...(cleanNewFolderName ? { new_folder_name: cleanNewFolderName } : {}),
          ...(strictCreate ? { strict_create: true } : {}),
          promote_top_annotation_as_keyword: Boolean(body?.promote_top_annotation_as_keyword || body?.keyword),
          keyword: body?.keyword || null,
          promote_to_cluster_seeds: Boolean(body?.promote_to_cluster_seeds)
        };

    let pinsResult;
    try {
      pinsResult = await promoteNewbornCandidates(sql, {
        pinIds, workspaceId,
        destinations: resolvedDestinations,
        ...(strictCreate ? { strictCreate: true, strict_create: true } : {}),
        source: body?.source || 'manual',
        notes: body?.notes || '',
        executionMode: explicitExecMode,
        env, ctx, verifiedFolder,
        runKeywordIntakeFn: runModularKeywordIntake
      });
    } catch (err) {
      return await handleRouteContractError(err, { env, reply, cacheSeconds: -1, allowedStatuses: [400, 404, 409, 502, 503] });
    }

    if (pinsResult?.status === 404) {
      return jsonResponse({ success: false, error: 'NOT_FOUND', message: pinsResult.message }, 404, -1);
    }
    await bustNewbornMutationCaches(workspaceId, {
      folderId: pinsResult?.folder_id ?? verifiedFolder?.id ?? null,
      scopes: ['newborn', 'folders', 'keywords', 'pins', 'domains', 'taxonomy'],
      edgePrefixes: ['newborn', 'folders', 'keywords', 'pins', 'domains:leaderboard', 'domains:dossier', 'search:autocomplete']
    });
    return jsonResponse({ success: true, pins: pinsResult }, 200, -1);
  });

  // 5A. GET /api/newborn/clusters
  app.get('/api/newborn/clusters', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const errRes = await guardOwnership(sql, searchParams, workspaceId);
    if (errRes) return errRes;
    const limit = clampLimit(searchParams.get('limit'), 20, 100);
    const folderId = searchParams.get('folder_id') || null;
    const forceRefresh = hasForceRefreshQuery(request);
    const cacheKey = buildCanonicalCacheKey(`ws:${workspaceId}:newborn:clusters`, {
      folder_id: folderId || '',
      limit,
      sql_tag: getSqlInstanceTag(sql)
    });
    const payload = await getCachedOrFetch(
      cacheKey,
      async () => {
        const clusters = await listNewbornKeywordClusters(sql, { limit, workspaceId, folderId });
        return { success: true, clusters };
      },
      NEWBORN_READ_CACHE_TTL_MS,
      NEWBORN_READ_CACHE_STALE_MS,
      { forceRefresh }
    );
    return jsonResponse(enforceNewbornClustersListWireBudget(payload), 200, forceRefresh ? 0 : 15);
  });

  // 5B. GET /api/newborn/clusters/:id (first page of keywords + total count + pagination, strictly < 65 KiB)
  app.get('/api/newborn/clusters/:id', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const rawId = String(request.params?.id || '').trim();
    const clusterId = parseStrictPositiveInt(rawId);
    if (clusterId === null) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: `Invalid cluster ID "${rawId}". Expected a positive integer.` }, 400, -1);
    }
    const errRes = await guardOwnership(sql, searchParams, workspaceId);
    if (errRes) return errRes;
    const { page, limit } = parseCampaignRoomPagination(searchParams, { defaultLimit: 50, maxLimit: 50 });
    const cluster = await getNewbornKeywordClusterById(sql, clusterId, { workspaceId, page, limit });
    if (!cluster) return jsonResponse({ success: false, error: 'NOT_FOUND', message: `Keyword cluster #${clusterId} not found.` }, 404, -1);
    return jsonResponse(enforceClusterWireBudget({ success: true, cluster }), 200, 15);
  });

  // 5C. GET /api/newborn/clusters/:id/keywords?page=1&limit=50 (indexed SQL JOIN, strictly < 65 KiB)
  app.get('/api/newborn/clusters/:id/keywords', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const rawId = String(request.params?.id || '').trim();
    const clusterId = parseStrictPositiveInt(rawId);
    if (clusterId === null) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: `Invalid cluster ID "${rawId}". Expected a positive integer.` }, 400, -1);
    }
    const errRes = await guardOwnership(sql, searchParams, workspaceId);
    if (errRes) return errRes;
    const rawFields = String(searchParams.get('fields') || '').trim().toLowerCase();
    const fields = rawFields === 'keywords_only' ? 'keywords_only' : 'full';
    let page;
    let limit;
    if (fields === 'keywords_only') {
      ({ page, limit } = parsePaginationParams(searchParams, { defaultLimit: 500, maxLimit: 500 }));
    } else {
      ({ page, limit } = parseCampaignRoomPagination(searchParams, { defaultLimit: 50, maxLimit: 50 }));
    }
    const taxonomyOnly = String(searchParams.get('taxonomy_only') || '').toLowerCase() === 'true';
    const minVolume = Math.max(0, Number(searchParams.get('min_volume') || 0) || 0);
    const pageData = await getNewbornClusterKeywordsPage(sql, clusterId, {
      workspaceId,
      page,
      limit,
      q: searchParams.get('q') ?? searchParams.get('search') ?? '',
      includeTerms: searchParams.get('include_terms') ?? searchParams.get('includeTerms') ?? '',
      excludeTerms: searchParams.get('exclude_terms') ?? searchParams.get('excludeTerms') ?? '',
      source: searchParams.get('source') || 'all',
      taxonomyOnly,
      minVolume,
      sort: searchParams.get('sort') || 'score',
      sortDir: searchParams.get('sort_dir') || 'desc',
      fields
    });
    if (!pageData) return jsonResponse({ success: false, error: 'NOT_FOUND', message: `Keyword cluster #${clusterId} not found.` }, 404, -1);
    return jsonResponse(enforceClusterWireBudget({ success: true, ...pageData }, { listPath: 'keywords' }), 200, 15);
  });
}
