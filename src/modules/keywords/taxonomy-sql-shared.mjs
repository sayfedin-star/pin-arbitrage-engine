/**
 * src/modules/keywords/taxonomy-sql-shared.mjs
 *
 * Shared Layer-L3 Taxonomy SQL & Pure Formatting Primitives (`< 160 LOC`, 0 SCCs)
 * used by `campaign-taxonomy-sql.mjs`, `keyword-taxonomy-sql.mjs`,
 * `keyword-taxonomy-surface-sql.mjs`, and `campaign-taxonomy-pins-sql.mjs`.
 *
 * Enforces:
 * - Zero `cgn_fb.daily_velocity` single-snapshot lifetime-rate fallback (`NULL` until >= 2 post-anchor `pdm` snapshots exist)
 * - Single-pass raw JSONB annotation extraction via `rawJsonbAnnotationTermsSql` (ignoring non-string primitives)
 */

import { slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { classifyInterestHierarchy, normalizeTaxonomyBreadcrumbLinks } from '../../domain/taxonomy-tree.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { rawJsonbAnnotationTermsSql } from '../../lib/live-pin-sql.mjs';
import { workspaceOwnsCrawledGraphSeedSql } from '../workspaces/seed-ownership-sql.mjs';
import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql
} from '../workspaces/workspace-velocity-sql.mjs';

export const CANONICAL_TAXONOMY_SURFACES = Object.freeze([
  'all', 'organic_serp', 'newborn', 'related', 'creators', 'promoted_ads'
]);

export function normalizeTaxonomySurfaceParam(raw, { allowLegacy = true } = {}) {
  const clean = String(raw || 'all').trim().toLowerCase() || 'all';
  if (CANONICAL_TAXONOMY_SURFACES.includes(clean)) return { valid: true, surface: clean, requested: clean };
  if (!allowLegacy) return { valid: false, surface: null, requested: clean };
  if (clean === 'active_serp' || clean === 'serp' || clean === 'vault') return { valid: true, surface: 'organic_serp', requested: clean };
  if (clean === 'promoted' || clean === 'ads') return { valid: true, surface: 'promoted_ads', requested: clean };
  if (clean === 'keywords_pivots' || clean === 'keywords') return { valid: true, surface: 'all', requested: clean };
  return { valid: false, surface: null, requested: clean };
}

