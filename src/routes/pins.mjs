/**
 * src/routes/pins.mjs
 *
 * Universal Pin Intelligence & Multi-Tier Routing Native Fastify Route Plugin (`< 190 LOC`):
 * - Related pins routes (`./pins-related-routes.mjs`)
 * - Mutation routes (`./pins-mutation-routes.mjs`)
 * - GET /api/pins/resolve-shortlink
 * - GET /api/pins/:pin_id/annotations-intel
 * - GET /api/pins/:pin_id
 */

import { fetchUniversalPinDossier } from '../modules/pins/dossier-reader.mjs';
import { resolvePinterestShortlink } from '../core/pinterest/index.mjs';
import { sanitizeHttpUrl } from '../domain/wire-sanitizer.mjs';
import { MAX_VISUAL_ANNOTATION_TAGS } from '../domain/pin-intelligence.mjs';
import { fetchPinAnnotationsIntel } from '../modules/pins/annotations-intel.mjs';
import { assertPinVisibleWithAnchor } from '../modules/workspaces/ownership-sql.mjs';
import { parseStrictPositiveInt } from '../modules/workspaces/entity-lifecycle.mjs';
import { assertKeywordInWorkspace } from '../modules/keywords/service.mjs';
import { API_ERROR_RESPONSES } from './schemas/hot-responses.mjs';
import { PIN_DOSSIER_200_SCHEMA } from './schemas/pin-dossier-schema.mjs';
import { pinDossierCache } from '../lib/cache-registry.mjs';
import { hasForceRefreshQuery } from '../http/conditional-cache.mjs';
import {
  apiOk,
  apiError,
  jsonResponse,
  isValidPinId,
  redactSecrets
} from '../http/security-and-response.mjs';
import { registerPinRelatedRoutes } from './pins-related-routes.mjs';
import { registerPinMutationRoutes } from './pins-mutation-routes.mjs';
import { schedulePostCrawlFanout } from '../modules/fanout/post-crawl-fanout.mjs';

const sqlInstanceTags = new WeakMap();
let nextSqlInstanceTag = 1;

function getSqlInstanceTag(sql) {
  if (!sql || (typeof sql !== 'function' && typeof sql !== 'object')) return 0;
  let tag = sqlInstanceTags.get(sql);
  if (!tag) {
    tag = nextSqlInstanceTag++;
    sqlInstanceTags.set(sql, tag);
  }
  return tag;
}

