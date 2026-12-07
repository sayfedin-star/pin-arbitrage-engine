/**
 * src/routes/keywords-serp-routes.mjs
 *
 * Native Fastify Route Plugin for Keyword SERP Read, Visual Lens, Displaced Pins, Trajectory & Dossier:
 * - GET /api/keywords/pins
 * - GET /api/keywords/visual-search
 * - GET /api/keywords/serp-compare
 * - GET /api/keywords/displaced
 * - GET /api/keywords/pins/trajectory
 * - GET /api/keywords/pins/dossier
 * (Retired `/api/keywords/guides` and `/api/keywords/intelligence` omitted.)
 */

import {
  resolveKeywordBySlug,
  getKeywordPins,
  listKeywordPromotedPins,
  fetchVisualSearchLens,
  getKeywordSERPComparison,
  getKeywordDisplacedPins,
  getPinPerformanceTrajectory,
  getPinDeepDossier
} from '../modules/keywords/service.mjs';
import { resolveActivePinterestCookie } from '../modules/workspaces/context.mjs';
import { assertPinVisibleWithAnchor } from '../modules/workspaces/ownership-sql.mjs';
import { parseStrictPositiveInt } from '../modules/workspaces/entity-lifecycle.mjs';
import { launchManualRelatedSeedDeep } from '../modules/related-pins/seed-deep-dispatch.mjs';
import {
  jsonResponse,
  buildCanonicalCacheKey,
  getCachedOrFetch,
  invalidateEdgeCache,
  isValidPinId
} from '../http/security-and-response.mjs';

function handleScopedKeywordError(err) {
  if (err?.status === 404 || err?.status === 400 || err?.status === 409) {
    return jsonResponse({
      success: false,
      error: err.code || (err.status === 409 ? 'KEYWORD_SHARED' : (err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST')),
      message: err.message
    }, err.status);
  }
  throw err;
}

export async function keywordsSerpRoutesPlugin(app) {
  // 1. GET /api/keywords/pins
  app.get('/api/keywords/pins', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const rawKwId = searchParams.get('keyword_id');
    let keywordId = null;
    if (rawKwId !== null && String(rawKwId).trim() !== '') {
      keywordId = parseStrictPositiveInt(rawKwId);
      if (!keywordId) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer keyword_id is required' }, 400);
    }
    const slug = searchParams.get('slug') || searchParams.get('keyword');
    try {
      if (!keywordId && slug) {
        const resolved = await resolveKeywordBySlug(sql, slug, false, { workspaceId });
        if (resolved) keywordId = resolved.id;
      }
      if (!keywordId) return jsonResponse({ error: 'keyword_id is required' }, 400);
      const cacheKey = buildCanonicalCacheKey('keywords:pins', {
        workspace_id: workspaceId,
        keyword_id: keywordId,
        slug: slug || ''
      });
      const result = await getCachedOrFetch(cacheKey, async () => {
        const pins = await getKeywordPins(sql, keywordId, { workspaceId });
        return { success: true, pins };
      }, 30000, 120000);
      return jsonResponse(result, 200, 15);
    } catch (err) {
      return handleScopedKeywordError(err);
    }
  });

  // 2. GET /api/keywords/visual-search (Hybrid SERP Camera Lens preview with strict ownership gate)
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
      const refresh = searchParams.get('refresh') === 'true' || searchParams.get('force') === 'true';
      const activeCookie = await resolveActivePinterestCookie(sql, { workspaceId, env });
      const cookie = activeCookie?.rawCookie || '';
      const result = await fetchVisualSearchLens(sql, pinId, cookie, env, { workspaceId, refresh });
      return jsonResponse(result, result.success ? 200 : 500, refresh ? -1 : 15);
    } catch (err) {
      return handleScopedKeywordError(err);
    }
  });

  // 2B. POST /api/keywords/visual-search/seed-deep (SERP Camera Lens manual `seed_deep` launch)
  app.post('/api/keywords/visual-search/seed-deep', async (request) => {
    const { sql, workspaceId, env } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const rawPinIds = body?.pin_ids ?? body?.seed_pin_ids ?? (body?.pin_id !== undefined ? [body.pin_id] : []);
    try {
      const result = await launchManualRelatedSeedDeep(sql, {
        workspaceId,
        folderId: body?.folder_id ?? body?.folderId ?? null,
        pinIds: rawPinIds,
        maxPages: body?.max_pages ?? body?.maxPages ?? 20,
        forceRecrawl: Boolean(body?.force_recrawl ?? body?.forceRecrawl ?? body?.force),
        sourceType: 'manual',
        env
      });
      if (!result.ok) {
        return jsonResponse({
          success: false,
          error: result.error || 'DISPATCH_FAILED',
          message: result.message || 'Failed to launch Related Pins seed_deep workflow.'
        }, result.status || 502, -1);
      }
      return jsonResponse({ success: true, ...result }, 202, -1);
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

  // 5. GET /api/keywords/pins/trajectory
  app.get('/api/keywords/pins/trajectory', async (request) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const pinId = searchParams.get('pin_id');
    if (!pinId) return jsonResponse({ error: 'pin_id is required' }, 400);
    const rawKwId = searchParams.get('keyword_id');
    let keywordId = null;
    if (rawKwId !== null && String(rawKwId).trim() !== '') {
      keywordId = parseStrictPositiveInt(rawKwId);
      if (!keywordId) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer keyword_id is required' }, 400);
    }
    const range = searchParams.get('range') || 'all';
    const forceRefresh = searchParams.get('refresh') === 'true';
    try {
      const result = await getPinPerformanceTrajectory(sql, keywordId, pinId, range, { env, forceRefresh, workspaceId });
      return jsonResponse(result);
    } catch (err) {
      return handleScopedKeywordError(err);
    }
  });

  // 6. GET /api/keywords/pins/dossier
  app.get('/api/keywords/pins/dossier', async (request) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const pinId = searchParams.get('pin_id');
    if (!pinId) return jsonResponse({ error: 'pin_id is required' }, 400);
    const rawKwId = searchParams.get('keyword_id');
    let keywordId = null;
    if (rawKwId !== null && String(rawKwId).trim() !== '') {
      keywordId = parseStrictPositiveInt(rawKwId);
      if (!keywordId) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer keyword_id is required' }, 400);
    }
    const forceRefresh = searchParams.get('refresh') === 'true';
    const cacheKey = buildCanonicalCacheKey('keywords:pin-dossier', {
      workspace_id: workspaceId,
      pin_id: pinId,
      keyword_id: keywordId || ''
    });
    if (forceRefresh) await invalidateEdgeCache(cacheKey);
    try {
      const result = await getCachedOrFetch(
        cacheKey,
        () => getPinDeepDossier(sql, pinId, keywordId, { forceRefresh, env, isReadOnly: true, workspaceId }),
        30000,
        120000,
        { forceRefresh }
      );
      return jsonResponse(result, 200, 15);
    } catch (err) {
      return handleScopedKeywordError(err);
    }
  });
}
