/**
 * Canonical Workspace Crawled Graph Seed Ownership SQL Helpers
 * (`src/modules/workspaces/seed-ownership-sql.mjs`)
 *
 * Pure Layer-3 leaf inside `src/modules/workspaces/` (imports ONLY `../../lib/sql-guards.mjs`
 * and `./settings-helpers.mjs`, 0 upward imports).
 * SSOT for 6-path multi-workspace crawled Related Pins graph ownership across:
 *   1. `keyword_serp_positions` (workspace-owned keywords/folders, excluding `keyword_ignored_pins`)
 *   2. `workspace_newborn_pins` (`stage <> 'discarded'`)
 *   3. `campaign_tracked_pins` (`is_active = TRUE`)
 *   4. `campaign_pin_graph_seeds` (`status = 'crawled'` or crawled `cluster_seeds`)
 *   5. `competitor_seed_pins` (`last_crawled_at IS NOT NULL` or crawled `cluster_seeds`)
 *   6. `workspace_watchlist` (`entity_type = 'pin'`, `last_swept_at IS NOT NULL` or active `is_paused = FALSE` with crawled `cluster_seeds`)
 */

import { assertSafeSqlColumn, assertSafeTableAlias } from '../../lib/sql-guards.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from './settings-helpers.mjs';

