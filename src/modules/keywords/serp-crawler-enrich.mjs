/**
 * src/modules/keywords/serp-crawler-enrich.mjs
 *
 * Extracted SERP candidate parsing, velocity calculation, Pidgets 50x pre-enrichment,
 * and top-10/breakout `fetchPinHybrid` deep DNA enrichment (`< 500 LOC`).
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
import { calculateDailyVelocity, isRepinHydrationJump } from '../../lib/math.mjs';
import { MAX_VISUAL_ANNOTATION_TAGS, sanitizeVisualAnnotations } from '../../domain/pin-intelligence.mjs';
import { extractPinTitle } from './analytics.mjs';
import { isCommercialOrAdPin } from './ad-filter.mjs';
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

function extractSerpAttribution(item) {
  const fRaw = toFiniteNumOrNull(item.pinner?.follower_count);
  const pRaw = toFiniteNumOrNull(item.pinner?.pin_count);
  const pinnerVerified = Boolean(item.pinner?.is_verified_merchant ?? item.pinner?.isVerifiedMerchant);
  const pinner = item.pinner ? {
    username: toSafePrimitiveString(item.pinner.username),
    full_name: decodeHtmlEntities(toSafePrimitiveString(item.pinner.full_name)),
    follower_count: fRaw !== null ? Math.max(0, fRaw) : null,
    pin_count: pRaw !== null ? Math.max(0, pRaw) : null,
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
  const oRaw = toFiniteNumOrNull(rawOrigin?.follower_count ?? rawOrigin?.followerCount);
  const originPinner = rawOrigin?.username ? {
    username: toSafePrimitiveString(rawOrigin.username),
    full_name: decodeHtmlEntities(toSafePrimitiveString(rawOrigin.full_name || rawOrigin.fullName)),
    follower_count: oRaw !== null ? Math.max(0, oRaw) : null,
    is_verified_merchant: Boolean(rawOrigin.is_verified_merchant ?? rawOrigin.isVerifiedMerchant)
  } : null;
  return {
    pinner,
    nativeCreator,
    originPinner,
    originCreatorUsername: nativeCreator?.username || originPinner?.username || null,
    domainOfficialUser: extractDomainOfficialUser(item),
    creatorIsVerifiedMerchant: Boolean(pinnerVerified || item.creator?.is_verified_merchant)
  };
}

export function buildPreparedSerpPins({
  rawResults,
  keywordText,
  targetCount,
  excludeBoardsAndSuggestions,
  excludePromoted,
  excludeIgnoredPins,
  ignoredPinSet,
  existingDisplacedMap,
  immediateMap,
  baselineMap,
  baselineSnapshotDate,
  globalSavesMap,
  globalRepinsMap
}) {
  let rank = 1;
  let topPin = null;
  const todayDate = new Date();
  const crawlNowIso = todayDate.toISOString();
  let climbedCount = 0;
  let droppedCount = 0;
  let stableCount = 0;
  let newEntryCount = 0;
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

    const rawSavesCandidate = item.aggregated_pin_data?.aggregated_stats?.saves ?? item.save_count ?? null;
    const parsedSavesCandidate = toFiniteNumOrNull(rawSavesCandidate);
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
    const totalRx = toFiniteNumOrNull(item.total_reaction_count);
    const mapTotalRx = toFiniteNumOrNull(item.reaction_counts?.total);
    if (reactionCount === 0 && totalRx !== null && totalRx >= 0) {
      reactionCount = Math.round(totalRx);
    } else if (reactionCount === 0 && mapTotalRx !== null && mapTotalRx >= 0) {
      reactionCount = Math.round(mapTotalRx);
    }

    if (!topPin && imageUrl) topPin = { pinId, title, imageUrl };

    const immediateData = immediateMap.get(pinId);
    let rankDelta = 0;
    let prevRank = null;
    let isNew = false;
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
    const priorKnownSavesCandidates = [immSaves, baseSavesForPin, globSaves].filter((v) => v !== null && v >= 0);
    const priorKnownSaves = priorKnownSavesCandidates.length > 0 ? Math.max(...priorKnownSavesCandidates) : null;
    const confirmedSaves = (saves > 0) ? saves : (priorKnownSaves != null ? priorKnownSaves : (hasExplicitItemSaves ? 0 : null));

    const itemRepins = toFiniteNumOrNull(item.repin_count);
    const hasExplicitItemRepins = itemRepins !== null;
    const immRepins = immediateData?.repins != null ? Number(immediateData.repins) : null;
    const baseRepins = (baseEntryForPin && typeof baseEntryForPin === 'object' && baseEntryForPin.repins != null) ? Number(baseEntryForPin.repins) : null;
    const globRepins = globalRepinsMap.get(pinId) != null ? Number(globalRepinsMap.get(pinId)) : null;
    const priorKnownRepinsCandidates = [immRepins, baseRepins, globRepins].filter((v) => v !== null && v >= 0);
    const priorKnownRepins = priorKnownRepinsCandidates.length > 0 ? Math.max(...priorKnownRepinsCandidates) : null;
    const confirmedRepins = (itemRepins !== null && itemRepins > 0) ? itemRepins : (hasExplicitItemRepins ? itemRepins : priorKnownRepins);
    const confirmedComments = Math.max(toFiniteNumOrNull(item.comment_count) ?? 0, Number(immediateData?.comments || 0));

    let velocity = null;
    if (confirmedSaves !== null) {
      if (baselineMap.has(pinId) && baseSavesForPin !== null) {
        velocity = calculateDailyVelocity({
          currentSaves: confirmedSaves,
          baselineSaves: baseSavesForPin,
          prevIsHydrated: Boolean(baseEntryForPin?.is_hydrated),
          repinCount: confirmedRepins != null ? confirmedRepins : 0,
          currentRepins: confirmedRepins != null ? confirmedRepins : 0,
          baselineRepins: baseRepins != null ? baseRepins : 0,
          currentDate: todayDate,
          baselineDate: (baseEntryForPin && typeof baseEntryForPin === 'object' ? baseEntryForPin.date : null) || baselineSnapshotDate,
          createdAt: item.created_at_pinterest || item.created_at || null,
          pinCreatedAt: item.created_at_pinterest || item.created_at || null,
          maxCap: 25000
        });
      } else if (immediateData && immediateData.saves != null) {
        const immDateStr = immediateData.snapshotDate instanceof Date
          ? immediateData.snapshotDate.toISOString().slice(0, 10)
          : (immediateData.snapshotDate ? String(immediateData.snapshotDate).slice(0, 10) : '');
        if (immDateStr && immDateStr < todayDate.toISOString().slice(0, 10)) {
          velocity = calculateDailyVelocity({
            currentSaves: confirmedSaves,
            baselineSaves: immediateData.saves,
            prevIsHydrated: Boolean(immediateData.is_deep_hydrated),
            repinCount: confirmedRepins != null ? confirmedRepins : 0,
            currentRepins: confirmedRepins != null ? confirmedRepins : 0,
            baselineRepins: Number(immediateData.repins || 0),
            currentDate: todayDate,
            baselineDate: immediateData.snapshotDate,
            createdAt: item.created_at_pinterest || item.created_at || null,
            pinCreatedAt: item.created_at_pinterest || item.created_at || null,
            maxCap: 25000
          });
        }
      }
    }
    if (velocity !== null) velocity = Math.min(velocity, 25000);

    const isVideo = Boolean(item.is_video || item.videos);
    const isProduct = Boolean(item.is_promoted || item.is_buyable || item.price_value != null);
    const isIdea = isTrueIdeaPin(item);
    const format = isProduct ? 'PRODUCT CARD' : (isVideo ? 'VIDEO PIN' : (isIdea ? 'IDEA PIN' : 'STANDARD IMAGE'));
    const origW = toFiniteNumOrNull(item.images?.['736x']?.width ?? item.images?.orig?.width) ?? 236;
    const origH = toFiniteNumOrNull(item.images?.['736x']?.height ?? item.images?.orig?.height) ?? 354;
    const { aspectRatio, aspectRatioTier } = classifyAspectRatio(origW, origH);

    const {
      pinner, nativeCreator, originPinner, originCreatorUsername, domainOfficialUser, creatorIsVerifiedMerchant
    } = extractSerpAttribution(item);

    const rawCreatedAt = item.created_at || item.createdAt || null;
    const createdAt = (typeof rawCreatedAt === 'string' || typeof rawCreatedAt === 'number' || rawCreatedAt instanceof Date) ? rawCreatedAt : null;
    const method = toSafePrimitiveString(item.method || item.creation_method || item.creationMethod || item.attribution?.provider_name) || null;
    let pinAgeDays = null;
    if (createdAt) {
      const createdMs = new Date(createdAt).getTime();
      if (!Number.isNaN(createdMs)) pinAgeDays = Math.max(0, Math.floor((Date.now() - createdMs) / 86_400_000));
    }

    const visualAnnotations = sanitizeVisualAnnotations(item.pin_join?.visual_annotation, { maxItems: MAX_VISUAL_ANNOTATION_TAGS });
    const description = (toSafePrimitiveString(item.grid_description) || toSafePrimitiveString(item.closeup_unified_description) || toSafePrimitiveString(item.description)).slice(0, 500);
    const altText = (toSafePrimitiveString(item.closeup_unified_description) || toSafePrimitiveString(item.description)).slice(0, 500);
    const boardName = toSafePrimitiveString(item.board?.name) || null;
    const finalTitle = derivePinTitle(title, destinationUrl, keywordText, boardName, visualAnnotations, description, altText, toSafePrimitiveString(item.seo_title));

    const baseRepinsForPin = baseRepins != null ? baseRepins : (immediateData ? Number(immediateData.repins || 0) : confirmedRepins);
    const resolvedBaselineDateStr = (baseEntryForPin && typeof baseEntryForPin === 'object' && baseEntryForPin.date)
      ? String(baseEntryForPin.date).slice(0, 10)
      : (immediateData?.snapshotDate
        ? (immediateData.snapshotDate instanceof Date ? immediateData.snapshotDate.toISOString().slice(0, 10) : String(immediateData.snapshotDate).slice(0, 10))
        : null);
    const repinDaysElapsed = resolvedBaselineDateStr
      ? Math.max(1, Math.round((new Date(`${crawlNowIso.slice(0, 10)}T00:00:00Z`).getTime() - new Date(`${resolvedBaselineDateStr}T00:00:00Z`).getTime()) / 86_400_000))
      : 1;
    const prevIsHydratedForPin = baseEntryForPin ? Boolean(baseEntryForPin.is_hydrated) : Boolean(immediateData?.is_deep_hydrated);
    const hasGenuinePriorRepinBaseline = Boolean((baseEntryForPin && baseEntryForPin.repins != null) || (immediateData && immediateData.repins != null));
    const prevSavesForRepinCheck = baseEntryForPin ? baseSavesForPin : immSaves;
    const initialRepinJump = (confirmedRepins !== null && baseRepinsForPin !== null && hasGenuinePriorRepinBaseline)
      ? isRepinHydrationJump(
          { save_count: prevSavesForRepinCheck, repin_count: baseRepinsForPin, is_hydrated: prevIsHydratedForPin },
          { save_count: confirmedSaves, repin_count: confirmedRepins },
          { prevIsHydrated: prevIsHydratedForPin, elapsedDays: repinDaysElapsed, pinCreatedAt: createdAt || null, currentDate: todayDate }
        )
      : false;
    const deltaRepins24h = (confirmedRepins !== null && baseRepinsForPin !== null)
      ? (initialRepinJump ? 0 : Math.round(Math.max(0, confirmedRepins - baseRepinsForPin) / repinDaysElapsed))
      : null;

    preparedPins.push({
      pin_id: pinId, rank_position: rank, title: finalTitle, description, alt_text: altText,
      domain, destination_url: destinationUrl, image_url: imageUrl,
      image_signature: extractImageSignature(item, imageUrl),
      creator_username: pinner?.username || null, pinner_username: pinner?.username || null,
      ...(originCreatorUsername ? { origin_creator_username: originCreatorUsername } : {}),
      ...(nativeCreator ? { native_creator: nativeCreator } : {}),
      ...(originPinner ? { origin_pinner: originPinner } : {}),
      ...(domainOfficialUser ? { domain_official_user: domainOfficialUser } : {}),
      ...(creatorIsVerifiedMerchant ? { creator_is_verified_merchant: true } : {}),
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
        ...(nativeCreator ? { native_creator: nativeCreator } : {}),
        ...(originPinner ? { origin_pinner: originPinner } : {}),
        ...(originCreatorUsername ? { origin_creator_username: originCreatorUsername } : {}),
        ...(domainOfficialUser ? { domain_official_user: domainOfficialUser } : {}),
        ...(creatorIsVerifiedMerchant ? { creator_is_verified_merchant: true } : {}),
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
  const baseSavesNum = Number(baseEntry.saves);
  const baseDateRaw = (typeof baseEntry === 'object' && baseEntry.date) ? new Date(baseEntry.date) : baselineSnapshotDate;
  const baseRepinsNum = (baseEntry && typeof baseEntry === 'object' && baseEntry.repins != null)
    ? Number(baseEntry.repins)
    : Number(p.metadata?.baseline_repins || 0);
  const newVel = calculateDailyVelocity({
    currentSaves: p.save_count,
    baselineSaves: baseSavesNum,
    prevIsHydrated: Boolean(baseEntry.is_hydrated),
    currentRepins: p.repin_count,
    baselineRepins: baseRepinsNum,
    repinCount: p.repin_count,
    currentDate: new Date(),
    baselineDate: baseDateRaw,
    createdAt: p.created_at_pinterest || null,
    pinCreatedAt: p.created_at_pinterest || null,
    maxCap: 25000
  });
  p.daily_save_velocity = newVel;
  if (p.repin_count !== null && p.repin_count !== undefined && baseRepinsNum !== null) {
    const baseDateStr = baseDateRaw instanceof Date && !Number.isNaN(baseDateRaw.getTime()) ? baseDateRaw.toISOString().slice(0, 10) : null;
    const gapDays = baseDateStr
      ? Math.max(1, Math.round((new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`).getTime() - new Date(`${baseDateStr}T00:00:00Z`).getTime()) / 86_400_000))
      : 1;
    const repinJump = isRepinHydrationJump(
      { save_count: baseSavesNum, repin_count: baseRepinsNum, is_hydrated: Boolean(baseEntry.is_hydrated) },
      { save_count: p.save_count, repin_count: p.repin_count },
      { prevIsHydrated: Boolean(baseEntry.is_hydrated), elapsedDays: gapDays, pinCreatedAt: p.created_at_pinterest || null, currentDate: new Date() }
    );
    const computedRepinDelta = repinJump ? 0 : Math.round(Math.max(0, p.repin_count - baseRepinsNum) / gapDays);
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
  preparedPins,
  baselineMap,
  baselineSnapshotDate,
  masterCacheMap,
  skipTopEnrich = false,
  emptyAnnotationRetryEnabled = true,
  emptyAnnotationRetryDays = 7
}) {
  if (!Array.isArray(preparedPins) || preparedPins.length === 0) return;

  const nowMs = Date.now();
  const isCachedPinDeleted = (cached) => isPinTombstoned(cached);
  const isStage1CompleteInCache = (pid) => {
    const cached = masterCacheMap?.get?.(String(pid));
    if (!cached || !cached.created_at_pinterest || !cached.is_hydrated) return false;
    const hasAnns = sanitizeVisualAnnotations(cached.visual_annotations, { maxItems: MAX_VISUAL_ANNOTATION_TAGS }).length > 0;
    return isStage1AnnotationCheckSatisfied(cached, {
      hasAnnotations: hasAnns,
      enabled: emptyAnnotationRetryEnabled,
      retryDays: emptyAnnotationRetryDays,
      nowMs
    });
  };

  for (const p of preparedPins) {
    if (!p?.pin_id) continue;
    const cached = masterCacheMap?.get?.(String(p.pin_id));
    if (!isCachedPinDeleted(cached)) continue;
    const tombMeta = buildCanonicalTombstoneMetadata(
      p.metadata,
      cached?.metadata?.deleted_at || p.metadata?.deleted_at || new Date().toISOString(),
      { deletedStatus: cached?.metadata?.deleted_status || cached?.deleted_status || cached?.metadata?.status || cached?.status || null }
    );
    p.is_deleted = true;
    p.deleted_status = tombMeta.deleted_status;
    p.was_live_scraped = false;
    p.is_hydrated = false;
    p.save_count = null;
    p.repin_count = null;
    p.has_explicit_saves = false;
    p.daily_save_velocity = null;
    p.daily_repin_velocity = null;
    p.delta_repins_24h = null;
    p.metadata = tombMeta;
  }

  // Eliminate `skip_top_enrich` blind spots on newly discovered / Stage-1-incomplete pins:
  // when `skipTopEnrich` is true, skip only pins that ALREADY have complete Stage-1 DNA in cache
  // (Phase 1B 50x Pidgets refreshes their daily counts), while ALWAYS enriching net-new / unhydrated pins.
  // Always skip already-confirmed tombstoned pins.
  const targetPins = preparedPins.filter((p) => {
    if (!p?.pin_id || isPinTombstoned(p)) return false;
    if (isCachedPinDeleted(masterCacheMap?.get?.(String(p.pin_id)))) return false;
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
              const incomingFollowers = pData.pinner.follower_count ?? p.metadata.pinner?.follower_count ?? null;
              const incomingPinCount = pData.pinner.pin_count ?? p.metadata.pinner?.pin_count ?? null;
              p.metadata.pinner = {
                ...(p.metadata.pinner || {}),
                username: pData.pinner.username || p.metadata.pinner?.username || '',
                follower_count: (incomingFollowers !== null && incomingFollowers !== '' && Number.isFinite(Number(incomingFollowers))) ? Math.max(0, Number(incomingFollowers)) : null,
                pin_count: (incomingPinCount !== null && incomingPinCount !== '' && Number.isFinite(Number(incomingPinCount))) ? Math.max(0, Number(incomingPinCount)) : null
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
    preparedPins: targetPins,
    baselineMap,
    baselineSnapshotDate,
    masterCacheMap,
    recomputeVelocityAfterEnrich,
    emptyAnnotationRetryEnabled,
    emptyAnnotationRetryDays
  });
}
