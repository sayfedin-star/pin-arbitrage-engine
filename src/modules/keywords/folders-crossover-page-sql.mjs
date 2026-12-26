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
import { PLACEHOLDER_DOMAIN_LIST } from '../../domain/normalizers-linkless.mjs';
import { canonicalExternalDomainSql, eligibleExternalDomainSql } from '../../domain/pin-intelligence-domain.mjs';
import {
  buildDay1AnchorBlockedSql,
  buildFastUmpVelocityExprSql
} from '../../lib/hydration-sql.mjs';
import { buildWorkspaceDailyVelocityLateralSql } from '../workspaces/workspace-velocity-lateral-sql.mjs';
import { buildWorkspacePin3dMetricsCteSql } from '../workspaces/workspace-velocity-3d-sql.mjs';
import { expandNormalizedTagVariants, normTagText, normalizeTagLemma } from './folders-crossover-helpers.mjs';

export const VALID_FIXED_SCOPES = new Set([
  'all', 'active_only', 'vault_only', 'newborn_only', 'related_only'
]);

const LINKLESS_DOMAIN_SQL_IN_CLAUSE = ['', ...PLACEHOLDER_DOMAIN_LIST]
  .map((token) => `'${token.replace(/'/g, "''")}'`)
  .join(', ');

function buildLinklessPinPredicateSql(sql) {
  return makeRawSqlFragment(
    sql,
    `(bp.is_linkless = TRUE OR LOWER(BTRIM(COALESCE(bp.domain, ''))) IN (${LINKLESS_DOMAIN_SQL_IN_CLAUSE}))`
  );
}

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
  } else if (scope === 'newborn_only') {
    scopeSql = sql`(bp.is_newborn_tracked = TRUE)`;
  } else if (scope === 'related_only') {
    scopeSql = sql`('related' = ANY(bp.tracked_sources))`;
  } else if (scope && !VALID_FIXED_SCOPES.has(scope)) {
    const targetKw = scope.toLowerCase().trim();
    scopeSql = sql`(${targetKw} = ANY(bp.kw_lower_arr) OR LOWER(COALESCE(bp.newborn_seed_query, '')) = ${targetKw})`;
  }

  const domain = String(opts.domain || '').trim().toLowerCase();
  const domainSql = !domain
    ? sql`TRUE`
    : (domain === '__linkless__'
      ? buildLinklessPinPredicateSql(sql)
      : sql`LOWER(COALESCE(bp.domain, '')) LIKE ${`%${escapeSqlWildcards(domain)}%`} ESCAPE '\\'`);

  const creator = String(opts.creator || '').trim().toLowerCase();
  const creatorSql = creator
    ? sql`LOWER(COALESCE(NULLIF(BTRIM(bp.creator_username), ''), 'anonymous')) = ${creator}`
    : sql`TRUE`;

  const tagsSql = buildTagPredicatesSql(sql, opts.tags, opts.tagMode);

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

  return sql`${scopeSql} AND ${domainSql} AND ${creatorSql} AND ${tagsSql} AND ${searchSql}`;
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
    case 'linkless_first': {
      const linklessRank = sql`CASE WHEN ${buildLinklessPinPredicateSql(sql)} THEN 0 ELSE 1 END ASC`;
      if (win === 'all') return sql`${linklessRank}, bp.save_count DESC NULLS LAST, bp.pin_id ASC`;
      if (win === '3d') return sql`${linklessRank}, bp.fast_gains_3d DESC NULLS LAST, bp.fast_vel_24h DESC NULLS LAST, bp.save_count DESC NULLS LAST, bp.pin_id ASC`;
      return sql`${linklessRank}, bp.fast_vel_24h DESC NULLS LAST, bp.save_count DESC NULLS LAST, bp.pin_id ASC`;
    }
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

export function buildCrossoverShared24hVelCteSql(sql) {
  const sharedVelLatSql = buildWorkspaceDailyVelocityLateralSql(sql, {
    pinIdExpr: 'br.pin_id',
    umpAlias: 'br',
    anchorDateCol: 'br.ws_anchor_date',
    lateralAlias: 'ws_s24',
    knownLive: true,
    mode: 'both'
  });
  return sql`shared_24h_vel AS MATERIALIZED (
      SELECT
        br.pin_id,
        ws_s24.daily_save_velocity AS shared_vel_24h,
        ws_s24.delta_repins_24h AS shared_repins_24h
      FROM base_raw br
      ${sharedVelLatSql}
      WHERE br.needs_shared_24h_esc
    )`;
}

