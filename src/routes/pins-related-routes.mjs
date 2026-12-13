/**
 * src/routes/pins-related-routes.mjs
 *
 * Pin Dossier Related Pins Routes (`< 310 LOC`):
 * - `GET /api/pins/:pin_id/related-pins` (server-side sorting, filtering & pagination)
 * - `POST /api/pins/:pin_id/related-pins/hydrate` (zero-cookie Pidgets hydration via `'pidgets'` CB)
 * - `POST /api/pins/:pin_id/related-pins/crawl` (Wave-1 `launchManualRelatedSeedDeep` / direct mode)
 * - `POST /api/pins/:pin_id/related-pins/track` & `/track-batch` (Campaign OR Personal Watchlist)
 */

import { assertPinVisibleWithAnchor } from '../modules/workspaces/ownership-sql.mjs';
import {
  getWorkspaceSettingsBundle,
  normalizeRelatedPinEngineMode,
  VALID_RELATED_PIN_ENGINE_MODES
} from '../modules/workspaces/context.mjs';
import { fetchVisualSearchLens } from '../modules/keywords/serp-visual-lens.mjs';
import { loadPinRelatedPinsContext } from '../modules/pins/dossier-related.mjs';
import { hydrateRelatedPinCandidatesPidgets } from '../modules/pins/related-pin-hydrator.mjs';
import { trackRelatedPinCandidatesBatch } from '../modules/pins/related-pin-tracker.mjs';
import { launchManualRelatedSeedDeep } from '../modules/related-pins/seed-deep-dispatch.mjs';
import { schedulePostCrawlFanout } from '../modules/fanout/post-crawl-fanout.mjs';
import { invalidatePinMutationCaches } from './pins-helpers.mjs';
import {
  jsonResponse,
  clampLimit,
  checkPinterestCircuitBreaker,
  tripPinterestCircuitBreaker,
  isValidPinId,
  redactSecrets
} from '../http/security-and-response.mjs';

const invalidPinIdRes = () => jsonResponse({
  success: false,
  error: 'INVALID_PIN_ID',
  message: 'Pin ID must be a valid numeric Snowflake identifier (10-30 digits).'
}, 400, -1);

const badReqRes = (message) => jsonResponse({ success: false, error: 'BAD_REQUEST', message }, 400, -1);

const rateLimitedRes = (reply, cb, message, extra = {}) => {
  if (reply && typeof reply.header === 'function') {
    reply.header('Retry-After', String(cb.remaining_seconds));
    reply.header('X-Circuit-Breaker', 'OPEN');
  }
  return jsonResponse({
    success: false,
    error: 'PINTEREST_RATE_LIMITED',
    message,
    retry_after: cb.remaining_seconds,
    ...(cb.reason ? { reason: cb.reason } : {}),
    ...(cb.host ? { host: cb.host } : {}),
    ...extra
  }, 429, -1);
};

