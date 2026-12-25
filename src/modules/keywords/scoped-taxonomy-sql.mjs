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

import { toIsoOrNull } from '../../utils.mjs';
import {
  MAX_VISUAL_ANNOTATION_TAGS,
  formatTagTitleCase
} from '../../domain/pin-intelligence-titles.mjs';
import { interestSlugPgExprSql, slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { toNullableNumber } from '../../lib/validators.mjs';
import { rawJsonbAnnotationTermsSql } from '../../lib/live-pin-sql.mjs';
import {
  normalizeTaxonomySurfaceParam,
  runTaxonomyReadTx,
  buildCandidateGraphFallbackLateralSql,
  buildTaxonomyVelocityCteSql,
  buildTaxonomyVelocityJoinSql,
  buildEffectiveVelocityExprSql,
  buildZeroRawAnnotationsPredicateSql
} from './taxonomy-sql-shared.mjs';
import {
  buildScopeSurfaceFilterSql,
  buildUnionForScope,
  buildClassifiedPinsCtesSql,
  buildSurfacesArrayExprSql,
  buildScopedPinUmpFieldsSql
} from './scoped-taxonomy-queries.mjs';
import { resolveTaxonomyPinProvenance, sanitizeFallbackDomain } from './campaign-taxonomy-helpers.mjs';

const MAX_INSPECTOR_TAGS = MAX_VISUAL_ANNOTATION_TAGS;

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
  const pinFieldsSql = buildScopedPinUmpFieldsSql(sql, buildEffectiveVelocityExprSql(sql));
  const surfacesExprSql = buildSurfacesArrayExprSql(sql);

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
             CASE WHEN cp.in_displaced_vault AND NOT cp.in_active_serp THEN COALESCE(cp.raw_displaced_rank, CASE WHEN cp.is_tombstoned THEN cp.raw_auth_rank ELSE NULL::int END) ELSE NULL::int END AS displaced_rank,
             CASE WHEN cp.in_displaced_vault AND NOT cp.in_active_serp THEN COALESCE(cp.raw_displaced_guest_rank, CASE WHEN cp.is_tombstoned THEN cp.raw_guest_rank ELSE NULL::int END) ELSE NULL::int END AS displaced_guest_rank,
             cp.auth_last_seen_at, cp.guest_last_seen_at,
             ${surfacesExprSql} AS surfaces
      FROM classified_pins cp WHERE ${activeFilterSql}
    ),
    ${velCteSql}
    SELECT 'counts'::text AS row_kind,
           ss.all_count, ss.active_serp_count, ss.displaced_vault_count, ss.newborn_count, ss.related_count,
           ss.zero_annotation_pins_count, ss.tombstoned_annotated_pins_count,
           NULL::varchar(64) AS pin_id, NULL::int[] AS kw_ids, NULL::text[] AS surfaces,
           FALSE AS is_tombstoned, FALSE AS has_annotations,
           NULL::int AS rank_position, NULL::int AS guest_rank_position, NULL::int AS displaced_rank,
           NULL::int AS displaced_guest_rank, NULL::timestamptz AS auth_last_seen_at, NULL::timestamptz AS guest_last_seen_at,
           NULL::text AS title, NULL::text AS image_url, NULL::text AS domain, NULL::text AS destination_url,
           NULL::bigint AS save_count, NULL::bigint AS repin_count,
           NULL::timestamptz AS created_at_pinterest, NULL::timestamptz AS last_scraped_at, NULL::timestamptz AS updated_at,
           NULL::text AS creator_username, FALSE AS is_video, FALSE AS is_product, NULL::text AS creation_method, NULL::text AS image_signature,
           NULL::double precision AS daily_save_velocity, FALSE AS is_day1_blocked,
           NULL::text AS deleted_status, NULL::text AS deleted_at, '[]'::jsonb AS visual_annotations
    FROM surface_summary ss
    UNION ALL
    SELECT 'pin'::text AS row_kind,
           NULL::int, NULL::int, NULL::int, NULL::int, NULL::int, NULL::int, NULL::int,
           sp.pin_id, sp.kw_ids, sp.surfaces, sp.is_tombstoned, sp.has_annotations,
           sp.rank_position, sp.guest_rank_position, sp.displaced_rank,
           sp.displaced_guest_rank, sp.auth_last_seen_at, sp.guest_last_seen_at,
           ${pinFieldsSql}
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

