/**
 * src/modules/pins/dossier-builder.mjs
 *
 * Canonical Unified Pin Dossier Builder locked 100% character-for-character to `#19 §6` / `#20` (`< 240 LOC`).
 * Emits strictly:
 * `{ success: true, pin_id, focused_keyword_id, watchlist, creative, seo, creator_summary,
 *    domain_summary, dual_serp, trajectory, related_pins, campaigns, newborn_context }`
 */

import { toNullableNonNegNum } from '../../lib/validators.mjs';
import { isPinTombstoned } from '../../lib/live-pin-sql.mjs';
import { sanitizeDossierTrajectory } from '../../lib/math-trajectory.mjs';
import { normalizePinterestUsername, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { isTrueIdeaPin, hasValidVideoSignal } from '../../domain/pin-format.mjs';
import { isRedundantOrTruncatedSeoDescription } from '../../domain/pin-title-engine.mjs';
import { markWireDecoded } from '../../domain/wire-sanitizer.mjs';
import {
  repoSafeIsoDate,
  sanitizeSeoDescriptionText,
  sanitizeWireUrlOrRelativePath
} from './dossier-normalizers.mjs';
import {
  buildPinCategoryRows,
  buildPinTagCooccurrencePairsAndTriplets,
  computePinTaxonomySummaryStats
} from './dossier-taxonomy.mjs';
import { buildDomainSummaryPayload } from './dossier-domain-summary.mjs';
import { buildDossierSnapshotsAndTrajectory } from './dossier-trajectory.mjs';
import {
  pickFirstPositiveRank,
  pickMinPositiveRank,
  buildCreatorSummaryPayload,
  computeDualAttributionPayload
} from './dossier-creator-context.mjs';
import {
  extractCreativeAndSeoFields,
  buildDetailedAnnotations,
  normalizeCampaignRows,
  buildNewbornContextPayload
} from './dossier-assembly-helpers.mjs';
import {
  resolveDossierMasterAndSerp,
  resolveLatestSerpCrawledAt,
  computeDossierVelocityMetrics,
  buildDossierRelatedPinsPayload,
  postProcessSanitizedDossier
} from './dossier-builder-helpers.mjs';

export function buildUnifiedDossier({
  pin,
  trajectoryRows = [],
  serpRows = [],
  dailySerpHistoryRows = [],
  popularPinsHistoryRows = [],
  creatorProfile = null,
  trackedCampaignRows = [],
  newbornContextRow = null,
  watchlistRow = null,
  relatedPinsContext = null,
  wsAnchorDate = null,
  focusedKeywordId = null,
  range = 'all',
  dbError = null,
  referenceNow = null,
  cleanPinId
}) {
  const {
    masterRecord,
    hubSerpRows,
    masterTags,
    finalVisualAnnotations,
    isCarousel,
    topSerpMeta,
    sanitizedMasterMeta,
    resolvedCreationMethod
  } = resolveDossierMasterAndSerp({ pin, serpRows, newbornContextRow, cleanPinId });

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
  const creatorUsername = pinnerUsername
    || originCreatorUsername
    || normalizePinterestUsername(masterRecord?.creator_username)
    || normalizePinterestUsername(hubSerpRows[0]?.creator_username)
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
    cleanPinId, masterRecord, snapMeta, hubSerpRows, creativeTitle, creativeDescription
  });

  const domainSummary = buildDomainSummaryPayload({ pin, masterRecord, safeCreativeDestUrl, creatorProfile });
  const dualAttribution = computeDualAttributionPayload({
    pin,
    masterRecord,
    candidateDomain: domainSummary.is_linkless ? null : domainSummary.clean_domain,
    creatorProfile
  });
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
  const creatorSummary = buildCreatorSummaryPayload({ creatorProfile, creatorUsername, snapMeta, dualAttribution });
  const detailedAnnotations = buildDetailedAnnotations({
    finalVisualAnnotations, masterTags, newbornContextRow, snapMeta, hubSerpRows, pin
  });
  const cleanedSeoDesc = seo?.seo_description ? sanitizeSeoDescriptionText(seo.seo_description) : '';
  const pinCategoryRows = buildPinCategoryRows({
    taxonomyCacheRows: pin?.taxonomy_cache_rows ?? null,
    visualAnnotations: finalVisualAnnotations,
    detailedAnnotations
  });
  const taxStats = computePinTaxonomySummaryStats(pinCategoryRows);
  const { winning_tag_pairs, winning_tag_triplets } = buildPinTagCooccurrencePairsAndTriplets({
    pinId: cleanPinId,
    visualAnnotations: finalVisualAnnotations,
    siblingTagRows: pin?.sibling_tag_rows ?? null
  });
  const finalSeo = {
    ...seo,
    seo_description: (cleanedSeoDesc && !isRedundantOrTruncatedSeoDescription(cleanedSeoDesc, creativeDescription)) ? cleanedSeoDesc : null,
    pin_category_rows: pinCategoryRows,
    total_search_volume: taxStats.total_search_volume,
    resolved_count: taxStats.resolved_count,
    winning_tag_pairs,
    winning_tag_triplets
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

  const isDeleted = Boolean(
    isPinTombstoned(masterRecord) || isPinTombstoned(snapMeta) || isPinTombstoned(pin)
  );
  const deletedStatus = toSafePrimitiveString(
    pin?.pin_status && pin.pin_status !== 'live'
      ? pin.pin_status
      : (snapMeta?.deleted_status || masterRecord?.metadata?.deleted_status || pin?.metadata?.deleted_status || '')
  ).trim() || (isDeleted ? 'archived_404' : null);
  const resolvedPinStatus = toSafePrimitiveString(pin?.pin_status || '').trim() || (isDeleted ? (deletedStatus || 'archived_404') : 'live');
  const resolvedDeletedAt = repoSafeIsoDate(pin?.deleted_at || snapMeta?.deleted_at || masterRecord?.metadata?.deleted_at || pin?.metadata?.deleted_at);
  const rawRootPinId = pin?.root_pin_id || masterRecord?.root_pin_id || null;
  const rawEarliestSib = toSafePrimitiveString(pin?.earliest_sibling_pin_id || '').trim();
  const earliestSiblingPinId = (!rawRootPinId && /^\d{10,30}$/.test(rawEarliestSib) && rawEarliestSib !== cleanPinId) ? rawEarliestSib : null;

  const {
    pickNullableNum,
    isDay1Baseline,
    isTrajectoryStale24h,
    isRepinStale24h,
    computeWindowGain,
    resolvedDailySaveVelocity,
    resolvedDailyRepinVelocity,
    resolvedDeltaSaves24h,
    resolvedDeltaRepins24h
  } = computeDossierVelocityMetrics({
    masterRecord,
    dailyRows,
    hubSerpRows,
    anchorIso,
    isTombstoned: isDeleted,
    dbTodayUtc: pin?.db_today_utc ?? null,
    referenceNow
  });

  const isWatchlisted = Boolean(watchlistRow && watchlistRow.id != null);
  const watchlistItemId = isWatchlisted ? Number(watchlistRow.id) : null;

  const activeSerpRows = rankingKeywords.filter((k) => !k.is_displaced);
  const highestRank = activeSerpRows.reduce((min, k) => {
    const pos = pickFirstPositiveRank(k.rank_position, k.guest_rank_position);
    if (pos === null) return min;
    return min === null ? pos : Math.min(min, pos);
  }, null);
  const bestAuthRank = rankingKeywords.reduce((min, k) => {
    const r = pickMinPositiveRank(k.best_auth_rank, k.rank_position, k.last_known_rank);
    return r === null ? min : (min === null ? r : Math.min(min, r));
  }, null);
  const bestGuestRank = rankingKeywords.reduce((min, k) => {
    const r = pickMinPositiveRank(k.best_guest_rank, k.guest_rank_position, k.last_known_guest_rank);
    return r === null ? min : (min === null ? r : Math.min(min, r));
  }, null);
  const formattedDailySerpHistory = (Array.isArray(dailySerpHistoryRows) ? dailySerpHistoryRows : []).map((d) => ({
    keyword_id: d.keyword_id != null ? Number(d.keyword_id) : null,
    keyword: toSafePrimitiveString(d.keyword_name || d.keyword || '').trim() || null,
    folder_id: d.folder_id != null ? Number(d.folder_id) : null,
    recorded_date: repoSafeIsoDate(d.recorded_date) ? String(d.recorded_date).slice(0, 10) : toSafePrimitiveString(d.recorded_date || '').slice(0, 10),
    auth_rank: pickFirstPositiveRank(d.auth_rank),
    guest_rank: pickFirstPositiveRank(d.guest_rank),
    recorded_at: repoSafeIsoDate(d.recorded_at)
  }));
  const formattedPopularPinsHistory = (Array.isArray(popularPinsHistoryRows) ? popularPinsHistoryRows : []).map((p) => ({
    keyword_id: p.keyword_id != null ? Number(p.keyword_id) : null,
    keyword: toSafePrimitiveString(p.keyword_name || p.keyword || '').trim() || null,
    folder_id: p.folder_id != null ? Number(p.folder_id) : null,
    country: toSafePrimitiveString(p.country || 'US').trim().toUpperCase(),
    recorded_date: repoSafeIsoDate(p.recorded_date) ? String(p.recorded_date).slice(0, 10) : toSafePrimitiveString(p.recorded_date || '').slice(0, 10),
    slot_rank: p.slot_rank != null ? Number(p.slot_rank) : null,
    image_signature: toSafePrimitiveString(p.image_signature || '').trim() || null,
    resolved_pin_id: toSafePrimitiveString(p.resolved_pin_id || '').trim() || null,
    recorded_at: repoSafeIsoDate(p.recorded_at)
  }));
  const popularKeywordsMap = new Map();
  for (const row of formattedPopularPinsHistory) {
    const key = `${row.keyword_id ?? ''}:${row.keyword ?? ''}:${row.country}`;
    const existing = popularKeywordsMap.get(key);
    const slot = row.slot_rank != null && row.slot_rank >= 1 ? row.slot_rank : null;
    if (!existing) {
      popularKeywordsMap.set(key, {
        keyword_id: row.keyword_id,
        keyword: row.keyword,
        folder_id: row.folder_id,
        country: row.country,
        best_slot_rank: slot,
        latest_slot_rank: slot,
        appearances_count: 1,
        first_seen_date: row.recorded_date || null,
        last_seen_date: row.recorded_date || null,
        dates: row.recorded_date ? [row.recorded_date] : []
      });
    } else {
      existing.appearances_count += 1;
      if (existing.folder_id == null && row.folder_id != null) existing.folder_id = row.folder_id;
      if (slot !== null && (existing.best_slot_rank === null || slot < existing.best_slot_rank)) {
        existing.best_slot_rank = slot;
      }
      if (row.recorded_date) {
        if (!existing.dates.includes(row.recorded_date)) existing.dates.push(row.recorded_date);
        if (!existing.first_seen_date || row.recorded_date < existing.first_seen_date) existing.first_seen_date = row.recorded_date;
        if (!existing.last_seen_date || row.recorded_date > existing.last_seen_date) {
          existing.last_seen_date = row.recorded_date;
          existing.latest_slot_rank = slot;
        }
      }
    }
  }
  const popularPinsKeywords = Array.from(popularKeywordsMap.values()).sort((a, b) => (
    (a.best_slot_rank ?? 9999) - (b.best_slot_rank ?? 9999) ||
    b.appearances_count - a.appearances_count ||
    String(b.last_seen_date || '').localeCompare(String(a.last_seen_date || ''))
  ));

  const resolvedSaveCount = pickNullableNum(masterRecord?.save_count, hubSerpRows[0]?.save_count, dailyRows[0]?.save_count);
  const resolvedUrlGlobalSaves = toNullableNonNegNum(pin?.url_global_saves ?? masterRecord?.url_global_saves);
  let pinShareOfArticleSaves = null;
  if (!domainSummary.is_linkless && safeCreativeDestUrl && resolvedSaveCount !== null && resolvedUrlGlobalSaves !== null && resolvedUrlGlobalSaves > 0) {
    try {
      const parsedUrl = new URL(safeCreativeDestUrl);
      if ((parsedUrl.pathname || '').replace(/\/+$/, '').length > 0) {
        pinShareOfArticleSaves = Math.min(100, Math.round((resolvedSaveCount / resolvedUrlGlobalSaves) * 1000) / 10);
      }
    } catch (_) { /* ignore */ }
  }

  const relatedPinsPayload = buildDossierRelatedPinsPayload(relatedPinsContext, cleanPinId);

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
      root_pin_id: rawRootPinId,
      earliest_sibling_pin_id: earliestSiblingPinId,
      root_age_verified: Boolean(pin?.root_age_verified ?? masterRecord?.root_age_verified ?? false),
      is_hydrated: Boolean(pin?.is_hydrated ?? masterRecord?.is_hydrated ?? newbornContextRow?.is_hydrated ?? false),
      is_video: finalIsVideo,
      is_idea_pin: finalIsIdeaPin,
      is_product: isProduct,
      is_carousel: isCarousel,
      has_ai_disclosure: Boolean(pin?.has_ai_disclosure ?? masterRecord?.has_ai_disclosure ?? newbornContextRow?.has_ai_disclosure ?? false),
      pin_status: resolvedPinStatus,
      is_deleted: isDeleted,
      deleted_status: deletedStatus,
      deleted_at: resolvedDeletedAt,
      pinner_username: pinnerUsername || (isRepin ? (normalizePinterestUsername(masterRecord?.creator_username) || null) : null),
      origin_creator_username: originCreatorUsername || null,
      board_id: pin?.board_id || masterRecord?.board_id || newbornContextRow?.board_id || null,
      board_name: boardName,
      board_url: boardUrl,
      board_pin_count: snapMeta.board_pin_count != null && Number.isFinite(Number(snapMeta.board_pin_count)) ? Number(snapMeta.board_pin_count) : null,
      board_order_modified_at: repoSafeIsoDate(pin?.board_order_modified_at || masterRecord?.board_order_modified_at || snapMeta.board_order_modified_at || newbornContextRow?.board_order_modified_at),
      save_count: resolvedSaveCount,
      repin_count: pickNullableNum(masterRecord?.repin_count, hubSerpRows[0]?.repin_count, dailyRows[0]?.repin_count),
      comment_count: Number(masterRecord?.comment_count || dailyRows[0]?.comment_count || hubSerpRows[0]?.comment_count || 0),
      share_count: Number(masterRecord?.share_count || dailyRows[0]?.share_count || hubSerpRows[0]?.share_count || 0),
      reaction_count: resolvedReactionCount,
      reactions: reactionsBreakdownObj,
      url_global_saves: resolvedUrlGlobalSaves,
      pin_share_of_article_saves: pinShareOfArticleSaves,
      daily_save_velocity: resolvedDailySaveVelocity,
      daily_repin_velocity: resolvedDailyRepinVelocity,
      delta_saves_24h: resolvedDeltaSaves24h,
      delta_repins_24h: resolvedDeltaRepins24h,
      gains_7d: computeWindowGain(7),
      is_day1_baseline: isDay1Baseline,
      _trajectoryStale24h: isTrajectoryStale24h,
      _repinStale24h: isRepinStale24h
    },
    seo: finalSeo,
    creator_summary: creatorSummary,
    domain_summary: domainSummary,
    dual_serp: {
      highest_rank: highestRank,
      best_auth_rank: bestAuthRank,
      best_guest_rank: bestGuestRank,
      last_crawled_at: resolveLatestSerpCrawledAt(hubSerpRows),
      active_count: activeSerpRows.length,
      displaced_count: rankingKeywords.length - activeSerpRows.length,
      ranking_keywords: rankingKeywords,
      daily_serp_history: formattedDailySerpHistory,
      popular_pins_history: formattedPopularPinsHistory,
      popular_pins_keywords: popularPinsKeywords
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

  return postProcessSanitizedDossier(sanitizeDossierTrajectory(preSanitizeDossier), range);
}
