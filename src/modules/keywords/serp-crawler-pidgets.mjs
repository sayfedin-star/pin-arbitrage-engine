/**
 * src/modules/keywords/serp-crawler-pidgets.mjs
 *
 * Layer L4b leaf for SERP velocity helpers and Stage-1/Stage-2 Pidgets 50x pre-enrichment
 * + `enrichSerpPinsDeepDna` orchestration (`<= 210 NL`).
 * Applies canonical `evaluateLivePinMetricAcceptance` guard before accepting live counts.
 */

import { parseStrictFiniteNumber as toFiniteNumOrNull } from '../../lib/validators.mjs';
import {
  isPinTombstoned,
  buildCanonicalTombstoneMetadata
} from '../../lib/live-pin-sql.mjs';
import { fetchPinsBatchFromPidgets } from '../../core/pinterest/index.mjs';
import { extractDomainOfficialUser } from '../../domain/verified-domain-ownership.mjs';
import { isSyntheticPinTitle } from './folders-crossover-helpers.mjs';
import { calculateDailyVelocity } from '../../lib/math-scoring.mjs';
import {
  isRepinHydrationJump,
  evaluateLivePinMetricAcceptance
} from '../../lib/math-hydration.mjs';
import {
  MAX_VISUAL_ANNOTATION_TAGS,
  sanitizeVisualAnnotations
} from '../../domain/pin-intelligence-titles.mjs';
import { enrichSerpPinsDeepDna } from './serp-crawler-deep-dna.mjs';
import { isStage1AnnotationCheckSatisfied } from '../workspaces/settings-helpers.mjs';

export function classifyVelocityTier(vel) {
  if (vel >= 50) return 'explosive';
  if (vel >= 10) return 'trending';
  if (vel > 0) return 'steady';
  return 'stagnant';
}

export function toUtcDateStr(val) {
  if (val instanceof Date) return Number.isNaN(val.getTime()) ? null : val.toISOString().slice(0, 10);
  return val ? String(val).slice(0, 10) : null;
}

export function toNonNegFinite(v) {
  const n = toFiniteNumOrNull(v);
  return n !== null ? Math.max(0, n) : null;
}

function computeUtcDayGap(currentDate, baselineDateStr) {
  if (!baselineDateStr) return 1;
  const curStr = currentDate.toISOString().slice(0, 10);
  return Math.max(1, Math.round((new Date(`${curStr}T00:00:00Z`).getTime() - new Date(`${baselineDateStr}T00:00:00Z`).getTime()) / 86_400_000));
}

export function computeRepinDelta24h({ currentSaves, currentRepins, prevSaves, baselineRepins, prevIsHydrated, baselineDateStr, createdAt, currentDate, checkHydrationJump = true }) {
  if (currentRepins === null || currentRepins === undefined || baselineRepins === null || baselineRepins === undefined) return null;
  const elapsedDays = computeUtcDayGap(currentDate, baselineDateStr);
  const jump = checkHydrationJump && isRepinHydrationJump(
    { save_count: prevSaves, repin_count: baselineRepins, is_hydrated: prevIsHydrated },
    { save_count: currentSaves, repin_count: currentRepins },
    { prevIsHydrated, elapsedDays, pinCreatedAt: createdAt || null, currentDate }
  );
  return jump ? 0 : Math.round(Math.max(0, currentRepins - baselineRepins) / elapsedDays);
}

function pickMaxNonNeg(values) {
  let maxVal = null;
  for (const v of values) {
    const n = toNonNegFinite(v);
    if (n !== null && (maxVal === null || n > maxVal)) maxVal = n;
  }
  return maxVal;
}

