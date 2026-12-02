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
import { fetchPinFromPinterest, fetchPinFromPinResource, resolvePinterestShortlink } from '../core/pinterest/index.mjs';
import { ignoreAndRemoveSerpPin } from '../modules/keywords/displaced-and-tombstones.mjs';
import { invalidateFolderCache, invalidateGlobalPulseCache } from '../lib/cache-registry.mjs';
import { fetchPinAnnotationsIntel } from '../modules/pins/annotations-intel.mjs';
import {
  assertPinInWorkspace,
  deletePinSnapshotByTarget
} from '../modules/pins/snapshot-service.mjs';
import {
  jsonResponse,
  methodNotAllowedResponse,
  buildCanonicalCacheKey,
  invalidateEdgeCache,
  isValidPinId,
  redactSecrets
} from '../http/security-and-response.mjs';

async function invalidatePinDossierCaches(targetPinId, effectiveWid) {
  if (!targetPinId) return;
  await invalidateEdgeCache(`pin:dossier?pin_id=${targetPinId}`);
  await invalidateEdgeCache(buildCanonicalCacheKey('pin:dossier', { pin_id: targetPinId }));
  await invalidateEdgeCache(buildCanonicalCacheKey('pin:dossier', { pin_id: targetPinId, workspace_id: effectiveWid }));
}