export async function pinsRoutesPlugin(app) {
  registerPinRelatedRoutes(app);
  registerPinMutationRoutes(app);

  // 0. GET /api/pins/resolve-shortlink?url=...
  app.get('/api/pins/resolve-shortlink', async (request) => {
    const { searchParams } = request.paeApi;
    const rawUrl = searchParams.get('url') || searchParams.get('shortlink') || searchParams.get('slug') || '';
    if (!rawUrl) {
      return apiError('BAD_REQUEST', 'Missing url query parameter', 400);
    }
    try {
      const res = await resolvePinterestShortlink(rawUrl);
      const safeResolvedUrl = sanitizeHttpUrl(res?.resolved_url || '');
      if (res && res.ok && res.pin_id) {
        return apiOk({
          pin_id: res.pin_id,
          resolved_url: safeResolvedUrl || `https://www.pinterest.com/pin/${res.pin_id}/`
        }, 200, 2592000);
      }
      return apiError(
        res?.error || 'SHORTLINK_RESOLUTION_FAILED',
        'Unable to resolve Pinterest shortlink',
        404,
        { pin_id: null, resolved_url: safeResolvedUrl || '' }
      );
    } catch (err) {
      return apiError('SHORTLINK_RESOLUTION_ERROR', redactSecrets(err?.message || String(err)), 500, { pin_id: null });
    }
  });

  // 2B. GET /api/pins/:pin_id/annotations-intel
  app.get('/api/pins/:pin_id/annotations-intel', async (request) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const pinId = String(request.params?.pin_id || '');
    const effectiveWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : 1;
    if (!pinId || !isValidPinId(pinId)) {
      return jsonResponse({
        success: false,
        error: 'INVALID_PIN_ID',
        message: 'Pin ID must be a valid identifier (numeric Snowflake, 10-30 digits)'
      }, 400, 0);
    }
    try {
      await assertPinVisibleWithAnchor(sql, pinId, effectiveWid);
    } catch (ownErr) {
      if (ownErr?.status === 404 || ownErr?.status === 400) {
        return jsonResponse({ success: false, error: ownErr.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message: redactSecrets(ownErr.message) }, ownErr.status, 0);
      }
      throw ownErr;
    }
    try {
      const force = hasForceRefreshQuery(request);
      const cacheKey = `ws:${effectiveWid}:ann-intel:${pinId}:sql:${getSqlInstanceTag(sql)}`;
      const fetchAnnotations = async () => {
        const fresh = await fetchPinAnnotationsIntel({
          sql,
          pinId,
          workspaceId: effectiveWid,
          force,
          concurrency: 4,
          maxItems: MAX_VISUAL_ANNOTATION_TAGS,
          overallTimeoutMs: 10500,
          perRequestTimeoutMs: 3500,
          env,
          ...(typeof env?.FETCH_INTEREST_VOLUME === 'function' ? { fetchInterestFn: env.FETCH_INTEREST_VOLUME } : {})
        });
        if (fresh?.found && (force || Number(fresh.payload?.fetched_live || fresh.payload?.fresh_fetched || 0) > 0)) {
          schedulePostCrawlFanout({
            sql,
            env,
            ctx,
            workspaceId: effectiveWid,
            source: 'pin_annotations_intel',
            scopes: ['pins', 'taxonomy']
          });
        }
        return fresh;
      };
      const result = force
        ? await fetchAnnotations()
        : await pinDossierCache.getOrFetch(cacheKey, fetchAnnotations, {
            ttlMs: 30_000,
            shouldCache: (val) => Boolean(val && val.found && val.payload && val.payload.success !== false)
          });
      if (!result.found) {
        return jsonResponse({ success: false, error: 'NOT_FOUND', message: `Pin not found for pin_id: ${pinId}`, pin_id: pinId }, 404, 0);
      }
      return jsonResponse(result.payload, 200, force ? 0 : 15);
    } catch (err) {
      return jsonResponse({ success: false, error: 'ANNOTATIONS_INTEL_ERROR', message: redactSecrets(err.message), pin_id: pinId }, 500, 0);
    }
  });

  // 3B. GET /api/pins/:pin_id?keyword_id=&range=
  app.get('/api/pins/:pin_id', {
    schema: {
      response: {
        200: PIN_DOSSIER_200_SCHEMA,
        ...API_ERROR_RESPONSES
      }
    }
  }, async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const pinId = String(request.params?.pin_id || '');
    const effectiveWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : 1;
    if (!pinId || !isValidPinId(pinId)) {
      return jsonResponse({
        success: false,
        error: 'INVALID_PIN_ID',
        message: 'Pin ID must be a valid identifier (numeric Snowflake, 10-30 digits)'
      }, 400);
    }

    const rawKwId = searchParams?.get('keyword_id');
    let focusedKeywordId = null;
    if (rawKwId !== null && rawKwId !== undefined && String(rawKwId).trim() !== '') {
      focusedKeywordId = parseStrictPositiveInt(rawKwId);
      if (!focusedKeywordId) {
        return jsonResponse({
          success: false,
          error: 'BAD_REQUEST',
          message: 'Valid positive integer keyword_id is required'
        }, 400);
      }
    }

    const rawRange = String(searchParams?.get('range') || 'all').trim().toLowerCase();
    if (rawRange !== 'all' && !/^[1-9]\d{0,2}d?$/.test(rawRange)) {
      return jsonResponse({
        success: false,
        error: 'BAD_REQUEST',
        message: 'Invalid range parameter. Expected "all" or a positive day count such as "7d", "14d", or "30d".'
      }, 400);
    }

    let pinVisibility;
    try {
      const checks = [assertPinVisibleWithAnchor(sql, pinId, effectiveWid)];
      if (focusedKeywordId !== null) {
        checks.push(assertKeywordInWorkspace(sql, focusedKeywordId, effectiveWid));
      }
      [pinVisibility] = await Promise.all(checks);
    } catch (ownErr) {
      if (ownErr?.status === 404 || ownErr?.status === 400) {
        return jsonResponse({
          success: false,
          error: ownErr.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST',
          message: redactSecrets(ownErr.message)
        }, ownErr.status);
      }
      return jsonResponse({
        success: false,
        error: 'DB_UNAVAILABLE',
        message: 'Pin database is temporarily unavailable. Please retry.'
      }, 503);
    }

    try {
      const bypassCache = searchParams?.get('refresh') === 'true' || searchParams?.get('force') === 'true';
      const dossier = await fetchUniversalPinDossier({
        sql,
        pinId,
        workspaceId: effectiveWid,
        wsAnchorDateOverride: pinVisibility?.anchorDate,
        focusedKeywordId,
        range: rawRange,
        bypassCache
      });

      if (!dossier || !dossier.pin_id || !dossier.success) {
        const isUnavailable = dossier?.error === 'DB_UNAVAILABLE' || dossier?.circuit_broken;
        return jsonResponse({
          success: false,
          error: isUnavailable ? 'DB_UNAVAILABLE' : 'NOT_FOUND',
          message: dossier?.message || (isUnavailable ? 'Pin database is temporarily unavailable. Please retry.' : `Pin dossier not found for pin_id: ${pinId}`)
        }, isUnavailable ? 503 : 404);
      }
      return jsonResponse(dossier, 200, bypassCache ? 0 : 15);
    } catch (err) {
      return jsonResponse({ success: false, error: 'INTERNAL_ERROR', message: redactSecrets(err.message), pin_id: pinId }, 500);
    }
  });
}