export function workspaceOwnsCrawledGraphSeedSql(sql, workspaceId, seedPinExpr = 'cgn.seed_pin_id') {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const col = assertSafeSqlColumn(seedPinExpr);
  const cleanExpr = `REGEXP_REPLACE(COALESCE(${col}, ''), '^seed:', '')`;
  if (typeof sql === 'function' && typeof sql.unsafe === 'function') {
    const c = sql.unsafe(cleanExpr);
    return sql`(
      EXISTS (SELECT 1 FROM campaign_pin_graph_seeds cpgs WHERE cpgs.workspace_id = ${wid} AND cpgs.seed_pin_id IN (${c}, 'seed:' || ${c}) AND cpgs.status = 'crawled')
      OR EXISTS (SELECT 1 FROM competitor_seed_pins csp WHERE csp.workspace_id = ${wid} AND csp.pin_id = ${c} AND csp.last_crawled_at IS NOT NULL)
      OR EXISTS (SELECT 1 FROM workspace_watchlist ww_g WHERE ww_g.workspace_id = ${wid} AND ww_g.entity_type = 'pin' AND ww_g.entity_key = ${c} AND ww_g.last_swept_at IS NOT NULL)
      OR (
        EXISTS (SELECT 1 FROM cluster_seeds cs_g WHERE cs_g.pin_id = ${c} AND cs_g.last_crawled_at IS NOT NULL)
        AND (
          EXISTS (
            SELECT 1 FROM keyword_serp_positions ksp_g
            WHERE ksp_g.workspace_id = ${wid} AND ksp_g.pin_id = ${c}
              AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip_g WHERE kip_g.workspace_id = ${wid} AND kip_g.keyword_id = ksp_g.keyword_id AND kip_g.pin_id = ksp_g.pin_id)
              AND (
                EXISTS (SELECT 1 FROM workspace_keywords wk_g WHERE wk_g.workspace_id = ${wid} AND wk_g.keyword_id = ksp_g.keyword_id)
                OR EXISTS (SELECT 1 FROM keyword_folder_items kfi_g JOIN keyword_folders kf_g ON kf_g.id = kfi_g.folder_id WHERE kfi_g.keyword_id = ksp_g.keyword_id AND kfi_g.workspace_id = ${wid} AND kf_g.workspace_id = ${wid})
              )
          )
          OR EXISTS (SELECT 1 FROM workspace_newborn_pins wnp_g WHERE wnp_g.workspace_id = ${wid} AND wnp_g.pin_id = ${c} AND wnp_g.stage <> 'discarded')
          OR EXISTS (SELECT 1 FROM campaign_tracked_pins ctp_g WHERE ctp_g.workspace_id = ${wid} AND ctp_g.pin_id = ${c} AND ctp_g.is_active = TRUE)
          OR EXISTS (SELECT 1 FROM campaign_pin_graph_seeds cpgs_own WHERE cpgs_own.workspace_id = ${wid} AND cpgs_own.seed_pin_id IN (${c}, 'seed:' || ${c}))
          OR EXISTS (SELECT 1 FROM workspace_watchlist ww_own WHERE ww_own.workspace_id = ${wid} AND ww_own.entity_type = 'pin' AND LOWER(ww_own.entity_key) = LOWER(${c}) AND ww_own.is_paused = FALSE)
          OR EXISTS (SELECT 1 FROM competitor_seed_pins csp_own WHERE csp_own.workspace_id = ${wid} AND csp_own.pin_id = ${c})
        )
      )
    )`;
  }
  const s = [
    `(EXISTS (SELECT 1 FROM campaign_pin_graph_seeds cpgs WHERE cpgs.workspace_id = `,
    ` AND cpgs.seed_pin_id IN (${cleanExpr}, 'seed:' || ${cleanExpr}) AND cpgs.status = 'crawled') OR EXISTS (SELECT 1 FROM competitor_seed_pins csp WHERE csp.workspace_id = `,
    ` AND csp.pin_id = ${cleanExpr} AND csp.last_crawled_at IS NOT NULL) OR EXISTS (SELECT 1 FROM workspace_watchlist ww_g WHERE ww_g.workspace_id = `,
    ` AND ww_g.entity_type = 'pin' AND ww_g.entity_key = ${cleanExpr} AND ww_g.last_swept_at IS NOT NULL) OR (EXISTS (SELECT 1 FROM cluster_seeds cs_g WHERE cs_g.pin_id = ${cleanExpr} AND cs_g.last_crawled_at IS NOT NULL) AND (EXISTS (SELECT 1 FROM keyword_serp_positions ksp_g WHERE ksp_g.workspace_id = `,
    ` AND ksp_g.pin_id = ${cleanExpr} AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip_g WHERE kip_g.workspace_id = `,
    ` AND kip_g.keyword_id = ksp_g.keyword_id AND kip_g.pin_id = ksp_g.pin_id) AND (EXISTS (SELECT 1 FROM workspace_keywords wk_g WHERE wk_g.workspace_id = `,
    ` AND wk_g.keyword_id = ksp_g.keyword_id) OR EXISTS (SELECT 1 FROM keyword_folder_items kfi_g JOIN keyword_folders kf_g ON kf_g.id = kfi_g.folder_id WHERE kfi_g.keyword_id = ksp_g.keyword_id AND kfi_g.workspace_id = `,
    ` AND kf_g.workspace_id = `,
    `))) OR EXISTS (SELECT 1 FROM workspace_newborn_pins wnp_g WHERE wnp_g.workspace_id = `,
    ` AND wnp_g.pin_id = ${cleanExpr} AND wnp_g.stage <> 'discarded') OR EXISTS (SELECT 1 FROM campaign_tracked_pins ctp_g WHERE ctp_g.workspace_id = `,
    ` AND ctp_g.pin_id = ${cleanExpr} AND ctp_g.is_active = TRUE) OR EXISTS (SELECT 1 FROM campaign_pin_graph_seeds cpgs_own WHERE cpgs_own.workspace_id = `,
    ` AND cpgs_own.seed_pin_id IN (${cleanExpr}, 'seed:' || ${cleanExpr})) OR EXISTS (SELECT 1 FROM workspace_watchlist ww_own WHERE ww_own.workspace_id = `,
    ` AND ww_own.entity_type = 'pin' AND LOWER(ww_own.entity_key) = LOWER(${cleanExpr}) AND ww_own.is_paused = FALSE) OR EXISTS (SELECT 1 FROM competitor_seed_pins csp_own WHERE csp_own.workspace_id = `,
    ` AND csp_own.pin_id = ${cleanExpr}))))`
  ];
  const args = [wid, wid, wid, wid, wid, wid, wid, wid, wid, wid, wid, wid, wid];
  return { __sqlFrag: true, strings: s, raw: s, args, toString: () => s.reduce((acc, p, i) => acc + p + (i < args.length ? args[i] : ''), '') };
}

