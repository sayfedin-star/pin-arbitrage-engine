/**
 * src/routes/pins-helpers.mjs
 *
 * Shared cache invalidation, live pin resolution (PinResource-primary with SSR fallback),
 * and atomic workspace-scoped pin deletion helpers for `src/routes/pins.mjs`.
 */

import { runInTx } from '../db/client.mjs';
import { isFatalPgSqlError } from '../db/retry.mjs';
import {
  fetchPinFromPinterest,
  fetchPinFromPinResource,
  fetchPinsBatchFromPidgets
} from '../core/pinterest/index.mjs';
import { invalidateWorkspaceCaches } from '../lib/cache-registry.mjs';
import { recheckPinAnnotationsZeroCookie } from '../modules/pins/annotations-recheck.mjs';
import { fetchUniversalPinDossier } from '../modules/pins/dossier-reader.mjs';
import { assertPinSoleOwnerForDestructiveOp } from '../modules/workspaces/pin-admission-sql.mjs';
import { reapOrphanedCreatorsAfterUnlink } from '../modules/workspaces/entity-lifecycle.mjs';
import {
  invalidateWorkspaceEdgeCache,
  jsonResponse,
  checkPinterestCircuitBreaker,
  tripPinterestCircuitBreaker,
  redactSecrets
} from '../http/security-and-response.mjs';
import {
  assertPinVisibleOrError,
  resolveEffectiveWorkspaceId,
  sendRateLimitedResponse,
  validatePinIdParam
} from './route-helpers.mjs';

const STRUCTURAL_MERGE_KEYS = [
  'canonical_pin_id', 'root_pin_id', 'root_age_verified', 'upload_provenance', 'creation_method',
  'seo_noindex_reason', 'pinner_username', 'origin_creator_username', 'origin_pinner',
  'board_url', 'board_order_modified_at', 'is_repin', 'is_linkless', 'is_go_linkless',
  'is_carousel', 'has_ai_disclosure', 'created_at_pinterest', 'created_at'
];

const rateLimitOutcome = (retryAfter, error) => ({
  ok: false,
  status: 429,
  rate_limited: true,
  retry_after: Math.max(1, Number(retryAfter) || 60),
  error
});

export async function invalidatePinMutationCaches(targetPinId, effectiveWid, extraPrefixes = []) {
  const prefixes = Array.from(new Set([
    'pins', 'folders', 'keywords', 'taxonomy', 'newborn', 'search:autocomplete',
    'watchlist', 'domains:leaderboard', 'domains:dossier', 'creators',
    ...(Array.isArray(extraPrefixes) ? extraPrefixes : [])
  ].filter(Boolean)));
  invalidateWorkspaceCaches(effectiveWid, {
    ...(targetPinId ? { pinId: String(targetPinId).trim() } : {}),
    scopes: ['pins', 'taxonomy', 'keywords', 'folders', 'watchlist', 'domains', 'creators', 'newborn']
  });
  await Promise.resolve(invalidateWorkspaceEdgeCache(effectiveWid, ...prefixes)).catch(() => {});
}

/**
 * Shared handler for `POST /api/pins/:pin_id/annotations/recheck` and `POST /api/pins/:pin_id/sync`
 * (`mode: 'annotations'`). Executes pure zero-cookie `PinResource` (`ZONE_ZERO_COOKIE`, `0` SSR
 * fallback, `0` writes to `pins_daily_metrics`) and stamps check timestamps ONLY on valid response.
 */
export async function executePinAnnotationsRecheckRoute(request, reply) {
  const { sql, workspaceId, env } = request.paeApi;
  const effectiveWid = resolveEffectiveWorkspaceId(workspaceId);
  const pinCheck = validatePinIdParam(request.params?.pin_id);
  if (!pinCheck.ok) return pinCheck.response;
  const { pinId } = pinCheck;
  const vis = await assertPinVisibleOrError(sql, pinId, effectiveWid);
  if (!vis.ok) return vis.response;

  const cb = await checkPinterestCircuitBreaker(env, 'www');
  if (cb?.active) {
    return sendRateLimitedResponse(reply, { ...cb, host: cb.host || 'www' }, { extra: { pin_id: pinId } });
  }

  const recheck = await recheckPinAnnotationsZeroCookie({
    sql,
    pinId,
    workspaceId: effectiveWid,
    ...(typeof env?.FETCH_PIN_RESOURCE === 'function' ? { fetchPinResourceFn: env.FETCH_PIN_RESOURCE } : {})
  });
  if (!recheck.ok) {
    if (recheck.rate_limited || Number(recheck.status) === 429) {
      const retryAfter = Math.max(1, Number(recheck.retry_after) || 60);
      await tripPinterestCircuitBreaker(env, `Rate limit in POST /api/pins/${pinId}/annotations/recheck (www)`, retryAfter, 'www').catch(() => {});
      return sendRateLimitedResponse(reply, { remaining_seconds: retryAfter, host: 'www' }, {
        message: redactSecrets(recheck.error || `Pinterest rate-limited annotation re-check for pin ${pinId}.`),
        extra: { pin_id: pinId }
      });
    }
    return jsonResponse({
      success: false,
      error: 'ANNOTATIONS_RECHECK_FAILED',
      message: redactSecrets(recheck.error || 'Failed to re-check Vision Tags from PinResource.'),
      pin_id: pinId,
      ...(recheck.confirmed_deleted ? { confirmed_deleted: true, is_deleted: true, deleted_status: recheck.deleted_status } : {})
    }, recheck.status || 502, 0);
  }

  await invalidatePinMutationCaches(pinId, effectiveWid, ['keywords', 'domains:leaderboard', 'domains:dossier']);
  const dossier = await fetchUniversalPinDossier({ sql, pinId, workspaceId: effectiveWid, bypassCache: true }).catch((err) => {
    if (isFatalPgSqlError(err)) throw err;
    return null;
  });
  return jsonResponse({
    success: true,
    mode: 'annotations',
    ...recheck,
    ...(dossier?.success ? { dossier } : {})
  }, 200, 0);
}

