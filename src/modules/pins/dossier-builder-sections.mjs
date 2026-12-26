/**
 * src/modules/pins/dossier-builder-sections.mjs
 *
 * Extracted section builders for `src/modules/pins/dossier-builder.mjs` (`< 210 NL`, 0 SCCs):
 * - SEO & taxonomy enrichment section (`buildDossierSeoSection`)
 * - Dual-SERP, daily SERP history & Popular Pins aggregation (`buildDossierDualSerpSection`)
 * - RFC-3 nullable engagement count resolver (`resolveDossierEngagementCounts`)
 * - Article save-share calculator (`computePinShareOfArticleSaves`)
 */

import { toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { isRedundantOrTruncatedSeoDescription } from '../../domain/pin-title-engine.mjs';
import {
  repoSafeIsoDate,
  sanitizeSeoDescriptionText
} from './dossier-normalizers.mjs';
import {
  buildPinCategoryRows,
  buildPinTagCooccurrencePairsAndTriplets,
  computePinTaxonomySummaryStats
} from './dossier-taxonomy.mjs';
import {
  pickFirstPositiveRank,
  pickMinPositiveRank
} from './dossier-creator-context.mjs';
import { resolveLatestSerpCrawledAt } from './dossier-builder-helpers.mjs';

function parseNonNegInt(val) {
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') return null;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

function maxNullableNonNegInt(...vals) {
  let best = null;
  for (const val of vals) {
    const n = parseNonNegInt(val);
    if (n !== null && (best === null || n > best)) best = n;
  }
  return best;
}

export function buildDossierSeoSection({
  cleanPinId,
  pin,
  seo,
  creativeDescription,
  finalVisualAnnotations,
  detailedAnnotations
}) {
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
  return {
    ...seo,
    seo_description: (cleanedSeoDesc && !isRedundantOrTruncatedSeoDescription(cleanedSeoDesc, creativeDescription))
      ? cleanedSeoDesc
      : null,
    pin_category_rows: pinCategoryRows,
    total_search_volume: taxStats.total_search_volume,
    resolved_count: taxStats.resolved_count,
    winning_tag_pairs,
    winning_tag_triplets
  };
}

export function resolveDossierEngagementCounts({
  pin,
  newbornContextRow,
  dailyRows,
  hubSerpRows,
  snapMeta,
  reactionsBreakdownObj,
  isHydrated
}) {
  const rawComment = maxNullableNonNegInt(
    pin?.comment_count,
    newbornContextRow?.comment_count,
    dailyRows[0]?.comment_count,
    hubSerpRows[0]?.comment_count
  );
  const rawShare = maxNullableNonNegInt(
    pin?.share_count,
    newbornContextRow?.share_count,
    dailyRows[0]?.share_count,
    hubSerpRows[0]?.share_count
  );

  let breakdownHasValue = false;
  let breakdownSum = 0;
  for (const [k, v] of Object.entries(reactionsBreakdownObj || {})) {
    if (k === 'total') continue;
    const n = parseNonNegInt(v);
    if (n !== null) {
      breakdownHasValue = true;
      breakdownSum += n;
    }
  }
  const reactionsFromBreakdown = breakdownHasValue ? breakdownSum : null;
  const legacyMetaReaction = typeof snapMeta?.reactions === 'number'
    ? parseNonNegInt(snapMeta.reactions)
    : parseNonNegInt(snapMeta?.reaction_count);
  const rawReaction = maxNullableNonNegInt(
    pin?.reaction_count,
    newbornContextRow?.reaction_count,
    dailyRows[0]?.reaction_count,
    hubSerpRows[0]?.reaction_count,
    reactionsFromBreakdown,
    legacyMetaReaction
  );

  const finalize = (rawVal) => {
    if (rawVal === null) return null;
    if (!isHydrated && rawVal === 0) return null;
    return rawVal;
  };

  return {
    comment_count: finalize(rawComment),
    share_count: finalize(rawShare),
    reaction_count: finalize(rawReaction)
  };
}

export function computePinShareOfArticleSaves({
  isLinkless,
  safeCreativeDestUrl,
  resolvedSaveCount,
  resolvedUrlGlobalSaves
}) {
  if (isLinkless || !safeCreativeDestUrl || resolvedSaveCount === null || resolvedUrlGlobalSaves === null || resolvedUrlGlobalSaves <= 0) {
    return null;
  }
  try {
    const parsedUrl = new URL(safeCreativeDestUrl);
    if ((parsedUrl.pathname || '').replace(/\/+$/, '').length > 0) {
      return Math.min(100, Math.round((resolvedSaveCount / resolvedUrlGlobalSaves) * 1000) / 10);
    }
  } catch (_) { /* ignore */ }
  return null;
}

export function buildDossierDualSerpSection({
  rankingKeywords,
  hubSerpRows,
  dailySerpHistoryRows,
  popularPinsHistoryRows
}) {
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

  return {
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
  };
}
