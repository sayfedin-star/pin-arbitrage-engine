/**
 * src/modules/keywords/campaign-taxonomy-surface-sql.mjs
 *
 * Shared Topic-Pure 5-Surface Taxonomy Pin Union SQL Builders (`< 240 LOC`, 0 SCCs)
 * powering BOTH Campaign (`buildSurfacePinsUnionSql`) and Single-Keyword (`buildKeywordSurfacePinsUnionSql`)
 * Taxonomy across canonical surfaces `all | active_serp | displaced_vault | newborn | related`.
 *
 * Completely purges Competitor Creators, Promoted Ads, and Personal Watchlist pins/notes.
 * Emits identical 10-column contracts so ONE shared scoped taxonomy engine powers both scopes.
 */

import { buildCampaignPinMembershipUnionSql } from '../workspaces/campaign-scope-sql.mjs';
import { workspaceOwnsCrawledGraphSeedSql } from '../workspaces/seed-ownership-sql.mjs';
import { buildNewbornRunProvenanceExistsSql } from '../newborn/provenance-sql-helpers.mjs';
import { normalizeTaxonomySurfaceParam } from './taxonomy-sql-shared.mjs';

const NULL_RANK_COLS_SQL = (sql) => sql`NULL::int AS active_rank_position, NULL::int AS active_guest_rank_position, NULL::int AS displaced_rank, NULL::int AS displaced_guest_rank, NULL::timestamptz AS auth_last_seen_at, NULL::timestamptz AS guest_last_seen_at`;

function buildSerpSurfaceSelectSql(sql, { eff, kwIdExprSql, fromWhereSql }) {
  const serpCondSql = eff === 'active_serp'
    ? sql`(ksp.is_displaced = FALSE AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1))`
    : sql`(ksp.is_displaced = TRUE OR ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1)`;
  return sql`
    SELECT ksp.pin_id,
           CASE
             WHEN ksp.is_displaced = FALSE AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1) THEN 'active_serp'::text
             ELSE 'displaced_vault'::text
           END AS surface_name,
           ksp.first_seen_at AS anchor_ts,
           ${kwIdExprSql} AS kw_id,
           CASE WHEN ksp.is_displaced = FALSE THEN NULLIF(ksp.rank_position, 0) ELSE NULL::int END AS active_rank_position,
           CASE WHEN ksp.is_displaced = FALSE THEN NULLIF(ksp.guest_rank_position, 0) ELSE NULL::int END AS active_guest_rank_position,
           CASE WHEN ksp.is_displaced = TRUE THEN NULLIF(ksp.last_known_rank, 0) ELSE NULL::int END AS displaced_rank,
           CASE WHEN ksp.is_displaced = TRUE THEN NULLIF(ksp.last_known_guest_rank, 0) ELSE NULL::int END AS displaced_guest_rank,
           ksp.auth_last_seen_at,
           ksp.guest_last_seen_at
    ${fromWhereSql}
      AND ${serpCondSql}
  `;
}

function finalizeSurfaceUnionSql(sql, parts, eff) {
  if (parts.length === 0) {
    return sql`SELECT NULL::varchar(64) AS pin_id, ${eff}::text AS surface_name, NULL::timestamptz AS anchor_ts, NULL::int AS kw_id, ${NULL_RANK_COLS_SQL(sql)} WHERE FALSE`;
  }
  return parts.reduce((acc, part) => (acc ? sql`${acc} UNION ALL ${part}` : part), null);
}

function normalizeLinkedQueries(primaryKw, linkedQueries) {
  const cleanKw = String(primaryKw || '').trim().toLowerCase();
  return Array.from(new Set([
    ...(cleanKw ? [cleanKw] : []),
    ...(Array.isArray(linkedQueries) ? linkedQueries : []).map((q) => String(q || '').trim().toLowerCase()).filter(Boolean)
  ])).slice(0, 250);
}

