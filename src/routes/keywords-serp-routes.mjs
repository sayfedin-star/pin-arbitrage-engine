/**
 * src/routes/keywords-serp-routes.mjs
 *
 * Native Fastify Route Plugin for Keyword SERP Read, Displaced Pins,
 * Promoted Ads, Keyword Newborn & Scoped Taxonomy Engine.
 */

import {
  listKeywordPromotedPins,
  getKeywordSERPComparison
} from '../modules/keywords/serp-dossier-service.mjs';
import { resolveKeywordBySlug } from '../modules/keywords/settings.mjs';
import {
  assertKeywordInWorkspace,
  getKeywordDisplacedPins
} from '../modules/keywords/displaced-and-tombstones.mjs';
import {
  getScopedTaxonomyIntelligence,
  getScopedTaxonomyPins
} from '../modules/keywords/scoped-taxonomy-engine.mjs';
import { invalidateWorkspaceCaches } from '../lib/cache-registry.mjs';
import { parseOptionalTaxonomyBool } from '../modules/keywords/taxonomy-sql-shared.mjs';
import { dispatchOrRunTaxonomySync } from '../modules/keywords/taxonomy-harvester-core.mjs';
import { listKeywordNewbornPins, extractKeywordNewbornPins } from '../modules/newborn/keyword-newborn-service.mjs';
import { parseStrictPositiveInt } from '../modules/workspaces/entity-lifecycle.mjs';
import {
  jsonResponse,
  buildCanonicalCacheKey,
  getCachedOrFetch,
  redactSecrets
} from '../http/security-and-response.mjs';
import {
  executeTaxonomySyncRoute,
  parsePaginationParams,
  sendRateLimitedResponse
} from './route-helpers.mjs';
import { buildOkResponseSchema } from './schemas/shared-primitives.mjs';
import { enforceArrayWireBudget } from '../lib/wire-budget.mjs';
import {
  KEYWORD_SERP_COMPARE_200_SCHEMA,
  KEYWORD_DISPLACED_200_SCHEMA,
  SCOPED_TAXONOMY_200_SCHEMA,
  SCOPED_TAXONOMY_PINS_200_SCHEMA
} from './schemas/keywords-taxonomy-schemas.mjs';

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
  // 3. GET /api/keywords/serp-compare
  app.get('/api/keywords/serp-compare', buildOkResponseSchema(KEYWORD_SERP_COMPARE_200_SCHEMA), async (request) => {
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

  // 4. GET /api/keywords/displaced & GET /api/keywords/:keywordId/displaced
  const handleDisplacedRequest = async (request, explicitKeywordId = null) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const keywordId = parseStrictPositiveInt(explicitKeywordId ?? searchParams.get('keyword_id'));
    if (!keywordId) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer keyword_id is required' }, 400);
    const status = searchParams.get('status') || 'ALL';
    const filter = String(searchParams.get('filter') || searchParams.get('vault_filter') || 'all').trim().toLowerCase();
    const q = String(searchParams.get('q') || searchParams.get('search') || '').trim();
    const format = String(searchParams.get('format') || 'ALL').trim().toUpperCase();
    const sort = String(searchParams.get('sort') || '').trim().toLowerCase();
    const tag = String(searchParams.get('tag') || searchParams.get('tags') || '').trim();
    const domain = String(searchParams.get('domain') || '').trim();
    const creator = String(searchParams.get('creator') || '').trim();
    const { limit, offset } = parsePaginationParams(searchParams, { defaultLimit: 10, maxLimit: 500 });
    const cacheKey = buildCanonicalCacheKey('keywords:displaced', {
      workspace_id: workspaceId, keyword_id: keywordId, status, filter, q, format, sort, tag, domain, creator, limit, offset
    });
    const forceRefresh = searchParams.get('refresh') === 'true';
    try {
      const result = await getCachedOrFetch(
        cacheKey,
        () => getKeywordDisplacedPins(sql, keywordId, { status, filter, q, format, sort, tag, domain, creator, limit, offset, env, forceRefresh, workspaceId }),
        30000, 120000, { forceRefresh }
      );
      return jsonResponse(result, 200, 15);
    } catch (err) {
      return handleScopedKeywordError(err);
    }
  };
  app.get('/api/keywords/displaced', buildOkResponseSchema(KEYWORD_DISPLACED_200_SCHEMA), (request) => handleDisplacedRequest(request, null));
  app.get('/api/keywords/:keywordId/displaced', buildOkResponseSchema(KEYWORD_DISPLACED_200_SCHEMA), (request) => handleDisplacedRequest(request, request.params?.keywordId));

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
    const rawFolderId = searchParams.get('folder_id');
    const folderId = (rawFolderId !== null && String(rawFolderId).trim() !== '') ? parseStrictPositiveInt(rawFolderId) : null;
    const activeOnly = searchParams.get('active_only') === 'true';
    const limit = Math.min(250, Math.max(1, Number(searchParams.get('limit')) || 100));
    try {
      if (!keywordId && slug) {
        const resolved = await resolveKeywordBySlug(sql, slug, false, { workspaceId });
        if (resolved) keywordId = resolved.id;
      }
      if (!keywordId) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer keyword_id or slug is required' }, 400);
      const result = await listKeywordPromotedPins(sql, keywordId, { workspaceId, folderId, activeOnly, limit });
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
      if (res.status >= 200 && res.status < 300) {
        invalidateWorkspaceCaches(workspaceId, {
          keywordId,
          scopes: ['newborn', 'keywords', 'folders', 'pins', 'taxonomy', 'domains', 'creators', 'pulse']
        });
      }
      return jsonResponse(res.payload, res.status, -1);
    } catch (err) {
      return handleScopedKeywordError(err);
    }
  });

  // 6A. GET /api/keywords/:keywordId/taxonomy
  app.get('/api/keywords/:keywordId/taxonomy', buildOkResponseSchema(SCOPED_TAXONOMY_200_SCHEMA), async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const common = parseKeywordTaxonomyCommonParams(request);
    if (!common.ok) return common.response;
    try {
      const payload = await getScopedTaxonomyIntelligence(sql, {
        scope: 'keyword',
        keywordId: common.keywordId,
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
  app.get('/api/keywords/:keywordId/taxonomy/pins', buildOkResponseSchema(SCOPED_TAXONOMY_PINS_200_SCHEMA), async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const common = parseKeywordTaxonomyCommonParams(request);
    if (!common.ok) return common.response;
    const rawTags = typeof searchParams.getAll === 'function'
      ? searchParams.getAll('tags').flatMap((v) => String(v || '').split(/[|,]+/))
      : String(searchParams.get('tags') || '').split(/[|,]+/);
    const { limit, offset } = parsePaginationParams(searchParams, { defaultLimit: 24, maxLimit: 100 });
    try {
      const payload = await getScopedTaxonomyPins(sql, {
        scope: 'keyword',
        keywordId: common.keywordId,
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
      return jsonResponse(enforceArrayWireBudget(payload, { listPaths: ['pins'] }), 200, common.refresh ? 0 : 15);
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
    return executeTaxonomySyncRoute(app, request, reply, {
      mode: 'keyword_sync',
      keywordId,
      dispatchOrRunTaxonomySyncFn: dispatchOrRunTaxonomySync,
      onSuccess: () => {
        invalidateWorkspaceCaches(workspaceId, { keywordId, scopes: ['taxonomy', 'keywords', 'folders', 'pins'] });
      },
      onError: handleScopedKeywordError
    });
  });
}
