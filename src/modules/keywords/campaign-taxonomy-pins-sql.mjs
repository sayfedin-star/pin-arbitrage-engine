/**
 * src/modules/keywords/campaign-taxonomy-pins-sql.mjs
 *
 * Thin Campaign-Scope Pin Inspector Facade (`< 30 LOC`, 0 SCCs) delegating to
 * `scoped-taxonomy-sql.mjs`.
 */

import { queryScopedTaxonomyMatchingPins, formatScopedTaxonomyPinCard } from './scoped-taxonomy-sql.mjs';

export async function queryCampaignTaxonomyMatchingPins(sql, {
  fid, wid, surface = 'all', includeRelated = true, tags = [], mode = 'all', page = 1, limit = 48, sort = 'velocity'
}) {
  const safeLimit = Math.max(1, Math.min(100, Number.parseInt(limit, 10) || 48));
  const safePage = Math.max(1, Number.parseInt(page, 10) || 1);
  return await queryScopedTaxonomyMatchingPins(sql, {
    scope: 'campaign', fid, wid, surface, includeRelated, tags, mode,
    limit: safeLimit, offset: (safePage - 1) * safeLimit, sort
  });
}

export function formatCampaignTaxonomyPinRow(r, { fid, matchSlugSet, mode = 'all' } = {}) {
  return formatScopedTaxonomyPinCard(r, { fid, matchSlugSet, mode });
}
