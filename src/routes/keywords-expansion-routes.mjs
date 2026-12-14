/**
 * src/routes/keywords-expansion-routes.mjs
 *
 * Native Fastify Route Plugin for Keyword Expansion, Autocomplete, Trends, Related Interests & Fleet Dispatch:
 * - GET /api/keywords/typeahead
 * - GET /api/search/autocomplete
 * - GET /api/keywords/trends
 * - POST /api/keywords/trends/refresh
 * - GET /api/keywords/trends/popular-pins
 * - GET /api/keywords/related-interests
 * - POST /api/keywords/dispatch-workflow
 * (Retired `/api/keywords/autocomplete` omitted.)
 */

import { assertKeywordInWorkspace, fetchKeywordTypeahead } from '../modules/keywords/service.mjs';
import {
  listKeywordExpansions,
  routeKeywordExpansions
} from '../modules/keywords/expansion-engine.mjs';
import { runModularKeywordIntake } from '../modules/keywords/intake-orchestrator.mjs';
import { MAX_INTAKE_KEYWORDS } from '../modules/keywords/intake-helpers.mjs';
import {
  normalizeTrendCountry,
  fetchPinterestTrends,
  fetchPinterestTrendsPopularPins,
  fetchKeywordRelatedInterests
} from '../modules/keywords/trends-service.mjs';
import {
  cacheFolderTrends,
  invalidateFolderCache,
  invalidateGlobalPulseCache,
  invalidateWorkspaceCaches
} from '../lib/cache-registry.mjs';
import { assertFolderInWorkspace } from '../modules/workspaces/context.mjs';
import { parseStrictPositiveInt, parseStrictPositiveIntList } from '../modules/workspaces/entity-lifecycle.mjs';
import { registerKeywordsDispatchWorkflowRoute } from './keywords-dispatch-route.mjs';
import {
  searchMultiEntityAutocomplete,
  normalizeAutocompleteQuery,
  AUTOCOMPLETE_DEFAULT_LIMIT,
  AUTOCOMPLETE_MAX_LIMIT
} from '../modules/search/autocomplete-service.mjs';
import {
  jsonResponse,
  clampLimit,
  checkPinterestCircuitBreaker,
  sendPinterestCircuitBreakerResponse,
  buildCanonicalCacheKey,
  getCachedOrFetch,
  invalidateWorkspaceEdgeCache,
  handleScopedHttpError,
  redactSecrets
} from '../http/security-and-response.mjs';

async function resolveOptionalScopedId(raw, fieldName, assertFn, sql, workspaceId) {
  if (raw === null || raw === undefined || (typeof raw === 'string' && raw.trim() === '')) {
    return { ok: true, id: null };
  }
  const parsed = parseStrictPositiveInt(raw);
  if (!parsed) {
    return { ok: false, response: jsonResponse({ success: false, error: 'BAD_REQUEST', message: `Valid positive integer ${fieldName} is required` }, 400) };
  }
  try {
    await assertFn(sql, parsed, workspaceId);
  } catch (err) {
    return { ok: false, response: handleScopedHttpError(err) };
  }
  return { ok: true, id: parsed };
}

