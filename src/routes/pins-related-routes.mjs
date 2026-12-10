/**
 * src/routes/pins-related-routes.mjs
 *
 * Extracted Pin Dossier Related Pins Read & Manual `seed_deep` Fleet Launch Routes (`< 100 LOC`):
 * - `GET /api/pins/:pin_id/related-pins`
 * - `POST /api/pins/:pin_id/related-pins/crawl` ("Launch Related Fleet")
 */

import { assertPinVisibleWithAnchor } from '../modules/workspaces/ownership-sql.mjs';
import {
  getWorkspaceSettingsBundle,
  normalizeRelatedPinEngineMode,
  VALID_RELATED_PIN_ENGINE_MODES
} from '../modules/workspaces/context.mjs';
import { fetchVisualSearchLens } from '../modules/keywords/serp-visual-lens.mjs';
import { loadPinRelatedPinsContext } from '../modules/pins/dossier-related.mjs';
import { trackRelatedPinCandidatesBatch } from '../modules/pins/related-pin-tracker.mjs';
import { launchManualRelatedSeedDeep } from '../modules/related-pins/seed-deep-dispatch.mjs';
import { invalidatePinMutationCaches } from './pins-helpers.mjs';
import {
  jsonResponse,
  clampLimit,
  checkPinterestCircuitBreaker,
  isValidPinId,
  redactSecrets
} from '../http/security-and-response.mjs';

