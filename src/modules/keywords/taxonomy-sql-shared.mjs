/**
 * src/modules/keywords/taxonomy-sql-shared.mjs
 *
 * Shared Layer-L3 Taxonomy SQL & Pure Formatting Primitives (`< 200 LOC`, 0 SCCs)
 * used by the unified scoped taxonomy engine, surface SQL builders, and Pin Inspector SQL.
 *
 * Enforces:
 * - Strictly 5 topic-pure canonical surfaces (`all | active_serp | displaced_vault | newborn | related`)
 * - Fail-closed validation (HTTP 400 on retired/unknown surfaces & invalid booleans)
 * - Per-transaction PostgreSQL JIT disable (`SET LOCAL jit = off`) via `runTaxonomyReadTx`
 * - Zero Watchlist leakage & zero `cgn_fb.daily_velocity` lifetime-rate fallback
 * - Single-pass raw JSONB annotation extraction via `rawJsonbAnnotationTermsSql`
 */

import { toIsoOrNull, roundTo } from '../../utils.mjs';
import { normalizePinterestInterestId, slugifyInterestTerm } from '../../domain/interest-slug.mjs';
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
  'all', 'active_serp', 'displaced_vault', 'newborn', 'related'
]);

const CANONICAL_SURFACE_SET = new Set(CANONICAL_TAXONOMY_SURFACES);

/**
 * Strictly validates taxonomy `surface` parameter against the 5 canonical topic-pure surfaces.
 * Empty/null/undefined defaults to `'all'`; any retired or unknown surface fails closed (`valid: false`).
 */
export function normalizeTaxonomySurfaceParam(raw) {
  if (raw === null || raw === undefined) return { valid: true, surface: 'all', requested: 'all' };
  const clean = String(raw).trim().toLowerCase();
  if (!clean) return { valid: true, surface: 'all', requested: 'all' };
  if (CANONICAL_SURFACE_SET.has(clean)) return { valid: true, surface: clean, requested: clean };
  return { valid: false, surface: null, requested: clean };
}

/**
 * Strictly parses an optional boolean query parameter (`true|false|1|0`, empty -> `null`).
 * Any other non-empty string fails closed (`valid: false`).
 */
export function parseOptionalTaxonomyBool(raw) {
  if (raw === null || raw === undefined || raw === '') return { valid: true, value: null };
  if (typeof raw === 'boolean') return { valid: true, value: raw };
  const s = String(raw).trim().toLowerCase();
  if (!s) return { valid: true, value: null };
  if (s === 'true' || s === '1') return { valid: true, value: true };
  if (s === 'false' || s === '0') return { valid: true, value: false };
  return { valid: false, value: null };
}

export function round1(val) {
  return roundTo(val, 1, 0);
}

/**
 * Executes a read-only taxonomy DB block with per-transaction `SET LOCAL jit = off`
 * whenever `sql.begin` is supported (real PG16), preventing LLVM JIT compilation spikes
 * on multi-CTE queries while remaining 100% transparent to lightweight unit-test mocks.
 */
export async function runTaxonomyReadTx(sql, fn) {
  if (sql && typeof sql.begin === 'function') {
    return await sql.begin(async (tx) => {
      await tx`SET LOCAL jit = off;`;
      return await fn(tx);
    });
  }
  return await fn(sql);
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
  if (payload._leanSummary === true) {
    // O(1) fast-path: pre-classified lean dictionary summary (0 breadcrumb re-normalization / hierarchy re-classification)
    const leanVol = payload.search_volume ?? null;
    return {
      slug: cleanSlug, taxonomy_status: 'mapped', mapped: true,
      search_volume: (leanVol === 0 && payload.has_explicit_volume !== true) ? null : leanVol,
      interest_id: payload.interest_id || null, canonical_url: payload.canonical_url || payload.standalone_url || null,
      is_standalone: payload.is_standalone === true, standalone_url: payload.standalone_url || null,
      category_tree: payload.category_tree || '', category_tree_links: [], parent_branch: payload.parent_branch || '',
      display_links: [], taxonomy_updated_at: tsIso
    };
  }

  const primaryCrumbs = (Array.isArray(payload.seo_breadcrumb_links) && payload.seo_breadcrumb_links.length > 0)
    ? payload.seo_breadcrumb_links
    : payload.breadcrumbs;
  const links = normalizeTaxonomyBreadcrumbLinks(primaryCrumbs, payload.seo_breadcrumbs);
  const rawVol = payload.search_volume !== undefined ? payload.search_volume : payload.internal_search_count;
  const parsedVol = (rawVol !== null && rawVol !== undefined && !(typeof rawVol === 'string' && rawVol.trim() === '') && Number.isFinite(Number(rawVol)) && Number(rawVol) >= 0)
    ? Math.round(Number(rawVol))
    : null;
  const vol = (parsedVol === 0 && payload.has_explicit_volume !== true) ? null : parsedVol;
  const interestId = normalizePinterestInterestId(payload.interest_id ?? payload.id);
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

export function buildTaxonomyVelocityCteSql(sql, wid, { pinIdsAlreadyDistinct = true, pinIdsCteName = 'scoped_pins', smallTargetSet = false } = {}) {
  return buildWorkspacePinAdmissionAnchorsCteSql(sql, {
    wid,
    pinIdsCteName,
    smallTargetSet,
    pinIdColumn: 'pin_id',
    anchorCteName: 'ws_pin_anchors',
    includeWatchlistFullSweepCreators: false,
    includeCampaignFullSweepCreators: false,
    includeCrawledGraphSeeds: true,
    pinIdsAlreadyDistinct
  });
}

export function buildTaxonomyVelocityJoinSql(sql) {
  const velLatSql = buildWorkspaceDailyVelocityLateralSql(sql, {
    pinIdExpr: 'sp.pin_id',
    umpAlias: 'ump',
    anchorDateCol: 'resolved_anchor.anchor_date',
    lateralAlias: 'ws_vel',
    mode: 'saves_only'
  });
  return sql`
    LEFT JOIN ws_pin_anchors pa ON pa.pin_id = sp.pin_id
    LEFT JOIN LATERAL (SELECT COALESCE(pa.anchor_date, (sp.anchor_ts AT TIME ZONE 'UTC')::date) AS anchor_date) resolved_anchor ON TRUE
    ${velLatSql}
  `;
}

/**
 * Workspace-anchored effective velocity expression:
 * Strictly `NULL` when no `universal_master_pins` row exists or pin is tombstoned
 * (never falls back to single-snapshot lifetime `cgn_fb.daily_velocity` estimates).
 */
export function buildEffectiveVelocityExprSql(sql) {
  return sql`CASE
    WHEN ump.pin_id IS NULL OR ws_vel.is_tombstoned THEN NULL::double precision
    ELSE ws_vel.daily_save_velocity
  END`;
}

export function buildZeroRawAnnotationsPredicateSql(sql, colExpr = 'ump.visual_annotations') {
  const rawAnnTermsSql = rawJsonbAnnotationTermsSql(sql, colExpr);
  return sql`NOT EXISTS (SELECT 1 FROM ${rawAnnTermsSql} AS za WHERE za.term IS NOT NULL AND BTRIM(za.term) <> '')`;
}

export function buildHasRawAnnotationsPredicateSql(sql, colExpr = 'ump.visual_annotations') {
  const rawAnnTermsSql = rawJsonbAnnotationTermsSql(sql, colExpr);
  return sql`EXISTS (SELECT 1 FROM ${rawAnnTermsSql} AS ha WHERE ha.term IS NOT NULL AND BTRIM(ha.term) <> '')`;
}
