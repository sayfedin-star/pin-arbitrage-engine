/**
 * src/modules/keywords/keyword-taxonomy-sql.mjs
 *
 * Keyword Studio 6-Surface Taxonomy & Intelligence PostgreSQL Engine (`< 360 LOC`, 0 SCCs).
 * Canonical Surfaces: `all | organic_serp | newborn | related | creators | promoted_ads`.
 * Zero Watchlist `notes` leakage; Wave-1 workspace-anchored 24h velocity (`Day-1 NULL` guard, zero `cgn_fb.daily_velocity` fallback);
 * single-pass raw JSONB annotation extraction (`rawJsonbAnnotationTermsSql`); live-pin quarantine (`liveMasterPinPredicateSql`).
 */

import { formatTagTitleCase } from '../../domain/pin-intelligence.mjs';
import { interestSlugPgExprSql, slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { toNullableNumber } from '../../lib/validators.mjs';
import { liveMasterPinPredicateSql, rawJsonbAnnotationTermsSql } from '../../lib/live-pin-sql.mjs';
import { sanitizeVisualAnnotationsWire } from './displaced-and-tombstones.mjs';
import {
  buildCandidateGraphFallbackLateralSql,
  buildTaxonomyVelocityCteSql,
  buildTaxonomyVelocityJoinSql,
  buildEffectiveVelocityExprSql,
  leanTaxonomyPayloadSql,
  buildZeroRawAnnotationsPredicateSql
} from './taxonomy-sql-shared.mjs';
import { buildKeywordSurfacePinsUnionSql } from './keyword-taxonomy-surface-sql.mjs';
import { resolveTaxonomyPinProvenance, sanitizeFallbackDomain } from './campaign-taxonomy-helpers.mjs';

function buildKeywordEnrichedPinsCteSql(sql, { kid, wid, lowerKeyword, linkedQueries = [], surface, includeRelated = true }) {
  const unionSql = buildKeywordSurfacePinsUnionSql(sql, { kid, wid, lowerKeyword, linkedQueries, surface, includeRelated });
  const cgnFbSql = buildCandidateGraphFallbackLateralSql(sql, wid);
  const velCteSql = buildTaxonomyVelocityCteSql(sql, wid);
  const velJoinSql = buildTaxonomyVelocityJoinSql(sql);
  const velExprSql = buildEffectiveVelocityExprSql(sql);
  const livePinSql = liveMasterPinPredicateSql(sql, 'ump');
  return sql`
    raw_union AS (${unionSql}),
    scoped_pins AS (
      SELECT ru.pin_id, MIN(ru.anchor_ts) AS anchor_ts,
             ARRAY_AGG(DISTINCT ru.surface_name ORDER BY ru.surface_name) AS surfaces
      FROM raw_union ru GROUP BY ru.pin_id
    ),
    ${velCteSql},
    enriched_pins AS (
      SELECT sp.pin_id, sp.surfaces, COALESCE(ump.save_count, cgn_fb.saves) AS save_count,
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

function buildKeywordPinTagsCteSql(sql, { kid, wid, lowerKeyword, linkedQueries = [], surface, includeRelated = true, minTagLen = 2 }) {
  const enrichedSql = buildKeywordEnrichedPinsCteSql(sql, { kid, wid, lowerKeyword, linkedQueries, surface, includeRelated });
  const rawAnnTermsSql = rawJsonbAnnotationTermsSql(sql, 'ep.visual_annotations');
  const tagSlugSql = interestSlugPgExprSql(sql, 'dt.raw_tag');
  return sql`
    ${enrichedSql},
    raw_pin_tags AS (
      SELECT ep.pin_id, ep.pin_idx, ep.surfaces, ep.save_count, ep.ws_vel, t.raw_tag
      FROM enriched_pins ep
      CROSS JOIN LATERAL ${rawAnnTermsSql} AS t_raw
      CROSS JOIN LATERAL (SELECT LOWER(BTRIM(t_raw.term)) AS raw_tag) t
      WHERE t_raw.term IS NOT NULL AND LENGTH(t.raw_tag) >= ${minTagLen}
    ),
    distinct_tag_slugs AS MATERIALIZED (
      SELECT dt.raw_tag, ${tagSlugSql} AS slug_val FROM (SELECT DISTINCT raw_tag FROM raw_pin_tags) dt
    ),
    pin_tag_slugs AS (
      SELECT DISTINCT ON (rpt.pin_id, dts.slug_val)
        rpt.pin_id, rpt.pin_idx, rpt.surfaces, rpt.save_count, rpt.ws_vel, rpt.raw_tag, dts.slug_val
      FROM raw_pin_tags rpt
      JOIN distinct_tag_slugs dts ON dts.raw_tag = rpt.raw_tag
      WHERE dts.slug_val <> ''
      ORDER BY rpt.pin_id, dts.slug_val, LENGTH(rpt.raw_tag) ASC
    )
  `;
}

export async function queryKeywordSurfaceCounts(sql, { kid, wid, lowerKeyword, linkedQueries = [], includeRelated = true }) {
  const allUnionSql = buildKeywordSurfacePinsUnionSql(sql, { kid, wid, lowerKeyword, linkedQueries, surface: 'all', includeRelated });
  const livePinSql = liveMasterPinPredicateSql(sql, 'ump');
  const zeroAnnSql = buildZeroRawAnnotationsPredicateSql(sql, 'ump.visual_annotations');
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
    )
    SELECT COUNT(*)::int AS all_count,
           COUNT(*) FILTER (WHERE in_organic_serp)::int AS organic_serp_count,
           COUNT(*) FILTER (WHERE in_newborn)::int AS newborn_count,
           COUNT(*) FILTER (WHERE in_related)::int AS related_count,
           COUNT(*) FILTER (WHERE in_creators)::int AS creators_count,
           COUNT(*) FILTER (WHERE in_promoted_ads)::int AS promoted_ads_count,
           COUNT(*) FILTER (WHERE has_zero_annotations)::int AS zero_annotation_pins_count
    FROM pin_surfaces;
  `;
  const r = Array.isArray(rows) ? rows[0] : null;
  return {
    all: Number(r?.all_count || 0),
    organic_serp: Number(r?.organic_serp_count || 0),
    newborn: Number(r?.newborn_count || 0),
    related: Number(r?.related_count || 0),
    creators: Number(r?.creators_count || 0),
    promoted_ads: Number(r?.promoted_ads_count || 0),
    zero_annotation_pins_count: Number(r?.zero_annotation_pins_count || 0)
  };
}

export async function queryKeywordScopedPinMetrics(sql, { kid, wid, lowerKeyword, linkedQueries = [], surface = 'all', includeRelated = true }) {
  const enrichedSql = buildKeywordEnrichedPinsCteSql(sql, { kid, wid, lowerKeyword, linkedQueries, surface, includeRelated });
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

export async function queryKeywordSurfaceAnnotations(sql, { kid, wid, lowerKeyword, linkedQueries = [], surface = 'all', includeRelated = true }) {
  const prefixSql = buildKeywordPinTagsCteSql(sql, { kid, wid, lowerKeyword, linkedQueries, surface, includeRelated, minTagLen: 2 });
  const leanPayloadSql = leanTaxonomyPayloadSql(sql);
  return await sql`
    WITH ${prefixSql},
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
    SELECT ag.slug, ag.sample_tag, ag.pin_count, ag.pin_idxs,
           ag.organic_serp_pins, ag.newborn_pins, ag.related_pins, ag.creators_pins, ag.promoted_ads_pins,
           ag.total_saves, ag.avg_saves, ag.velocity_sum, ag.velocity_avg,
           ${leanPayloadSql} AS taxonomy_payload, tc.updated_at AS taxonomy_updated_at
    FROM agg_tags ag
    LEFT JOIN trends_cache tc ON tc.cache_kind = 'interest_taxonomy' AND tc.country = 'US' AND tc.filter_key = ag.slug
    ORDER BY ag.velocity_sum DESC NULLS LAST, ag.pin_count DESC, ag.total_saves DESC LIMIT 5000;
  `;
}

export async function queryKeywordMatrixPairs(sql, { kid, wid, lowerKeyword, linkedQueries = [], surface = 'all', includeRelated = true }) {
  const prefixSql = buildKeywordPinTagsCteSql(sql, { kid, wid, lowerKeyword, linkedQueries, surface, includeRelated, minTagLen: 3 });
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
    total_n AS (SELECT GREATEST(1, COUNT(DISTINCT pin_id))::int AS n FROM capped_pt)
    SELECT a.slug_val AS slug_a, b.slug_val AS slug_b, MIN(a.sample_tag) AS tag_a, MIN(b.sample_tag) AS tag_b,
           MAX(a.g_cnt)::int AS fa, MAX(b.g_cnt)::int AS fb,
           (SELECT n FROM total_n) AS total_n, COUNT(DISTINCT a.pin_id)::int AS pin_count,
           COALESCE(SUM(COALESCE(a.save_count, 0)), 0)::bigint AS total_saves,
           ROUND(AVG(a.save_count) FILTER (WHERE a.save_count IS NOT NULL))::bigint AS avg_saves,
           CASE WHEN COUNT(a.ws_vel) > 0 THEN ROUND(COALESCE(SUM(GREATEST(0, a.ws_vel)), 0)::numeric, 1)::double precision ELSE NULL END AS velocity_sum,
           ROUND((AVG(GREATEST(0, a.ws_vel)) FILTER (WHERE a.ws_vel IS NOT NULL))::numeric, 1)::double precision AS velocity_avg
    FROM capped_pt a JOIN capped_pt b ON b.pin_id = a.pin_id AND a.slug_val < b.slug_val
    GROUP BY a.slug_val, b.slug_val HAVING COUNT(DISTINCT a.pin_id) >= 2
    ORDER BY velocity_sum DESC NULLS LAST, pin_count DESC, total_saves DESC LIMIT 60;
  `;
  return Array.isArray(rows) ? rows : [];
}

export async function queryKeywordSeedAndExpansions(sql, { kid, wid }) {
  const kwSlugSql = interestSlugPgExprSql(sql, 'tk.keyword');
  const expSlugSql = interestSlugPgExprSql(sql, 'ke.expanded_term');
  const leanPayloadSql = leanTaxonomyPayloadSql(sql);
  const [seedRows, expRows] = await Promise.all([
    sql`SELECT tk.id AS keyword_id, tk.keyword AS term, tk.canonical_keyword, ${kwSlugSql} AS slug, tk.search_volume, tk.interest_id, tk.seo_breadcrumbs, tk.taxonomy_checked_at, ${leanPayloadSql} AS taxonomy_payload, tc.updated_at AS taxonomy_updated_at
        FROM tracked_keywords tk LEFT JOIN trends_cache tc ON tc.cache_kind = 'interest_taxonomy' AND tc.country = 'US' AND tc.filter_key = ${kwSlugSql}
        WHERE tk.id = ${kid} LIMIT 1;`,
    sql`SELECT ke.id, ke.seed_keyword_id, ke.seed_term, ke.expanded_term AS term, ke.expanded_term, NULLIF(BTRIM(ke.display_label), '') AS display_label, ke.source_type, ke.search_volume, ke.interest_id, ke.idea_url, ke.has_taxonomy, ke.expansion_score, ke.routing_status, ${expSlugSql} AS slug, ${leanPayloadSql} AS taxonomy_payload, tc.updated_at AS taxonomy_updated_at
        FROM keyword_expansions ke LEFT JOIN trends_cache tc ON tc.cache_kind = 'interest_taxonomy' AND tc.country = 'US' AND tc.filter_key = ${expSlugSql}
        WHERE ke.workspace_id = ${wid} AND ke.seed_keyword_id = ${kid} AND ke.routing_status <> 'dismissed'
        ORDER BY ke.expansion_score DESC, ke.search_volume DESC NULLS LAST, ke.id DESC LIMIT 400;`
  ]);
  return { seed: Array.isArray(seedRows) ? (seedRows[0] || null) : null, expansions: Array.isArray(expRows) ? expRows : [] };
}

export async function queryKeywordTaxonomyMatchingPins(sql, {
  kid, wid, lowerKeyword, linkedQueries = [], surface = 'all', includeRelated = true, tags = [], mode = 'all', limit = 24, offset = 0, sort = 'velocity'
}) {
  const safeLimit = Math.max(1, Math.min(100, Number.parseInt(limit, 10) || 24));
  const safeOffset = Math.max(0, Number.parseInt(offset, 10) || 0);
  const cleanSort = ['velocity', 'saves', 'age'].includes(String(sort || '').trim().toLowerCase()) ? String(sort).trim().toLowerCase() : 'velocity';
  const rawList = Array.isArray(tags) ? tags : [];
  const cleanSlugs = Array.from(new Set(rawList.map((t) => slugifyInterestTerm(t)).filter(Boolean)));
  const normMode = String(mode || 'all').trim().toLowerCase();
  const unionSql = buildKeywordSurfacePinsUnionSql(sql, { kid, wid, lowerKeyword, linkedQueries, surface, includeRelated });
  const cgnFbSql = buildCandidateGraphFallbackLateralSql(sql, wid);
  const velCteSql = buildTaxonomyVelocityCteSql(sql, wid);
  const velJoinSql = buildTaxonomyVelocityJoinSql(sql);
  const velExprSql = buildEffectiveVelocityExprSql(sql);
  const livePinSql = liveMasterPinPredicateSql(sql, 'ump');
  const rawAnnTermsSql = rawJsonbAnnotationTermsSql(sql, 'ump.visual_annotations');
  const zeroAnnSql = buildZeroRawAnnotationsPredicateSql(sql, 'ump.visual_annotations');
  const tagSlugSql = interestSlugPgExprSql(sql, 't.raw_tag');
  const titleSlugSql = interestSlugPgExprSql(sql, 'COALESCE(ump.title, cgn_fb.title)');

  const tagFilterSql = normMode === 'zero_annotations'
    ? zeroAnnSql
    : (cleanSlugs.length === 0 ? sql`TRUE`
      : (normMode === 'modifier'
        ? sql`(
            EXISTS (SELECT 1 FROM UNNEST(${cleanSlugs}::text[]) AS mod_s(slug) WHERE POSITION('-' || mod_s.slug || '-' IN '-' || ${titleSlugSql} || '-') > 0)
            OR EXISTS (
              SELECT 1 FROM ${rawAnnTermsSql} AS t_raw
              CROSS JOIN LATERAL (SELECT LOWER(BTRIM(t_raw.term)) AS raw_tag) t
              CROSS JOIN UNNEST(${cleanSlugs}::text[]) AS mod_s(slug)
              WHERE t_raw.term IS NOT NULL AND POSITION('-' || mod_s.slug || '-' IN '-' || ${tagSlugSql} || '-') > 0
            )
          )`
        : (normMode === 'any'
          ? sql`EXISTS (SELECT 1 FROM ${rawAnnTermsSql} AS t_raw CROSS JOIN LATERAL (SELECT LOWER(BTRIM(t_raw.term)) AS raw_tag) t WHERE t_raw.term IS NOT NULL AND ${tagSlugSql} = ANY(${cleanSlugs}::text[]))`
          : sql`(SELECT COUNT(DISTINCT m.slug) FROM (SELECT ${tagSlugSql} AS slug FROM ${rawAnnTermsSql} AS t_raw CROSS JOIN LATERAL (SELECT LOWER(BTRIM(t_raw.term)) AS raw_tag) t WHERE t_raw.term IS NOT NULL) m WHERE m.slug = ANY(${cleanSlugs}::text[])) = ${cleanSlugs.length}`)));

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
    ),
    ${velCteSql}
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
           ${velExprSql} AS daily_save_velocity,
           COALESCE(ws_vel.is_day1_blocked, FALSE) AS is_day1_blocked,
           COALESCE(ump.visual_annotations, '[]'::jsonb) AS visual_annotations,
           COUNT(*) OVER()::int AS total_matching
    FROM scoped_pins sp
    LEFT JOIN universal_master_pins ump ON ump.pin_id = sp.pin_id
    ${cgnFbSql}
    ${velJoinSql}
    WHERE COALESCE(ump.is_repin, FALSE) = FALSE AND ${livePinSql} AND ${tagFilterSql}
    ORDER BY ${orderBySql} LIMIT ${safeLimit} OFFSET ${safeOffset};
  `;
}

export function formatKeywordTaxonomyPinRow(r, { matchSlugSet, mode = 'all' }) {
  const pid = String(r.pin_id || '').trim();
  const prov = resolveTaxonomyPinProvenance(r);
  const rawAnns = Array.isArray(r.visual_annotations) ? r.visual_annotations : [];
  const cleanAnns = sanitizeVisualAnnotationsWire(rawAnns);
  const matchingTags = [];
  if (matchSlugSet && matchSlugSet.size > 0) {
    const matchSlugsArr = mode === 'modifier' ? Array.from(matchSlugSet) : null;
    const seenMt = new Set();
    for (const a of rawAnns) {
      const rawTxt = typeof a === 'string' ? a.trim() : toSafePrimitiveString(a?.name || a?.label || a?.term || '').trim();
      const sl = rawTxt ? slugifyInterestTerm(rawTxt) : '';
      const hit = Boolean(sl && (matchSlugSet.has(sl) || (matchSlugsArr && matchSlugsArr.some((ms) => `-${sl}-`.includes(`-${ms}-`)))));
      if (hit && !seenMt.has(sl)) { seenMt.add(sl); matchingTags.push(formatTagTitleCase(decodeHtmlEntities(rawTxt).trim() || rawTxt)); if (matchingTags.length >= 12) break; }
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
    is_day1_blocked: Boolean(r.is_day1_blocked),
    created_at_pinterest: r.created_at_pinterest || null,
    creator_username: toSafePrimitiveString(r.creator_username || '').trim() || null,
    is_video: Boolean(r.is_video), is_product: Boolean(r.is_product),
    creation_method: toSafePrimitiveString(r.creation_method || '').trim() || null,
    rank_position: prov.rank_position, guest_rank_position: prov.guest_rank_position,
    displaced_rank: prov.displaced_rank, surface_badge: prov.surface_badge, surfaces: prov.surfaces,
    matching_tags: matchingTags, visual_annotations: cleanAnns, has_dossier: true, internal_pin_href: `/pin/${pid}`
  };
}