export function buildCrossoverPin3dMetricsCteSql(sql) {
  return buildWorkspacePin3dMetricsCteSql(sql, {
    cteName: 'pin_3d_metrics',
    sourceCte: 'base_raw',
    sourceAlias: 'br',
    saveGainAlias: 'fast_gains_3d',
    repinGainAlias: 'fast_repins_3d'
  });
}

export function buildCrossoverBaseFlagsExprSql(sql, { livePinSql }) {
  const day1BlockedFrag = makeRawSqlFragment(sql, buildDay1AnchorBlockedSql({
    anchorDateExpr: 'cp.ws_anchor_date',
    lastScrapedAtExpr: 'ump.last_scraped_at',
    firstDiscoveredAtExpr: 'ump.first_discovered_at',
    blockNullAnchor: true,
    blockTodayAnchor: true
  }));
  const sharedOrUnverifiedFrag = makeRawSqlFragment(
    sql,
    `(ump.first_discovered_at IS NULL OR ump.last_scraped_at IS NULL OR (cp.ws_anchor_date)::date > (ump.first_discovered_at AT TIME ZONE 'UTC')::date)`
  );
  const unconsolidatedFrag = makeRawSqlFragment(
    sql,
    `(ump.daily_save_velocity IS NULL AND ump.daily_repin_velocity IS NULL AND ump.delta_saves_24h IS NULL AND ump.delta_repins_24h IS NULL)`
  );
  const fastSaveVelFrag = makeRawSqlFragment(sql, buildFastUmpVelocityExprSql({
    countExpr: 'ump.save_count', velExpr: 'ump.daily_save_velocity', deltaExpr: 'ump.delta_saves_24h',
    lastScrapedAtExpr: 'ump.last_scraped_at', outputType: 'double precision'
  }));
  const fastRepinVelFrag = makeRawSqlFragment(sql, buildFastUmpVelocityExprSql({
    countExpr: 'ump.repin_count', velExpr: 'ump.daily_repin_velocity', deltaExpr: 'ump.delta_repins_24h',
    lastScrapedAtExpr: 'ump.last_scraped_at', outputType: 'bigint'
  }));

  return sql`
      (NOT ${livePinSql}) AS is_deleted,
      (cp.has_active_rank AND ${livePinSql}) AS eff_has_active_rank,
      (cp.has_vault_rank OR ((NOT ${livePinSql}) AND cp.overlap_count > 0)) AS eff_has_vault_rank,
      (${livePinSql} AND NOT ${day1BlockedFrag} AND (${sharedOrUnverifiedFrag} OR ${unconsolidatedFrag})) AS needs_shared_24h_esc,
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
      CASE WHEN (NOT ${livePinSql}) OR ${day1BlockedFrag} OR ${sharedOrUnverifiedFrag} THEN NULL::double precision ELSE ${fastSaveVelFrag} END AS fast_vel_24h,
      CASE WHEN (NOT ${livePinSql}) OR ${day1BlockedFrag} OR ${sharedOrUnverifiedFrag} THEN NULL::bigint ELSE ${fastRepinVelFrag} END AS fast_repins_24h,
      NULLIF(LOWER(BTRIM(COALESCE(ump.clean_domain, ''))), '') AS clean_dom_low,
      NULLIF(LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))), '') AS clean_creator_low,
      COALESCE(NULLIF(BTRIM(ump.image_signature), ''), cp.pin_id) AS creative_dedupe_key
  `;
}