export function buildSurfacePinsUnionSql(sql, { fid, wid, surface = 'all', includeRelated = true }) {
  const norm = normalizeTaxonomySurfaceParam(surface);
  const eff = norm.valid ? norm.surface : 'all';
  const allowRelated = includeRelated !== false;
  const unionSql = buildCampaignPinMembershipUnionSql(sql, {
    fid,
    wid,
    surface: eff,
    includeRelated: allowRelated,
    includeTrackedSearch: false
  });
  return sql`
    SELECT u.pin_id, u.surface_name, u.anchor_ts, u.kw_id,
           u.active_rank_position, u.active_guest_rank_position, u.displaced_rank,
           u.displaced_guest_rank, u.auth_last_seen_at, u.guest_last_seen_at
    FROM (${unionSql}) u
  `;
}

function buildKeywordNewbornWhereSql(sql, { wid, kid, lowerKeyword, cleanQueries }) {
  if (cleanQueries.length === 0) return sql`wnp.workspace_id = ${wid} AND COALESCE(wnp.stage, '') <> 'discarded' AND wnp.source_keyword_id = ${kid}`;
  const runProvSql = buildNewbornRunProvenanceExistsSql(sql, wid, { lowerKeywordSql: sql`${lowerKeyword || cleanQueries[0]}`, keywordIdSql: sql`${kid}`, useRunAliases: true });
  return sql`wnp.workspace_id = ${wid} AND COALESCE(wnp.stage, '') <> 'discarded' AND ((wnp.source_keyword_id IS NOT NULL AND wnp.source_keyword_id = ${kid}) OR (wnp.seed_query IS NOT NULL AND LOWER(BTRIM(wnp.seed_query)) = ANY(${cleanQueries}::text[])) OR (wnp.metadata ? 'root_seed_query' AND LOWER(BTRIM(COALESCE(wnp.metadata->>'root_seed_query', ''))) = ANY(${cleanQueries}::text[])) OR (wnp.crossover_blueprint ? 'primary_keyword' AND LOWER(BTRIM(COALESCE(wnp.crossover_blueprint->>'primary_keyword', ''))) = ANY(${cleanQueries}::text[])) OR ${runProvSql})`;
}

