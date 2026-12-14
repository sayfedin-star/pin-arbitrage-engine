/**
 * src/routes/pins.mjs
 *
 * Universal Pin Intelligence & Mutation Native Fastify Route Plugin:
 * - Related pins routes (`./pins-related-routes.mjs`)
 * - GET /api/pins/resolve-shortlink
 * - GET /api/pins/:pin_id/annotations-intel
 * - GET /api/pins/:pin_id
 * - DELETE /api/pins/:pin_id/snapshots/:snapshot_id
 * - POST /api/pins/:pin_id/sync
 * - POST /api/pins/:pin_id/annotations/recheck
 * - DELETE /api/pins/:pin_id
 */

import { jsonbParam } from '../db/client.mjs';
import { buildCanonicalTombstoneMetadata } from '../lib/live-pin-sql.mjs';
import { fetchUniversalPinDossier } from '../modules/pins/dossier-reader.mjs';
import { fetchPinAnnotationsIntel } from '../modules/pins/annotations-intel.mjs';
import { syncPinAcrossAllFourPillars } from '../modules/pins/four-pillar-sync.mjs';
import { deletePinSnapshotByTarget } from '../modules/pins/snapshot-service.mjs';
import { resolvePinterestShortlink } from '../core/pinterest/index.mjs';
import { sanitizeHttpUrl } from '../domain/wire-sanitizer.mjs';
import { MAX_VISUAL_ANNOTATION_TAGS } from '../domain/pin-intelligence.mjs';
import { assertPinVisibleWithAnchor } from '../modules/workspaces/ownership-sql.mjs';
import { parseStrictPositiveInt } from '../modules/workspaces/entity-lifecycle.mjs';
import { assertKeywordInWorkspace } from '../modules/keywords/displaced-and-tombstones.mjs';
import { schedulePostCrawlFanout } from '../modules/fanout/post-crawl-fanout.mjs';
import { pinDossierCache } from '../lib/cache-registry.mjs';
import { hasForceRefreshQuery } from '../http/conditional-cache.mjs';
import {
  apiOk,
  apiError,
  checkPinterestCircuitBreaker,
  jsonResponse,
  methodNotAllowedResponse,
  redactSecrets,
  tripPinterestCircuitBreaker
} from '../http/security-and-response.mjs';
import { PIN_DOSSIER_200_SCHEMA } from './schemas/pin-dossier-schema.mjs';
import { buildOkResponseSchema } from './schemas/shared-primitives.mjs';
import {
  assertPinVisibleOrError,
  getSqlInstanceTag,
  isPlainObj,
  resolveEffectiveWorkspaceId,
  sendRateLimitedResponse,
  validatePinIdParam
} from './route-helpers.mjs';
import {
  deletePinAtomicallyInWorkspace,
  executePinAnnotationsRecheckRoute,
  invalidatePinMutationCaches,
  resolveLivePinForSync
} from './pins-helpers.mjs';
import { registerPinRelatedRoutes } from './pins-related-routes.mjs';

const SYNC_MODES = new Set(['quick', 'repins', 'deep', 'annotations']);
const PIN_CACHE_SCOPES = ['keywords', 'domains:leaderboard', 'domains:dossier', 'creators'];

async function runPinAnnotationsRecheckWithFanout(request, reply) {
  const res = await executePinAnnotationsRecheckRoute(request, reply);
  if (reply.statusCode >= 200 && reply.statusCode < 300) {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    schedulePostCrawlFanout({
      sql,
      env,
      ctx,
      workspaceId: resolveEffectiveWorkspaceId(workspaceId),
      source: 'pin_annotations_recheck',
      scopes: ['pins', 'taxonomy']
    });
  }
  return res;
}

