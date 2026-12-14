/**
 * src/routes/keywords-serp-routes.mjs
 *
 * Native Fastify Route Plugin for Keyword SERP Read, Visual Lens, Displaced Pins,
 * Promoted Ads, Keyword Newborn & Scoped Taxonomy Engine.
 */

import {
  listKeywordPromotedPins,
  fetchVisualSearchLens,
  getKeywordSERPComparison
} from '../modules/keywords/serp-dossier-service.mjs';
import { resolveKeywordBySlug } from '../modules/keywords/settings.mjs';
import {
  assertKeywordInWorkspace,
  getKeywordDisplacedPins
} from '../modules/keywords/displaced-and-tombstones.mjs';
import {
  getKeywordTaxonomyIntelligence,
  getKeywordTaxonomyPins,
  invalidateKeywordTaxonomyCache
} from '../modules/keywords/keyword-taxonomy-service.mjs';
import { parseOptionalTaxonomyBool } from '../modules/keywords/taxonomy-sql-shared.mjs';
import { dispatchOrRunTaxonomySync } from '../../scripts/lib/taxonomy-harvester-core.mjs';
import { listKeywordNewbornPins, extractKeywordNewbornPins } from '../modules/newborn/keyword-newborn-service.mjs';
import {
  getWorkspaceSettingsBundle,
  normalizeRelatedPinEngineMode,
  VALID_RELATED_PIN_ENGINE_MODES
} from '../modules/workspaces/context.mjs';
import { assertPinVisibleWithAnchor } from '../modules/workspaces/ownership-sql.mjs';
import { parseStrictPositiveInt } from '../modules/workspaces/entity-lifecycle.mjs';
import {
  jsonResponse,
  buildCanonicalCacheKey,
  getCachedOrFetch,
  invalidateWorkspaceEdgeCache,
  redactSecrets
} from '../http/security-and-response.mjs';
import {
  executeTaxonomySyncRoute,
  parsePaginationParams,
  sendRateLimitedResponse,
  validatePinIdParam
} from './route-helpers.mjs';

function handleScopedKeywordError(err) {
  if (err?.code === 'CIRCUIT_BREAKER_OPEN') {
    return jsonResponse({
      success: false, error: 'PINTEREST_RATE_LIMITED',
      message: redactSecrets(err.message || 'Pinterest rate-limit circuit breaker is active.')
    }, 429, -1);
  }
  const status = err?.status ?? err?.statusCode;
  if (status === 404 || status === 400 || status === 409 || status === 503) {
    const fallbackCode = status === 409 ? 'KEYWORD_SHARED' : (status === 404 ? 'NOT_FOUND' : (status === 503 ? 'SERVICE_UNAVAILABLE' : 'BAD_REQUEST'));
    return jsonResponse({ success: false, error: err.code || fallbackCode, message: redactSecrets(err.message || 'Request failed.') }, status, -1);
  }
  throw err;
}

