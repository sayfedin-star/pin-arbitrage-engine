/**
 * src/modules/keywords/campaign-taxonomy-pins-sql.mjs
 *
 * Set-Deduplicated Campaign Taxonomy Tag, Branch & Zero-Annotation Pins SQL Engine + Wire Formatter (`< 160 LOC`).
 * Supports `all | any | modifier | zero_annotations`, `include_related` scope gating,
 * Wave-1 workspace-anchored daily velocity (`Day-1 NULL` guard), true uncapped `COUNT(*) OVER()`,
 * `velocity | saves | age` sorting, and `LIMIT / OFFSET` pagination (excluding third-party repins).
 */

import { formatTagTitleCase } from '../../domain/pin-intelligence.mjs';
import { interestSlugPgExprSql, slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { toNullableNumber } from '../../lib/validators.mjs';
import { liveMasterPinPredicateSql, rawJsonbAnnotationTermsSql } from '../../lib/live-pin-sql.mjs';
import { sanitizeVisualAnnotationsWire } from './displaced-and-tombstones.mjs';
import { buildZeroRawAnnotationsPredicateSql } from './taxonomy-sql-shared.mjs';
import {
  buildSurfacePinsUnionSql,
  buildCandidateGraphFallbackLateralSql,
  buildTaxonomyVelocityCteSql,
  buildTaxonomyVelocityJoinSql,
  buildEffectiveVelocityExprSql
} from './campaign-taxonomy-sql.mjs';
import { resolveTaxonomyPinProvenance, sanitizeFallbackDomain } from './campaign-taxonomy-helpers.mjs';

export async function queryCampaignTaxonomyMatchingPins(sql, {
  fid, wid, surface = 'all', includeRelated = true, tags = [], mode = 'all', page = 1, limit = 48, sort = 'velocity'
}) {
  const safeLimit = Math.max(1, Math.min(100, Number.parseInt(limit, 10) || 48));
  const safePage = Math.max(1, Number.parseInt(page, 10) || 1);
  const offset = (safePage - 1) * safeLimit;
  const cleanSort = ['velocity', 'saves', 'age'].includes(String(sort || '').trim().toLowerCase())
    ? String(sort).trim().toLowerCase()
    : 'velocity';
  const rawList = Array.isArray(tags) ? tags : [];
  const cleanSlugs = Array.from(new Set(rawList.map((t) => slugifyInterestTerm(t)).filter(Boolean)));
  const normMode = String(mode || 'all').trim().toLowerCase();
  const unionSql = buildSurfacePinsUnionSql(sql, { fid, wid, surface, includeRelated });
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
    : (cleanSlugs.length === 0
      ? sql`TRUE`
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
          : sql`(SELECT COUNT(DISTINCT m.slug) FROM (
                  SELECT ${tagSlugSql} AS slug FROM ${rawAnnTermsSql} AS t_raw
                  CROSS JOIN LATERAL (SELECT LOWER(BTRIM(t_raw.term)) AS raw_tag) t
                  WHERE t_raw.term IS NOT NULL
                ) m WHERE m.slug = ANY(${cleanSlugs}::text[])) = ${cleanSlugs.length}`)));

  const orderBySql = cleanSort === 'saves'
    ? sql`COALESCE(ump.save_count, cgn_fb.saves) DESC NULLS LAST, daily_save_velocity DESC NULLS LAST, sp.pin_id ASC`
    : (cleanSort === 'age'
      ? sql`COALESCE(ump.created_at_pinterest, cgn_fb.pin_created_at) DESC NULLS LAST, ump.created_at_pinterest DESC NULLS LAST, daily_save_velocity DESC NULLS LAST, sp.pin_id ASC`
      : sql`daily_save_velocity DESC NULLS LAST, COALESCE(ump.save_count, cgn_fb.saves) DESC NULLS LAST, sp.pin_id ASC`);

  return await sql`
    WITH raw_union AS (${unionSql}),
    scoped_pins AS (
      SELECT ru.pin_id, MIN(ru.anchor_ts) AS anchor_ts,
             MIN(ru.active_rank_position) AS best_rank,
             MIN(ru.active_guest_rank_position) AS guest_rank_position,
             MIN(ru.displaced_rank) AS displaced_rank,
             ARRAY_AGG(DISTINCT ru.surface_name ORDER BY ru.surface_name) AS surfaces
      FROM raw_union ru GROUP BY ru.pin_id
    ),
    ${velCteSql}
    SELECT sp.pin_id, sp.best_rank AS rank_position, sp.guest_rank_position, sp.displaced_rank, sp.surfaces,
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
    WHERE COALESCE(ump.is_repin, FALSE) = FALSE
      AND ${livePinSql}
      AND ${tagFilterSql}
    ORDER BY ${orderBySql}
    LIMIT ${safeLimit} OFFSET ${offset};
  `;
}