export function registerPinRelatedRoutes(app) {
  // GET /api/pins/:pin_id/related-pins
  app.get('/api/pins/:pin_id/related-pins', async (request, reply) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const pinId = String(request.params?.pin_id || '').trim();
    const effectiveWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : 1;
    if (!pinId || !isValidPinId(pinId)) {
      return jsonResponse({
        success: false,
        error: 'INVALID_PIN_ID',
        message: 'Pin ID must be a valid numeric Snowflake identifier (10-30 digits).'
      }, 400, -1);
    }
    const rawEngineParam = String(searchParams.get('engine_mode') || '').trim().toLowerCase();
    if (rawEngineParam && !VALID_RELATED_PIN_ENGINE_MODES.includes(rawEngineParam)) {
      return jsonResponse({
        success: false,
        error: 'BAD_REQUEST',
        message: `Invalid engine_mode. Allowed values: ${VALID_RELATED_PIN_ENGINE_MODES.join(', ')}`
      }, 400, -1);
    }
    try {
      await assertPinVisibleWithAnchor(sql, pinId, effectiveWid);
      const limit = clampLimit(searchParams.get('limit'), 60, 500);
      const offset = Math.max(0, parseInt(searchParams.get('offset') || '0', 10) || 0);
      const wantPreview = searchParams.get('preview') === 'true' || searchParams.get('live') === 'true';
      if (wantPreview) {
        const cb = await checkPinterestCircuitBreaker(env, 'www');
        if (cb?.active) {
          if (reply && typeof reply.header === 'function') {
            reply.header('Retry-After', String(cb.remaining_seconds));
            reply.header('X-Circuit-Breaker', 'OPEN');
          }
          return jsonResponse({
            success: false,
            error: 'PINTEREST_RATE_LIMITED',
            message: `Pinterest rate-limit circuit breaker is active. Operations cooling down for ${cb.remaining_seconds}s.`,
            retry_after: cb.remaining_seconds,
            reason: cb.reason,
            ...(cb.host ? { host: cb.host } : {})
          }, 429, -1);
        }
      }
      const [payload, bundle] = await Promise.all([
        loadPinRelatedPinsContext(sql, pinId, {
          workspaceId: effectiveWid,
          limit,
          offset
        }),
        getWorkspaceSettingsBundle(sql, effectiveWid, { includeCookieEnc: wantPreview, env })
      ]);
      const engineMode = normalizeRelatedPinEngineMode(
        rawEngineParam || bundle?.wsSettings?.pin_graph_rules?.engine_mode,
        'seo_pure'
      );
      let livePreview = null;
      if (wantPreview) {
        const refresh = searchParams.get('refresh') === 'true' || searchParams.get('force') === 'true';
        livePreview = await fetchVisualSearchLens(sql, pinId, bundle?.resolvedCookie?.rawCookie || '', env, {
          workspaceId: effectiveWid,
          refresh,
          engineMode
        });
      }
      return jsonResponse({
        success: true,
        seed_pin_id: pinId,
        engine_mode: engineMode,
        ...payload,
        limit,
        offset,
        related_pins: payload.nodes,
        ...(livePreview ? { live_preview: livePreview } : {})
      }, 200, wantPreview ? -1 : 15);
    } catch (err) {
      if (err?.code === 'CIRCUIT_BREAKER_OPEN') {
        return jsonResponse({
          success: false,
          error: 'PINTEREST_RATE_LIMITED',
          message: redactSecrets(err.message || 'Pinterest rate-limit circuit breaker is active.')
        }, 429, -1);
      }
      if (err?.status === 400 || err?.status === 404) {
        return jsonResponse({
          success: false,
          error: err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST',
          message: redactSecrets(err.message)
        }, err.status, -1);
      }
      throw err;
    }
  });

  // POST /api/pins/:pin_id/related-pins/crawl ("Launch Related Fleet" unified seed_deep)
  app.post('/api/pins/:pin_id/related-pins/crawl', async (request) => {
    const { sql, workspaceId, env } = request.paeApi;
    const pinId = String(request.params?.pin_id || '').trim();
    const effectiveWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : 1;
    if (!pinId || !isValidPinId(pinId)) {
      return jsonResponse({
        success: false,
        error: 'INVALID_PIN_ID',
        message: 'Pin ID must be a valid numeric Snowflake identifier (10-30 digits).'
      }, 400, -1);
    }
    const body = await request.json().catch(() => ({}));
    try {
      const result = await launchManualRelatedSeedDeep(sql, {
        workspaceId: effectiveWid,
        folderId: body?.folder_id ?? body?.folderId ?? null,
        pinIds: [pinId],
        maxPages: body?.max_pages ?? body?.maxPages ?? 20,
        forceRecrawl: Boolean(body?.force_recrawl ?? body?.forceRecrawl ?? body?.force),
        sourceType: 'manual',
        env
      });
      if (!result.ok) {
        return jsonResponse({
          success: false,
          error: result.error || 'DISPATCH_FAILED',
          message: result.message || 'Failed to dispatch Related Pins Fleet.'
        }, result.status || 502, -1);
      }
      return jsonResponse({ success: true, ...result }, 202, -1);
    } catch (err) {
      if (err?.status === 400 || err?.status === 404 || err?.status === 409) {
        return jsonResponse({
          success: false,
          error: err.code || (err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST'),
          message: redactSecrets(err.message)
        }, err.status, -1);
      }
      throw err;
    }
  });

  // POST /api/pins/:pin_id/related-pins/track (+ alias /track-batch) — Zero-IDOR 1-Click & Batch Track
  const handleTrackRelatedCandidates = async (request) => {
    const { sql, workspaceId, env } = request.paeApi;
    const pinId = String(request.params?.pin_id || '').trim();
    const effectiveWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : 1;
    if (!/^\d{10,30}$/.test(pinId)) {
      return jsonResponse({
        success: false,
        error: 'INVALID_PIN_ID',
        message: 'Pin ID must be a valid numeric Snowflake identifier (10-30 digits).'
      }, 400, -1);
    }
    const rawBody = (request.body && typeof request.body === 'object' && !Array.isArray(request.body))
      ? request.body
      : (typeof request.json === 'function' ? await request.json().catch(() => ({})) : {});

    const hasBatchList = Array.isArray(rawBody?.candidate_pin_ids) || Array.isArray(rawBody?.pin_ids);
    let candidatePinIds = [];
    if (hasBatchList) {
      candidatePinIds = Array.isArray(rawBody?.candidate_pin_ids) ? rawBody.candidate_pin_ids : rawBody.pin_ids;
    } else {
      const rawCandidate = rawBody?.candidate_pin_id ?? rawBody?.pin_id;
      const single = (typeof rawCandidate === 'string' || typeof rawCandidate === 'number')
        ? String(rawCandidate).trim()
        : '';
      if (single) candidatePinIds = [single];
    }

    if (!Array.isArray(candidatePinIds) || candidatePinIds.length === 0 || candidatePinIds.length > 250) {
      return jsonResponse({
        success: false,
        error: 'BAD_REQUEST',
        message: 'Provide candidate_pin_id or candidate_pin_ids (1 to 250 numeric Snowflake identifiers).'
      }, 400, -1);
    }
    if (candidatePinIds.some((id) => (typeof id !== 'string' && typeof id !== 'number') || !/^\d{10,30}$/.test(String(id).trim()))) {
      return jsonResponse({
        success: false,
        error: 'BAD_REQUEST',
        message: 'candidate_pin_id must be a valid numeric Snowflake identifier (10-30 digits).'
      }, 400, -1);
    }

    const folderId = rawBody?.folder_id ?? rawBody?.folderId ?? null;
    const watchlistOnly = Boolean(
      rawBody?.watchlist_only === true ||
      rawBody?.watchlistOnly === true ||
      (typeof folderId === 'string' && ['none', 'watchlist', 'watchlist_only'].includes(folderId.trim().toLowerCase()))
    );
    try {
      const result = await trackRelatedPinCandidatesBatch({
        sql,
        seedPinId: pinId,
        candidatePinIds,
        folderId,
        watchlistOnly,
        workspaceId: effectiveWid,
        singleMode: !hasBatchList,
        env
      });
      await invalidatePinMutationCaches(result.tracked_pin_ids?.[0] || pinId, effectiveWid);
      return jsonResponse(result, 200, -1);
    } catch (err) {
      if (err?.status === 400 || err?.status === 404) {
        return jsonResponse({
          success: false,
          error: err.code || (err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST'),
          message: redactSecrets(err.message)
        }, err.status, -1);
      }
      throw err;
    }
  };

  app.post('/api/pins/:pin_id/related-pins/track', handleTrackRelatedCandidates);
  app.post('/api/pins/:pin_id/related-pins/track-batch', handleTrackRelatedCandidates);
}
