/**
 * src/modules/creators/creator-fast-refresh.mjs
 *
 * Layer 2 helper for 50-pin Pidgets-first fast metric refresh + selective PinResource fallback.
 */

import {
  fetchPinFromPinResource,
  fetchPinsBatchFromPidgets,
  sleep,
  randomJitterMs
} from '../../core/pinterest/index.mjs';
import { ingestPinsBatch as repoIngestPinsBatch } from '../pins/repository.mjs';
import {
  liveMasterPinPredicateSql,
  isPinTombstoned,
  buildCanonicalTombstoneMetadata
} from '../../lib/live-pin-sql.mjs';
import { normalizePinterestUsername } from '../../domain/normalizers.mjs';
import { MAX_VISUAL_ANNOTATION_TAGS, sanitizeVisualAnnotations } from '../../domain/pin-intelligence.mjs';
import {
  isStage1AnnotationCheckSatisfied,
  buildStage1DeepDnaMetaPatch,
  normalizeEmptyAnnotationRetryEnabled,
  normalizeEmptyAnnotationRetryDays
} from '../workspaces/settings-helpers.mjs';
import { resolveLocalCompetitorId } from './competitors-crud.mjs';

/**
 * Fast Refresh: refreshes live metrics via 50-pin Pidgets batches + selective PinResource fallback.
 */