/** Lightweight tracked-keyword slug set for campaign non-`all` surfaces (0 expansion / pivot scans). */
export async function queryScopedTrackedKeywordSlugs(sql, { fid, wid }) {
  const rows = await sql`
    SELECT tk.keyword FROM keyword_folder_items kfi JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
    WHERE kfi.folder_id = ${fid} AND kfi.workspace_id = ${wid};
  `;
  const out = new Set();
  for (const r of (Array.isArray(rows) ? rows : [])) {
    const s = String(r?.slug || slugifyInterestTerm(r?.keyword || r?.term || '')).trim();
    if (s) out.add(s);
  }
  return out;
}

/**
 * Scoped keyword + expansion pivot rows (0 `pinterest_interest_taxonomy` joins; taxonomy hydrates from the
 * slim lean dictionary). Campaign expansions use a disjoint 2-branch `UNION ALL` (index-friendly, no OR scan).
 */
export async function queryScopedKeywordsAndPivots(sql, { scope = 'campaign', fid = null, kid = null, wid = 1 }) {
  const kwSlugSql = interestSlugPgExprSql(sql, 'tk.keyword');
  const expSlugSql = interestSlugPgExprSql(sql, 'ke.expanded_term');
  const expColsSql = sql`ke.id, ke.seed_term, ke.expanded_term AS term, ke.expanded_term,
           NULLIF(BTRIM(ke.display_label), '') AS display_label, ke.source_type, ke.search_volume,
           ke.interest_id, ke.idea_url, ke.routing_status, ke.expansion_score, ${expSlugSql} AS slug`;
  const expPromise = scope === 'keyword'
    ? sql`
        SELECT ${expColsSql} FROM keyword_expansions ke
        WHERE ke.workspace_id = ${wid} AND ke.routing_status <> 'dismissed' AND ke.seed_keyword_id = ${kid}
        ORDER BY ke.expansion_score DESC, ke.search_volume DESC NULLS LAST, ke.id DESC;
      `
    : sql`
        SELECT u.* FROM (
          SELECT ${expColsSql} FROM keyword_expansions ke
          WHERE ke.workspace_id = ${wid} AND ke.folder_id = ${fid} AND ke.routing_status <> 'dismissed'
          UNION ALL
          SELECT ${expColsSql} FROM keyword_expansions ke
          WHERE ke.workspace_id = ${wid} AND ke.routing_status <> 'dismissed'
            AND ke.seed_keyword_id IN (SELECT kfi.keyword_id FROM keyword_folder_items kfi WHERE kfi.folder_id = ${fid} AND kfi.workspace_id = ${wid})
            AND (ke.folder_id IS NULL OR ke.folder_id <> ${fid})
        ) u
        ORDER BY u.expansion_score DESC, u.search_volume DESC NULLS LAST, u.id DESC;
      `;

  if (scope === 'keyword') {
    const [seedRows, expRows] = await Promise.all([
      sql`SELECT tk.id AS keyword_id, tk.keyword AS term, tk.canonical_keyword, ${kwSlugSql} AS slug, tk.search_volume, tk.interest_id, tk.seo_breadcrumbs, tk.taxonomy_checked_at
          FROM tracked_keywords tk WHERE tk.id = ${kid} LIMIT 1;`,
      expPromise
    ]);
    return { seed: Array.isArray(seedRows) ? (seedRows[0] || null) : null, keywords: [], expansions: Array.isArray(expRows) ? expRows : [] };
  }

  const [kwRows, expRows] = await Promise.all([
    sql`
      SELECT tk.id AS keyword_id, tk.keyword AS term, ${kwSlugSql} AS slug, tk.search_volume, tk.interest_id,
             tk.seo_breadcrumbs, tk.taxonomy_checked_at
      FROM keyword_folder_items kfi JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
      WHERE kfi.folder_id = ${fid} AND kfi.workspace_id = ${wid}
      ORDER BY tk.search_volume DESC NULLS LAST, tk.keyword ASC;
    `,
    expPromise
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

  const pinFieldsSql = buildScopedPinUmpFieldsSql(sql, velExprSql);
  const surfacesExprSql = buildSurfacesArrayExprSql(sql);
  const scopedPinsCteSql = sql`scoped_pins AS (
      SELECT cp.pin_id, cp.anchor_ts, cp.is_tombstoned,
             CASE WHEN cp.in_active_serp THEN cp.raw_auth_rank ELSE NULL::int END AS best_rank,
             CASE WHEN cp.in_active_serp THEN cp.raw_guest_rank ELSE NULL::int END AS guest_rank_position,
             CASE WHEN cp.in_displaced_vault AND NOT cp.in_active_serp THEN COALESCE(cp.raw_displaced_rank, CASE WHEN cp.is_tombstoned THEN cp.raw_auth_rank ELSE NULL::int END) ELSE NULL::int END AS displaced_rank,
             CASE WHEN cp.in_displaced_vault AND NOT cp.in_active_serp THEN COALESCE(cp.raw_displaced_guest_rank, CASE WHEN cp.is_tombstoned THEN cp.raw_guest_rank ELSE NULL::int END) ELSE NULL::int END AS displaced_guest_rank,
             cp.auth_last_seen_at, cp.guest_last_seen_at,
             ${surfacesExprSql} AS surfaces
      FROM classified_pins cp WHERE ${activeFilterSql}
    )`;

  if (cleanSort !== 'velocity') {
    // H5/I4 deferred post-LIMIT inspector: dedupe/order/paginate WITHOUT velocity, then run `ws_pin_anchors`
    // + `ws_vel` (`saves_only`) laterals ONLY on the final `<= 100` paged rows.
    const savesSql = sql`COALESCE(ump.save_count, cgn_fb.saves)`;
    const createdSql = sql`COALESCE(ump.created_at_pinterest, cgn_fb.pin_created_at)`;
    const rnOrderSql = cleanSort === 'saves'
      ? sql`${savesSql} DESC NULLS LAST, ${createdSql} DESC NULLS LAST, sp.pin_id ASC`
      : sql`${createdSql} DESC NULLS LAST, ${savesSql} DESC NULLS LAST, sp.pin_id ASC`;
    const pageOrderSql = cleanSort === 'saves'
      ? sql`dp._sort_saves DESC NULLS LAST, dp._sort_created DESC NULLS LAST, dp.pin_id ASC`
      : sql`dp._sort_created DESC NULLS LAST, dp._sort_saves DESC NULLS LAST, dp.pin_id ASC`;
    const pagedVelCteSql = buildTaxonomyVelocityCteSql(sql, wid, { pinIdsCteName: 'paged_pins', smallTargetSet: true });
    return await runTaxonomyReadTx(sql, async (tx) => await tx`
      WITH ${classifiedSql},
      ${scopedPinsCteSql},
      deduped_pins AS (
        SELECT sp.pin_id, sp.anchor_ts, sp.is_tombstoned, sp.best_rank, sp.guest_rank_position, sp.displaced_rank, sp.displaced_guest_rank,
               sp.auth_last_seen_at, sp.guest_last_seen_at, sp.surfaces, ${savesSql} AS _sort_saves, ${createdSql} AS _sort_created,
               ROW_NUMBER() OVER (PARTITION BY COALESCE(NULLIF(LOWER(BTRIM(ump.image_signature)), ''), sp.pin_id) ORDER BY ${rnOrderSql}) AS _sig_rn
        FROM scoped_pins sp
        LEFT JOIN universal_master_pins ump ON ump.pin_id = sp.pin_id
        ${cgnFbSql}
        WHERE ${tagFilterSql}
      ),
      paged_pins AS MATERIALIZED (
        SELECT dp.*, COUNT(*) OVER()::int AS total_matching, ROW_NUMBER() OVER (ORDER BY ${pageOrderSql}) AS _page_rn
        FROM deduped_pins dp WHERE dp._sig_rn = 1
        ORDER BY ${pageOrderSql}
        LIMIT ${safeLimit} OFFSET ${safeOffset}
      ),
      ${pagedVelCteSql}
      SELECT sp.pin_id, sp.best_rank AS rank_position, sp.guest_rank_position, sp.displaced_rank, sp.displaced_guest_rank, sp.auth_last_seen_at, sp.guest_last_seen_at, sp.surfaces, sp.is_tombstoned,
             ${pinFieldsSql}, sp.total_matching
      FROM paged_pins sp
      LEFT JOIN universal_master_pins ump ON ump.pin_id = sp.pin_id
      ${cgnFbSql}
      ${velJoinSql}
      ORDER BY sp._page_rn;
    `);
  }

  const effectiveVelOrderSql = sql`(CASE WHEN sp.is_tombstoned THEN NULL::double precision ELSE ${velExprSql} END)`;
  const velCteSql = buildTaxonomyVelocityCteSql(sql, wid, { pinIdsAlreadyDistinct: true });
  return await runTaxonomyReadTx(sql, async (tx) => await tx`
    WITH ${classifiedSql},
    ${scopedPinsCteSql},
    ${velCteSql},
    deduped_pins AS (
      SELECT sp.pin_id, sp.best_rank AS rank_position, sp.guest_rank_position, sp.displaced_rank, sp.displaced_guest_rank, sp.auth_last_seen_at, sp.guest_last_seen_at, sp.surfaces, sp.is_tombstoned,
             ${pinFieldsSql},
             ROW_NUMBER() OVER (
               PARTITION BY COALESCE(NULLIF(LOWER(BTRIM(ump.image_signature)), ''), sp.pin_id)
               ORDER BY ${effectiveVelOrderSql} DESC NULLS LAST, COALESCE(ump.save_count, cgn_fb.saves) DESC NULLS LAST, sp.pin_id ASC
             ) AS _sig_rn
      FROM scoped_pins sp
      LEFT JOIN universal_master_pins ump ON ump.pin_id = sp.pin_id
      ${cgnFbSql}
      ${velJoinSql}
      WHERE ${tagFilterSql}
    )
    SELECT mp.pin_id, mp.rank_position, mp.guest_rank_position, mp.displaced_rank, mp.displaced_guest_rank, mp.auth_last_seen_at, mp.guest_last_seen_at, mp.surfaces, mp.is_tombstoned,
           mp.title, mp.image_url, mp.domain, mp.destination_url, mp.save_count, mp.repin_count,
           mp.created_at_pinterest, mp.last_scraped_at, mp.updated_at, mp.creator_username,
           mp.is_video, mp.is_product, mp.creation_method, mp.image_signature,
           mp.daily_save_velocity, mp.is_day1_blocked, mp.deleted_status, mp.deleted_at, mp.visual_annotations,
           COUNT(*) OVER()::int AS total_matching
    FROM deduped_pins mp
    WHERE mp._sig_rn = 1
    ORDER BY mp.daily_save_velocity DESC NULLS LAST, mp.save_count DESC NULLS LAST, mp.pin_id ASC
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
  const createdIso = toIsoOrNull(r?.created_at_pinterest);
  const createdMs = createdIso ? Date.parse(createdIso) : NaN;

  return {
    pin_id: pid,
    image_signature: toSafePrimitiveString(r?.image_signature || '').trim().toLowerCase() || null,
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
    created_at_pinterest: createdIso,
    pin_age_days: Number.isFinite(createdMs) ? Math.max(0, Math.floor((Date.now() - createdMs) / 86400000)) : null,
    last_scraped_at: lastScrapedIso,
    last_synced_at: lastSyncedIso,
    creator_username: toSafePrimitiveString(r?.creator_username || '').trim() || null,
    is_video: Boolean(r?.is_video),
    is_product: Boolean(r?.is_product),
    creation_method: toSafePrimitiveString(r?.creation_method || '').trim() || 'pinterest_platform',
    rank_position: prov.rank_position,
    guest_rank_position: prov.guest_rank_position,
    displaced_rank: prov.displaced_rank,
    last_known_rank: prov.last_known_rank,
    last_known_guest_rank: prov.last_known_guest_rank,
    displaced_origin: prov.displaced_origin,
    surface_badge: prov.surface_badge,
    surfaces: prov.surfaces,
    matching_tags: matchingTags,
    visual_annotations: uniqueTags,
    has_dossier: true,
    internal_pin_href: fid ? `/pin/${pid}?folder_id=${fid}` : `/pin/${pid}`
  };
}
