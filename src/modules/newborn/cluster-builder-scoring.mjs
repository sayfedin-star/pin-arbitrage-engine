/**
 * src/modules/newborn/cluster-builder-scoring.mjs
 *
 * Pure keyword normalization, semantic overlap, typeahead query generation,
 * lookup target resolution, and deterministic cluster entry merging/scoring (`< 500 LOC`).
 */

import { normalizeWordLemma } from '../../domain/pin-intelligence-domain.mjs';
import { toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { decodeWireTextOnce, isWireDecoded, markWireDecoded } from '../../domain/wire-sanitizer.mjs';
import { slugifyInterestTerm } from '../keywords/trends-service.mjs';

export const TREND_TABS = Object.freeze(['growing', 'seasonal', 'monthly', 'yearly']);

const FOOD_SUFFIXES = Object.freeze(['recipes', 'ideas', 'easy', 'healthy']);
const DEFAULT_SUFFIXES = Object.freeze(['ideas', 'easy', 'aesthetic', 'diy']);

const SEMANTIC_STOP_WORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'for', 'of', 'in', 'on', 'to', 'with', 'at', 'by', 'from',
  'my', 'your', 'our', 'this', 'that', 'these', 'those', 'is', 'are', 'be',
  'idea', 'ideas', 'best', 'easy', 'simple', 'diy', 'cute', 'aesthetic', 'quick', 'homemade'
]);