export function workspaceCrawledGraphCandidateLinksSql(sql, workspaceId, cleanPinId, { includeAnchorTs = false } = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const ownsSeedSql = workspaceOwnsCrawledGraphSeedSql(sql, wid, 'cgn.seed_pin_id');
  if (!includeAnchorTs) {
    return sql`
      SELECT 1
      FROM candidate_graph_nodes cgn
      WHERE cgn.candidate_pin_id = ${cleanPinId}
        AND ${ownsSeedSql}
    `;
  }
  return sql`
    SELECT GREATEST(
      COALESCE(cgn.extracted_at, NOW()),
      COALESCE((
        SELECT MIN(own_ts.seed_ts)
        FROM (
          SELECT GREATEST(cpgs_ts.created_at, COALESCE(cpgs_ts.last_crawled_at, cpgs_ts.created_at)) AS seed_ts
          FROM campaign_pin_graph_seeds cpgs_ts
          WHERE cpgs_ts.workspace_id = ${wid}
            AND cpgs_ts.seed_pin_id IN (
              REGEXP_REPLACE(COALESCE(cgn.seed_pin_id, ''), '^seed:', ''),
              'seed:' || REGEXP_REPLACE(COALESCE(cgn.seed_pin_id, ''), '^seed:', '')
            )
          UNION ALL
          SELECT GREATEST(csp_ts.created_at, COALESCE(csp_ts.last_crawled_at, csp_ts.created_at)) AS seed_ts
          FROM competitor_seed_pins csp_ts
          WHERE csp_ts.workspace_id = ${wid} AND csp_ts.pin_id = cgn.seed_pin_id
          UNION ALL
          SELECT GREATEST(ww_ts.created_at, COALESCE(ww_ts.last_swept_at, ww_ts.created_at)) AS seed_ts
          FROM workspace_watchlist ww_ts
          WHERE ww_ts.workspace_id = ${wid} AND ww_ts.entity_type = 'pin' AND LOWER(ww_ts.entity_key) = LOWER(cgn.seed_pin_id)
          UNION ALL
          SELECT ksp_ts.first_seen_at AS seed_ts
          FROM keyword_serp_positions ksp_ts
          WHERE ksp_ts.workspace_id = ${wid} AND ksp_ts.pin_id = cgn.seed_pin_id
            AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip_ts WHERE kip_ts.workspace_id = ${wid} AND kip_ts.keyword_id = ksp_ts.keyword_id AND kip_ts.pin_id = ksp_ts.pin_id)
            AND (
              EXISTS (SELECT 1 FROM workspace_keywords wk_ts WHERE wk_ts.workspace_id = ${wid} AND wk_ts.keyword_id = ksp_ts.keyword_id)
              OR EXISTS (SELECT 1 FROM keyword_folder_items kfi_ts JOIN keyword_folders kf_ts ON kf_ts.id = kfi_ts.folder_id WHERE kfi_ts.keyword_id = ksp_ts.keyword_id AND kfi_ts.workspace_id = ${wid} AND kf_ts.workspace_id = ${wid})
            )
          UNION ALL
          SELECT wnp_ts.first_seen_at AS seed_ts
          FROM workspace_newborn_pins wnp_ts
          WHERE wnp_ts.workspace_id = ${wid} AND wnp_ts.pin_id = cgn.seed_pin_id AND wnp_ts.stage <> 'discarded'
          UNION ALL
          SELECT ctp_ts.added_at AS seed_ts
          FROM campaign_tracked_pins ctp_ts
          WHERE ctp_ts.workspace_id = ${wid} AND ctp_ts.pin_id = cgn.seed_pin_id AND ctp_ts.is_active = TRUE
        ) own_ts
      ), COALESCE(cgn.extracted_at, NOW()))
    )
    FROM candidate_graph_nodes cgn
    WHERE cgn.candidate_pin_id = ${cleanPinId}
      AND ${ownsSeedSql}
  `;
}

export function workspaceCrawledGraphCandidatePinIdsSql(sql, workspaceId, cleanIds) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  return sql`
    SELECT DISTINCT cgn.candidate_pin_id
    FROM candidate_graph_nodes cgn
    WHERE cgn.candidate_pin_id = ANY(${cleanIds}::text[])
      AND ${workspaceOwnsCrawledGraphSeedSql(sql, wid, 'cgn.seed_pin_id')}
  `;
}

