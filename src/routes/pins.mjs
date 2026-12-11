/**
 * src/routes/pins.mjs
 *
 * Universal Pin Intelligence & Multi-Tier Routing Native Fastify Route Plugin:
 * - GET /api/pins/resolve-shortlink
 * - DELETE /api/pins/:pin_id/snapshots/:snapshot_id
 * - POST /api/pins/:pin_id/sync
 * - GET /api/pins/:pin_id/annotations-intel
 * - GET / DELETE /api/pins/:pin_id
 */

import { syncPinAcrossAllFourPillars } from '../modules/pins/four-pillar-sync.mjs';
import { fetchUniversalPinDossier } from '../modules/pins/dossier-reader.mjs';
import { resolvePinterestShortlink } from '../core/pinterest/index.mjs';
import { sanitizeHttpUrl } from '../domain/wire-sanitizer.mjs';
import { fetchPinAnnotationsIntel } from '../modules/pins/annotations-intel.mjs';
import { assertPinVisibleWithAnchor } from '../modules/workspaces/ownership-sql.mjs';
import { parseStrictPositiveInt } from '../modules/workspaces/entity-lifecycle.mjs';
import { assertKeywordInWorkspace } from '../modules/keywords/service.mjs';
import { deletePinSnapshotByTarget } from '../modules/pins/snapshot-service.mjs';
import { API_ERROR_RESPONSES } from './schemas/hot-responses.mjs';
import { PIN_DOSSIER_200_SCHEMA } from './schemas/pin-dossier-schema.mjs';
import {
  apiOk,
  apiError,
  jsonResponse,
  methodNotAllowedResponse,
  checkPinterestCircuitBreaker,
  tripPinterestCircuitBreaker,
  isValidPinId,
  redactSecrets
} from '../http/security-and-response.mjs';
import {
  invalidatePinMutationCaches,
  resolveLivePinForSync,
  deletePinAtomicallyInWorkspace,
  executePinAnnotationsRecheckRoute
} from './pins-helpers.mjs';
import { registerPinRelatedRoutes } from './pins-related-routes.mjs';