export function normalizeClusterTerm(raw) {
  return toSafePrimitiveString(raw)
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function extractSemanticLemmas(phrase) {
  const tokens = normalizeClusterTerm(phrase)
    .split(/[^a-z0-9]+/)
    .map((t) => normalizeWordLemma(t))
    .filter((t) => t.length >= 2);
  const meaningful = tokens.filter((t) => !SEMANTIC_STOP_WORDS.has(t));
  return new Set(meaningful.length > 0 ? meaningful : tokens);
}

/**
 * Checks whether a 2nd-hop related interest shares at least one lemmatized core semantic token
 * with the cluster's `seedKeyword`, blocking off-topic hops.
 */
export function hasSeedSemanticOverlap(seedKeyword, candidateKeyword) {
  const seedTokens = extractSemanticLemmas(seedKeyword);
  if (seedTokens.size === 0) return true;
  const candTokens = extractSemanticLemmas(candidateKeyword);
  if (candTokens.size === 0) return false;
  for (const tok of seedTokens) {
    if (candTokens.has(tok)) return true;
  }
  return false;
}

export function buildTypeaheadExpansionQueries(seedKeyword, l1Interest = 'all') {
  const seed = normalizeClusterTerm(seedKeyword);
  if (!seed) return [];
  const cleanInterest = toSafePrimitiveString(l1Interest || 'all').trim().toLowerCase() || 'all';
  const isFoodContext = ['food-and-drink', 'food-and-drinks', 'food_and_drink', 'food_and_drinks', '918530398158'].includes(cleanInterest) ||
    /\b(soup|recipe|recipes|dinner|lunch|breakfast|meal|chicken|pasta|salad|cake|bake|baking|crockpot|air fryer|smoothie|dessert)\b/i.test(seed);
  const suffixes = isFoodContext ? FOOD_SUFFIXES : DEFAULT_SUFFIXES;
  const queries = [seed];
  for (const sfx of suffixes) {
    if (!seed.includes(sfx)) {
      queries.push(`${seed} ${sfx}`);
    }
  }
  return queries.slice(0, 5);
}

/**
 * Pure deduplicator & scorer that merges keyword records from Trends, Typeahead,
 * Idea Page Related Interests, and Seed into unified Keyword Explorer rows.
 */
export function mergeClusterKeywordEntries(entries = [], { excludeTerms = [], decodeText = true } = {}) {
  const excludeList = (Array.isArray(excludeTerms) ? excludeTerms : String(excludeTerms || '').split(','))
    .map(normalizeClusterTerm)
    .filter(Boolean);

  const byTerm = new Map();

  for (const raw of (Array.isArray(entries) ? entries : [])) {
    if (!raw) continue;
    const rawTerm = decodeText
      ? decodeWireTextOnce(raw.keyword || raw.expanded_term || raw.term || raw.name || '', isWireDecoded(raw))
      : toSafePrimitiveString(raw.keyword || raw.expanded_term || raw.term || raw.name || '');
    const term = normalizeClusterTerm(rawTerm);
    if (!term || term.length < 2) continue;
    if (excludeList.length > 0 && excludeList.some((exc) => term.includes(exc))) continue;

    let entry = byTerm.get(term);
    if (!entry) {
      const baseEntry = {
        keyword: term,
        sources: [],
        trend_tabs: [],
        volume: null,
        formatted_volume: null,
        has_taxonomy: false,
        is_related_interest: false,
        is_search_bubble: false,
        interest_id: null,
        idea_url: null,
        weekly_change: null,
        monthly_change: null,
        yearly_change: null,
        has_prediction: false,
        predicted_peak_date: null,
        predicted_90d_growth: null,
        is_predicted_peak_rising: false,
        l1_interest: null,
        volume_enriched: false,
        volume_rechecked_v2: false,
        volume_error: false,
        volume_error_reason: null,
        trends_search_count: null,
        cluster_score: 0
      };
      entry = decodeText ? markWireDecoded(baseEntry) : baseEntry;
      byTerm.set(term, entry);
    }

    const incomingSources = Array.isArray(raw.sources) ? raw.sources : (raw.source ? [raw.source] : []);
    for (const s of incomingSources) {
      const cleanS = String(s || '').trim().toLowerCase();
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
      entry.formatted_volume = entry.volume > 0 ? entry.volume.toLocaleString('en-US') : '0';
    }
    if (raw.interest_id && !entry.interest_id) entry.interest_id = String(raw.interest_id).trim();
    if (raw.idea_url && !entry.idea_url) entry.idea_url = String(raw.idea_url).trim();
    if (raw.has_taxonomy === true || Boolean(entry.interest_id && entry.interest_id !== '0')) entry.has_taxonomy = true;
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

    const incomingIsLive = raw.from_cache !== true;
    const mergeGrowthPriority = (field) => {
      if (raw[field] === null || raw[field] === undefined || !Number.isFinite(Number(raw[field]))) return;
      const val = Math.round(Number(raw[field]));
      const prev = entry[field];
      const prevLive = Boolean(entry._liveGrowth?.[field]);
      if (prev === null || prev === undefined) {
        entry[field] = val;
        entry._liveGrowth = { ...(entry._liveGrowth || {}), [field]: incomingIsLive };
      } else if (incomingIsLive && !prevLive) {
        entry[field] = Math.max(prev, val);
        entry._liveGrowth = { ...(entry._liveGrowth || {}), [field]: true };
      } else if (!incomingIsLive && prevLive) {
        // Never allow stale cached rows to overwrite live breakout metrics
      } else {
        entry[field] = Math.max(prev, val);
      }
    };
    mergeGrowthPriority('weekly_change');
    mergeGrowthPriority('monthly_change');
    mergeGrowthPriority('yearly_change');

    if (raw.has_prediction === true) entry.has_prediction = true;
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
    if (raw.l1_interest && !entry.l1_interest) entry.l1_interest = String(raw.l1_interest).trim().toLowerCase();
    if (raw.volume_enriched === true) {
      entry.volume_enriched = true;
      entry.volume_error = false;
      entry.volume_error_reason = null;
    } else if (raw.volume_error === true && !entry.volume_enriched) {
      entry.volume_error = true;
      if (raw.volume_error_reason) entry.volume_error_reason = String(raw.volume_error_reason).slice(0, 120);
    }
    if (raw.volume_rechecked_v2 === true) entry.volume_rechecked_v2 = true;
    if (raw.trends_search_count !== null && raw.trends_search_count !== undefined && Number.isFinite(Number(raw.trends_search_count))) {
      const tsc = Math.max(0, Math.round(Number(raw.trends_search_count)));
      entry.trends_search_count = entry.trends_search_count !== null ? Math.max(entry.trends_search_count, tsc) : tsc;
    }
    if (Number.isFinite(Number(raw._ta_rank)) && Number(raw._ta_rank) > 0) {
      const r = Number(raw._ta_rank);
      entry._ta_rank = entry._ta_rank > 0 ? Math.min(entry._ta_rank, r) : r;
    }
  }

  const results = Array.from(byTerm.values()).map((row) => {
    const volScore = row.volume && row.volume > 0 ? Math.min(45, Math.log10(row.volume + 10) * 7.5) : 0;
    const momBonus = row.monthly_change != null ? Math.max(-10, Math.min(25, row.monthly_change * 0.25)) : 0;
    const wowBonus = row.weekly_change != null ? Math.max(-5, Math.min(12, row.weekly_change * 0.3)) : 0;
    const sourceBonus = Math.min(18, row.sources.length * 5) + (row.sources.includes('trends') ? 6 : 0) + (row.trend_tabs.length > 1 ? Math.min(8, (row.trend_tabs.length - 1) * 3) : 0);
    const taxonomyBonus = row.has_taxonomy ? 8 : 0;
    const relatedBonus = row.is_related_interest ? 5 : 0;
    const bubbleBonus = row.is_search_bubble ? 4 : 0;
    const peakBonus = row.is_predicted_peak_rising ? 10 : (row.has_prediction ? 4 : 0);
    const rankBonus = row._ta_rank > 0 ? Math.max(0, 6 - row._ta_rank * 0.5) : 0;
    row.cluster_score = Math.round(Math.max(0, Math.min(100, volScore + momBonus + wowBonus + sourceBonus + taxonomyBonus + relatedBonus + bubbleBonus + peakBonus + rankBonus)) * 10) / 10;
    delete row._ta_rank;
    delete row._liveGrowth;
    delete row._livePredPeak;
    delete row._livePredGrowth;
    return row;
  });

  results.sort((a, b) => {
    const aHasVol = a.volume !== null && a.volume > 0 ? 1 : 0;
    const bHasVol = b.volume !== null && b.volume > 0 ? 1 : 0;
    if (bHasVol !== aHasVol) return bHasVol - aHasVol;
    if ((b.volume || 0) !== (a.volume || 0)) return (b.volume || 0) - (a.volume || 0);
    if ((b.cluster_score || 0) !== (a.cluster_score || 0)) return (b.cluster_score || 0) - (a.cluster_score || 0);
    return a.keyword.localeCompare(b.keyword);
  });

  return results;
}

/**
 * Extracts official Pinterest interest slug + ID from an existing row's `idea_url` / `interest_id`,
 * falling back to Unicode-safe `slugifyInterestTerm(row.keyword)`.
 */
export function resolveInterestLookupTarget(row) {
  const rawIdeaUrl = String(row?.idea_url || '').trim();
  const explicitId = String(row?.interest_id || '').trim();
  let urlSlug = '';
  let urlId = '';

  if (rawIdeaUrl) {
    const match = rawIdeaUrl.match(/\/ideas\/([^/?#]+)(?:\/(\d+))?/i);
    if (match) {
      try {
        urlSlug = decodeURIComponent(match[1] || '').trim();
      } catch (_) {
        urlSlug = String(match[1] || '').trim();
      }
      urlId = String(match[2] || '').trim();
    }
  }

  const interestId = (explicitId && explicitId !== '0') ? explicitId : (urlId && urlId !== '0' ? urlId : '');
  const slug = urlSlug || slugifyInterestTerm(row?.keyword || '');
  const sourceUrl = interestId && slug
    ? `/ideas/${encodeURIComponent(slug)}/${encodeURIComponent(interestId)}/`
    : (slug ? `/ideas/${encodeURIComponent(slug)}/` : '');

  return { slug, interestId, sourceUrl };
}

export function buildFallbackSeedIdeaPage(existingIdeaPage, seedTerm, enrichedSeedRow, discoveredRelated = []) {
  const seedSlug = slugifyInterestTerm(seedTerm);
  const seedUrlMatch = String(enrichedSeedRow.idea_url || '').match(/\/ideas\/([^/?#]+)/i);
  let seedUrlName = seedSlug;
  if (seedUrlMatch?.[1]) {
    try { seedUrlName = decodeURIComponent(seedUrlMatch[1]); } catch (_) { seedUrlName = seedUrlMatch[1]; }
  }
  const seedVol = Number(enrichedSeedRow.volume || 0);
  const existingRelated = Array.isArray(existingIdeaPage?.related_interests) && existingIdeaPage.related_interests.length > 0
    ? existingIdeaPage.related_interests
    : discoveredRelated.map((r) => ({
        name: r.keyword,
        key: r.keyword,
        id: String(r.interest_id || ''),
        url: r.idea_url || ''
      }));

  return {
    ...(existingIdeaPage && typeof existingIdeaPage === 'object' ? existingIdeaPage : {}),
    found: true,
    term: seedTerm,
    id: String(enrichedSeedRow.interest_id),
    key: seedTerm,
    url_name: seedUrlName,
    idea_url: enrichedSeedRow.idea_url || `https://www.pinterest.com/ideas/${encodeURIComponent(seedUrlName)}/${encodeURIComponent(enrichedSeedRow.interest_id)}/`,
    internal_search_count: seedVol,
    formatted_volume: seedVol > 0 ? seedVol.toLocaleString('en-US') : '0',
    weekly_change: existingIdeaPage?.weekly_change ?? enrichedSeedRow.weekly_change ?? null,
    monthly_change: existingIdeaPage?.monthly_change ?? enrichedSeedRow.monthly_change ?? null,
    yearly_change: existingIdeaPage?.yearly_change ?? enrichedSeedRow.yearly_change ?? null,
    related_interests: existingRelated
  };
}
