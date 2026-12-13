/**
 * src/routes/keywords-serp-routes.mjs
 *
 * Native Fastify Route Plugin for Keyword SERP Read, Visual Lens, Displaced Pins,
 * Promoted Ads & Standalone/Campaign Keyword Newborn (`< 300 LOC`):
 * - GET /api/keywords/visual-search
 * - GET /api/keywords/serp-compare
 * - GET /api/keywords/displaced
 * - GET /api/keywords/promoted
 * - GET /api/keywords/:keywordId/newborn
 * - POST /api/keywords/:keywordId/newborn/extract
 */

import {
  resolveKeywordBySlug,
  listKeywordPromotedPins,
  fetchVisualSearchLens,
  getKeywordSERPComparison,
  getKeywordDisplacedPins
} from '../modules/keywords/service.mjs';
import { assertKeywordInWorkspace } from '../modules/keywords/displaced-and-tombstones.mjs';
import {
  getKeywordTaxonomyIntelligence,
  getKeywordTaxonomyPins,
  invalidateKeywordTaxonomyCache
} from '../modules/keywords/keyword-taxonomy-service.mjs';
import { parseOptionalTaxonomyBool } from '../modules/keywords/taxonomy-sql-shared.mjs';
import { dispatchOrRunTaxonomySync } from '../../scripts/lib/taxonomy-harvester-core.mjs';
import {
  listKeywordNewbornPins,
  extractKeywordNewbornPins
} from '../modules/newborn/keyword-newborn-service.mjs';
import {
  getWorkspaceSettings,
  getWorkspaceSettingsBundle,
  normalizeRelatedPinEngineMode,
  normalizeTaxonomyInteractiveSyncLimit,
  VALID_RELATED_PIN_ENGINE_MODES
} from '../modules/workspaces/context.mjs';
import { assertPinVisibleWithAnchor } from '../modules/workspaces/ownership-sql.mjs';
import { parseStrictPositiveInt } from '../modules/workspaces/entity-lifecycle.mjs';
import {
  jsonResponse,
  buildCanonicalCacheKey,
  getCachedOrFetch,
  invalidateWorkspaceEdgeCache,
  sendPinterestCircuitBreakerResponse,
  isValidPinId,
  redactSecrets
} from '../http/security-and-response.mjs';

function handleScopedKeywordError(err) {
  if (err?.code === 'CIRCUIT_BREAKER_OPEN') {
    return jsonResponse({
      success: false,
      error: 'PINTEREST_RATE_LIMITED',
      message: redactSecrets(err.message || 'Pinterest rate-limit circuit breaker is active.')
    }, 429, -1);
  }
  const status = err?.status ?? err?.statusCode;
  if (status === 404 || status === 400 || status === 409 || status === 503) {
    const fallbackCode = status === 409
      ? 'KEYWORD_SHARED'
      : (status === 404 ? 'NOT_FOUND' : (status === 503 ? 'SERVICE_UNAVAILABLE' : 'BAD_REQUEST'));
    return jsonResponse({
      success: false,
      error: err.code || fallbackCode,
      message: redactSecrets(err.message || 'Request failed.')
    }, status, -1);
  }
  throw err;
}