export function otherWorkspaceCrawledGraphCandidateLinksSql(sql, excludeWorkspaceId, cleanPinId) {
  const wid = parsePositiveWorkspaceId(excludeWorkspaceId) || DEFAULT_WORKSPACE_ID;
  return sql`
    SELECT cpgs.workspace_id FROM candidate_graph_nodes cgn
    JOIN campaign_pin_graph_seeds cpgs ON cpgs.seed_pin_id = cgn.seed_pin_id OR cpgs.seed_pin_id IN (REGEXP_REPLACE(COALESCE(cgn.seed_pin_id, ''), '^seed:', ''), 'seed:' || REGEXP_REPLACE(COALESCE(cgn.seed_pin_id, ''), '^seed:', ''))
    WHERE cgn.candidate_pin_id = ${cleanPinId} AND cpgs.workspace_id <> ${wid} AND cpgs.status = 'crawled'
    UNION
    SELECT csp.workspace_id FROM candidate_graph_nodes cgn_c
    JOIN competitor_seed_pins csp ON csp.pin_id = cgn_c.seed_pin_id
    WHERE cgn_c.candidate_pin_id = ${cleanPinId} AND csp.workspace_id <> ${wid} AND csp.last_crawled_at IS NOT NULL
    UNION
    SELECT ww_g.workspace_id FROM candidate_graph_nodes cgn_w
    JOIN workspace_watchlist ww_g ON LOWER(ww_g.entity_key) = LOWER(cgn_w.seed_pin_id)
    WHERE cgn_w.candidate_pin_id = ${cleanPinId} AND ww_g.workspace_id <> ${wid} AND ww_g.entity_type = 'pin' AND ww_g.last_swept_at IS NOT NULL
    UNION
    SELECT cpgs_cs.workspace_id FROM candidate_graph_nodes cgn_cs1
    JOIN cluster_seeds cs_1 ON cs_1.pin_id = REGEXP_REPLACE(COALESCE(cgn_cs1.seed_pin_id, ''), '^seed:', '') AND cs_1.last_crawled_at IS NOT NULL
    JOIN campaign_pin_graph_seeds cpgs_cs
      ON cpgs_cs.seed_pin_id IN (
        REGEXP_REPLACE(COALESCE(cgn_cs1.seed_pin_id, ''), '^seed:', ''),
        'seed:' || REGEXP_REPLACE(COALESCE(cgn_cs1.seed_pin_id, ''), '^seed:', '')
      )
    WHERE cgn_cs1.candidate_pin_id = ${cleanPinId} AND cpgs_cs.workspace_id <> ${wid}
    UNION
    SELECT csp_cs.workspace_id FROM candidate_graph_nodes cgn_cs2
    JOIN cluster_seeds cs_2 ON cs_2.pin_id = cgn_cs2.seed_pin_id AND cs_2.last_crawled_at IS NOT NULL
    JOIN competitor_seed_pins csp_cs ON csp_cs.pin_id = cgn_cs2.seed_pin_id
    WHERE cgn_cs2.candidate_pin_id = ${cleanPinId} AND csp_cs.workspace_id <> ${wid}
    UNION
    SELECT ww_cs.workspace_id FROM candidate_graph_nodes cgn_cs3
    JOIN cluster_seeds cs_3 ON cs_3.pin_id = cgn_cs3.seed_pin_id AND cs_3.last_crawled_at IS NOT NULL
    JOIN workspace_watchlist ww_cs ON ww_cs.entity_type = 'pin' AND LOWER(ww_cs.entity_key) = LOWER(cgn_cs3.seed_pin_id)
    WHERE cgn_cs3.candidate_pin_id = ${cleanPinId} AND ww_cs.workspace_id <> ${wid}
    UNION
    SELECT ksp_cs.workspace_id FROM candidate_graph_nodes cgn_cs4
    JOIN cluster_seeds cs_4 ON cs_4.pin_id = cgn_cs4.seed_pin_id AND cs_4.last_crawled_at IS NOT NULL
    JOIN keyword_serp_positions ksp_cs ON ksp_cs.pin_id = cgn_cs4.seed_pin_id
    WHERE cgn_cs4.candidate_pin_id = ${cleanPinId} AND ksp_cs.workspace_id <> ${wid}
      AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip_cs WHERE kip_cs.workspace_id = ksp_cs.workspace_id AND kip_cs.keyword_id = ksp_cs.keyword_id AND kip_cs.pin_id = ksp_cs.pin_id)
      AND (
        EXISTS (SELECT 1 FROM workspace_keywords wk_cs WHERE wk_cs.workspace_id = ksp_cs.workspace_id AND wk_cs.keyword_id = ksp_cs.keyword_id)
        OR EXISTS (SELECT 1 FROM keyword_folder_items kfi_cs JOIN keyword_folders kf_cs ON kf_cs.id = kfi_cs.folder_id WHERE kfi_cs.keyword_id = ksp_cs.keyword_id AND kfi_cs.workspace_id = ksp_cs.workspace_id AND kf_cs.workspace_id = ksp_cs.workspace_id)
      )
    UNION
    SELECT wnp_cs.workspace_id FROM candidate_graph_nodes cgn_cs5
    JOIN cluster_seeds cs_5 ON cs_5.pin_id = cgn_cs5.seed_pin_id AND cs_5.last_crawled_at IS NOT NULL
    JOIN workspace_newborn_pins wnp_cs ON wnp_cs.pin_id = cgn_cs5.seed_pin_id AND wnp_cs.stage <> 'discarded'
    WHERE cgn_cs5.candidate_pin_id = ${cleanPinId} AND wnp_cs.workspace_id <> ${wid}
    UNION
    SELECT ctp_cs.workspace_id FROM candidate_graph_nodes cgn_cs6
    JOIN cluster_seeds cs_6 ON cs_6.pin_id = cgn_cs6.seed_pin_id AND cs_6.last_crawled_at IS NOT NULL
    JOIN campaign_tracked_pins ctp_cs ON ctp_cs.pin_id = cgn_cs6.seed_pin_id
    WHERE cgn_cs6.candidate_pin_id = ${cleanPinId} AND ctp_cs.workspace_id <> ${wid}
  `;
}

