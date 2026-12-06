/**
 * src/routes/pins.mjs
 *
 * Universal Pin Intelligence & Multi-Tier Routing Native Fastify Route Plugin:
 * - GET /api/pins/resolve-shortlink
 * - DELETE /api/pins/:pin_id/snapshots/:snapshot_id
 * - DELETE /api/pins/:pin_id/serp-positions
 * - DELETE /api/pins/:pin_id/daily-metrics/:date (and /api/pins/:pin_id/daily-metrics)
 * - POST /api/pins/:pin_id/sync
 * - GET /api/pins/:pin_id/annotations-intel
 * - GET / DELETE /api/pins/:pin_id
 */

import { syncPinAcrossAllFourPillars } from '../modules/pins/repository.mjs';
import { fetchUniversalPinDossier } from '../modules/pins/dossier-reader.mjs';
import { resolvePinterestShortlink } from '../core/pinterest/index.mjs';
import { sanitizeHttpUrl } from '../domain/wire-sanitizer.mjs';
import { parseStrictPositiveInt } from '../modules/workspaces/entity-lifecycle.mjs';
import { ignoreAndRemoveSerpPin } from '../modules/keywords/displaced-and-tombstones.mjs';
import { fetchPinAnnotationsIntel } from '../modules/pins/annotations-intel.mjs';
import {
  assertPinInWorkspace,
  deletePinSnapshotByTarget
} from '../modules/pins/snapshot-service.mjs';
import {
  jsonResponse,
  methodNotAllowedResponse,
  checkPinterestCircuitBreaker,
  buildCanonicalCacheKey,
  invalidateEdgeCache,
  isValidPinId,
  redactSecrets
} from '../http/security-and-response.mjs';
import {
  invalidatePinMutationCaches,
  resolveLivePinForSync,
  deletePinAtomicallyInWorkspace
} from './pins-helpers.mjs';
import { registerPinRelatedRoutes } from './pins-related-routes.mjs';

