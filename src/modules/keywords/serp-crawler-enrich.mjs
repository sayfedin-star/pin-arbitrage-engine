/**
 * src/modules/keywords/serp-crawler-enrich.mjs
 *
 * Extracted SERP candidate parsing and velocity calculation (`<= 270 NL`).
 * Re-exports `enrichSerpPinsWithPidgetsAndHybrid` from `./serp-crawler-pidgets.mjs`.
 */

import { parseStrictFiniteNumber as toFiniteNumOrNull } from '../../lib/validators.mjs';
import {
  extractCanonicalNumericPinId,
  sanitizeDestinationUrl
} from '../../core/pinterest/index.mjs';
import { isTrueIdeaPin } from '../../core/pinterest/pin-formatter-helpers.mjs';
import { decodeHtmlEntities, extractImageSignature, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { extractDomainOfficialUser } from '../../domain/verified-domain-ownership.mjs';
import { derivePinTitle } from './folders-crossover-helpers.mjs';
import { calculateDailyVelocity } from '../../lib/math-scoring.mjs';
import {
  MAX_VISUAL_ANNOTATION_TAGS,
  sanitizeVisualAnnotations
} from '../../domain/pin-intelligence-titles.mjs';
import { extractPinTitle } from './analytics.mjs';
import { isCommercialOrAdPin } from './displaced-helpers.mjs';
import {
  classifyVelocityTier,
  toUtcDateStr,
  toNonNegFinite,
  computeRepinDelta24h,
  enrichSerpPinsWithPidgetsAndHybrid
} from './serp-crawler-pidgets.mjs';

export { enrichSerpPinsWithPidgetsAndHybrid };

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
    const rawAggSaves = item.aggregated_pin_data?.aggregated_stats?.saves;
    const parsedSavesCandidate = toFiniteNumOrNull(rawAggSaves ?? item.save_count ?? null);
    const hasExplicitItemSaves = parsedSavesCandidate !== null && (
      parsedSavesCandidate > 0 ||
      rawAggSaves !== undefined ||
      item.has_explicit_saves === true
    );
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
    const immDateStr = toUtcDateStr(immediateData?.authLastSeenAt || immediateData?.snapshotDate) || '';
    const isPriorDayImmediate = Boolean(immediateData && immDateStr && immDateStr < todayDateStr);
    let rankDelta = 0; let prevRank = null; let isNew = false;
    if (immediateData) {
      if (isPriorDayImmediate) {
        prevRank = immediateData.rank;
        rankDelta = prevRank - rank;
        if (rankDelta > 0) climbedCount++;
        else if (rankDelta < 0) droppedCount++;
        else stableCount++;
      } else {
        prevRank = immediateData.prevRank ?? null;
        rankDelta = prevRank !== null ? (prevRank - rank) : 0;
      }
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
      const immSnapDateStr = toUtcDateStr(immediateData?.snapshotDate) || '';
      const useImmediate = !useBaseline && immediateData && immediateData.saves != null && immSnapDateStr && immSnapDateStr < todayDateStr;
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
      pin_id: pinId, rank_position: rank, _prev_rank: prevRank, _rank_delta: rankDelta, _is_new: isNew,
      title: finalTitle, description, alt_text: altText,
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
        description, creation_method: method,
        baseline_snapshot_id: immediateData?.snapshotId ?? null, baseline_date: resolvedBaselineDateStr,
        baseline_repins: baseRepinsForPin,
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
        pin_age_days: pinAgeDays, pinner, reactions: reactionsObj,
        ...optionalFields,
        board_name: boardName, alt_text: altText, is_deep_hydrated: false
      }
    });
    rank++;
  }

  return { preparedPins, seenPinIds, topPin, crawledCount: rank - 1, climbedCount, droppedCount, stableCount, newEntryCount, resurgedPins };
}