function recomputeVelocityAfterEnrich(p, baselineMap, baselineSnapshotDate, isDeep = false) {
  const baseEntry = baselineMap?.get?.(p.pin_id);
  if (baseEntry === undefined || baseEntry === null || baseEntry.saves == null) return;
  const nowDate = new Date();
  const baseSavesNum = Number(baseEntry.saves);
  const baseDateRaw = (typeof baseEntry === 'object' && baseEntry.date) ? new Date(baseEntry.date) : baselineSnapshotDate;
  const baseRepinsNum = (baseEntry && typeof baseEntry === 'object' && baseEntry.repins != null)
    ? Number(baseEntry.repins)
    : Number(p.metadata?.baseline_repins || 0);
  const newVel = calculateDailyVelocity({
    currentSaves: p.save_count, baselineSaves: baseSavesNum, prevIsHydrated: Boolean(baseEntry.is_hydrated),
    currentRepins: p.repin_count, baselineRepins: baseRepinsNum, repinCount: p.repin_count,
    currentDate: nowDate, baselineDate: baseDateRaw,
    createdAt: p.created_at_pinterest || null, pinCreatedAt: p.created_at_pinterest || null, maxCap: 25000
  });
  p.daily_save_velocity = newVel;
  const computedRepinDelta = computeRepinDelta24h({
    currentSaves: p.save_count, currentRepins: p.repin_count, prevSaves: baseSavesNum,
    baselineRepins: baseRepinsNum, prevIsHydrated: Boolean(baseEntry.is_hydrated),
    baselineDateStr: toUtcDateStr(baseDateRaw), createdAt: p.created_at_pinterest || null, currentDate: nowDate
  });
  if (computedRepinDelta !== null) {
    p.delta_repins_24h = computedRepinDelta;
    p.daily_repin_velocity = computedRepinDelta;
  }
  if (p.metadata) {
    p.metadata.prev_save_count = (isDeep && newVel === 0 && (baseSavesNum === 0 || Math.abs(baseSavesNum - Number(p.repin_count || 0)) <= Math.max(50, Number(p.repin_count || 0) * 0.03)))
      ? p.save_count
      : baseSavesNum;
    p.metadata.velocity_tier = classifyVelocityTier(newVel);
  }
}

