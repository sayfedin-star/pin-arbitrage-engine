/**
 * src/modules/keywords/keyword-taxonomy-sql.mjs
 *
 * Thin Keyword-Scope SQL Facade (`< 50 LOC`, 0 SCCs) delegating to the unified
 * 5-surface `scoped-taxonomy-sql.mjs` & `scoped-taxonomy-apriori.mjs` engine.
 */

import { queryScopedTaxonomyUniverse, queryScopedTaxonomyMatchingPins } from './scoped-taxonomy-sql.mjs';
import { indexAndMineScopedPins } from './scoped-taxonomy-apriori.mjs';

export async function queryKeywordSurfaceCounts(sql, { kid, wid, lowerKeyword = '', linkedQueries = [], includeRelated = true }) {
  const { surfaceCounts } = await queryScopedTaxonomyUniverse(sql, {
    scope: 'keyword', kid, wid, lowerKeyword, linkedQueries, surface: 'all', includeRelated
  });
  return surfaceCounts;
}

export async function queryKeywordScopedPinMetrics(sql, { kid, wid, lowerKeyword = '', linkedQueries = [], surface = 'all', includeRelated = true }) {
  const { pinRows } = await queryScopedTaxonomyUniverse(sql, {
    scope: 'keyword', kid, wid, lowerKeyword, linkedQueries, surface, includeRelated
  });
  const mined = indexAndMineScopedPins(pinRows, { includeKwCount: false });
  return mined.pinProjections.map((p, idx) => ({
    pin_idx: p.pin_idx,
    pin_id: pinRows[idx]?.pin_id || null,
    save_count: p.saves,
    ws_vel: p.vel,
    title_slug: p.title_slug,
    tag_slugs: p.tag_slugs
  }));
}

export async function queryKeywordSurfaceAnnotations(sql, { kid, wid, lowerKeyword = '', linkedQueries = [], surface = 'all', includeRelated = true }) {
  const { surfaceCounts, pinRows } = await queryScopedTaxonomyUniverse(sql, {
    scope: 'keyword', kid, wid, lowerKeyword, linkedQueries, surface, includeRelated
  });
  const mined = indexAndMineScopedPins(pinRows, { totalScopedPins: surfaceCounts[surface] ?? pinRows.length, includeKwCount: false });
  return mined.singleTags;
}

export async function queryKeywordTaxonomyMatchingPins(sql, {
  kid, wid, lowerKeyword = '', linkedQueries = [], surface = 'all', includeRelated = true,
  tags = [], mode = 'all', limit = 24, offset = 0, sort = 'velocity'
}) {
  return await queryScopedTaxonomyMatchingPins(sql, {
    scope: 'keyword', kid, wid, lowerKeyword, linkedQueries, surface, includeRelated,
    tags, mode, limit, offset, sort
  });
}