/**
 * Fetches live telemetry for `POST /api/pins/:pin_id/sync` ('repins' | 'quick' | 'deep').
 * Propagates upstream HTTP 429 & circuit-breaker `retry_after` honestly.
 */
export async function resolveLivePinForSync(pinId, { mode = 'deep' } = {}) {
  const cleanMode = String(mode || 'deep').trim().toLowerCase();
  if (cleanMode === 'repins') {
    if (!/^\d{10,30}$/.test(pinId)) return { ok: false, status: 400, error: 'Numeric pin ID is required for repins sync.' };
    try {
      const pidgetsMap = await fetchPinsBatchFromPidgets([pinId]);
      const pPin = pidgetsMap instanceof Map ? pidgetsMap.get(pinId) : null;
      if (Boolean(pPin?.rate_limited || pidgetsMap?.rateLimited || Number(pPin?.status) === 429)) {
        return rateLimitOutcome(
          pPin?.retryAfter ?? pPin?.retry_after ?? pidgetsMap?.retryAfter ?? pidgetsMap?.retry_after,
          'Pinterest public preview rate limited (HTTP 429).'
        );
      }
      if (!pPin || pPin.is_missing || pPin.is_transient_error) {
        return {
          ok: false,
          status: pPin?.is_missing ? 404 : 502,
          rate_limited: false,
          error: pPin?.is_missing ? 'Pin not returned by Pinterest public preview.' : 'Failed to fetch repin telemetry from Pinterest public preview.'
        };
      }
      return {
        ok: true,
        mode: 'repins',
        pin: {
          ...pPin,
          _repin_source: 'pidgets',
          _has_explicit_saves: pPin.has_explicit_saves === true,
          _has_explicit_repins: pPin.repin_count !== null && pPin.repin_count !== undefined,
          has_explicit_repins: pPin.repin_count !== null && pPin.repin_count !== undefined
        }
      };
    } catch (pidgetsErr) {
      const isRateLimited = Number(pidgetsErr?.status) === 429 || pidgetsErr?.code === 'CIRCUIT_BREAKER_OPEN';
      return {
        ok: false,
        status: isRateLimited ? 429 : 502,
        rate_limited: isRateLimited,
        ...(isRateLimited ? { retry_after: Math.max(1, Number(pidgetsErr?.retryAfterSeconds ?? pidgetsErr?.remainingSeconds ?? pidgetsErr?.retryAfter ?? pidgetsErr?.retry_after) || 60) } : {}),
        error: String(pidgetsErr?.message || 'Repin sync failed.').replace(/\bPidgets\b/gi, 'public preview')
      };
    }
  }

  let resourceEnv = null;
  let resourcePin = null;
  let pidgetsPin = null;
  if (/^\d{10,30}$/.test(pinId)) {
    const runPidgets = cleanMode !== 'quick';
    const [resourceSettled, pidgetsSettled] = await Promise.allSettled([
      fetchPinFromPinResource(pinId, { returnEnvelope: true }),
      runPidgets ? fetchPinsBatchFromPidgets([pinId]) : Promise.resolve(null)
    ]);
    if (resourceSettled.status === 'fulfilled') {
      resourceEnv = resourceSettled.value;
      if (resourceEnv?.rate_limited || Number(resourceEnv?.status) === 429) {
        return rateLimitOutcome(resourceEnv?.retryAfter, resourceEnv?.error || 'Pinterest rate limited (HTTP 429).');
      }
      if (resourceEnv?.ok && resourceEnv.pin) resourcePin = resourceEnv.pin;
    } else {
      const resourceErr = resourceSettled.reason;
      if (Number(resourceErr?.status) === 429 || resourceErr?.code === 'CIRCUIT_BREAKER_OPEN') {
        return rateLimitOutcome(resourceErr?.retryAfterSeconds ?? resourceErr?.remainingSeconds ?? resourceErr?.retryAfter ?? resourceErr?.retry_after, resourceErr?.message || 'Pinterest rate limited (HTTP 429).');
      }
      console.warn(`[pins.sync] PinResource primary warning for pin ${pinId}:`, resourceErr?.message || resourceErr);
    }
    if (runPidgets && pidgetsSettled.status === 'fulfilled') {
      const pidgetsMap = pidgetsSettled.value;
      const pPin = pidgetsMap instanceof Map ? pidgetsMap.get(pinId) : null;
      if (pPin && !pPin.is_missing && !pPin.is_transient_error && !pPin.rate_limited) {
        pidgetsPin = pPin;
      }
    }
  }

  const isConfirmedDeleted = Boolean(resourceEnv?.confirmed_deleted || resourceEnv?.status === 404 || resourceEnv?.status === 410);
  if (cleanMode === 'quick') {
    if (resourcePin) return { ok: true, mode: 'quick', pin: resourcePin };
    if (isConfirmedDeleted) {
      return { ok: false, status: resourceEnv.status === 410 ? 410 : 404, rate_limited: false, error: resourceEnv.error || 'Pin not found on Pinterest.' };
    }
    return {
      ok: false,
      status: Number(resourceEnv?.status) >= 400 ? Number(resourceEnv.status) : 502,
      rate_limited: false,
      error: resourceEnv?.error || 'Quick PinResource sync failed.'
    };
  }

  if (resourcePin && pidgetsPin) {
    if (pidgetsPin.repin_count !== null && pidgetsPin.repin_count !== undefined && !resourcePin._has_explicit_repins) {
      resourcePin.repin_count = pidgetsPin.repin_count;
      resourcePin._has_explicit_repins = true;
      resourcePin.has_explicit_repins = true;
      resourcePin._repin_source = 'pidgets';
    }
    if (pidgetsPin.save_count !== null && pidgetsPin.save_count !== undefined && !resourcePin._has_explicit_saves && pidgetsPin.has_explicit_saves) {
      resourcePin.save_count = pidgetsPin.save_count;
      resourcePin._has_explicit_saves = true;
      resourcePin.has_explicit_saves = true;
    }
  }

  if (resourcePin && (resourcePin._has_explicit_saves || resourcePin._has_explicit_repins || resourcePin.has_explicit_saves || resourcePin.has_explicit_repins)) {
    return { ok: true, mode: 'deep', pin: resourcePin };
  }
  if (isConfirmedDeleted) {
    return { ok: false, status: resourceEnv.status === 410 ? 410 : 404, rate_limited: false, error: resourceEnv.error || 'Pin not found on Pinterest.' };
  }

  const pinResult = await fetchPinFromPinterest(pinId);
  if (pinResult?.ok && pinResult.pin) {
    const resolvedPin = pinResult.pin;
    if (pidgetsPin) {
      if (pidgetsPin.repin_count !== null && pidgetsPin.repin_count !== undefined && !resolvedPin._has_explicit_repins) {
        resolvedPin.repin_count = pidgetsPin.repin_count;
        resolvedPin._has_explicit_repins = true;
        resolvedPin.has_explicit_repins = true;
        resolvedPin._repin_source = 'pidgets';
      }
      if (pidgetsPin.save_count !== null && pidgetsPin.save_count !== undefined && !resolvedPin._has_explicit_saves && pidgetsPin.has_explicit_saves) {
        resolvedPin.save_count = pidgetsPin.save_count;
        resolvedPin._has_explicit_saves = true;
        resolvedPin.has_explicit_saves = true;
      }
    }
    if (resourcePin) {
      if (
        Array.isArray(resourcePin.annotations) && resourcePin.annotations.length > 0
        && (resourcePin.has_linked_annotations || !Array.isArray(resolvedPin.annotations) || resolvedPin.annotations.length === 0)
      ) {
        resolvedPin.annotations = resourcePin.annotations;
        resolvedPin.tags = resourcePin.tags || resourcePin.annotations.map((a) => a?.name).filter(Boolean);
        resolvedPin.annotations_with_links = resourcePin.annotations_with_links || [];
        resolvedPin.has_linked_annotations = Boolean(resourcePin.has_linked_annotations);
      }
      for (const key of STRUCTURAL_MERGE_KEYS) {
        if (
          (resolvedPin[key] === undefined || resolvedPin[key] === null || resolvedPin[key] === '' || resolvedPin[key] === false || resolvedPin[key] === 'UNKNOWN')
          && resourcePin[key] !== undefined && resourcePin[key] !== null && resourcePin[key] !== ''
        ) {
          resolvedPin[key] = resourcePin[key];
        }
      }
    }
    return { ok: true, mode: 'deep', pin: resolvedPin };
  }
  if (pinResult?.rate_limited || Number(pinResult?.status) === 429) {
    return rateLimitOutcome(pinResult?.retryAfter, pinResult?.error || 'Pinterest rate limited (HTTP 429).');
  }
  if (resourcePin) return { ok: true, mode: 'deep', pin: resourcePin };
  return {
    ok: false,
    status: (pinResult?.status === 404 || pinResult?.status === 410) ? pinResult.status : 502,
    rate_limited: false,
    error: pinResult?.error || 'Failed to fetch live telemetry from Pinterest. Pin may be private or rate limited.'
  };
}

