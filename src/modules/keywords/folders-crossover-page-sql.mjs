/**
 * src/modules/keywords/folders-crossover-page-sql.mjs
 *
 * SQL Filter, Sort, Pagination & Campaign Summary CTE Builders for
 * `queryAggregatedFolderPins` (Outcome Contract 2.1).
 * Pushes scope/entity/tag/signal/search predicates and `LIMIT/OFFSET` into SQL
 * BEFORE `ws_pin_anchors`, `ws_vel` LATERAL, and 30d `pins_daily_metrics` scans.
 */

import { escapeSqlWildcards } from '../../utils.mjs';
import { makeRawSqlFragment } from '../../lib/sql-guards.mjs';
import { LIVE_MASTER_PIN_PREDICATE_SQL } from '../../lib/live-pin-sql.mjs';
import {
  PINTEREST_METRIC_CEILING,
  buildSaveHydrationJumpPredSql,
  buildRepinHydrationJumpPredSql
} from '../../lib/hydration-sql.mjs';
import { expandNormalizedTagVariants, normTagText, normalizeTagLemma } from './folders-crossover-helpers.mjs';

const VALID_FIXED_SCOPES = new Set([
  'all', 'active_only', 'vault_only', 'tracked_only', 'super_only', 'newborn_only', 'related_only'
]);

const CEIL = PINTEREST_METRIC_CEILING;

function buildTagPredicatesSql(sql, tags, tagMode) {
  const list = Array.isArray(tags) ? tags.filter(Boolean) : [];
  if (list.length === 0) return sql`TRUE`;
  const isMod = tagMode === 'modifiers' || tagMode === 'guided';
  const preds = [];
  for (const raw of list) {
    if (isMod) {
      const t = normTagText(raw);
      if (!t) continue;
      const lem = normalizeTagLemma(t);
      const p1 = `% ${escapeSqlWildcards(t)} %`;
      if (lem && lem !== t) {
        const p2 = `% ${escapeSqlWildcards(lem)} %`;
        preds.push(sql`(bp.modifier_blob LIKE ${p1} ESCAPE '\\' OR bp.modifier_blob LIKE ${p2} ESCAPE '\\')`);
      } else {
        preds.push(sql`bp.modifier_blob LIKE ${p1} ESCAPE '\\'`);
      }
    } else {
      const variants = expandNormalizedTagVariants(raw);
      if (variants.length === 0) continue;
      preds.push(sql`EXISTS (
        SELECT 1
        FROM jsonb_array_elements(bp.visual_annotations) AS va(elem)
        WHERE BTRIM(REGEXP_REPLACE(LOWER(COALESCE(
          CASE
            WHEN jsonb_typeof(va.elem) = 'object' THEN COALESCE(va.elem->>'name', va.elem->>'tag', va.elem->>'label', va.elem->>'term', '')
            ELSE TRIM(BOTH '"' FROM va.elem::text)
          END, ''
        )), '[^a-z0-9 ]', ' ', 'g')) = ANY(${variants}::text[])
      )`);
    }
  }
  if (preds.length === 0) return sql`TRUE`;
  return preds.reduce((acc, p, idx) => (idx === 0 ? p : sql`${acc} AND ${p}`));
}

