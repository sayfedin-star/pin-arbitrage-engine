/**
 * src/routes/pins-related-routes.mjs
 *
 * Pin Dossier Related Pins Routes:
 * - `GET /api/pins/:pin_id/related-pins` (server-side sorting, filtering & pagination)
 * - `POST /api/pins/:pin_id/related-pins/hydrate` (zero-cookie Pidgets hydration via `'pidgets'` CB)
 * - `POST /api/pins/:pin_id/related-pins/crawl` (Wave-1 `launchManualRelatedSeedDeep` / direct mode)
 * - `POST /api/pins/:pin_id/related-pins/track` (Campaign OR Personal Watchlist)
 */

import { isFatalPgSqlError } from '../db/retry.mjs';
import { assertPinVisibleWithAnchor } from '../modules/workspaces/ownership-sql.mjs';
import { parseStrictPositiveInt } from '../lib/validators.mjs';
import { enforceRelatedPinsWireBudget } from '../lib/wire-budget-compactors.mjs';
import {
  assertFolderInWorkspace,
  getWorkspaceSettingsBundle,
  normalizeRelatedPinEngineMode,
  resolveEffectiveExecutionMode,
  VALID_RELATED_PIN_ENGINE_MODES,
  WORKSPACE_OPERATIONAL_DEFAULTS
} from '../modules/workspaces/context.mjs';
import { fetchLiveRelatedPinsPageOnePreview } from '../modules/related-pins/live-preview.mjs';
import { loadPinRelatedPinsContext } from '../modules/pins/dossier-related.mjs';
import { hydrateRelatedPinCandidatesPidgets } from '../modules/pins/related-pin-hydrator.mjs';
import { trackRelatedPinCandidatesBatch } from '../modules/pins/related-pin-tracker.mjs';
import { launchManualRelatedSeedDeep } from '../modules/related-pins/seed-deep-dispatch.mjs';
import { schedulePostCrawlFanout } from '../modules/fanout/post-crawl-fanout.mjs';
import { invalidatePinMutationCaches } from './pins-helpers.mjs';
import { sanitizeWireMetadata } from '../domain/wire-sanitizer.mjs';
import {
  jsonResponse,
  clampLimit,
  checkPinterestCircuitBreaker,
  tripPinterestCircuitBreaker,
  redactSecrets
} from '../http/security-and-response.mjs';
import {
  assertPinVisibleOrError,
  isPlainObj,
  resolveEffectiveWorkspaceId,
  sendRateLimitedResponse,
  validatePinIdParam
} from './route-helpers.mjs';
import { buildOkResponseSchema } from './schemas/shared-primitives.mjs';
import { PIN_RELATED_PINS_200_SCHEMA } from './schemas/creators-related-schemas.mjs';
import { acquireFleetDispatchCooldown } from './fleet-dispatch-cooldown.mjs';
import { applyOvernightCollisionGuard } from '../modules/overnight/overnight-collision-guard.mjs';

const INVALID_RELATED_PIN_MSG = 'Pin ID must be a valid numeric Snowflake identifier (10-30 digits).';
const MAX_RELATED_PAGE = 1_000;
const MAX_RELATED_OFFSET = 50_000;
const badReqRes = (message) => jsonResponse({ success: false, error: 'BAD_REQUEST', message }, 400, -1);

function parseBoundedRelatedPagination(searchParams, { defaultLimit = 10, maxLimit = 500 } = {}) {
  const limit = clampLimit(searchParams.get('limit'), defaultLimit, maxLimit);
  const rawOffset = searchParams.get('offset');
  const rawPage = searchParams.get('page');
  const hasOffset = rawOffset !== null && String(rawOffset).trim() !== '';
  const hasPage = rawPage !== null && String(rawPage).trim() !== '';

  let page = 1;
  if (hasPage) {
    const n = Number(String(rawPage).trim());
    if (!Number.isSafeInteger(n) || n < 1 || n > MAX_RELATED_PAGE) {
      return { ok: false, message: `page must be an integer between 1 and ${MAX_RELATED_PAGE}.` };
    }
    page = n;
  }

  let offset = (page - 1) * limit;
  if (hasOffset) {
    const n = Number(String(rawOffset).trim());
    if (!Number.isSafeInteger(n) || n < 0 || n > MAX_RELATED_OFFSET) {
      return { ok: false, message: `offset must be an integer between 0 and ${MAX_RELATED_OFFSET}.` };
    }
    offset = n;
  } else if (offset > MAX_RELATED_OFFSET) {
    return { ok: false, message: `Pagination offset exceeds maximum allowed (${MAX_RELATED_OFFSET}).` };
  }
  return { ok: true, limit, offset, page };
}

