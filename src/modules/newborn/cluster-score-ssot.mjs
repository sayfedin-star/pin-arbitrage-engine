/**
 * src/modules/newborn/cluster-score-ssot.mjs
 *
 * Pure L3 Cluster Keyword Score & Tiered Rank SSOT (`<= 90 NL`).
 * Shared by `cluster-builder-scoring.mjs`, `taxonomy-knowledge-ssot.mjs`,
 * `cluster-keywords-repo.mjs`, and `scripts/lib/taxonomy-harvester-sync.mjs` so
 * Direct Build, Direct Phase-2 Enrich, and Fleet `cluster_sync` compute
 * byte-identical `nck.sort_score` and `Cluster Rank` ordering.
 */

import { isValidPinterestInterestId } from '../../domain/interest-slug.mjs';

const toFiniteOrNull = (raw) => (
  raw === null || raw === undefined || raw === '' || !Number.isFinite(Number(raw))
    ? null
    : Number(raw)
);

function resolveEntryVolume(entry) {
  const raw = entry?.volume ?? entry?.search_volume ?? entry?.pit_search_volume ?? entry?.metadata?.volume ?? null;
  const n = toFiniteOrNull(raw);
  return n !== null && n > 0 ? Math.round(n) : null;
}

/**
 * Computes the canonical `0..100` (rounded to 1 decimal place) cluster keyword score.
 * Pure & deterministic — accepts in-memory cluster rows or hydrated PG16 `nck` records.
 */
export function computeClusterKeywordScore(entry) {
  if (!entry || typeof entry !== 'object') return 0;
  const meta = entry.metadata && typeof entry.metadata === 'object' ? entry.metadata : {};
  const sources = (Array.isArray(entry.sources) ? entry.sources : [])
    .map((s) => String(s || '').trim().toLowerCase())
    .filter(Boolean);
  const trendTabs = Array.isArray(entry.trend_tabs)
    ? entry.trend_tabs
    : (Array.isArray(meta.trend_tabs) ? meta.trend_tabs : []);

  const volume = resolveEntryVolume(entry);
  const monthly = toFiniteOrNull(entry.monthly_change);
  const weekly = toFiniteOrNull(entry.weekly_change);
  const pred90 = toFiniteOrNull(entry.predicted_90d_growth);

  const hasTaxonomy = Boolean(
    entry.has_taxonomy === true ||
    isValidPinterestInterestId(entry.interest_id)
  );
  const isRelated = Boolean(
    entry.is_related_interest === true ||
    meta.is_related_interest === true ||
    sources.includes('related_interest') ||
    sources.includes('idea_pivot')
  );
  const isBubble = Boolean(
    entry.is_search_bubble === true ||
    meta.is_search_bubble === true ||
    sources.includes('search_bubble') ||
    sources.includes('serp_capsule') ||
    sources.includes('pin_graph_capsule')
  );

  const explicitNoPrediction = entry.has_prediction === false;
  const hasPrediction = explicitNoPrediction
    ? false
    : Boolean(entry.has_prediction === true || meta.has_prediction === true || pred90 !== null || Boolean(entry.predicted_peak_date));
  const isPeakRising = explicitNoPrediction
    ? false
    : Boolean(entry.is_predicted_peak_rising === true || meta.is_predicted_peak_rising === true || (pred90 !== null && pred90 > 5));

  const taRank = toFiniteOrNull(entry._ta_rank ?? entry.ta_rank ?? meta.ta_rank);

  const volScore = volume !== null && volume > 0 ? Math.min(45, Math.log10(volume + 10) * 7.5) : 0;
  const momBonus = monthly !== null ? Math.max(-10, Math.min(25, monthly * 0.25)) : 0;
  const wowBonus = weekly !== null ? Math.max(-5, Math.min(12, weekly * 0.3)) : 0;
  const sourceBonus = Math.min(18, sources.length * 5) +
    (sources.includes('trends') ? 6 : 0) +
    (trendTabs.length > 1 ? Math.min(8, (trendTabs.length - 1) * 3) : 0);
  const taxonomyBonus = hasTaxonomy ? 8 : 0;
  const relatedBonus = isRelated ? 5 : 0;
  const bubbleBonus = isBubble ? 4 : 0;
  const peakBonus = isPeakRising ? 10 : (hasPrediction ? 4 : 0);
  const rankBonus = taRank !== null && taRank > 0 ? Math.max(0, 6 - taRank * 0.5) : 0;

  const raw = volScore + momBonus + wowBonus + sourceBonus + taxonomyBonus + relatedBonus + bubbleBonus + peakBonus + rankBonus;
  return Math.round(Math.max(0, Math.min(100, raw)) * 10) / 10;
}

/**
 * Canonical tiered `Cluster Rank` comparator matching SQL `buildOrderBySql(sql, 'score', sortDir)`:
 * Tier 1: `(volume > 0)`, Tier 2: `volume`, Tier 3: `sort_score` / `cluster_score`,
 * Tie-breaker: `keyword` ascending (`localeCompare`).
 */
export function compareClusterRank(a, b, sortDir = 'desc') {
  const mult = String(sortDir || 'desc').trim().toLowerCase() === 'asc' ? 1 : -1;
  const aVol = resolveEntryVolume(a) || 0;
  const bVol = resolveEntryVolume(b) || 0;
  const aHasVol = aVol > 0 ? 1 : 0;
  const bHasVol = bVol > 0 ? 1 : 0;
  if (aHasVol !== bHasVol) return (aHasVol - bHasVol) * mult;
  if (aVol !== bVol) return (aVol - bVol) * mult;
  const aScore = toFiniteOrNull(a?.cluster_score ?? a?.sort_score) ?? 0;
  const bScore = toFiniteOrNull(b?.cluster_score ?? b?.sort_score) ?? 0;
  if (aScore !== bScore) return (aScore - bScore) * mult;
  const aKw = String(a?.normalized_keyword ?? a?.keyword ?? '').toLowerCase();
  const bKw = String(b?.normalized_keyword ?? b?.keyword ?? '').toLowerCase();
  return aKw.localeCompare(bKw);
}