export function buildCrossoverSqlFilterWhere(sql, opts = {}) {
  const scope = String(opts.scope || 'all').trim();
  let scopeSql = sql`TRUE`;
  if (scope === 'active_only') {
    scopeSql = sql`(bp.has_active_rank = TRUE AND bp.is_deleted = FALSE)`;
  } else if (scope === 'vault_only') {
    scopeSql = sql`(bp.has_active_rank = FALSE AND bp.has_vault_rank = TRUE)`;
  } else if (scope === 'tracked_only') {
    scopeSql = sql`(bp.has_active_rank = FALSE AND bp.has_vault_rank = FALSE AND bp.is_tracked_pin = TRUE)`;
  } else if (scope === 'super_only') {
    scopeSql = sql`(bp.is_super_pin = TRUE OR bp.overlap_count >= 2)`;
  } else if (scope === 'newborn_only') {
    scopeSql = sql`(bp.is_newborn_tracked = TRUE)`;
  } else if (scope === 'related_only') {
    scopeSql = sql`('related' = ANY(bp.tracked_sources))`;
  } else if (scope && !VALID_FIXED_SCOPES.has(scope)) {
    const targetKw = scope.toLowerCase().trim();
    scopeSql = sql`(${targetKw} = ANY(bp.kw_lower_arr) OR LOWER(COALESCE(bp.newborn_seed_query, '')) = ${targetKw})`;
  }

  const domain = String(opts.domain || '').trim().toLowerCase();
  const domainSql = domain
    ? sql`LOWER(COALESCE(bp.domain, '')) LIKE ${`%${escapeSqlWildcards(domain)}%`} ESCAPE '\\'`
    : sql`TRUE`;

  const creator = String(opts.creator || '').trim().toLowerCase();
  const creatorSql = creator
    ? sql`LOWER(COALESCE(NULLIF(BTRIM(bp.creator_username), ''), 'anonymous')) = ${creator}`
    : sql`TRUE`;

  const tagsSql = buildTagPredicatesSql(sql, opts.tags, opts.tagMode);
  const surgingSql = opts.surging24h ? sql`bp.is_surging_fast = TRUE` : sql`TRUE`;
  const freshSql = opts.fresh14d ? sql`(bp.pin_age_days IS NOT NULL AND bp.pin_age_days <= 14 AND bp.is_surging_fast = TRUE)` : sql`TRUE`;
  const youngDomSql = opts.youngDomains ? sql`bp.is_breakout_baby_domain = TRUE` : sql`TRUE`;
  const linklessSql = opts.linkless ? sql`bp.is_vacuum_pin = TRUE` : sql`TRUE`;

  const q = String(opts.q || '').trim().toLowerCase();
  let searchSql = sql`TRUE`;
  if (q) {
    const qPat = `%${escapeSqlWildcards(q)}%`;
    const qNoAt = q.replace(/^@+/, '') || q;
    const qNoAtPat = `%${escapeSqlWildcards(qNoAt)}%`;
    const extractedId = q.match(/(\d{10,30})/)?.[1] || '';
    const idEqSql = extractedId ? sql`OR bp.pin_id = ${extractedId}` : sql``;
    searchSql = sql`(
      LOWER(bp.pin_id) LIKE ${qPat} ESCAPE '\\'
      ${idEqSql}
      OR LOWER(COALESCE(bp.title, '')) LIKE ${qPat} ESCAPE '\\'
      OR LOWER(COALESCE(bp.domain, '')) LIKE ${qPat} ESCAPE '\\'
      OR LOWER(COALESCE(bp.creator_username, '')) LIKE ${qNoAtPat} ESCAPE '\\'
      OR LOWER(COALESCE(bp.newborn_seed_query, '')) LIKE ${qPat} ESCAPE '\\'
      OR EXISTS (SELECT 1 FROM UNNEST(bp.kw_lower_arr) AS kw_u WHERE kw_u LIKE ${qPat} ESCAPE '\\')
      OR LOWER(bp.visual_annotations::text) LIKE ${qPat} ESCAPE '\\'
    )`;
  }

  return sql`${scopeSql} AND ${domainSql} AND ${creatorSql} AND ${tagsSql} AND ${surgingSql} AND ${freshSql} AND ${youngDomSql} AND ${linklessSql} AND ${searchSql}`;
}

