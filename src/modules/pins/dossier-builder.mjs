/**
 * src/modules/pins/dossier-builder.mjs
 *
 * Canonical Unified Pin Dossier Builder locked 100% character-for-character to `#19 §6` / `#20` (`< 315 LOC`).
 * Emits strictly:
 * `{ success: true, pin_id, focused_keyword_id, watchlist, creative, seo, creator_summary,
 *    domain_summary, dual_serp, trajectory, related_pins, campaigns, newborn_context }`
 * Zero legacy shims (`is_degraded`, `watchlist.workspace_id`, `creative.metadata`, `_trajectoryStale24h`,
 * `pillar_1..3`, `algorithmic_intelligence`, `tracked_campaigns`, `snapshots`, `serp_positions`).
 */

import { toNullableNonNegNum } from '../../lib/validators.mjs';
import { sanitizeDossierTrajectory } from '../../lib/math.mjs';
import { normalizePinterestUsername, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { isTrueIdeaPin, hasValidVideoSignal } from '../../domain/pin-format.mjs';
import { isRedundantOrTruncatedSeoDescription } from '../../domain/pin-title-engine.mjs';
import {
  decodeWireTextOnce,
  isWireDecoded,
  markWireDecoded,
  sanitizeDestinationUrl,
  sanitizeHttpUrl
} from '../../domain/wire-sanitizer.mjs';
import {
  repoSafeIsoDate, decodeOptionalText, sanitizeSeoDescriptionText,
  normalizeMetadata, sanitizeDossierSnapMeta, sanitizeWireUrlOrRelativePath,
  normalizeVisualAnnotations, resolveBestCanonicalMethod, synthesizeCanonicalMasterRecord
} from './dossier-normalizers.mjs';
import { buildPinCategoryRows } from './dossier-taxonomy.mjs';
import { buildDomainSummaryPayload } from './dossier-domain-summary.mjs';
import { buildDossierSnapshotsAndTrajectory, projectCanonicalDailyRow } from './dossier-trajectory.mjs';
import { pickFirstPositiveRank, buildCreatorSummaryPayload } from './dossier-creator-context.mjs';
import {
  extractCreativeAndSeoFields,
  buildDetailedAnnotations,
  normalizeCampaignRows,
  buildNewbornContextPayload
} from './dossier-assembly-helpers.mjs';
import { buildEmptyRelatedPinsContext } from './dossier-related.mjs';

function parseRangeDays(range) {
  if (!range || String(range).trim().toLowerCase() === 'all') return null;
  const match = String(range).trim().toLowerCase().match(/^(\d{1,3})d?$/);
  if (!match) return null;
  const days = Number.parseInt(match[1], 10);
  return Number.isInteger(days) && days > 0 ? days : null;
}

function sliceDailyRowsByRange(dailyRows, rangeDays) {
  if (!rangeDays || !Array.isArray(dailyRows) || dailyRows.length === 0) return dailyRows;
  const keptDates = new Set();
  const out = [];
  for (const row of dailyRows) {
    const dayKey = String(row?.snapshot_date || '').slice(0, 10);
    if (dayKey) {
      if (!keptDates.has(dayKey) && keptDates.size >= rangeDays) break;
      keptDates.add(dayKey);
    }
    out.push(row);
  }
  return out;
}

export function buildUnifiedDossier({
  pin,
  trajectoryRows = [],
  serpRows = [],
  creatorProfile = null,
  trackedCampaignRows = [],
  newbornContextRow = null,
  watchlistRow = null,
  relatedPinsContext = null,
  wsAnchorDate = null,
  focusedKeywordId = null,
  range = 'all',
  dbError = null,
  cleanPinId
}) {
  let masterRecord = synthesizeCanonicalMasterRecord({ pin, newbornContextRow, cleanPinId });
  const masterDecoded = isWireDecoded(masterRecord);
  const sharedMasterTitle = masterRecord?.title ? decodeWireTextOnce(masterRecord.title, masterDecoded) : decodeOptionalText(pin?.title || '');
  const sharedMasterBoard = masterRecord?.board_name ? decodeWireTextOnce(masterRecord.board_name, masterDecoded) : decodeOptionalText(pin?.board_name || '');
  const sharedMasterDomain = toSafePrimitiveString(masterRecord?.domain || pin?.domain || '');
  const sharedMasterDest = masterRecord?.destination_url || sanitizeDestinationUrl(pin?.destination_url || '');
  const sharedMasterImage = masterRecord?.image_url || sanitizeHttpUrl(pin?.image_url || '', { allowRelative: false });
  const sharedMasterCreator = normalizePinterestUsername(masterRecord?.creator_username || pin?.creator_username || '');

  const hubSerpRows = (Array.isArray(serpRows) ? serpRows : []).map((k) => markWireDecoded({
    ...k,
    pin_id: cleanPinId,
    ...(k.keyword_name ? { keyword_name: decodeOptionalText(k.keyword_name) } : {}),
    title: sharedMasterTitle,
    domain: sharedMasterDomain,
    destination_url: sharedMasterDest,
    image_url: sharedMasterImage,
    ...(k.metadata ? { metadata: sanitizeDossierSnapMeta(k.metadata) } : {}),
    creator_username: sharedMasterCreator,
    board_name: sharedMasterBoard,
    dominant_color: masterRecord?.dominant_color || pin?.dominant_color || null,
    visual_annotations: Array.isArray(masterRecord?.visual_annotations) ? masterRecord.visual_annotations : [],
    creation_method: masterRecord?.creation_method || pin?.creation_method || null,
    created_at_pinterest: masterRecord?.created_at_pinterest || pin?.created_at_pinterest || null
  }));

  const masterMetaObj = (masterRecord?.metadata && typeof masterRecord.metadata === 'object' && !Array.isArray(masterRecord.metadata) && isWireDecoded(masterRecord.metadata))
    ? masterRecord.metadata
    : normalizeMetadata(masterRecord?.metadata);
  const masterTags = normalizeVisualAnnotations(masterRecord?.visual_annotations);
  const unionSet = new Set();
  for (const tag of masterTags) {
    if (tag && typeof tag === 'string' && tag.trim()) unionSet.add(tag.trim());
  }
  if (unionSet.size === 0) {
    for (const tag of normalizeVisualAnnotations(newbornContextRow?.visual_annotations)) {
      if (tag && typeof tag === 'string' && tag.trim()) unionSet.add(tag.trim());
    }
    for (const tag of normalizeVisualAnnotations(masterMetaObj?.visual_annotations)) {
      if (tag && typeof tag === 'string' && tag.trim()) unionSet.add(tag.trim());
    }
    for (const rowItem of hubSerpRows) {
      for (const tag of normalizeVisualAnnotations(rowItem.visual_annotations)) {
        if (tag && typeof tag === 'string' && tag.trim()) unionSet.add(tag.trim());
      }
    }
  }

  if (!masterRecord && hubSerpRows.length > 0 && (hubSerpRows[0].title || hubSerpRows[0].image_url || Number(hubSerpRows[0].save_count) > 0)) {
    const topRow = hubSerpRows[0];
    const resolvedHubMethod = resolveBestCanonicalMethod([topRow.creation_method], { isHydrated: true });
    masterRecord = markWireDecoded({
      pin_id: topRow.pin_id,
      title: topRow.title || '',
      domain: topRow.domain || '',
      destination_url: topRow.destination_url || '',
      image_url: topRow.image_url,
      creator_username: topRow.creator_username || '',
      board_name: topRow.board_name || '',
      save_count: topRow.save_count ?? null,
      repin_count: topRow.repin_count ?? null,
      daily_save_velocity: topRow.daily_save_velocity ?? null,
      dominant_color: topRow.dominant_color || '#888888',
      alt_text: '',
      description: '',
      created_at_pinterest: topRow.created_at_pinterest || null,
      creation_method: resolvedHubMethod,
      visual_annotations: Array.from(unionSet),
      metadata: markWireDecoded({ creation_method: resolvedHubMethod, method: resolvedHubMethod })
    });
  }

  const isCarousel = Boolean(
    pin?.is_carousel || masterRecord?.is_carousel || masterMetaObj.is_carousel || newbornContextRow?.is_carousel
  );
  const topSerpMeta = hubSerpRows[0]?.metadata && isWireDecoded(hubSerpRows[0].metadata)
    ? hubSerpRows[0].metadata
    : sanitizeDossierSnapMeta(hubSerpRows[0]?.metadata);
  const sanitizedMasterMeta = isWireDecoded(masterMetaObj)
    ? masterMetaObj
    : sanitizeDossierSnapMeta(masterMetaObj);
  const rawCreationMethod = resolveBestCanonicalMethod([
    masterRecord?.creation_method, sanitizedMasterMeta.creation_method, sanitizedMasterMeta.method,
    newbornContextRow?.raw_creation_method, topSerpMeta.creation_method, topSerpMeta.method, hubSerpRows[0]?.creation_method
  ], { isHydrated: true, isCarousel });
  const preIdeaCheck = isTrueIdeaPin({
    ...sanitizedMasterMeta, ...masterRecord,
    clean_domain: sharedMasterDomain, destination_url: sharedMasterDest,
    metadata: sanitizedMasterMeta
  });
  const resolvedCreationMethod = (['idea_pin', 'story_pin'].includes(String(rawCreationMethod || '').toLowerCase()) && !preIdeaCheck)
    ? (hasValidVideoSignal({ ...masterRecord, metadata: sanitizedMasterMeta }) ? 'video' : 'pinterest_platform')
    : rawCreationMethod;

  if (masterRecord) {
    if (!masterRecord.board_name) {
      const hubBoard = hubSerpRows.find((r) => r?.board_name && toSafePrimitiveString(r.board_name).trim())?.board_name;
      masterRecord.board_name = hubBoard || toSafePrimitiveString(sanitizedMasterMeta.board_name || '');
    }
    if (!masterRecord.alt_text) masterRecord.alt_text = toSafePrimitiveString(sanitizedMasterMeta.alt_text || '');
    if (!masterRecord.description) masterRecord.description = toSafePrimitiveString(sanitizedMasterMeta.description || '');
    if (!masterRecord.created_at_pinterest) {
      masterRecord.created_at_pinterest = sanitizedMasterMeta.created_at_pinterest || hubSerpRows[0]?.created_at_pinterest || null;
    }
    masterRecord.creation_method = resolvedCreationMethod;
    masterRecord.metadata = markWireDecoded({ ...sanitizedMasterMeta, creation_method: resolvedCreationMethod, method: resolvedCreationMethod });
  }

  const finalVisualAnnotations = Array.from(unionSet)
    .map((t) => toSafePrimitiveString(t).trim())
    .filter((t) => t.length >= 2 && !/^not[\s-_]?given$/i.test(t))
    .slice(0, 15);

  const parsedFocusKwId = focusedKeywordId != null && Number.isInteger(Number(focusedKeywordId)) && Number(focusedKeywordId) > 0
    ? Number(focusedKeywordId)
    : null;

  const { dailyRows, rankingKeywords } = buildDossierSnapshotsAndTrajectory({
    cleanPinId,
    masterRecord,
    trajectoryRows,
    hubSerpRows,
    wsAnchorDate,
    focusedKeywordId: parsedFocusKwId
  });

  if (!masterRecord && dailyRows.length === 0 && rankingKeywords.length === 0) {
    return { notFound: true, dbError };
  }

  const anchorIso = wsAnchorDate ? String(wsAnchorDate).slice(0, 10) : null;
  const snapMeta = markWireDecoded({
    ...topSerpMeta,
    ...(masterRecord?.metadata || sanitizedMasterMeta)
  });

  if (masterRecord) {
    if (!masterRecord.description && snapMeta.description) masterRecord.description = toSafePrimitiveString(snapMeta.description);
    if (!masterRecord.alt_text && snapMeta.alt_text) masterRecord.alt_text = toSafePrimitiveString(snapMeta.alt_text);
    if (!masterRecord.created_at_pinterest && (snapMeta.created_at_pinterest || snapMeta.created_at)) {
      masterRecord.created_at_pinterest = snapMeta.created_at_pinterest || snapMeta.created_at;
    }
  }

  const creativeTitle = (masterRecord?.title || '') || `Pin ${cleanPinId}`;
  const creativeDescription = masterRecord?.description || '';
  const pinnerUsername = normalizePinterestUsername(
    pin?.pinner_username || masterRecord?.pinner_username || snapMeta.pinner?.username || newbornContextRow?.pinner_username || ''
  ) || '';
  const originCreatorUsername = normalizePinterestUsername(
    pin?.origin_creator_username || masterRecord?.origin_creator_username ||
    snapMeta.native_creator?.username || snapMeta.origin_pinner?.username || newbornContextRow?.origin_creator_username || ''
  ) || '';
  const creatorUsername = originCreatorUsername
    || pinnerUsername
    || normalizePinterestUsername(masterRecord?.creator_username)
    || normalizePinterestUsername(hubSerpRows[0]?.creator_username)
    || normalizePinterestUsername(snapMeta.domain_official_user?.username)
    || '';
  const boardName = toSafePrimitiveString(masterRecord?.board_name || hubSerpRows[0]?.board_name || snapMeta?.board_name || '');
  const boardSlug = toSafePrimitiveString(masterRecord?.board_slug)
    || (boardName ? boardName.toLowerCase().replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-') : '');
  const boardUrl = sanitizeWireUrlOrRelativePath(
    masterRecord?.board_url || snapMeta.board_url || newbornContextRow?.board_url || newbornContextRow?.discovery_board_url || '',
    { pinterestBase: true }
  ) || ((creatorUsername && boardSlug) ? `https://www.pinterest.com/${creatorUsername}/${boardSlug}/` : null);

  const {
    canonicalPinId, isCanonicalRoot, safeCreativeDestUrl, dedupTrackedLink,
    reactionsBreakdownObj, legacyScalarReactions, imageSignature, imageDimensions,
    isRepin, isProduct, isVideo, seo
  } = extractCreativeAndSeoFields({
    cleanPinId, masterRecord, snapMeta, hubSerpRows, creativeTitle, creativeDescription,
    taxonomyCacheRows: pin?.taxonomy_cache_rows ?? null,
    visualAnnotations: finalVisualAnnotations
  });

  const domainSummary = buildDomainSummaryPayload({ pin, masterRecord, safeCreativeDestUrl });
  const dossierFormatProbe = {
    ...masterRecord, metadata: snapMeta, clean_domain: domainSummary.clean_domain,
    destination_url: safeCreativeDestUrl, is_linkless: domainSummary.is_linkless,
    is_video: isVideo, is_product: isProduct, is_carousel: isCarousel, creation_method: resolvedCreationMethod
  };
  const finalIsVideo = isVideo || hasValidVideoSignal(dossierFormatProbe);
  const finalIsIdeaPin = isTrueIdeaPin(dossierFormatProbe);
  const finalCreationMethod = (!finalIsIdeaPin && ['idea_pin', 'story_pin'].includes(String(resolvedCreationMethod || '').toLowerCase()))
    ? (finalIsVideo ? 'video' : 'pinterest_platform')
    : resolvedCreationMethod;
  const creatorSummary = buildCreatorSummaryPayload({ creatorProfile, creatorUsername, snapMeta });
  const detailedAnnotations = buildDetailedAnnotations({
    finalVisualAnnotations, masterTags, newbornContextRow, snapMeta, hubSerpRows, pin
  });
  const cleanedSeoDesc = seo?.seo_description ? sanitizeSeoDescriptionText(seo.seo_description) : '';
  const finalSeo = {
    ...seo,
    seo_description: (cleanedSeoDesc && !isRedundantOrTruncatedSeoDescription(cleanedSeoDesc, creativeDescription)) ? cleanedSeoDesc : null,
    pin_category_rows: buildPinCategoryRows({
      taxonomyCacheRows: pin?.taxonomy_cache_rows ?? null,
      visualAnnotations: finalVisualAnnotations,
      detailedAnnotations
    })
  };

  const reactionsSum = Object.entries(reactionsBreakdownObj).reduce((acc, [k, v]) => {
    if (k === 'total') return acc;
    const n = Number(v);
    return acc + (Number.isFinite(n) && n > 0 ? Math.round(n) : 0);
  }, 0);
  const resolvedReactionCount = Math.max(
    0,
    Number(masterRecord?.reaction_count || 0),
    Number(dailyRows[0]?.reaction_count || 0),
    Number(hubSerpRows[0]?.reaction_count || 0),
    reactionsSum,
    legacyScalarReactions
  );

  const pickNullableNum = (...vals) => {
    const nums = vals.filter((v) => v !== null && v !== undefined && String(v).trim() !== '' && Number.isFinite(Number(v))).map(Number);
    return nums.length > 0 ? Math.max(0, ...nums) : null;
  };
  const distinctDays = new Set(dailyRows.map((d) => String(d.snapshot_date || '').slice(0, 10)).filter(Boolean)).size;
  const isDay1Baseline = distinctDays <= 1;
  const masterOrHubVel = Number(masterRecord?.daily_save_velocity || hubSerpRows[0]?.daily_save_velocity || 0);
  const latestSnapDateStr = dailyRows[0]?.snapshot_date ? String(dailyRows[0].snapshot_date).slice(0, 10) : null;
  const latestSnapMs = latestSnapDateStr ? Date.parse(`${latestSnapDateStr}T00:00:00Z`) : NaN;
  const refNowRaw = masterRecord?.updated_at || hubSerpRows[0]?.crawled_at || hubSerpRows[0]?.updated_at || null;
  const refNowMs = refNowRaw ? Date.parse(refNowRaw) : Date.now();
  const isTrajectoryStale24h = Boolean(
    Number.isFinite(latestSnapMs) && Number.isFinite(refNowMs) && ((refNowMs - latestSnapMs) / 86400000) > 2.5 && masterOrHubVel <= 0
  );
  const rawTrajVel24h = dailyRows[0]?.window_24h_velocity ?? dailyRows[0]?.daily_save_velocity ?? masterRecord?.daily_save_velocity ?? null;
  const trajVel24h = rawTrajVel24h !== null && rawTrajVel24h !== undefined && Number.isFinite(Number(rawTrajVel24h)) ? Number(rawTrajVel24h) : null;
  const anchorMs = anchorIso ? Date.parse(`${anchorIso}T00:00:00Z`) : NaN;
  const earliestSnapDateStr = dailyRows.length > 0 ? String(dailyRows[dailyRows.length - 1]?.snapshot_date || '').slice(0, 10) : null;
  const earliestSnapMs = earliestSnapDateStr ? Date.parse(`${earliestSnapDateStr}T00:00:00Z`) : NaN;
  const effectiveStartMs = (Number.isFinite(anchorMs) && Number.isFinite(earliestSnapMs))
    ? Math.max(anchorMs, earliestSnapMs)
    : (Number.isFinite(earliestSnapMs) ? earliestSnapMs : anchorMs);
  const latestRefMs = Number.isFinite(latestSnapMs) ? latestSnapMs : (Number.isFinite(refNowMs) ? refNowMs : Date.now());
  const wsElapsedDays = (Number.isFinite(effectiveStartMs) && Number.isFinite(latestRefMs))
    ? Math.max(0, Math.floor((latestRefMs - effectiveStartMs) / 86400000))
    : null;
  const gateGainWindow = (rawVal, windowDays) => {
    if (isDay1Baseline || rawVal === null || rawVal === undefined) return null;
    if (wsElapsedDays !== null && wsElapsedDays < windowDays) return null;
    const n = Number(rawVal);
    return Number.isFinite(n) ? n : null;
  };
  const resolvedDailySaveVelocity = isDay1Baseline || rawTrajVel24h === null
    ? null
    : (isTrajectoryStale24h ? 0 : (trajVel24h > 0 ? trajVel24h : 0));
  const rawRepinVel = dailyRows[0]?.daily_repin_velocity ?? masterRecord?.daily_repin_velocity ?? hubSerpRows[0]?.daily_repin_velocity ?? null;
  const resolvedDailyRepinVelocity = isDay1Baseline || rawRepinVel === null ? null : Number(rawRepinVel || 0);

  const isWatchlisted = Boolean(watchlistRow && watchlistRow.id != null);
  const watchlistItemId = isWatchlisted ? Number(watchlistRow.id) : null;

  const activeSerpRows = rankingKeywords.filter((k) => !k.is_displaced);
  const highestRank = activeSerpRows.reduce((min, k) => {
    const pos = pickFirstPositiveRank(k.rank_position, k.guest_rank_position);
    if (pos === null) return min;
    return min === null ? pos : Math.min(min, pos);
  }, null);

  const emptyRelated = buildEmptyRelatedPinsContext(cleanPinId);
  const relatedRaw = relatedPinsContext || emptyRelated;
  const relatedPinsPayload = {
    seed_status: relatedRaw.seed_status || 'not_seeded',
    last_crawled_at: relatedRaw.last_crawled_at || null,
    total_related_pins: Number(relatedRaw.total_related_pins || 0),
    fresh_30d_count: Number(relatedRaw.fresh_30d_count ?? relatedRaw.summary?.fresh_30d_count ?? 0),
    launch_url: relatedRaw.launch_url || `/api/pins/${cleanPinId}/related-pins/crawl`,
    summary: relatedRaw.summary || emptyRelated.summary,
    arbitrage_summary: null,
    nodes: Array.isArray(relatedRaw.nodes) ? relatedRaw.nodes : [],
    reverse_edges: Array.isArray(relatedRaw.reverse_edges) ? relatedRaw.reverse_edges : []
  };

  const preSanitizeDossier = {
    success: true,
    pin_id: cleanPinId,
    focused_keyword_id: parsedFocusKwId,
    watchlist: { is_watchlisted: isWatchlisted, item_id: watchlistItemId },
    creative: {
      title: creativeTitle,
      description: creativeDescription,
      alt_text: masterRecord?.alt_text || '',
      destination_url: safeCreativeDestUrl,
      tracked_link: dedupTrackedLink,
      clean_domain: domainSummary.clean_domain,
      is_linkless: domainSummary.is_linkless,
      domain_display: domainSummary.display_label,
      image_url: masterRecord?.image_url || '',
      dominant_color: masterRecord?.dominant_color || '#888888',
      image_dimensions: imageDimensions,
      visual_annotations: finalVisualAnnotations,
      visual_annotations_detailed: detailedAnnotations,
      deep_dna_checked_at: repoSafeIsoDate(snapMeta.deep_dna_checked_at || pin?.metadata?.deep_dna_checked_at || newbornContextRow?.metadata?.deep_dna_checked_at),
      empty_annotation_retried_at: repoSafeIsoDate(snapMeta.empty_annotation_retried_at || pin?.metadata?.empty_annotation_retried_at || newbornContextRow?.metadata?.empty_annotation_retried_at),
      created_at_pinterest: repoSafeIsoDate(masterRecord?.created_at_pinterest || snapMeta.created_at_pinterest || snapMeta.created_at),
      first_discovered_at: repoSafeIsoDate(masterRecord?.first_discovered_at),
      first_discovered_pillar: masterRecord?.first_discovered_pillar || 'keyword',
      last_scraped_at: repoSafeIsoDate(masterRecord?.last_scraped_at),
      creation_method: finalCreationMethod,
      upload_provenance: pin?.upload_provenance || masterRecord?.upload_provenance || newbornContextRow?.upload_provenance || null,
      image_signature: imageSignature,
      is_repin: isRepin,
      is_canonical_root: isCanonicalRoot,
      canonical_pin_id: canonicalPinId,
      canonical_has_dossier: Boolean(pin?.canonical_has_dossier ?? (isCanonicalRoot && Boolean(canonicalPinId))),
      root_pin_id: pin?.root_pin_id || masterRecord?.root_pin_id || null,
      root_age_verified: Boolean(pin?.root_age_verified ?? masterRecord?.root_age_verified ?? false),
      is_hydrated: Boolean(pin?.is_hydrated ?? masterRecord?.is_hydrated ?? newbornContextRow?.is_hydrated ?? false),
      is_video: finalIsVideo,
      is_idea_pin: finalIsIdeaPin,
      is_product: isProduct,
      is_carousel: isCarousel,
      has_ai_disclosure: Boolean(pin?.has_ai_disclosure ?? masterRecord?.has_ai_disclosure ?? newbornContextRow?.has_ai_disclosure ?? false),
      is_deleted: Boolean(masterRecord?.metadata?.is_deleted || (masterRecord?.metadata?.status === 'archived_404')),
      pinner_username: pinnerUsername || (isRepin ? (normalizePinterestUsername(masterRecord?.creator_username) || null) : null),
      origin_creator_username: originCreatorUsername || null,
      board_id: pin?.board_id || masterRecord?.board_id || newbornContextRow?.board_id || null,
      board_name: boardName,
      board_url: boardUrl,
      board_pin_count: snapMeta.board_pin_count != null && Number.isFinite(Number(snapMeta.board_pin_count)) ? Number(snapMeta.board_pin_count) : null,
      board_order_modified_at: repoSafeIsoDate(pin?.board_order_modified_at || masterRecord?.board_order_modified_at || snapMeta.board_order_modified_at || newbornContextRow?.board_order_modified_at),
      save_count: pickNullableNum(masterRecord?.save_count, hubSerpRows[0]?.save_count, dailyRows[0]?.save_count),
      repin_count: pickNullableNum(masterRecord?.repin_count, hubSerpRows[0]?.repin_count, dailyRows[0]?.repin_count),
      comment_count: Number(masterRecord?.comment_count || dailyRows[0]?.comment_count || hubSerpRows[0]?.comment_count || 0),
      share_count: Number(masterRecord?.share_count || dailyRows[0]?.share_count || hubSerpRows[0]?.share_count || 0),
      reaction_count: resolvedReactionCount,
      reactions: reactionsBreakdownObj,
      url_global_saves: toNullableNonNegNum(pin?.url_global_saves ?? masterRecord?.url_global_saves),
      daily_save_velocity: resolvedDailySaveVelocity,
      daily_repin_velocity: resolvedDailyRepinVelocity,
      delta_saves_24h: isDay1Baseline || masterRecord?.delta_saves_24h == null ? null : Number(masterRecord.delta_saves_24h),
      delta_repins_24h: isDay1Baseline || masterRecord?.delta_repins_24h == null ? null : Number(masterRecord.delta_repins_24h),
      gains_5d: gateGainWindow(masterRecord?.gains_5d, 5),
      gains_7d: gateGainWindow(masterRecord?.gains_7d, 7),
      gains_10d: gateGainWindow(masterRecord?.gains_10d, 10),
      gains_15d: gateGainWindow(masterRecord?.gains_15d, 15),
      is_day1_baseline: isDay1Baseline,
      _trajectoryStale24h: isTrajectoryStale24h
    },
    seo: finalSeo,
    creator_summary: creatorSummary,
    domain_summary: domainSummary,
    dual_serp: {
      highest_rank: highestRank,
      active_count: activeSerpRows.length,
      displaced_count: rankingKeywords.length - activeSerpRows.length,
      ranking_keywords: rankingKeywords
    },
    trajectory: {
      order: 'desc',
      is_day1_baseline: isDay1Baseline,
      anchor_date: anchorIso,
      daily_rows: dailyRows
    },
    related_pins: relatedPinsPayload,
    campaigns: normalizeCampaignRows(trackedCampaignRows),
    newborn_context: buildNewbornContextPayload(newbornContextRow, cleanPinId)
  };

  const sanitized = sanitizeDossierTrajectory(preSanitizeDossier);
  if (sanitized?.creative) {
    if ('_trajectoryStale24h' in sanitized.creative) {
      delete sanitized.creative._trajectoryStale24h;
    }
    const headRow = Array.isArray(sanitized?.trajectory?.daily_rows) ? sanitized.trajectory.daily_rows[0] : null;
    if (!sanitized.trajectory?.is_day1_baseline && headRow) {
      if (headRow.is_hydration_jump) {
        sanitized.creative.daily_save_velocity = 0;
        sanitized.creative.daily_repin_velocity = 0;
        if (sanitized.creative.delta_saves_24h !== null) sanitized.creative.delta_saves_24h = 0;
        if (sanitized.creative.delta_repins_24h !== null) sanitized.creative.delta_repins_24h = 0;
      } else if (headRow.is_repin_hydration_jump) {
        sanitized.creative.daily_repin_velocity = 0;
        if (sanitized.creative.delta_repins_24h !== null) sanitized.creative.delta_repins_24h = 0;
      } else if (headRow.daily_repin_velocity !== null && headRow.daily_repin_velocity !== undefined && Number.isFinite(Number(headRow.daily_repin_velocity))) {
        sanitized.creative.daily_repin_velocity = Number(headRow.daily_repin_velocity);
      }
    }
  }

  if (Array.isArray(sanitized?.trajectory?.daily_rows)) {
    const projectedRows = sanitized.trajectory.daily_rows.map(projectCanonicalDailyRow);
    const rangeDays = parseRangeDays(range);
    sanitized.trajectory = {
      ...sanitized.trajectory,
      daily_rows: rangeDays ? sliceDailyRowsByRange(projectedRows, rangeDays) : projectedRows
    };
  }

  return sanitized;
}