export async function keywordsSerpRoutesPlugin(app) {
  // 1. GET /api/keywords/visual-search (Hybrid SERP Camera Lens preview with strict ownership gate)
  app.get('/api/keywords/visual-search', async (request) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const pinId = String(searchParams.get('pin_id') || '').trim();
    if (!pinId || !isValidPinId(pinId)) {
      return jsonResponse({
        success: false,
        error: 'INVALID_PIN_ID',
        message: 'Valid numeric pin_id (10-30 digits) is required.'
      }, 400, -1);
    }
    try {
      await assertPinVisibleWithAnchor(sql, pinId, workspaceId);
      const rawEngineParam = String(searchParams.get('engine_mode') || '').trim().toLowerCase();
      if (rawEngineParam && !VALID_RELATED_PIN_ENGINE_MODES.includes(rawEngineParam)) {
        return jsonResponse({
          success: false,
          error: 'BAD_REQUEST',
          message: `Invalid engine_mode. Allowed values: ${VALID_RELATED_PIN_ENGINE_MODES.join(', ')}`
        }, 400, -1);
      }
      const refresh = searchParams.get('refresh') === 'true' || searchParams.get('force') === 'true';
      const bundle = await getWorkspaceSettingsBundle(sql, workspaceId, { includeCookieEnc: true, env });
      const cookie = bundle?.resolvedCookie?.rawCookie || '';
      const engineMode = normalizeRelatedPinEngineMode(
        rawEngineParam || bundle?.wsSettings?.pin_graph_rules?.engine_mode,
        'seo_pure'
      );
      const result = await fetchVisualSearchLens(sql, pinId, cookie, env, {
        workspaceId,
        refresh,
        engineMode
      });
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
    if (!keywordId && !slug) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'keyword_id or slug is required' }, 400);
    }
    let resolved = null;
    try {
      if (!keywordId && slug) {
        resolved = await resolveKeywordBySlug(sql, slug, false, { workspaceId });
        if (resolved) keywordId = resolved.id;
      }
      if (!keywordId) return jsonResponse({ success: false, error: 'NOT_FOUND', message: 'Keyword not found in current workspace' }, 404);

      const cacheKey = buildCanonicalCacheKey('keywords:serp-compare', {
        workspace_id: workspaceId,
        keyword_id: keywordId,
        slug: slug || ''
      });
      const forceRefresh = searchParams.get('refresh') === 'true';
      const result = await getCachedOrFetch(cacheKey, async () => {
        return await getKeywordSERPComparison(sql, keywordId, resolved, { env, forceRefresh, workspaceId });
      }, 12000, 45000, { forceRefresh });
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
    const limit = Math.min(500, Math.max(1, Number(searchParams.get('limit')) || 500));
    const offset = Math.max(0, parseInt(searchParams.get('offset'), 10) || 0);
    const cacheKey = buildCanonicalCacheKey('keywords:displaced', {
      workspace_id: workspaceId,
      keyword_id: keywordId,
      status,
      limit,
      offset
    });
    const forceRefresh = searchParams.get('refresh') === 'true';
    try {
      const result = await getCachedOrFetch(cacheKey, async () => {
        return await getKeywordDisplacedPins(sql, keywordId, { status, limit, offset, env, forceRefresh, workspaceId });
      }, 30000, 120000, { forceRefresh });
      return jsonResponse(result, 200, 15);
    } catch (err) {
      return handleScopedKeywordError(err);
    }
  });

  // 4B. GET /api/keywords/promoted (Keyword SERP Studio Promoted Ads tab)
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

  // 5A. GET /api/keywords/:keywordId/newborn (Keyword Studio Newborn Tab — campaign OR standalone)
  app.get('/api/keywords/:keywordId/newborn', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const keywordId = parseStrictPositiveInt(request.params?.keywordId);
    if (!keywordId) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer keywordId is required.' }, 400, -1);
    }
    try {
      const result = await listKeywordNewbornPins(sql, {
        keywordId,
        workspaceId,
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

  // 5B. POST /api/keywords/:keywordId/newborn/extract (Zero-VPS-Egress Keyword Newborn Extraction)
  app.post('/api/keywords/:keywordId/newborn/extract', async (request, reply) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const keywordId = parseStrictPositiveInt(request.params?.keywordId);
    if (!keywordId) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer keywordId is required.' }, 400, -1);
    }
    const body = await request.json().catch(() => ({}));
    try {
      const res = await extractKeywordNewbornPins(sql, {
        keywordId,
        workspaceId,
        body,
        env,
        ctx
      });
      if (res.circuitBreaker) {
        if (reply && typeof reply.header === 'function') {
          reply.header('Retry-After', String(res.circuitBreaker.remaining_seconds));
          reply.header('X-Circuit-Breaker', 'OPEN');
        }
        return jsonResponse({
          success: false,
          error: 'PINTEREST_RATE_LIMITED',
          message: `Pinterest rate-limit circuit breaker is active. Operations cooling down for ${res.circuitBreaker.remaining_seconds}s.`,
          retry_after: res.circuitBreaker.remaining_seconds,
          reason: res.circuitBreaker.reason,
          ...(res.circuitBreaker.host ? { host: res.circuitBreaker.host } : {})
        }, 429, -1);
      }
      return jsonResponse(res.payload, res.status, -1);
    } catch (err) {
      return handleScopedKeywordError(err);
    }
  });

  // 6A. GET /api/keywords/:keywordId/taxonomy (Keyword Studio 5-Surface Scoped Taxonomy Engine)
  app.get('/api/keywords/:keywordId/taxonomy', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const keywordId = parseStrictPositiveInt(request.params?.keywordId);
    if (!keywordId) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer keywordId is required.' }, 400, -1);
    }
    const rawRel = searchParams.get('include_related');
    const parsedRel = parseOptionalTaxonomyBool(rawRel);
    if (!parsedRel.valid) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: `Invalid include_related value "${rawRel}". Allowed: true, false, 1, 0.` }, 400, -1);
    }
    const rawFolderId = searchParams.get('folder_id');
    let folderId = null;
    if (rawFolderId !== null && String(rawFolderId).trim() !== '') {
      folderId = parseStrictPositiveInt(rawFolderId);
      if (!folderId) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer folder_id is required.' }, 400, -1);
      }
    }
    const refresh = searchParams.get('refresh') === 'true' || searchParams.get('force') === 'true';
    try {
      const payload = await getKeywordTaxonomyIntelligence(sql, keywordId, {
        workspaceId,
        folderId,
        surface: searchParams.get('surface') || 'all',
        includeRelated: parsedRel.value,
        tree: searchParams.get('tree') || '',
        q: searchParams.get('q') || '',
        sort: searchParams.get('sort') || 'velocity',
        page: searchParams.get('page') || 1,
        limit: searchParams.get('limit') || 25,
        tab: searchParams.get('tab') || '',
        tabPage: searchParams.get('tab_page') || 1,
        tabLimit: searchParams.get('tab_limit') || 25,
        tabSort: searchParams.get('tab_sort') || '',
        pairsMode: searchParams.get('pairs_mode') || 'pairs',
        refresh
      });
      return jsonResponse(payload, 200, refresh ? 0 : 15);
    } catch (err) {
      return handleScopedKeywordError(err);
    }
  });

  // 6B. GET /api/keywords/:keywordId/taxonomy/pins (Keyword Studio Paginated Matching Branch/Tag/Tuple Pins)
  app.get('/api/keywords/:keywordId/taxonomy/pins', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const keywordId = parseStrictPositiveInt(request.params?.keywordId);
    if (!keywordId) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer keywordId is required.' }, 400, -1);
    }
    const rawRel = searchParams.get('include_related');
    const parsedRel = parseOptionalTaxonomyBool(rawRel);
    if (!parsedRel.valid) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: `Invalid include_related value "${rawRel}". Allowed: true, false, 1, 0.` }, 400, -1);
    }
    const rawFolderId = searchParams.get('folder_id');
    let folderId = null;
    if (rawFolderId !== null && String(rawFolderId).trim() !== '') {
      folderId = parseStrictPositiveInt(rawFolderId);
      if (!folderId) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer folder_id is required.' }, 400, -1);
      }
    }
    const refresh = searchParams.get('refresh') === 'true' || searchParams.get('force') === 'true';
    const rawTags = typeof searchParams.getAll === 'function'
      ? searchParams.getAll('tags').flatMap((v) => String(v || '').split(/[|,]+/))
      : String(searchParams.get('tags') || '').split(/[|,]+/);
    const lim = Math.max(1, Math.min(100, Number.parseInt(searchParams.get('limit'), 10) || 24));
    const rawOffset = searchParams.get('offset');
    const rawPage = searchParams.get('page');
    const offset = rawOffset !== null && rawOffset !== ''
      ? Math.max(0, Number.parseInt(rawOffset, 10) || 0)
      : (rawPage !== null && rawPage !== '' ? Math.max(0, (Math.max(1, Number.parseInt(rawPage, 10) || 1) - 1) * lim) : 0);
    try {
      const payload = await getKeywordTaxonomyPins(sql, keywordId, {
        workspaceId,
        folderId,
        surface: searchParams.get('surface') || 'all',
        includeRelated: parsedRel.value,
        branch: searchParams.get('branch') || searchParams.get('tree') || '',
        standalone: searchParams.get('standalone') || '',
        term: searchParams.get('term') || '',
        tags: rawTags.map((s) => s.trim()).filter(Boolean),
        mode: searchParams.get('mode') || 'all',
        sort: searchParams.get('sort') || 'velocity',
        limit: lim,
        offset,
        refresh
      });
      return jsonResponse(payload, 200, refresh ? 0 : 15);
    } catch (err) {
      return handleScopedKeywordError(err);
    }
  });

  // 6C. POST /api/keywords/:keywordId/taxonomy/sync (Zero-Cookie Taxonomy Sync — Fleet 202 / Direct 200)
  app.post('/api/keywords/:keywordId/taxonomy/sync', async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    const keywordId = parseStrictPositiveInt(request.params?.keywordId);
    if (!keywordId) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer keywordId is required.' }, 400, -1);
    }
    const body = await request.json().catch(() => ({}));
    try {
      await assertKeywordInWorkspace(sql, keywordId, workspaceId);
      const wsSettings = await getWorkspaceSettings(sql, workspaceId);
      const interactiveCap = normalizeTaxonomyInteractiveSyncLimit(wsSettings?.taxonomy_interactive_sync_limit, 5000);
      const effectiveBody = (body && typeof body === 'object' && !Array.isArray(body) && body.max_terms === undefined && body.maxTerms === undefined)
        ? { ...body, max_terms: interactiveCap }
        : body;
      const res = await dispatchOrRunTaxonomySync(sql, {
        mode: 'keyword_sync',
        workspaceId,
        keywordId,
        body: effectiveBody,
        env,
        directMaxTermsCap: interactiveCap
      });
      if (res.circuitBreaker) return sendPinterestCircuitBreakerResponse(res.circuitBreaker, reply);
      if (res.status === 200) {
        invalidateKeywordTaxonomyCache(workspaceId, keywordId);
        await invalidateWorkspaceEdgeCache(workspaceId, 'keywords:serp-compare', 'folders:');
      }
      return jsonResponse(res.payload, res.status, -1);
    } catch (err) {
      return handleScopedKeywordError(err);
    }
  });
}