export function buildCrossoverSqlOrderBy(sql, sort = 'velocity_desc', win = '24h') {
  switch (sort) {
    case 'velocity_desc':
      if (win === 'all') return sql`bp.save_count DESC NULLS LAST, bp.pin_id ASC`;
      if (win === '3d') return sql`bp.fast_gains_3d DESC NULLS LAST, bp.fast_vel_24h DESC NULLS LAST, bp.save_count DESC NULLS LAST, bp.pin_id ASC`;
      return sql`bp.fast_vel_24h DESC NULLS LAST, bp.save_count DESC NULLS LAST, bp.pin_id ASC`;
    case 'repins_24h_desc':
      if (win === 'all') return sql`bp.repin_count DESC NULLS LAST, bp.pin_id ASC`;
      if (win === '3d') return sql`bp.fast_repins_3d DESC NULLS LAST, bp.fast_repins_24h DESC NULLS LAST, bp.repin_count DESC NULLS LAST, bp.pin_id ASC`;
      return sql`bp.fast_repins_24h DESC NULLS LAST, bp.repin_count DESC NULLS LAST, bp.pin_id ASC`;
    case 'saves_desc':
      return sql`bp.save_count DESC NULLS LAST, bp.pin_id ASC`;
    case 'saves_asc':
      return sql`bp.save_count ASC NULLS LAST, bp.pin_id ASC`;
    case 'pin_age_asc':
      return sql`bp.pin_age_days ASC NULLS LAST, bp.pin_id ASC`;
    case 'pin_age_desc':
      return sql`bp.pin_age_days DESC NULLS LAST, bp.pin_id ASC`;
    case 'folder_age_desc':
      return sql`bp.folder_age_days DESC NULLS LAST, bp.pin_id ASC`;
    case 'folder_age_asc':
      return sql`bp.folder_age_days ASC NULLS LAST, bp.pin_id ASC`;
    case 'rank_asc':
      return sql`bp.min_rank ASC NULLS LAST, bp.save_count DESC NULLS LAST, bp.pin_id ASC`;
    case 'overlap_desc':
      return sql`bp.overlap_count DESC, bp.fast_vel_24h DESC NULLS LAST, bp.save_count DESC NULLS LAST, bp.pin_id ASC`;
    case 'title_asc':
      return sql`LOWER(COALESCE(bp.title, '')) ASC, bp.pin_id ASC`;
    default:
      return sql`bp.fast_vel_24h DESC NULLS LAST, bp.save_count DESC NULLS LAST, bp.pin_id ASC`;
  }
}