export function clusterSeedHasAnyOwnerSql(sql, csAlias = 'cs', pinCol = 'pin_id') {
  const a = assertSafeTableAlias(csAlias);
  const col = assertSafeSqlColumn(`${a}.${assertSafeTableAlias(pinCol)}`);
  const raw = `(EXISTS (SELECT 1 FROM campaign_pin_graph_seeds cpgs WHERE cpgs.seed_pin_id IN (${col}, 'seed:' || ${col}))
    OR EXISTS (SELECT 1 FROM campaign_tracked_pins ctp WHERE ctp.pin_id = ${col} AND ctp.is_active = TRUE)
    OR EXISTS (SELECT 1 FROM keyword_serp_positions ksp WHERE ksp.pin_id = ${col}
      AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
      AND (EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = ksp.workspace_id AND wk.keyword_id = ksp.keyword_id)
        OR EXISTS (SELECT 1 FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id WHERE kfi.keyword_id = ksp.keyword_id AND kfi.workspace_id = ksp.workspace_id AND kf.workspace_id = ksp.workspace_id)))
    OR EXISTS (SELECT 1 FROM workspace_newborn_pins wnp WHERE wnp.pin_id = ${col} AND wnp.stage <> 'discarded')
    OR EXISTS (SELECT 1 FROM competitor_seed_pins csp WHERE csp.pin_id = ${col})
    OR EXISTS (SELECT 1 FROM workspace_watchlist ww WHERE ww.entity_type = 'pin' AND ww.entity_key = ${col} AND ww.last_swept_at IS NOT NULL)
    OR EXISTS (SELECT 1 FROM workspace_watchlist ww_a WHERE ww_a.entity_type = 'pin' AND LOWER(ww_a.entity_key) = LOWER(${col}) AND (ww_a.is_paused = FALSE OR ww_a.last_swept_at IS NOT NULL)))`;
  return (typeof sql === 'function' && typeof sql.unsafe === 'function')
    ? sql.unsafe(raw)
    : { __sqlFrag: true, strings: [raw], raw: [raw], args: [], toString: () => raw };
}

