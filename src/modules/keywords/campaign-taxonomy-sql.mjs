/**
 * src/modules/keywords/campaign-taxonomy-sql.mjs
 *
 * High-Scale 6-Surface Campaign Taxonomy & Intelligence PostgreSQL Engine (`< 380 LOC`).
 * Built for 50+ keywords and 15,000+ deduplicated pins: 100% PostgreSQL (`0` live HTTP calls),
 * workspace-anchored 24h velocity, `public.pae_extract_annotation_tags` + `interestSlugPgExprSql`
 * joins to permanent `trends_cache ('interest_taxonomy', 'US')`.
 */

import { interestSlugPgExprSql, slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { classifyInterestHierarchy, normalizeTaxonomyBreadcrumbLinks } from '../../domain/taxonomy-tree.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { buildFolderNewbornOwnershipSql } from '../newborn/inbox-sql-helpers.mjs';

export const VALID_CAMPAIGN_TAXONOMY_SURFACES = Object.freeze([
  'all', 'active_serp', 'vault', 'newborn', 'related', 'keywords_pivots'
]);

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

export function buildSurfacePinsUnionSql(sql, { fid, wid, surface }) {
  const eff = surface === 'keywords_pivots' ? 'all' : surface;
  const parts = [];
  if (eff === 'all' || eff === 'active_serp') {
    parts.push(sql`
      SELECT ksp.pin_id, 'active_serp'::text AS surface_name, ksp.first_seen_at AS anchor_ts,
             kfi.keyword_id AS kw_id, COALESCE(ksp.rank_position, ksp.guest_rank_position) AS best_rank
      FROM keyword_folder_items kfi
      JOIN keyword_serp_positions ksp ON ksp.workspace_id = ${wid} AND ksp.keyword_id = kfi.keyword_id
      WHERE kfi.folder_id = ${fid} AND kfi.workspace_id = ${wid}
        AND ksp.is_displaced = FALSE AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1)
        AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
    `);
  }
  if (eff === 'all' || eff === 'vault') {
    parts.push(sql`
      SELECT ksp.pin_id, 'vault'::text AS surface_name, ksp.first_seen_at AS anchor_ts,
             kfi.keyword_id AS kw_id, COALESCE(ksp.last_known_rank, ksp.last_known_guest_rank) AS best_rank
      FROM keyword_folder_items kfi
      JOIN keyword_serp_positions ksp ON ksp.workspace_id = ${wid} AND ksp.keyword_id = kfi.keyword_id
      WHERE kfi.folder_id = ${fid} AND kfi.workspace_id = ${wid} AND ksp.is_displaced = TRUE
        AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
    `);
  }
  if (eff === 'all' || eff === 'newborn') {
    const nbOwnSql = buildFolderNewbornOwnershipSql(sql, wid, fid);
    parts.push(sql`
      SELECT wnp.pin_id, 'newborn'::text AS surface_name, wnp.first_seen_at AS anchor_ts,
             wnp.source_keyword_id AS kw_id, NULL::int AS best_rank
      FROM workspace_newborn_pins wnp
      WHERE wnp.workspace_id = ${wid} AND wnp.stage <> 'discarded' AND ${nbOwnSql}
    `);
    parts.push(sql`
      SELECT ctp.pin_id, 'newborn'::text AS surface_name, ctp.added_at AS anchor_ts, NULL::int AS kw_id, NULL::int AS best_rank
      FROM campaign_tracked_pins ctp
      WHERE ctp.folder_id = ${fid} AND ctp.workspace_id = ${wid} AND ctp.is_active = TRUE AND ctp.source_type = 'newborn'
    `);
  }
  if (eff === 'all' || eff === 'related') {
    const nbOwnRelSql = buildFolderNewbornOwnershipSql(sql, wid, fid);
    parts.push(sql`
      SELECT cgn.candidate_pin_id AS pin_id, 'related'::text AS surface_name,
             GREATEST(cpgs.created_at, COALESCE(cpgs.last_crawled_at, cpgs.created_at), COALESCE(cgn.extracted_at, cpgs.created_at)) AS anchor_ts,
             NULL::int AS kw_id, NULL::int AS best_rank
      FROM campaign_pin_graph_seeds cpgs
      JOIN candidate_graph_nodes cgn ON cgn.seed_pin_id = cpgs.seed_pin_id
      WHERE cpgs.folder_id = ${fid} AND cpgs.workspace_id = ${wid} AND cpgs.status = 'crawled'
    `);
    parts.push(sql`
      SELECT cgn.candidate_pin_id AS pin_id, 'related'::text AS surface_name,
             GREATEST(camp_seeds.seed_anchor_ts, COALESCE(cgn.extracted_at, camp_seeds.seed_anchor_ts)) AS anchor_ts,
             NULL::int AS kw_id, NULL::int AS best_rank
      FROM (
        SELECT ksp_r.pin_id AS seed_pin_id, MIN(ksp_r.first_seen_at) AS seed_anchor_ts
        FROM keyword_folder_items kfi_r
        JOIN keyword_serp_positions ksp_r ON ksp_r.workspace_id = ${wid} AND ksp_r.keyword_id = kfi_r.keyword_id
        WHERE kfi_r.folder_id = ${fid} AND kfi_r.workspace_id = ${wid}
          AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip_r WHERE kip_r.workspace_id = ${wid} AND kip_r.keyword_id = ksp_r.keyword_id AND kip_r.pin_id = ksp_r.pin_id)
        GROUP BY ksp_r.pin_id
        UNION
        SELECT wnp.pin_id AS seed_pin_id, MIN(wnp.first_seen_at) AS seed_anchor_ts
        FROM workspace_newborn_pins wnp
        WHERE wnp.workspace_id = ${wid} AND wnp.stage <> 'discarded' AND ${nbOwnRelSql}
        GROUP BY wnp.pin_id
        UNION
        SELECT ctp_r.pin_id AS seed_pin_id, MIN(ctp_r.added_at) AS seed_anchor_ts
        FROM campaign_tracked_pins ctp_r
        WHERE ctp_r.folder_id = ${fid} AND ctp_r.workspace_id = ${wid} AND ctp_r.is_active = TRUE
        GROUP BY ctp_r.pin_id
      ) camp_seeds
      JOIN candidate_graph_nodes cgn ON cgn.seed_pin_id = camp_seeds.seed_pin_id
      WHERE EXISTS (SELECT 1 FROM cluster_seeds cs WHERE cs.pin_id = cgn.seed_pin_id AND cs.last_crawled_at IS NOT NULL)
    `);
    parts.push(sql`
      SELECT ctp.pin_id, 'related'::text AS surface_name, ctp.added_at AS anchor_ts, NULL::int AS kw_id, NULL::int AS best_rank
      FROM campaign_tracked_pins ctp
      WHERE ctp.folder_id = ${fid} AND ctp.workspace_id = ${wid} AND ctp.is_active = TRUE AND ctp.source_type = 'related'
    `);
  }
  if (eff === 'all') {
    parts.push(sql`
      SELECT ctp.pin_id, 'tracked'::text AS surface_name, ctp.added_at AS anchor_ts, NULL::int AS kw_id, NULL::int AS best_rank
      FROM campaign_tracked_pins ctp
      WHERE ctp.folder_id = ${fid} AND ctp.workspace_id = ${wid} AND ctp.is_active = TRUE AND ctp.source_type = 'search'
    `);
  }
  return parts.reduce((acc, part) => (acc ? sql`${acc} UNION ALL ${part}` : part), null);
}

export function buildAnchoredVelocityLateralSql(sql) {
  return sql`
    LEFT JOIN LATERAL (
      SELECT CASE WHEN COUNT(*) >= 2 AND MAX(pdm.recorded_date) > MIN(pdm.recorded_date)
        THEN (ARRAY_AGG(pdm.daily_save_velocity ORDER BY pdm.recorded_date DESC))[1] ELSE NULL END AS daily_save_velocity
      FROM pins_daily_metrics pdm
      WHERE (sp.anchor_ts AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
        AND (ump.first_discovered_at AT TIME ZONE 'UTC')::date < (sp.anchor_ts AT TIME ZONE 'UTC')::date
        AND pdm.pin_id = sp.pin_id AND pdm.recorded_date >= (sp.anchor_ts AT TIME ZONE 'UTC')::date
    ) ws_vel ON TRUE
  `;
}

export function buildEffectiveVelocityExprSql(sql) {
  return sql`CASE
    WHEN (sp.anchor_ts AT TIME ZONE 'UTC')::date >= (NOW() AT TIME ZONE 'UTC')::date THEN NULL
    WHEN (ump.first_discovered_at AT TIME ZONE 'UTC')::date < (sp.anchor_ts AT TIME ZONE 'UTC')::date THEN ws_vel.daily_save_velocity
    ELSE ump.daily_save_velocity END`;
}

function buildEnrichedPinsCteSql(sql, { fid, wid, surface }) {
  const unionSql = buildSurfacePinsUnionSql(sql, { fid, wid, surface });
  const velLatSql = buildAnchoredVelocityLateralSql(sql);
  const velExprSql = buildEffectiveVelocityExprSql(sql);
  return sql`
    raw_union AS (${unionSql}),
    scoped_pins AS (
      SELECT ru.pin_id, MIN(ru.anchor_ts) AS anchor_ts,
             ARRAY_AGG(DISTINCT ru.kw_id) FILTER (WHERE ru.kw_id IS NOT NULL) AS kw_ids
      FROM raw_union ru GROUP BY ru.pin_id
    ),
    enriched_pins AS (
      SELECT sp.pin_id, sp.kw_ids, ump.save_count, ump.visual_annotations, ${velExprSql} AS ws_vel,
             DENSE_RANK() OVER (ORDER BY sp.pin_id)::int AS pin_idx
      FROM scoped_pins sp
      JOIN universal_master_pins ump ON ump.pin_id = sp.pin_id
      ${velLatSql}
      WHERE COALESCE(ump.is_repin, FALSE) = FALSE
    )
  `;
}

export function leanTaxonomyPayloadSql(sql) {
  return sql`CASE WHEN tc.payload IS NULL THEN NULL ELSE jsonb_build_object(
    'mapped', tc.payload->'mapped',
    'interest_id', COALESCE(tc.payload->'interest_id', tc.payload->'id'),
    'id', tc.payload->'id',
    'name', COALESCE(tc.payload->'name', tc.payload->'key'),
    'key', tc.payload->'key',
    'url_name', tc.payload->'url_name',
    'search_volume', tc.payload->'search_volume',
    'internal_search_count', tc.payload->'internal_search_count',
    'has_explicit_volume', tc.payload->'has_explicit_volume',
    'canonical_url', tc.payload->'canonical_url',
    'seo_breadcrumbs', tc.payload->'seo_breadcrumbs',
    'seo_breadcrumb_links', tc.payload->'seo_breadcrumb_links'
  ) END`;
}

function buildPinTagsPrefixCteSql(sql, { fid, wid, surface, minTagLen = 2 }) {
  const enrichedSql = buildEnrichedPinsCteSql(sql, { fid, wid, surface });
  const tagSlugSql = interestSlugPgExprSql(sql, 'dt.raw_tag');
  return sql`
    ${enrichedSql},
    raw_pin_tags AS (
      SELECT ep.pin_id, ep.pin_idx, ep.kw_ids, ep.save_count, ep.ws_vel, t.raw_tag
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
        rpt.pin_id, rpt.pin_idx, rpt.kw_ids, rpt.save_count, rpt.ws_vel, rpt.raw_tag, dts.slug_val
      FROM raw_pin_tags rpt
      JOIN distinct_tag_slugs dts ON dts.raw_tag = rpt.raw_tag
      WHERE dts.slug_val <> ''
      ORDER BY rpt.pin_id, dts.slug_val, LENGTH(rpt.raw_tag) ASC
    )
  `;
}

export async function queryCampaignSurfaceCounts(sql, { fid, wid }) {
  const allUnionSql = buildSurfacePinsUnionSql(sql, { fid, wid, surface: 'all' });
  const kwSlugSql = interestSlugPgExprSql(sql, 'tk.keyword');
  const expSlugSql = interestSlugPgExprSql(sql, 'ke.expanded_term');
  const rows = await sql`
    WITH raw_union AS (${allUnionSql}),
    pin_surfaces AS (
      SELECT ru.pin_id,
             BOOL_OR(ru.surface_name = 'active_serp') AS in_active_serp, BOOL_OR(ru.surface_name = 'vault') AS in_vault,
             BOOL_OR(ru.surface_name = 'newborn') AS in_newborn, BOOL_OR(ru.surface_name = 'related') AS in_related
      FROM raw_union ru JOIN universal_master_pins ump ON ump.pin_id = ru.pin_id GROUP BY ru.pin_id
    ),
    kw_pivot_cnt AS (
      SELECT COUNT(DISTINCT slug)::int AS cnt FROM (
        SELECT ${kwSlugSql} AS slug FROM keyword_folder_items kfi JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
        WHERE kfi.folder_id = ${fid} AND kfi.workspace_id = ${wid}
        UNION
        SELECT ${expSlugSql} AS slug FROM keyword_expansions ke
        WHERE ke.workspace_id = ${wid} AND ke.routing_status <> 'dismissed'
          AND (ke.folder_id = ${fid} OR ke.seed_keyword_id IN (SELECT kfi2.keyword_id FROM keyword_folder_items kfi2 WHERE kfi2.folder_id = ${fid} AND kfi2.workspace_id = ${wid}))
      ) kp WHERE slug <> ''
    )
    SELECT COUNT(*)::int AS all_count, COUNT(*) FILTER (WHERE in_active_serp)::int AS active_serp_count,
           COUNT(*) FILTER (WHERE in_vault)::int AS vault_count, COUNT(*) FILTER (WHERE in_newborn)::int AS newborn_count,
           COUNT(*) FILTER (WHERE in_related)::int AS related_count, COALESCE((SELECT cnt FROM kw_pivot_cnt), 0)::int AS keywords_pivots_count
    FROM pin_surfaces;
  `;
  const r = Array.isArray(rows) ? rows[0] : null;
  return {
    all: Number(r?.all_count || 0), active_serp: Number(r?.active_serp_count || 0),
    vault: Number(r?.vault_count || 0), newborn: Number(r?.newborn_count || 0),
    related: Number(r?.related_count || 0), keywords_pivots: Number(r?.keywords_pivots_count || 0)
  };
}

export async function queryCampaignScopedPinMetrics(sql, { fid, wid, surface = 'all' }) {
  const enrichedSql = buildEnrichedPinsCteSql(sql, { fid, wid, surface });
  return await sql`WITH ${enrichedSql} SELECT ep.pin_idx, ep.save_count, ep.ws_vel FROM enriched_pins ep ORDER BY ep.pin_idx ASC;`;
}

export async function queryCampaignSurfaceAnnotations(sql, { fid, wid, surface = 'all' }) {
  const prefixSql = buildPinTagsPrefixCteSql(sql, { fid, wid, surface, minTagLen: 2 });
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
             COALESCE(SUM(COALESCE(pts.save_count, 0)), 0)::bigint AS total_saves,
             ROUND(AVG(pts.save_count) FILTER (WHERE pts.save_count IS NOT NULL))::bigint AS avg_saves,
             CASE WHEN COUNT(pts.ws_vel) > 0 THEN ROUND(COALESCE(SUM(GREATEST(0, pts.ws_vel)), 0)::numeric, 1)::double precision ELSE NULL END AS velocity_sum,
             ROUND((AVG(GREATEST(0, pts.ws_vel)) FILTER (WHERE pts.ws_vel IS NOT NULL))::numeric, 1)::double precision AS velocity_avg
      FROM pin_tag_slugs pts WHERE pts.slug_val <> '' GROUP BY pts.slug_val
    )
    SELECT ag.slug, ag.sample_tag, ag.pin_count, ag.pin_idxs, COALESCE(tkc.kw_count, 0)::int AS kw_count,
           ag.total_saves, ag.avg_saves, ag.velocity_sum, ag.velocity_avg,
           ${leanPayloadSql} AS taxonomy_payload, tc.updated_at AS taxonomy_updated_at
    FROM agg_tags ag
    LEFT JOIN tag_kw_counts tkc ON tkc.slug = ag.slug
    LEFT JOIN trends_cache tc ON tc.cache_kind = 'interest_taxonomy' AND tc.country = 'US' AND tc.filter_key = ag.slug
    ORDER BY ag.velocity_sum DESC NULLS LAST, ag.pin_count DESC, ag.total_saves DESC LIMIT 5000;
  `;
}

async function queryMatrixNgramLevel(sql, { fid, wid, surface, arity }) {
  const prefixSql = buildPinTagsPrefixCteSql(sql, { fid, wid, surface, minTagLen: 3 });
  const freqLimit = arity === 3 ? 45 : 60;
  const perPinCap = arity === 3 ? 6 : 8;
  const rowLimit = arity === 3 ? 40 : 60;
  const headSql = sql`
    WITH ${prefixSql},
    freq_tags AS (
      SELECT slug_val, MIN(raw_tag) AS sample_tag, COUNT(*)::int AS g_cnt
      FROM pin_tag_slugs WHERE slug_val <> '' GROUP BY slug_val HAVING COUNT(*) >= 2
      ORDER BY COUNT(*) DESC, slug_val ASC LIMIT ${freqLimit}
    ),
    capped_pt AS (
      SELECT * FROM (
        SELECT pt.pin_id, pt.save_count, pt.ws_vel, pt.slug_val, ft.sample_tag, ft.g_cnt,
               ROW_NUMBER() OVER (PARTITION BY pt.pin_id ORDER BY ft.g_cnt DESC, pt.slug_val ASC) AS rn
        FROM pin_tag_slugs pt JOIN freq_tags ft ON ft.slug_val = pt.slug_val
      ) r WHERE r.rn <= ${perPinCap}
    ),
    total_n AS (SELECT GREATEST(1, COUNT(DISTINCT pin_id))::int AS n FROM capped_pt)
  `;
  const metricsSql = sql`
    (SELECT n FROM total_n) AS total_n, COUNT(DISTINCT a.pin_id)::int AS pin_count,
    COALESCE(SUM(COALESCE(a.save_count, 0)), 0)::bigint AS total_saves,
    ROUND(AVG(a.save_count) FILTER (WHERE a.save_count IS NOT NULL))::bigint AS avg_saves,
    CASE WHEN COUNT(a.ws_vel) > 0 THEN ROUND(COALESCE(SUM(GREATEST(0, a.ws_vel)), 0)::numeric, 1)::double precision ELSE NULL END AS velocity_sum,
    ROUND((AVG(GREATEST(0, a.ws_vel)) FILTER (WHERE a.ws_vel IS NOT NULL))::numeric, 1)::double precision AS velocity_avg
  `;
  if (arity === 3) {
    return await sql`
      ${headSql}
      SELECT a.slug_val AS slug_a, b.slug_val AS slug_b, c.slug_val AS slug_c,
             MIN(a.sample_tag) AS tag_a, MIN(b.sample_tag) AS tag_b, MIN(c.sample_tag) AS tag_c,
             MAX(a.g_cnt)::int AS fa, MAX(b.g_cnt)::int AS fb, MAX(c.g_cnt)::int AS fc, ${metricsSql}
      FROM capped_pt a JOIN capped_pt b ON b.pin_id = a.pin_id AND a.slug_val < b.slug_val
      JOIN capped_pt c ON c.pin_id = a.pin_id AND b.slug_val < c.slug_val
      GROUP BY a.slug_val, b.slug_val, c.slug_val HAVING COUNT(DISTINCT a.pin_id) >= 2
      ORDER BY velocity_sum DESC NULLS LAST, pin_count DESC, total_saves DESC LIMIT ${rowLimit};
    `;
  }
  return await sql`
    ${headSql}
    SELECT a.slug_val AS slug_a, b.slug_val AS slug_b, MIN(a.sample_tag) AS tag_a, MIN(b.sample_tag) AS tag_b,
           MAX(a.g_cnt)::int AS fa, MAX(b.g_cnt)::int AS fb, ${metricsSql}
    FROM capped_pt a JOIN capped_pt b ON b.pin_id = a.pin_id AND a.slug_val < b.slug_val
    GROUP BY a.slug_val, b.slug_val HAVING COUNT(DISTINCT a.pin_id) >= 2
    ORDER BY velocity_sum DESC NULLS LAST, pin_count DESC, total_saves DESC LIMIT ${rowLimit};
  `;
}

export async function queryCampaignMatrixNgrams(sql, { fid, wid, surface = 'all' }) {
  const [pairs, triplets] = await Promise.all([
    queryMatrixNgramLevel(sql, { fid, wid, surface, arity: 2 }),
    queryMatrixNgramLevel(sql, { fid, wid, surface, arity: 3 })
  ]);
  return { pairs: Array.isArray(pairs) ? pairs : [], triplets: Array.isArray(triplets) ? triplets : [] };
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
      SELECT ke.id, ke.seed_keyword_id, ke.seed_term, ke.expanded_term AS term,
             COALESCE(NULLIF(ke.display_label, ''), ke.expanded_term) AS display_label,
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
