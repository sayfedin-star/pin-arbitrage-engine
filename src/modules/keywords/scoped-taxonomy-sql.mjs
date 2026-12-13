/**
 * src/modules/keywords/scoped-taxonomy-sql.mjs
 *
 * Single Shared Scoped Taxonomy PostgreSQL Engine (`< 430 LOC`, 0 SCCs) powering BOTH
 * Campaign Taxonomy and Single-Keyword Taxonomy across the 5 pure topic surfaces:
 * `all | active_serp | displaced_vault | newborn | related`.
 *
 * - Single-pass `raw_union` + `classified_pins` DB scan (eliminating 5x parallel scans)
 * - Per-transaction `SET LOCAL jit = off` via `runTaxonomyReadTx`
 * - Annotated 404/410 tombstoned pin inclusion on `all | displaced_vault | newborn | related`
 * - Strict exclusion of tombstoned pins from `active_serp` and 0-annotation counters/queues
 * - 100% purge of Creators, Promoted Ads, and Personal Watchlist pins/notes
 * - Normalized slug-based cold-cache Pin Inspector SQL (0 hyphenated GIN display-label bugs)
 */

import { formatTagTitleCase } from '../../domain/pin-intelligence.mjs';
import { interestSlugPgExprSql, slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { toNullableNumber } from '../../lib/validators.mjs';
import { liveMasterPinPredicateSql, rawJsonbAnnotationTermsSql } from '../../lib/live-pin-sql.mjs';
import { buildSurfacePinsUnionSql } from './campaign-taxonomy-surface-sql.mjs';
import { buildKeywordSurfacePinsUnionSql } from './keyword-taxonomy-surface-sql.mjs';
import {
  normalizeTaxonomySurfaceParam,
  runTaxonomyReadTx,
  buildCandidateGraphFallbackLateralSql,
  buildTaxonomyVelocityCteSql,
  buildTaxonomyVelocityJoinSql,
  buildEffectiveVelocityExprSql,
  leanTaxonomyPayloadSql,
  buildZeroRawAnnotationsPredicateSql,
  buildHasRawAnnotationsPredicateSql
} from './taxonomy-sql-shared.mjs';
import { resolveTaxonomyPinProvenance, sanitizeFallbackDomain } from './campaign-taxonomy-helpers.mjs';

const MAX_INSPECTOR_TAGS = 100;

function buildScopeSurfaceFilterSql(sql, effSurface) {
  if (effSurface === 'active_serp') return sql`cp.in_active_serp`;
  if (effSurface === 'displaced_vault') return sql`cp.in_displaced_vault`;
  if (effSurface === 'newborn') return sql`cp.in_newborn`;
  if (effSurface === 'related') return sql`cp.in_related`;
  return sql`(cp.in_active_serp OR cp.in_displaced_vault OR cp.in_newborn OR cp.in_related)`;
}

function buildUnionForScope(sql, opts, surfaceOverride = 'all') {
  if (opts.scope === 'keyword') {
    return buildKeywordSurfacePinsUnionSql(sql, {
      kid: opts.kid, wid: opts.wid, lowerKeyword: opts.lowerKeyword,
      linkedQueries: opts.linkedQueries || [], surface: surfaceOverride, includeRelated: opts.includeRelated !== false
    });
  }
  return buildSurfacePinsUnionSql(sql, {
    fid: opts.fid, wid: opts.wid, surface: surfaceOverride, includeRelated: opts.includeRelated !== false
  });
}

function toIsoOrNull(val) {
  if (!val) return null;
  const d = val instanceof Date ? val : new Date(val);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function buildClassifiedPinsCtesSql(sql, { unionSql, includeKwIds = true }) {
  const livePinSql = liveMasterPinPredicateSql(sql, 'ump');
  const hasAnnSql = buildHasRawAnnotationsPredicateSql(sql, 'ump.visual_annotations');
  const kwSelect = includeKwIds ? sql`ARRAY_AGG(DISTINCT ru.kw_id) FILTER (WHERE ru.kw_id IS NOT NULL) AS kw_ids,` : sql``;
  const kwPass = includeKwIds ? sql`pr.kw_ids,` : sql``;
  const isTombExpr = sql`(ump.pin_id IS NOT NULL AND NOT ${livePinSql})`;
  return sql`
    raw_union AS (${unionSql}),
    pin_raw AS (
      SELECT ru.pin_id, MIN(ru.anchor_ts) AS anchor_ts, ${kwSelect}
             BOOL_OR(ru.surface_name = 'active_serp') AS raw_in_active_serp,
             BOOL_OR(ru.surface_name = 'displaced_vault') AS raw_in_displaced_vault,
             BOOL_OR(ru.surface_name = 'newborn') AS raw_in_newborn,
             BOOL_OR(ru.surface_name = 'related') AS raw_in_related,
             MIN(ru.active_rank_position) AS raw_auth_rank,
             MIN(ru.active_guest_rank_position) AS raw_guest_rank,
             MIN(ru.displaced_rank) AS raw_displaced_rank
      FROM raw_union ru WHERE ru.pin_id IS NOT NULL GROUP BY ru.pin_id
    ),
    classified_pins AS MATERIALIZED (
      SELECT pr.pin_id, pr.anchor_ts, ${kwPass}
             ${isTombExpr} AS is_tombstoned,
             ${hasAnnSql} AS has_annotations,
             (pr.raw_in_active_serp AND NOT ${isTombExpr}) AS in_active_serp,
             ((pr.raw_in_displaced_vault AND NOT pr.raw_in_active_serp) OR ((pr.raw_in_displaced_vault OR pr.raw_in_active_serp) AND ${isTombExpr})) AS in_displaced_vault,
             pr.raw_in_newborn AS in_newborn,
             pr.raw_in_related AS in_related,
             pr.raw_auth_rank, pr.raw_guest_rank, pr.raw_displaced_rank
      FROM pin_raw pr
      LEFT JOIN universal_master_pins ump ON ump.pin_id = pr.pin_id
      WHERE COALESCE(ump.is_repin, FALSE) = FALSE AND (NOT ${isTombExpr} OR ${hasAnnSql})
    )
  `;
}

/**
 * Single-pass scoped pin universe + exact 5-surface counts query under `SET LOCAL jit = off`.
 */
export async function queryScopedTaxonomyUniverse(sql, {
  scope = 'campaign', fid = null, kid = null, wid = 1, lowerKeyword = '', linkedQueries = [],
  surface = 'all', includeRelated = true
}) {
  const norm = normalizeTaxonomySurfaceParam(surface);
  const eff = norm.valid ? norm.surface : 'all';
  const allUnionSql = buildUnionForScope(sql, { scope, fid, kid, wid, lowerKeyword, linkedQueries, includeRelated }, 'all');
  const classifiedSql = buildClassifiedPinsCtesSql(sql, { unionSql: allUnionSql, includeKwIds: true });
  const activeFilterSql = buildScopeSurfaceFilterSql(sql, eff);
  const cgnFbSql = buildCandidateGraphFallbackLateralSql(sql, wid);
  const velCteSql = buildTaxonomyVelocityCteSql(sql, wid, { pinIdsAlreadyDistinct: true });
  const velJoinSql = buildTaxonomyVelocityJoinSql(sql);
  const velExprSql = buildEffectiveVelocityExprSql(sql);

  const rows = await runTaxonomyReadTx(sql, async (tx) => await tx`
    WITH ${classifiedSql},
    surface_summary AS (
      SELECT
        COUNT(*) FILTER (WHERE cp.in_active_serp OR cp.in_displaced_vault OR cp.in_newborn OR cp.in_related)::int AS all_count,
        COUNT(*) FILTER (WHERE cp.in_active_serp)::int AS active_serp_count,
        COUNT(*) FILTER (WHERE cp.in_displaced_vault)::int AS displaced_vault_count,
        COUNT(*) FILTER (WHERE cp.in_newborn)::int AS newborn_count,
        COUNT(*) FILTER (WHERE cp.in_related)::int AS related_count,
        COUNT(*) FILTER (WHERE NOT cp.is_tombstoned AND NOT cp.has_annotations AND ${activeFilterSql})::int AS zero_annotation_pins_count,
        COUNT(*) FILTER (WHERE cp.is_tombstoned AND cp.has_annotations AND ${activeFilterSql})::int AS tombstoned_annotated_pins_count
      FROM classified_pins cp
    ),
    scoped_pins AS MATERIALIZED (
      SELECT cp.pin_id, cp.anchor_ts, cp.kw_ids, cp.is_tombstoned, cp.has_annotations,
             CASE WHEN cp.in_active_serp THEN cp.raw_auth_rank ELSE NULL::int END AS rank_position,
             CASE WHEN cp.in_active_serp THEN cp.raw_guest_rank ELSE NULL::int END AS guest_rank_position,
             CASE WHEN cp.in_displaced_vault AND NOT cp.in_active_serp THEN cp.raw_displaced_rank ELSE NULL::int END AS displaced_rank,
             ARRAY_REMOVE(ARRAY[
               CASE WHEN cp.in_active_serp THEN 'active_serp'::text ELSE NULL END,
               CASE WHEN cp.in_displaced_vault THEN 'displaced_vault'::text ELSE NULL END,
               CASE WHEN cp.in_newborn THEN 'newborn'::text ELSE NULL END,
               CASE WHEN cp.in_related THEN 'related'::text ELSE NULL END
             ], NULL) AS surfaces
      FROM classified_pins cp WHERE ${activeFilterSql}
    ),
    ${velCteSql}
    SELECT 'counts'::text AS row_kind,
           ss.all_count, ss.active_serp_count, ss.displaced_vault_count, ss.newborn_count, ss.related_count,
           ss.zero_annotation_pins_count, ss.tombstoned_annotated_pins_count,
           NULL::varchar(64) AS pin_id, NULL::int[] AS kw_ids, NULL::text[] AS surfaces,
           FALSE AS is_tombstoned, FALSE AS has_annotations,
           NULL::int AS rank_position, NULL::int AS guest_rank_position, NULL::int AS displaced_rank,
           NULL::text AS title, NULL::text AS image_url, NULL::text AS domain, NULL::text AS destination_url,
           NULL::bigint AS save_count, NULL::bigint AS repin_count,
           NULL::timestamptz AS created_at_pinterest, NULL::timestamptz AS last_scraped_at, NULL::timestamptz AS updated_at,
           NULL::text AS creator_username, FALSE AS is_video, FALSE AS is_product, NULL::text AS creation_method,
           NULL::double precision AS daily_save_velocity, FALSE AS is_day1_blocked,
           NULL::text AS deleted_status, NULL::text AS deleted_at, '[]'::jsonb AS visual_annotations
    FROM surface_summary ss
    UNION ALL
    SELECT 'pin'::text AS row_kind,
           NULL::int, NULL::int, NULL::int, NULL::int, NULL::int, NULL::int, NULL::int,
           sp.pin_id, sp.kw_ids, sp.surfaces, sp.is_tombstoned, sp.has_annotations,
           sp.rank_position, sp.guest_rank_position, sp.displaced_rank,
           COALESCE(ump.title, cgn_fb.title) AS title, COALESCE(ump.image_url, cgn_fb.image_url) AS image_url,
           COALESCE(ump.clean_domain, cgn_fb.domain, '') AS domain,
           COALESCE(ump.destination_url, cgn_fb.destination_url) AS destination_url,
           COALESCE(ump.save_count, cgn_fb.saves) AS save_count,
           COALESCE(ump.repin_count, cgn_fb.repins) AS repin_count,
           COALESCE(ump.created_at_pinterest, cgn_fb.pin_created_at) AS created_at_pinterest,
           ump.last_scraped_at, ump.updated_at,
           COALESCE(ump.creator_username, cgn_fb.creator_username) AS creator_username,
           COALESCE(ump.is_video, cgn_fb.is_video, FALSE) AS is_video,
           COALESCE(ump.is_product, cgn_fb.is_product, FALSE) AS is_product,
           ump.creation_method,
           CASE WHEN sp.is_tombstoned THEN NULL::double precision ELSE ${velExprSql} END AS daily_save_velocity,
           CASE WHEN sp.is_tombstoned THEN FALSE ELSE COALESCE(ws_vel.is_day1_blocked, FALSE) END AS is_day1_blocked,
           CASE WHEN sp.is_tombstoned THEN LOWER(BTRIM(COALESCE(NULLIF(ump.metadata->>'deleted_status', ''), NULLIF(ump.metadata->>'status', ''), 'archived_404'))) ELSE NULL::text END AS deleted_status,
           CASE WHEN sp.is_tombstoned THEN NULLIF(BTRIM(COALESCE(ump.metadata->>'deleted_at', '')), '') ELSE NULL::text END AS deleted_at,
           COALESCE(ump.visual_annotations, '[]'::jsonb) AS visual_annotations
    FROM scoped_pins sp
    LEFT JOIN universal_master_pins ump ON ump.pin_id = sp.pin_id
    ${cgnFbSql}
    ${velJoinSql};
  `);

  const list = Array.isArray(rows) ? rows : [];
  let countsRow = null;
  const pinRows = [];
  for (const r of list) {
    if (r?.row_kind === 'counts' || (r?.row_kind === undefined && !r?.pin_id && (r?.active_serp_count !== undefined || r?.all_count !== undefined))) {
      countsRow = r;
    } else if (r?.pin_id) {
      pinRows.push(r);
    }
  }
  const surfaceCounts = {
    all: Number(countsRow?.all_count ?? pinRows.length ?? 0),
    active_serp: Number(countsRow?.active_serp_count ?? 0),
    displaced_vault: Number(countsRow?.displaced_vault_count ?? 0),
    newborn: Number(countsRow?.newborn_count ?? 0),
    related: includeRelated !== false ? Number(countsRow?.related_count ?? 0) : 0,
    zero_annotation_pins_count: Number(countsRow?.zero_annotation_pins_count ?? 0),
    tombstoned_annotated_pins_count: Number(countsRow?.tombstoned_annotated_pins_count ?? 0)
  };
  return { surfaceCounts, pinRows };
}

export async function queryScopedKeywordsAndPivots(sql, { scope = 'campaign', fid = null, kid = null, wid = 1 }) {
  const kwSlugSql = interestSlugPgExprSql(sql, 'tk.keyword');
  const expSlugSql = interestSlugPgExprSql(sql, 'ke.expanded_term');
  const leanPayloadSql = leanTaxonomyPayloadSql(sql);

  if (scope === 'keyword') {
    const [seedRows, expRows] = await Promise.all([
      sql`SELECT tk.id AS keyword_id, tk.keyword AS term, tk.canonical_keyword, ${kwSlugSql} AS slug, tk.search_volume, tk.interest_id, tk.seo_breadcrumbs, tk.taxonomy_checked_at, ${leanPayloadSql} AS taxonomy_payload, tc.updated_at AS taxonomy_updated_at
          FROM tracked_keywords tk LEFT JOIN trends_cache tc ON tc.cache_kind = 'interest_taxonomy' AND tc.country = 'US' AND tc.filter_key = ${kwSlugSql}
          WHERE tk.id = ${kid} LIMIT 1;`,
      sql`SELECT ke.id, ke.seed_keyword_id, ke.seed_term, ke.expanded_term AS term, ke.expanded_term, NULLIF(BTRIM(ke.display_label), '') AS display_label, ke.source_type, ke.search_volume, ke.interest_id, ke.idea_url, ke.has_taxonomy, ke.expansion_score, ke.routing_status, ${expSlugSql} AS slug, ${leanPayloadSql} AS taxonomy_payload, tc.updated_at AS taxonomy_updated_at
          FROM keyword_expansions ke LEFT JOIN trends_cache tc ON tc.cache_kind = 'interest_taxonomy' AND tc.country = 'US' AND tc.filter_key = ${expSlugSql}
          WHERE ke.workspace_id = ${wid} AND ke.seed_keyword_id = ${kid} AND ke.routing_status <> 'dismissed'
          ORDER BY ke.expansion_score DESC, ke.search_volume DESC NULLS LAST, ke.id DESC LIMIT 400;`
    ]);
    return { seed: Array.isArray(seedRows) ? (seedRows[0] || null) : null, keywords: [], expansions: Array.isArray(expRows) ? expRows : [] };
  }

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
  return { seed: null, keywords: Array.isArray(kwRows) ? kwRows : [], expansions: Array.isArray(expRows) ? expRows : [] };
}

/**
 * Cold-cache normalized slug-based Pin Inspector SQL fallback (0 GIN display-label bugs,
 * 1:1 surface & annotated-tombstone parity with the in-memory `slugToPinIds` index).
 */
export async function queryScopedTaxonomyMatchingPins(sql, {
  scope = 'campaign', fid = null, kid = null, wid = 1, lowerKeyword = '', linkedQueries = [],
  surface = 'all', includeRelated = true, tags = [], mode = 'all', limit = 48, offset = 0, sort = 'velocity'
}) {
  const safeLimit = Math.max(1, Math.min(100, Number.parseInt(limit, 10) || 48));
  const safeOffset = Math.max(0, Number.parseInt(offset, 10) || 0);
  const cleanSort = ['velocity', 'saves', 'age'].includes(String(sort || '').trim().toLowerCase()) ? String(sort).trim().toLowerCase() : 'velocity';
  const norm = normalizeTaxonomySurfaceParam(surface);
  const eff = norm.valid ? norm.surface : 'all';
  const cleanSlugs = Array.from(new Set((Array.isArray(tags) ? tags : []).map((t) => slugifyInterestTerm(t)).filter(Boolean)));
  const normMode = String(mode || 'all').trim().toLowerCase();

  const unionSql = buildUnionForScope(sql, { scope, fid, kid, wid, lowerKeyword, linkedQueries, includeRelated }, eff);
  const classifiedSql = buildClassifiedPinsCtesSql(sql, { unionSql, includeKwIds: false });
  const activeFilterSql = buildScopeSurfaceFilterSql(sql, eff);
  const cgnFbSql = buildCandidateGraphFallbackLateralSql(sql, wid);
  const velCteSql = buildTaxonomyVelocityCteSql(sql, wid, { pinIdsAlreadyDistinct: true });
  const velJoinSql = buildTaxonomyVelocityJoinSql(sql);
  const velExprSql = buildEffectiveVelocityExprSql(sql);
  const rawAnnTermsSql = rawJsonbAnnotationTermsSql(sql, 'ump.visual_annotations');
  const zeroAnnSql = buildZeroRawAnnotationsPredicateSql(sql, 'ump.visual_annotations');
  const tagSlugSql = interestSlugPgExprSql(sql, 't.raw_tag');
  const titleSlugSql = interestSlugPgExprSql(sql, 'COALESCE(ump.title, cgn_fb.title)');

  const tagFilterSql = normMode === 'zero_annotations'
    ? sql`(NOT sp.is_tombstoned AND ${zeroAnnSql})`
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
          : sql`(SELECT COUNT(DISTINCT m.slug) FROM (
                  SELECT ${tagSlugSql} AS slug FROM ${rawAnnTermsSql} AS t_raw
                  CROSS JOIN LATERAL (SELECT LOWER(BTRIM(t_raw.term)) AS raw_tag) t WHERE t_raw.term IS NOT NULL
                ) m WHERE m.slug = ANY(${cleanSlugs}::text[])) = ${cleanSlugs.length}`)));

  const orderBySql = cleanSort === 'saves'
    ? sql`COALESCE(ump.save_count, cgn_fb.saves) DESC NULLS LAST, daily_save_velocity DESC NULLS LAST, sp.pin_id ASC`
    : (cleanSort === 'age'
      ? sql`COALESCE(ump.created_at_pinterest, cgn_fb.pin_created_at) DESC NULLS LAST, ump.created_at_pinterest DESC NULLS LAST, daily_save_velocity DESC NULLS LAST, sp.pin_id ASC`
      : sql`daily_save_velocity DESC NULLS LAST, COALESCE(ump.save_count, cgn_fb.saves) DESC NULLS LAST, sp.pin_id ASC`);

  return await runTaxonomyReadTx(sql, async (tx) => await tx`
    WITH ${classifiedSql},
    scoped_pins AS (
      SELECT cp.pin_id, cp.anchor_ts, cp.is_tombstoned,
             CASE WHEN cp.in_active_serp THEN cp.raw_auth_rank ELSE NULL::int END AS best_rank,
             CASE WHEN cp.in_active_serp THEN cp.raw_guest_rank ELSE NULL::int END AS guest_rank_position,
             CASE WHEN cp.in_displaced_vault AND NOT cp.in_active_serp THEN cp.raw_displaced_rank ELSE NULL::int END AS displaced_rank,
             ARRAY_REMOVE(ARRAY[
               CASE WHEN cp.in_active_serp THEN 'active_serp'::text ELSE NULL END,
               CASE WHEN cp.in_displaced_vault THEN 'displaced_vault'::text ELSE NULL END,
               CASE WHEN cp.in_newborn THEN 'newborn'::text ELSE NULL END,
               CASE WHEN cp.in_related THEN 'related'::text ELSE NULL END
             ], NULL) AS surfaces
      FROM classified_pins cp WHERE ${activeFilterSql}
    ),
    ${velCteSql}
    SELECT sp.pin_id, sp.best_rank AS rank_position, sp.guest_rank_position, sp.displaced_rank, sp.surfaces, sp.is_tombstoned,
           COALESCE(ump.title, cgn_fb.title) AS title, COALESCE(ump.image_url, cgn_fb.image_url) AS image_url,
           COALESCE(ump.clean_domain, cgn_fb.domain, '') AS domain,
           COALESCE(ump.destination_url, cgn_fb.destination_url) AS destination_url,
           COALESCE(ump.save_count, cgn_fb.saves) AS save_count, COALESCE(ump.repin_count, cgn_fb.repins) AS repin_count,
           COALESCE(ump.created_at_pinterest, cgn_fb.pin_created_at) AS created_at_pinterest,
           ump.last_scraped_at, ump.updated_at,
           COALESCE(ump.creator_username, cgn_fb.creator_username) AS creator_username,
           COALESCE(ump.is_video, cgn_fb.is_video, FALSE) AS is_video, COALESCE(ump.is_product, cgn_fb.is_product, FALSE) AS is_product,
           ump.creation_method,
           CASE WHEN sp.is_tombstoned THEN NULL::double precision ELSE ${velExprSql} END AS daily_save_velocity,
           CASE WHEN sp.is_tombstoned THEN FALSE ELSE COALESCE(ws_vel.is_day1_blocked, FALSE) END AS is_day1_blocked,
           CASE WHEN sp.is_tombstoned THEN LOWER(BTRIM(COALESCE(NULLIF(ump.metadata->>'deleted_status', ''), NULLIF(ump.metadata->>'status', ''), 'archived_404'))) ELSE NULL::text END AS deleted_status,
           CASE WHEN sp.is_tombstoned THEN NULLIF(BTRIM(COALESCE(ump.metadata->>'deleted_at', '')), '') ELSE NULL::text END AS deleted_at,
           COALESCE(ump.visual_annotations, '[]'::jsonb) AS visual_annotations,
           COUNT(*) OVER()::int AS total_matching
    FROM scoped_pins sp
    LEFT JOIN universal_master_pins ump ON ump.pin_id = sp.pin_id
    ${cgnFbSql}
    ${velJoinSql}
    WHERE ${tagFilterSql}
    ORDER BY ${orderBySql}
    LIMIT ${safeLimit} OFFSET ${safeOffset};
  `);
}