/**
 * Emits a SQL CTE unifying explicit manual `campaign_pin_graph_seeds` rows with automatic
 * crawled `cluster_seeds` rows linked to pins in `foldersCteName`, normalizing any leading
 * `seed:` prefix and auto-upgrading manual status to `'crawled'` when `cluster_seeds.last_crawled_at` exists.
 * Columns: `(folder_id, seed_pin_id, is_manual, seed_origin, source_type, status, last_crawled_at, created_at)`.
 */
export function buildCampaignUnifiedSeedsCteSql(
  sql,
  workspaceId,
  { foldersCteName = 'scoped_folders', cteName = 'campaign_unified_seeds' } = {}
) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const fCte = assertSafeTableAlias(foldersCteName);
  const outCte = assertSafeTableAlias(cteName);
  const rawRef = (name) => (typeof sql?.unsafe === 'function'
    ? sql.unsafe(name)
    : { __sqlFrag: true, strings: [name], raw: [name], args: [], toString: () => name });

  return sql`
    ${rawRef(outCte)} AS (
      WITH _crawled_cs AS MATERIALIZED (
        SELECT
          REGEXP_REPLACE(COALESCE(cs.pin_id, ''), '^seed:', '', 'i') AS norm_pin_id,
          MAX(cs.last_crawled_at) AS last_crawled_at,
          MIN(cs.created_at) AS created_at
        FROM cluster_seeds cs
        WHERE cs.last_crawled_at IS NOT NULL
        GROUP BY REGEXP_REPLACE(COALESCE(cs.pin_id, ''), '^seed:', '', 'i')
      ),
      _manual_seeds AS (
        SELECT
          s.folder_id,
          REGEXP_REPLACE(COALESCE(s.seed_pin_id, ''), '^seed:', '', 'i') AS seed_pin_id,
          TRUE AS is_manual,
          'manual'::text AS seed_origin,
          s.source_type,
          CASE
            WHEN s.status = 'crawled' OR ccs.last_crawled_at IS NOT NULL THEN 'crawled'
            ELSE s.status
          END AS status,
          COALESCE(
            GREATEST(s.last_crawled_at, ccs.last_crawled_at),
            s.last_crawled_at,
            ccs.last_crawled_at
          ) AS last_crawled_at,
          s.created_at
        FROM campaign_pin_graph_seeds s
        JOIN ${rawRef(fCte)} sf ON sf.id = s.folder_id
        LEFT JOIN _crawled_cs ccs
          ON ccs.norm_pin_id = REGEXP_REPLACE(COALESCE(s.seed_pin_id, ''), '^seed:', '', 'i')
        WHERE s.workspace_id = ${wid}
      ),
      _auto_seeds AS (
        SELECT
          linked.folder_id,
          ccs.norm_pin_id AS seed_pin_id,
          FALSE AS is_manual,
          'automatic'::text AS seed_origin,
          'auto'::text AS source_type,
          'crawled'::text AS status,
          ccs.last_crawled_at,
          ccs.created_at
        FROM _crawled_cs ccs
        JOIN (
          SELECT kfi.folder_id, ksp.pin_id
          FROM keyword_folder_items kfi
          JOIN ${rawRef(fCte)} sf ON sf.id = kfi.folder_id
          JOIN keyword_serp_positions ksp
            ON ksp.workspace_id = ${wid}
           AND ksp.keyword_id = kfi.keyword_id
          WHERE kfi.workspace_id = ${wid}
            AND ((ksp.is_displaced = FALSE AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1)) OR ksp.is_displaced = TRUE)
            AND NOT EXISTS (
              SELECT 1 FROM keyword_ignored_pins kip
              WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
            )
          UNION
          SELECT ct.folder_id, ct.pin_id
          FROM campaign_tracked_pins ct
          JOIN ${rawRef(fCte)} sf ON sf.id = ct.folder_id
          WHERE ct.workspace_id = ${wid} AND ct.is_active = TRUE
          UNION
          SELECT wnp.folder_id, wnp.pin_id
          FROM workspace_newborn_pins wnp
          JOIN ${rawRef(fCte)} sf ON sf.id = wnp.folder_id
          WHERE wnp.workspace_id = ${wid}
            AND wnp.folder_id IS NOT NULL
            AND COALESCE(wnp.stage, '') <> 'discarded'
            AND NOT COALESCE(
              jsonb_typeof(wnp.metadata) = 'object'
              AND jsonb_typeof(wnp.metadata->'dismissed_folder_ids') = 'array'
              AND ((wnp.metadata->'dismissed_folder_ids') @> jsonb_build_array(sf.id) OR (wnp.metadata->'dismissed_folder_ids') @> jsonb_build_array(sf.id::text)),
              FALSE
            )
          UNION
          SELECT kfi.folder_id, wnp.pin_id
          FROM workspace_newborn_pins wnp
          JOIN keyword_folder_items kfi ON kfi.workspace_id = wnp.workspace_id
          JOIN ${rawRef(fCte)} sf ON sf.id = kfi.folder_id
          JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
          WHERE wnp.workspace_id = ${wid}
            AND wnp.folder_id IS NULL
            AND COALESCE(wnp.stage, '') <> 'discarded'
            AND NOT COALESCE(
              jsonb_typeof(wnp.metadata) = 'object'
              AND jsonb_typeof(wnp.metadata->'dismissed_folder_ids') = 'array'
              AND ((wnp.metadata->'dismissed_folder_ids') @> jsonb_build_array(sf.id) OR (wnp.metadata->'dismissed_folder_ids') @> jsonb_build_array(sf.id::text)),
              FALSE
            )
            AND (
              (wnp.source_keyword_id IS NOT NULL AND wnp.source_keyword_id = kfi.keyword_id)
              OR (wnp.seed_query IS NOT NULL AND LOWER(BTRIM(wnp.seed_query)) = LOWER(BTRIM(tk.keyword)))
              OR (wnp.metadata ? 'root_seed_query' AND LOWER(BTRIM(COALESCE(wnp.metadata->>'root_seed_query', ''))) = LOWER(BTRIM(tk.keyword)))
            )
        ) linked ON linked.pin_id = ccs.norm_pin_id
      )
      SELECT DISTINCT ON (u.folder_id, u.seed_pin_id)
        u.folder_id,
        u.seed_pin_id,
        u.is_manual,
        u.seed_origin,
        u.source_type,
        u.status,
        u.last_crawled_at,
        u.created_at
      FROM (
        SELECT * FROM _manual_seeds
        UNION ALL
        SELECT * FROM _auto_seeds
      ) u
      WHERE u.seed_pin_id <> ''
      ORDER BY u.folder_id, u.seed_pin_id, u.is_manual DESC, u.last_crawled_at DESC NULLS LAST, u.created_at DESC NULLS LAST
    )
  `;
}

/**
 * Emits a SQL CTE `(folder_id, pin_graph_seeds_count)` computing the exact deduplicated count
 * matching `buildCampaignUnifiedSeedsCteSql` 1:1.
 */
export function buildCampaignUnifiedSeedCountsCteSql(
  sql,
  workspaceId,
  { foldersCteName = 'scoped_folders', cteName = 'pin_graph_seed_counts' } = {}
) {
  const outCte = assertSafeTableAlias(cteName);
  const rawEntriesCte = `${outCte}_entries`;
  const entriesSql = buildCampaignUnifiedSeedsCteSql(sql, workspaceId, {
    foldersCteName,
    cteName: rawEntriesCte
  });
  const rawRef = (name) => (typeof sql?.unsafe === 'function'
    ? sql.unsafe(name)
    : { __sqlFrag: true, strings: [name], raw: [name], args: [], toString: () => name });

  return sql`
    ${entriesSql},
    ${rawRef(outCte)} AS (
      SELECT
        folder_id,
        COUNT(*)::int AS pin_graph_seeds_count
      FROM ${rawRef(rawEntriesCte)}
      GROUP BY folder_id
    )
  `;
}
