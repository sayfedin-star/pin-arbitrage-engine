/**
 * src/routes/pins-helpers.mjs
 *
 * Shared cache invalidation, live pin resolution (PinResource-primary with SSR fallback),
 * and atomic workspace-scoped pin deletion helpers for `src/routes/pins.mjs`.
 */

import { runInTx } from '../db/client.mjs';
import {
  fetchPinFromPinterest,
  fetchPinFromPinResource,
  fetchPinsBatchFromPidgets
} from '../core/pinterest/index.mjs';
import { invalidateFolderCache, invalidateGlobalPulseCache } from '../lib/cache-registry.mjs';
import { assertPinSoleOwnerForDestructiveOp } from '../modules/workspaces/pin-admission-sql.mjs';
import { reapOrphanedCreatorsAfterUnlink } from '../modules/workspaces/entity-lifecycle.mjs';
import { invalidateWorkspaceEdgeCache } from '../http/security-and-response.mjs';

const STRUCTURAL_MERGE_KEYS = [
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

export async function invalidatePinMutationCaches(_targetPinId, effectiveWid, extraPrefixes = []) {
  if (extraPrefixes.length > 0) {
    await invalidateWorkspaceEdgeCache(effectiveWid, ...extraPrefixes);
  }
  invalidateFolderCache(null, effectiveWid);
  await invalidateGlobalPulseCache(effectiveWid).catch(() => {});
}

/**
 * Fetches live telemetry for `POST /api/pins/:pin_id/sync`.
 * Supports `{ mode: 'pidgets' }` (zero-cookie Pidgets repin hydration) or default full sync
 * (PinResource/get primary with SSR HTML fallback).
 */
export async function resolveLivePinForSync(pinId, { mode = 'full' } = {}) {
  const cleanMode = String(mode || 'full').trim().toLowerCase();
  if (cleanMode === 'pidgets') {
    if (!/^\d{10,30}$/.test(pinId)) {
      return { ok: false, status: 400, error: 'Numeric pin ID is required for Pidgets sync.' };
    }
    try {
      const pidgetsMap = await fetchPinsBatchFromPidgets([pinId]);
      const pPin = pidgetsMap instanceof Map ? pidgetsMap.get(pinId) : null;
      if (!pPin || pPin.is_missing || pPin.is_transient_error) {
        return {
          ok: false,
          status: pPin?.is_missing ? 404 : 502,
          rate_limited: Boolean(pPin?.rate_limited || pPin?.status === 429),
          error: pPin?.is_missing
            ? 'Pin not returned by Pinterest Pidgets API.'
            : 'Failed to fetch repin telemetry from Pinterest Pidgets API.'
        };
      }
      return {
        ok: true,
        mode: 'pidgets',
        pin: {
          ...pPin,
          _repin_source: 'pidgets',
          _has_explicit_saves: pPin.has_explicit_saves === true,
          _has_explicit_repins: pPin.repin_count !== null && pPin.repin_count !== undefined,
          has_explicit_repins: pPin.repin_count !== null && pPin.repin_count !== undefined
        }
      };
    } catch (pidgetsErr) {
      return {
        ok: false,
        status: 502,
        rate_limited: Number(pidgetsErr?.status) === 429 || pidgetsErr?.code === 'CIRCUIT_BREAKER_OPEN',
        error: pidgetsErr?.message || 'Pidgets sync error.'
      };
    }
  }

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
    return { ok: true, pin: resourcePin };
  }

  const pinResult = await fetchPinFromPinterest(pinId);
  if (pinResult?.ok && pinResult.pin) {
    const resolvedPin = pinResult.pin;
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
      for (const key of STRUCTURAL_MERGE_KEYS) {
        if (
          (resolvedPin[key] === undefined || resolvedPin[key] === null || resolvedPin[key] === '' || resolvedPin[key] === false || resolvedPin[key] === 'UNKNOWN') &&
          resourcePin[key] !== undefined && resourcePin[key] !== null && resourcePin[key] !== ''
        ) {
          resolvedPin[key] = resourcePin[key];
        }
      }
    }
    return { ok: true, pin: resolvedPin };
  }

  if (resourcePin) {
    return { ok: true, pin: resourcePin };
  }

  return {
    ok: false,
    error: pinResult?.error || 'Failed to fetch live telemetry from Pinterest. Pin may be private or rate limited.'
  };
}

/**
 * Acquires a `FOR UPDATE` row lock on `universal_master_pins`, enforces workspace ownership,
 * unlinks all caller-workspace membership rows (including `workspace_newborn_pins` and
 * `workspace_creator_tracked_pins`), and purges global pin records only when the caller is sole owner.
 */
export async function deletePinAtomicallyInWorkspace(sql, pinId, effectiveWid) {
  let isSoleOwner = false;
  let reapedCreators = [];
  await runInTx(sql, async (tx) => {
    const ownership = await assertPinSoleOwnerForDestructiveOp(tx, pinId, effectiveWid);
    isSoleOwner = ownership.isSoleOwner;

    await tx`DELETE FROM campaign_tracked_pins WHERE pin_id = ${pinId} AND workspace_id = ${effectiveWid};`;
    await tx`DELETE FROM campaign_pin_graph_seeds WHERE seed_pin_id = ${pinId} AND workspace_id = ${effectiveWid};`;
    await tx`DELETE FROM workspace_watchlist WHERE workspace_id = ${effectiveWid} AND entity_type = 'pin' AND LOWER(entity_key) = LOWER(${pinId});`;
    await tx`DELETE FROM newborn_run_candidates WHERE workspace_id = ${effectiveWid} AND pin_id = ${pinId};`;
    await tx`DELETE FROM workspace_newborn_pins WHERE workspace_id = ${effectiveWid} AND pin_id = ${pinId};`;
    const unlinkedCreators = await tx`
      DELETE FROM workspace_creator_tracked_pins
      WHERE workspace_id = ${effectiveWid} AND pin_id = ${pinId}
      RETURNING competitor_id;
    `;
    await tx`DELETE FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${effectiveWid} AND kip.pin_id = ${pinId};`;
    await tx`DELETE FROM keyword_serp_positions WHERE workspace_id = ${effectiveWid} AND pin_id = ${pinId};`;
    await tx`DELETE FROM keyword_serp_promoted_pins WHERE workspace_id = ${effectiveWid} AND pin_id = ${pinId};`;
    await tx`DELETE FROM pin_visual_search_cache WHERE workspace_id = ${effectiveWid} AND pin_id = ${pinId};`;
    await tx`DELETE FROM competitor_seed_pins WHERE workspace_id = ${effectiveWid} AND pin_id = ${pinId};`;

    if (isSoleOwner) {
      await tx`DELETE FROM universal_master_pins WHERE pin_id = ${pinId};`;
      await tx`DELETE FROM pins_daily_metrics WHERE pin_id = ${pinId};`;
      await tx`DELETE FROM keyword_serp_positions WHERE pin_id = ${pinId};`;
      await tx`DELETE FROM keyword_serp_promoted_pins WHERE pin_id = ${pinId};`;
      await tx`DELETE FROM competitor_board_pins WHERE pin_id = ${pinId};`;
      await tx`DELETE FROM candidate_graph_nodes WHERE candidate_pin_id = ${pinId} OR seed_pin_id = ${pinId};`;
      await tx`DELETE FROM cluster_seeds WHERE pin_id = ${pinId};`;
      await tx`DELETE FROM pin_visual_search_cache WHERE pin_id = ${pinId};`;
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