export function buildCrossoverPin3dMetricsCteSql(sql) {
  const livePred = LIVE_MASTER_PIN_PREDICATE_SQL('ump');
  const saveHyd3d = buildSaveHydrationJumpPredSql({
    curSaves: 'p3.latest_saves',
    prevSaves: 'p3.base_saves_3d',
    curRepins: 'p3.latest_saves_repins',
    prevRepins: 'p3.base_saves_3d_repins',
    prevIsHydrated: 'p3.base_saves_3d_hydrated',
    curDate: 'p3.latest_saves_date',
    prevDate: 'p3.base_saves_3d_date',
    createdAt: 'p3.created_at_pinterest'
  });
  const repinHyd3d = buildRepinHydrationJumpPredSql({
    curRepins: 'p3.latest_repins',
    prevRepins: 'p3.base_repins_3d',
    curSaves: 'p3.latest_repins_saves',
    prevSaves: 'p3.base_repins_3d_saves',
    prevIsHydrated: 'p3.base_repins_3d_hydrated',
    curDate: 'p3.latest_repins_date',
    prevDate: 'p3.base_repins_3d_date',
    createdAt: 'p3.created_at_pinterest'
  });

  return makeRawSqlFragment(sql, `pin_3d_metrics AS (
      SELECT
        p3.pin_id,
        CASE
          WHEN p3.latest_saves IS NULL
            OR p3.base_saves_3d IS NULL
            OR p3.base_saves_3d_date IS NULL
            OR (p3.ws_anchor_date IS NOT NULL AND p3.latest_saves_date <= p3.ws_anchor_date)
            OR p3.base_saves_3d_date > (p3.latest_saves_date - 3)
            THEN NULL::bigint
          WHEN p3.ump_save_count >= ${CEIL}
            OR p3.latest_saves >= ${CEIL}
            OR p3.base_saves_3d >= ${CEIL}
            OR COALESCE(p3.mid_save_ceil, FALSE)
            OR ${saveHyd3d}
            THEN 0::bigint
          ELSE GREATEST(0, p3.latest_saves - p3.base_saves_3d)::bigint
        END AS fast_gains_3d,
        CASE
          WHEN p3.latest_repins IS NULL
            OR p3.base_repins_3d IS NULL
            OR p3.base_repins_3d_date IS NULL
            OR (p3.ws_anchor_date IS NOT NULL AND p3.latest_repins_date <= p3.ws_anchor_date)
            OR p3.base_repins_3d_date > (p3.latest_repins_date - 3)
            THEN NULL::bigint
          WHEN p3.ump_repin_count >= ${CEIL}
            OR p3.latest_repins >= ${CEIL}
            OR p3.base_repins_3d >= ${CEIL}
            OR COALESCE(p3.mid_repin_ceil, FALSE)
            OR ${repinHyd3d}
            THEN 0::bigint
          ELSE GREATEST(0, p3.latest_repins - p3.base_repins_3d)::bigint
        END AS fast_repins_3d
      FROM (
        SELECT
          pa3.pin_id, pa3.ws_anchor_date, pa3.created_at_pinterest, pa3.ump_save_count, pa3.ump_repin_count,
          pa3.s_vals[1] AS latest_saves, pa3.s_dates[1] AS latest_saves_date, pa3.s_repins[1] AS latest_saves_repins,
          pa3.s_vals[idx3.si_3] AS base_saves_3d, pa3.s_dates[idx3.si_3] AS base_saves_3d_date,
          pa3.s_repins[idx3.si_3] AS base_saves_3d_repins, pa3.s_hyds[idx3.si_3] AS base_saves_3d_hydrated,
          CASE
            WHEN NOT pa3.any_save_ceil OR pa3.s_dates[1] IS NULL OR idx3.si_3 IS NULL THEN FALSE
            ELSE EXISTS (SELECT 1 FROM generate_subscripts(pa3.s_dates, 1) AS i WHERE i <= idx3.si_3 AND pa3.s_vals[i] >= ${CEIL})
          END AS mid_save_ceil,
          pa3.r_vals[1] AS latest_repins, pa3.r_dates[1] AS latest_repins_date, pa3.r_saves[1] AS latest_repins_saves,
          pa3.r_vals[idx3.ri_3] AS base_repins_3d, pa3.r_dates[idx3.ri_3] AS base_repins_3d_date,
          pa3.r_saves[idx3.ri_3] AS base_repins_3d_saves, pa3.r_hyds[idx3.ri_3] AS base_repins_3d_hydrated,
          CASE
            WHEN NOT pa3.any_repin_ceil OR pa3.r_dates[1] IS NULL OR idx3.ri_3 IS NULL THEN FALSE
            ELSE EXISTS (SELECT 1 FROM generate_subscripts(pa3.r_dates, 1) AS i WHERE i <= idx3.ri_3 AND pa3.r_vals[i] >= ${CEIL})
          END AS mid_repin_ceil
        FROM (
          SELECT
            cp.pin_id, cp.ws_anchor_date, ump.created_at_pinterest,
            COALESCE(ump.save_count, 0) AS ump_save_count,
            COALESCE(ump.repin_count, 0) AS ump_repin_count,
            agg3.s_vals, agg3.s_dates, agg3.s_repins, agg3.s_hyds,
            agg3.r_vals, agg3.r_dates, agg3.r_saves, agg3.r_hyds,
            agg3.any_save_ceil, agg3.any_repin_ceil
          FROM combined_pins cp
          JOIN universal_master_pins ump ON ump.pin_id = cp.pin_id
          JOIN LATERAL (
            SELECT
              ARRAY_AGG(m.save_count) FILTER (WHERE m.save_count IS NOT NULL) AS s_vals,
              ARRAY_AGG(m.recorded_date) FILTER (WHERE m.save_count IS NOT NULL) AS s_dates,
              ARRAY_AGG(m.repin_count) FILTER (WHERE m.save_count IS NOT NULL) AS s_repins,
              ARRAY_AGG(m.is_hydrated) FILTER (WHERE m.save_count IS NOT NULL) AS s_hyds,
              ARRAY_AGG(m.repin_count) FILTER (WHERE m.repin_count IS NOT NULL) AS r_vals,
              ARRAY_AGG(m.recorded_date) FILTER (WHERE m.repin_count IS NOT NULL) AS r_dates,
              ARRAY_AGG(m.save_count) FILTER (WHERE m.repin_count IS NOT NULL) AS r_saves,
              ARRAY_AGG(m.is_hydrated) FILTER (WHERE m.repin_count IS NOT NULL) AS r_hyds,
              COALESCE(BOOL_OR(m.save_count >= ${CEIL}), FALSE) AS any_save_ceil,
              COALESCE(BOOL_OR(m.repin_count >= ${CEIL}), FALSE) AS any_repin_ceil
            FROM (
              SELECT pdm.recorded_date, pdm.save_count, pdm.repin_count, pdm.is_hydrated
              FROM pins_daily_metrics pdm
              WHERE pdm.pin_id = cp.pin_id
                AND pdm.recorded_date >= ((NOW() AT TIME ZONE 'UTC')::date - 6)
                AND pdm.recorded_date >= COALESCE(cp.ws_anchor_date, DATE '1970-01-01')
              ORDER BY pdm.recorded_date DESC
              OFFSET 0
            ) m
            HAVING COUNT(*) >= 2
          ) agg3 ON TRUE
          WHERE ${livePred}
            AND (cp.ws_anchor_date IS NULL OR cp.ws_anchor_date < (NOW() AT TIME ZONE 'UTC')::date)
        ) pa3
        LEFT JOIN LATERAL (
          SELECT
            (SELECT MIN(i) FROM generate_subscripts(pa3.s_dates, 1) AS i WHERE pa3.s_dates[i] <= (pa3.s_dates[1] - 3)) AS si_3,
            (SELECT MIN(i) FROM generate_subscripts(pa3.r_dates, 1) AS i WHERE pa3.r_dates[i] <= (pa3.r_dates[1] - 3)) AS ri_3
          OFFSET 0
        ) idx3 ON TRUE
      ) p3
    )`);
}

