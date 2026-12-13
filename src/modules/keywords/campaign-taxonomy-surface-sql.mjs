/**
 * src/modules/keywords/campaign-taxonomy-surface-sql.mjs
 *
 * Topic-Pure 5-Surface Campaign Taxonomy Pin Union SQL Builder (`< 120 LOC`, 0 SCCs).
 * Canonical Surfaces: `all | active_serp | displaced_vault | newborn | related`.
 *
 * Completely purges Competitor Creators, Promoted Ads, and Personal Watchlist pins.
 * Emits raw SERP positions as `active_serp` or `displaced_vault` so the outer CTE can
 * deterministically route confirmed 404/410 tombstoned search pins out of `active_serp`
 * and into `displaced_vault` even if `ksp.is_displaced` has not flipped yet.
 */

import { buildFolderNewbornOwnershipSql } from '../newborn/provenance-sql-helpers.mjs';
import { normalizeTaxonomySurfaceParam } from './taxonomy-sql-shared.mjs';

export function buildSurfacePinsUnionSql(sql, { fid, wid, surface = 'all', includeRelated = true }) {
  const norm = normalizeTaxonomySurfaceParam(surface);
  const eff = norm.valid ? norm.surface : 'all';
  const allowRelated = includeRelated !== false;
  const kwByQuerySql = (expr) => sql`(SELECT kfi_q.keyword_id FROM keyword_folder_items kfi_q JOIN tracked_keywords tk_q ON tk_q.id = kfi_q.keyword_id WHERE kfi_q.folder_id = ${fid} AND kfi_q.workspace_id = ${wid} AND ${expr} IS NOT NULL AND LOWER(BTRIM(tk_q.keyword)) = LOWER(BTRIM(${expr})) LIMIT 1)`;
  const parts = [];

  if (eff === 'all' || eff === 'active_serp' || eff === 'displaced_vault') {
    const serpCondSql = eff === 'active_serp'
      ? sql`(ksp.is_displaced = FALSE AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1))`
      : sql`(ksp.is_displaced = TRUE OR ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1)`;
    parts.push(sql`
      SELECT ksp.pin_id,
             CASE
               WHEN ksp.is_displaced = FALSE AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1) THEN 'active_serp'::text
               ELSE 'displaced_vault'::text
             END AS surface_name,
             ksp.first_seen_at AS anchor_ts,
             kfi.keyword_id AS kw_id,
             CASE WHEN ksp.is_displaced = FALSE THEN NULLIF(ksp.rank_position, 0) ELSE NULL::int END AS active_rank_position,
             CASE WHEN ksp.is_displaced = FALSE THEN NULLIF(ksp.guest_rank_position, 0) ELSE NULL::int END AS active_guest_rank_position,
             COALESCE(NULLIF(ksp.last_known_rank, 0), NULLIF(ksp.last_known_guest_rank, 0), NULLIF(ksp.rank_position, 0), NULLIF(ksp.guest_rank_position, 0)) AS displaced_rank
      FROM keyword_folder_items kfi
      JOIN keyword_serp_positions ksp ON ksp.workspace_id = ${wid} AND ksp.keyword_id = kfi.keyword_id
      WHERE kfi.folder_id = ${fid} AND kfi.workspace_id = ${wid}
        AND ${serpCondSql}
        AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
    `);
  }

  if (eff === 'all' || eff === 'newborn') {
    const nbOwnSql = buildFolderNewbornOwnershipSql(sql, wid, fid);
    parts.push(sql`
      SELECT wnp.pin_id, 'newborn'::text AS surface_name, wnp.first_seen_at AS anchor_ts,
             COALESCE(wnp.source_keyword_id, ${kwByQuerySql(sql`wnp.seed_query`)}) AS kw_id,
             NULL::int AS active_rank_position, NULL::int AS active_guest_rank_position, NULL::int AS displaced_rank
      FROM workspace_newborn_pins wnp
      WHERE wnp.workspace_id = ${wid} AND COALESCE(wnp.stage, '') <> 'discarded' AND ${nbOwnSql}
    `);
    parts.push(sql`
      SELECT ctp.pin_id, 'newborn'::text AS surface_name, ctp.added_at AS anchor_ts, ${kwByQuerySql(sql`ctp.seed_query`)} AS kw_id,
             NULL::int AS active_rank_position, NULL::int AS active_guest_rank_position, NULL::int AS displaced_rank
      FROM campaign_tracked_pins ctp
      WHERE ctp.folder_id = ${fid} AND ctp.workspace_id = ${wid} AND ctp.is_active = TRUE AND ctp.source_type = 'newborn'
    `);
  }

  if (allowRelated && (eff === 'all' || eff === 'related')) {
    const nbOwnRelSql = buildFolderNewbornOwnershipSql(sql, wid, fid);
    parts.push(sql`
      SELECT cgn.candidate_pin_id AS pin_id, 'related'::text AS surface_name,
             GREATEST(cpgs.created_at, COALESCE(cpgs.last_crawled_at, cpgs.created_at), COALESCE(cgn.extracted_at, cpgs.created_at)) AS anchor_ts,
             seed_kw.kw_id, NULL::int AS active_rank_position, NULL::int AS active_guest_rank_position, NULL::int AS displaced_rank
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
             camp_seeds.kw_id, NULL::int AS active_rank_position, NULL::int AS active_guest_rank_position, NULL::int AS displaced_rank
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
             NULL::int AS active_rank_position, NULL::int AS active_guest_rank_position, NULL::int AS displaced_rank
      FROM campaign_tracked_pins ctp
      WHERE ctp.folder_id = ${fid} AND ctp.workspace_id = ${wid} AND ctp.is_active = TRUE AND ctp.source_type = 'related'
    `);
  }

  if (parts.length === 0) {
    return sql`SELECT NULL::varchar(64) AS pin_id, ${eff}::text AS surface_name, NULL::timestamptz AS anchor_ts, NULL::int AS kw_id, NULL::int AS active_rank_position, NULL::int AS active_guest_rank_position, NULL::int AS displaced_rank WHERE FALSE`;
  }
  return parts.reduce((acc, part) => (acc ? sql`${acc} UNION ALL ${part}` : part), null);
}
