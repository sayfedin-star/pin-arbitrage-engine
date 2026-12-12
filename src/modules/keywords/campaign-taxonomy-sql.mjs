/**
 * src/modules/keywords/campaign-taxonomy-sql.mjs
 *
 * High-Scale 6-Surface Campaign Taxonomy & Intelligence PostgreSQL Engine (`< 365 LOC`).
 * Canonical Surfaces: `all | organic_serp | newborn | related | creators | promoted_ads`.
 * Enforces single-pass raw JSONB annotation extraction (`rawJsonbAnnotationTermsSql` -> `interestSlugPgExprSql`),
 * live-pin tombstone quarantine (`liveMasterPinPredicateSql`), `fci.tracking_mode = 'full_sweep'` isolation,
 * and zero `cgn_fb.daily_velocity` lifetime-rate fallback.
 */

import { interestSlugPgExprSql } from '../../domain/interest-slug.mjs';
import { toNullableNumber } from '../../lib/validators.mjs';
import { liveMasterPinPredicateSql, rawJsonbAnnotationTermsSql } from '../../lib/live-pin-sql.mjs';
import { buildSurfacePinsUnionSql } from './campaign-taxonomy-surface-sql.mjs';
import {
  CANONICAL_TAXONOMY_SURFACES,
  normalizeTaxonomySurfaceParam,
  round1,
  buildTaxonomyEntrySummary,
  buildCandidateGraphFallbackLateralSql,
  buildTaxonomyVelocityCteSql,
  buildTaxonomyVelocityJoinSql,
  buildEffectiveVelocityExprSql,
  leanTaxonomyPayloadSql,
  buildZeroRawAnnotationsPredicateSql
} from './taxonomy-sql-shared.mjs';

export {
  CANONICAL_TAXONOMY_SURFACES,
  normalizeTaxonomySurfaceParam,
  round1,
  buildTaxonomyEntrySummary,
  buildCandidateGraphFallbackLateralSql,
  buildTaxonomyVelocityCteSql,
  buildTaxonomyVelocityJoinSql,
  buildEffectiveVelocityExprSql,
  buildSurfacePinsUnionSql
};

function buildEnrichedPinsCteSql(sql, { fid, wid, surface, includeRelated = true }) {
  const unionSql = buildSurfacePinsUnionSql(sql, { fid, wid, surface, includeRelated });
  const cgnFbSql = buildCandidateGraphFallbackLateralSql(sql, wid);
  const velCteSql = buildTaxonomyVelocityCteSql(sql, wid);
  const velJoinSql = buildTaxonomyVelocityJoinSql(sql);
  const velExprSql = buildEffectiveVelocityExprSql(sql);
  const livePinSql = liveMasterPinPredicateSql(sql, 'ump');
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
      WHERE COALESCE(ump.is_repin, FALSE) = FALSE AND ${livePinSql}
    )
  `;
}

function buildPinTagsPrefixCteSql(sql, { fid, wid, surface, includeRelated = true, minTagLen = 2 }) {
  const enrichedSql = buildEnrichedPinsCteSql(sql, { fid, wid, surface, includeRelated });
  const rawAnnTermsSql = rawJsonbAnnotationTermsSql(sql, 'ep.visual_annotations');
  const tagSlugSql = interestSlugPgExprSql(sql, 'dt.raw_tag');
  return sql`
    ${enrichedSql},
    raw_pin_tags AS (
      SELECT ep.pin_id, ep.pin_idx, ep.kw_ids, ep.surfaces, ep.save_count, ep.ws_vel, t.raw_tag
      FROM enriched_pins ep
      CROSS JOIN LATERAL ${rawAnnTermsSql} AS t_raw
      CROSS JOIN LATERAL (SELECT LOWER(BTRIM(t_raw.term)) AS raw_tag) t
      WHERE t_raw.term IS NOT NULL AND LENGTH(t.raw_tag) >= ${minTagLen}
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
  const livePinSql = liveMasterPinPredicateSql(sql, 'ump');
  const rawAnnTermsSql = rawJsonbAnnotationTermsSql(sql, 'ump.visual_annotations');
  const zeroAnnSql = buildZeroRawAnnotationsPredicateSql(sql, 'ump.visual_annotations');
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
             BOOL_OR(${zeroAnnSql}) AS has_zero_annotations
      FROM raw_union ru LEFT JOIN universal_master_pins ump ON ump.pin_id = ru.pin_id
      WHERE COALESCE(ump.is_repin, FALSE) = FALSE AND ${livePinSql} GROUP BY ru.pin_id
    ),
    distinct_ann_tags AS (
      SELECT DISTINCT LOWER(BTRIM(t_raw.term)) AS raw_tag
      FROM pin_surfaces ps JOIN universal_master_pins ump ON ump.pin_id = ps.pin_id
      CROSS JOIN LATERAL ${rawAnnTermsSql} AS t_raw
      WHERE ${livePinSql} AND t_raw.term IS NOT NULL AND LENGTH(BTRIM(t_raw.term)) >= 2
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
  const rawAnnTermsSql = rawJsonbAnnotationTermsSql(sql, 'ep.visual_annotations');
  const titleSlugSql = interestSlugPgExprSql(sql, 'ep.title');
  const tagSlugSql = interestSlugPgExprSql(sql, 'dt.raw_tag');
  return await sql`
    WITH ${enrichedSql},
    raw_pin_tags AS (
      SELECT ep.pin_id, LOWER(BTRIM(t_raw.term)) AS raw_tag FROM enriched_pins ep
      CROSS JOIN LATERAL ${rawAnnTermsSql} AS t_raw
      WHERE t_raw.term IS NOT NULL AND LENGTH(BTRIM(t_raw.term)) >= 1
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
