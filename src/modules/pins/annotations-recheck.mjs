/**
 * src/modules/pins/annotations-recheck.mjs
 *
 * Pure Zero-Cookie `PinResource` Vision Tag / Annotation Re-Check Service (`< 160 LOC`).
 * - Executes strictly `ZONE_ZERO_COOKIE` `fetchPinFromPinResource` (`0` SSR HTML fallback).
 * - Stamps `deep_dna_checked_at` / `empty_annotation_retried_at` ONLY on a valid `PinResource` response.
 * - Updates `universal_master_pins` ONLY — strictly `0` writes to `pins_daily_metrics` so clicking
 *   before today's Pidgets cron NEVER inserts a blank `NULL`-metric snapshot row.
 */

import { jsonbParam, runInTx } from '../../db/client.mjs';
import { buildCanonicalTombstoneMetadata } from '../../lib/live-pin-sql.mjs';
import { fetchPinFromPinResource } from '../../core/pinterest/index.mjs';
import { MAX_VISUAL_ANNOTATION_TAGS, sanitizeVisualAnnotations } from '../../domain/pin-intelligence.mjs';
import { buildStage1DeepDnaMetaPatch } from '../workspaces/settings-helpers.mjs';
import { invalidateWorkspaceCaches } from '../../lib/cache-registry.mjs';
import { displaceTombstonedSerpPositionsTx } from './catalog-hydration.mjs';

function extractCleanLinkedAnnotations(pin) {
  const rawLinked = Array.isArray(pin?.annotations_with_links) && pin.annotations_with_links.length > 0
    ? pin.annotations_with_links
    : (Array.isArray(pin?.annotations) ? pin.annotations.filter((a) => a && typeof a === 'object' && (a.url || a.idea_id)) : []);
  return rawLinked
    .map((a) => ({
      name: typeof a?.name === 'string' ? a.name.trim() : '',
      idea_id: a?.idea_id ? String(a.idea_id).trim() : null,
      url: typeof a?.url === 'string' && a.url.trim() ? a.url.trim() : null
    }))
    .filter((a) => a.name.length >= 2 && !/^\[object\s+object\]$/i.test(a.name))
    .slice(0, MAX_VISUAL_ANNOTATION_TAGS);
}

function extractCleanVisualAnnotations(pin) {
  const primary = (pin?.has_linked_annotations && Array.isArray(pin?.annotations) && pin.annotations.length > 0)
    ? pin.annotations
    : (Array.isArray(pin?.visual_annotations) && pin.visual_annotations.length > 0
      ? pin.visual_annotations
      : pin?.annotations);
  const mapped = sanitizeVisualAnnotations(primary, { maxItems: MAX_VISUAL_ANNOTATION_TAGS });
  return mapped.length > 0
    ? mapped
    : sanitizeVisualAnnotations(pin?.visual_style_tags, { maxItems: MAX_VISUAL_ANNOTATION_TAGS });
}

/**
 * Pure Zero-Cookie `PinResource` Vision Tag Re-Check (`0` SSR fallback, `0` `pins_daily_metrics` writes).
 */