export async function pinsRoutesPlugin(app) {
  // 0. GET /api/pins/resolve-shortlink?url=...
  app.get('/api/pins/resolve-shortlink', async (request) => {
    const { searchParams } = request.paeApi;
    const rawUrl = searchParams.get('url') || searchParams.get('shortlink') || searchParams.get('slug') || '';
    if (!rawUrl) {
      return jsonResponse({ ok: false, error: 'BAD_REQUEST', message: 'Missing url query parameter' }, 400);
    }
    try {
      const res = await resolvePinterestShortlink(rawUrl);
      if (res && res.ok && res.pin_id) {
        return jsonResponse({ ok: true, pin_id: res.pin_id, resolved_url: res.resolved_url }, 200, 2592000);
      }
      return jsonResponse({
        ok: false,
        pin_id: null,
        resolved_url: res?.resolved_url || '',
        error: res?.error || 'SHORTLINK_RESOLUTION_FAILED',
        message: 'Unable to resolve Pinterest shortlink'
      }, 404);
    } catch (err) {
      return jsonResponse({ ok: false, pin_id: null, error: err.message }, 500);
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
    // [INVARIANT: 60-BIT-SNOWFLAKE-SAFE]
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
        return jsonResponse({ success: false, error: err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message: err.message }, err.status);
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
      await invalidatePinDossierCaches(pinId, effectiveWid);
      await invalidateEdgeCache('keywords:pin-dossier', 'keywords', 'domains:leaderboard', 'domains:dossier', 'creators');
      invalidateFolderCache(null, effectiveWid);
      await invalidateGlobalPulseCache(effectiveWid).catch(() => {});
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

    await invalidatePinDossierCaches(pinId, effectiveWid);
    await invalidateEdgeCache('keywords:pin-dossier', 'keywords', 'domains:leaderboard', 'domains:dossier', 'creators');
    invalidateFolderCache(null, effectiveWid);
    await invalidateGlobalPulseCache(effectiveWid).catch(() => {});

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
    const kwId = Number(body.keyword_id || searchParams.get('keyword_id'));
    if (!kwId || isNaN(kwId)) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid numeric keyword_id is required' }, 400);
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
          message: err.message
        }, err.status);
      }
      const safeErr = redactSecrets(err?.message || String(err));
      console.error(`[PinsRoute.DELETE serp-positions] Failed deleting position for pin ${pinId}:`, safeErr);
      return jsonResponse({ success: false, error: 'SERP_POSITION_DELETE_FAILED', message: safeErr }, 500);
    }

    await invalidatePinDossierCaches(pinId, effectiveWid);
    await invalidateEdgeCache('keywords:pin-dossier', 'keywords', 'folders', 'domains:leaderboard', 'domains:dossier');
    invalidateFolderCache(null, effectiveWid);
    await invalidateGlobalPulseCache(effectiveWid).catch(() => {});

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
        return jsonResponse({ success: false, error: err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message: err.message }, err.status);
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

    await invalidatePinDossierCaches(pinId, effectiveWid);
    await invalidateEdgeCache('keywords:pin-dossier', 'keywords', 'domains:leaderboard', 'domains:dossier', 'creators');
    invalidateFolderCache(null, effectiveWid);
    await invalidateGlobalPulseCache(effectiveWid).catch(() => {});

    return jsonResponse({ success: true, pin_id: pinId, snapshot_date: rawTarget });
  }
  app.delete('/api/pins/:pin_id/daily-metrics/:date', handleDeleteDailyMetrics);
  app.delete('/api/pins/:pin_id/daily-metrics', handleDeleteDailyMetrics);

  // 2. POST /api/pins/:pin_id/sync
  app.post('/api/pins/:pin_id/sync', async (request) => {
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
      let resolvedPin = null;
      let resourcePin = null;
      if (/^\d{10,25}$/.test(pinId)) {
        try {
          resourcePin = await fetchPinFromPinResource(pinId);
        } catch (resourceErr) {
          console.warn(`[pins.sync] PinResource primary warning for pin ${pinId}:`, resourceErr?.message || resourceErr);
        }
      }

      const hasExplicitResourceMetrics = Boolean(
        resourcePin && (
          resourcePin._has_explicit_saves ||
          resourcePin._has_explicit_repins ||
          resourcePin.has_explicit_saves ||
          resourcePin.has_explicit_repins
        )
      );

      if (hasExplicitResourceMetrics) {
        resolvedPin = resourcePin;
      } else {
        const pinResult = await fetchPinFromPinterest(pinId);
        if (pinResult?.ok && pinResult.pin) {
          resolvedPin = pinResult.pin;
          if (resourcePin) {
            if (
              Array.isArray(resourcePin.annotations) &&
              resourcePin.annotations.length > 0 &&
              (resourcePin.has_linked_annotations || !Array.isArray(resolvedPin.annotations) || resolvedPin.annotations.length === 0)
            ) {
              resolvedPin.annotations = resourcePin.annotations;
              resolvedPin.tags = resourcePin.tags || resourcePin.annotations.map((a) => a?.name).filter(Boolean);
              resolvedPin.annotations_with_links = resourcePin.annotations_with_links || [];
              resolvedPin.has_linked_annotations = Boolean(resourcePin.has_linked_annotations);
            }
            const structuralKeys = [
              'canonical_pin_id',
              'root_pin_id',
              'root_age_verified',
              'upload_provenance',
              'creation_method',
              'seo_noindex_reason',
              'pinner_username',
              'origin_creator_username',
              'origin_pinner',
              'board_url',
              'board_order_modified_at',
              'is_repin',
              'is_linkless',
              'is_go_linkless',
              'is_carousel',
              'has_ai_disclosure',
              'created_at_pinterest',
              'created_at'
            ];
            for (const key of structuralKeys) {
              if (
                (resolvedPin[key] === undefined || resolvedPin[key] === null || resolvedPin[key] === '' || resolvedPin[key] === false || resolvedPin[key] === 'UNKNOWN') &&
                resourcePin[key] !== undefined && resourcePin[key] !== null && resourcePin[key] !== ''
              ) {
                resolvedPin[key] = resourcePin[key];
              }
            }
          }
        } else if (resourcePin) {
          resolvedPin = resourcePin;
        } else {
          return jsonResponse({
            success: false,
            error: 'SCRAPE_FAILED',
            message: pinResult?.error || 'Failed to fetch live telemetry from Pinterest. Pin may be private or rate limited.',
            pin_id: pinId
          }, 502);
        }
      }

      const syncResult = await syncPinAcrossAllFourPillars({
        sql,
        pinId,
        scrapedPin: resolvedPin,
        workspaceId: effectiveWid,
        env,
        ctx
      });

      await invalidatePinDossierCaches(pinId, effectiveWid);
      await invalidateEdgeCache(`pin:trajectory?pin_id=${pinId}`, 'keywords:pin-dossier', 'keywords', 'domains:leaderboard', 'domains:dossier', 'creators');
      invalidateFolderCache(null, effectiveWid);
      await invalidateGlobalPulseCache(effectiveWid).catch(() => {});

      return jsonResponse({
        success: true,
        synced: true,
        pin_id: pinId,
        pin: resolvedPin,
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
    const runInTx = async (fn) => (typeof sql?.begin === 'function' ? sql.begin(fn) : fn(sql));
    try {
      await runInTx(async (tx) => {
        await tx`SELECT pin_id FROM universal_master_pins WHERE pin_id = ${pinId} FOR UPDATE;`;
        const ownership = await assertPinInWorkspace(tx, pinId, effectiveWid);
        isSoleOwner = Number(ownership?.otherWorkspaceCount || 0) === 0;

        await tx`DELETE FROM campaign_tracked_pins WHERE pin_id = ${pinId} AND workspace_id = ${effectiveWid};`;
        await tx`DELETE FROM campaign_pin_graph_seeds WHERE seed_pin_id = ${pinId} AND workspace_id = ${effectiveWid};`;
        await tx`DELETE FROM workspace_watchlist WHERE workspace_id = ${effectiveWid} AND entity_type = 'pin' AND entity_key = ${pinId};`;
        await tx`DELETE FROM newborn_run_candidates WHERE workspace_id = ${effectiveWid} AND pin_id = ${pinId};`;
        await tx`DELETE FROM newborn_candidates WHERE workspace_id = ${effectiveWid} AND pin_id = ${pinId};`;
        await tx`DELETE FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${effectiveWid} AND kip.pin_id = ${pinId};`;
        await tx`DELETE FROM competitor_seed_pins WHERE workspace_id = ${effectiveWid} AND pin_id = ${pinId};`;

        if (isSoleOwner) {
          await tx`DELETE FROM universal_master_pins WHERE pin_id = ${pinId};`;
          await tx`DELETE FROM pins_daily_metrics WHERE pin_id = ${pinId};`;
          await tx`DELETE FROM keyword_serp_positions WHERE pin_id = ${pinId};`;
          await tx`DELETE FROM competitor_board_pins WHERE pin_id = ${pinId};`;
          await tx`DELETE FROM candidate_graph_nodes WHERE candidate_pin_id = ${pinId} OR seed_pin_id = ${pinId};`;
          await tx`DELETE FROM cluster_seeds WHERE pin_id = ${pinId};`;
          await tx`DELETE FROM pin_visual_search_cache WHERE pin_id = ${pinId};`;
        }
      });
    } catch (err) {
      if (err?.status === 404 || err?.status === 400) {
        return jsonResponse({ success: false, error: err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message: err.message }, err.status);
      }
      console.error(`[PinsRoute.DELETE pin] atomic cascade delete failed for ${pinId}:`, err?.message || err);
      return jsonResponse({ success: false, error: 'PIN_DELETE_FAILED', message: redactSecrets(err?.message || String(err)) }, 500);
    }

    await invalidatePinDossierCaches(pinId, effectiveWid);
    await invalidateEdgeCache(
      `pin:trajectory?pin_id=${pinId}`,
      'keywords:pin-dossier', 'keywords', 'folders', 'domains:leaderboard', 'domains:dossier', 'creators', 'newborn'
    );
    invalidateFolderCache(null, effectiveWid);
    await invalidateGlobalPulseCache(effectiveWid).catch(() => {});

    return jsonResponse({ success: true, purged: isSoleOwner, unlinked_only: !isSoleOwner, pin_id: pinId });
  });

  // 3B. GET /api/pins/:pin_id
  app.get('/api/pins/:pin_id', async (request) => {
    const { sql, workspaceId, env, ctx, searchParams } = request.paeApi;
    const pinId = String(request.params?.pin_id || '');
    if (!pinId || !isValidPinId(pinId)) {
      return jsonResponse({
        success: false,
        error: 'INVALID_PIN_ID',
        message: 'Pin ID must be a valid identifier (numeric Snowflake, 10-30 digits)'
      }, 400);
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
