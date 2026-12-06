/**
 * src/modules/keywords/expansion-mappers.mjs
 *
 * Pure mappers, normalizers, and capsule combiners extracted from `expansion-engine.mjs`
 * to keep both modules well below the `< 485` LOC ceiling (`< 230 LOC`).
 */

import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { sanitizeKeywordWireUrl, sanitizeKeywordMetadataUrls } from './displaced-and-tombstones.mjs';

export const VALID_EXPANSION_SOURCE_TYPES = Object.freeze([
  'serp_capsule',
  'pin_graph_capsule',
  'seo_related_interest',
  'ideas_pivot',
  'trends_growing',
  'trends_seasonal',
  'trends_monthly',
  'trends_yearly',
  'trends_related',
  'typeahead',
  'zero_query'
]);

export const SOURCE_TYPE_SET = new Set(VALID_EXPANSION_SOURCE_TYPES);
export const ROUTING_STATUS_SET = new Set(['suggested', 'queued_newborn', 'tracked_keyword', 'dismissed']);

export function cleanTermText(raw, maxLen = 250) {
  return decodeHtmlEntities(String(raw || '')).replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

export function normalizeCountryCode(country) {
  const c = String(country || 'US').trim().toUpperCase();
  return /^[A-Z]{2}$/.test(c) ? c : 'US';
}

export function clampHopDepth(val, fallback = 1) {
  const n = Number(val);
  return Number.isFinite(n) ? Math.max(0, Math.min(2, Math.trunc(n))) : fallback;
}

export function toNullableNumber(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

export function toNullableInt(val) {
  const n = toNullableNumber(val);
  return n === null ? null : Math.trunc(n);
}

function tokenizeWords(text) {
  return String(text || '').toLowerCase().replace(/[^\p{L}\p{N}\s'-]+/gu, ' ').split(/\s+/).filter(Boolean);
}

/**
 * Deterministic Pinterest Guided Search Capsule combiner.
 * - `mode = 'raw_capsule'`: returns the cleaned guide term verbatim.
 * - `mode = 'smart_compound'` (default): combines `seed` and `guide` while deduplicating
 *   overlapping tokens deterministically.
 */
export function formatCapsuleTerm(seed, guide, mode = 'smart_compound') {
  const cleanSeed = cleanTermText(seed, 160).toLowerCase();
  const rawGuide = (guide && typeof guide === 'object')
    ? (guide.display || guide.display_label || guide.term || guide.name || '')
    : guide;
  const cleanGuide = cleanTermText(rawGuide, 160).toLowerCase();
  if (!cleanGuide) return cleanSeed;
  if (String(mode || 'smart_compound').trim().toLowerCase() === 'raw_capsule') return cleanGuide;
  if (!cleanSeed) return cleanGuide;

  const seedTokens = tokenizeWords(cleanSeed);
  const guideTokens = tokenizeWords(cleanGuide);
  if (seedTokens.length === 0) return cleanGuide;
  if (guideTokens.length === 0) return cleanSeed;

  const seedPhrase = seedTokens.join(' ');
  const guidePhrase = guideTokens.join(' ');
  if (guidePhrase === seedPhrase || (` ${guidePhrase} `).includes(` ${seedPhrase} `)) return guidePhrase;
  if ((` ${seedPhrase} `).includes(` ${guidePhrase} `)) return seedPhrase;

  const seen = new Set(seedTokens);
  const merged = [...seedTokens];
  for (const tok of guideTokens) {
    if (!seen.has(tok)) {
      seen.add(tok);
      merged.push(tok);
    }
  }
  return merged.join(' ').slice(0, 240);
}

/**
 * Extracts normalized search guides from Pinterest `BaseSearchResource/get` responses
 * across `rankedGuides`, `guides`, and `search_guides`.
 */
export function extractRankedGuidesFromSearchResponse(resourceResponse) {
  const rr = resourceResponse && typeof resourceResponse === 'object' ? resourceResponse : {};
  const rawList = rr.rankedGuides || rr.guides || rr.search_guides || rr.data?.guides || rr.data?.rankedGuides || [];
  if (!Array.isArray(rawList) || rawList.length === 0) return [];

  const guides = [];
  for (let idx = 0; idx < rawList.length; idx++) {
    const g = rawList[idx];
    if (!g) continue;
    const rawTerm = typeof g === 'string' ? g : (g.term || g.display || g.display_name || g.name || g.query || '');
    const term = cleanTermText(rawTerm, 180);
    if (!term) continue;
    guides.push({
      term,
      display_label: cleanTermText(typeof g === 'string' ? g : (g.display || g.display_name || g.name || g.term || term), 180) || term,
      score: toNullableNumber(typeof g === 'object' ? (g.score ?? g.rank_score ?? g.weight) : null) ?? 0,
      dominant_color: typeof g === 'object' && typeof g.dominant_color === 'string' && g.dominant_color.trim()
        ? g.dominant_color.trim().slice(0, 32)
        : null,
      image_url: typeof g === 'object'
        ? String(g.image_url || g.image_medium_url || g.thumbnail_url || '').trim() || null
        : null,
      display_order: typeof g === 'object' && Number.isFinite(Number(g.position)) ? Math.trunc(Number(g.position)) : idx
    });
  }
  return guides;
}

export function buildRankedGuideExpansionItems(cleanSeed, guides = [], { mode = 'smart_compound', sourceType = 'serp_capsule' } = {}) {
  return (Array.isArray(guides) ? guides : []).map((g, idx) => {
    const rawGuideTerm = typeof g === 'string' ? g : (g?.term || g?.display_label || g?.display || g?.expanded_term || '');
    const formatted = formatCapsuleTerm(cleanSeed, rawGuideTerm, mode);
    if (!formatted) return null;
    return {
      seed_term: cleanSeed,
      expanded_term: formatted,
      display_label: cleanTermText(typeof g === 'string' ? g : (g?.display_label || g?.display || g?.term || formatted), 200),
      source_type: sourceType,
      expansion_score: toNullableNumber(typeof g === 'object' ? g?.score : null) ?? 0,
      dominant_color: typeof g === 'object' ? (g?.dominant_color || null) : null,
      image_url: typeof g === 'object' ? (g?.image_url || null) : null,
      metadata: {
        capsule_mode: mode,
        raw_guide: cleanTermText(rawGuideTerm, 180),
        display_order: typeof g === 'object' && Number.isFinite(Number(g?.display_order)) ? Math.trunc(Number(g.display_order)) : idx
      }
    };
  }).filter(Boolean);
}

/**
 * Maps `seo_related_interests` and `ideas_pivots` (including `{ full_name, label, url, id }` shapes)
 * while preserving `search_volume`.
 */
export function buildInterestExpansionItems(cleanSeed, relatedInterests = [], ideasPivots = []) {
  const mapEntry = (raw, sourceType, forceTax) => {
    const term = cleanTermText(
      typeof raw === 'string'
        ? raw
        : (raw?.name || raw?.full_name || raw?.label || raw?.term || raw?.keyword || raw?.expanded_term || ''),
      200
    );
    if (!term) return null;
    const obj = typeof raw === 'object' && raw !== null ? raw : {};
    const vol = toNullableInt(obj.search_volume ?? obj.internal_search_count ?? obj.volume);
    return {
      seed_term: cleanSeed,
      expanded_term: term.toLowerCase(),
      display_label: cleanTermText(obj.display_label || obj.label || term, 200) || term,
      source_type: sourceType,
      interest_id: obj.id || obj.interest_id || null,
      idea_url: obj.url || obj.idea_url || null,
      search_volume: vol,
      has_taxonomy: forceTax || Boolean(obj.id || obj.interest_id),
      expansion_score: toNullableNumber(obj.score ?? vol) ?? 1
    };
  };

  return [
    ...(Array.isArray(relatedInterests) ? relatedInterests : []).map((r) => mapEntry(r, 'seo_related_interest', true)),
    ...(Array.isArray(ideasPivots) ? ideasPivots : []).map((p) => mapEntry(p, 'ideas_pivot', false))
  ].filter(Boolean);
}

export function buildTypeaheadExpansionItems(cleanSeed, suggestions = [], sourceType = 'typeahead') {
  const safeType = SOURCE_TYPE_SET.has(sourceType) ? sourceType : 'typeahead';
  return (Array.isArray(suggestions) ? suggestions : []).map((s, idx) => {
    const term = cleanTermText(
      typeof s === 'string' ? s : (s?.term || s?.expanded_term || s?.query || s?.keyword || ''),
      200
    );
    if (!term) return null;
    return {
      seed_term: cleanSeed,
      expanded_term: term.toLowerCase(),
      display_label: term,
      source_type: safeType,
      expansion_score: Math.max(1, suggestions.length - idx),
      metadata: { rank: idx + 1 }
    };
  }).filter(Boolean);
}

export function buildTrendsExpansionItems(cleanSeed, items = [], { sourceType = 'trends_related', l1Interest = null } = {}) {
  const safeType = SOURCE_TYPE_SET.has(sourceType) ? sourceType : 'trends_related';
  return (Array.isArray(items) ? items : []).map((it) => {
    const term = cleanTermText(
      typeof it === 'string' ? it : (it?.term || it?.expanded_term || it?.keyword || it?.name || ''),
      200
    );
    if (!term) return null;
    const obj = typeof it === 'object' && it !== null ? it : {};
    return {
      seed_term: cleanSeed,
      expanded_term: term.toLowerCase(),
      display_label: term,
      source_type: SOURCE_TYPE_SET.has(obj.source_type) ? obj.source_type : safeType,
      l1_interest: obj.l1_interest || l1Interest || null,
      search_volume: toNullableInt(obj.search_volume ?? obj.volume ?? obj.normalized_volume),
      weekly_change: toNullableNumber(obj.weekly_change ?? obj.week_over_week),
      monthly_change: toNullableNumber(obj.monthly_change ?? obj.month_over_month),
      yearly_change: toNullableNumber(obj.yearly_change ?? obj.year_over_year),
      predicted_90d_growth: toNullableNumber(obj.predicted_90d_growth),
      predicted_peak_date: obj.predicted_peak_date || null,
      seasonality_score: toNullableNumber(obj.seasonality_score),
      expansion_score: toNullableNumber(obj.expansion_score ?? obj.trend_score ?? obj.score) ?? 0
    };
  }).filter(Boolean);
}

export function sanitizeExpansionRow(row) {
  if (!row || typeof row !== 'object') return row;
  return {
    ...row,
    term: row.expanded_term,
    display_label: row.display_label != null ? decodeHtmlEntities(String(row.display_label)) : row.display_label,
    idea_url: row.idea_url ? (sanitizeKeywordWireUrl(String(row.idea_url), { allowRelative: true }) || null) : row.idea_url,
    image_url: row.image_url ? (sanitizeKeywordWireUrl(String(row.image_url)) || null) : row.image_url,
    metadata: (row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata))
      ? sanitizeKeywordMetadataUrls(row.metadata)
      : row.metadata
  };
}
