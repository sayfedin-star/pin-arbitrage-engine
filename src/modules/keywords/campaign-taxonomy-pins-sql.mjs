/**
 * src/modules/keywords/campaign-taxonomy-pins-sql.mjs
 *
 * Set-Deduplicated Campaign Taxonomy Tag & Branch Matching Pins SQL Engine + Wire Formatter (`< 130 LOC`).
 * Supports tag-list inspection (`all`/`any`/`modifier`), true uncapped `COUNT(*) OVER()` total counts,
 * `velocity | saves | age` sorting, and `LIMIT / OFFSET` pagination (excluding third-party repins).
 */

import { formatTagTitleCase } from '../../domain/pin-intelligence.mjs';
import { interestSlugPgExprSql, slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { toNullableNumber } from '../../lib/validators.mjs';
import { sanitizeVisualAnnotationsWire } from './displaced-and-tombstones.mjs';
import {
  buildSurfacePinsUnionSql,
  buildAnchoredVelocityLateralSql,
  buildEffectiveVelocityExprSql
} from './campaign-taxonomy-sql.mjs';

export async function queryCampaignTaxonomyMatchingPins(sql, {
  fid, wid, surface = 'all', tags = [], mode = 'all', page = 1, limit = 48, sort = 'velocity'
}) {
  const safeLimit = Math.max(1, Math.min(100, Number.parseInt(limit, 10) || 48));
  const safePage = Math.max(1, Number.parseInt(page, 10) || 1);
  const offset = (safePage - 1) * safeLimit;
  const cleanSort = ['velocity', 'saves', 'age'].includes(String(sort || '').trim().toLowerCase())
    ? String(sort).trim().toLowerCase()
    : 'velocity';
  const rawList = Array.isArray(tags) ? tags : [];
  const cleanSlugs = Array.from(new Set(rawList.map((t) => slugifyInterestTerm(t)).filter(Boolean)));
  const cleanTerms = Array.from(new Set(rawList.map((t) => String(t || '').trim().toLowerCase()).filter(Boolean)));
  const normMode = String(mode || 'all').trim().toLowerCase();
  const unionSql = buildSurfacePinsUnionSql(sql, { fid, wid, surface });
  const velLatSql = buildAnchoredVelocityLateralSql(sql);
  const velExprSql = buildEffectiveVelocityExprSql(sql);
  const tagSlugSql = interestSlugPgExprSql(sql, 't.raw_tag');

  const tagFilterSql = cleanSlugs.length === 0
    ? sql`TRUE`
    : (normMode === 'modifier'
      ? sql`(
          EXISTS (SELECT 1 FROM UNNEST(public.pae_extract_annotation_tags(ump.visual_annotations)) AS t(raw_tag) WHERE ${tagSlugSql} = ANY(${cleanSlugs}::text[]))
          OR EXISTS (SELECT 1 FROM UNNEST(${cleanTerms}::text[]) AS term(val) WHERE POSITION(term.val IN LOWER(COALESCE(ump.title, ''))) > 0)
        )`
      : (normMode === 'any'
        ? sql`EXISTS (SELECT 1 FROM UNNEST(public.pae_extract_annotation_tags(ump.visual_annotations)) AS t(raw_tag) WHERE ${tagSlugSql} = ANY(${cleanSlugs}::text[]))`
        : sql`(SELECT COUNT(DISTINCT m.slug) FROM (
                SELECT ${tagSlugSql} AS slug FROM UNNEST(public.pae_extract_annotation_tags(ump.visual_annotations)) AS t(raw_tag)
              ) m WHERE m.slug = ANY(${cleanSlugs}::text[])) = ${cleanSlugs.length}`));

  const orderBySql = cleanSort === 'saves'
    ? sql`ump.save_count DESC NULLS LAST, daily_save_velocity DESC NULLS LAST, sp.pin_id ASC`
    : (cleanSort === 'age'
      ? sql`ump.created_at_pinterest DESC NULLS LAST, daily_save_velocity DESC NULLS LAST, sp.pin_id ASC`
      : sql`daily_save_velocity DESC NULLS LAST, ump.save_count DESC NULLS LAST, sp.pin_id ASC`);

  return await sql`
    WITH raw_union AS (${unionSql}),
    scoped_pins AS (
      SELECT ru.pin_id, MIN(ru.anchor_ts) AS anchor_ts, MIN(ru.best_rank) AS best_rank,
             ARRAY_AGG(DISTINCT ru.surface_name ORDER BY ru.surface_name) AS surfaces
      FROM raw_union ru GROUP BY ru.pin_id
    )
    SELECT sp.pin_id, sp.best_rank AS rank_position, sp.surfaces, ump.title, ump.image_url,
           COALESCE(ump.clean_domain, '') AS domain, ump.destination_url, ump.save_count, ump.repin_count,
           ump.created_at_pinterest,
           ${velExprSql} AS daily_save_velocity, COALESCE(ump.visual_annotations, '[]'::jsonb) AS visual_annotations,
           COUNT(*) OVER()::int AS total_matching
    FROM scoped_pins sp
    JOIN universal_master_pins ump ON ump.pin_id = sp.pin_id
    ${velLatSql}
    WHERE COALESCE(ump.is_repin, FALSE) = FALSE
      AND ${tagFilterSql}
    ORDER BY ${orderBySql}
    LIMIT ${safeLimit} OFFSET ${offset};
  `;
}

export function formatCampaignTaxonomyPinRow(r, { fid, matchSlugSet }) {
  const pid = String(r.pin_id || '').trim();
  const surfaces = Array.isArray(r.surfaces) ? r.surfaces : [];
  const badge = surfaces.includes('active_serp') ? 'Active SERP'
    : (surfaces.includes('newborn') ? 'Newborn' : (surfaces.includes('related') ? 'Related' : (surfaces.includes('vault') ? 'Vault' : 'Tracked')));
  const cleanAnns = sanitizeVisualAnnotationsWire(Array.isArray(r.visual_annotations) ? r.visual_annotations : []);
  const matchingTags = [];
  if (matchSlugSet && matchSlugSet.size > 0) {
    const seenMt = new Set();
    for (const a of cleanAnns) {
      const txt = typeof a === 'string' ? a.trim() : toSafePrimitiveString(a?.name || a?.label || a?.term || '').trim();
      const sl = txt ? slugifyInterestTerm(txt) : '';
      if (sl && matchSlugSet.has(sl) && !seenMt.has(sl)) {
        seenMt.add(sl);
        matchingTags.push(formatTagTitleCase(txt));
        if (matchingTags.length >= 12) break;
      }
    }
  }
  return {
    pin_id: pid,
    title: r.title != null ? decodeHtmlEntities(String(r.title)) : `Pin #${pid}`,
    image_url: sanitizeHttpUrl(toSafePrimitiveString(r.image_url || '')) || '',
    domain: toSafePrimitiveString(r.domain || '').trim(),
    destination_url: sanitizeDestinationUrl(toSafePrimitiveString(r.destination_url || '')) || '',
    save_count: toNullableNumber(r.save_count),
    repin_count: toNullableNumber(r.repin_count),
    daily_save_velocity: toNullableNumber(r.daily_save_velocity),
    created_at_pinterest: r.created_at_pinterest || null,
    rank_position: toNullableNumber(r.rank_position),
    surface_badge: badge,
    surfaces,
    matching_tags: matchingTags,
    visual_annotations: cleanAnns,
    has_dossier: true,
    internal_pin_href: `/pin/${pid}?folder_id=${fid}`
  };
}
