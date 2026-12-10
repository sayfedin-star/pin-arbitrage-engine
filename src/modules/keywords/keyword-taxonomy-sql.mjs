/**
 * src/modules/keywords/keyword-taxonomy-sql.mjs
 *
 * Keyword Studio 6-Surface Taxonomy & Intelligence PostgreSQL Engine (`< 350 LOC`).
 * Surfaces: `all | serp | vault | newborn | related | keywords`.
 * Strictly enforces workspace isolation via `workspaceOwnsCrawledGraphSeedSql` for Related Pins,
 * workspace-anchored 24h velocity, pre-deduped `interestSlugPgExprSql` regex & lean JSONB projections.
 */

import { formatTagTitleCase } from '../../domain/pin-intelligence.mjs';
import { interestSlugPgExprSql, slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { toNullableNumber } from '../../lib/validators.mjs';
import { workspaceOwnsCrawledGraphSeedSql } from '../workspaces/seed-ownership-sql.mjs';
import { buildNewbornRunProvenanceExistsSql } from '../newborn/inbox-sql-helpers.mjs';
import { sanitizeVisualAnnotationsWire } from './displaced-and-tombstones.mjs';
import {
  buildCandidateGraphFallbackLateralSql,
  buildAnchoredVelocityLateralSql,
  buildEffectiveVelocityExprSql,
  leanTaxonomyPayloadSql
} from './campaign-taxonomy-sql.mjs';
import { resolveTaxonomyPinProvenance, sanitizeFallbackDomain } from './campaign-taxonomy-helpers.mjs';

export const VALID_KEYWORD_TAXONOMY_SURFACES = Object.freeze([
  'all', 'serp', 'vault', 'newborn', 'related', 'keywords'
]);

function buildKeywordNewbornWhereSql(sql, { wid, kid, lowerKeyword }) {
  const cleanKw = String(lowerKeyword || '').trim().toLowerCase();
  if (!cleanKw) return sql`wnp.workspace_id = ${wid} AND wnp.stage <> 'discarded' AND wnp.source_keyword_id = ${kid}`;
  const runProvSql = buildNewbornRunProvenanceExistsSql(sql, wid, { lowerKeywordSql: sql`${cleanKw}`, keywordIdSql: sql`${kid}`, useRunAliases: true });
  return sql`wnp.workspace_id = ${wid} AND wnp.stage <> 'discarded' AND ((wnp.source_keyword_id IS NOT NULL AND wnp.source_keyword_id = ${kid}) OR (wnp.seed_query IS NOT NULL AND LOWER(BTRIM(wnp.seed_query)) = ${cleanKw}) OR (wnp.metadata ? 'root_seed_query' AND LOWER(BTRIM(COALESCE(wnp.metadata->>'root_seed_query', ''))) = ${cleanKw}) OR ${runProvSql})`;
}

function buildCtpKeywordMatchSql(sql, { wid, kid, cleanKw }) {
  const singleKwFolderSql = sql`(
    EXISTS (SELECT 1 FROM keyword_folder_items kfi_sk WHERE kfi_sk.folder_id = ctp.folder_id AND kfi_sk.workspace_id = ${wid} AND kfi_sk.keyword_id = ${kid})
    AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi_oth WHERE kfi_oth.folder_id = ctp.folder_id AND kfi_oth.workspace_id = ${wid} AND kfi_oth.keyword_id <> ${kid})
  )`;
  if (!cleanKw) return singleKwFolderSql;
  return sql`(LOWER(BTRIM(COALESCE(ctp.seed_query, ''))) = ${cleanKw} OR ${singleKwFolderSql})`;
}

function buildKeywordSurfacePinsUnionSql(sql, { kid, wid, lowerKeyword, surface }) {
  const eff = surface === 'keywords' ? 'all' : surface;
  const cleanKw = String(lowerKeyword || '').trim().toLowerCase();
  const ctpMatchSql = buildCtpKeywordMatchSql(sql, { wid, kid, cleanKw });
  const parts = [];
  if (eff === 'all' || eff === 'serp') {
    parts.push(sql`
      SELECT ksp.pin_id, 'serp'::text AS surface_name, ksp.first_seen_at AS anchor_ts,
             NULLIF(ksp.rank_position, 0) AS active_rank_position, NULLIF(ksp.guest_rank_position, 0) AS active_guest_rank_position, NULL::int AS displaced_rank
      FROM keyword_serp_positions ksp
      WHERE ksp.workspace_id = ${wid} AND ksp.keyword_id = ${kid}
        AND ksp.is_displaced = FALSE AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1)
        AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ${kid} AND kip.pin_id = ksp.pin_id)
    `);
  }
  if (eff === 'all' || eff === 'vault') {
    parts.push(sql`
      SELECT ksp.pin_id, 'vault'::text AS surface_name, ksp.first_seen_at AS anchor_ts,
             NULL::int AS active_rank_position, NULL::int AS active_guest_rank_position,
             COALESCE(NULLIF(ksp.last_known_rank, 0), NULLIF(ksp.last_known_guest_rank, 0)) AS displaced_rank
      FROM keyword_serp_positions ksp
      WHERE ksp.workspace_id = ${wid} AND ksp.keyword_id = ${kid} AND ksp.is_displaced = TRUE
        AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ${kid} AND kip.pin_id = ksp.pin_id)
    `);
  }
  if (eff === 'all' || eff === 'newborn') {
    const nbWhereSql = buildKeywordNewbornWhereSql(sql, { wid, kid, lowerKeyword });
    parts.push(sql`
      SELECT wnp.pin_id, 'newborn'::text AS surface_name, wnp.first_seen_at AS anchor_ts,
             NULL::int AS active_rank_position, NULL::int AS active_guest_rank_position, NULL::int AS displaced_rank
      FROM workspace_newborn_pins wnp WHERE ${nbWhereSql}
    `);
    parts.push(sql`
      SELECT ctp.pin_id, 'newborn'::text AS surface_name, ctp.added_at AS anchor_ts,
             NULL::int AS active_rank_position, NULL::int AS active_guest_rank_position, NULL::int AS displaced_rank
      FROM campaign_tracked_pins ctp
      WHERE ctp.workspace_id = ${wid} AND ctp.is_active = TRUE AND ctp.source_type = 'newborn' AND ${ctpMatchSql}
    `);
  }
  if (eff === 'all' || eff === 'related') {
    const nbSeedWhereSql = buildKeywordNewbornWhereSql(sql, { wid, kid, lowerKeyword });
    const ownsCrawledSeedSql = workspaceOwnsCrawledGraphSeedSql(sql, wid, 'cgn.seed_pin_id');
    const seedBranches = [
      sql`
        SELECT ksp_s.pin_id AS seed_pin_id, MIN(ksp_s.first_seen_at) AS seed_anchor_ts
        FROM keyword_serp_positions ksp_s
        WHERE ksp_s.workspace_id = ${wid} AND ksp_s.keyword_id = ${kid}
          AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip_s WHERE kip_s.workspace_id = ${wid} AND kip_s.keyword_id = ${kid} AND kip_s.pin_id = ksp_s.pin_id)
        GROUP BY ksp_s.pin_id
      `,
      sql`
        SELECT wnp.pin_id AS seed_pin_id, MIN(wnp.first_seen_at) AS seed_anchor_ts
        FROM workspace_newborn_pins wnp WHERE ${nbSeedWhereSql} GROUP BY wnp.pin_id
      `,
      sql`
        SELECT ctp.pin_id AS seed_pin_id, MIN(ctp.added_at) AS seed_anchor_ts
        FROM campaign_tracked_pins ctp
        WHERE ctp.workspace_id = ${wid} AND ctp.is_active = TRUE
          AND (${ctpMatchSql} OR EXISTS (
            SELECT 1 FROM keyword_serp_positions ksp_c
            WHERE ksp_c.workspace_id = ${wid} AND ksp_c.keyword_id = ${kid} AND ksp_c.pin_id = ctp.pin_id
              AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip_c WHERE kip_c.workspace_id = ${wid} AND kip_c.keyword_id = ${kid} AND kip_c.pin_id = ksp_c.pin_id)
          ))
        GROUP BY ctp.pin_id
      `,
      sql`
        SELECT cpgs.seed_pin_id, MIN(GREATEST(cpgs.created_at, COALESCE(cpgs.last_crawled_at, cpgs.created_at))) AS seed_anchor_ts
        FROM campaign_pin_graph_seeds cpgs
        WHERE cpgs.workspace_id = ${wid}
          AND (cpgs.status = 'crawled' OR EXISTS (SELECT 1 FROM cluster_seeds cs_g WHERE cs_g.pin_id = cpgs.seed_pin_id AND cs_g.last_crawled_at IS NOT NULL))
          AND (
            EXISTS (SELECT 1 FROM keyword_serp_positions ksp_g WHERE ksp_g.workspace_id = ${wid} AND ksp_g.keyword_id = ${kid} AND ksp_g.pin_id = cpgs.seed_pin_id
              AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip_g WHERE kip_g.workspace_id = ${wid} AND kip_g.keyword_id = ${kid} AND kip_g.pin_id = ksp_g.pin_id))
            OR EXISTS (SELECT 1 FROM workspace_newborn_pins wnp WHERE wnp.pin_id = cpgs.seed_pin_id AND ${nbSeedWhereSql})
            OR EXISTS (SELECT 1 FROM campaign_tracked_pins ctp WHERE ctp.workspace_id = ${wid} AND ctp.is_active = TRUE AND ctp.pin_id = cpgs.seed_pin_id AND ${ctpMatchSql})
            OR (EXISTS (SELECT 1 FROM keyword_folder_items kfi_g WHERE kfi_g.folder_id = cpgs.folder_id AND kfi_g.workspace_id = ${wid} AND kfi_g.keyword_id = ${kid})
              AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi_go WHERE kfi_go.folder_id = cpgs.folder_id AND kfi_go.workspace_id = ${wid} AND kfi_go.keyword_id <> ${kid}))
          )
        GROUP BY cpgs.seed_pin_id
      `
    ];
    if (cleanKw) {
      seedBranches.push(sql`
        SELECT ww.entity_key AS seed_pin_id, MIN(GREATEST(ww.created_at, COALESCE(ww.last_swept_at, ww.created_at))) AS seed_anchor_ts
        FROM workspace_watchlist ww
        WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'pin'
          AND (ww.is_paused = FALSE OR ww.last_swept_at IS NOT NULL)
          AND POSITION(${cleanKw} IN LOWER(COALESCE(ww.notes, ''))) > 0
        GROUP BY ww.entity_key
      `);
    }
    const seedUnionSql = seedBranches.reduce((acc, part) => (acc ? sql`${acc} UNION ALL ${part}` : part), null);
    parts.push(sql`
      SELECT * FROM (
        WITH kw_seeds AS (
          SELECT seed_pin_id, MIN(seed_anchor_ts) AS seed_anchor_ts FROM (${seedUnionSql}) raw_kw_seeds GROUP BY seed_pin_id
        )
        SELECT cgn.candidate_pin_id AS pin_id, 'related'::text AS surface_name,
               GREATEST(kw_seeds.seed_anchor_ts, COALESCE(cgn.extracted_at, kw_seeds.seed_anchor_ts)) AS anchor_ts,
               NULL::int AS active_rank_position, NULL::int AS active_guest_rank_position, NULL::int AS displaced_rank
        FROM kw_seeds
        JOIN candidate_graph_nodes cgn ON cgn.seed_pin_id = kw_seeds.seed_pin_id
        WHERE ${ownsCrawledSeedSql}
        UNION ALL
        SELECT ctp.pin_id, 'related'::text AS surface_name, ctp.added_at AS anchor_ts,
               NULL::int AS active_rank_position, NULL::int AS active_guest_rank_position, NULL::int AS displaced_rank
        FROM campaign_tracked_pins ctp
        WHERE ctp.workspace_id = ${wid} AND ctp.is_active = TRUE AND ctp.source_type = 'related'
          AND (${ctpMatchSql} OR (ctp.source_ref <> '' AND ctp.source_ref IN (SELECT seed_pin_id FROM kw_seeds)))
      ) rel_union
    `);
  }
  return parts.reduce((acc, part) => (acc ? sql`${acc} UNION ALL ${part}` : part), null);
}

function buildKeywordEnrichedPinsCteSql(sql, { kid, wid, lowerKeyword, surface }) {
  const unionSql = buildKeywordSurfacePinsUnionSql(sql, { kid, wid, lowerKeyword, surface });
  const cgnFbSql = buildCandidateGraphFallbackLateralSql(sql, wid);
  const velLatSql = buildAnchoredVelocityLateralSql(sql);
  const velExprSql = buildEffectiveVelocityExprSql(sql);
  return sql`
    raw_union AS (${unionSql}),
    scoped_pins AS (SELECT ru.pin_id, MIN(ru.anchor_ts) AS anchor_ts FROM raw_union ru GROUP BY ru.pin_id),
    enriched_pins AS (
      SELECT sp.pin_id, COALESCE(ump.save_count, cgn_fb.saves) AS save_count,
             COALESCE(ump.title, cgn_fb.title) AS title,
             COALESCE(ump.visual_annotations, '[]'::jsonb) AS visual_annotations, ${velExprSql} AS ws_vel,
             DENSE_RANK() OVER (ORDER BY sp.pin_id)::int AS pin_idx
      FROM scoped_pins sp
      LEFT JOIN universal_master_pins ump ON ump.pin_id = sp.pin_id
      ${cgnFbSql}
      ${velLatSql}
      WHERE COALESCE(ump.is_repin, FALSE) = FALSE
    )
  `;
}

function buildKeywordPinTagsCteSql(sql, { kid, wid, lowerKeyword, surface, minTagLen = 2 }) {
  const enrichedSql = buildKeywordEnrichedPinsCteSql(sql, { kid, wid, lowerKeyword, surface });
  const tagSlugSql = interestSlugPgExprSql(sql, 'dt.raw_tag');
  return sql`
    ${enrichedSql},
    raw_pin_tags AS (
      SELECT ep.pin_id, ep.pin_idx, ep.save_count, ep.ws_vel, t.raw_tag
      FROM enriched_pins ep
      CROSS JOIN LATERAL UNNEST(public.pae_extract_annotation_tags(ep.visual_annotations)) AS t(raw_tag)
      WHERE LENGTH(BTRIM(t.raw_tag)) >= ${minTagLen}
    ),
    distinct_tag_slugs AS MATERIALIZED (
      SELECT dt.raw_tag, ${tagSlugSql} AS slug_val FROM (SELECT DISTINCT raw_tag FROM raw_pin_tags) dt
    ),
    pin_tag_slugs AS (
      SELECT DISTINCT ON (rpt.pin_id, dts.slug_val)
        rpt.pin_id, rpt.pin_idx, rpt.save_count, rpt.ws_vel, rpt.raw_tag, dts.slug_val
      FROM raw_pin_tags rpt
      JOIN distinct_tag_slugs dts ON dts.raw_tag = rpt.raw_tag
      WHERE dts.slug_val <> ''
      ORDER BY rpt.pin_id, dts.slug_val, LENGTH(rpt.raw_tag) ASC
    )
  `;
}

export async function queryKeywordSurfaceCounts(sql, { kid, wid, lowerKeyword }) {
  const allUnionSql = buildKeywordSurfacePinsUnionSql(sql, { kid, wid, lowerKeyword, surface: 'all' });
  const kwSlugSql = interestSlugPgExprSql(sql, 'tk.keyword');
  const expSlugSql = interestSlugPgExprSql(sql, 'ke.expanded_term');
  const rows = await sql`
    WITH raw_union AS (${allUnionSql}),
    pin_surfaces AS (
      SELECT ru.pin_id, BOOL_OR(ru.surface_name = 'serp') AS in_serp, BOOL_OR(ru.surface_name = 'vault') AS in_vault,
             BOOL_OR(ru.surface_name = 'newborn') AS in_newborn, BOOL_OR(ru.surface_name = 'related') AS in_related
      FROM raw_union ru LEFT JOIN universal_master_pins ump ON ump.pin_id = ru.pin_id
      WHERE COALESCE(ump.is_repin, FALSE) = FALSE GROUP BY ru.pin_id
    ),
    kw_cnt AS (
      SELECT COUNT(DISTINCT slug)::int AS cnt FROM (
        SELECT ${kwSlugSql} AS slug FROM tracked_keywords tk WHERE tk.id = ${kid}
        UNION
        SELECT ${expSlugSql} AS slug FROM keyword_expansions ke
        WHERE ke.workspace_id = ${wid} AND ke.seed_keyword_id = ${kid} AND ke.routing_status <> 'dismissed'
      ) kp WHERE slug <> ''
    )
    SELECT COUNT(*)::int AS all_count, COUNT(*) FILTER (WHERE in_serp)::int AS serp_count,
           COUNT(*) FILTER (WHERE in_vault)::int AS vault_count, COUNT(*) FILTER (WHERE in_newborn)::int AS newborn_count,
           COUNT(*) FILTER (WHERE in_related)::int AS related_count, COALESCE((SELECT cnt FROM kw_cnt), 0)::int AS keywords_count
    FROM pin_surfaces;
  `;
  const r = Array.isArray(rows) ? rows[0] : null;
  return {
    all: Number(r?.all_count || 0), serp: Number(r?.serp_count || 0), vault: Number(r?.vault_count || 0),
    newborn: Number(r?.newborn_count || 0), related: Number(r?.related_count || 0), keywords: Number(r?.keywords_count || 0)
  };
}

export async function queryKeywordScopedPinMetrics(sql, { kid, wid, lowerKeyword, surface = 'all' }) {
  const enrichedSql = buildKeywordEnrichedPinsCteSql(sql, { kid, wid, lowerKeyword, surface });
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

export async function queryKeywordSurfaceAnnotations(sql, { kid, wid, lowerKeyword, surface = 'all' }) {
  const prefixSql = buildKeywordPinTagsCteSql(sql, { kid, wid, lowerKeyword, surface, minTagLen: 2 });
  const leanPayloadSql = leanTaxonomyPayloadSql(sql);
  return await sql`
    WITH ${prefixSql},
    agg_tags AS (
      SELECT pts.slug_val AS slug, MIN(pts.raw_tag) AS sample_tag,
             COUNT(DISTINCT pts.pin_id)::int AS pin_count, ARRAY_AGG(DISTINCT pts.pin_idx)::int[] AS pin_idxs,
             COALESCE(SUM(COALESCE(pts.save_count, 0)), 0)::bigint AS total_saves,
             ROUND(AVG(pts.save_count) FILTER (WHERE pts.save_count IS NOT NULL))::bigint AS avg_saves,
             CASE WHEN COUNT(pts.ws_vel) > 0 THEN ROUND(COALESCE(SUM(GREATEST(0, pts.ws_vel)), 0)::numeric, 1)::double precision ELSE NULL END AS velocity_sum,
             ROUND((AVG(GREATEST(0, pts.ws_vel)) FILTER (WHERE pts.ws_vel IS NOT NULL))::numeric, 1)::double precision AS velocity_avg
      FROM pin_tag_slugs pts WHERE pts.slug_val <> '' GROUP BY pts.slug_val
    )
    SELECT ag.slug, ag.sample_tag, ag.pin_count, ag.pin_idxs, ag.total_saves, ag.avg_saves, ag.velocity_sum, ag.velocity_avg,
           ${leanPayloadSql} AS taxonomy_payload, tc.updated_at AS taxonomy_updated_at
    FROM agg_tags ag
    LEFT JOIN trends_cache tc ON tc.cache_kind = 'interest_taxonomy' AND tc.country = 'US' AND tc.filter_key = ag.slug
    ORDER BY ag.velocity_sum DESC NULLS LAST, ag.pin_count DESC, ag.total_saves DESC LIMIT 5000;
  `;
}

async function queryKeywordMatrixNgramLevel(sql, { kid, wid, lowerKeyword, surface, arity }) {
  const prefixSql = buildKeywordPinTagsCteSql(sql, { kid, wid, lowerKeyword, surface, minTagLen: 3 });
  const freqLimit = arity === 3 ? 45 : 60;
  const perPinCap = arity === 3 ? 6 : 8;
  const rowLimit = arity === 3 ? 80 : 100;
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
    return await sql`${headSql}
      SELECT a.slug_val AS slug_a, b.slug_val AS slug_b, c.slug_val AS slug_c, MIN(a.sample_tag) AS tag_a, MIN(b.sample_tag) AS tag_b, MIN(c.sample_tag) AS tag_c, MAX(a.g_cnt)::int AS fa, MAX(b.g_cnt)::int AS fb, MAX(c.g_cnt)::int AS fc, ${metricsSql}
      FROM capped_pt a JOIN capped_pt b ON b.pin_id = a.pin_id AND a.slug_val < b.slug_val JOIN capped_pt c ON c.pin_id = a.pin_id AND b.slug_val < c.slug_val
      GROUP BY a.slug_val, b.slug_val, c.slug_val HAVING COUNT(DISTINCT a.pin_id) >= 2 ORDER BY velocity_sum DESC NULLS LAST, pin_count DESC, total_saves DESC LIMIT ${rowLimit};`;
  }
  return await sql`${headSql}
    SELECT a.slug_val AS slug_a, b.slug_val AS slug_b, MIN(a.sample_tag) AS tag_a, MIN(b.sample_tag) AS tag_b, MAX(a.g_cnt)::int AS fa, MAX(b.g_cnt)::int AS fb, ${metricsSql}
    FROM capped_pt a JOIN capped_pt b ON b.pin_id = a.pin_id AND a.slug_val < b.slug_val
    GROUP BY a.slug_val, b.slug_val HAVING COUNT(DISTINCT a.pin_id) >= 2 ORDER BY velocity_sum DESC NULLS LAST, pin_count DESC, total_saves DESC LIMIT ${rowLimit};`;
}

export async function queryKeywordMatrixNgrams(sql, { kid, wid, lowerKeyword, surface = 'all' }) {
  const [pairs, triplets] = await Promise.all([
    queryKeywordMatrixNgramLevel(sql, { kid, wid, lowerKeyword, surface, arity: 2 }),
    queryKeywordMatrixNgramLevel(sql, { kid, wid, lowerKeyword, surface, arity: 3 })
  ]);
  return { pairs: Array.isArray(pairs) ? pairs : [], triplets: Array.isArray(triplets) ? triplets : [] };
}

export async function queryKeywordSeedAndExpansions(sql, { kid, wid }) {
  const kwSlugSql = interestSlugPgExprSql(sql, 'tk.keyword');
  const expSlugSql = interestSlugPgExprSql(sql, 'ke.expanded_term');
  const leanPayloadSql = leanTaxonomyPayloadSql(sql);
  const [seedRows, expRows] = await Promise.all([
    sql`SELECT tk.id AS keyword_id, tk.keyword AS term, ${kwSlugSql} AS slug, tk.search_volume, tk.interest_id, tk.seo_breadcrumbs, tk.taxonomy_checked_at, ${leanPayloadSql} AS taxonomy_payload, tc.updated_at AS taxonomy_updated_at
        FROM tracked_keywords tk LEFT JOIN trends_cache tc ON tc.cache_kind = 'interest_taxonomy' AND tc.country = 'US' AND tc.filter_key = ${kwSlugSql}
        WHERE tk.id = ${kid} LIMIT 1;`,
    sql`SELECT ke.id, ke.seed_keyword_id, ke.seed_term, ke.expanded_term AS term, ke.expanded_term, NULLIF(BTRIM(ke.display_label), '') AS display_label, ke.source_type, ke.search_volume, ke.interest_id, ke.idea_url, ke.has_taxonomy, ke.expansion_score, ke.routing_status, ${expSlugSql} AS slug, ${leanPayloadSql} AS taxonomy_payload, tc.updated_at AS taxonomy_updated_at
        FROM keyword_expansions ke LEFT JOIN trends_cache tc ON tc.cache_kind = 'interest_taxonomy' AND tc.country = 'US' AND tc.filter_key = ${expSlugSql}
        WHERE ke.workspace_id = ${wid} AND ke.seed_keyword_id = ${kid} AND ke.routing_status <> 'dismissed'
        ORDER BY ke.expansion_score DESC, ke.search_volume DESC NULLS LAST, ke.id DESC LIMIT 500;`
  ]);
  return { seed: Array.isArray(seedRows) ? (seedRows[0] || null) : null, expansions: Array.isArray(expRows) ? expRows : [] };
}

export async function queryKeywordTaxonomyMatchingPins(sql, {
  kid, wid, lowerKeyword, surface = 'all', tags = [], mode = 'all', limit = 24, offset = 0, sort = 'velocity'
}) {
  const safeLimit = Math.max(1, Math.min(100, Number.parseInt(limit, 10) || 24));
  const safeOffset = Math.max(0, Number.parseInt(offset, 10) || 0);
  const cleanSort = ['velocity', 'saves', 'age'].includes(String(sort || '').trim().toLowerCase()) ? String(sort).trim().toLowerCase() : 'velocity';
  const rawList = Array.isArray(tags) ? tags : [];
  const cleanSlugs = Array.from(new Set(rawList.map((t) => slugifyInterestTerm(t)).filter(Boolean)));
  const normMode = String(mode || 'all').trim().toLowerCase();
  const unionSql = buildKeywordSurfacePinsUnionSql(sql, { kid, wid, lowerKeyword, surface });
  const cgnFbSql = buildCandidateGraphFallbackLateralSql(sql, wid);
  const velLatSql = buildAnchoredVelocityLateralSql(sql);
  const velExprSql = buildEffectiveVelocityExprSql(sql);
  const tagSlugSql = interestSlugPgExprSql(sql, 't.raw_tag');
  const titleSlugSql = interestSlugPgExprSql(sql, 'COALESCE(ump.title, cgn_fb.title)');

  const tagFilterSql = cleanSlugs.length === 0 ? sql`TRUE`
    : (normMode === 'modifier'
      ? sql`(
          EXISTS (SELECT 1 FROM UNNEST(${cleanSlugs}::text[]) AS mod_s(slug) WHERE POSITION('-' || mod_s.slug || '-' IN '-' || ${titleSlugSql} || '-') > 0)
          OR EXISTS (
            SELECT 1 FROM UNNEST(public.pae_extract_annotation_tags(COALESCE(ump.visual_annotations, '[]'::jsonb))) AS t(raw_tag)
            CROSS JOIN UNNEST(${cleanSlugs}::text[]) AS mod_s(slug)
            WHERE POSITION('-' || mod_s.slug || '-' IN '-' || ${tagSlugSql} || '-') > 0
          )
        )`
      : (normMode === 'any'
        ? sql`EXISTS (SELECT 1 FROM UNNEST(public.pae_extract_annotation_tags(COALESCE(ump.visual_annotations, '[]'::jsonb))) AS t(raw_tag) WHERE ${tagSlugSql} = ANY(${cleanSlugs}::text[]))`
        : sql`(SELECT COUNT(DISTINCT m.slug) FROM (SELECT ${tagSlugSql} AS slug FROM UNNEST(public.pae_extract_annotation_tags(COALESCE(ump.visual_annotations, '[]'::jsonb))) AS t(raw_tag)) m WHERE m.slug = ANY(${cleanSlugs}::text[])) = ${cleanSlugs.length}`));

  const orderBySql = cleanSort === 'saves'
    ? sql`COALESCE(ump.save_count, cgn_fb.saves) DESC NULLS LAST, daily_save_velocity DESC NULLS LAST, sp.pin_id ASC`
    : (cleanSort === 'age'
      ? sql`COALESCE(ump.created_at_pinterest, cgn_fb.pin_created_at) DESC NULLS LAST, ump.created_at_pinterest DESC NULLS LAST, daily_save_velocity DESC NULLS LAST, sp.pin_id ASC`
      : sql`daily_save_velocity DESC NULLS LAST, COALESCE(ump.save_count, cgn_fb.saves) DESC NULLS LAST, sp.pin_id ASC`);

  return await sql`
    WITH raw_union AS (${unionSql}),
    scoped_pins AS (
      SELECT ru.pin_id, MIN(ru.anchor_ts) AS anchor_ts,
             MIN(ru.active_rank_position) AS active_rank_position,
             MIN(ru.active_guest_rank_position) AS active_guest_rank_position,
             MIN(ru.displaced_rank) AS displaced_rank,
             ARRAY_AGG(DISTINCT ru.surface_name ORDER BY ru.surface_name) AS surfaces
      FROM raw_union ru GROUP BY ru.pin_id
    )
    SELECT sp.pin_id, sp.active_rank_position AS rank_position, sp.active_guest_rank_position AS guest_rank_position,
           sp.displaced_rank, sp.surfaces,
           COALESCE(ump.title, cgn_fb.title) AS title, COALESCE(ump.image_url, cgn_fb.image_url) AS image_url,
           COALESCE(ump.clean_domain, cgn_fb.domain, '') AS domain,
           COALESCE(ump.destination_url, cgn_fb.destination_url) AS destination_url,
           COALESCE(ump.save_count, cgn_fb.saves) AS save_count,
           COALESCE(ump.repin_count, cgn_fb.repins) AS repin_count,
           COALESCE(ump.created_at_pinterest, cgn_fb.pin_created_at) AS created_at_pinterest,
           COALESCE(ump.creator_username, cgn_fb.creator_username) AS creator_username,
           COALESCE(ump.is_video, cgn_fb.is_video, FALSE) AS is_video,
           COALESCE(ump.is_product, cgn_fb.is_product, FALSE) AS is_product,
           ump.creation_method,
           ${velExprSql} AS daily_save_velocity, COALESCE(ump.visual_annotations, '[]'::jsonb) AS visual_annotations,
           COUNT(*) OVER()::int AS total_matching
    FROM scoped_pins sp
    LEFT JOIN universal_master_pins ump ON ump.pin_id = sp.pin_id
    ${cgnFbSql}
    ${velLatSql}
    WHERE COALESCE(ump.is_repin, FALSE) = FALSE AND ${tagFilterSql}
    ORDER BY ${orderBySql} LIMIT ${safeLimit} OFFSET ${safeOffset};
  `;
}

export function formatKeywordTaxonomyPinRow(r, { matchSlugSet, mode = 'all' }) {
  const pid = String(r.pin_id || '').trim();
  const prov = resolveTaxonomyPinProvenance(r);
  const cleanAnns = sanitizeVisualAnnotationsWire(Array.isArray(r.visual_annotations) ? r.visual_annotations : []);
  const matchingTags = [];
  if (matchSlugSet && matchSlugSet.size > 0) {
    const matchSlugsArr = mode === 'modifier' ? Array.from(matchSlugSet) : null;
    const seenMt = new Set();
    for (const a of cleanAnns) {
      const txt = typeof a === 'string' ? a.trim() : toSafePrimitiveString(a?.name || a?.label || a?.term || '').trim();
      const sl = txt ? slugifyInterestTerm(txt) : '';
      const hit = Boolean(sl && (matchSlugSet.has(sl) || (matchSlugsArr && matchSlugsArr.some((ms) => `-${sl}-`.includes(`-${ms}-`)))));
      if (hit && !seenMt.has(sl)) { seenMt.add(sl); matchingTags.push(formatTagTitleCase(txt)); if (matchingTags.length >= 12) break; }
    }
  }
  const cleanDomain = sanitizeFallbackDomain(r.domain);
  return {
    pin_id: pid, title: r.title != null ? decodeHtmlEntities(String(r.title)) : `Pin #${pid}`,
    image_url: sanitizeHttpUrl(toSafePrimitiveString(r.image_url || '')) || '',
    domain: cleanDomain, clean_domain: cleanDomain,
    destination_url: sanitizeDestinationUrl(toSafePrimitiveString(r.destination_url || '')) || '',
    save_count: toNullableNumber(r.save_count), repin_count: toNullableNumber(r.repin_count),
    daily_save_velocity: toNullableNumber(r.daily_save_velocity),
    created_at_pinterest: r.created_at_pinterest || null,
    creator_username: toSafePrimitiveString(r.creator_username || '').trim() || null,
    is_video: Boolean(r.is_video), is_product: Boolean(r.is_product),
    creation_method: toSafePrimitiveString(r.creation_method || '').trim() || null,
    rank_position: prov.rank_position, guest_rank_position: prov.guest_rank_position,
    displaced_rank: prov.displaced_rank, surface_badge: prov.surface_badge, surfaces: prov.surfaces,
    matching_tags: matchingTags, visual_annotations: cleanAnns, has_dossier: true, internal_pin_href: `/pin/${pid}`
  };
}