export function buildCrossoverBaseFlagsExprSql(sql, { livePinSql, minSuperOverlap, isWindow3d = false }) {
  const fast3dColsSql = isWindow3d
    ? sql`p3m.fast_gains_3d,
      p3m.fast_repins_3d,`
    : sql`NULL::bigint AS fast_gains_3d,
      NULL::bigint AS fast_repins_3d,`;
  return sql`
      (NOT ${livePinSql}) AS is_deleted,
      CASE
        WHEN ump.pin_status IS NOT NULL AND ump.pin_status <> 'live' THEN ump.pin_status
        WHEN jsonb_typeof(ump.metadata) = 'object' THEN ump.metadata->>'deleted_status'
        ELSE NULL
      END AS deleted_status,
      (cp.has_active_rank AND ${livePinSql}) AS eff_has_active_rank,
      (cp.has_vault_rank OR ((NOT ${livePinSql}) AND cp.overlap_count > 0)) AS eff_has_vault_rank,
      (cp.overlap_count >= ${minSuperOverlap} AND cp.overlap_count >= 1) AS is_super_pin,
      CASE
        WHEN ump.created_at_pinterest IS NOT NULL
          THEN GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (NOW() - ump.created_at_pinterest)) / 86400.0))::int
        ELSE NULL::int
      END AS pin_age_days,
      CASE
        WHEN COALESCE(cp.pin_first_seen_at, cp.folder_added_at) IS NOT NULL
          THEN GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (NOW() - COALESCE(cp.pin_first_seen_at, cp.folder_added_at))) / 86400.0))::int
        ELSE NULL::int
      END AS folder_age_days,
      CASE
        WHEN (NOT ${livePinSql})
          OR (cp.ws_anchor_date IS NOT NULL AND cp.ws_anchor_date >= (NOW() AT TIME ZONE 'UTC')::date)
          OR (ump.last_scraped_at IS NOT NULL AND cp.ws_anchor_date IS NOT NULL AND (ump.last_scraped_at AT TIME ZONE 'UTC')::date <= cp.ws_anchor_date)
          THEN NULL::double precision
        WHEN COALESCE(ump.save_count, 0) >= ${CEIL} THEN 0::double precision
        ELSE ump.daily_save_velocity
      END AS fast_vel_24h,
      CASE
        WHEN (NOT ${livePinSql})
          OR (cp.ws_anchor_date IS NOT NULL AND cp.ws_anchor_date >= (NOW() AT TIME ZONE 'UTC')::date)
          OR (ump.last_scraped_at IS NOT NULL AND cp.ws_anchor_date IS NOT NULL AND (ump.last_scraped_at AT TIME ZONE 'UTC')::date <= cp.ws_anchor_date)
          THEN NULL::bigint
        WHEN COALESCE(ump.repin_count, 0) >= ${CEIL} THEN 0::bigint
        ELSE COALESCE(ump.delta_repins_24h, CASE WHEN ump.daily_repin_velocity IS NOT NULL THEN ROUND(ump.daily_repin_velocity::numeric)::bigint ELSE NULL END)
      END AS fast_repins_24h,
      ${fast3dColsSql}
      (
        COALESCE(ump.image_url, '') <> ''
        AND (
          ump.is_linkless = TRUE
          OR LOWER(BTRIM(COALESCE(ump.clean_domain, ''))) IN ('', 'uploaded by user', 'uploaded-by-user', 'organic')
        )
        AND COALESCE(ump.save_count, 0) >= 100
      ) AS is_vacuum_pin,
      COALESCE(df.age_days, CASE WHEN df.age_years IS NOT NULL THEN ROUND(df.age_years * 365)::int ELSE 0 END, 0)::int AS dom_age_days,
      NULLIF(LOWER(BTRIM(COALESCE(ump.clean_domain, ''))), '') AS clean_dom_low,
      NULLIF(LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))), '') AS clean_creator_low,
      COALESCE(NULLIF(BTRIM(ump.image_signature), ''), cp.pin_id) AS creative_dedupe_key
  `;
}

