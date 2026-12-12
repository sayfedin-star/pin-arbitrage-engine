/**
 * src/modules/keywords/keyword-taxonomy-surface-sql.mjs
 *
 * Keyword Studio 6-Surface Pin-Universe Union SQL Builder (`< 180 LOC`, 0 SCCs)
 * extracted from `keyword-taxonomy-sql.mjs`.
 *
 * Enforces:
 * - `fci.tracking_mode = 'full_sweep'` on `creators` surface (`S8-2`: zero `metrics_only` board leak)
 * - Strict workspace & `include_related` isolation across all 6 surfaces
 */

import { workspaceOwnsCrawledGraphSeedSql } from '../workspaces/seed-ownership-sql.mjs';
import { buildNewbornRunProvenanceExistsSql } from '../newborn/provenance-sql-helpers.mjs';
import { normalizeTaxonomySurfaceParam } from './taxonomy-sql-shared.mjs';

function buildKeywordNewbornWhereSql(sql, { wid, kid, lowerKeyword, linkedQueries = [] }) {
  const cleanKw = String(lowerKeyword || '').trim().toLowerCase();
  const cleanQueries = Array.from(new Set([
    ...(cleanKw ? [cleanKw] : []),
    ...(Array.isArray(linkedQueries) ? linkedQueries : []).map((q) => String(q || '').trim().toLowerCase()).filter(Boolean)
  ])).slice(0, 250);
  if (cleanQueries.length === 0) return sql`wnp.workspace_id = ${wid} AND wnp.stage <> 'discarded' AND wnp.source_keyword_id = ${kid}`;
  const runProvSql = buildNewbornRunProvenanceExistsSql(sql, wid, { lowerKeywordSql: sql`${cleanKw || cleanQueries[0]}`, keywordIdSql: sql`${kid}`, useRunAliases: true });
  return sql`wnp.workspace_id = ${wid} AND wnp.stage <> 'discarded' AND ((wnp.source_keyword_id IS NOT NULL AND wnp.source_keyword_id = ${kid}) OR (wnp.seed_query IS NOT NULL AND LOWER(BTRIM(wnp.seed_query)) = ANY(${cleanQueries}::text[])) OR (wnp.metadata ? 'root_seed_query' AND LOWER(BTRIM(COALESCE(wnp.metadata->>'root_seed_query', ''))) = ANY(${cleanQueries}::text[])) OR (wnp.crossover_blueprint ? 'primary_keyword' AND LOWER(BTRIM(COALESCE(wnp.crossover_blueprint->>'primary_keyword', ''))) = ANY(${cleanQueries}::text[])) OR ${runProvSql})`;
}

function buildCtpKeywordMatchSql(sql, { wid, kid, cleanKw, linkedQueries = [] }) {
  const singleKwFolderSql = sql`(
    EXISTS (SELECT 1 FROM keyword_folder_items kfi_sk WHERE kfi_sk.folder_id = ctp.folder_id AND kfi_sk.workspace_id = ${wid} AND kfi_sk.keyword_id = ${kid})
    AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi_oth WHERE kfi_oth.folder_id = ctp.folder_id AND kfi_oth.workspace_id = ${wid} AND kfi_oth.keyword_id <> ${kid})
  )`;
  const cleanQueries = Array.from(new Set([
    ...(cleanKw ? [cleanKw] : []),
    ...(Array.isArray(linkedQueries) ? linkedQueries : []).map((q) => String(q || '').trim().toLowerCase()).filter(Boolean)
  ])).slice(0, 250);
  if (cleanQueries.length === 0) return singleKwFolderSql;
  return sql`(LOWER(BTRIM(COALESCE(ctp.seed_query, ''))) = ANY(${cleanQueries}::text[]) OR ${singleKwFolderSql})`;
}

