/**
 * src/modules/newborn/cluster-builder-scoring.mjs
 *
 * Pure keyword normalization, semantic overlap, typeahead query generation,
 * lookup target resolution, deterministic cluster merging/scoring, and
 * canonical seed Idea Page growth parity (`<= 418 NL`).
 */

import { normalizeWordLemma } from '../../domain/pin-intelligence-domain.mjs';
import { toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { decodeWireTextOnce, isWireDecoded, markWireDecoded } from '../../domain/wire-sanitizer.mjs';
import { normalizePinterestInterestId, slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { toIsoOrNull, toTimestampMs } from '../../utils.mjs';
import { OFFICIAL_L1_INTERESTS } from './settings-catalogs.mjs';
import { computeClusterKeywordScore, compareClusterRank } from './cluster-score-ssot.mjs';

export const TREND_TABS = Object.freeze(['growing', 'seasonal', 'monthly', 'yearly']);
const MAX_CLUSTER_FILTER_TERMS = 50;
const MAX_CLUSTER_FILTER_TERM_CHARS = 64;
const TRENDS_SOURCE_SET = new Set(['trends', 'trends_growing', 'trends_seasonal', 'trends_monthly', 'trends_yearly', 'trends_related']);
const IDEA_SOURCE_SET = new Set(['related_interest', 'idea_pivot', 'seo_related_interest', 'ideas_pivot']);
const BUBBLE_SOURCE_SET = new Set(['search_bubble', 'serp_capsule', 'pin_graph_capsule']);

export function computeClusterSourceCounts(rows = []) {
  const out = { trends: 0, typeahead: 0, idea_page: 0, search_bubbles: 0, verified_taxonomy: 0 };
  for (const r of (Array.isArray(rows) ? rows : [])) {
    if (!r || typeof r !== 'object') continue;
    const srcs = Array.isArray(r.sources) ? r.sources : [];
    if (srcs.some((s) => TRENDS_SOURCE_SET.has(s))) out.trends += 1;
    if (srcs.includes('typeahead')) out.typeahead += 1;
    if (srcs.some((s) => IDEA_SOURCE_SET.has(s))) out.idea_page += 1;
    if (srcs.some((s) => BUBBLE_SOURCE_SET.has(s))) out.search_bubbles += 1;
    if (Boolean(r.has_taxonomy && normalizePinterestInterestId(r.interest_id))) out.verified_taxonomy += 1;
  }
  return out;
}
const DEFAULT_SUFFIXES = Object.freeze(['ideas', 'easy', 'aesthetic', 'diy']);

const L1_MODIFIERS_BY_SLUG = Object.freeze({
  animals: ['ideas', 'care', 'cute', 'tips'], architecture: ['design', 'modern', 'ideas', 'plans'],
  art: ['drawing', 'painting', 'ideas', 'aesthetic'], beauty: ['makeup', 'skincare', 'ideas', 'tutorial'],
  design: ['graphic', 'layout', 'ideas', 'inspiration'], 'diy-and-crafts': ['diy', 'crafts', 'easy', 'tutorial'],
  education: ['study', 'worksheets', 'ideas', 'tips'], entertainment: ['movies', 'ideas', 'aesthetic', 'memes'],
  'event-planning': ['party', 'decor', 'ideas', 'checklist'], finance: ['budget', 'saving', 'tips', 'planner'],
  'food-and-drink': ['recipes', 'ideas', 'easy', 'healthy'], gardening: ['garden', 'plants', 'ideas', 'tips'],
  health: ['workout', 'wellness', 'healthy', 'tips'], 'home-decor': ['decor', 'ideas', 'aesthetic', 'diy'],
  'mens-fashion': ['outfits', 'style', 'casual', 'streetwear'], parenting: ['activities', 'tips', 'ideas', 'toddler'],
  quotes: ['quotes', 'aesthetic', 'short', 'inspirational'], sport: ['training', 'workouts', 'gear', 'drills'],
  travel: ['itinerary', 'places', 'guide', 'aesthetic'], vehicles: ['custom', 'build', 'interior', 'aesthetic'],
  weddings: ['wedding', 'decor', 'dresses', 'ideas'], 'womens-fashion': ['outfits', 'aesthetic', 'casual', 'style']
});

const L1_ALIAS_TO_SLUG = (() => {
  const map = new Map();
  const normKey = (v) => toSafePrimitiveString(v).toLowerCase().replace(/&/g, 'and').replace(/['’]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  for (const item of OFFICIAL_L1_INTERESTS) {
    const slug = String(item.slug || '').trim().toLowerCase();
    if (!slug) continue;
    map.set(slug, slug);
    map.set(slug.replace(/-/g, '_'), slug);
    map.set(normKey(item.label), slug);
  }
  const aliases = [
    ['food-and-drinks', 'food-and-drink'], ['918530398158', 'food-and-drink'],
    ['sports', 'sport'], ['919812032692', 'sport'],
    ['lawn-and-garden', 'gardening'], ['909983286710', 'gardening'],
    ['wedding', 'weddings'], ['903260720461', 'weddings'],
    ['fashion', 'womens-fashion'], ['948967005229', 'womens-fashion'],
    ['925056443165', 'animals'], ['918105274631', 'architecture'], ['961238559656', 'art'],
    ['935541271955', 'beauty'], ['902065567321', 'design'], ['934876475639', 'diy-and-crafts'],
    ['922134410098', 'education'], ['953061268473', 'entertainment'], ['941870572865', 'event-planning'],
    ['913207199297', 'finance'], ['898620064290', 'health'], ['935249274030', 'home-decor'],
    ['924581335376', 'mens-fashion'], ['920236059316', 'parenting'], ['948192800438', 'quotes'],
    ['908182459161', 'travel'], ['918093243960', 'vehicles']
  ];
  for (const [alias, target] of aliases) map.set(alias, target);
  return map;
})();

export function resolveCanonicalL1Slug(rawInterest) {
  const clean = toSafePrimitiveString(rawInterest).toLowerCase().replace(/&/g, 'and').replace(/['’]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (!clean || clean === 'all') return null;
  return L1_ALIAS_TO_SLUG.get(clean) || null;
}

function hasL1InterestConflict(entry, selectedL1) {
  const targetSlug = resolveCanonicalL1Slug(selectedL1);
  if (!targetSlug) return false;
  const crumbs = Array.isArray(entry?.seo_breadcrumbs) ? entry.seo_breadcrumbs : [];
  for (const raw of [crumbs[0], entry?.l1_interest, entry?.trends_l1_interest]) {
    const resolved = resolveCanonicalL1Slug(raw);
    if (resolved && resolved !== targetSlug) return true;
  }
  return false;
}

const SEMANTIC_STOP_WORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'for', 'of', 'in', 'on', 'to', 'with', 'at', 'by', 'from',
  'my', 'your', 'our', 'this', 'that', 'these', 'those', 'is', 'are', 'be',
  'idea', 'ideas', 'best', 'easy', 'simple', 'diy', 'cute', 'aesthetic', 'quick', 'homemade'
]);

export function normalizeClusterTerm(raw) {
  return toSafePrimitiveString(raw).replace(/\s+/g, ' ').trim().toLowerCase();
}

function extractSemanticLemmas(phrase) {
  const tokens = normalizeClusterTerm(phrase).split(/[^a-z0-9]+/).map((t) => normalizeWordLemma(t)).filter((t) => t.length >= 2);
  const meaningful = tokens.filter((t) => !SEMANTIC_STOP_WORDS.has(t));
  return new Set(meaningful.length > 0 ? meaningful : tokens);
}

/** Checks whether a 2nd-hop related interest shares a lemmatized semantic token with `seedKeyword`. */
export function hasSeedSemanticOverlap(seedKeyword, candidateKeyword) {
  const seedTokens = extractSemanticLemmas(seedKeyword);
  if (seedTokens.size === 0) return true;
  const candTokens = extractSemanticLemmas(candidateKeyword);
  if (candTokens.size === 0) return false;
  for (const tok of seedTokens) { if (candTokens.has(tok)) return true; }
  return false;
}

export function buildTypeaheadExpansionQueries(seedKeyword, l1Interest = 'all') {
  const seed = normalizeClusterTerm(seedKeyword);
  if (!seed) return [];
  const resolvedSlug = resolveCanonicalL1Slug(l1Interest);
  const isFoodContext = resolvedSlug === 'food-and-drink' ||
    (!resolvedSlug && /\b(soup|recipe|recipes|dinner|lunch|breakfast|meal|chicken|pasta|salad|cake|bake|baking|crockpot|air fryer|smoothie|dessert)\b/i.test(seed));
  const suffixes = (resolvedSlug && L1_MODIFIERS_BY_SLUG[resolvedSlug])
    ? L1_MODIFIERS_BY_SLUG[resolvedSlug]
    : (isFoodContext ? L1_MODIFIERS_BY_SLUG['food-and-drink'] : DEFAULT_SUFFIXES);
  const queries = [seed];
  for (const sfx of suffixes) { if (!seed.includes(sfx)) queries.push(`${seed} ${sfx}`); }
  return queries.slice(0, 5);
}

function pickNewerIso(a, b) {
  const ma = toTimestampMs(a);
  const mb = toTimestampMs(b);
  if (Number.isFinite(ma) && Number.isFinite(mb)) return toIsoOrNull(new Date(Math.max(ma, mb)));
  if (Number.isFinite(ma)) return toIsoOrNull(new Date(ma));
  if (Number.isFinite(mb)) return toIsoOrNull(new Date(mb));
  return null;
}

/**
 * Pure deduplicator & scorer that merges keyword records from Trends, Typeahead,
 * Idea Page Related Interests, Search Bubbles, and Global Knowledge SSOT into unified rows.
 */
export function mergeClusterKeywordEntries(entries = [], { excludeTerms = [], decodeText = true, l1Interest = 'all' } = {}) {
  const rawExclude = Array.isArray(excludeTerms) ? excludeTerms : String(excludeTerms || '').split(',');
  const excludeList = [];
  for (let i = 0; i < rawExclude.length && excludeList.length < MAX_CLUSTER_FILTER_TERMS; i++) {
    const clean = normalizeClusterTerm(rawExclude[i]).slice(0, MAX_CLUSTER_FILTER_TERM_CHARS);
    if (clean) excludeList.push(clean);
  }
  const bySlug = new Map();

  for (const raw of (Array.isArray(entries) ? entries : [])) {
    if (!raw) continue;
    const rawTerm = decodeText
      ? decodeWireTextOnce(raw.keyword || raw.expanded_term || raw.term || raw.name || '', isWireDecoded(raw))
      : toSafePrimitiveString(raw.keyword || raw.expanded_term || raw.term || raw.name || '');
    const term = normalizeClusterTerm(rawTerm);
    if (!term || term.length < 2) continue;
    if (excludeList.length > 0 && excludeList.some((exc) => term.includes(exc))) continue;

    const dedupeKey = slugifyInterestTerm(term) || term;
    const incomingSources = Array.isArray(raw.sources) ? raw.sources : (raw.source ? [raw.source] : []);
    const incomingSourcesList = incomingSources.map((s) => String(s || '').trim().toLowerCase()).filter(Boolean);

    let entry = bySlug.get(dedupeKey);
    if (!entry) {
      const baseEntry = {
        keyword: term, sources: [], trend_tabs: [], volume: null, formatted_volume: null,
        has_taxonomy: false, is_related_interest: false, is_search_bubble: false,
        interest_id: null, idea_url: null, weekly_change: null, monthly_change: null, yearly_change: null,
        has_prediction: false, metrics_checked: false, predicted_peak_date: null, predicted_90d_growth: null, is_predicted_peak_rising: false,
        l1_interest: null, seo_breadcrumbs: [], volume_enriched: false, volume_rechecked_v2: false,
        volume_error: false, volume_error_reason: null, trends_search_count: null, cluster_score: 0,
        last_enriched_at: null
      };
      entry = decodeText ? markWireDecoded(baseEntry) : baseEntry;
      bySlug.set(dedupeKey, entry);
    } else if (incomingSourcesList.includes('seed')) {
      entry.keyword = term;
    } else if (!entry.sources.includes('seed') && entry.keyword.includes('-') && !term.includes('-')) {
      entry.keyword = term;
    }

    for (const cleanS of incomingSourcesList) {
      if (cleanS && !entry.sources.includes(cleanS)) entry.sources.push(cleanS);
    }

    const incomingTabs = Array.isArray(raw.trend_tabs) ? raw.trend_tabs : (raw.trend_type ? [raw.trend_type] : []);
    for (const t of incomingTabs) {
      const cleanT = String(t || '').trim().toLowerCase();
      if (cleanT && !entry.trend_tabs.includes(cleanT)) entry.trend_tabs.push(cleanT);
    }

    if (raw.volume !== null && raw.volume !== undefined && Number.isFinite(Number(raw.volume))) {
      const vol = Math.max(0, Math.round(Number(raw.volume)));
      entry.volume = entry.volume !== null ? Math.max(entry.volume, vol) : vol;
      entry.formatted_volume = entry.volume > 0 ? entry.volume.toLocaleString('en-US') : null;
    }
    const validRawId = normalizePinterestInterestId(raw.interest_id);
    if (validRawId && !entry.interest_id) entry.interest_id = validRawId;
    if (raw.idea_url && !entry.idea_url) entry.idea_url = String(raw.idea_url).trim();
    if (Boolean(entry.interest_id) || (raw.has_taxonomy === true && (raw.interest_id === undefined || raw.interest_id === null))) {
      entry.has_taxonomy = true;
    }
    if (raw.is_related_interest === true || entry.sources.includes('related_interest') || entry.sources.includes('idea_pivot')) {
      entry.is_related_interest = true;
    }
    if (
      raw.is_search_bubble === true ||
      entry.sources.includes('search_bubble') ||
      entry.sources.includes('serp_capsule') ||
      entry.sources.includes('pin_graph_capsule')
    ) {
      entry.is_search_bubble = true;
    }

    const incomingIsOfficialTrends = raw.growth_source === 'top_trends_filtered' ||
      (raw.growth_source !== 'prefix_match' && raw.growth_source !== 'metrics' && incomingSourcesList.includes('trends'));
    const incomingIsLive = raw.from_cache !== true;
    const mergeGrowthPriority = (field) => {
      if (raw[field] === null || raw[field] === undefined || !Number.isFinite(Number(raw[field]))) return;
      const val = Math.round(Number(raw[field]));
      const prev = entry[field];
      const prevOfficial = Boolean(entry._officialGrowth?.[field]);
      const prevLive = Boolean(entry._liveGrowth?.[field]);
      if (prev === null || prev === undefined) {
        entry[field] = val;
        entry._officialGrowth = { ...(entry._officialGrowth || {}), [field]: incomingIsOfficialTrends };
        entry._liveGrowth = { ...(entry._liveGrowth || {}), [field]: incomingIsLive };
      } else if (prevOfficial && !incomingIsOfficialTrends) {
        return;
      } else if (!prevOfficial && incomingIsOfficialTrends) {
        entry[field] = val;
        entry._officialGrowth = { ...(entry._officialGrowth || {}), [field]: true };
        entry._liveGrowth = { ...(entry._liveGrowth || {}), [field]: incomingIsLive };
      } else if (incomingIsLive && !prevLive) {
        entry[field] = Math.max(prev, val);
        entry._liveGrowth = { ...(entry._liveGrowth || {}), [field]: true };
      } else if (!incomingIsLive && prevLive) {
        // Keep live breakout over cached fallback
      } else {
        entry[field] = Math.max(prev, val);
      }
    };
    mergeGrowthPriority('weekly_change');
    mergeGrowthPriority('monthly_change');
    mergeGrowthPriority('yearly_change');

    if (raw.metrics_checked === true) entry.metrics_checked = true;
    if (raw.has_prediction === true) { entry.has_prediction = true; entry.metrics_checked = true; }
    if (raw.predicted_peak_date && (!entry.predicted_peak_date || (incomingIsLive && !entry._livePredPeak))) {
      entry.predicted_peak_date = String(raw.predicted_peak_date).trim();
      entry._livePredPeak = incomingIsLive;
      entry.has_prediction = true;
    }
    if (raw.predicted_90d_growth !== null && raw.predicted_90d_growth !== undefined && Number.isFinite(Number(raw.predicted_90d_growth))) {
      const nextPred = Number(raw.predicted_90d_growth);
      if (entry.predicted_90d_growth === null || (incomingIsLive && !entry._livePredGrowth)) {
        entry.predicted_90d_growth = nextPred;
        entry._livePredGrowth = incomingIsLive;
      } else if (incomingIsLive === Boolean(entry._livePredGrowth)) {
        entry.predicted_90d_growth = Math.max(entry.predicted_90d_growth, nextPred);
      }
      entry.has_prediction = true;
    }
    if (raw.is_predicted_peak_rising === true) {
      entry.is_predicted_peak_rising = true;
      entry.has_prediction = true;
    }
    if (raw.l1_interest && (!entry.l1_interest || raw.l1_interest_from_cache === true)) {
      entry.l1_interest = String(raw.l1_interest).trim().toLowerCase();
    }
    if (Array.isArray(raw.seo_breadcrumbs) && raw.seo_breadcrumbs.length > 0 && (!Array.isArray(entry.seo_breadcrumbs) || entry.seo_breadcrumbs.length === 0)) {
      entry.seo_breadcrumbs = raw.seo_breadcrumbs.map((b) => toSafePrimitiveString(b).trim()).filter(Boolean);
    }
    if (raw.volume_enriched === true) {
      entry.volume_enriched = true;
      entry.volume_error = false;
      entry.volume_error_reason = null;
    } else if (raw.volume_error === true && !entry.volume_enriched) {
      entry.volume_error = true;
      if (raw.volume_error_reason) entry.volume_error_reason = String(raw.volume_error_reason).slice(0, 64);
    }
    if (raw.volume_rechecked_v2 === true) entry.volume_rechecked_v2 = true;
    if (raw.last_enriched_at) entry.last_enriched_at = pickNewerIso(entry.last_enriched_at, raw.last_enriched_at);
    if (raw.trends_search_count !== null && raw.trends_search_count !== undefined && Number.isFinite(Number(raw.trends_search_count))) {
      const tsc = Math.max(0, Math.round(Number(raw.trends_search_count)));
      entry.trends_search_count = entry.trends_search_count !== null ? Math.max(entry.trends_search_count, tsc) : tsc;
    }
    if (Number.isFinite(Number(raw._ta_rank)) && Number(raw._ta_rank) > 0) {
      const r = Number(raw._ta_rank);
      entry._ta_rank = entry._ta_rank > 0 ? Math.min(entry._ta_rank, r) : r;
    }
  }

  const targetL1Slug = resolveCanonicalL1Slug(l1Interest);
  const results = [];
  for (const row of bySlug.values()) {
    if (targetL1Slug && !row.sources.includes('seed') && hasL1InterestConflict(row, targetL1Slug)) continue;
    row.cluster_score = computeClusterKeywordScore(row);
    delete row._ta_rank;
    delete row._liveGrowth;
    delete row._officialGrowth;
    delete row._livePredPeak;
    delete row._livePredGrowth;
    results.push(row);
  }

  results.sort((a, b) => compareClusterRank(a, b, 'desc'));
  return results;
}

export function resolveInterestLookupTarget(row) {
  const rawIdeaUrl = String(row?.idea_url || '').trim();
  const explicitId = normalizePinterestInterestId(row?.interest_id);
  let urlSlug = '';
  let urlId = null;
  if (rawIdeaUrl) {
    const match = rawIdeaUrl.match(/\/ideas\/([^/?#]+)(?:\/(\d+))?/i);
    if (match) {
      try { urlSlug = decodeURIComponent(match[1] || '').trim(); } catch (_) { urlSlug = String(match[1] || '').trim(); }
      urlId = normalizePinterestInterestId(match[2]);
    }
  }
  const interestId = explicitId || urlId || '';
  const slug = urlSlug || slugifyInterestTerm(row?.keyword || '');
  const sourceUrl = interestId && slug
    ? `/ideas/${encodeURIComponent(slug)}/${encodeURIComponent(interestId)}/`
    : (slug ? `/ideas/${encodeURIComponent(slug)}/` : '');
  return { slug, interestId, sourceUrl };
}

function buildFallbackSeedIdeaPage(existingIdeaPage, seedTerm, enrichedSeedRow, discoveredRelated = []) {
  const validId = normalizePinterestInterestId(enrichedSeedRow.interest_id);
  if (!validId) return existingIdeaPage && typeof existingIdeaPage === 'object' ? { ...existingIdeaPage } : {};
  const seedSlug = slugifyInterestTerm(seedTerm);
  const seedUrlMatch = String(enrichedSeedRow.idea_url || '').match(/\/ideas\/([^/?#]+)/i);
  let seedUrlName = seedSlug;
  if (seedUrlMatch?.[1]) {
    try { seedUrlName = decodeURIComponent(seedUrlMatch[1]); } catch (_) { seedUrlName = seedUrlMatch[1]; }
  }
  const seedVol = Number(enrichedSeedRow.volume || 0);
  const existingRelated = Array.isArray(existingIdeaPage?.related_interests) && existingIdeaPage.related_interests.length > 0
    ? existingIdeaPage.related_interests
    : discoveredRelated.map((r) => ({ name: r.keyword, key: r.keyword, id: normalizePinterestInterestId(r.interest_id), url: r.idea_url || '' }));

  return {
    ...(existingIdeaPage && typeof existingIdeaPage === 'object' ? existingIdeaPage : {}),
    found: true, term: seedTerm, id: validId, key: seedTerm, url_name: seedUrlName,
    idea_url: enrichedSeedRow.idea_url || `https://www.pinterest.com/ideas/${encodeURIComponent(seedUrlName)}/${encodeURIComponent(validId)}/`,
    internal_search_count: seedVol, formatted_volume: seedVol > 0 ? seedVol.toLocaleString('en-US') : null,
    weekly_change: enrichedSeedRow.weekly_change ?? existingIdeaPage?.weekly_change ?? null,
    monthly_change: enrichedSeedRow.monthly_change ?? existingIdeaPage?.monthly_change ?? null,
    yearly_change: enrichedSeedRow.yearly_change ?? existingIdeaPage?.yearly_change ?? null,
    predicted_90d_growth: enrichedSeedRow.predicted_90d_growth ?? existingIdeaPage?.predicted_90d_growth ?? null,
    predicted_peak_date: enrichedSeedRow.predicted_peak_date ?? existingIdeaPage?.predicted_peak_date ?? null,
    last_enriched_at: enrichedSeedRow.last_enriched_at ?? existingIdeaPage?.last_enriched_at ?? null,
    related_interests: existingRelated
  };
}

/**
 * Synchronizes seed `idea_page` growth, 90d forecast & volume fields from canonical `enrichedSeedRow`
 * (`mergeGrowthPriority` SSOT) so Idea Page Header === Cluster Table Row #1 100%.
 */
export function syncSeedIdeaPageFromCanonicalRow(existingIdeaPage, seedTerm, enrichedSeedRow, discoveredRelated = []) {
  const base = existingIdeaPage && typeof existingIdeaPage === 'object' ? { ...existingIdeaPage } : {};
  if (!enrichedSeedRow || typeof enrichedSeedRow !== 'object') return base;
  const hydrated = (!base.found && normalizePinterestInterestId(enrichedSeedRow.interest_id) && enrichedSeedRow.has_taxonomy)
    ? buildFallbackSeedIdeaPage(base, seedTerm, enrichedSeedRow, discoveredRelated)
    : base;
  const seedVol = Number(enrichedSeedRow.volume || 0);
  if (seedVol > 0) {
    hydrated.internal_search_count = seedVol;
    hydrated.formatted_volume = seedVol.toLocaleString('en-US');
  }
  if (enrichedSeedRow.weekly_change !== null && enrichedSeedRow.weekly_change !== undefined) hydrated.weekly_change = enrichedSeedRow.weekly_change;
  if (enrichedSeedRow.monthly_change !== null && enrichedSeedRow.monthly_change !== undefined) hydrated.monthly_change = enrichedSeedRow.monthly_change;
  if (enrichedSeedRow.yearly_change !== null && enrichedSeedRow.yearly_change !== undefined) hydrated.yearly_change = enrichedSeedRow.yearly_change;
  if (enrichedSeedRow.predicted_90d_growth !== null && enrichedSeedRow.predicted_90d_growth !== undefined) hydrated.predicted_90d_growth = enrichedSeedRow.predicted_90d_growth;
  if (enrichedSeedRow.predicted_peak_date) hydrated.predicted_peak_date = enrichedSeedRow.predicted_peak_date;
  if (enrichedSeedRow.last_enriched_at) hydrated.last_enriched_at = enrichedSeedRow.last_enriched_at;
  return hydrated;
}