/**
 * Acquires a `FOR UPDATE` row lock on `universal_master_pins`, enforces workspace ownership,
 * unlinks all caller-workspace membership rows, and purges global pin records only when sole owner.
 */
export async function deletePinAtomicallyInWorkspace(sql, pinId, effectiveWid) {
  let isSoleOwner = false;
  let reapedCreators = [];
  await runInTx(sql, async (tx) => {
    const ownership = await assertPinSoleOwnerForDestructiveOp(tx, pinId, effectiveWid);
    isSoleOwner = ownership.isSoleOwner;

    await tx`DELETE FROM campaign_tracked_pins WHERE pin_id = ${pinId} AND workspace_id = ${effectiveWid};`;
    await tx`DELETE FROM campaign_pin_graph_seeds WHERE seed_pin_id = ${pinId} AND workspace_id = ${effectiveWid};`;
    await tx`DELETE FROM workspace_watchlist WHERE workspace_id = ${effectiveWid} AND entity_type = 'pin' AND entity_key = ${String(pinId || '').trim().toLowerCase()};`;
    await tx`DELETE FROM newborn_run_candidates WHERE workspace_id = ${effectiveWid} AND pin_id = ${pinId};`;
    await tx`DELETE FROM workspace_newborn_pins WHERE workspace_id = ${effectiveWid} AND pin_id = ${pinId};`;
    const unlinkedCreators = await tx`
      DELETE FROM workspace_creator_tracked_pins
      WHERE workspace_id = ${effectiveWid} AND pin_id = ${pinId}
      RETURNING competitor_id;
    `;
    await tx`DELETE FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${effectiveWid} AND kip.pin_id = ${pinId};`;
    await tx`DELETE FROM keyword_serp_positions WHERE workspace_id = ${effectiveWid} AND pin_id = ${pinId};`;
    await tx`DELETE FROM keyword_serp_daily_history WHERE workspace_id = ${effectiveWid} AND pin_id = ${pinId};`;
    await tx`DELETE FROM keyword_serp_promoted_pins WHERE workspace_id = ${effectiveWid} AND pin_id = ${pinId};`;
    await tx`DELETE FROM campaign_dismissed_pins WHERE workspace_id = ${effectiveWid} AND pin_id = ${pinId};`;
    await tx`DELETE FROM competitor_seed_pins WHERE workspace_id = ${effectiveWid} AND pin_id = ${pinId};`;

    if (isSoleOwner) {
      await tx`DELETE FROM universal_master_pins WHERE pin_id = ${pinId};`;
      await tx`DELETE FROM pins_daily_metrics WHERE pin_id = ${pinId};`;
      await tx`DELETE FROM keyword_serp_positions WHERE pin_id = ${pinId};`;
      await tx`DELETE FROM keyword_serp_daily_history WHERE pin_id = ${pinId};`;
      await tx`DELETE FROM keyword_serp_promoted_pins WHERE pin_id = ${pinId};`;
      await tx`DELETE FROM keyword_ignored_pins WHERE pin_id = ${pinId};`;
      await tx`DELETE FROM campaign_dismissed_pins WHERE pin_id = ${pinId};`;
      await tx`DELETE FROM competitor_board_pins WHERE pin_id = ${pinId};`;
      await tx`DELETE FROM candidate_graph_nodes WHERE candidate_pin_id = ${pinId} OR seed_pin_id = ${pinId};`;
      await tx`DELETE FROM cluster_seeds WHERE pin_id = ${pinId};`;
    }

    const removedCompIds = (Array.isArray(unlinkedCreators) ? unlinkedCreators : [])
      .map((r) => Number(r?.competitor_id))
      .filter((n) => Number.isInteger(n) && n > 0);
    if (removedCompIds.length > 0) {
      reapedCreators = await reapOrphanedCreatorsAfterUnlink(tx, removedCompIds, effectiveWid);
    }
  });
  return { isSoleOwner, reaped_creators: reapedCreators };
}