async function readRouteBody(request) {
  if (isPlainObj(request.body)) return request.body;
  return typeof request.json === 'function' ? await request.json().catch(() => ({})) : {};
}

function sanitizeLivePreviewPayload(preview) {
  if (!preview || typeof preview !== 'object') return preview;
  const cleaned = sanitizeWireMetadata(preview, { parseJson: false, decodeText: false, keepEmptyUrlStrings: true });
  if (typeof preview.seed_deep_launch_url === 'string' && /^\/api\/pins\/\d+\/related-pins\/crawl$/.test(preview.seed_deep_launch_url)) {
    cleaned.seed_deep_launch_url = preview.seed_deep_launch_url;
  }
  if (typeof preview.related_pins_url === 'string' && /^\/api\/pins\/\d+\/related-pins$/.test(preview.related_pins_url)) {
    cleaned.related_pins_url = preview.related_pins_url;
  }
  return cleaned;
}

export function registerPinRelatedRoutes(app) {
  // GET /api/pins/:pin_id/related-pins
  app.get('/api/pins/:pin_id/related-pins', buildOkResponseSchema(PIN_RELATED_PINS_200_SCHEMA), async (request, reply) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const effectiveWid = resolveEffectiveWorkspaceId(workspaceId);
    const pinCheck = validatePinIdParam(request.params?.pin_id, { cacheSeconds: -1, message: INVALID_RELATED_PIN_MSG });
    if (!pinCheck.ok) return pinCheck.response;
    const { pinId } = pinCheck;

    const rawEngineParam = String(searchParams.get('engine_mode') || '').trim().toLowerCase();
    if (rawEngineParam && !VALID_RELATED_PIN_ENGINE_MODES.includes(rawEngineParam)) {
      return badReqRes(`Invalid engine_mode. Allowed values: ${VALID_RELATED_PIN_ENGINE_MODES.join(', ')}`);
    }
    const pg = parseBoundedRelatedPagination(searchParams, { defaultLimit: 10, maxLimit: 500 });
    if (!pg.ok) return badReqRes(pg.message);
    try {
      await assertPinVisibleWithAnchor(sql, pinId, effectiveWid);
      const { limit, offset } = pg;
      const wantPreview = searchParams.get('preview') === 'true' || searchParams.get('live') === 'true';
      if (wantPreview) {
        const cb = await checkPinterestCircuitBreaker(env, 'www');
        if (cb?.active) return sendRateLimitedResponse(reply, cb, { cacheSeconds: -1 });
      }
      const [payload, bundle] = await Promise.all([
        loadPinRelatedPinsContext(sql, pinId, {
          workspaceId: effectiveWid,
          limit,
          offset,
          sort: searchParams.get('sort') || 'extracted',
          dir: searchParams.get('dir') || '',
          linkFilter: searchParams.get('link_filter') || searchParams.get('linkFilter') || 'all',
          fresh30d: searchParams.get('fresh_30d') === 'true' || searchParams.get('fresh30d') === 'true',
          trackedOnly: searchParams.get('tracked_only') === 'true' || searchParams.get('trackedOnly') === 'true',
          minAgeDays: searchParams.get('min_age_days') ?? searchParams.get('minAgeDays') ?? null,
          maxAgeDays: searchParams.get('max_age_days') ?? searchParams.get('maxAgeDays') ?? null,
          minSaves: searchParams.get('min_saves') ?? searchParams.get('minSaves') ?? null,
          minRepins: searchParams.get('min_repins') ?? searchParams.get('minRepins') ?? null,
          search: searchParams.get('q') || searchParams.get('search') || ''
        }),
        getWorkspaceSettingsBundle(sql, effectiveWid, { includeCookieEnc: wantPreview, env })
      ]);
      const engineMode = normalizeRelatedPinEngineMode(rawEngineParam || bundle?.wsSettings?.pin_graph_rules?.engine_mode, 'seo_pure');
      let livePreview = null;
      if (wantPreview) {
        const rawPreview = await fetchLiveRelatedPinsPageOnePreview(pinId, {
          sql,
          workspaceId: effectiveWid,
          cookie: bundle?.resolvedCookie?.rawCookie || '',
          cookieSource: bundle?.resolvedCookie?.source || 'none',
          engineMode
        });
        livePreview = sanitizeLivePreviewPayload(rawPreview);
      }
      return jsonResponse(enforceRelatedPinsWireBudget({
        success: true,
        seed_pin_id: pinId,
        engine_mode: engineMode,
        ...payload,
        limit,
        offset,
        related_pins: payload.nodes,
        ...(livePreview ? { live_preview: livePreview } : {})
      }), 200, wantPreview ? -1 : 15);
    } catch (err) {
      if (err?.code === 'CIRCUIT_BREAKER_OPEN') {
        return jsonResponse({ success: false, error: 'PINTEREST_RATE_LIMITED', message: redactSecrets(err.message || 'Pinterest rate-limit circuit breaker is active.') }, 429, -1);
      }
      if (err?.status === 400 || err?.status === 404) {
        return jsonResponse({ success: false, error: err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message: redactSecrets(err.message) }, err.status, -1);
      }
      throw err;
    }
  });

  // POST /api/pins/:pin_id/related-pins/hydrate (zero-cookie Pidgets strictly through 'pidgets' CB)
  app.post('/api/pins/:pin_id/related-pins/hydrate', async (request, reply) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const effectiveWid = resolveEffectiveWorkspaceId(workspaceId);
    const pinCheck = validatePinIdParam(request.params?.pin_id, { cacheSeconds: -1, message: INVALID_RELATED_PIN_MSG });
    if (!pinCheck.ok) return pinCheck.response;
    const { pinId } = pinCheck;
    const vis = await assertPinVisibleOrError(sql, pinId, effectiveWid, { cacheSeconds: -1 });
    if (!vis.ok) return vis.response;

    const cb = await checkPinterestCircuitBreaker(env, 'pidgets');
    if (cb?.active) {
      return sendRateLimitedResponse(reply, { ...cb, host: cb.host || 'pidgets' }, {
        message: `Pinterest public preview rate limit is active. Cooling down for ${cb.remaining_seconds}s.`,
        extra: { seed_pin_id: pinId },
        cacheSeconds: -1
      });
    }

    const body = await readRouteBody(request);
    const candidatePinIds = Array.isArray(body?.candidate_pin_ids) ? body.candidate_pin_ids : (Array.isArray(body?.pin_ids) ? body.pin_ids : null);
    const outcome = await hydrateRelatedPinCandidatesPidgets({
      sql,
      seedPinId: pinId,
      workspaceId: effectiveWid,
      candidatePinIds,
      limit: clampLimit(body?.limit, 60, 100),
      ...(typeof env?.FETCH_PIDGETS_BATCH === 'function' ? { fetchPidgetsFn: env.FETCH_PIDGETS_BATCH } : {})
    });
    if (!outcome.ok) {
      if (outcome.rate_limited || Number(outcome.status) === 429) {
        const retryAfter = Math.max(1, Number(outcome.retry_after) || 60);
        await tripPinterestCircuitBreaker(env, `Rate limit in POST /api/pins/${pinId}/related-pins/hydrate (pidgets)`, retryAfter, 'pidgets').catch(() => {});
        return sendRateLimitedResponse(reply, { remaining_seconds: retryAfter, host: 'pidgets' }, {
          message: redactSecrets(String(outcome.error || 'Pinterest public preview rate limited (HTTP 429).').replace(/\bPidgets\b/gi, 'public preview')),
          extra: { seed_pin_id: pinId },
          cacheSeconds: -1
        });
      }
      return jsonResponse({
        success: false,
        error: 'PIN_HYDRATE_FAILED',
        message: redactSecrets(String(outcome.error || 'Public pin hydration failed.').replace(/\bPidgets\b/gi, 'public preview')),
        seed_pin_id: pinId
      }, outcome.status || 502, -1);
    }

    await invalidatePinMutationCaches(pinId, effectiveWid);
    schedulePostCrawlFanout({ sql, env, ctx, workspaceId: effectiveWid, source: 'related_pins_hydrate', scopes: ['pins', 'domains'] });
    return jsonResponse({ success: true, seed_pin_id: pinId, ...outcome }, 200, -1);
  });

  // POST /api/pins/:pin_id/related-pins/crawl ("Launch Related Fleet" unified seed_deep / direct mode)
  app.post('/api/pins/:pin_id/related-pins/crawl', async (request, reply) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const effectiveWid = resolveEffectiveWorkspaceId(workspaceId);
    const pinCheck = validatePinIdParam(request.params?.pin_id, { cacheSeconds: -1, message: INVALID_RELATED_PIN_MSG });
    if (!pinCheck.ok) return pinCheck.response;
    const { pinId } = pinCheck;
    const body = await readRouteBody(request);
    try {
      const bundle = await getWorkspaceSettingsBundle(sql, effectiveWid, { includeCookieEnc: false, env }).catch((err) => {
        if (isFatalPgSqlError(err)) throw err;
        return null;
      });
      const executionMode = resolveEffectiveExecutionMode({ requestedMode: body?.execution_mode ?? null, env });
      const defaultMaxPages = WORKSPACE_OPERATIONAL_DEFAULTS.pin_graph_rules.max_pages;

      if (executionMode === 'direct') {
        await assertPinVisibleWithAnchor(sql, pinId, effectiveWid);
        const rawFolderId = body?.folder_id ?? body?.folderId ?? null;
        let validatedFolderId = null;
        if (rawFolderId !== null && rawFolderId !== undefined && String(rawFolderId).trim() !== '') {
          const parsedFolderId = parseStrictPositiveInt(rawFolderId);
          if (!parsedFolderId) return badReqRes('Valid positive integer folder_id is required.');
          await assertFolderInWorkspace(sql, parsedFolderId, effectiveWid);
          validatedFolderId = parsedFolderId;
        }
        const cb = await checkPinterestCircuitBreaker(env, 'www');
        if (cb?.active) {
          return sendRateLimitedResponse(reply, { ...cb, host: cb.host || 'www' }, {
            message: `Pinterest rate-limit circuit breaker is active. Cooling down for ${cb.remaining_seconds}s.`,
            cacheSeconds: -1
          });
        }
        const authBundle = await getWorkspaceSettingsBundle(sql, effectiveWid, { includeCookieEnc: true, env }).catch((err) => {
          if (isFatalPgSqlError(err)) throw err;
          return bundle;
        });
        const engineMode = normalizeRelatedPinEngineMode(body?.engine_mode || authBundle?.wsSettings?.pin_graph_rules?.engine_mode, 'seo_pure');
        const rawPreview = await fetchLiveRelatedPinsPageOnePreview(pinId, {
          sql,
          workspaceId: effectiveWid,
          cookie: authBundle?.resolvedCookie?.rawCookie || '',
          cookieSource: authBundle?.resolvedCookie?.source || 'none',
          engineMode
        });
        const preview = sanitizeLivePreviewPayload(rawPreview);
        await invalidatePinMutationCaches(pinId, effectiveWid);
        schedulePostCrawlFanout({
          sql, env, ctx, workspaceId: effectiveWid,
          folderId: validatedFolderId,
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

      const fleetFolderInput = body?.folder_id ?? body?.folderId ?? null;
      let fleetFolderId = null;
      if (fleetFolderInput !== null && fleetFolderInput !== undefined && fleetFolderInput !== '') {
        fleetFolderId = parseStrictPositiveInt(fleetFolderInput, { allowLeadingZeros: true });
        if (!fleetFolderId) return badReqRes('Valid positive integer folder_id is required.');
      }
      const overnightGuard = await applyOvernightCollisionGuard(sql, {
        workflowFile: 'related-pins-crawler.yml', workspaceId: effectiveWid, isScoped: true, force: body?.force === true || body?.force === 'true'
      }, reply);
      if (overnightGuard.blocked) return overnightGuard.response;
      const cooldown = acquireFleetDispatchCooldown(app, {
        env, workspaceId: effectiveWid, workflow: 'related-pins-crawler.yml',
        route: 'pins_related_crawl', scopeKey: `pin:${pinId}|f:${fleetFolderId ?? '-'}`
      });
      if (!cooldown.ok) return cooldown.send(reply);
      let result;
      try {
        result = await launchManualRelatedSeedDeep(sql, {
          workspaceId: effectiveWid,
          folderId: fleetFolderId,
          pinIds: [pinId],
          maxPages: body?.max_pages ?? body?.maxPages ?? defaultMaxPages,
          forceRecrawl: Boolean(body?.force_recrawl ?? body?.forceRecrawl ?? body?.force),
          sourceType: 'manual',
          env
        });
      } catch (dispErr) {
        cooldown.release();
        throw dispErr;
      }
      if (!result.ok) {
        cooldown.release();
        return jsonResponse({ success: false, error: result.error || 'DISPATCH_FAILED', message: result.message || 'Failed to dispatch Related Pins Fleet.' }, result.status || 502, -1);
      }
      cooldown.commit();
      return jsonResponse({ success: true, execution_mode: 'fleet', ...result }, 202, -1);
    } catch (err) {
      if (err?.status === 400 || err?.status === 404 || err?.status === 409) {
        return jsonResponse({ success: false, error: err.code || (err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST'), message: redactSecrets(err.message) }, err.status, -1);
      }
      throw err;
    }
  });

  // POST /api/pins/:pin_id/related-pins/track — Zero-IDOR 1-Click & Batch Track
  app.post('/api/pins/:pin_id/related-pins/track', async (request) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const pinId = String(request.params?.pin_id || '').trim();
    const effectiveWid = resolveEffectiveWorkspaceId(workspaceId);
    if (!/^\d{10,30}$/.test(pinId)) {
      return jsonResponse({ success: false, error: 'INVALID_PIN_ID', message: INVALID_RELATED_PIN_MSG }, 400, -1);
    }
    const rawBody = await readRouteBody(request);
    const hasBatchList = Array.isArray(rawBody?.candidate_pin_ids) || Array.isArray(rawBody?.pin_ids);
    let candidatePinIds = [];
    if (hasBatchList) {
      candidatePinIds = Array.isArray(rawBody?.candidate_pin_ids) ? rawBody.candidate_pin_ids : rawBody.pin_ids;
    } else {
      const rawCandidate = rawBody?.candidate_pin_id ?? rawBody?.pin_id;
      const single = (typeof rawCandidate === 'string' || typeof rawCandidate === 'number') ? String(rawCandidate).trim() : '';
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
    const explicitAddToWatchlist = Boolean(rawBody?.add_to_watchlist === true || rawBody?.addToWatchlist === true);
    const watchlistOnly = Boolean(
      rawDest === 'watchlist' || rawBody?.watchlist_only === true || rawBody?.watchlistOnly === true || explicitAddToWatchlist
      || (typeof folderId === 'string' && ['none', 'watchlist', 'watchlist_only'].includes(folderId.trim().toLowerCase()))
    );
    const hasExplicitFolder = folderId !== null && folderId !== undefined && String(folderId).trim() !== '';
    if (!watchlistOnly && !hasExplicitFolder) {
      return badReqRes('Tracking related pins requires a valid target campaign (folder_id) or explicit Personal Watchlist opt-in (watchlist_only: true).');
    }
    try {
      const result = await trackRelatedPinCandidatesBatch({
        sql, seedPinId: pinId, candidatePinIds, folderId, watchlistOnly,
        addToWatchlist: explicitAddToWatchlist, workspaceId: effectiveWid, singleMode: !hasBatchList, env
      });
      await invalidatePinMutationCaches(pinId, effectiveWid);
      schedulePostCrawlFanout({
        sql, env, ctx, workspaceId: effectiveWid, folderId: result?.folder_id ?? null,
        source: 'related_pins_track',
        scopes: result?.is_watchlisted ? ['pins', 'watchlist', 'domains'] : ['pins', 'folders', 'domains']
      });
      return jsonResponse(result, 200, -1);
    } catch (err) {
      if (err?.status === 400 || err?.status === 404) {
        return jsonResponse({ success: false, error: err.code || (err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST'), message: redactSecrets(err.message) }, err.status, -1);
      }
      throw err;
    }
  });
}