export function formatCampaignTaxonomyPinRow(r, { fid, matchSlugSet, mode = 'all' }) {
  const pid = String(r.pin_id || '').trim();
  const prov = resolveTaxonomyPinProvenance(r);
  const rawAnns = Array.isArray(r.visual_annotations) ? r.visual_annotations : [];
  const cleanAnns = sanitizeVisualAnnotationsWire(rawAnns);
  const matchingTags = [];
  if (matchSlugSet && matchSlugSet.size > 0) {
    const matchSlugsArr = mode === 'modifier' ? Array.from(matchSlugSet) : null;
    const seenMt = new Set();
    for (const a of rawAnns) {
      const rawTxt = typeof a === 'string'
        ? a.trim()
        : (a && typeof a === 'object'
          ? (typeof a.name === 'string' ? a.name : (typeof a.label === 'string' ? a.label : (typeof a.term === 'string' ? a.term : ''))).trim()
          : '');
      const sl = rawTxt ? slugifyInterestTerm(rawTxt) : '';
      const hit = Boolean(sl && (matchSlugSet.has(sl) || (matchSlugsArr && matchSlugsArr.some((ms) => `-${sl}-`.includes(`-${ms}-`)))));
      if (hit && !seenMt.has(sl)) {
        seenMt.add(sl);
        matchingTags.push(formatTagTitleCase(decodeHtmlEntities(rawTxt).trim() || rawTxt));
        if (matchingTags.length >= 12) break;
      }
    }
  }
  const cleanDomain = sanitizeFallbackDomain(r.domain);
  return {
    pin_id: pid,
    title: r.title != null ? decodeHtmlEntities(String(r.title)) : `Pin #${pid}`,
    image_url: sanitizeHttpUrl(toSafePrimitiveString(r.image_url || '')) || '',
    domain: cleanDomain,
    clean_domain: cleanDomain,
    destination_url: sanitizeDestinationUrl(toSafePrimitiveString(r.destination_url || '')) || '',
    save_count: toNullableNumber(r.save_count),
    repin_count: toNullableNumber(r.repin_count),
    daily_save_velocity: toNullableNumber(r.daily_save_velocity),
    is_day1_blocked: Boolean(r.is_day1_blocked),
    created_at_pinterest: r.created_at_pinterest || null,
    creator_username: toSafePrimitiveString(r.creator_username || '').trim() || null,
    is_video: Boolean(r.is_video),
    is_product: Boolean(r.is_product),
    creation_method: toSafePrimitiveString(r.creation_method || '').trim() || null,
    rank_position: prov.rank_position,
    guest_rank_position: prov.guest_rank_position,
    displaced_rank: prov.displaced_rank,
    surface_badge: prov.surface_badge,
    surfaces: prov.surfaces,
    matching_tags: matchingTags,
    visual_annotations: cleanAnns,
    has_dossier: true,
    internal_pin_href: `/pin/${pid}?folder_id=${fid}`
  };
}
