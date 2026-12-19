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

/**
 * @param {Function} tx - intake transaction
 * @param {{ missingToInsert: Array<{ keyword: string, category: string }>, workspaceId: number, clusterId?: number|null }} params
 * @returns {Promise<Array<{
 *   keyword: string, category: string, interest_id: string|null, search_volume: number|null,
 *   seo_breadcrumbs: Array, taxonomy_checked_at: string|null, metadata: object
 * }>>}
 */
export async function buildNewTrackedInsertPayloadsTx(tx, { missingToInsert, workspaceId, clusterId = null } = {}) {
  const list = Array.isArray(missingToInsert) ? missingToInsert : [];
  if (list.length === 0) return [];
  const terms = list.map((r) => r.keyword);
  const knowledge = await hydrateTermsFromGlobalKnowledge(tx, terms, { country: 'US' });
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
