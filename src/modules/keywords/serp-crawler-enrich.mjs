/**
 * src/modules/keywords/serp-crawler-enrich.mjs
 *
 * Extracted SERP candidate parsing, velocity calculation, Pidgets 50x pre-enrichment,
 * and top-10/breakout `fetchPinHybrid` deep DNA enrichment (`< 430 LOC`).
 */

import { parseStrictFiniteNumber as toFiniteNumOrNull } from '../../lib/validators.mjs';
import {
  isPinTombstoned,
  buildCanonicalTombstoneMetadata
} from '../../lib/live-pin-sql.mjs';
import {
  fetchPinsBatchFromPidgets,
  extractCanonicalNumericPinId,
  sanitizeDestinationUrl
} from '../../core/pinterest/index.mjs';
import { isTrueIdeaPin } from '../../core/pinterest/pin-formatter-helpers.mjs';
import { decodeHtmlEntities, extractImageSignature, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { extractDomainOfficialUser } from '../../domain/verified-domain-ownership.mjs';
import { isSyntheticPinTitle, derivePinTitle } from './folders-crossover-helpers.mjs';
import { calculateDailyVelocity } from '../../lib/math-scoring.mjs';
import { isRepinHydrationJump } from '../../lib/math-hydration.mjs';
import {
  MAX_VISUAL_ANNOTATION_TAGS,
  sanitizeVisualAnnotations
} from '../../domain/pin-intelligence-titles.mjs';
import { extractPinTitle } from './analytics.mjs';
import { isCommercialOrAdPin } from './displaced-helpers.mjs';
import { enrichSerpPinsDeepDna } from './serp-crawler-deep-dna.mjs';
import { isStage1AnnotationCheckSatisfied } from '../workspaces/settings-helpers.mjs';

function classifyAspectRatio(origW, origH) {
  if (!(origW > 0 && origH > 0)) return { aspectRatio: '2:3', aspectRatioTier: '2:3 Standard' };
  const ratio = origW / origH;
  if (ratio <= 0.55) return { aspectRatio: '1:2', aspectRatioTier: '1:2 Extra Tall' };
  if (ratio <= 0.6) return { aspectRatio: '9:16', aspectRatioTier: '9:16 Story' };
  if (ratio <= 0.74) return { aspectRatio: '2:3', aspectRatioTier: '2:3 Standard' };
  if (ratio <= 0.92) return { aspectRatio: '3:4', aspectRatioTier: '3:4 Medium' };
  if (ratio < 1.08) return { aspectRatio: '1:1', aspectRatioTier: '1:1 Square' };
  return { aspectRatio: '16:9', aspectRatioTier: '16:9 Landscape' };
}

function classifyVelocityTier(vel) {
  if (vel >= 50) return 'explosive';
  if (vel >= 10) return 'trending';
  if (vel > 0) return 'steady';
  return 'stagnant';
}

function toUtcDateStr(val) {
  if (val instanceof Date) return Number.isNaN(val.getTime()) ? null : val.toISOString().slice(0, 10);
  return val ? String(val).slice(0, 10) : null;
}

function computeUtcDayGap(currentDate, baselineDateStr) {
  if (!baselineDateStr) return 1;
  const curStr = currentDate.toISOString().slice(0, 10);
  return Math.max(1, Math.round((new Date(`${curStr}T00:00:00Z`).getTime() - new Date(`${baselineDateStr}T00:00:00Z`).getTime()) / 86_400_000));
}

function computeRepinDelta24h({ currentSaves, currentRepins, prevSaves, baselineRepins, prevIsHydrated, baselineDateStr, createdAt, currentDate, checkHydrationJump = true }) {
  if (currentRepins === null || currentRepins === undefined || baselineRepins === null || baselineRepins === undefined) return null;
  const elapsedDays = computeUtcDayGap(currentDate, baselineDateStr);
  const jump = checkHydrationJump && isRepinHydrationJump(
    { save_count: prevSaves, repin_count: baselineRepins, is_hydrated: prevIsHydrated },
    { save_count: currentSaves, repin_count: currentRepins },
    { prevIsHydrated, elapsedDays, pinCreatedAt: createdAt || null, currentDate }
  );
  return jump ? 0 : Math.round(Math.max(0, currentRepins - baselineRepins) / elapsedDays);
}

const toNonNegFinite = (v) => {
  const n = toFiniteNumOrNull(v);
  return n !== null ? Math.max(0, n) : null;
};

function extractSerpAttribution(item) {
  const pinnerVerified = Boolean(item.pinner?.is_verified_merchant ?? item.pinner?.isVerifiedMerchant);
  const pinner = item.pinner ? {
    username: toSafePrimitiveString(item.pinner.username),
    full_name: decodeHtmlEntities(toSafePrimitiveString(item.pinner.full_name)),
    follower_count: toNonNegFinite(item.pinner.follower_count),
    pin_count: toNonNegFinite(item.pinner.pin_count),
    image_small_url: toSafePrimitiveString(item.pinner.image_small_url),
    ...(pinnerVerified ? { is_verified_merchant: true } : {})
  } : null;
  const pickObj = (a, b) => ((a && typeof a === 'object' && !Array.isArray(a)) ? a : ((b && typeof b === 'object' && !Array.isArray(b)) ? b : null));
  const rawNative = pickObj(item.native_creator, item.nativeCreator);
  const nativeCreator = rawNative?.username ? {
    username: toSafePrimitiveString(rawNative.username),
    full_name: decodeHtmlEntities(toSafePrimitiveString(rawNative.full_name || rawNative.fullName)),
    image_small_url: toSafePrimitiveString(rawNative.image_small_url || rawNative.imageMediumUrl || rawNative.image_medium_url)
  } : null;
  const rawOrigin = pickObj(item.origin_pinner, item.originPinner);
  const originPinner = rawOrigin?.username ? {
    username: toSafePrimitiveString(rawOrigin.username),
    full_name: decodeHtmlEntities(toSafePrimitiveString(rawOrigin.full_name || rawOrigin.fullName)),
    follower_count: toNonNegFinite(rawOrigin.follower_count ?? rawOrigin.followerCount),
    is_verified_merchant: Boolean(rawOrigin.is_verified_merchant ?? rawOrigin.isVerifiedMerchant)
  } : null;
  const originCreatorUsername = nativeCreator?.username || originPinner?.username || null;
  const domainOfficialUser = extractDomainOfficialUser(item);
  const creatorIsVerifiedMerchant = Boolean(pinnerVerified || item.creator?.is_verified_merchant);
  return {
    pinner,
    optionalFields: {
      ...(originCreatorUsername ? { origin_creator_username: originCreatorUsername } : {}),
      ...(nativeCreator ? { native_creator: nativeCreator } : {}),
      ...(originPinner ? { origin_pinner: originPinner } : {}),
      ...(domainOfficialUser ? { domain_official_user: domainOfficialUser } : {}),
      ...(creatorIsVerifiedMerchant ? { creator_is_verified_merchant: true } : {})
    }
  };
}

export function buildPreparedSerpPins({
  rawResults, keywordText, targetCount, excludeBoardsAndSuggestions, excludePromoted,
  excludeIgnoredPins, ignoredPinSet, existingDisplacedMap, immediateMap, baselineMap,
  baselineSnapshotDate, globalSavesMap, globalRepinsMap
}) {
  let rank = 1;
  let topPin = null;
  const todayDate = new Date();
  const crawlNowIso = todayDate.toISOString();
  const todayDateStr = crawlNowIso.slice(0, 10);
  let climbedCount = 0; let droppedCount = 0; let stableCount = 0; let newEntryCount = 0;
  const resurgedPins = [];
  const preparedPins = [];
  const seenPinIds = new Set();

  for (const item of rawResults) {
    if (!item || item.type !== 'pin') continue;
    if (excludeBoardsAndSuggestions && (item.format === 'Related Interests' || item.format === 'board')) continue;
    if (excludePromoted && isCommercialOrAdPin(item)) continue;
    const pinId = extractCanonicalNumericPinId(item);
    if (!pinId || seenPinIds.has(pinId)) continue;
    if (excludeIgnoredPins && ignoredPinSet.has(pinId)) continue;
    if (preparedPins.length >= targetCount) break;
    seenPinIds.add(pinId);

    if (existingDisplacedMap.has(pinId)) resurgedPins.push({ pin_id: pinId, rank });

    const title = extractPinTitle(item, keywordText);
    const rawLink = toSafePrimitiveString(item.link);
    let domain = toSafePrimitiveString(item.domain).slice(0, 255);
    if (!domain && rawLink) {
      try { domain = (new URL(rawLink).hostname || '').slice(0, 255); } catch (_) { domain = ''; }
    }

    const destinationUrl = sanitizeDestinationUrl(rawLink) || '';
    const imageUrl = item.images?.['736x']?.url || item.images?.orig?.url || item.images?.['474x']?.url || item.images?.['236x']?.url || null;
    const parsedSavesCandidate = toFiniteNumOrNull(item.aggregated_pin_data?.aggregated_stats?.saves ?? item.save_count ?? null);
    const hasExplicitItemSaves = parsedSavesCandidate !== null;
    const saves = hasExplicitItemSaves ? Math.max(0, parsedSavesCandidate) : 0;

    const reactionsObj = {};
    let reactionCount = 0;
    if (item.reaction_counts && typeof item.reaction_counts === 'object' && !Array.isArray(item.reaction_counts)) {
      for (const [k, v] of Object.entries(item.reaction_counts)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        const num = toFiniteNumOrNull(v);
        if (num !== null && num >= 0) {
          reactionsObj[k] = Math.round(num);
          if (k !== 'total') reactionCount += Math.round(num);
        }
      }
    }
    const fallbackRx = toFiniteNumOrNull(item.total_reaction_count) ?? toFiniteNumOrNull(item.reaction_counts?.total);
    if (reactionCount === 0 && fallbackRx !== null && fallbackRx >= 0) reactionCount = Math.round(fallbackRx);

    if (!topPin && imageUrl) topPin = { pinId, title, imageUrl };

    const immediateData = immediateMap.get(pinId);
    let rankDelta = 0; let prevRank = null; let isNew = false;
    if (immediateData) {
      prevRank = immediateData.rank;
      rankDelta = prevRank - rank;
      if (rankDelta > 0) climbedCount++;
      else if (rankDelta < 0) droppedCount++;
      else stableCount++;
    } else {
      isNew = true;
      newEntryCount++;
    }

    const baseEntryForPin = baselineMap.get(pinId);
    const baseSavesForPin = (baseEntryForPin && typeof baseEntryForPin === 'object')
      ? (baseEntryForPin.saves != null ? Number(baseEntryForPin.saves) : null)
      : (baseEntryForPin != null ? Number(baseEntryForPin) : null);
    const immSaves = immediateData?.saves != null ? Number(immediateData.saves) : null;
    const globSaves = globalSavesMap.get(pinId) != null ? Number(globalSavesMap.get(pinId)) : null;
    const priorSaves = [immSaves, baseSavesForPin, globSaves].filter((v) => v !== null && v >= 0);
    const confirmedSaves = saves > 0 ? saves : (priorSaves.length > 0 ? Math.max(...priorSaves) : (hasExplicitItemSaves ? 0 : null));

    const itemRepins = toFiniteNumOrNull(item.repin_count);
    const immRepins = immediateData?.repins != null ? Number(immediateData.repins) : null;
    const baseRepins = (baseEntryForPin && typeof baseEntryForPin === 'object' && baseEntryForPin.repins != null) ? Number(baseEntryForPin.repins) : null;
    const globRepins = globalRepinsMap.get(pinId) != null ? Number(globalRepinsMap.get(pinId)) : null;
    const priorRepins = [immRepins, baseRepins, globRepins].filter((v) => v !== null && v >= 0);
    const confirmedRepins = (itemRepins !== null && itemRepins > 0)
      ? itemRepins
      : (itemRepins !== null ? itemRepins : (priorRepins.length > 0 ? Math.max(...priorRepins) : null));
    const confirmedComments = Math.max(toFiniteNumOrNull(item.comment_count) ?? 0, Number(immediateData?.comments || 0));

    let velocity = null;
    if (confirmedSaves !== null) {
      const createdAtForVel = item.created_at_pinterest || item.created_at || null;
      const useBaseline = baselineMap.has(pinId) && baseSavesForPin !== null;
      const immDateStr = toUtcDateStr(immediateData?.snapshotDate) || '';
      const useImmediate = !useBaseline && immediateData && immediateData.saves != null && immDateStr && immDateStr < todayDateStr;
      if (useBaseline || useImmediate) {
        velocity = calculateDailyVelocity({
          currentSaves: confirmedSaves,
          baselineSaves: useBaseline ? baseSavesForPin : immediateData.saves,
          prevIsHydrated: Boolean(useBaseline ? baseEntryForPin?.is_hydrated : immediateData.is_deep_hydrated),
          repinCount: confirmedRepins ?? 0,
          currentRepins: confirmedRepins ?? 0,
          baselineRepins: useBaseline ? (baseRepins ?? 0) : Number(immediateData.repins || 0),
          currentDate: todayDate,
          baselineDate: useBaseline
            ? ((baseEntryForPin && typeof baseEntryForPin === 'object' ? baseEntryForPin.date : null) || baselineSnapshotDate)
            : immediateData.snapshotDate,
          createdAt: createdAtForVel,
          pinCreatedAt: createdAtForVel,
          maxCap: 25000
        });
      }
    }
    if (velocity !== null) velocity = Math.min(velocity, 25000);

    const isVideo = Boolean(item.is_video || item.videos);
    const isProduct = Boolean(item.is_promoted || item.is_buyable || item.price_value != null);
    const format = isProduct ? 'PRODUCT CARD' : (isVideo ? 'VIDEO PIN' : (isTrueIdeaPin(item) ? 'IDEA PIN' : 'STANDARD IMAGE'));
    const origW = toFiniteNumOrNull(item.images?.['736x']?.width ?? item.images?.orig?.width) ?? 236;
    const origH = toFiniteNumOrNull(item.images?.['736x']?.height ?? item.images?.orig?.height) ?? 354;
    const { aspectRatio, aspectRatioTier } = classifyAspectRatio(origW, origH);
    const { pinner, optionalFields } = extractSerpAttribution(item);

    const rawCreatedAt = item.created_at || item.createdAt || null;
    const createdAt = (typeof rawCreatedAt === 'string' || typeof rawCreatedAt === 'number' || rawCreatedAt instanceof Date) ? rawCreatedAt : null;
    const method = toSafePrimitiveString(item.method || item.creation_method || item.creationMethod || item.attribution?.provider_name) || null;
    const createdMs = createdAt ? new Date(createdAt).getTime() : NaN;
    const pinAgeDays = Number.isFinite(createdMs) ? Math.max(0, Math.floor((Date.now() - createdMs) / 86_400_000)) : null;

    const visualAnnotations = sanitizeVisualAnnotations(item.pin_join?.visual_annotation, { maxItems: MAX_VISUAL_ANNOTATION_TAGS });
    const description = (toSafePrimitiveString(item.grid_description) || toSafePrimitiveString(item.closeup_unified_description) || toSafePrimitiveString(item.description)).slice(0, 500);
    const altText = (toSafePrimitiveString(item.closeup_unified_description) || toSafePrimitiveString(item.description)).slice(0, 500);
    const boardName = toSafePrimitiveString(item.board?.name) || null;
    const finalTitle = derivePinTitle(title, destinationUrl, keywordText, boardName, visualAnnotations, description, altText, toSafePrimitiveString(item.seo_title));

    const baseRepinsForPin = baseRepins != null ? baseRepins : (immediateData ? Number(immediateData.repins || 0) : confirmedRepins);
    const resolvedBaselineDateStr = (baseEntryForPin && typeof baseEntryForPin === 'object' && baseEntryForPin.date)
      ? toUtcDateStr(baseEntryForPin.date)
      : toUtcDateStr(immediateData?.snapshotDate);
    const deltaRepins24h = computeRepinDelta24h({
      currentSaves: confirmedSaves,
      currentRepins: confirmedRepins,
      prevSaves: baseEntryForPin ? baseSavesForPin : immSaves,
      baselineRepins: baseRepinsForPin,
      prevIsHydrated: baseEntryForPin ? Boolean(baseEntryForPin.is_hydrated) : Boolean(immediateData?.is_deep_hydrated),
      baselineDateStr: resolvedBaselineDateStr,
      createdAt,
      currentDate: todayDate,
      checkHydrationJump: Boolean((baseEntryForPin && baseEntryForPin.repins != null) || (immediateData && immediateData.repins != null))
    });

    preparedPins.push({
      pin_id: pinId, rank_position: rank, title: finalTitle, description, alt_text: altText,
      domain, destination_url: destinationUrl, image_url: imageUrl,
      image_signature: extractImageSignature(item, imageUrl),
      creator_username: pinner?.username || null, pinner_username: pinner?.username || null,
      ...optionalFields,
      board_name: boardName,
      save_count: confirmedSaves, has_explicit_saves: hasExplicitItemSaves, repin_count: confirmedRepins,
      comment_count: confirmedComments, reaction_count: reactionCount, daily_save_velocity: velocity,
      daily_repin_velocity: deltaRepins24h, delta_repins_24h: deltaRepins24h,
      created_at_pinterest: createdAt, creation_method: method, dominant_color: item.dominant_color || '#888888',
      visual_annotations: visualAnnotations, crawled_at: crawlNowIso,
      metadata: {
        description, creation_method: method, prev_rank: prevRank, rank_delta: rankDelta,
        baseline_snapshot_id: immediateData?.snapshotId ?? null, baseline_date: resolvedBaselineDateStr,
        baseline_repins: baseRepinsForPin, is_new: isNew,
        prev_save_count: baselineMap.has(pinId) ? baseSavesForPin : (immediateData ? immediateData.saves : confirmedSaves),
        format, aspect_ratio: aspectRatio, aspect_ratio_tier: aspectRatioTier,
        velocity_tier: classifyVelocityTier(velocity),
        is_breakout_candidate: Boolean(
          rank >= 10 && (
            (pinAgeDays !== null && pinAgeDays <= 21 && (velocity >= 2.0 || confirmedSaves >= 10)) ||
            (rankDelta >= 10 && (velocity >= 1.0 || confirmedSaves >= 5)) ||
            (isNew && confirmedSaves >= 15)
          )
        ),
        breakout_score: Math.round(((confirmedSaves || 0) / Math.max(1, pinAgeDays ?? 7)) * 10),
        pin_age_days: pinAgeDays, pinner, reactions: reactionsObj, reaction_count: reactionCount,
        ...optionalFields,
        board_name: boardName, alt_text: altText, is_deep_hydrated: false
      }
    });
    rank++;
  }

  return { preparedPins, seenPinIds, topPin, crawledCount: rank - 1, climbedCount, droppedCount, stableCount, newEntryCount, resurgedPins };
}

function recomputeVelocityAfterEnrich(p, baselineMap, baselineSnapshotDate, isDeep = false) {
  const baseEntry = baselineMap.get(p.pin_id);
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
  skipTopEnrich = false, emptyAnnotationRetryEnabled = true, emptyAnnotationRetryDays = 7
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

  // Eliminate `skip_top_enrich` blind spots on newly discovered / Stage-1-incomplete pins:
  // when `skipTopEnrich` is true, skip only pins that ALREADY have complete Stage-1 DNA in cache
  // (Phase 1B 50x Pidgets refreshes their daily counts), while ALWAYS enriching net-new / unhydrated pins.
  // Always skip already-confirmed tombstoned pins.
  const targetPins = preparedPins.filter((p) => {
    if (!p?.pin_id || isPinTombstoned(p)) return false;
    if (isPinTombstoned(masterCacheMap?.get?.(String(p.pin_id)))) return false;
    return skipTopEnrich ? !isStage1CompleteInCache(p.pin_id) : true;
  });
  if (targetPins.length === 0) return;

  const preparedPinById = new Map(targetPins.filter((p) => p?.pin_id).map((p) => [String(p.pin_id), p]));

  if (typeof fetchPinsBatchFromPidgets === 'function') {
    const allPinIds = targetPins.map((p) => p.pin_id).filter(Boolean);
    try {
      const pidgetsMap = await fetchPinsBatchFromPidgets(allPinIds);
      if (pidgetsMap) {
        for (const rawPid of allPinIds) {
          const pidStr = String(rawPid);
          const p = preparedPinById.get(pidStr);
          const pData = pidgetsMap.get(pidStr);
          if (!p || !pData || pData.is_missing || pData.is_transient_error) continue;

          const pidgetSaves = pData.saves ?? pData.save_count ?? null;
          const pidgetRepins = pData.repins ?? pData.repin_count ?? null;
          if (pidgetSaves !== null && (Number(pidgetSaves) > 0 || pData.has_explicit_saves)) {
            p.save_count = Number(pidgetSaves);
            p.has_explicit_saves = true;
            p.was_live_scraped = true;
          }
          if (pidgetRepins !== null) p.repin_count = Number(pidgetRepins);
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
    recomputeVelocityAfterEnrich, emptyAnnotationRetryEnabled, emptyAnnotationRetryDays
  });
}
