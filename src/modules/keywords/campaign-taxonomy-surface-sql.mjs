/**
 * src/modules/keywords/campaign-taxonomy-surface-sql.mjs
 *
 * Shared Topic-Pure 5-Surface Taxonomy Pin Union SQL Builders (`< 240 LOC`, 0 SCCs)
 * powering BOTH Campaign (`buildSurfacePinsUnionSql`) and Single-Keyword (`buildKeywordSurfacePinsUnionSql`)
 * Taxonomy across canonical surfaces `all | active_serp | displaced_vault | newborn | related`.
 *
 * Completely purges Competitor Creators, Promoted Ads, and Personal Watchlist pins/notes.
 * Emits identical 7-column contracts so ONE shared scoped taxonomy engine powers both scopes.
 */

import { workspaceOwnsCrawledGraphSeedSql } from '../workspaces/seed-ownership-sql.mjs';
import {
  buildFolderNewbornOwnershipSql,
  buildNewbornRunProvenanceExistsSql
} from '../newborn/provenance-sql-helpers.mjs';
import { normalizeTaxonomySurfaceParam } from './taxonomy-sql-shared.mjs';

const NULL_RANK_COLS_SQL = (sql) => sql`NULL::int AS active_rank_position, NULL::int AS active_guest_rank_position, NULL::int AS displaced_rank`;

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
           COALESCE(NULLIF(ksp.last_known_rank, 0), NULLIF(ksp.last_known_guest_rank, 0), NULLIF(ksp.rank_position, 0), NULLIF(ksp.guest_rank_position, 0)) AS displaced_rank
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
  const kwByQuerySql = (expr) => sql`(SELECT kfi_q.keyword_id FROM keyword_folder_items kfi_q JOIN tracked_keywords tk_q ON tk_q.id = kfi_q.keyword_id WHERE kfi_q.folder_id = ${fid} AND kfi_q.workspace_id = ${wid} AND ${expr} IS NOT NULL AND LOWER(BTRIM(tk_q.keyword)) = LOWER(BTRIM(${expr})) LIMIT 1)`;
  const parts = [];

  if (eff === 'all' || eff === 'active_serp' || eff === 'displaced_vault') {
    parts.push(buildSerpSurfaceSelectSql(sql, {
      eff,
      kwIdExprSql: sql`kfi.keyword_id`,
      fromWhereSql: sql`
        FROM keyword_folder_items kfi
        JOIN keyword_serp_positions ksp ON ksp.workspace_id = ${wid} AND ksp.keyword_id = kfi.keyword_id
        WHERE kfi.folder_id = ${fid} AND kfi.workspace_id = ${wid}
          AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
      `
    }));
  }

  if (eff === 'all' || eff === 'newborn') {
    const nbOwnSql = buildFolderNewbornOwnershipSql(sql, wid, fid);
    parts.push(sql`
      SELECT wnp.pin_id, 'newborn'::text AS surface_name, wnp.first_seen_at AS anchor_ts,
             COALESCE(wnp.source_keyword_id, ${kwByQuerySql(sql`wnp.seed_query`)}) AS kw_id,
             ${NULL_RANK_COLS_SQL(sql)}
      FROM workspace_newborn_pins wnp
      WHERE wnp.workspace_id = ${wid} AND COALESCE(wnp.stage, '') <> 'discarded' AND ${nbOwnSql}
    `);
    parts.push(sql`
      SELECT ctp.pin_id, 'newborn'::text AS surface_name, ctp.added_at AS anchor_ts, ${kwByQuerySql(sql`ctp.seed_query`)} AS kw_id,
             ${NULL_RANK_COLS_SQL(sql)}
      FROM campaign_tracked_pins ctp
      WHERE ctp.folder_id = ${fid} AND ctp.workspace_id = ${wid} AND ctp.is_active = TRUE AND ctp.source_type = 'newborn'
    `);
  }

  if (allowRelated && (eff === 'all' || eff === 'related')) {
    const nbOwnRelSql = buildFolderNewbornOwnershipSql(sql, wid, fid);
    parts.push(sql`
      SELECT cgn.candidate_pin_id AS pin_id, 'related'::text AS surface_name,
             GREATEST(cpgs.created_at, COALESCE(cpgs.last_crawled_at, cpgs.created_at), COALESCE(cgn.extracted_at, cpgs.created_at)) AS anchor_ts,
             seed_kw.kw_id, ${NULL_RANK_COLS_SQL(sql)}
      FROM campaign_pin_graph_seeds cpgs
      JOIN candidate_graph_nodes cgn
        ON REGEXP_REPLACE(COALESCE(cgn.seed_pin_id, ''), '^seed:', '') = REGEXP_REPLACE(COALESCE(cpgs.seed_pin_id, ''), '^seed:', '')
      LEFT JOIN LATERAL (
        SELECT kfi_sk.keyword_id AS kw_id FROM keyword_folder_items kfi_sk
        JOIN keyword_serp_positions ksp_sk ON ksp_sk.workspace_id = ${wid} AND ksp_sk.keyword_id = kfi_sk.keyword_id
          AND ksp_sk.pin_id = REGEXP_REPLACE(COALESCE(cpgs.seed_pin_id, ''), '^seed:', '')
        WHERE kfi_sk.folder_id = ${fid} AND kfi_sk.workspace_id = ${wid}
        UNION
        SELECT wnp_sk.source_keyword_id AS kw_id FROM workspace_newborn_pins wnp_sk
        WHERE wnp_sk.workspace_id = ${wid} AND wnp_sk.pin_id = REGEXP_REPLACE(COALESCE(cpgs.seed_pin_id, ''), '^seed:', '')
          AND COALESCE(wnp_sk.stage, '') <> 'discarded' AND wnp_sk.source_keyword_id IS NOT NULL
          AND EXISTS (SELECT 1 FROM keyword_folder_items kfi_wk WHERE kfi_wk.folder_id = ${fid} AND kfi_wk.workspace_id = ${wid} AND kfi_wk.keyword_id = wnp_sk.source_keyword_id)
      ) seed_kw ON TRUE
      WHERE cpgs.folder_id = ${fid} AND cpgs.workspace_id = ${wid}
        AND (cpgs.status = 'crawled' OR EXISTS (SELECT 1 FROM cluster_seeds cs_c WHERE cs_c.pin_id = REGEXP_REPLACE(COALESCE(cpgs.seed_pin_id, ''), '^seed:', '') AND cs_c.last_crawled_at IS NOT NULL))
    `);
    parts.push(sql`
      SELECT cgn.candidate_pin_id AS pin_id, 'related'::text AS surface_name,
             GREATEST(camp_seeds.seed_anchor_ts, COALESCE(cgn.extracted_at, camp_seeds.seed_anchor_ts)) AS anchor_ts,
             camp_seeds.kw_id, ${NULL_RANK_COLS_SQL(sql)}
      FROM (
        SELECT ksp_r.pin_id AS seed_pin_id, kfi_r.keyword_id AS kw_id, MIN(ksp_r.first_seen_at) AS seed_anchor_ts
        FROM keyword_folder_items kfi_r
        JOIN keyword_serp_positions ksp_r ON ksp_r.workspace_id = ${wid} AND ksp_r.keyword_id = kfi_r.keyword_id
        WHERE kfi_r.folder_id = ${fid} AND kfi_r.workspace_id = ${wid}
          AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip_r WHERE kip_r.workspace_id = ${wid} AND kip_r.keyword_id = ksp_r.keyword_id AND kip_r.pin_id = ksp_r.pin_id)
        GROUP BY ksp_r.pin_id, kfi_r.keyword_id
        UNION
        SELECT wnp.pin_id AS seed_pin_id, COALESCE(wnp.source_keyword_id, ${kwByQuerySql(sql`wnp.seed_query`)}) AS kw_id, MIN(wnp.first_seen_at) AS seed_anchor_ts
        FROM workspace_newborn_pins wnp
        WHERE wnp.workspace_id = ${wid} AND COALESCE(wnp.stage, '') <> 'discarded' AND ${nbOwnRelSql}
        GROUP BY wnp.pin_id, wnp.source_keyword_id, wnp.seed_query
        UNION
        SELECT ctp_r.pin_id AS seed_pin_id, ${kwByQuerySql(sql`ctp_r.seed_query`)} AS kw_id, MIN(ctp_r.added_at) AS seed_anchor_ts
        FROM campaign_tracked_pins ctp_r
        WHERE ctp_r.folder_id = ${fid} AND ctp_r.workspace_id = ${wid} AND ctp_r.is_active = TRUE
        GROUP BY ctp_r.pin_id, ctp_r.seed_query
      ) camp_seeds
      JOIN candidate_graph_nodes cgn ON REGEXP_REPLACE(COALESCE(cgn.seed_pin_id, ''), '^seed:', '') = camp_seeds.seed_pin_id
      WHERE EXISTS (SELECT 1 FROM cluster_seeds cs WHERE cs.pin_id = REGEXP_REPLACE(COALESCE(cgn.seed_pin_id, ''), '^seed:', '') AND cs.last_crawled_at IS NOT NULL)
    `);
    parts.push(sql`
      SELECT ctp.pin_id, 'related'::text AS surface_name, ctp.added_at AS anchor_ts,
             COALESCE(${kwByQuerySql(sql`ctp.seed_query`)}, (SELECT kfi_rs.keyword_id FROM keyword_folder_items kfi_rs JOIN keyword_serp_positions ksp_rs ON ksp_rs.workspace_id = ${wid} AND ksp_rs.keyword_id = kfi_rs.keyword_id AND ksp_rs.pin_id = REGEXP_REPLACE(COALESCE(ctp.source_ref, ''), '^seed:', '') WHERE kfi_rs.folder_id = ${fid} AND kfi_rs.workspace_id = ${wid} AND ctp.source_ref <> '' LIMIT 1)) AS kw_id,
             ${NULL_RANK_COLS_SQL(sql)}
      FROM campaign_tracked_pins ctp
      WHERE ctp.folder_id = ${fid} AND ctp.workspace_id = ${wid} AND ctp.is_active = TRUE AND ctp.source_type = 'related'
    `);
  }

  return finalizeSurfaceUnionSql(sql, parts, eff);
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
        SELECT REGEXP_REPLACE(COALESCE(cpgs.seed_pin_id, ''), '^seed:', '') AS seed_pin_id,
               MIN(GREATEST(cpgs.created_at, COALESCE(cpgs.last_crawled_at, cpgs.created_at))) AS seed_anchor_ts
        FROM campaign_pin_graph_seeds cpgs
        WHERE cpgs.workspace_id = ${wid}
          AND (cpgs.status = 'crawled' OR EXISTS (SELECT 1 FROM cluster_seeds cs_g WHERE cs_g.pin_id = REGEXP_REPLACE(COALESCE(cpgs.seed_pin_id, ''), '^seed:', '') AND cs_g.last_crawled_at IS NOT NULL))
          AND (
            EXISTS (SELECT 1 FROM keyword_serp_positions ksp_g WHERE ksp_g.workspace_id = ${wid} AND ksp_g.keyword_id = ${kid} AND ksp_g.pin_id = REGEXP_REPLACE(COALESCE(cpgs.seed_pin_id, ''), '^seed:', '')
              AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip_g WHERE kip_g.workspace_id = ${wid} AND kip_g.keyword_id = ${kid} AND kip_g.pin_id = ksp_g.pin_id))
            OR EXISTS (SELECT 1 FROM workspace_newborn_pins wnp WHERE wnp.pin_id = REGEXP_REPLACE(COALESCE(cpgs.seed_pin_id, ''), '^seed:', '') AND ${nbSeedWhereSql})
            OR EXISTS (SELECT 1 FROM campaign_tracked_pins ctp WHERE ctp.workspace_id = ${wid} AND ctp.is_active = TRUE AND ctp.pin_id = REGEXP_REPLACE(COALESCE(cpgs.seed_pin_id, ''), '^seed:', '') AND ${ctpMatchSql})
            OR (EXISTS (SELECT 1 FROM keyword_folder_items kfi_g WHERE kfi_g.folder_id = cpgs.folder_id AND kfi_g.workspace_id = ${wid} AND kfi_g.keyword_id = ${kid})
              AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi_go WHERE kfi_go.folder_id = cpgs.folder_id AND kfi_go.workspace_id = ${wid} AND kfi_go.keyword_id <> ${kid}))
          )
        GROUP BY REGEXP_REPLACE(COALESCE(cpgs.seed_pin_id, ''), '^seed:', '')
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
        JOIN candidate_graph_nodes cgn ON REGEXP_REPLACE(COALESCE(cgn.seed_pin_id, ''), '^seed:', '') = kw_seeds.seed_pin_id
        WHERE ${ownsCrawledSeedSql}
        UNION ALL
        SELECT ctp.pin_id, 'related'::text AS surface_name, ctp.added_at AS anchor_ts, ${kid}::int AS kw_id, ${NULL_RANK_COLS_SQL(sql)}
        FROM campaign_tracked_pins ctp
        WHERE ctp.workspace_id = ${wid} AND ctp.is_active = TRUE AND ctp.source_type = 'related'
          AND (${ctpMatchSql} OR (ctp.source_ref <> '' AND REGEXP_REPLACE(COALESCE(ctp.source_ref, ''), '^seed:', '') IN (SELECT seed_pin_id FROM kw_seeds)))
      ) rel_union
    `);
  }

  return finalizeSurfaceUnionSql(sql, parts, eff);
}