export function buildKeywordSurfacePinsUnionSql(sql, { kid, wid, lowerKeyword, linkedQueries = [], surface = 'all', includeRelated = true }) {
  const norm = normalizeTaxonomySurfaceParam(surface);
  const eff = norm.valid ? norm.surface : 'all';
  const allowRelated = includeRelated !== false;
  const cleanKw = String(lowerKeyword || '').trim().toLowerCase();
  const cleanQueries = normalizeLinkedQueries(cleanKw, linkedQueries);
  const singleKwFolderSql = sql`(
    EXISTS (SELECT 1 FROM keyword_folder_items kfi_sk WHERE kfi_sk.folder_id = ctp.folder_id AND kfi_sk.workspace_id = ${wid} AND kfi_sk.keyword_id = ${kid})
    AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi_oth WHERE kfi_oth.folder_id = ctp.folder_id AND kfi_oth.workspace_id = ${wid} AND kfi_oth.keyword_id <> ${kid})
  )`;
  const ctpMatchSql = cleanQueries.length === 0
    ? singleKwFolderSql
    : sql`(LOWER(BTRIM(COALESCE(ctp.seed_query, ''))) = ANY(${cleanQueries}::text[]) OR ${singleKwFolderSql})`;
  const parts = [];

  if (eff === 'all' || eff === 'active_serp' || eff === 'displaced_vault') {
    parts.push(buildSerpSurfaceSelectSql(sql, {
      eff,
      kwIdExprSql: sql`${kid}::int`,
      fromWhereSql: sql`
        FROM keyword_serp_positions ksp
        WHERE ksp.workspace_id = ${wid} AND ksp.keyword_id = ${kid}
          AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ${kid} AND kip.pin_id = ksp.pin_id)
      `
    }));
  }

  if (eff === 'all' || eff === 'newborn') {
    const nbWhereSql = buildKeywordNewbornWhereSql(sql, { wid, kid, lowerKeyword: cleanKw, cleanQueries });
    parts.push(sql`
      SELECT wnp.pin_id, 'newborn'::text AS surface_name, wnp.first_seen_at AS anchor_ts, ${kid}::int AS kw_id, ${NULL_RANK_COLS_SQL(sql)}
      FROM workspace_newborn_pins wnp WHERE ${nbWhereSql}
    `);
    parts.push(sql`
      SELECT ctp.pin_id, 'newborn'::text AS surface_name, ctp.added_at AS anchor_ts, ${kid}::int AS kw_id, ${NULL_RANK_COLS_SQL(sql)}
      FROM campaign_tracked_pins ctp
      WHERE ctp.workspace_id = ${wid} AND ctp.is_active = TRUE AND ctp.source_type = 'newborn' AND ${ctpMatchSql}
    `);
  }

  if (allowRelated && (eff === 'all' || eff === 'related')) {
    const nbSeedWhereSql = buildKeywordNewbornWhereSql(sql, { wid, kid, lowerKeyword: cleanKw, cleanQueries });
    const ownsCrawledSeedSql = workspaceOwnsCrawledGraphSeedSql(sql, wid, 'cgn.seed_pin_id');
    const seedBranches = [
      sql`
        SELECT ksp_s.pin_id AS seed_pin_id, MIN(ksp_s.first_seen_at) AS seed_anchor_ts
        FROM keyword_serp_positions ksp_s
        WHERE ksp_s.workspace_id = ${wid} AND ksp_s.keyword_id = ${kid}
          AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip_s WHERE kip_s.workspace_id = ${wid} AND kip_s.keyword_id = ${kid} AND kip_s.pin_id = ksp_s.pin_id)
        GROUP BY ksp_s.pin_id
      `,
      sql`SELECT wnp.pin_id AS seed_pin_id, MIN(wnp.first_seen_at) AS seed_anchor_ts FROM workspace_newborn_pins wnp WHERE ${nbSeedWhereSql} GROUP BY wnp.pin_id`,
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
        SELECT cpgs.seed_pin_id AS seed_pin_id,
               MIN(GREATEST(cpgs.created_at, COALESCE(cpgs.last_crawled_at, cpgs.created_at))) AS seed_anchor_ts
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
    const seedUnionSql = seedBranches.reduce((acc, part) => (acc ? sql`${acc} UNION ALL ${part}` : part), null);
    parts.push(sql`
      SELECT * FROM (
        WITH kw_seeds AS (
          SELECT seed_pin_id, MIN(seed_anchor_ts) AS seed_anchor_ts FROM (${seedUnionSql}) raw_kw_seeds GROUP BY seed_pin_id
        )
        SELECT cgn.candidate_pin_id AS pin_id, 'related'::text AS surface_name,
               GREATEST(kw_seeds.seed_anchor_ts, COALESCE(cgn.extracted_at, kw_seeds.seed_anchor_ts)) AS anchor_ts,
               ${kid}::int AS kw_id, ${NULL_RANK_COLS_SQL(sql)}
        FROM kw_seeds
        JOIN candidate_graph_nodes cgn ON cgn.seed_pin_id = kw_seeds.seed_pin_id
        WHERE ${ownsCrawledSeedSql}
        UNION ALL
        SELECT ctp.pin_id, 'related'::text AS surface_name, ctp.added_at AS anchor_ts, ${kid}::int AS kw_id, ${NULL_RANK_COLS_SQL(sql)}
        FROM campaign_tracked_pins ctp
        WHERE ctp.workspace_id = ${wid} AND ctp.is_active = TRUE AND ctp.source_type = 'related'
          AND (${ctpMatchSql} OR (ctp.source_ref <> '' AND ctp.source_ref IN (SELECT seed_pin_id FROM kw_seeds)))
      ) rel_union
    `);
  }

  return finalizeSurfaceUnionSql(sql, parts, eff);
}
