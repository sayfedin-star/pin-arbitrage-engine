/**
 * src/modules/keywords/campaign-taxonomy-sql.mjs
 *
 * Thin Campaign-Scope SQL Facade (`< 50 LOC`, 0 SCCs) delegating to the unified
 * 5-surface `scoped-taxonomy-sql.mjs` & `scoped-taxonomy-apriori.mjs` engine.
 */

import { buildSurfacePinsUnionSql } from './campaign-taxonomy-surface-sql.mjs';
import { buildTaxonomyEntrySummary } from './taxonomy-sql-shared.mjs';
import { queryScopedTaxonomyUniverse } from './scoped-taxonomy-sql.mjs';
import { indexAndMineScopedPins } from './scoped-taxonomy-apriori.mjs';

export { buildTaxonomyEntrySummary, buildSurfacePinsUnionSql };

export async function queryCampaignSurfaceCounts(sql, { fid, wid, includeRelated = true }) {
  const { surfaceCounts } = await queryScopedTaxonomyUniverse(sql, {
    scope: 'campaign', fid, wid, surface: 'all', includeRelated
  });
  return surfaceCounts;
}

export async function queryCampaignScopedPinMetrics(sql, { fid, wid, surface = 'all', includeRelated = true }) {
  const { pinRows } = await queryScopedTaxonomyUniverse(sql, {
    scope: 'campaign', fid, wid, surface, includeRelated
  });
  const mined = indexAndMineScopedPins(pinRows, { includeKwCount: true });
  return mined.pinProjections.map((p, idx) => ({
    pin_idx: p.pin_idx,
    pin_id: pinRows[idx]?.pin_id || null,
    save_count: p.saves,
    ws_vel: p.vel,
    title_slug: p.title_slug,
    tag_slugs: p.tag_slugs
  }));
}

export async function queryCampaignSurfaceAnnotations(sql, { fid, wid, surface = 'all', includeRelated = true }) {
  const { surfaceCounts, pinRows } = await queryScopedTaxonomyUniverse(sql, {
    scope: 'campaign', fid, wid, surface, includeRelated
  });
  const mined = indexAndMineScopedPins(pinRows, { totalScopedPins: surfaceCounts[surface] ?? pinRows.length, includeKwCount: true });
  return mined.singleTags;
}