export async function pinsRoutesPlugin(app) {
  registerPinRelatedRoutes(app);
  // 0. GET /api/pins/resolve-shortlink?url=...
  app.get('/api/pins/resolve-shortlink', async (request) => {
    const { searchParams } = request.paeApi;
    const rawUrl = searchParams.get('url') || searchParams.get('shortlink') || searchParams.get('slug') || '';
    if (!rawUrl) {
      return jsonResponse({ ok: false, error: 'BAD_REQUEST', message: 'Missing url query parameter' }, 400);
    }
    try {
      const res = await resolvePinterestShortlink(rawUrl);
      const safeResolvedUrl = sanitizeHttpUrl(res?.resolved_url || '');
      if (res && res.ok && res.pin_id) {
        return jsonResponse({
          ok: true,
          pin_id: res.pin_id,
          resolved_url: safeResolvedUrl || `https://www.pinterest.com/pin/${res.pin_id}/`
        }, 200, 2592000);
      }
      return jsonResponse({
        ok: false,
        pin_id: null,
        resolved_url: safeResolvedUrl || '',
        error: res?.error || 'SHORTLINK_RESOLUTION_FAILED',
        message: 'Unable to resolve Pinterest shortlink'
      }, 404);
    } catch (err) {
      return jsonResponse({ ok: false, pin_id: null, error: redactSecrets(err?.message || String(err)) }, 500);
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
    let snapshotOwnership;
    try {
      snapshotOwnership = await assertPinInWorkspace(sql, pinId, effectiveWid);
    } catch (err) {
      if (err?.status === 404 || err?.status === 400) {
        return jsonResponse({ success: false, error: err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message: redactSecrets(err.message) }, err.status);
      }
      throw err;
    }
    if (Number(snapshotOwnership?.otherWorkspaceCount || 0) > 0) {
      return jsonResponse({
        success: false,
        error: 'PIN_SNAPSHOT_SHARED',
        message: 'Pin is shared across multiple workspaces; historical snapshots cannot be deleted globally.'
      }, 409);
    }

    if (isIntradayParam) {
      try {
        await deletePinSnapshotByTarget({ sql, pinId, rawTarget: rawSnapshotParam, throwOnError: true });
      } catch (err) {
        return jsonResponse({ success: false, error: 'SNAPSHOT_DELETE_FAILED', message: redactSecrets(err?.message || String(err)) }, 500);
      }
      await invalidatePinMutationCaches(pinId, effectiveWid, ['keywords:pin-dossier', 'keywords', 'domains:leaderboard', 'domains:dossier', 'creators']);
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
      return jsonResponse({ success: false, error: 'SNAPSHOT_DELETE_FAILED', message: redactSecrets(err?.message || String(err)) }, 500);
    }
    if (!delRes.ok) {
      return jsonResponse({ success: false, error: delRes.error, message: delRes.message }, delRes.status || 400);
    }

    await invalidatePinMutationCaches(pinId, effectiveWid, ['keywords:pin-dossier', 'keywords', 'domains:leaderboard', 'domains:dossier', 'creators']);
    return jsonResponse({ success: true, deleted_snapshot: rawSnapshotParam, pin_id: pinId });
  });

  // 1A. DELETE /api/pins/:pin_id/serp-positions
  app.delete('/api/pins/:pin_id/serp-positions', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const pinId = String(request.params?.pin_id || '');
    const effectiveWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : 1;
    if (!pinId || !isValidPinId(pinId)) {
      return jsonResponse({
        success: false,
        error: 'INVALID_PIN_ID',
        message: 'Pin ID must be a valid identifier (alphanumeric, 10-128 chars)'
      }, 400);
    }

    let body = {};
    if (request.headers.get('content-type')?.includes('application/json')) {
      try { body = await request.json(); } catch (_) {}
    }
    const rawKwId = (body?.keyword_id !== undefined && body?.keyword_id !== null && body?.keyword_id !== '')
      ? body.keyword_id
      : searchParams.get('keyword_id');
    const kwId = parseStrictPositiveInt(rawKwId);
    if (kwId === null) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer keyword_id is required' }, 400);
    }

    try {
      await ignoreAndRemoveSerpPin(sql, {
        keywordId: kwId,
        pinId,
        reason: 'manual_user_deletion',
        workspaceId: effectiveWid
      });
    } catch (err) {
      if (err?.status === 404 || err?.status === 400 || err?.status === 409) {
        return jsonResponse({
          success: false,
          error: err.code || (err.status === 409 ? 'SERP_TOMBSTONE_SHARED' : (err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST')),
          message: redactSecrets(err.message)
        }, err.status);
      }
      const safeErr = redactSecrets(err?.message || String(err));
      console.error(`[PinsRoute.DELETE serp-positions] Failed deleting position for pin ${pinId}:`, safeErr);
      return jsonResponse({ success: false, error: 'SERP_POSITION_DELETE_FAILED', message: safeErr }, 500);
    }

    await invalidatePinMutationCaches(pinId, effectiveWid, ['keywords:pin-dossier', 'keywords', 'folders', 'domains:leaderboard', 'domains:dossier']);
    return jsonResponse({ success: true, pin_id: pinId, keyword_id: kwId });
  });

  // 1B. DELETE /api/pins/:pin_id/daily-metrics/:date & /api/pins/:pin_id/daily-metrics
  async function handleDeleteDailyMetrics(request) {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const pinId = String(request.params?.pin_id || '');
    const effectiveWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : 1;
    if (!pinId || !isValidPinId(pinId)) {
      return jsonResponse({
        success: false,
        error: 'INVALID_PIN_ID',
        message: 'Pin ID must be a valid identifier (alphanumeric, 10-128 chars)'
      }, 400);
    }
    let snapshotOwnership;
    try {
      snapshotOwnership = await assertPinInWorkspace(sql, pinId, effectiveWid);
    } catch (err) {
      if (err?.status === 404 || err?.status === 400) {
        return jsonResponse({ success: false, error: err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message: redactSecrets(err.message) }, err.status);
      }
      throw err;
    }
    if (Number(snapshotOwnership?.otherWorkspaceCount || 0) > 0) {
      return jsonResponse({
        success: false,
        error: 'PIN_SNAPSHOT_SHARED',
        message: 'Pin is shared across multiple workspaces; historical snapshots cannot be deleted globally.'
      }, 409);
    }
    const rawTarget = String(request.params?.date || searchParams.get('snapshot_date') || '').trim();
    let delRes;
    try {
      delRes = await deletePinSnapshotByTarget({ sql, pinId, rawTarget, throwOnError: true });
    } catch (err) {
      return jsonResponse({ success: false, error: 'SNAPSHOT_DELETE_FAILED', message: redactSecrets(err?.message || String(err)) }, 500);
    }
    if (!delRes.ok) {
      return jsonResponse({
        success: false,
        error: 'BAD_REQUEST',
        message: 'Valid YYYY-MM-DD snapshot_date or intraday checkpoint ID is required in path (/api/pins/:pinId/daily-metrics/:target)'
      }, 400);
    }

    await invalidatePinMutationCaches(pinId, effectiveWid, ['keywords:pin-dossier', 'keywords', 'domains:leaderboard', 'domains:dossier', 'creators']);
    return jsonResponse({ success: true, pin_id: pinId, snapshot_date: rawTarget });
  }
  app.delete('/api/pins/:pin_id/daily-metrics/:date', handleDeleteDailyMetrics);
  app.delete('/api/pins/:pin_id/daily-metrics', handleDeleteDailyMetrics);

  // 2. POST /api/pins/:pin_id/sync
  app.post('/api/pins/:pin_id/sync', async (request, reply) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const pinId = String(request.params?.pin_id || '');
    const effectiveWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : 1;
    if (!pinId || !isValidPinId(pinId)) {
      return jsonResponse({
        success: false,
        error: 'INVALID_PIN_ID',
        message: 'Pin ID must be a valid identifier (alphanumeric, 10-128 chars)'
      }, 400);
    }
    try {
      await assertPinInWorkspace(sql, pinId, effectiveWid);
    } catch (ownErr) {
      if (ownErr?.status === 404 || ownErr?.status === 400) {
        return jsonResponse({ success: false, error: ownErr.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message: redactSecrets(ownErr.message) }, ownErr.status);
      }
      throw ownErr;
    }
    const cb = await checkPinterestCircuitBreaker(env);
    if (cb?.active) {
      if (reply && typeof reply.header === 'function') {
        reply.header('Retry-After', String(cb.remaining_seconds));
        reply.header('X-Circuit-Breaker', 'OPEN');
      }
      return jsonResponse({ success: false, error: 'PINTEREST_RATE_LIMITED', message: `Pinterest rate-limit circuit breaker is active. Operations cooling down for ${cb.remaining_seconds}s.`, retry_after: cb.remaining_seconds, reason: cb.reason, ...(cb.host ? { host: cb.host } : {}) }, 429);
    }
    try {
      const liveOutcome = await resolveLivePinForSync(pinId);
      if (!liveOutcome.ok || !liveOutcome.pin) {
        return jsonResponse({
          success: false,
          error: 'SCRAPE_FAILED',
          message: liveOutcome.error,
          pin_id: pinId
        }, 502);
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
        `pin:trajectory?pin_id=${pinId}`,
        'keywords:pin-dossier',
        'keywords',
        'domains:leaderboard',
        'domains:dossier',
        'creators'
      ]);

      return jsonResponse({
        success: true,
        synced: true,
        pin_id: pinId,
        pin: liveOutcome.pin,
        velocity: syncResult.syncVelocity,
        dossier: syncResult.dossier
      }, 200, 0);
    } catch (err) {
      return jsonResponse({ success: false, error: 'SYNC_ERROR', message: redactSecrets(err.message), pin_id: pinId }, 500);
    }
  });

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
      await assertPinInWorkspace(sql, pinId, effectiveWid);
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
        message: 'Pin ID must be a valid identifier (alphanumeric, 10-128 chars)'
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
      `pin:trajectory?pin_id=${pinId}`,
      'keywords:pin-dossier',
      'keywords',
      'folders',
      'domains:leaderboard',
      'domains:dossier',
      'creators',
      'newborn'
    ]);

    return jsonResponse({ success: true, purged: isSoleOwner, unlinked_only: !isSoleOwner, pin_id: pinId });
  });

  // 3B. GET /api/pins/:pin_id
  app.get('/api/pins/:pin_id', async (request) => {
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
    try {
      await assertPinInWorkspace(sql, pinId, effectiveWid);
    } catch (ownErr) {
      if (ownErr?.status === 404 || ownErr?.status === 400) {
        return jsonResponse({ success: false, error: ownErr.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message: redactSecrets(ownErr.message) }, ownErr.status);
      }
      throw ownErr;
    }
    try {
      const forceRefresh = searchParams.get('refresh') === 'true';
      const dossierCacheKey = buildCanonicalCacheKey('pin:dossier', { pin_id: pinId, workspace_id: workspaceId ?? 1 });
      if (forceRefresh) {
        await invalidateEdgeCache(dossierCacheKey);
      }

      const dossier = await fetchUniversalPinDossier({ sql, pinId, ctx, env, workspaceId, bypassEdgeCache: true });
      if (dossier && !dossier.first_saved_at && dossier.creative) {
        dossier.first_saved_at = dossier.creative.first_saved_at || dossier.creative.first_discovered_at || null;
        dossier.last_resaved_at = dossier.creative.last_resaved_at || dossier.creative.updated_at || null;
      }

      if (!dossier || !dossier.pin_id || !dossier.success) {
        const isUnavailable = dossier?.error === 'DB_UNAVAILABLE' || dossier?.circuit_broken || dossier?.is_degraded;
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