export function buildCampaignSummaryCtesSql(sql) {
  const canonicalDomSql = canonicalExternalDomainSql(sql, 'bp_d.clean_domain');
  const eligibleDomSql = eligibleExternalDomainSql(sql, 'd.domain');
  return sql`
    creator_kw_counts AS (
      SELECT
        creator_low,
        COUNT(DISTINCT kw)::int AS keywords_count
      FROM (
        SELECT bp.clean_creator_low AS creator_low, fkm.kw_low AS kw
        FROM base_pins bp
        JOIN membership_union mu
          ON mu.pin_id = bp.pin_id
         AND mu.surface_name IN ('active_serp', 'displaced_vault')
         AND mu.kw_id IS NOT NULL
        JOIN folder_kw_meta fkm ON fkm.keyword_id = mu.kw_id
        WHERE bp.clean_creator_low IS NOT NULL
          AND fkm.kw_low IS NOT NULL
        UNION ALL
        SELECT bp.clean_creator_low AS creator_low, LOWER(BTRIM(bp.newborn_seed_query)) AS kw
        FROM base_pins bp
        WHERE bp.clean_creator_low IS NOT NULL
          AND NULLIF(BTRIM(COALESCE(bp.newborn_seed_query, '')), '') IS NOT NULL
      ) ck
      GROUP BY creator_low
    ),
    top_creators_agg AS (
      SELECT
        cs_c.username,
        cs_c.pin_count,
        cs_c.total_saves,
        COALESCE(ckc.keywords_count, 0)::int AS keywords_count
      FROM (
        SELECT
          bp.clean_creator_low AS username,
          COUNT(*)::int AS pin_count,
          CASE WHEN COUNT(bp.save_count) > 0 THEN SUM(GREATEST(0, bp.save_count))::bigint ELSE NULL::bigint END AS total_saves
        FROM base_pins bp
        WHERE bp.clean_creator_low IS NOT NULL
        GROUP BY bp.clean_creator_low
      ) cs_c
      LEFT JOIN creator_kw_counts ckc ON ckc.creator_low = cs_c.username
      ORDER BY keywords_count DESC, cs_c.pin_count DESC, cs_c.total_saves DESC NULLS LAST
      LIMIT 12
    ),
    eligible_domains_agg AS (
      SELECT COUNT(DISTINCT d.domain)::int AS monopoly_domain_count
      FROM (
        SELECT ${canonicalDomSql} AS domain
        FROM (
          SELECT DISTINCT bp.clean_dom_low AS clean_domain
          FROM base_pins bp
          WHERE bp.clean_dom_low IS NOT NULL AND COALESCE(bp.is_linkless, FALSE) = FALSE
          OFFSET 0
        ) bp_d
      ) d
      WHERE d.domain IS NOT NULL AND ${eligibleDomSql}
    ),
    campaign_summary AS MATERIALIZED (
      SELECT
        COUNT(*)::int AS total_unique_pins,
        COUNT(DISTINCT bp.creative_dedupe_key)::int AS unique_creative_pins_count,
        COUNT(*) FILTER (WHERE bp.has_active_rank)::int AS active_pins_count,
        COUNT(*) FILTER (WHERE NOT bp.has_active_rank AND bp.has_vault_rank)::int AS vault_pins_count,
        COUNT(*) FILTER (WHERE bp.is_newborn_tracked)::int AS newborn_pins_count,
        COUNT(*) FILTER (WHERE 'related' = ANY(bp.tracked_sources))::int AS related_pins_count,
        COUNT(*) FILTER (WHERE bp.is_tracked_pin)::int AS tracked_pins_count,
        COALESCE(SUM(CASE WHEN NOT bp.is_deleted THEN bp.active_serp_slots_count ELSE 0 END), 0)::int AS active_serp_slots_count,
        COALESCE((SELECT eda.monopoly_domain_count FROM eligible_domains_agg eda), 0)::int AS monopoly_domain_count,
        COUNT(DISTINCT bp.clean_creator_low)::int AS monopoly_creator_count,
        CASE WHEN COUNT(bp.save_count) > 0 THEN SUM(GREATEST(0, bp.save_count))::bigint ELSE NULL::bigint END AS total_saves_all,
        COUNT(bp.save_count)::int AS saves_all_cov,
        CASE WHEN COUNT(bp.repin_count) > 0 THEN SUM(GREATEST(0, bp.repin_count))::bigint ELSE NULL::bigint END AS total_repins_all,
        COUNT(bp.repin_count)::int AS repins_all_cov,
        CASE WHEN COUNT(bp.fast_vel_24h) > 0 THEN ROUND(AVG(bp.fast_vel_24h)::numeric, 1)::double precision ELSE NULL::double precision END AS avg_daily_velocity,
        CASE WHEN COUNT(bp.fast_vel_24h) > 0 THEN ROUND(SUM(GREATEST(0, bp.fast_vel_24h))::numeric)::bigint ELSE NULL::bigint END AS saves_24h_total,
        COUNT(bp.fast_vel_24h)::int AS saves_24h_cov,
        CASE WHEN COUNT(bp.fast_repins_24h) > 0 THEN SUM(GREATEST(0, bp.fast_repins_24h))::bigint ELSE NULL::bigint END AS repins_24h_total,
        COUNT(bp.fast_repins_24h)::int AS repins_24h_cov,
        CASE WHEN COUNT(bp.fast_gains_3d) > 0 THEN SUM(GREATEST(0, bp.fast_gains_3d))::bigint ELSE NULL::bigint END AS saves_3d_total,
        COUNT(bp.fast_gains_3d)::int AS saves_3d_cov,
        CASE WHEN COUNT(bp.fast_repins_3d) > 0 THEN SUM(GREATEST(0, bp.fast_repins_3d))::bigint ELSE NULL::bigint END AS repins_3d_total,
        COUNT(bp.fast_repins_3d)::int AS repins_3d_cov,
        COALESCE((SELECT jsonb_agg(to_jsonb(tc)) FROM top_creators_agg tc), '[]'::jsonb) AS top_creators_json
      FROM base_pins bp
    )
  `;
}