export async function fastRefreshCompetitorArchivedPins(sql, competitorIdOrUsername, options = {}) {
  const numericId = await resolveLocalCompetitorId(sql, competitorIdOrUsername, { throwOnError: true });
  let cleanUsername = null;
  if (numericId) {
    const [comp] = await sql`SELECT username FROM competitor_profiles WHERE id = ${numericId};`;
    cleanUsername = comp ? comp.username : null;
  } else {
    cleanUsername = normalizePinterestUsername(competitorIdOrUsername);
  }

  if (!cleanUsername) {
    return { ok: false, error: 'Valid competitor ID or username is required.' };
  }

  const normUser = cleanUsername.toLowerCase();
  const pinsToRefresh = await sql`
    SELECT
      ump.pin_id,
      ump.title,
      ump.save_count AS saves,
      ump.repin_count AS repins,
      ump.comment_count AS comments,
      ump.created_at_pinterest,
      ump.is_hydrated,
      ump.metadata,
      (ump.visual_annotations IS NOT NULL AND jsonb_array_length(COALESCE(ump.visual_annotations, '[]'::jsonb)) > 0) AS has_annotations
    FROM universal_master_pins ump
    WHERE LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = ${normUser}
      AND ${liveMasterPinPredicateSql(sql, 'ump', { hasVelocityColumn: true })}
    ORDER BY ump.save_count DESC NULLS LAST;
  `;

  if (pinsToRefresh.length === 0) {
    return { ok: true, refreshed_count: 0, total_archived: 0, message: 'No archived pins found for this account.' };
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const emptyAnnotationRetryEnabled = normalizeEmptyAnnotationRetryEnabled(options.emptyAnnotationRetryEnabled, true);
  const emptyAnnotationRetryDays = normalizeEmptyAnnotationRetryDays(options.emptyAnnotationRetryDays, 7);

  let refreshedCount = 0;
  let pidgetsHits = 0;
  let pinResourceFallbacks = 0;
  const results = [];
  const pinsToPersist = [];
  const requestedLimit = Number(options.limit);
  const clampedLimit = Number.isFinite(requestedLimit) && requestedLimit > 0 ? Math.min(requestedLimit, 500) : 200;
  const targetPins = pinsToRefresh.slice(0, Math.min(pinsToRefresh.length, clampedLimit));

  const batchPidgetsFn = typeof options.fetchPinsBatchFromPidgets === 'function'
    ? options.fetchPinsBatchFromPidgets
    : fetchPinsBatchFromPidgets;
  const pinResourceFn = typeof options.fetchPinFromPinResource === 'function'
    ? options.fetchPinFromPinResource
    : fetchPinFromPinResource;

  let pidgetsMap = new Map();
  try {
    const batchRes = await batchPidgetsFn(targetPins.map((p) => p.pin_id));
    if (batchRes instanceof Map) pidgetsMap = batchRes;
  } catch (_) {}

  for (let i = 0; i < targetPins.length; i++) {
    const pin = targetPins[i];
    const pid = String(pin.pin_id);
    const pidgetsPin = pidgetsMap.get(pid);
    const pidgetsSaves = pidgetsPin ? (pidgetsPin.saves ?? pidgetsPin.save_count) : null;
    const hasPidgetsMetrics = Boolean(
      pidgetsPin &&
      !pidgetsPin.is_missing &&
      !pidgetsPin.is_transient_error &&
      pidgetsPin.has_explicit_saves &&
      pidgetsSaves != null &&
      Number.isFinite(Number(pidgetsSaves)) &&
      Number(pidgetsSaves) >= 0
    );
    const meta = pin.metadata && typeof pin.metadata === 'object' ? pin.metadata : {};
    const stage1Satisfied = isStage1AnnotationCheckSatisfied({
      hasAnnotations: pin.has_annotations === true,
      metadata: meta,
      retryEnabled: emptyAnnotationRetryEnabled,
      retryDays: emptyAnnotationRetryDays,
      nowMs
    });
    const needsDeepFields = Boolean(
      options.requireDeepFields === true ||
      !pin.created_at_pinterest ||
      !stage1Satisfied
    );

    let live = null;
    let usedFallback = false;
    let stampedDeepCheck = false;
    let liveResourceAnns = [];
    let confirmedDeleted = false;
    try {
      if (hasPidgetsMetrics && !needsDeepFields) {
        live = pidgetsPin;
        pidgetsHits++;
      } else {
        usedFallback = true;
        pinResourceFallbacks++;
        let deletedHttpStatus = 0;
        const rawResource = await pinResourceFn(pid, { returnEnvelope: true });
        if (rawResource && typeof rawResource === 'object') {
          if ('ok' in rawResource) {
            const st = Number(rawResource.status || 0);
            if (rawResource.rate_limited === true || st === 429) {
              const rateErr = new Error(rawResource.error || 'Pinterest rate limit reached (HTTP 429).');
              rateErr.status = 429;
              throw rateErr;
            }
            if (rawResource.ok === false && (rawResource.confirmed_deleted === true || st === 404 || st === 410 || isPinTombstoned(rawResource))) {
              confirmedDeleted = true;
              deletedHttpStatus = st;
            } else if (rawResource.ok === true && rawResource.pin && typeof rawResource.pin === 'object') {
              live = rawResource.pin;
              stampedDeepCheck = true;
            }
          } else {
            const st = Number(rawResource.status || 0);
            if (isPinTombstoned(rawResource) || rawResource.confirmed_deleted === true || st === 404 || st === 410) {
              confirmedDeleted = true;
              deletedHttpStatus = st;
            } else {
              live = rawResource;
              stampedDeepCheck = true;
            }
          }
        }
        if (confirmedDeleted) {
          const tombMeta = buildCanonicalTombstoneMetadata(
            meta,
            nowIso,
            { deletedStatus: deletedHttpStatus === 410 ? 'deleted_410' : null }
          );
          pinsToPersist.push({
            pin_id: pid,
            competitor_id: numericId || null,
            creator_username: normUser,
            save_count: null,
            repin_count: null,
            is_hydrated: Boolean(pin.is_hydrated),
            is_deleted: true,
            deleted_status: tombMeta.deleted_status,
            was_live_scraped: false,
            metadata: tombMeta
          });
          continue;
        }
        if (live) {
          liveResourceAnns = sanitizeVisualAnnotations(
            live.visual_annotations ?? live.annotations ?? live.tags,
            { maxItems: MAX_VISUAL_ANNOTATION_TAGS }
          );
        }
        const liveSaves = live?.saves ?? live?.save_count;
        const liveHasValidSaves = Boolean(live && liveSaves != null && Number.isFinite(Number(liveSaves)) && Number(liveSaves) >= 0);
        if (!liveHasValidSaves && hasPidgetsMetrics) {
          live = pidgetsPin;
        } else if (live && pidgetsPin && (live.repins == null && live.repin_count == null) && (pidgetsPin.repins != null || pidgetsPin.repin_count != null)) {
          const pRep = Number(pidgetsPin.repins ?? pidgetsPin.repin_count);
          if (Number.isFinite(pRep)) {
            live = { ...live, repins: pRep, repin_count: pRep, has_explicit_repins: true, _repin_source: 'pidgets' };
          }
        }
      }

      const finalSaves = live?.saves ?? live?.save_count;
      const rawFinalRepins = live?.repins ?? live?.repin_count;
      const finalRepins = (rawFinalRepins !== null && rawFinalRepins !== undefined && rawFinalRepins !== '' && Number.isFinite(Number(rawFinalRepins)))
        ? Number(rawFinalRepins)
        : null;
      if (live && finalSaves != null && Number.isFinite(Number(finalSaves)) && Number(finalSaves) >= 0) {
        const finalAnns = liveResourceAnns.length > 0
          ? liveResourceAnns
          : sanitizeVisualAnnotations(live.visual_annotations ?? live.annotations ?? live.tags, { maxItems: MAX_VISUAL_ANNOTATION_TAGS });
        const stage1Patch = buildStage1DeepDnaMetaPatch({
          pinResourceChecked: stampedDeepCheck,
          hadAnnotations: pin.has_annotations === true || finalAnns.length > 0,
          prevDeepDnaCheckedAt: meta.deep_dna_checked_at || null,
          prevEmptyAnnotationRetriedAt: meta.empty_annotation_retried_at || null,
          nowIso
        });
        const mergedMeta = {
          ...meta,
          ...(live.metadata && typeof live.metadata === 'object' ? live.metadata : {}),
          ...stage1Patch
        };
        pinsToPersist.push({
          ...live,
          pin_id: pid,
          competitor_id: numericId || null,
          creator_username: live.creator_username || normUser,
          ...(finalAnns.length > 0 ? { visual_annotations: finalAnns } : {}),
          created_at_pinterest: live.created_at_pinterest || live.created_at || pin.created_at_pinterest || null,
          save_count: Number(finalSaves),
          has_explicit_saves: true,
          is_hydrated: true,
          was_live_scraped: true,
          metadata: mergedMeta
        });
        refreshedCount++;
        results.push({ pin_id: pid, saves: Number(finalSaves), repins: finalRepins });
      }
    } catch (err) {
      const status = Number(err?.status || err?.statusCode || 0);
      if (status === 429 || /\b429\b|rate.?limit/i.test(String(err?.message || ''))) {
        if (pinsToPersist.length > 0) {
          await repoIngestPinsBatch(sql, pinsToPersist, {
            pillar: 'creator_hub',
            creator_username: normUser,
            ...(numericId ? { competitor_id: numericId } : {})
          });
        }
        return {
          ok: false,
          rate_limited: true,
          error: 'Pinterest rate limit reached (HTTP 429) during fast refresh.',
          refreshed_count: refreshedCount,
          total_archived: pinsToRefresh.length,
          pidgets_hits: pidgetsHits,
          fallback_count: pinResourceFallbacks,
          pins: results
        };
      }
    }

    if (usedFallback && i < targetPins.length - 1) {
      await sleep(randomJitterMs(150, 300));
    }
  }

  if (pinsToPersist.length > 0) {
    await repoIngestPinsBatch(sql, pinsToPersist, {
      pillar: 'creator_hub',
      creator_username: normUser,
      ...(numericId ? { competitor_id: numericId } : {})
    });
  }

  return {
    ok: true,
    refreshed_count: refreshedCount,
    total_archived: pinsToRefresh.length,
    pidgets_hits: pidgetsHits,
    fallback_count: pinResourceFallbacks,
    pins: results
  };
}