export function buildKeywordSurfacePinsUnionSql(sql, { kid, wid, lowerKeyword, linkedQueries = [], surface = 'all', includeRelated = true }) {
  const norm = normalizeTaxonomySurfaceParam(surface);
  const eff = norm.valid ? norm.surface : 'all';
  const allowRelated = includeRelated !== false;
  const cleanKw = String(lowerKeyword || '').trim().toLowerCase();
  const ctpMatchSql = buildCtpKeywordMatchSql(sql, { wid, kid, cleanKw, linkedQueries });
  const parts = [];

  if (eff === 'all' || eff === 'organic_serp') {
    parts.push(sql`
      SELECT ksp.pin_id, 'organic_serp'::text AS surface_name, ksp.first_seen_at AS anchor_ts,
             CASE WHEN ksp.is_displaced = FALSE THEN NULLIF(ksp.rank_position, 0) ELSE NULL::int END AS active_rank_position,
             CASE WHEN ksp.is_displaced = FALSE THEN NULLIF(ksp.guest_rank_position, 0) ELSE NULL::int END AS active_guest_rank_position,
             CASE WHEN ksp.is_displaced = TRUE THEN COALESCE(NULLIF(ksp.last_known_rank, 0), NULLIF(ksp.last_known_guest_rank, 0)) ELSE NULL::int END AS displaced_rank
      FROM keyword_serp_positions ksp
      WHERE ksp.workspace_id = ${wid} AND ksp.keyword_id = ${kid}
        AND (ksp.is_displaced = TRUE OR ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1)
        AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ${kid} AND kip.pin_id = ksp.pin_id)
    `);
  }

  if (eff === 'all' || eff === 'newborn') {
    const nbWhereSql = buildKeywordNewbornWhereSql(sql, { wid, kid, lowerKeyword, linkedQueries });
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

  if (allowRelated && (eff === 'all' || eff === 'related')) {
    const nbSeedWhereSql = buildKeywordNewbornWhereSql(sql, { wid, kid, lowerKeyword, linkedQueries });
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
               NULL::int AS active_rank_position, NULL::int AS active_guest_rank_position, NULL::int AS displaced_rank
        FROM kw_seeds
        JOIN candidate_graph_nodes cgn ON REGEXP_REPLACE(COALESCE(cgn.seed_pin_id, ''), '^seed:', '') = kw_seeds.seed_pin_id
        WHERE ${ownsCrawledSeedSql}
        UNION ALL
        SELECT ctp.pin_id, 'related'::text AS surface_name, ctp.added_at AS anchor_ts,
               NULL::int AS active_rank_position, NULL::int AS active_guest_rank_position, NULL::int AS displaced_rank
        FROM campaign_tracked_pins ctp
        WHERE ctp.workspace_id = ${wid} AND ctp.is_active = TRUE AND ctp.source_type = 'related'
          AND (${ctpMatchSql} OR (ctp.source_ref <> '' AND REGEXP_REPLACE(COALESCE(ctp.source_ref, ''), '^seed:', '') IN (SELECT seed_pin_id FROM kw_seeds)))
      ) rel_union
    `);
  }

  if (eff === 'all' || eff === 'creators') {
    parts.push(sql`
      SELECT cbp.pin_id, 'creators'::text AS surface_name,
             GREATEST(fci.added_at, COALESCE(cbp.discovered_at, fci.added_at)) AS anchor_ts,
             NULL::int AS active_rank_position, NULL::int AS active_guest_rank_position, NULL::int AS displaced_rank
      FROM keyword_folder_items kfi
      JOIN folder_competitor_items fci
        ON fci.folder_id = kfi.folder_id AND fci.workspace_id = ${wid} AND fci.is_active = TRUE
       AND LOWER(COALESCE(fci.tracking_mode, '')) = 'full_sweep'
      JOIN competitor_board_pins cbp ON cbp.competitor_id = fci.competitor_id
      WHERE kfi.workspace_id = ${wid} AND kfi.keyword_id = ${kid}
    `);
    parts.push(sql`
      SELECT wctp.pin_id, 'creators'::text AS surface_name, wctp.enrolled_at AS anchor_ts,
             NULL::int AS active_rank_position, NULL::int AS active_guest_rank_position, NULL::int AS displaced_rank
      FROM workspace_creator_tracked_pins wctp
      WHERE wctp.workspace_id = ${wid} AND wctp.is_active = TRUE
        AND wctp.source_folder_id IN (
          SELECT kfi2.folder_id FROM keyword_folder_items kfi2 WHERE kfi2.workspace_id = ${wid} AND kfi2.keyword_id = ${kid}
        )
    `);
  }

  if (eff === 'all' || eff === 'promoted_ads') {
    parts.push(sql`
      SELECT kspp.pin_id, 'promoted_ads'::text AS surface_name, kspp.first_seen_at AS anchor_ts,
             NULL::int AS active_rank_position, NULL::int AS active_guest_rank_position, NULL::int AS displaced_rank
      FROM keyword_serp_promoted_pins kspp
      WHERE kspp.workspace_id = ${wid} AND kspp.keyword_id = ${kid} AND kspp.pin_id IS NOT NULL
    `);
  }

  if (parts.length === 0) {
    return sql`SELECT NULL::varchar(64) AS pin_id, ${eff}::text AS surface_name, NULL::timestamptz AS anchor_ts, NULL::int AS active_rank_position, NULL::int AS active_guest_rank_position, NULL::int AS displaced_rank WHERE FALSE`;
  }
  return parts.reduce((acc, part) => (acc ? sql`${acc} UNION ALL ${part}` : part), null);
}
