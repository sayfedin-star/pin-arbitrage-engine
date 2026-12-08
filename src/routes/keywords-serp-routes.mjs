/**
 * src/routes/keywords-serp-routes.mjs
 *
 * Native Fastify Route Plugin for Keyword SERP Read, Visual Lens, Displaced Pins & Promoted Ads:
 * - GET /api/keywords/visual-search
 * - GET /api/keywords/serp-compare
 * - GET /api/keywords/displaced
 * - GET /api/keywords/promoted
 * (Retired `/api/keywords/pins`, `/api/keywords/guides`, `/api/keywords/intelligence`,
 * `/api/keywords/pins/trajectory`, and `/api/keywords/pins/dossier` omitted.)
 */

import {
  resolveKeywordBySlug,
  listKeywordPromotedPins,
  fetchVisualSearchLens,
  getKeywordSERPComparison,
  getKeywordDisplacedPins
} from '../modules/keywords/service.mjs';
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
  isValidPinId
} from '../http/security-and-response.mjs';

function handleScopedKeywordError(err) {
  if (err?.code === 'CIRCUIT_BREAKER_OPEN') {
    return jsonResponse({
      success: false,
      error: 'PINTEREST_RATE_LIMITED',
      message: err.message || 'Pinterest rate-limit circuit breaker is active.'
    }, 429, -1);
  }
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
      const guestOnly = bundle?.wsSettings?.guest_only_discovery === true;
      const cookie = guestOnly ? '' : (bundle?.resolvedCookie?.rawCookie || '');
      const engineMode = normalizeRelatedPinEngineMode(
        rawEngineParam || bundle?.wsSettings?.pin_graph_rules?.engine_mode,
        'seo_pure'
      );
      const result = await fetchVisualSearchLens(sql, pinId, cookie, env, {
        workspaceId,
        refresh,
        engineMode,
        guestOnly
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
}