export async function recheckPinAnnotationsZeroCookie({
  sql,
  pinId,
  workspaceId = 1,
  fetchPinResourceFn = fetchPinFromPinResource
} = {}) {
  const cleanPinId = String(pinId || '').trim();
  if (!/^\d{10,30}$/.test(cleanPinId)) {
    return { ok: false, status: 400, error: 'Numeric pin ID (10-30 digits) is required for PinResource annotation re-check.' };
  }
  if (typeof sql !== 'function') {
    return { ok: false, status: 503, error: 'Database connection is required for PinResource annotation re-check.' };
  }

  let envRes;
  try {
    envRes = await fetchPinResourceFn(cleanPinId, { returnEnvelope: true });
  } catch (err) {
    const isRateLimited = Number(err?.status) === 429 || err?.code === 'CIRCUIT_BREAKER_OPEN';
    return {
      ok: false,
      status: isRateLimited ? 429 : 502,
      rate_limited: isRateLimited,
      ...(isRateLimited ? { retry_after: Math.max(1, Number(err?.remainingSeconds ?? err?.retryAfter ?? err?.retry_after) || 60) } : {}),
      error: err?.message || 'Zero-cookie PinResource request failed.'
    };
  }

  if (envRes?.rate_limited || Number(envRes?.status) === 429) {
    return {
      ok: false,
      status: 429,
      rate_limited: true,
      retry_after: Math.max(1, Number(envRes?.retryAfter ?? envRes?.retry_after) || 60),
      error: envRes?.error || 'Pinterest PinResource rate limited (HTTP 429).'
    };
  }

  const envRawStatus = Number(envRes?.status ?? 0);
  if (envRes?.is_transient_error === true || envRawStatus >= 500) {
    return {
      ok: false,
      status: envRawStatus >= 500 ? envRawStatus : 502,
      rate_limited: false,
      error: envRes?.error || 'Transient Pinterest PinResource upstream error.'
    };
  }

  if (!envRes?.ok || !envRes.pin) {
    const rawStatus = Number(envRes?.status ?? 0);
    const isTransient = Boolean(envRes?.is_transient_error === true || rawStatus >= 500);
    const isConfirmed404 = Boolean(
      !isTransient &&
      !envRes?.rate_limited &&
      rawStatus !== 429 &&
      (envRes?.confirmed_deleted === true || rawStatus === 404 || rawStatus === 410)
    );
    const status = isConfirmed404
      ? (rawStatus === 410 ? 410 : 404)
      : (rawStatus >= 400 ? rawStatus : 502);
    const deletedStatus = status === 410 ? 'deleted_410' : 'archived_404';
    if (isConfirmed404 && typeof sql === 'function') {
      const wid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : 1;
      const deletedPatch = buildCanonicalTombstoneMetadata({}, new Date().toISOString(), { deletedStatus });
      await runInTx(sql, async (tx) => {
        await tx`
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
              || ${jsonbParam(tx, deletedPatch)}
              || jsonb_build_object(
                   'deleted_at',
                   COALESCE(
                     CASE WHEN jsonb_typeof(metadata) = 'object' THEN NULLIF(BTRIM(metadata->>'deleted_at'), '') ELSE NULL END,
                     to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                   )
                 ),
            last_scraped_at = NOW(),
            updated_at = NOW()
          WHERE pin_id = ${cleanPinId};
        `;
        await displaceTombstonedSerpPositionsTx(tx, [cleanPinId]);
      });
      invalidateWorkspaceCaches(wid, { pinId: cleanPinId });
    }
    return {
      ok: false,
      status,
      rate_limited: false,
      ...(isConfirmed404 ? { confirmed_deleted: true, is_deleted: true, deleted_status: deletedStatus } : {}),
      error: envRes?.error || 'PinResource did not return a valid pin payload.'
    };
  }

  const livePin = envRes.pin;
  const freshAnnotations = extractCleanVisualAnnotations(livePin);
  const freshLinked = extractCleanLinkedAnnotations(livePin);
  const nowIso = new Date().toISOString();

  const existingRows = await sql`
    SELECT visual_annotations, COALESCE(metadata, '{}'::jsonb) AS metadata
    FROM universal_master_pins
    WHERE pin_id = ${cleanPinId}
    LIMIT 1;
  `;
  const existing = Array.isArray(existingRows) ? (existingRows[0] || null) : null;
  const existingMeta = (existing?.metadata && typeof existing.metadata === 'object' && !Array.isArray(existing.metadata))
    ? existing.metadata
    : {};
  const existingAnns = Array.isArray(existing?.visual_annotations) ? existing.visual_annotations : [];

  const stage1Patch = buildStage1DeepDnaMetaPatch({
    pinResourceChecked: true,
    hadAnnotations: freshAnnotations.length > 0 || existingAnns.length > 0,
    prevDeepDnaCheckedAt: existingMeta.deep_dna_checked_at || null,
    prevEmptyAnnotationRetriedAt: existingMeta.empty_annotation_retried_at || null,
    nowIso
  });

  const metaPatch = {
    ...stage1Patch,
    ...(freshAnnotations.length > 0 ? { visual_annotations: freshAnnotations } : {}),
    ...(freshLinked.length > 0 ? { annotations_with_links: freshLinked } : {})
  };

  // Targeted UPDATE on `universal_master_pins` ONLY — strictly 0 writes to `pins_daily_metrics`
  if (existing) {
    await sql`
      UPDATE universal_master_pins
      SET
        visual_annotations = CASE
          WHEN jsonb_array_length(${jsonbParam(sql, freshAnnotations)}) > 0
            THEN ${jsonbParam(sql, freshAnnotations)}
          ELSE universal_master_pins.visual_annotations
        END,
        metadata = (
          CASE WHEN jsonb_typeof(universal_master_pins.metadata) = 'object'
            THEN universal_master_pins.metadata
            ELSE '{}'::jsonb
          END
        ) || ${jsonbParam(sql, metaPatch)},
        updated_at = NOW()
      WHERE pin_id = ${cleanPinId};
    `;
  }

  const wid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : 1;
  invalidateWorkspaceCaches(wid, { pinId: cleanPinId });

  const finalAnnotations = freshAnnotations.length > 0 ? freshAnnotations : existingAnns;
  return {
    ok: true,
    pin_id: cleanPinId,
    source: 'pin_resource_zero_cookie',
    checked_at: stage1Patch.deep_dna_checked_at || nowIso,
    empty_annotation_retried_at: stage1Patch.empty_annotation_retried_at || null,
    visual_annotations: finalAnnotations,
    annotations_with_links: freshLinked,
    annotations_count: finalAnnotations.length,
    found_new_annotations: freshAnnotations.length > 0
  };
}