export async function keywordsExpansionRoutesPlugin(app) {
  // 1. GET /api/keywords/typeahead
  app.get('/api/keywords/typeahead', async (request) => {
    const { searchParams } = request.paeApi;
    const q = searchParams.get('q') || searchParams.get('term') || '';
    const result = await fetchKeywordTypeahead(q);
    return jsonResponse(result, 200, 30);
  });

  // 1B. GET /api/keywords/expansions & POST /api/keywords/expansions/route
  app.get('/api/keywords/expansions', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const fRes = await resolveOptionalScopedId(searchParams.get('folder_id'), 'folder_id', assertFolderInWorkspace, sql, workspaceId);
    if (!fRes.ok) return fRes.response;
    const sRes = await resolveOptionalScopedId(searchParams.get('seed_keyword_id'), 'seed_keyword_id', assertKeywordInWorkspace, sql, workspaceId);
    if (!sRes.ok) return sRes.response;
    const sourceType = searchParams.get('source_type') || null;
    const rawSourceTypes = searchParams.get('source_types') || '';
    const sourceTypes = rawSourceTypes
      ? rawSourceTypes.split(',').map((s) => s.trim()).filter(Boolean)
      : null;
    const rawClusterId = searchParams.get('cluster_id');
    const clusterId = rawClusterId ? parseStrictPositiveInt(rawClusterId) : null;
    const seedPinId = searchParams.get('seed_pin_id') || null;
    const routingStatus = searchParams.get('routing_status') || searchParams.get('status') || null;
    const seedTerm = searchParams.get('seed_term') || searchParams.get('q') || null;
    const limit = clampLimit(searchParams.get('limit'), 100, 500);
    const offset = Math.max(0, parseInt(searchParams.get('offset'), 10) || 0);
    const items = await listKeywordExpansions(sql, {
      workspaceId,
      folderId: fRes.id,
      seedKeywordId: sRes.id,
      clusterId,
      seedPinId,
      sourceType,
      sourceTypes,
      routingStatus,
      seedTerm,
      limit,
      offset
    });
    const list = Array.isArray(items) ? items : [];
    return jsonResponse({ success: true, expansions: list, items: list, count: list.length }, 200, 15);
  });

  app.post('/api/keywords/expansions/route', async (request, reply) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    if (body && typeof body === 'object' && !Array.isArray(body) && Object.prototype.hasOwnProperty.call(body, 'cookie')) {
      return jsonResponse({
        success: false, error: 'CLIENT_COOKIE_FORBIDDEN',
        message: 'Raw cookies cannot be passed in request payloads. Configure cookies in Workspace Settings.'
      }, 400);
    }
    const fRes = await resolveOptionalScopedId(body.folder_id ?? null, 'folder_id', assertFolderInWorkspace, sql, workspaceId);
    if (!fRes.ok) return fRes.response;
    const folderId = fRes.id;
    const rawExpIds = body.expansion_ids !== undefined ? body.expansion_ids : body.ids;
    if (Array.isArray(rawExpIds) && rawExpIds.length > MAX_INTAKE_KEYWORDS) {
      return jsonResponse({
        success: false, error: 'BAD_REQUEST',
        message: `Routing expansions is limited to at most ${MAX_INTAKE_KEYWORDS} items per request.`
      }, 400);
    }
    const parsedExp = parseStrictPositiveIntList(rawExpIds);
    if (!parsedExp.ok) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid non-empty array of positive integer expansion_ids is required' }, 400);
    }
    const expansionIds = parsedExp.ids;
    const rawActionVal = body.routing_status ?? body.action ?? 'tracked_keyword';
    if (typeof rawActionVal !== 'string') return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Invalid routing_status.' }, 400);
    const rawAction = rawActionVal.trim().toLowerCase();
    const actionMap = {
      discard: 'dismissed', dismiss: 'dismissed', dismissed: 'dismissed',
      newborn: 'queued_newborn', queued_newborn: 'queued_newborn',
      track: 'tracked_keyword', tracked_keyword: 'tracked_keyword', suggested: 'suggested'
    };
    const routingStatus = actionMap[rawAction] || 'tracked_keyword';
    const kwRes = await resolveOptionalScopedId(body.tracked_keyword_id, 'tracked_keyword_id', assertKeywordInWorkspace, sql, workspaceId);
    if (!kwRes.ok) return kwRes.response;
    const trackedKeywordId = kwRes.id;
    const intakeOptions = routingStatus === 'tracked_keyword'
      ? {
          ...(body.country !== undefined ? { country: body.country } : {}),
          ...(body.execution_mode !== undefined ? { execution_mode: body.execution_mode } : {}),
          ...(body.run_expansion !== undefined ? { run_expansion: body.run_expansion } : {}),
          ...(body.run_serp !== undefined ? { run_serp: body.run_serp } : {}),
          ...(body.run_newborn !== undefined ? { run_newborn: body.run_newborn } : {}),
          ...(body.extract_newborn_pins !== undefined ? { extract_newborn_pins: body.extract_newborn_pins } : {}),
          ...(body.serp_top_n !== undefined ? { serp_top_n: body.serp_top_n } : {}),
          ...(body.enable_related_pins !== undefined ? { enable_related_pins: body.enable_related_pins } : {}),
          ...(body.surfaces !== undefined ? { surfaces: body.surfaces } : {}),
          ...(body.capsule_mode !== undefined ? { capsule_mode: body.capsule_mode } : {}),
          ...(body.force !== undefined ? { force: body.force } : {})
        }
      : null;
    try {
      const result = await routeKeywordExpansions(sql, {
        workspaceId,
        folderId,
        expansionIds,
        routingStatus,
        trackedKeywordId,
        env,
        ctx,
        runKeywordIntakeFn: routingStatus === 'tracked_keyword' ? runModularKeywordIntake : null,
        intakeOptions
      });
      const effectiveFolderId = result?.folder_id ?? folderId;
      await invalidateWorkspaceEdgeCache(workspaceId, 'keywords', 'folders');
      invalidateFolderCache(effectiveFolderId, workspaceId);
      invalidateGlobalPulseCache(workspaceId, effectiveFolderId).catch(() => {});
      return jsonResponse({ success: true, routing_status: routingStatus, ...result });
    } catch (err) {
      if (err?.partial_dispatch === true) {
        await invalidateWorkspaceEdgeCache(workspaceId, 'keywords', 'folders');
        invalidateFolderCache(folderId, workspaceId);
        invalidateGlobalPulseCache(workspaceId, folderId).catch(() => {});
      }
      if ((err?.status ?? err?.statusCode) === 429 && err?.code === 'PINTEREST_RATE_LIMITED') {
        return sendPinterestCircuitBreakerResponse({
          remaining_seconds: err.retryAfter,
          reason: err.reason
        }, reply);
      }
      return handleScopedHttpError(err, [400, 404, 409, 502, 503]);
    }
  });

  // 2. GET /api/search/autocomplete
  app.get('/api/search/autocomplete', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const q = String(searchParams.get('q') || searchParams.get('query') || '').trim();
    const lim = clampLimit(searchParams.get('limit'), AUTOCOMPLETE_DEFAULT_LIMIT, AUTOCOMPLETE_MAX_LIMIT);
    const typesParam = searchParams.get('types') || '';
    const projectId = searchParams.get('project_id') || 'default';
    const norm = normalizeAutocompleteQuery(q);

    if (norm.tooShort) {
      const emptyRes = await searchMultiEntityAutocomplete(null, { query: q, limit: lim });
      return jsonResponse(emptyRes, 200, 15);
    }

    try {
      const cacheKey = buildCanonicalCacheKey('search:autocomplete', {
        workspace_id: workspaceId,
        q: norm.lower,
        limit: lim,
        types: typesParam || 'all',
        projectId
      });
      const payload = await getCachedOrFetch(cacheKey, () => searchMultiEntityAutocomplete(sql, {
        query: q,
        limit: lim,
        types: typesParam || null,
        projectId,
        workspaceId
      }), 15000, 45000);
      return jsonResponse(payload, 200, 15);
    } catch (_) {
      return jsonResponse({
        success: true,
        source: 'empty_fallback',
        query: norm.raw,
        counts: { keywords: 0, creators: 0, folders: 0, domains: 0, pins: 0, total: 0 },
        entities: { keywords: [], creators: [], folders: [], domains: [], pins: [] },
        results: [],
        degraded: true
      }, 200, 0);
    }
  });

  // 3A. POST /api/keywords/trends/refresh
  app.post('/api/keywords/trends/refresh', async (request, reply) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    let body = {};
    try { body = await request.json(); } catch (_) {}
    const rawTerm = body.term ?? body.keyword ?? body.q ?? searchParams.get('term') ?? searchParams.get('q');
    if (rawTerm !== undefined && rawTerm !== null && typeof rawTerm !== 'string') {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'term must be a string.' }, 400);
    }
    const term = String(rawTerm || '').trim();
    const rawCountry = body.country ?? searchParams.get('country');
    const country = normalizeTrendCountry(rawCountry, { defaultCountry: 'US' });
    if (!country) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Invalid country code. Must be a 2-letter ISO-3166 alpha-2 code (e.g. US).' }, 400);
    }
    if (!term) return jsonResponse({ error: 'term is required' }, 400);

    const rawFid = body.folder_id !== undefined
      ? body.folder_id
      : (body.folderId !== undefined ? body.folderId : (searchParams.get('folder_id') ?? searchParams.get('folderId')));
    const fRes = await resolveOptionalScopedId(rawFid, 'folder_id', assertFolderInWorkspace, sql, workspaceId);
    if (!fRes.ok) return fRes.response;
    const folderId = fRes.id;
    const rawKwId = body.keyword_id !== undefined
      ? body.keyword_id
      : (body.keywordId !== undefined ? body.keywordId : (searchParams.get('keyword_id') ?? searchParams.get('keywordId')));
    const kwRes = await resolveOptionalScopedId(rawKwId, 'keyword_id', assertKeywordInWorkspace, sql, workspaceId);
    if (!kwRes.ok) return kwRes.response;
    const seedKeywordId = kwRes.id;
    const cb = await checkPinterestCircuitBreaker(env, 'trends');
    if (cb?.active) {
      if (reply && typeof reply.header === 'function') {
        reply.header('Retry-After', String(cb.remaining_seconds));
        reply.header('X-Circuit-Breaker', 'OPEN');
      }
      return jsonResponse({ success: false, error: 'PINTEREST_RATE_LIMITED', message: `Pinterest rate-limit circuit breaker is active. Operations cooling down for ${cb.remaining_seconds}s.`, retry_after: cb.remaining_seconds, reason: cb.reason, ...(cb.host ? { host: cb.host } : {}) }, 429);
    }
    const result = await fetchPinterestTrends(term, country, true, { sql, workspaceId, folderId, seedKeywordId, env });
    if (result && result.success && sql && term && (!Array.isArray(result.collage_images) || result.collage_images.length === 0)) {
      const popResult = await fetchPinterestTrendsPopularPins(sql, term, country, true, { workspaceId, env });
      if (popResult?.success) {
        if (Array.isArray(popResult.popular_pins) && popResult.popular_pins.length > 0) {
          result.popular_pins = popResult.popular_pins;
          result.effective_popular_pins = popResult.effective_popular_pins || popResult.popular_pins;
        }
        if (Array.isArray(popResult.collage_images) && popResult.collage_images.length > 0) {
          result.collage_images = popResult.collage_images;
        }
      }
    }
    if (result && result.success) {
      invalidateWorkspaceCaches(workspaceId, { folderId, scopes: ['trends', 'taxonomy'] });
      await invalidateWorkspaceEdgeCache(workspaceId, 'trends', 'taxonomy').catch(() => {});
      cacheFolderTrends(term, result, workspaceId);
    }
    return jsonResponse(result, result.success ? 200 : 400);
  });

  // 3B. GET /api/keywords/trends (reads & caches trends_cache; never mutates domain tables on GET)
  app.get('/api/keywords/trends', async (request) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const term = searchParams.get('term') || searchParams.get('q') || searchParams.get('keyword') || '';
    const country = normalizeTrendCountry(searchParams.get('country'), { defaultCountry: 'US' });
    if (!country) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Invalid country code. Must be a 2-letter ISO-3166 alpha-2 code (e.g. US).' }, 400);
    }
    const force = searchParams.get('force') === 'true' || searchParams.get('refresh') === 'true';
    const result = await fetchPinterestTrends(term, country, force, {
      sql,
      workspaceId,
      persistExpansions: false,
      env
    });
    if (result && result.success && sql && term && (!Array.isArray(result.collage_images) || result.collage_images.length === 0)) {
      const popResult = await fetchPinterestTrendsPopularPins(sql, term, country, force, {
        workspaceId,
        env
      });
      if (popResult?.success) {
        if (Array.isArray(popResult.popular_pins) && popResult.popular_pins.length > 0) {
          result.popular_pins = popResult.popular_pins;
          result.effective_popular_pins = popResult.effective_popular_pins || popResult.popular_pins;
        }
        if (Array.isArray(popResult.collage_images) && popResult.collage_images.length > 0) {
          result.collage_images = popResult.collage_images;
        }
      }
    }
    if (result && result.success) {
      cacheFolderTrends(term, result, workspaceId);
    }
    return jsonResponse(result, result.success ? 200 : 400, (result.success && !force) ? 30 : 0);
  });

  // 3C. GET /api/keywords/trends/popular-pins (Zero-Cookie term_images 736x collage)
  app.get('/api/keywords/trends/popular-pins', async (request) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const term = searchParams.get('term') || searchParams.get('q') || searchParams.get('keyword') || '';
    const country = normalizeTrendCountry(searchParams.get('country'), { defaultCountry: 'US' });
    if (!country) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Invalid country code. Must be a 2-letter ISO-3166 alpha-2 code (e.g. US).' }, 400);
    }
    const force = searchParams.get('force') === 'true' || searchParams.get('refresh') === 'true';
    if (!term) return jsonResponse({ error: 'term is required' }, 400);
    const result = await fetchPinterestTrendsPopularPins(sql, term, country, force, {
      workspaceId,
      env
    });
    return jsonResponse(result, result.success ? 200 : 400, (result.success && !force) ? 30 : 0);
  });

  // 4. GET /api/keywords/related-interests
  app.get('/api/keywords/related-interests', async (request) => {
    const { searchParams } = request.paeApi;
    const q = searchParams.get('q') || searchParams.get('term') || searchParams.get('query') || '';
    const mode = searchParams.get('mode') || 'both';
    if (!['both', 'related', 'additions'].includes(mode)) {
      return jsonResponse({ success: false, error: 'Invalid mode. Allowed values: both, related, additions' }, 400);
    }
    if (!q || q.trim().length < 2) {
      return jsonResponse({ success: false, error: 'Query term must be at least 2 characters' }, 400);
    }
    try {
      const result = await fetchKeywordRelatedInterests(q, mode);
      return jsonResponse(result, 200, 30);
    } catch (err) {
      return jsonResponse({
        success: false,
        error: 'INTERNAL_ERROR',
        message: redactSecrets(err.message)
      }, 500);
    }
  });

  // 5. POST /api/keywords/dispatch-workflow
  registerKeywordsDispatchWorkflowRoute(app);
}