export async function pinsRoutesPlugin(app) {
  registerPinRelatedRoutes(app);

  // 1. DELETE /api/pins/:pin_id/snapshots/:snapshot_id
  app.delete('/api/pins/:pin_id/snapshots/:snapshot_id', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const effectiveWid = resolveEffectiveWorkspaceId(workspaceId);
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
    const pinCheck = validatePinIdParam(request.params?.pin_id);
    if (!pinCheck.ok) return pinCheck.response;
    const { pinId } = pinCheck;

    const queryDate = searchParams?.get('date');
    const targetDate = isDateParam ? rawSnapshotParam : (queryDate && /^\d{4}-\d{2}-\d{2}$/.test(queryDate) ? queryDate : null);
    if (!isIntradayParam && !targetDate) {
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
        rawTarget: isIntradayParam ? rawSnapshotParam : targetDate,
        throwOnError: true,
        ...(!isIntradayParam
          ? {
              deleteDailyMetricsRow: async (txSql = sql) => {
                await txSql`DELETE FROM pins_daily_metrics WHERE pin_id = ${pinId} AND recorded_date = ${targetDate}::date;`;
              }
            }
          : {})
      });
    } catch (err) {
      if (err?.status === 400 || err?.status === 404 || err?.status === 409) {
        return jsonResponse({
          success: false,
          error: err.code || (err.status === 409 ? 'PIN_SNAPSHOT_SHARED' : (err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST')),
          message: redactSecrets(err.message)
        }, err.status);
      }
      return jsonResponse({ success: false, error: 'SNAPSHOT_DELETE_FAILED', message: redactSecrets(err?.message || String(err)) }, 500);
    }
    if (!isIntradayParam && !delRes?.ok) {
      return jsonResponse({ success: false, error: delRes.error, message: delRes.message }, delRes.status || 400);
    }
    await invalidatePinMutationCaches(pinId, effectiveWid, PIN_CACHE_SCOPES);
    return jsonResponse({ success: true, deleted_snapshot: rawSnapshotParam, pin_id: pinId });
  });

  // 2. POST /api/pins/:pin_id/sync (strict modes: 'quick' | 'repins' | 'deep' | 'annotations', default 'deep')
  app.post('/api/pins/:pin_id/sync', async (request, reply) => {
    const { sql, workspaceId, env, ctx, searchParams } = request.paeApi;
    const effectiveWid = resolveEffectiveWorkspaceId(workspaceId);
    const pinCheck = validatePinIdParam(request.params?.pin_id);
    if (!pinCheck.ok) return pinCheck.response;
    const { pinId } = pinCheck;

    const rawBody = isPlainObj(request.body) ? request.body : {};
    const rawModeInput = rawBody.mode !== undefined ? rawBody.mode : searchParams?.get('mode');
    let syncMode = 'deep';
    if (rawModeInput !== undefined && rawModeInput !== null && rawModeInput !== '') {
      const cleanMode = typeof rawModeInput === 'string' ? rawModeInput.trim().toLowerCase() : '';
      if (!SYNC_MODES.has(cleanMode)) {
        return jsonResponse({
          success: false,
          error: 'BAD_REQUEST',
          message: "Invalid sync mode. Expected 'quick', 'repins', 'deep', or 'annotations'."
        }, 400);
      }
      syncMode = cleanMode;
    }
    if (syncMode === 'annotations') return runPinAnnotationsRecheckWithFanout(request, reply);

    const isRepinsMode = syncMode === 'repins';
    const vis = await assertPinVisibleOrError(sql, pinId, effectiveWid);
    if (!vis.ok) return vis.response;

    const cbHost = isRepinsMode ? 'pidgets' : 'www';
    const cb = await checkPinterestCircuitBreaker(env, cbHost);
    if (cb?.active) return sendRateLimitedResponse(reply, cb);

    try {
      const liveOutcome = await resolveLivePinForSync(pinId, { mode: syncMode });
      if (!liveOutcome.ok || !liveOutcome.pin) {
        if (liveOutcome.rate_limited || Number(liveOutcome.status) === 429) {
          const retryAfter = Math.max(1, Number(liveOutcome.retry_after) || 60);
          await tripPinterestCircuitBreaker(env, `Rate limit in POST /api/pins/${pinId}/sync (${cbHost})`, retryAfter, cbHost).catch(() => {});
          return sendRateLimitedResponse(reply, { remaining_seconds: retryAfter, host: cbHost }, {
            message: redactSecrets(liveOutcome.error || `Pinterest rate-limited sync for pin ${pinId}. Retry after ${retryAfter}s.`),
            extra: { pin_id: pinId }
          });
        }
        if (!isRepinsMode && (Number(liveOutcome.status) === 404 || Number(liveOutcome.status) === 410)) {
          const deletedPatch = buildCanonicalTombstoneMetadata({}, new Date().toISOString());
          await sql`
            UPDATE universal_master_pins
            SET
              daily_save_velocity = NULL, daily_repin_velocity = NULL,
              delta_saves_24h = NULL, delta_repins_24h = NULL,
              gains_5d = NULL, gains_7d = NULL, gains_10d = NULL, gains_15d = NULL,
              metadata = (CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata ELSE '{}'::jsonb END)
                || ${jsonbParam(sql, deletedPatch)}
                || CASE
                     WHEN jsonb_typeof(metadata) = 'object' AND NULLIF(BTRIM(metadata->>'deleted_at'), '') IS NOT NULL
                       THEN jsonb_build_object('deleted_at', metadata->>'deleted_at')
                     ELSE '{}'::jsonb
                   END,
              updated_at = NOW()
            WHERE pin_id = ${pinId};
          `;
          await sql`
            UPDATE keyword_serp_positions
            SET
              is_displaced = TRUE,
              last_known_rank = COALESCE(rank_position, last_known_rank),
              last_known_guest_rank = COALESCE(guest_rank_position, last_known_guest_rank),
              rank_position = NULL, guest_rank_position = NULL,
              displaced_date = COALESCE(displaced_date, NOW()),
              updated_at = NOW()
            WHERE pin_id = ${pinId}
              AND (is_displaced = FALSE OR rank_position IS NOT NULL OR guest_rank_position IS NOT NULL);
          `;
          await invalidatePinMutationCaches(pinId, effectiveWid, PIN_CACHE_SCOPES);
        }
        return jsonResponse({
          success: false,
          error: 'SCRAPE_FAILED',
          message: redactSecrets(liveOutcome.error || 'Failed to sync pin telemetry.'),
          pin_id: pinId
        }, liveOutcome.status || 502);
      }

      const syncResult = await syncPinAcrossAllFourPillars({
        sql, pinId, scrapedPin: liveOutcome.pin, workspaceId: effectiveWid, env, ctx
      });
      await invalidatePinMutationCaches(pinId, effectiveWid, PIN_CACHE_SCOPES);
      schedulePostCrawlFanout({
        sql, env, ctx, workspaceId: effectiveWid, source: 'pin_direct_sync',
        scopes: ['pins', 'keywords', 'domains', 'creators', 'taxonomy']
      });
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
        return sendRateLimitedResponse(reply, { remaining_seconds: retryAfter, host: cbHost }, {
          message: redactSecrets(err.message || `Pinterest rate-limit active. Retry after ${retryAfter}s.`),
          extra: { pin_id: pinId }
        });
      }
      console.error(`[PinsRoute.POST sync] sync error for ${pinId}:`, redactSecrets(err?.message || String(err)));
      return jsonResponse({ success: false, error: 'SYNC_ERROR', message: redactSecrets(err.message), pin_id: pinId }, 500);
    }
  });

  // 2A. POST /api/pins/:pin_id/annotations/recheck (pure zero-cookie PinResource, 0 pins_daily_metrics writes)
  app.post('/api/pins/:pin_id/annotations/recheck', runPinAnnotationsRecheckWithFanout);

  // 3A. DELETE /api/pins/:pin_id
  app.delete('/api/pins/:pin_id', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const rawPin = String(request.params?.pin_id || '');
    if (rawPin === 'resolve-shortlink') return methodNotAllowedResponse('GET, OPTIONS');
    const effectiveWid = resolveEffectiveWorkspaceId(workspaceId);
    const pinCheck = validatePinIdParam(rawPin);
    if (!pinCheck.ok) return pinCheck.response;
    const { pinId } = pinCheck;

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

    await invalidatePinMutationCaches(pinId, effectiveWid, [...PIN_CACHE_SCOPES, 'folders', 'newborn']);
    return jsonResponse({ success: true, purged: isSoleOwner, unlinked_only: !isSoleOwner, pin_id: pinId });
  });

  // 0. GET /api/pins/resolve-shortlink?url=...
  app.get('/api/pins/resolve-shortlink', async (request) => {
    const { searchParams } = request.paeApi;
    const rawUrl = searchParams.get('url') || searchParams.get('shortlink') || searchParams.get('slug') || '';
    if (!rawUrl) return apiError('BAD_REQUEST', 'Missing url query parameter', 400);
    try {
      const res = await resolvePinterestShortlink(rawUrl);
      const safeResolvedUrl = sanitizeHttpUrl(res?.resolved_url || '');
      if (res && res.ok && res.pin_id) {
        return apiOk({
          pin_id: res.pin_id,
          resolved_url: safeResolvedUrl || `https://www.pinterest.com/pin/${res.pin_id}/`
        }, 200, 2592000);
      }
      return apiError(res?.error || 'SHORTLINK_RESOLUTION_FAILED', 'Unable to resolve Pinterest shortlink', 404, {
        pin_id: null,
        resolved_url: safeResolvedUrl || ''
      });
    } catch (err) {
      return apiError('SHORTLINK_RESOLUTION_ERROR', redactSecrets(err?.message || String(err)), 500, { pin_id: null });
    }
  });

  // 2B. GET /api/pins/:pin_id/annotations-intel
  app.get('/api/pins/:pin_id/annotations-intel', async (request) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const effectiveWid = resolveEffectiveWorkspaceId(workspaceId);
    const pinCheck = validatePinIdParam(request.params?.pin_id);
    if (!pinCheck.ok) return pinCheck.response;
    const { pinId } = pinCheck;
    const vis = await assertPinVisibleOrError(sql, pinId, effectiveWid);
    if (!vis.ok) return vis.response;

    try {
      const force = hasForceRefreshQuery(request);
      const cacheKey = `ws:${effectiveWid}:ann-intel:${pinId}:sql:${getSqlInstanceTag(sql)}`;
      const fetchAnnotations = async () => {
        const fresh = await fetchPinAnnotationsIntel({
          sql, pinId, workspaceId: effectiveWid, force, concurrency: 4,
          maxItems: MAX_VISUAL_ANNOTATION_TAGS, overallTimeoutMs: 10500, perRequestTimeoutMs: 3500, env,
          ...(typeof env?.FETCH_INTEREST_VOLUME === 'function' ? { fetchInterestFn: env.FETCH_INTEREST_VOLUME } : {})
        });
        if (fresh?.found && (force || Number(fresh.payload?.fetched_live || fresh.payload?.fresh_fetched || 0) > 0)) {
          schedulePostCrawlFanout({ sql, env, ctx, workspaceId: effectiveWid, source: 'pin_annotations_intel', scopes: ['pins', 'taxonomy'] });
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
  app.get('/api/pins/:pin_id', buildOkResponseSchema(PIN_DOSSIER_200_SCHEMA), async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const effectiveWid = resolveEffectiveWorkspaceId(workspaceId);
    const pinCheck = validatePinIdParam(request.params?.pin_id);
    if (!pinCheck.ok) return pinCheck.response;
    const { pinId } = pinCheck;

    const rawKwId = searchParams?.get('keyword_id');
    let focusedKeywordId = null;
    if (rawKwId !== null && rawKwId !== undefined && String(rawKwId).trim() !== '') {
      focusedKeywordId = parseStrictPositiveInt(rawKwId);
      if (!focusedKeywordId) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer keyword_id is required' }, 400);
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
      if (focusedKeywordId !== null) checks.push(assertKeywordInWorkspace(sql, focusedKeywordId, effectiveWid));
      [pinVisibility] = await Promise.all(checks);
    } catch (ownErr) {
      if (ownErr?.status === 404 || ownErr?.status === 400) {
        return jsonResponse({ success: false, error: ownErr.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message: redactSecrets(ownErr.message) }, ownErr.status);
      }
      return jsonResponse({ success: false, error: 'DB_UNAVAILABLE', message: 'Pin database is temporarily unavailable. Please retry.' }, 503);
    }

    try {
      const bypassCache = searchParams?.get('refresh') === 'true' || searchParams?.get('force') === 'true';
      const dossier = await fetchUniversalPinDossier({
        sql, pinId, workspaceId: effectiveWid,
        wsAnchorDateOverride: pinVisibility?.anchorDate,
        focusedKeywordId, range: rawRange, bypassCache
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