export async function enrichSerpPinsWithPidgetsAndHybrid({
  preparedPins, baselineMap, baselineSnapshotDate, masterCacheMap,
  skipTopEnrich = false, emptyAnnotationRetryEnabled = true, emptyAnnotationRetryDays = 7,
  fetchPinsBatchFromPidgetsFn = fetchPinsBatchFromPidgets,
  fetchPinHybridFn = null
}) {
  if (!Array.isArray(preparedPins) || preparedPins.length === 0) return;
  const nowMs = Date.now();
  const isStage1CompleteInCache = (pid) => {
    const cached = masterCacheMap?.get?.(String(pid));
    if (!cached || !cached.created_at_pinterest || !cached.is_hydrated) return false;
    const hasAnns = sanitizeVisualAnnotations(cached.visual_annotations, { maxItems: MAX_VISUAL_ANNOTATION_TAGS }).length > 0;
    return isStage1AnnotationCheckSatisfied(cached, {
      hasAnnotations: hasAnns, enabled: emptyAnnotationRetryEnabled, retryDays: emptyAnnotationRetryDays, nowMs
    });
  };

  for (const p of preparedPins) {
    if (!p?.pin_id) continue;
    const cached = masterCacheMap?.get?.(String(p.pin_id));
    if (!isPinTombstoned(cached)) continue;
    const tombMeta = buildCanonicalTombstoneMetadata(
      p.metadata,
      cached?.metadata?.deleted_at || p.metadata?.deleted_at || new Date().toISOString(),
      { deletedStatus: cached?.metadata?.deleted_status || cached?.deleted_status || cached?.metadata?.status || cached?.status || null }
    );
    Object.assign(p, {
      is_deleted: true, deleted_status: tombMeta.deleted_status, was_live_scraped: false, is_hydrated: false,
      save_count: null, repin_count: null, has_explicit_saves: false,
      daily_save_velocity: null, daily_repin_velocity: null, delta_repins_24h: null, metadata: tombMeta
    });
  }

  const targetPins = preparedPins.filter((p) => {
    if (!p?.pin_id || isPinTombstoned(p)) return false;
    if (isPinTombstoned(masterCacheMap?.get?.(String(p.pin_id)))) return false;
    return skipTopEnrich ? !isStage1CompleteInCache(p.pin_id) : true;
  });
  if (targetPins.length === 0) return;

  const preparedPinById = new Map(targetPins.filter((p) => p?.pin_id).map((p) => [String(p.pin_id), p]));

  if (typeof fetchPinsBatchFromPidgetsFn === 'function') {
    const allPinIds = targetPins.map((p) => p.pin_id).filter(Boolean);
    try {
      const pidgetsMap = await fetchPinsBatchFromPidgetsFn(allPinIds);
      if (pidgetsMap) {
        for (const rawPid of allPinIds) {
          const pidStr = String(rawPid);
          const p = preparedPinById.get(pidStr);
          const pData = pidgetsMap.get(pidStr);
          if (!p || !pData || pData.is_missing || pData.is_transient_error) continue;

          const cached = masterCacheMap?.get?.(pidStr);
          const baseEntry = baselineMap?.get?.(pidStr);
          const baseSaves = (baseEntry && typeof baseEntry === 'object') ? baseEntry.saves : baseEntry;
          const baseRepins = (baseEntry && typeof baseEntry === 'object') ? baseEntry.repins : null;
          const prevSaves = pickMaxNonNeg([p.save_count, cached?.save_count, baseSaves]);
          const prevRepins = pickMaxNonNeg([p.repin_count, cached?.repin_count, baseRepins]);
          const acceptance = evaluateLivePinMetricAcceptance(pData, { prevSaves, prevRepins });

          if (acceptance.acceptedSaves) {
            p.save_count = acceptance.saveCount;
            p.has_explicit_saves = true;
            p.was_live_scraped = true;
          }
          if (acceptance.acceptedRepins) {
            p.repin_count = acceptance.repinCount;
            p.has_explicit_repins = true;
          }
          if (pData.title && !isSyntheticPinTitle(pData.title) && (!p.title || isSyntheticPinTitle(p.title))) p.title = pData.title;
          if (pData.image_hd_url) {
            p.image_hd_url = pData.image_hd_url;
            if (p.metadata) p.metadata.image_hd_url = pData.image_hd_url;
          }
          if (pData.pinner && typeof pData.pinner === 'object') {
            if (p.metadata) {
              p.metadata.pinner = {
                ...(p.metadata.pinner || {}),
                username: pData.pinner.username || p.metadata.pinner?.username || '',
                follower_count: toNonNegFinite(pData.pinner.follower_count ?? p.metadata.pinner?.follower_count),
                pin_count: toNonNegFinite(pData.pinner.pin_count ?? p.metadata.pinner?.pin_count)
              };
            }
            if (!p.creator_username && pData.pinner.username) p.creator_username = pData.pinner.username;
          }
          const pidgetOfficial = extractDomainOfficialUser(pData);
          if (pidgetOfficial && !p.domain_official_user) {
            p.domain_official_user = pidgetOfficial;
            if (p.metadata && !p.metadata.domain_official_user) p.metadata.domain_official_user = pidgetOfficial;
          }
          recomputeVelocityAfterEnrich(p, baselineMap, baselineSnapshotDate, false);
        }
      }
    } catch (err) {
      console.warn('[crawlKeywordSERP] Batch Pidgets pre-enrichment warning:', err?.message || err);
    }
  }

  await enrichSerpPinsDeepDna({
    preparedPins: targetPins, baselineMap, baselineSnapshotDate, masterCacheMap,
    recomputeVelocityAfterEnrich, emptyAnnotationRetryEnabled, emptyAnnotationRetryDays,
    ...(typeof fetchPinHybridFn === 'function' ? { fetchPinHybridFn } : {})
  });
}
