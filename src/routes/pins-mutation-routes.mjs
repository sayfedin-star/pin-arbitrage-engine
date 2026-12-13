/**
 * src/routes/pins-mutation-routes.mjs
 *
 * Pin Mutation Route Handlers extracted from `src/routes/pins.mjs` (`< 280 LOC`):
 * - DELETE /api/pins/:pin_id/snapshots/:snapshot_id
 * - POST /api/pins/:pin_id/sync
 * - POST /api/pins/:pin_id/annotations/recheck
 * - DELETE /api/pins/:pin_id
 */

import { jsonbParam } from '../db/client.mjs';
import { buildCanonicalTombstoneMetadata } from '../lib/live-pin-sql.mjs';
import { syncPinAcrossAllFourPillars } from '../modules/pins/four-pillar-sync.mjs';
import { assertPinVisibleWithAnchor } from '../modules/workspaces/ownership-sql.mjs';
import { deletePinSnapshotByTarget } from '../modules/pins/snapshot-service.mjs';
import {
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
import { schedulePostCrawlFanout } from '../modules/fanout/post-crawl-fanout.mjs';

export function registerPinMutationRoutes(app) {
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

  // 2. POST /api/pins/:pin_id/sync (strict modes: 'quick' | 'repins' | 'deep' | 'annotations', default 'deep')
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
          message: "Invalid sync mode. Expected 'quick', 'repins', 'deep', or 'annotations'."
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
      const recheckRes = await executePinAnnotationsRecheckRoute(request, reply);
      if (reply.statusCode >= 200 && reply.statusCode < 300) {
        schedulePostCrawlFanout({ sql, env, ctx, workspaceId: effectiveWid, source: 'pin_annotations_recheck', scopes: ['pins', 'taxonomy'] });
      }
      return recheckRes;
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
        if (!isRepinsMode && (Number(liveOutcome.status) === 404 || Number(liveOutcome.status) === 410)) {
          const deletedPatch = buildCanonicalTombstoneMetadata({}, new Date().toISOString());
          await sql`
            UPDATE universal_master_pins
            SET
              daily_save_velocity = NULL,
              daily_repin_velocity = NULL,
              delta_saves_24h = NULL,
              delta_repins_24h = NULL,
              gains_5d = NULL,
              gains_7d = NULL,
              gains_10d = NULL,
              gains_15d = NULL,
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
              rank_position = NULL,
              guest_rank_position = NULL,
              displaced_date = COALESCE(displaced_date, NOW()),
              updated_at = NOW()
            WHERE pin_id = ${pinId}
              AND (is_displaced = FALSE OR rank_position IS NOT NULL OR guest_rank_position IS NOT NULL);
          `;
          await invalidatePinMutationCaches(pinId, effectiveWid, ['keywords', 'domains:leaderboard', 'domains:dossier', 'creators']);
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
      schedulePostCrawlFanout({
        sql,
        env,
        ctx,
        workspaceId: effectiveWid,
        source: 'pin_direct_sync',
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
      console.error(`[PinsRoute.POST sync] sync error for ${pinId}:`, redactSecrets(err?.message || String(err)));
      return jsonResponse({ success: false, error: 'SYNC_ERROR', message: redactSecrets(err.message), pin_id: pinId }, 500);
    }
  });

  // 2A. POST /api/pins/:pin_id/annotations/recheck (pure zero-cookie PinResource, 0 pins_daily_metrics writes)
  app.post('/api/pins/:pin_id/annotations/recheck', async (request, reply) => {
    const res = await executePinAnnotationsRecheckRoute(request, reply);
    if (reply.statusCode >= 200 && reply.statusCode < 300) {
      const { sql, workspaceId, env, ctx } = request.paeApi;
      const effectiveWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : 1;
      schedulePostCrawlFanout({ sql, env, ctx, workspaceId: effectiveWid, source: 'pin_annotations_recheck', scopes: ['pins', 'taxonomy'] });
    }
    return res;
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
}