const toIsoOrNull = (val) => {
  if (!val) return null;
  const d = val instanceof Date ? val : new Date(val);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

export function round1(val) {
  const n = Number(val);
  return Number.isFinite(n) ? Math.round(n * 10) / 10 : 0;
}

export function buildTaxonomyEntrySummary(slug, payload = null, updatedAt = null) {
  const cleanSlug = slugifyInterestTerm(slug);
  const tsIso = toIsoOrNull(updatedAt);
  const empty = {
    slug: cleanSlug, mapped: false, search_volume: null, interest_id: null,
    canonical_url: null, is_standalone: false, standalone_url: null,
    category_tree: '', category_tree_links: [], parent_branch: '', display_links: [],
    taxonomy_updated_at: tsIso
  };
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { ...empty, taxonomy_status: 'pending' };
  if (payload.mapped === false) return { ...empty, taxonomy_status: 'unmapped' };

  const links = normalizeTaxonomyBreadcrumbLinks(payload.seo_breadcrumb_links, payload.seo_breadcrumbs);
  const rawVol = payload.search_volume !== undefined ? payload.search_volume : payload.internal_search_count;
  const parsedVol = (rawVol !== null && rawVol !== undefined && !(typeof rawVol === 'string' && rawVol.trim() === '') && Number.isFinite(Number(rawVol)) && Number(rawVol) >= 0)
    ? Math.round(Number(rawVol))
    : null;
  const vol = (parsedVol === 0 && payload.has_explicit_volume !== true) ? null : parsedVol;
  const rawId = toSafePrimitiveString(payload.interest_id || payload.id || '').trim();
  const interestId = rawId && rawId !== '0' ? rawId : null;
  const rawCanonical = sanitizeHttpUrl(toSafePrimitiveString(payload.canonical_url || payload.idea_url || ''), { pinterestBase: true });
  const canonicalUrl = (rawCanonical && /^https:\/\/(?:[a-z0-9-]+\.)?pinterest\.(?:com|co\.[a-z]{2}|com\.[a-z]{2}|[a-z]{2,3})\/ideas\//i.test(rawCanonical)) ? rawCanonical : null;
  const mapped = Boolean(payload.mapped === true || payload.has_taxonomy === true || interestId || links.length > 0 || canonicalUrl || vol !== null);
  const h = classifyInterestHierarchy({
    slug: cleanSlug, label: toSafePrimitiveString(payload.name || payload.key || cleanSlug),
    interestId, canonicalUrl, mapped, links
  });
  return {
    slug: cleanSlug, taxonomy_status: mapped ? 'mapped' : 'pending', mapped, search_volume: vol,
    interest_id: interestId, canonical_url: canonicalUrl || h.standalone_url || null,
    is_standalone: h.is_standalone, standalone_url: h.standalone_url, category_tree: h.category_tree,
    category_tree_links: h.category_tree_links, parent_branch: h.parent_branch, display_links: h.display_links,
    taxonomy_updated_at: tsIso
  };
}

export function buildCandidateGraphFallbackLateralSql(sql, wid) {
  const ownsSeedSql = workspaceOwnsCrawledGraphSeedSql(sql, wid, 'cgn.seed_pin_id');
  return sql`
    LEFT JOIN LATERAL (
      SELECT cgn.title, cgn.saves, cgn.repins, cgn.pin_created_at,
             cgn.domain, cgn.destination_url, cgn.image_url, cgn.creator_username,
             cgn.is_video, cgn.is_product
      FROM candidate_graph_nodes cgn
      WHERE ump.pin_id IS NULL AND cgn.candidate_pin_id = sp.pin_id AND ${ownsSeedSql}
      ORDER BY cgn.extracted_at DESC NULLS LAST, cgn.id DESC LIMIT 1
    ) cgn_fb ON TRUE
  `;
}

export function buildTaxonomyVelocityCteSql(sql, wid) {
  return buildWorkspacePinAdmissionAnchorsCteSql(sql, {
    wid,
    pinIdsCteName: 'scoped_pins',
    pinIdColumn: 'pin_id',
    anchorCteName: 'ws_pin_anchors',
    includeCrawledGraphSeeds: true
  });
}

export function buildTaxonomyVelocityJoinSql(sql) {
  const velLatSql = buildWorkspaceDailyVelocityLateralSql(sql, {
    pinIdExpr: 'sp.pin_id',
    umpAlias: 'ump',
    anchorDateCol: 'resolved_anchor.anchor_date',
    lateralAlias: 'ws_vel'
  });
  return sql`
    LEFT JOIN ws_pin_anchors pa ON pa.pin_id = sp.pin_id
    LEFT JOIN LATERAL (SELECT COALESCE(pa.anchor_date, (sp.anchor_ts AT TIME ZONE 'UTC')::date) AS anchor_date) resolved_anchor ON TRUE
    ${velLatSql}
  `;
}

/**
 * Workspace-anchored effective velocity expression (`S8-2`):
 * Strictly `NULL` when no `universal_master_pins` row exists (never falls back to single-snapshot
 * lifetime `cgn_fb.daily_velocity` estimates); delegates to `ws_vel.daily_save_velocity` otherwise.
 */
export function buildEffectiveVelocityExprSql(sql) {
  return sql`CASE
    WHEN ump.pin_id IS NULL THEN NULL::double precision
    ELSE ws_vel.daily_save_velocity
  END`;
}

export function leanTaxonomyPayloadSql(sql) {
  return sql`CASE WHEN tc.payload IS NULL THEN NULL ELSE jsonb_build_object(
    'mapped', tc.payload->'mapped', 'interest_id', COALESCE(tc.payload->'interest_id', tc.payload->'id'),
    'id', tc.payload->'id', 'name', COALESCE(tc.payload->'name', tc.payload->'key'),
    'key', tc.payload->'key', 'url_name', tc.payload->'url_name',
    'search_volume', tc.payload->'search_volume', 'internal_search_count', tc.payload->'internal_search_count',
    'has_explicit_volume', tc.payload->'has_explicit_volume', 'canonical_url', tc.payload->'canonical_url',
    'seo_breadcrumbs', tc.payload->'seo_breadcrumbs', 'seo_breadcrumb_links', tc.payload->'seo_breadcrumb_links'
  ) END`;
}

export function buildZeroRawAnnotationsPredicateSql(sql, colExpr = 'ump.visual_annotations') {
  const rawAnnTermsSql = rawJsonbAnnotationTermsSql(sql, colExpr);
  return sql`NOT EXISTS (SELECT 1 FROM ${rawAnnTermsSql} AS za WHERE za.term IS NOT NULL AND BTRIM(za.term) <> '')`;
}
