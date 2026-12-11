/**
 * src/modules/keywords/campaign-taxonomy-sql.mjs
 *
 * High-Scale 6-Surface Campaign Taxonomy & Intelligence PostgreSQL Engine (`< 470 LOC`).
 * Canonical Surfaces: `all | organic_serp | newborn | related | creators | promoted_ads`.
 * Built for 50+ keywords and 15,000+ deduplicated pins: 100% PostgreSQL (`0` live HTTP calls),
 * Wave-1 workspace-anchored 24h velocity (`Day-1 NULL` guard, `One-Time Filter` escalation),
 * `include_related` scope gating, and `public.pae_extract_annotation_tags` + `trends_cache` joins.
 */

import { interestSlugPgExprSql, slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { classifyInterestHierarchy, normalizeTaxonomyBreadcrumbLinks } from '../../domain/taxonomy-tree.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { toNullableNumber } from '../../lib/validators.mjs';
import { workspaceOwnsCrawledGraphSeedSql } from '../workspaces/seed-ownership-sql.mjs';
import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql
} from '../workspaces/workspace-velocity-sql.mjs';
import { buildFolderNewbornOwnershipSql } from '../newborn/provenance-sql-helpers.mjs';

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
      SELECT cgn.title, cgn.saves, cgn.repins, cgn.daily_velocity, cgn.pin_created_at,
             cgn.domain, cgn.destination_url, cgn.image_url, cgn.creator_username,
             cgn.is_video, cgn.is_product
      FROM candidate_graph_nodes cgn
      WHERE ump.pin_id IS NULL AND cgn.candidate_pin_id = sp.pin_id AND ${ownsSeedSql}
      ORDER BY cgn.extracted_at DESC NULLS LAST, cgn.id DESC LIMIT 1
    ) cgn_fb ON TRUE
  `;
}

export function buildTaxonomyVelocityCteSql(sql, wid) {
  return buildWorkspacePinAdmissionAnchorsCteSql(sql, { wid, pinIdsCteName: 'scoped_pins', pinIdColumn: 'pin_id', anchorCteName: 'ws_pin_anchors', includeCrawledGraphSeeds: true });
}

export function buildTaxonomyVelocityJoinSql(sql) {
  const velLatSql = buildWorkspaceDailyVelocityLateralSql(sql, { pinIdExpr: 'sp.pin_id', umpAlias: 'ump', anchorDateCol: 'resolved_anchor.anchor_date', lateralAlias: 'ws_vel' });
  return sql`
    LEFT JOIN ws_pin_anchors pa ON pa.pin_id = sp.pin_id
    LEFT JOIN LATERAL (SELECT COALESCE(pa.anchor_date, (sp.anchor_ts AT TIME ZONE 'UTC')::date) AS anchor_date) resolved_anchor ON TRUE
    ${velLatSql}
  `;
}

export function buildEffectiveVelocityExprSql(sql) {
  return sql`CASE
    WHEN ump.pin_id IS NULL THEN
      CASE WHEN resolved_anchor.anchor_date IS NULL OR resolved_anchor.anchor_date >= (NOW() AT TIME ZONE 'UTC')::date
        THEN NULL::double precision ELSE cgn_fb.daily_velocity::double precision END
    ELSE ws_vel.daily_save_velocity
  END`;
}

export function buildSurfacePinsUnionSql(sql, { fid, wid, surface = 'all', includeRelated = true }) {
  const norm = normalizeTaxonomySurfaceParam(surface);
  const eff = norm.valid ? norm.surface : 'all';
  const allowRelated = includeRelated !== false;
  const kwByQuerySql = (expr) => sql`(SELECT kfi_q.keyword_id FROM keyword_folder_items kfi_q JOIN tracked_keywords tk_q ON tk_q.id = kfi_q.keyword_id WHERE kfi_q.folder_id = ${fid} AND kfi_q.workspace_id = ${wid} AND ${expr} IS NOT NULL AND LOWER(BTRIM(tk_q.keyword)) = LOWER(BTRIM(${expr})) LIMIT 1)`;
  const parts = [];

  if (eff === 'all' || eff === 'organic_serp') {
    parts.push(sql`
      SELECT ksp.pin_id, 'organic_serp'::text AS surface_name, ksp.first_seen_at AS anchor_ts, kfi.keyword_id AS kw_id,
             CASE WHEN ksp.is_displaced = FALSE THEN NULLIF(ksp.rank_position, 0) ELSE NULL::int END AS active_rank_position,
             CASE WHEN ksp.is_displaced = FALSE THEN NULLIF(ksp.guest_rank_position, 0) ELSE NULL::int END AS active_guest_rank_position,
             CASE WHEN ksp.is_displaced = TRUE THEN COALESCE(NULLIF(ksp.last_known_rank, 0), NULLIF(ksp.last_known_guest_rank, 0)) ELSE NULL::int END AS displaced_rank
      FROM keyword_folder_items kfi
      JOIN keyword_serp_positions ksp ON ksp.workspace_id = ${wid} AND ksp.keyword_id = kfi.keyword_id
      WHERE kfi.folder_id = ${fid} AND kfi.workspace_id = ${wid}
        AND (ksp.is_displaced = TRUE OR ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1)
        AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
    `);
  }

  if (eff === 'all' || eff === 'newborn') {
    const nbOwnSql = buildFolderNewbornOwnershipSql(sql, wid, fid);
    parts.push(sql`
      SELECT wnp.pin_id, 'newborn'::text AS surface_name, wnp.first_seen_at AS anchor_ts,
             COALESCE(wnp.source_keyword_id, ${kwByQuerySql(sql`wnp.seed_query`)}) AS kw_id,
             NULL::int AS active_rank_position, NULL::int AS active_guest_rank_position, NULL::int AS displaced_rank
      FROM workspace_newborn_pins wnp
      WHERE wnp.workspace_id = ${wid} AND wnp.stage <> 'discarded' AND ${nbOwnSql}
    `);
    parts.push(sql`
      SELECT ctp.pin_id, 'newborn'::text AS surface_name, ctp.added_at AS anchor_ts, ${kwByQuerySql(sql`ctp.seed_query`)} AS kw_id,
             NULL::int AS active_rank_position, NULL::int AS active_guest_rank_position, NULL::int AS displaced_rank
      FROM campaign_tracked_pins ctp
      WHERE ctp.folder_id = ${fid} AND ctp.workspace_id = ${wid} AND ctp.is_active = TRUE AND ctp.source_type = 'newborn'
    `);
  }

  if (allowRelated && (eff === 'all' || eff === 'related')) {
    const nbOwnRelSql = buildFolderNewbornOwnershipSql(sql, wid, fid);
    parts.push(sql`
      SELECT cgn.candidate_pin_id AS pin_id, 'related'::text AS surface_name,
             GREATEST(cpgs.created_at, COALESCE(cpgs.last_crawled_at, cpgs.created_at), COALESCE(cgn.extracted_at, cpgs.created_at)) AS anchor_ts,
             seed_kw.kw_id, NULL::int AS active_rank_position, NULL::int AS active_guest_rank_position, NULL::int AS displaced_rank
      FROM campaign_pin_graph_seeds cpgs
      JOIN candidate_graph_nodes cgn
        ON REGEXP_REPLACE(COALESCE(cgn.seed_pin_id, ''), '^seed:', '') = REGEXP_REPLACE(COALESCE(cpgs.seed_pin_id, ''), '^seed:', '')
      LEFT JOIN LATERAL (
        SELECT kfi_sk.keyword_id AS kw_id FROM keyword_folder_items kfi_sk
        JOIN keyword_serp_positions ksp_sk ON ksp_sk.workspace_id = ${wid} AND ksp_sk.keyword_id = kfi_sk.keyword_id
          AND ksp_sk.pin_id = REGEXP_REPLACE(COALESCE(cpgs.seed_pin_id, ''), '^seed:', '')
        WHERE kfi_sk.folder_id = ${fid} AND kfi_sk.workspace_id = ${wid}
        UNION
        SELECT wnp_sk.source_keyword_id AS kw_id FROM workspace_newborn_pins wnp_sk
        WHERE wnp_sk.workspace_id = ${wid} AND wnp_sk.pin_id = REGEXP_REPLACE(COALESCE(cpgs.seed_pin_id, ''), '^seed:', '')
          AND wnp_sk.stage <> 'discarded' AND wnp_sk.source_keyword_id IS NOT NULL
          AND EXISTS (SELECT 1 FROM keyword_folder_items kfi_wk WHERE kfi_wk.folder_id = ${fid} AND kfi_wk.workspace_id = ${wid} AND kfi_wk.keyword_id = wnp_sk.source_keyword_id)
      ) seed_kw ON TRUE
      WHERE cpgs.folder_id = ${fid} AND cpgs.workspace_id = ${wid}
        AND (cpgs.status = 'crawled' OR EXISTS (SELECT 1 FROM cluster_seeds cs_c WHERE cs_c.pin_id = REGEXP_REPLACE(COALESCE(cpgs.seed_pin_id, ''), '^seed:', '') AND cs_c.last_crawled_at IS NOT NULL))
    `);
    parts.push(sql`
      SELECT cgn.candidate_pin_id AS pin_id, 'related'::text AS surface_name,
             GREATEST(camp_seeds.seed_anchor_ts, COALESCE(cgn.extracted_at, camp_seeds.seed_anchor_ts)) AS anchor_ts,
             camp_seeds.kw_id, NULL::int AS active_rank_position, NULL::int AS active_guest_rank_position, NULL::int AS displaced_rank
      FROM (
        SELECT ksp_r.pin_id AS seed_pin_id, kfi_r.keyword_id AS kw_id, MIN(ksp_r.first_seen_at) AS seed_anchor_ts
        FROM keyword_folder_items kfi_r
        JOIN keyword_serp_positions ksp_r ON ksp_r.workspace_id = ${wid} AND ksp_r.keyword_id = kfi_r.keyword_id
        WHERE kfi_r.folder_id = ${fid} AND kfi_r.workspace_id = ${wid}
          AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip_r WHERE kip_r.workspace_id = ${wid} AND kip_r.keyword_id = ksp_r.keyword_id AND kip_r.pin_id = ksp_r.pin_id)
        GROUP BY ksp_r.pin_id, kfi_r.keyword_id
        UNION
        SELECT wnp.pin_id AS seed_pin_id, COALESCE(wnp.source_keyword_id, ${kwByQuerySql(sql`wnp.seed_query`)}) AS kw_id, MIN(wnp.first_seen_at) AS seed_anchor_ts
        FROM workspace_newborn_pins wnp
        WHERE wnp.workspace_id = ${wid} AND wnp.stage <> 'discarded' AND ${nbOwnRelSql}
        GROUP BY wnp.pin_id, wnp.source_keyword_id, wnp.seed_query
        UNION
        SELECT ctp_r.pin_id AS seed_pin_id, ${kwByQuerySql(sql`ctp_r.seed_query`)} AS kw_id, MIN(ctp_r.added_at) AS seed_anchor_ts
        FROM campaign_tracked_pins ctp_r
        WHERE ctp_r.folder_id = ${fid} AND ctp_r.workspace_id = ${wid} AND ctp_r.is_active = TRUE
        GROUP BY ctp_r.pin_id, ctp_r.seed_query
      ) camp_seeds
      JOIN candidate_graph_nodes cgn ON REGEXP_REPLACE(COALESCE(cgn.seed_pin_id, ''), '^seed:', '') = camp_seeds.seed_pin_id
      WHERE EXISTS (SELECT 1 FROM cluster_seeds cs WHERE cs.pin_id = REGEXP_REPLACE(COALESCE(cgn.seed_pin_id, ''), '^seed:', '') AND cs.last_crawled_at IS NOT NULL)
    `);
    parts.push(sql`
      SELECT ctp.pin_id, 'related'::text AS surface_name, ctp.added_at AS anchor_ts,
             COALESCE(${kwByQuerySql(sql`ctp.seed_query`)}, (SELECT kfi_rs.keyword_id FROM keyword_folder_items kfi_rs JOIN keyword_serp_positions ksp_rs ON ksp_rs.workspace_id = ${wid} AND ksp_rs.keyword_id = kfi_rs.keyword_id AND ksp_rs.pin_id = REGEXP_REPLACE(COALESCE(ctp.source_ref, ''), '^seed:', '') WHERE kfi_rs.folder_id = ${fid} AND kfi_rs.workspace_id = ${wid} AND ctp.source_ref <> '' LIMIT 1)) AS kw_id,
             NULL::int AS active_rank_position, NULL::int AS active_guest_rank_position, NULL::int AS displaced_rank
      FROM campaign_tracked_pins ctp
      WHERE ctp.folder_id = ${fid} AND ctp.workspace_id = ${wid} AND ctp.is_active = TRUE AND ctp.source_type = 'related'
    `);
  }

  if (eff === 'all' || eff === 'creators') {
    parts.push(sql`
      SELECT cbp.pin_id, 'creators'::text AS surface_name,
             GREATEST(fci.added_at, COALESCE(cbp.discovered_at, fci.added_at)) AS anchor_ts,
             NULL::int AS kw_id, NULL::int AS active_rank_position, NULL::int AS active_guest_rank_position, NULL::int AS displaced_rank
      FROM folder_competitor_items fci
      JOIN competitor_board_pins cbp ON cbp.competitor_id = fci.competitor_id
      WHERE fci.folder_id = ${fid} AND fci.workspace_id = ${wid} AND fci.is_active = TRUE
    `);
    parts.push(sql`
      SELECT wctp.pin_id, 'creators'::text AS surface_name, wctp.enrolled_at AS anchor_ts,
             NULL::int AS kw_id, NULL::int AS active_rank_position, NULL::int AS active_guest_rank_position, NULL::int AS displaced_rank
      FROM workspace_creator_tracked_pins wctp
      WHERE wctp.workspace_id = ${wid} AND wctp.is_active = TRUE
        AND (wctp.source_folder_id = ${fid} OR wctp.competitor_id IN (
          SELECT fci2.competitor_id FROM folder_competitor_items fci2
          WHERE fci2.folder_id = ${fid} AND fci2.workspace_id = ${wid} AND fci2.is_active = TRUE
        ))
    `);
  }

  if (eff === 'all' || eff === 'promoted_ads') {
    parts.push(sql`
      SELECT kspp.pin_id, 'promoted_ads'::text AS surface_name, kspp.first_seen_at AS anchor_ts,
             kfi.keyword_id AS kw_id, NULL::int AS active_rank_position, NULL::int AS active_guest_rank_position, NULL::int AS displaced_rank
      FROM keyword_folder_items kfi
      JOIN keyword_serp_promoted_pins kspp ON kspp.workspace_id = ${wid} AND kspp.keyword_id = kfi.keyword_id
      WHERE kfi.folder_id = ${fid} AND kfi.workspace_id = ${wid} AND kspp.pin_id IS NOT NULL
    `);
  }

  if (parts.length === 0) {
    return sql`SELECT NULL::varchar(64) AS pin_id, ${eff}::text AS surface_name, NULL::timestamptz AS anchor_ts, NULL::int AS kw_id, NULL::int AS active_rank_position, NULL::int AS active_guest_rank_position, NULL::int AS displaced_rank WHERE FALSE`;
  }
  return parts.reduce((acc, part) => (acc ? sql`${acc} UNION ALL ${part}` : part), null);
}

function buildEnrichedPinsCteSql(sql, { fid, wid, surface, includeRelated = true }) {
  const unionSql = buildSurfacePinsUnionSql(sql, { fid, wid, surface, includeRelated });
  const cgnFbSql = buildCandidateGraphFallbackLateralSql(sql, wid);
  const velCteSql = buildTaxonomyVelocityCteSql(sql, wid);
  const velJoinSql = buildTaxonomyVelocityJoinSql(sql);
  const velExprSql = buildEffectiveVelocityExprSql(sql);
  return sql`
    raw_union AS (${unionSql}),
    scoped_pins AS (
      SELECT ru.pin_id, MIN(ru.anchor_ts) AS anchor_ts,
             ARRAY_AGG(DISTINCT ru.kw_id) FILTER (WHERE ru.kw_id IS NOT NULL) AS kw_ids,
             ARRAY_AGG(DISTINCT ru.surface_name ORDER BY ru.surface_name) AS surfaces
      FROM raw_union ru GROUP BY ru.pin_id
    ),
    ${velCteSql},
    enriched_pins AS (
      SELECT sp.pin_id, sp.kw_ids, sp.surfaces, COALESCE(ump.save_count, cgn_fb.saves) AS save_count,
             COALESCE(ump.title, cgn_fb.title) AS title,
             COALESCE(ump.visual_annotations, '[]'::jsonb) AS visual_annotations, ${velExprSql} AS ws_vel,
             DENSE_RANK() OVER (ORDER BY sp.pin_id)::int AS pin_idx
      FROM scoped_pins sp
      LEFT JOIN universal_master_pins ump ON ump.pin_id = sp.pin_id
      ${cgnFbSql}
      ${velJoinSql}
      WHERE COALESCE(ump.is_repin, FALSE) = FALSE
    )
  `;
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

function buildPinTagsPrefixCteSql(sql, { fid, wid, surface, includeRelated = true, minTagLen = 2 }) {
  const enrichedSql = buildEnrichedPinsCteSql(sql, { fid, wid, surface, includeRelated });
  const tagSlugSql = interestSlugPgExprSql(sql, 'dt.raw_tag');
  return sql`
    ${enrichedSql},
    raw_pin_tags AS (
      SELECT ep.pin_id, ep.pin_idx, ep.kw_ids, ep.surfaces, ep.save_count, ep.ws_vel, t.raw_tag
      FROM enriched_pins ep
      CROSS JOIN LATERAL UNNEST(public.pae_extract_annotation_tags(ep.visual_annotations)) AS t(raw_tag)
      WHERE LENGTH(BTRIM(t.raw_tag)) >= ${minTagLen}
    ),
    distinct_tag_slugs AS MATERIALIZED (
      SELECT dt.raw_tag, ${tagSlugSql} AS slug_val
      FROM (SELECT DISTINCT raw_tag FROM raw_pin_tags) dt
    ),
    pin_tag_slugs AS (
      SELECT DISTINCT ON (rpt.pin_id, dts.slug_val)
        rpt.pin_id, rpt.pin_idx, rpt.kw_ids, rpt.surfaces, rpt.save_count, rpt.ws_vel, rpt.raw_tag, dts.slug_val
      FROM raw_pin_tags rpt
      JOIN distinct_tag_slugs dts ON dts.raw_tag = rpt.raw_tag
      WHERE dts.slug_val <> ''
      ORDER BY rpt.pin_id, dts.slug_val, LENGTH(rpt.raw_tag) ASC
    )
  `;
}

export async function queryCampaignSurfaceCounts(sql, { fid, wid, includeRelated = true }) {
  const allUnionSql = buildSurfacePinsUnionSql(sql, { fid, wid, surface: 'all', includeRelated });
  const tagSlugSql = interestSlugPgExprSql(sql, 'dt.raw_tag');
  const rows = await sql`
    WITH raw_union AS (${allUnionSql}),
    pin_surfaces AS (
      SELECT ru.pin_id,
             BOOL_OR(ru.surface_name = 'organic_serp') AS in_organic_serp,
             BOOL_OR(ru.surface_name = 'newborn') AS in_newborn,
             BOOL_OR(ru.surface_name = 'related') AS in_related,
             BOOL_OR(ru.surface_name = 'creators') AS in_creators,
             BOOL_OR(ru.surface_name = 'promoted_ads') AS in_promoted_ads,
             BOOL_OR(CARDINALITY(public.pae_extract_annotation_tags(COALESCE(ump.visual_annotations, '[]'::jsonb))) = 0) AS has_zero_annotations
      FROM raw_union ru LEFT JOIN universal_master_pins ump ON ump.pin_id = ru.pin_id
      WHERE COALESCE(ump.is_repin, FALSE) = FALSE GROUP BY ru.pin_id
    ),
    distinct_ann_tags AS (
      SELECT DISTINCT t.raw_tag
      FROM pin_surfaces ps JOIN universal_master_pins ump ON ump.pin_id = ps.pin_id
      CROSS JOIN LATERAL UNNEST(public.pae_extract_annotation_tags(ump.visual_annotations)) AS t(raw_tag)
      WHERE LENGTH(BTRIM(t.raw_tag)) >= 2
    ),
    ann_slug_cnt AS (
      SELECT COUNT(DISTINCT s.slug_val)::int AS cnt FROM (SELECT ${tagSlugSql} AS slug_val FROM distinct_ann_tags dt) s WHERE s.slug_val <> ''
    )
    SELECT COUNT(*)::int AS all_count,
           COUNT(*) FILTER (WHERE in_organic_serp)::int AS organic_serp_count,
           COUNT(*) FILTER (WHERE in_newborn)::int AS newborn_count,
           COUNT(*) FILTER (WHERE in_related)::int AS related_count,
           COUNT(*) FILTER (WHERE in_creators)::int AS creators_count,
           COUNT(*) FILTER (WHERE in_promoted_ads)::int AS promoted_ads_count,
           COUNT(*) FILTER (WHERE has_zero_annotations)::int AS zero_annotation_pins_count,
           COALESCE((SELECT cnt FROM ann_slug_cnt), 0)::int AS total_unique_slugs
    FROM pin_surfaces;
  `;
  const r = Array.isArray(rows) ? rows[0] : null;
  const rawUnique = toNullableNumber(r?.total_unique_slugs);
  return {
    all: Number(r?.all_count || 0), organic_serp: Number(r?.organic_serp_count || 0),
    newborn: Number(r?.newborn_count || 0), related: Number(r?.related_count || 0),
    creators: Number(r?.creators_count || 0), promoted_ads: Number(r?.promoted_ads_count || 0),
    zero_annotation_pins_count: Number(r?.zero_annotation_pins_count || 0),
    total_unique_slugs: rawUnique !== null ? Math.max(0, Math.trunc(rawUnique)) : null
  };
}

export async function queryCampaignScopedPinMetrics(sql, { fid, wid, surface = 'all', includeRelated = true }) {
  const enrichedSql = buildEnrichedPinsCteSql(sql, { fid, wid, surface, includeRelated });
  const titleSlugSql = interestSlugPgExprSql(sql, 'ep.title');
  const tagSlugSql = interestSlugPgExprSql(sql, 'dt.raw_tag');
  return await sql`
    WITH ${enrichedSql},
    raw_pin_tags AS (
      SELECT ep.pin_id, t.raw_tag FROM enriched_pins ep
      CROSS JOIN LATERAL UNNEST(public.pae_extract_annotation_tags(ep.visual_annotations)) AS t(raw_tag)
      WHERE LENGTH(BTRIM(t.raw_tag)) >= 1
    ),
    distinct_tag_slugs AS MATERIALIZED (
      SELECT dt.raw_tag, ${tagSlugSql} AS slug_val FROM (SELECT DISTINCT raw_tag FROM raw_pin_tags) dt
    ),
    pin_tags_agg AS (
      SELECT rpt.pin_id, ARRAY_AGG(DISTINCT dts.slug_val) AS tag_slugs
      FROM raw_pin_tags rpt JOIN distinct_tag_slugs dts ON dts.raw_tag = rpt.raw_tag
      WHERE dts.slug_val <> '' GROUP BY rpt.pin_id
    )
    SELECT ep.pin_idx, ep.save_count, ep.ws_vel, ep.pin_id, ${titleSlugSql} AS title_slug,
           COALESCE(pta.tag_slugs, ARRAY[]::text[]) AS tag_slugs
    FROM enriched_pins ep LEFT JOIN pin_tags_agg pta ON pta.pin_id = ep.pin_id
    ORDER BY ep.pin_idx ASC;
  `;
}

export async function queryCampaignSurfaceAnnotations(sql, { fid, wid, surface = 'all', includeRelated = true }) {
  const prefixSql = buildPinTagsPrefixCteSql(sql, { fid, wid, surface, includeRelated, minTagLen: 2 });
  const leanPayloadSql = leanTaxonomyPayloadSql(sql);
  return await sql`
    WITH ${prefixSql},
    tag_kw_counts AS (
      SELECT pts.slug_val AS slug, COUNT(DISTINCT kw_el)::int AS kw_count
      FROM pin_tag_slugs pts CROSS JOIN LATERAL UNNEST(COALESCE(pts.kw_ids, ARRAY[]::int[])) AS kw_el
      WHERE pts.slug_val <> '' GROUP BY pts.slug_val
    ),
    agg_tags AS (
      SELECT pts.slug_val AS slug, MIN(pts.raw_tag) AS sample_tag,
             COUNT(DISTINCT pts.pin_id)::int AS pin_count, ARRAY_AGG(DISTINCT pts.pin_idx)::int[] AS pin_idxs,
             COUNT(DISTINCT pts.pin_id) FILTER (WHERE 'organic_serp' = ANY(pts.surfaces))::int AS organic_serp_pins,
             COUNT(DISTINCT pts.pin_id) FILTER (WHERE 'newborn' = ANY(pts.surfaces))::int AS newborn_pins,
             COUNT(DISTINCT pts.pin_id) FILTER (WHERE 'related' = ANY(pts.surfaces))::int AS related_pins,
             COUNT(DISTINCT pts.pin_id) FILTER (WHERE 'creators' = ANY(pts.surfaces))::int AS creators_pins,
             COUNT(DISTINCT pts.pin_id) FILTER (WHERE 'promoted_ads' = ANY(pts.surfaces))::int AS promoted_ads_pins,
             COALESCE(SUM(COALESCE(pts.save_count, 0)), 0)::bigint AS total_saves,
             ROUND(AVG(pts.save_count) FILTER (WHERE pts.save_count IS NOT NULL))::bigint AS avg_saves,
             CASE WHEN COUNT(pts.ws_vel) > 0 THEN ROUND(COALESCE(SUM(GREATEST(0, pts.ws_vel)), 0)::numeric, 1)::double precision ELSE NULL END AS velocity_sum,
             ROUND((AVG(GREATEST(0, pts.ws_vel)) FILTER (WHERE pts.ws_vel IS NOT NULL))::numeric, 1)::double precision AS velocity_avg
      FROM pin_tag_slugs pts WHERE pts.slug_val <> '' GROUP BY pts.slug_val
    )
    SELECT ag.slug, ag.sample_tag, ag.pin_count, ag.pin_idxs, COALESCE(tkc.kw_count, 0)::int AS kw_count,
           ag.organic_serp_pins, ag.newborn_pins, ag.related_pins, ag.creators_pins, ag.promoted_ads_pins,
           ag.total_saves, ag.avg_saves, ag.velocity_sum, ag.velocity_avg,
           ${leanPayloadSql} AS taxonomy_payload, tc.updated_at AS taxonomy_updated_at
    FROM agg_tags ag
    LEFT JOIN tag_kw_counts tkc ON tkc.slug = ag.slug
    LEFT JOIN trends_cache tc ON tc.cache_kind = 'interest_taxonomy' AND tc.country = 'US' AND tc.filter_key = ag.slug
    ORDER BY ag.velocity_sum DESC NULLS LAST, ag.pin_count DESC, ag.total_saves DESC LIMIT 5000;
  `;
}

export async function queryCampaignMatrixPairs(sql, { fid, wid, surface = 'all', includeRelated = true }) {
  const prefixSql = buildPinTagsPrefixCteSql(sql, { fid, wid, surface, includeRelated, minTagLen: 3 });
  const kwCountSql = sql`COALESCE((SELECT COUNT(DISTINCT kw_el)::int FROM scoped_pins sp_k CROSS JOIN LATERAL UNNEST(COALESCE(sp_k.kw_ids, ARRAY[]::int[])) AS kw_el WHERE sp_k.pin_id = ANY(rc.pin_ids)), 0)::int AS kw_count`;
  const rows = await sql`
    WITH ${prefixSql},
    freq_tags AS (
      SELECT slug_val, MIN(raw_tag) AS sample_tag, COUNT(*)::int AS g_cnt
      FROM pin_tag_slugs WHERE slug_val <> '' GROUP BY slug_val HAVING COUNT(*) >= 2
      ORDER BY COUNT(*) DESC, slug_val ASC LIMIT 55
    ),
    capped_pt AS (
      SELECT * FROM (
        SELECT pt.pin_id, pt.save_count, pt.ws_vel, pt.slug_val, ft.sample_tag, ft.g_cnt,
               ROW_NUMBER() OVER (PARTITION BY pt.pin_id ORDER BY ft.g_cnt DESC, pt.slug_val ASC) AS rn
        FROM pin_tag_slugs pt JOIN freq_tags ft ON ft.slug_val = pt.slug_val
      ) r WHERE r.rn <= 8
    ),
    total_n AS (SELECT GREATEST(1, COUNT(DISTINCT pin_id))::int AS n FROM capped_pt),
    raw_combos AS (
      SELECT a.slug_val AS slug_a, b.slug_val AS slug_b, MIN(a.sample_tag) AS tag_a, MIN(b.sample_tag) AS tag_b,
             MAX(a.g_cnt)::int AS fa, MAX(b.g_cnt)::int AS fb,
             (SELECT n FROM total_n) AS total_n, COUNT(DISTINCT a.pin_id)::int AS pin_count, ARRAY_AGG(DISTINCT a.pin_id) AS pin_ids,
             COALESCE(SUM(COALESCE(a.save_count, 0)), 0)::bigint AS total_saves,
             ROUND(AVG(a.save_count) FILTER (WHERE a.save_count IS NOT NULL))::bigint AS avg_saves,
             CASE WHEN COUNT(a.ws_vel) > 0 THEN ROUND(COALESCE(SUM(GREATEST(0, a.ws_vel)), 0)::numeric, 1)::double precision ELSE NULL END AS velocity_sum,
             ROUND((AVG(GREATEST(0, a.ws_vel)) FILTER (WHERE a.ws_vel IS NOT NULL))::numeric, 1)::double precision AS velocity_avg
      FROM capped_pt a JOIN capped_pt b ON b.pin_id = a.pin_id AND a.slug_val < b.slug_val
      GROUP BY a.slug_val, b.slug_val HAVING COUNT(DISTINCT a.pin_id) >= 2
      ORDER BY velocity_sum DESC NULLS LAST, pin_count DESC, total_saves DESC LIMIT 60
    )
    SELECT rc.slug_a, rc.slug_b, rc.tag_a, rc.tag_b, rc.fa, rc.fb,
           rc.total_n, rc.pin_count, rc.total_saves, rc.avg_saves, rc.velocity_sum, rc.velocity_avg, ${kwCountSql}
    FROM raw_combos rc ORDER BY rc.velocity_sum DESC NULLS LAST, rc.pin_count DESC, rc.total_saves DESC;
  `;
  return Array.isArray(rows) ? rows : [];
}

export async function queryCampaignKeywordsAndPivots(sql, { fid, wid }) {
  const kwSlugSql = interestSlugPgExprSql(sql, 'tk.keyword');
  const expSlugSql = interestSlugPgExprSql(sql, 'ke.expanded_term');
  const leanPayloadSql = leanTaxonomyPayloadSql(sql);
  const [kwRows, expRows] = await Promise.all([
    sql`
      SELECT tk.id AS keyword_id, tk.keyword AS term, ${kwSlugSql} AS slug, tk.search_volume, tk.interest_id,
             tk.seo_breadcrumbs, tk.taxonomy_checked_at, ${leanPayloadSql} AS taxonomy_payload, tc.updated_at AS taxonomy_updated_at
      FROM keyword_folder_items kfi JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
      LEFT JOIN trends_cache tc ON tc.cache_kind = 'interest_taxonomy' AND tc.country = 'US' AND tc.filter_key = ${kwSlugSql}
      WHERE kfi.folder_id = ${fid} AND kfi.workspace_id = ${wid}
      ORDER BY tk.search_volume DESC NULLS LAST, tk.keyword ASC;
    `,
    sql`
      SELECT ke.id, ke.seed_keyword_id, ke.seed_term, ke.expanded_term AS term, ke.expanded_term,
             NULLIF(BTRIM(ke.display_label), '') AS display_label,
             ke.source_type, ke.search_volume, ke.interest_id, ke.idea_url, ke.has_taxonomy, ke.expansion_score, ke.routing_status,
             ${expSlugSql} AS slug, ${leanPayloadSql} AS taxonomy_payload, tc.updated_at AS taxonomy_updated_at
      FROM keyword_expansions ke
      LEFT JOIN trends_cache tc ON tc.cache_kind = 'interest_taxonomy' AND tc.country = 'US' AND tc.filter_key = ${expSlugSql}
      WHERE ke.workspace_id = ${wid} AND ke.routing_status <> 'dismissed'
        AND (ke.folder_id = ${fid} OR ke.seed_keyword_id IN (SELECT kfi.keyword_id FROM keyword_folder_items kfi WHERE kfi.folder_id = ${fid} AND kfi.workspace_id = ${wid}))
      ORDER BY ke.expansion_score DESC, ke.search_volume DESC NULLS LAST, ke.id DESC LIMIT 400;
    `
  ]);
  return { keywords: Array.isArray(kwRows) ? kwRows : [], expansions: Array.isArray(expRows) ? expRows : [] };
}
