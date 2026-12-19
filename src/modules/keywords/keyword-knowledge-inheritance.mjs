/**
 * src/modules/keywords/keyword-knowledge-inheritance.mjs
 *
 * Lean intake-tx leaf: enriches `missingToInsert` payloads before `INSERT INTO tracked_keywords`
 * so newly inserted global rows are born with pre-filled `interest_id`, `search_volume`,
 * `seo_breadcrumbs`, `taxonomy_checked_at` (via `hydrateTermsFromGlobalKnowledge`) and public
 * Pinterest trend facts inherited from `newborn_cluster_keywords` into `metadata.trend_seed`
 * (zero workspace/cluster identifiers leak into global rows; zero extra UPDATE dead tuples).
 */

import { toIsoOrNull } from '../../utils.mjs';
import { hydrateTermsFromGlobalKnowledge, loadClusterKeywordsForIntakeTx } from './taxonomy-knowledge-ssot.mjs';

const normalizeInheritanceCountry = (raw) => {
  const cc = String(raw || '').trim().toUpperCase();
  return /^[A-Z]{2}$/.test(cc) ? cc : 'US';
};

/**
 * @param {Function} tx - intake transaction
 * @param {{ missingToInsert: Array<{ keyword: string, category: string }>, workspaceId: number, clusterId?: number|null, country?: string }} params
 * @returns {Promise<Array<{
 *   keyword: string, category: string, interest_id: string|null, search_volume: number|null,
 *   seo_breadcrumbs: Array, taxonomy_checked_at: string|null, metadata: object
 * }>>}
 */
export async function buildNewTrackedInsertPayloadsTx(tx, { missingToInsert, workspaceId, clusterId = null, country = 'US' } = {}) {
  const list = Array.isArray(missingToInsert) ? missingToInsert : [];
  if (list.length === 0) return [];
  const cc = normalizeInheritanceCountry(country);
  const terms = list.map((r) => r.keyword);
  const knowledge = await hydrateTermsFromGlobalKnowledge(tx, terms, { country: cc });
  if (cc !== 'US') {
    const missingForUsFallback = terms.filter((t) => {
      const hit = knowledge.get(t);
      return !hit || (!hit.interest_id && !hit.taxonomy_checked_at);
    });
    if (missingForUsFallback.length > 0) {
      const usKnowledge = await hydrateTermsFromGlobalKnowledge(tx, missingForUsFallback, { country: 'US' });
      for (const [term, usHit] of usKnowledge.entries()) {
        const cur = knowledge.get(term);
        if (!cur) {
          knowledge.set(term, usHit);
        } else {
          knowledge.set(term, {
            ...usHit,
            ...cur,
            mapped: cur.mapped || usHit.mapped,
            interest_id: cur.interest_id || usHit.interest_id,
            search_volume: cur.search_volume ?? usHit.search_volume,
            seo_breadcrumbs: cur.seo_breadcrumbs?.length > 0 ? cur.seo_breadcrumbs : usHit.seo_breadcrumbs,
            taxonomy_checked_at: cur.taxonomy_checked_at || usHit.taxonomy_checked_at,
            fresh: Boolean(cur.fresh || usHit.fresh)
          });
        }
      }
    }
  }
  const clusterRows = clusterId
    ? await loadClusterKeywordsForIntakeTx(tx, { workspaceId, clusterId, terms })
    : new Map();
  const nowIso = new Date().toISOString();
  return list.map(({ keyword, category }) => {
    const k = knowledge.get(keyword) || null;
    const c = clusterRows.get(keyword) || null;
    const unmappedFresh = Boolean(k && k.mapped === false && k.fresh);
    const interestId = unmappedFresh ? null : (k?.interest_id || c?.interest_id || null);
    const trendSeed = c
      ? {
          slug: c.slug,
          idea_url: c.idea_url,
          sources: c.sources,
          weekly_change: c.weekly_change,
          monthly_change: c.monthly_change,
          yearly_change: c.yearly_change,
          predicted_90d_growth: c.predicted_90d_growth,
          predicted_peak_date: c.predicted_peak_date,
          inherited_at: nowIso
        }
      : null;
    return {
      keyword,
      category,
      interest_id: interestId,
      search_volume: k?.search_volume ?? null,
      seo_breadcrumbs: k && k.seo_breadcrumbs.length > 0 ? k.seo_breadcrumbs : [],
      taxonomy_checked_at: k ? toIsoOrNull(k.taxonomy_checked_at) : null,
      metadata: trendSeed ? { trend_seed: trendSeed } : {}
    };
  });
}