export async function pinsRoutesPlugin(app) {
  registerPinRelatedRoutes(app);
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

  // 1. DELETE /api/pins/:pin_id/snapshots/:snapshot_id
  app.delete('/api/pins/:pin_id/snapshots/:snapshot_id', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const pinId = String(request.params?.pin_id || '');
    const effectiveWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : 1;
    const rawSnapshotParam = String(request.params?.snapshot_id || '').trim();
    const isDateParam = /^\d{4}-\d{2}-\d{2}$/.test(rawSnapshotParam);
    const isIntradayParam = rawSnapshotParam.startsWith('intra_') || rawSnapshotParam.startsWith('intraday_');
    const isNumericSnapshotId = /^[1-9]\d{0,19}$/.test(rawSnapshotParam);
    if (!isDateParam && !isNumericSnapshotId && !isIntradayParam) {
      return jsonResponse({
        success: false,
        error: 'BAD_REQUEST',
        message: 'Valid numeric snapshot_id, intraday checkpoint ID, or date (YYYY-MM-DD) is required'
      }, 400);
    }
    if (!pinId || !isValidPinId(pinId)) {
      return jsonResponse({
        success: false,
        error: 'INVALID_PIN_ID',
        message: 'Pin ID must be a valid identifier (numeric Snowflake, 10-30 digits)'
      }, 400);
    }
    if (isIntradayParam) {
      try {
        await deletePinSnapshotByTarget({ sql, pinId, workspaceId: effectiveWid, rawTarget: rawSnapshotParam, throwOnError: true });
      } catch (err) {
        if (err?.status === 400 || err?.status === 404 || err?.status === 409) {
          return jsonResponse({ success: false, error: err.code || (err.status === 409 ? 'PIN_SNAPSHOT_SHARED' : (err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST')), message: redactSecrets(err.message) }, err.status);
        }
        return jsonResponse({ success: false, error: 'SNAPSHOT_DELETE_FAILED', message: redactSecrets(err?.message || String(err)) }, 500);
      }
      await invalidatePinMutationCaches(pinId, effectiveWid, ['keywords', 'domains:leaderboard', 'domains:dossier', 'creators']);
      return jsonResponse({ success: true, deleted_snapshot: rawSnapshotParam, pin_id: pinId });
    }

    const queryDate = searchParams?.get('date');
    const targetDate = isDateParam ? rawSnapshotParam : (queryDate && /^\d{4}-\d{2}-\d{2}$/.test(queryDate) ? queryDate : null);
    if (!targetDate) {
      return jsonResponse({
        success: false,
        error: 'BAD_REQUEST',
        message: 'Could not resolve snapshot date. When snapshot_id is numeric, pass ?date=YYYY-MM-DD or provide snapshot_id as YYYY-MM-DD.'
      }, 400);
    }

    let delRes;
    try {
      delRes = await deletePinSnapshotByTarget({
        sql,
        pinId,
        workspaceId: effectiveWid,
        rawTarget: targetDate,
        throwOnError: true,
        deleteDailyMetricsRow: async (txSql = sql) => {
          await txSql`
            DELETE FROM pins_daily_metrics
            WHERE pin_id = ${pinId} AND recorded_date = ${targetDate}::date;
          `;
        }
      });
    } catch (err) {
      if (err?.status === 400 || err?.status === 404 || err?.status === 409) {
        return jsonResponse({ success: false, error: err.code || (err.status === 409 ? 'PIN_SNAPSHOT_SHARED' : (err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST')), message: redactSecrets(err.message) }, err.status);
      }
      return jsonResponse({ success: false, error: 'SNAPSHOT_DELETE_FAILED', message: redactSecrets(err?.message || String(err)) }, 500);
    }
    if (!delRes.ok) {
      return jsonResponse({ success: false, error: delRes.error, message: delRes.message }, delRes.status || 400);
    }

    await invalidatePinMutationCaches(pinId, effectiveWid, ['keywords', 'domains:leaderboard', 'domains:dossier', 'creators']);
    return jsonResponse({ success: true, deleted_snapshot: rawSnapshotParam, pin_id: pinId });
  });

  // 2. POST /api/pins/:pin_id/sync (strict modes: 'quick' | 'repins' | 'deep', default 'deep')
  app.post('/api/pins/:pin_id/sync', async (request, reply) => {
    const { sql, workspaceId, env, ctx, searchParams } = request.paeApi;
    const pinId = String(request.params?.pin_id || '');
    const effectiveWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : 1;
    if (!pinId || !isValidPinId(pinId)) {
      return jsonResponse({
        success: false,
        error: 'INVALID_PIN_ID',
        message: 'Pin ID must be a valid identifier (numeric Snowflake, 10-30 digits)'
      }, 400);
    }
    const rawBody = (request.body && typeof request.body === 'object' && !Array.isArray(request.body)) ? request.body : {};
    const rawModeInput = rawBody.mode !== undefined ? rawBody.mode : searchParams?.get('mode');
    let syncMode = 'deep';
    if (rawModeInput !== undefined && rawModeInput !== null && rawModeInput !== '') {
      if (typeof rawModeInput !== 'string') {
        return jsonResponse({
          success: false,
          error: 'BAD_REQUEST',
          message: "Invalid sync mode. Expected 'quick', 'repins', or 'deep'."
        }, 400);
      }
      const cleanMode = rawModeInput.trim().toLowerCase();
      if (!['quick', 'repins', 'deep', 'annotations'].includes(cleanMode)) {
        return jsonResponse({
          success: false,
          error: 'BAD_REQUEST',
          message: "Invalid sync mode. Expected 'quick', 'repins', 'deep', or 'annotations'."
        }, 400);
      }
      syncMode = cleanMode;
    }
    if (syncMode === 'annotations') {
      return executePinAnnotationsRecheckRoute(request, reply);
    }
    const isRepinsMode = syncMode === 'repins';
    try {
      await assertPinVisibleWithAnchor(sql, pinId, effectiveWid);
    } catch (ownErr) {
      if (ownErr?.status === 404 || ownErr?.status === 400) {
        return jsonResponse({ success: false, error: ownErr.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message: redactSecrets(ownErr.message) }, ownErr.status);
      }
      throw ownErr;
    }
    const cbHost = isRepinsMode ? 'pidgets' : 'www';
    const cb = await checkPinterestCircuitBreaker(env, cbHost);
    if (cb?.active) {
      if (reply && typeof reply.header === 'function') {
        reply.header('Retry-After', String(cb.remaining_seconds));
        reply.header('X-Circuit-Breaker', 'OPEN');
      }
      return jsonResponse({ success: false, error: 'PINTEREST_RATE_LIMITED', message: `Pinterest rate-limit circuit breaker is active. Operations cooling down for ${cb.remaining_seconds}s.`, retry_after: cb.remaining_seconds, reason: cb.reason, ...(cb.host ? { host: cb.host } : {}) }, 429);
    }
    try {
      const liveOutcome = await resolveLivePinForSync(pinId, { mode: syncMode });
      if (!liveOutcome.ok || !liveOutcome.pin) {
        if (liveOutcome.rate_limited || Number(liveOutcome.status) === 429) {
          const retryAfter = Math.max(1, Number(liveOutcome.retry_after) || 60);
          await tripPinterestCircuitBreaker(env, `Rate limit in POST /api/pins/${pinId}/sync (${cbHost})`, retryAfter, cbHost).catch(() => {});
          if (reply && typeof reply.header === 'function') {
            reply.header('Retry-After', String(retryAfter));
            reply.header('X-Circuit-Breaker', 'OPEN');
          }
          return jsonResponse({
            success: false,
            error: 'PINTEREST_RATE_LIMITED',
            message: redactSecrets(liveOutcome.error || `Pinterest rate-limited sync for pin ${pinId}. Retry after ${retryAfter}s.`),
            retry_after: retryAfter,
            host: cbHost,
            pin_id: pinId
          }, 429);
        }
        return jsonResponse({
          success: false,
          error: 'SCRAPE_FAILED',
          message: redactSecrets(liveOutcome.error || 'Failed to sync pin telemetry.'),
          pin_id: pinId
        }, liveOutcome.status || 502);
      }

      const syncResult = await syncPinAcrossAllFourPillars({
        sql,
        pinId,
        scrapedPin: liveOutcome.pin,
        workspaceId: effectiveWid,
        env,
        ctx
      });

      await invalidatePinMutationCaches(pinId, effectiveWid, [
        'keywords',
        'domains:leaderboard',
        'domains:dossier',
        'creators'
      ]);

      return jsonResponse({
        success: true,
        synced: true,
        mode: syncMode,
        pin_id: pinId,
        pin: liveOutcome.pin,
        velocity: syncResult.syncVelocity,
        dossier: syncResult.dossier
      }, 200, 0);
    } catch (err) {
      if (err?.code === 'CIRCUIT_BREAKER_OPEN' || Number(err?.status) === 429) {
        const retryAfter = Math.max(1, Number(err?.remainingSeconds ?? err?.retryAfter ?? err?.retry_after) || 60);
        if (reply && typeof reply.header === 'function') {
          reply.header('Retry-After', String(retryAfter));
          reply.header('X-Circuit-Breaker', 'OPEN');
        }
        return jsonResponse({
          success: false,
          error: 'PINTEREST_RATE_LIMITED',
          message: redactSecrets(err.message || `Pinterest rate-limit active. Retry after ${retryAfter}s.`),
          retry_after: retryAfter,
          host: cbHost,
          pin_id: pinId
        }, 429);
      }
      return jsonResponse({ success: false, error: 'SYNC_ERROR', message: redactSecrets(err.message), pin_id: pinId }, 500);
    }
  });

  // 2A. POST /api/pins/:pin_id/annotations/recheck (pure zero-cookie PinResource, 0 pins_daily_metrics writes)
  app.post('/api/pins/:pin_id/annotations/recheck', executePinAnnotationsRecheckRoute);

  // 2B. GET /api/pins/:pin_id/annotations-intel
  app.get('/api/pins/:pin_id/annotations-intel', async (request) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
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
      const force = searchParams.get('refresh') === 'true' || searchParams.get('force') === 'true';
      const result = await fetchPinAnnotationsIntel({
        sql,
        pinId,
        workspaceId: effectiveWid,
        force,
        concurrency: 4,
        maxItems: 15,
        overallTimeoutMs: 10500,
        perRequestTimeoutMs: 3500,
        env,
        ...(typeof env?.FETCH_INTEREST_VOLUME === 'function' ? { fetchInterestFn: env.FETCH_INTEREST_VOLUME } : {})
      });
      if (!result.found) {
        return jsonResponse({ success: false, error: 'NOT_FOUND', message: `Pin not found for pin_id: ${pinId}`, pin_id: pinId }, 404, 0);
      }
      return jsonResponse(result.payload, 200, 0);
    } catch (err) {
      return jsonResponse({ success: false, error: 'ANNOTATIONS_INTEL_ERROR', message: redactSecrets(err.message), pin_id: pinId }, 500, 0);
    }
  });

  // 3A. DELETE /api/pins/:pin_id
  app.delete('/api/pins/:pin_id', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const pinId = String(request.params?.pin_id || '');
    if (pinId === 'resolve-shortlink') {
      return methodNotAllowedResponse('GET, OPTIONS');
    }
    const effectiveWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : 1;
    if (!pinId || !isValidPinId(pinId)) {
      return jsonResponse({
        success: false,
        error: 'INVALID_PIN_ID',
        message: 'Pin ID must be a valid identifier (numeric Snowflake, 10-30 digits)'
      }, 400);
    }

    let isSoleOwner = false;
    try {
      const delOutcome = await deletePinAtomicallyInWorkspace(sql, pinId, effectiveWid);
      isSoleOwner = delOutcome.isSoleOwner;
    } catch (err) {
      if (err?.status === 404 || err?.status === 400) {
        return jsonResponse({ success: false, error: err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message: redactSecrets(err.message) }, err.status);
      }
      console.error(`[PinsRoute.DELETE pin] atomic cascade delete failed for ${pinId}:`, err?.message || err);
      return jsonResponse({ success: false, error: 'PIN_DELETE_FAILED', message: redactSecrets(err?.message || String(err)) }, 500);
    }

    await invalidatePinMutationCaches(pinId, effectiveWid, [
      'keywords',
      'folders',
      'domains:leaderboard',
      'domains:dossier',
      'creators',
      'newborn'
    ]);

    return jsonResponse({ success: true, purged: isSoleOwner, unlinked_only: !isSoleOwner, pin_id: pinId });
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
      return jsonResponse(dossier, 200, 0);
    } catch (err) {
      return jsonResponse({ success: false, error: 'INTERNAL_ERROR', message: redactSecrets(err.message), pin_id: pinId }, 500);
    }
  });
}