export function registerPinRelatedRoutes(app) {
  // GET /api/pins/:pin_id/related-pins
  app.get('/api/pins/:pin_id/related-pins', async (request, reply) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const pinId = String(request.params?.pin_id || '').trim();
    const effectiveWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : 1;
    if (!pinId || !isValidPinId(pinId)) return invalidPinIdRes();
    const rawEngineParam = String(searchParams.get('engine_mode') || '').trim().toLowerCase();
    if (rawEngineParam && !VALID_RELATED_PIN_ENGINE_MODES.includes(rawEngineParam)) {
      return badReqRes(`Invalid engine_mode. Allowed values: ${VALID_RELATED_PIN_ENGINE_MODES.join(', ')}`);
    }
    try {
      await assertPinVisibleWithAnchor(sql, pinId, effectiveWid);
      const limit = clampLimit(searchParams.get('limit'), 60, 500);
      const offset = Math.max(0, parseInt(searchParams.get('offset') || '0', 10) || 0);
      const sort = searchParams.get('sort') || 'extracted';
      const dir = searchParams.get('dir') || '';
      const linkFilter = searchParams.get('link_filter') || searchParams.get('linkFilter') || 'all';
      const fresh30d = searchParams.get('fresh_30d') === 'true' || searchParams.get('fresh30d') === 'true';
      const trackedOnly = searchParams.get('tracked_only') === 'true' || searchParams.get('trackedOnly') === 'true';
      const search = searchParams.get('q') || searchParams.get('search') || '';
      const wantPreview = searchParams.get('preview') === 'true' || searchParams.get('live') === 'true';
      if (wantPreview) {
        const cb = await checkPinterestCircuitBreaker(env, 'www');
        if (cb?.active) {
          return rateLimitedRes(reply, cb, `Pinterest rate-limit circuit breaker is active. Operations cooling down for ${cb.remaining_seconds}s.`);
        }
      }
      const [payload, bundle] = await Promise.all([
        loadPinRelatedPinsContext(sql, pinId, {
          workspaceId: effectiveWid,
          limit,
          offset,
          sort,
          dir,
          linkFilter,
          fresh30d,
          trackedOnly,
          search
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

  // POST /api/pins/:pin_id/related-pins/hydrate (zero-cookie Pidgets strictly through 'pidgets' CB)
  app.post('/api/pins/:pin_id/related-pins/hydrate', async (request, reply) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const pinId = String(request.params?.pin_id || '').trim();
    const effectiveWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : 1;
    if (!pinId || !isValidPinId(pinId)) return invalidPinIdRes();
    try {
      await assertPinVisibleWithAnchor(sql, pinId, effectiveWid);
    } catch (ownErr) {
      if (ownErr?.status === 400 || ownErr?.status === 404) {
        return jsonResponse({
          success: false,
          error: ownErr.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST',
          message: redactSecrets(ownErr.message)
        }, ownErr.status, -1);
      }
      throw ownErr;
    }

    const cb = await checkPinterestCircuitBreaker(env, 'pidgets');
    if (cb?.active) {
      return rateLimitedRes(
        reply,
        { ...cb, host: cb.host || 'pidgets' },
        `Pinterest public preview rate limit is active. Cooling down for ${cb.remaining_seconds}s.`,
        { seed_pin_id: pinId }
      );
    }

    const body = (request.body && typeof request.body === 'object' && !Array.isArray(request.body))
      ? request.body
      : (typeof request.json === 'function' ? await request.json().catch(() => ({})) : {});
    const candidatePinIds = Array.isArray(body?.candidate_pin_ids)
      ? body.candidate_pin_ids
      : (Array.isArray(body?.pin_ids) ? body.pin_ids : null);
    const limit = clampLimit(body?.limit, 60, 100);

    const outcome = await hydrateRelatedPinCandidatesPidgets({
      sql,
      seedPinId: pinId,
      workspaceId: effectiveWid,
      candidatePinIds,
      limit,
      ...(typeof env?.FETCH_PIDGETS_BATCH === 'function' ? { fetchPidgetsFn: env.FETCH_PIDGETS_BATCH } : {})
    });
    if (!outcome.ok) {
      if (outcome.rate_limited || Number(outcome.status) === 429) {
        const retryAfter = Math.max(1, Number(outcome.retry_after) || 60);
        await tripPinterestCircuitBreaker(env, `Rate limit in POST /api/pins/${pinId}/related-pins/hydrate (pidgets)`, retryAfter, 'pidgets').catch(() => {});
        if (reply && typeof reply.header === 'function') {
          reply.header('Retry-After', String(retryAfter));
          reply.header('X-Circuit-Breaker', 'OPEN');
        }
        return jsonResponse({
          success: false,
          error: 'PINTEREST_RATE_LIMITED',
          message: redactSecrets(String(outcome.error || 'Pinterest public preview rate limited (HTTP 429).').replace(/\bPidgets\b/gi, 'public preview')),
          retry_after: retryAfter,
          host: 'pidgets',
          seed_pin_id: pinId
        }, 429, -1);
      }
      return jsonResponse({
        success: false,
        error: 'PIN_HYDRATE_FAILED',
        message: redactSecrets(String(outcome.error || 'Public pin hydration failed.').replace(/\bPidgets\b/gi, 'public preview')),
        seed_pin_id: pinId
      }, outcome.status || 502, -1);
    }

    await invalidatePinMutationCaches(pinId, effectiveWid);
    schedulePostCrawlFanout({
      sql,
      env,
      ctx,
      workspaceId: effectiveWid,
      source: 'related_pins_hydrate',
      scopes: ['pins', 'domains']
    });
    return jsonResponse({ success: true, seed_pin_id: pinId, ...outcome }, 200, -1);
  });

  // POST /api/pins/:pin_id/related-pins/crawl ("Launch Related Fleet" unified seed_deep / direct mode)
  app.post('/api/pins/:pin_id/related-pins/crawl', async (request, reply) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const pinId = String(request.params?.pin_id || '').trim();
    const effectiveWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : 1;
    if (!pinId || !isValidPinId(pinId)) return invalidPinIdRes();
    const body = (request.body && typeof request.body === 'object' && !Array.isArray(request.body))
      ? request.body
      : (typeof request.json === 'function' ? await request.json().catch(() => ({})) : {});
    try {
      const bundle = await getWorkspaceSettingsBundle(sql, effectiveWid, { includeCookieEnc: false, env }).catch(() => null);
      const rawExecMode = String(body?.execution_mode || bundle?.wsSettings?.execution_mode || 'fleet').trim().toLowerCase();
      const executionMode = rawExecMode === 'direct' ? 'direct' : 'fleet';
      const defaultMaxPages = bundle?.wsSettings?.pin_graph_rules?.max_pages ?? 20;

      if (executionMode === 'direct') {
        await assertPinVisibleWithAnchor(sql, pinId, effectiveWid);
        const cb = await checkPinterestCircuitBreaker(env, 'www');
        if (cb?.active) {
          return rateLimitedRes(
            reply,
            { ...cb, host: cb.host || 'www' },
            `Pinterest rate-limit circuit breaker is active. Cooling down for ${cb.remaining_seconds}s.`
          );
        }
        const authBundle = await getWorkspaceSettingsBundle(sql, effectiveWid, { includeCookieEnc: true, env }).catch(() => bundle);
        const engineMode = normalizeRelatedPinEngineMode(
          body?.engine_mode || authBundle?.wsSettings?.pin_graph_rules?.engine_mode,
          'seo_pure'
        );
        const preview = await fetchVisualSearchLens(sql, pinId, authBundle?.resolvedCookie?.rawCookie || '', env, {
          workspaceId: effectiveWid,
          refresh: true,
          engineMode
        });
        await invalidatePinMutationCaches(pinId, effectiveWid);
        schedulePostCrawlFanout({
          sql,
          env,
          ctx,
          workspaceId: effectiveWid,
          folderId: body?.folder_id ?? body?.folderId ?? null,
          source: 'related_pins_crawl',
          scopes: ['pins', 'folders', 'domains']
        });
        return jsonResponse({
          success: true,
          dispatched: false,
          execution_mode: 'direct',
          mode: 'seed_deep',
          seed_pin_id: pinId,
          engine_mode: engineMode,
          extracted_count: Array.isArray(preview?.matches) ? preview.matches.length : 0,
          live_preview: preview
        }, 200, -1);
      }

      const result = await launchManualRelatedSeedDeep(sql, {
        workspaceId: effectiveWid,
        folderId: body?.folder_id ?? body?.folderId ?? null,
        pinIds: [pinId],
        maxPages: body?.max_pages ?? body?.maxPages ?? defaultMaxPages,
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
      return jsonResponse({ success: true, execution_mode: 'fleet', ...result }, 202, -1);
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
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const pinId = String(request.params?.pin_id || '').trim();
    const effectiveWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : 1;
    if (!/^\d{10,30}$/.test(pinId)) return invalidPinIdRes();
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
      return badReqRes('Provide candidate_pin_id or candidate_pin_ids (1 to 250 numeric Snowflake identifiers).');
    }
    if (candidatePinIds.some((id) => (typeof id !== 'string' && typeof id !== 'number') || !/^\d{10,30}$/.test(String(id).trim()))) {
      return badReqRes('candidate_pin_id must be a valid numeric Snowflake identifier (10-30 digits).');
    }

    const rawDest = typeof rawBody?.destination === 'string' ? rawBody.destination.trim().toLowerCase() : '';
    if (rawDest && !['campaign', 'watchlist'].includes(rawDest)) {
      return badReqRes("destination must be 'campaign' or 'watchlist'.");
    }

    const folderId = rawBody?.folder_id ?? rawBody?.folderId ?? null;
    if (rawBody?.watchlist_only !== undefined && rawBody?.watchlist_only !== null && typeof rawBody.watchlist_only !== 'boolean') {
      return badReqRes('watchlist_only must be a boolean.');
    }
    if (rawBody?.add_to_watchlist !== undefined && rawBody?.add_to_watchlist !== null && typeof rawBody.add_to_watchlist !== 'boolean') {
      return badReqRes('add_to_watchlist must be a boolean.');
    }
    const explicitAddToWatchlist = Boolean(
      rawBody?.add_to_watchlist === true || rawBody?.addToWatchlist === true
    );
    const watchlistOnly = Boolean(
      rawDest === 'watchlist' ||
      rawBody?.watchlist_only === true ||
      rawBody?.watchlistOnly === true ||
      explicitAddToWatchlist ||
      (typeof folderId === 'string' && ['none', 'watchlist', 'watchlist_only'].includes(folderId.trim().toLowerCase()))
    );
    const hasExplicitFolder = folderId !== null && folderId !== undefined && String(folderId).trim() !== '';
    if (!watchlistOnly && !hasExplicitFolder) {
      return badReqRes('Tracking related pins requires a valid target campaign (folder_id) or explicit Personal Watchlist opt-in (watchlist_only: true).');
    }
    try {
      const result = await trackRelatedPinCandidatesBatch({
        sql,
        seedPinId: pinId,
        candidatePinIds,
        folderId,
        watchlistOnly,
        addToWatchlist: explicitAddToWatchlist,
        workspaceId: effectiveWid,
        singleMode: !hasBatchList,
        env
      });
      await invalidatePinMutationCaches(pinId, effectiveWid);
      schedulePostCrawlFanout({
        sql,
        env,
        ctx,
        workspaceId: effectiveWid,
        folderId: result?.folder_id ?? null,
        source: 'related_pins_track',
        scopes: result?.is_watchlisted ? ['pins', 'watchlist', 'domains'] : ['pins', 'folders', 'domains']
      });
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