export function buildCampaignSummaryCtesSql(sql) {
  return sql`
    top_creators_agg AS (
      SELECT
        bp.clean_creator_low AS username,
        COUNT(*)::int AS pin_count,
        COALESCE(SUM(GREATEST(0, COALESCE(bp.save_count, 0))), 0)::bigint AS total_saves,
        (
          SELECT COUNT(DISTINCT kw)::int
          FROM (
            SELECT UNNEST(bp2.kw_lower_arr) AS kw FROM base_pins bp2 WHERE bp2.clean_creator_low = bp.clean_creator_low
            UNION
            SELECT LOWER(BTRIM(bp2.newborn_seed_query)) AS kw FROM base_pins bp2
            WHERE bp2.clean_creator_low = bp.clean_creator_low AND NULLIF(BTRIM(COALESCE(bp2.newborn_seed_query, '')), '') IS NOT NULL
          ) u
        ) AS keywords_count
      FROM base_pins bp
      WHERE bp.clean_creator_low IS NOT NULL
      GROUP BY bp.clean_creator_low
      ORDER BY keywords_count DESC, pin_count DESC, total_saves DESC
      LIMIT 12
    ),
    campaign_summary AS MATERIALIZED (
      SELECT
        COUNT(*)::int AS total_unique_pins,
        COUNT(DISTINCT bp.creative_dedupe_key)::int AS unique_creative_pins_count,
        COUNT(*) FILTER (WHERE bp.has_active_rank)::int AS active_pins_count,
        COUNT(*) FILTER (WHERE NOT bp.has_active_rank AND bp.has_vault_rank)::int AS vault_pins_count,
        COUNT(*) FILTER (WHERE NOT bp.has_active_rank AND NOT bp.has_vault_rank AND bp.is_tracked_pin)::int AS tracked_only_pins_count,
        COUNT(*) FILTER (WHERE bp.is_super_pin)::int AS super_pins_count,
        COUNT(*) FILTER (WHERE bp.is_newborn_tracked)::int AS newborn_pins_count,
        COUNT(*) FILTER (WHERE 'related' = ANY(bp.tracked_sources))::int AS related_pins_count,
        COUNT(*) FILTER (WHERE bp.is_tracked_pin)::int AS tracked_pins_count,
        COUNT(*) FILTER (WHERE bp.is_vacuum_pin)::int AS vacuum_pins_count,
        COUNT(*) FILTER (WHERE bp.is_breakout_baby_domain)::int AS breakout_baby_domains_count,
        COALESCE(SUM(CASE WHEN NOT bp.is_deleted THEN bp.active_serp_slots_count ELSE 0 END), 0)::int AS active_serp_slots_count,
        COUNT(*) FILTER (WHERE bp.is_surging_fast)::int AS surging_24h_count,
        COUNT(*) FILTER (WHERE bp.is_surging_fast AND bp.pin_age_days IS NOT NULL AND bp.pin_age_days <= 14)::int AS rockets_count,
        COUNT(DISTINCT bp.clean_dom_low) FILTER (
          WHERE bp.clean_dom_low IS NOT NULL
            AND bp.clean_dom_low NOT IN ('uploaded by user', 'uploaded-by-user', 'organic', 'pinterest.com', 'pin.it')
            AND POSITION('.' IN bp.clean_dom_low) > 0
        )::int AS monopoly_domain_count,
        COUNT(DISTINCT bp.clean_creator_low)::int AS monopoly_creator_count,
        COALESCE(SUM(GREATEST(0, COALESCE(bp.save_count, 0))), 0)::bigint AS total_saves_all,
        COALESCE(SUM(GREATEST(0, COALESCE(bp.repin_count, 0))), 0)::bigint AS total_repins_all,
        CASE
          WHEN COUNT(bp.fast_vel_24h) > 0 THEN ROUND(AVG(bp.fast_vel_24h)::numeric, 1)::double precision
          ELSE NULL::double precision
        END AS avg_daily_velocity,
        CASE
          WHEN COUNT(bp.fast_vel_24h) > 0 THEN ROUND(SUM(GREATEST(0, bp.fast_vel_24h))::numeric)::bigint
          ELSE NULL::bigint
        END AS saves_24h_total,
        COUNT(bp.fast_vel_24h)::int AS saves_24h_cov,
        CASE
          WHEN COUNT(bp.fast_repins_24h) > 0 THEN SUM(GREATEST(0, bp.fast_repins_24h))::bigint
          ELSE NULL::bigint
        END AS repins_24h_total,
        COUNT(bp.fast_repins_24h)::int AS repins_24h_cov,
        CASE
          WHEN COUNT(bp.fast_gains_3d) > 0 THEN SUM(GREATEST(0, bp.fast_gains_3d))::bigint
          ELSE NULL::bigint
        END AS saves_3d_total,
        COUNT(bp.fast_gains_3d)::int AS saves_3d_cov,
        CASE
          WHEN COUNT(bp.fast_repins_3d) > 0 THEN SUM(GREATEST(0, bp.fast_repins_3d))::bigint
          ELSE NULL::bigint
        END AS repins_3d_total,
        COUNT(bp.fast_repins_3d)::int AS repins_3d_cov,
        COALESCE((SELECT jsonb_agg(to_jsonb(tc)) FROM top_creators_agg tc), '[]'::jsonb) AS top_creators_json
      FROM base_pins bp
    )
  `;
}