function parseKeywordTaxonomyCommonParams(request) {
  const { searchParams } = request.paeApi;
  const keywordId = parseStrictPositiveInt(request.params?.keywordId);
  if (!keywordId) {
    return { ok: false, response: jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer keywordId is required.' }, 400, -1) };
  }
  const rawRel = searchParams.get('include_related');
  const parsedRel = parseOptionalTaxonomyBool(rawRel);
  if (!parsedRel.valid) {
    return { ok: false, response: jsonResponse({ success: false, error: 'BAD_REQUEST', message: `Invalid include_related value "${rawRel}". Allowed: true, false, 1, 0.` }, 400, -1) };
  }
  const rawFolderId = searchParams.get('folder_id');
  let folderId = null;
  if (rawFolderId !== null && String(rawFolderId).trim() !== '') {
    folderId = parseStrictPositiveInt(rawFolderId);
    if (!folderId) {
      return { ok: false, response: jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer folder_id is required.' }, 400, -1) };
    }
  }
  const refresh = searchParams.get('refresh') === 'true' || searchParams.get('force') === 'true';
  return { ok: true, keywordId, folderId, includeRelated: parsedRel.value, refresh };
}

export async function keywordsSerpRoutesPlugin(app) {
  // 1. GET /api/keywords/visual-search
  app.get('/api/keywords/visual-search', async (request) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const pinCheck = validatePinIdParam(searchParams.get('pin_id'), { cacheSeconds: -1, message: 'Valid numeric pin_id (10-30 digits) is required.' });
    if (!pinCheck.ok) return pinCheck.response;
    try {
      await assertPinVisibleWithAnchor(sql, pinCheck.pinId, workspaceId);
      const rawEngineParam = String(searchParams.get('engine_mode') || '').trim().toLowerCase();
      if (rawEngineParam && !VALID_RELATED_PIN_ENGINE_MODES.includes(rawEngineParam)) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: `Invalid engine_mode. Allowed values: ${VALID_RELATED_PIN_ENGINE_MODES.join(', ')}` }, 400, -1);
      }
      const refresh = searchParams.get('refresh') === 'true' || searchParams.get('force') === 'true';
      const bundle = await getWorkspaceSettingsBundle(sql, workspaceId, { includeCookieEnc: true, env });
      const engineMode = normalizeRelatedPinEngineMode(rawEngineParam || bundle?.wsSettings?.pin_graph_rules?.engine_mode, 'seo_pure');
      const result = await fetchVisualSearchLens(sql, pinCheck.pinId, bundle?.resolvedCookie?.rawCookie || '', env, { workspaceId, refresh, engineMode });
      return jsonResponse(result, result.success ? 200 : 500, refresh ? -1 : 15);
    } catch (err) {
      return handleScopedKeywordError(err);
    }
  });

  // 3. GET /api/keywords/serp-compare
  app.get('/api/keywords/serp-compare', async (request) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const rawKwId = searchParams.get('keyword_id');
    let keywordId = null;
    if (rawKwId !== null && String(rawKwId).trim() !== '') {
      keywordId = parseStrictPositiveInt(rawKwId);
      if (!keywordId) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer keyword_id is required' }, 400);
    }
    const slug = String(searchParams.get('slug') || searchParams.get('keyword') || searchParams.get('q') || '').trim();
    if (!keywordId && !slug) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'keyword_id or slug is required' }, 400);
    let resolved = null;
    try {
      if (!keywordId && slug) {
        resolved = await resolveKeywordBySlug(sql, slug, false, { workspaceId });
        if (resolved) keywordId = resolved.id;
      }
      if (!keywordId) return jsonResponse({ success: false, error: 'NOT_FOUND', message: 'Keyword not found in current workspace' }, 404);
      const cacheKey = buildCanonicalCacheKey('keywords:serp-compare', { workspace_id: workspaceId, keyword_id: keywordId, slug });
      const forceRefresh = searchParams.get('refresh') === 'true';
      const result = await getCachedOrFetch(
        cacheKey,
        () => getKeywordSERPComparison(sql, keywordId, resolved, { env, forceRefresh, workspaceId }),
        12000, 45000, { forceRefresh }
      );
      return jsonResponse({ success: true, ...result }, 200, 10);
    } catch (err) {
      return handleScopedKeywordError(err);
    }
  });

  // 4. GET /api/keywords/displaced
  app.get('/api/keywords/displaced', async (request) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const keywordId = parseStrictPositiveInt(searchParams.get('keyword_id'));
    if (!keywordId) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer keyword_id is required' }, 400);
    const status = searchParams.get('status') || 'ALL';
    const { limit, offset } = parsePaginationParams(searchParams, { defaultLimit: 500, maxLimit: 500 });
    const cacheKey = buildCanonicalCacheKey('keywords:displaced', { workspace_id: workspaceId, keyword_id: keywordId, status, limit, offset });
    const forceRefresh = searchParams.get('refresh') === 'true';
    try {
      const result = await getCachedOrFetch(
        cacheKey,
        () => getKeywordDisplacedPins(sql, keywordId, { status, limit, offset, env, forceRefresh, workspaceId }),
        30000, 120000, { forceRefresh }
      );
      return jsonResponse(result, 200, 15);
    } catch (err) {
      return handleScopedKeywordError(err);
    }
  });

  // 4B. GET /api/keywords/promoted
  app.get('/api/keywords/promoted', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const rawKwId = searchParams.get('keyword_id');
    let keywordId = null;
    if (rawKwId !== null && String(rawKwId).trim() !== '') {
      keywordId = parseStrictPositiveInt(rawKwId);
      if (!keywordId) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer keyword_id is required' }, 400);
    }
    const slug = String(searchParams.get('slug') || searchParams.get('keyword') || '').trim();
    const activeOnly = searchParams.get('active_only') === 'true';
    const limit = Math.min(250, Math.max(1, Number(searchParams.get('limit')) || 100));
    try {
      if (!keywordId && slug) {
        const resolved = await resolveKeywordBySlug(sql, slug, false, { workspaceId });
        if (resolved) keywordId = resolved.id;
      }
      if (!keywordId) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer keyword_id or slug is required' }, 400);
      const result = await listKeywordPromotedPins(sql, keywordId, { workspaceId, activeOnly, limit });
      return jsonResponse({ success: true, workspace_id: workspaceId, ...result }, 200, 15);
    } catch (err) {
      return handleScopedKeywordError(err);
    }
  });

  // 5A. GET /api/keywords/:keywordId/newborn
  app.get('/api/keywords/:keywordId/newborn', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const keywordId = parseStrictPositiveInt(request.params?.keywordId);
    if (!keywordId) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer keywordId is required.' }, 400, -1);
    try {
      const result = await listKeywordNewbornPins(sql, {
        keywordId, workspaceId,
        window: searchParams.get('window') ?? 'all',
        stage: searchParams.get('stage') ?? 'all',
        sort: searchParams.get('sort') ?? 'recent',
        limit: searchParams.get('limit'),
        offset: searchParams.get('offset')
      });
      return jsonResponse(result, 200, 15);
    } catch (err) {
      return handleScopedKeywordError(err);
    }
  });

  // 5B. POST /api/keywords/:keywordId/newborn/extract
  app.post('/api/keywords/:keywordId/newborn/extract', async (request, reply) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const keywordId = parseStrictPositiveInt(request.params?.keywordId);
    if (!keywordId) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer keywordId is required.' }, 400, -1);
    const body = await request.json().catch(() => ({}));
    try {
      const res = await extractKeywordNewbornPins(sql, { keywordId, workspaceId, body, env, ctx });
      if (res.circuitBreaker) return sendRateLimitedResponse(reply, res.circuitBreaker, { cacheSeconds: -1 });
      return jsonResponse(res.payload, res.status, -1);
    } catch (err) {
      return handleScopedKeywordError(err);
    }
  });

  // 6A. GET /api/keywords/:keywordId/taxonomy
  app.get('/api/keywords/:keywordId/taxonomy', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const common = parseKeywordTaxonomyCommonParams(request);
    if (!common.ok) return common.response;
    try {
      const payload = await getKeywordTaxonomyIntelligence(sql, common.keywordId, {
        workspaceId, folderId: common.folderId, includeRelated: common.includeRelated, refresh: common.refresh,
        surface: searchParams.get('surface') || 'all',
        tree: searchParams.get('tree') || '',
        q: searchParams.get('q') || '',
        sort: searchParams.get('sort') || 'velocity',
        page: searchParams.get('page') || 1,
        limit: searchParams.get('limit') || 25,
        tab: searchParams.get('tab') || '',
        tabPage: searchParams.get('tab_page') || 1,
        tabLimit: searchParams.get('tab_limit') || 25,
        tabSort: searchParams.get('tab_sort') || '',
        pairsMode: searchParams.get('pairs_mode') || 'pairs'
      });
      return jsonResponse(payload, 200, common.refresh ? 0 : 15);
    } catch (err) {
      return handleScopedKeywordError(err);
    }
  });

  // 6B. GET /api/keywords/:keywordId/taxonomy/pins
  app.get('/api/keywords/:keywordId/taxonomy/pins', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const common = parseKeywordTaxonomyCommonParams(request);
    if (!common.ok) return common.response;
    const rawTags = typeof searchParams.getAll === 'function'
      ? searchParams.getAll('tags').flatMap((v) => String(v || '').split(/[|,]+/))
      : String(searchParams.get('tags') || '').split(/[|,]+/);
    const { limit, offset } = parsePaginationParams(searchParams, { defaultLimit: 24, maxLimit: 100 });
    try {
      const payload = await getKeywordTaxonomyPins(sql, common.keywordId, {
        workspaceId, folderId: common.folderId, includeRelated: common.includeRelated, refresh: common.refresh,
        surface: searchParams.get('surface') || 'all',
        branch: searchParams.get('branch') || searchParams.get('tree') || '',
        standalone: searchParams.get('standalone') || '',
        term: searchParams.get('term') || '',
        tags: rawTags.map((s) => s.trim()).filter(Boolean),
        mode: searchParams.get('mode') || 'all',
        sort: searchParams.get('sort') || 'velocity',
        limit, offset
      });
      return jsonResponse(payload, 200, common.refresh ? 0 : 15);
    } catch (err) {
      return handleScopedKeywordError(err);
    }
  });

  // 6C. POST /api/keywords/:keywordId/taxonomy/sync
  app.post('/api/keywords/:keywordId/taxonomy/sync', async (request, reply) => {
    const { sql, workspaceId } = request.paeApi;
    const keywordId = parseStrictPositiveInt(request.params?.keywordId);
    if (!keywordId) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer keywordId is required.' }, 400, -1);
    try {
      await assertKeywordInWorkspace(sql, keywordId, workspaceId);
    } catch (err) {
      return handleScopedKeywordError(err);
    }
    return executeTaxonomySyncRoute(request, reply, {
      mode: 'keyword_sync',
      keywordId,
      dispatchOrRunTaxonomySyncFn: dispatchOrRunTaxonomySync,
      onSuccess: async () => {
        invalidateKeywordTaxonomyCache(workspaceId, keywordId);
        await invalidateWorkspaceEdgeCache(workspaceId, 'keywords:serp-compare', 'folders:');
      },
      onError: handleScopedKeywordError
    });
  });
}