/**
 * Formats a Pin Inspector card with Pin Creation Method, up to ALL 100 unique normalized pin tags
 * (zero 12-tag truncation), red "Removed · 404" tombstone flags, and accurate Last Synced timestamp.
 */
export function formatScopedTaxonomyPinCard(r, { fid = null, matchSlugSet = null, mode = 'all' } = {}) {
  const pid = String(r?.pin_id || '').trim();
  const isTombstoned = Boolean(r?.is_tombstoned || r?.is_deleted);
  const prov = resolveTaxonomyPinProvenance({ ...r, is_tombstoned: isTombstoned });
  const rawAnns = Array.isArray(r?.visual_annotations) ? r.visual_annotations : [];

  const uniqueTags = [];
  const seenTags = new Set();
  const matchingTags = [];
  const matchSlugsArr = mode === 'modifier' && matchSlugSet ? Array.from(matchSlugSet) : null;
  const seenMt = new Set();

  for (const a of rawAnns) {
    const rawTxt = typeof a === 'string'
      ? a.trim()
      : (a && typeof a === 'object' && !Array.isArray(a)
        ? (typeof a.name === 'string' ? a.name : (typeof a.label === 'string' ? a.label : (typeof a.term === 'string' ? a.term : ''))).trim()
        : '');
    if (!rawTxt) continue;
    const sl = slugifyInterestTerm(rawTxt);
    if (!sl) continue;
    const label = formatTagTitleCase(decodeHtmlEntities(rawTxt).trim() || rawTxt);
    if (!seenTags.has(sl) && uniqueTags.length < MAX_INSPECTOR_TAGS) {
      seenTags.add(sl);
      uniqueTags.push(label);
    }
    if (matchSlugSet && matchSlugSet.size > 0 && !seenMt.has(sl)) {
      const hit = matchSlugSet.has(sl) || Boolean(matchSlugsArr && matchSlugsArr.some((ms) => `-${sl}-`.includes(`-${ms}-`)));
      if (hit) { seenMt.add(sl); matchingTags.push(label); }
    }
  }

  const cleanDomain = sanitizeFallbackDomain(r?.domain || r?.clean_domain || '');
  const lastScrapedIso = toIsoOrNull(r?.last_scraped_at);
  const lastSyncedIso = lastScrapedIso || toIsoOrNull(r?.updated_at) || toIsoOrNull(r?.deleted_at) || null;
  const deletedStatus = isTombstoned ? (toSafePrimitiveString(r?.deleted_status || '').trim() || 'archived_404') : null;
  const deletedAt = isTombstoned ? (toIsoOrNull(r?.deleted_at) || lastSyncedIso) : null;

  return {
    pin_id: pid,
    title: r?.title != null ? decodeHtmlEntities(String(r.title)) : `Pin #${pid}`,
    image_url: sanitizeHttpUrl(toSafePrimitiveString(r?.image_url || '')) || '',
    domain: cleanDomain,
    clean_domain: cleanDomain,
    destination_url: sanitizeDestinationUrl(toSafePrimitiveString(r?.destination_url || '')) || '',
    save_count: toNullableNumber(r?.save_count),
    repin_count: toNullableNumber(r?.repin_count),
    daily_save_velocity: isTombstoned ? null : toNullableNumber(r?.daily_save_velocity),
    is_day1_blocked: isTombstoned ? false : Boolean(r?.is_day1_blocked),
    is_tombstoned: isTombstoned,
    is_deleted: isTombstoned,
    deleted_status: deletedStatus,
    deleted_at: deletedAt,
    created_at_pinterest: toIsoOrNull(r?.created_at_pinterest),
    last_scraped_at: lastScrapedIso,
    last_synced_at: lastSyncedIso,
    creator_username: toSafePrimitiveString(r?.creator_username || '').trim() || null,
    is_video: Boolean(r?.is_video),
    is_product: Boolean(r?.is_product),
    creation_method: toSafePrimitiveString(r?.creation_method || '').trim() || 'pinterest_platform',
    rank_position: prov.rank_position,
    guest_rank_position: prov.guest_rank_position,
    displaced_rank: prov.displaced_rank,
    surface_badge: prov.surface_badge,
    surfaces: prov.surfaces,
    matching_tags: matchingTags,
    visual_annotations: uniqueTags,
    has_dossier: true,
    internal_pin_href: fid ? `/pin/${pid}?folder_id=${fid}` : `/pin/${pid}`
  };
}
