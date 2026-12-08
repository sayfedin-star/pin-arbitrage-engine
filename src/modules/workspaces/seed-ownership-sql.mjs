/**
 * Canonical Workspace Crawled Graph Seed Ownership SQL Helpers
 * (`src/modules/workspaces/seed-ownership-sql.mjs`)
 *
 * Pure Layer-3 leaf inside `src/modules/workspaces/` (imports ONLY `../../lib/sql-guards.mjs`
 * and `./settings-helpers.mjs`, 0 upward imports, < 120 LOC).
 * SSOT for multi-workspace crawled Related Pins graph ownership across:
 *   1. `campaign_pin_graph_seeds` (`status = 'crawled'`)
 *   2. `competitor_seed_pins` (`last_crawled_at IS NOT NULL`)
 *   3. `workspace_watchlist` (`entity_type = 'pin' AND last_swept_at IS NOT NULL`)
 */

import { assertSafeSqlColumn, assertSafeTableAlias } from '../../lib/sql-guards.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from './settings-helpers.mjs';

const rawCol = (sql, expr) => (typeof sql === 'function' && typeof sql.unsafe === 'function' ? sql.unsafe(expr) : expr);

export function workspaceOwnsCrawledGraphSeedSql(sql, workspaceId, seedPinExpr = 'cgn.seed_pin_id') {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const col = assertSafeSqlColumn(seedPinExpr);
  if (typeof sql === 'function' && typeof sql.unsafe === 'function') {
    const c = sql.unsafe(col);
    return sql`(
      EXISTS (SELECT 1 FROM campaign_pin_graph_seeds cpgs WHERE cpgs.workspace_id = ${wid} AND cpgs.seed_pin_id = ${c} AND cpgs.status = 'crawled')
      OR EXISTS (SELECT 1 FROM competitor_seed_pins csp WHERE csp.workspace_id = ${wid} AND csp.pin_id = ${c} AND csp.last_crawled_at IS NOT NULL)
      OR EXISTS (SELECT 1 FROM workspace_watchlist ww_g WHERE ww_g.workspace_id = ${wid} AND ww_g.entity_type = 'pin' AND ww_g.entity_key = ${c} AND ww_g.last_swept_at IS NOT NULL)
    )`;
  }
  const s = [
    `(EXISTS (SELECT 1 FROM campaign_pin_graph_seeds cpgs WHERE cpgs.workspace_id = `,
    ` AND cpgs.seed_pin_id = ${col} AND cpgs.status = 'crawled') OR EXISTS (SELECT 1 FROM competitor_seed_pins csp WHERE csp.workspace_id = `,
    ` AND csp.pin_id = ${col} AND csp.last_crawled_at IS NOT NULL) OR EXISTS (SELECT 1 FROM workspace_watchlist ww_g WHERE ww_g.workspace_id = `,
    ` AND ww_g.entity_type = 'pin' AND ww_g.entity_key = ${col} AND ww_g.last_swept_at IS NOT NULL))`
  ];
  return { __sqlFrag: true, strings: s, raw: s, args: [wid, wid, wid], toString: () => `${s[0]}${wid}${s[1]}${wid}${s[2]}${wid}${s[3]}` };
}

export function workspaceCrawledGraphCandidateLinksSql(sql, workspaceId, cleanPinId, { includeAnchorTs = false } = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const sel = (expr) => rawCol(sql, includeAnchorTs ? expr : '1');
  return sql`
    SELECT ${sel('GREATEST(cpgs.created_at, COALESCE(cpgs.last_crawled_at, cpgs.created_at), COALESCE(cgn.extracted_at, cpgs.created_at))')}
    FROM candidate_graph_nodes cgn
    JOIN campaign_pin_graph_seeds cpgs ON cpgs.seed_pin_id = cgn.seed_pin_id
    WHERE cpgs.workspace_id = ${wid} AND cgn.candidate_pin_id = ${cleanPinId} AND cpgs.status = 'crawled'
    UNION ALL
    SELECT ${sel('GREATEST(csp.created_at, csp.last_crawled_at, COALESCE(cgn_c.extracted_at, csp.last_crawled_at))')}
    FROM candidate_graph_nodes cgn_c
    JOIN competitor_seed_pins csp ON csp.pin_id = cgn_c.seed_pin_id
    WHERE csp.workspace_id = ${wid} AND cgn_c.candidate_pin_id = ${cleanPinId} AND csp.last_crawled_at IS NOT NULL
    UNION ALL
    SELECT ${sel('GREATEST(ww_g.created_at, ww_g.last_swept_at, COALESCE(cgn_w.extracted_at, ww_g.last_swept_at))')}
    FROM candidate_graph_nodes cgn_w
    JOIN workspace_watchlist ww_g ON ww_g.entity_key = cgn_w.seed_pin_id
    WHERE ww_g.workspace_id = ${wid} AND ww_g.entity_type = 'pin' AND ww_g.last_swept_at IS NOT NULL AND cgn_w.candidate_pin_id = ${cleanPinId}
  `;
}

export function workspaceCrawledGraphCandidatePinIdsSql(sql, workspaceId, cleanIds) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  return sql`
    SELECT cgn.candidate_pin_id FROM candidate_graph_nodes cgn
    JOIN campaign_pin_graph_seeds cpgs ON cpgs.seed_pin_id = cgn.seed_pin_id
    WHERE cpgs.workspace_id = ${wid} AND cgn.candidate_pin_id = ANY(${cleanIds}::text[]) AND cpgs.status = 'crawled'
    UNION
    SELECT cgn_c.candidate_pin_id FROM candidate_graph_nodes cgn_c
    JOIN competitor_seed_pins csp ON csp.pin_id = cgn_c.seed_pin_id
    WHERE csp.workspace_id = ${wid} AND cgn_c.candidate_pin_id = ANY(${cleanIds}::text[]) AND csp.last_crawled_at IS NOT NULL
    UNION
    SELECT cgn_w.candidate_pin_id FROM candidate_graph_nodes cgn_w
    JOIN workspace_watchlist ww_g ON ww_g.entity_key = cgn_w.seed_pin_id
    WHERE ww_g.workspace_id = ${wid} AND ww_g.entity_type = 'pin' AND ww_g.last_swept_at IS NOT NULL AND cgn_w.candidate_pin_id = ANY(${cleanIds}::text[])
  `;
}

export function otherWorkspaceCrawledGraphCandidateLinksSql(sql, excludeWorkspaceId, cleanPinId) {
  const wid = parsePositiveWorkspaceId(excludeWorkspaceId) || DEFAULT_WORKSPACE_ID;
  return sql`
    SELECT cpgs.workspace_id FROM candidate_graph_nodes cgn
    JOIN campaign_pin_graph_seeds cpgs ON cpgs.seed_pin_id = cgn.seed_pin_id
    WHERE cgn.candidate_pin_id = ${cleanPinId} AND cpgs.workspace_id <> ${wid} AND cpgs.status = 'crawled'
    UNION
    SELECT csp.workspace_id FROM candidate_graph_nodes cgn_c
    JOIN competitor_seed_pins csp ON csp.pin_id = cgn_c.seed_pin_id
    WHERE cgn_c.candidate_pin_id = ${cleanPinId} AND csp.workspace_id <> ${wid} AND csp.last_crawled_at IS NOT NULL
    UNION
    SELECT ww_g.workspace_id FROM candidate_graph_nodes cgn_w
    JOIN workspace_watchlist ww_g ON ww_g.entity_key = cgn_w.seed_pin_id
    WHERE cgn_w.candidate_pin_id = ${cleanPinId} AND ww_g.workspace_id <> ${wid} AND ww_g.entity_type = 'pin' AND ww_g.last_swept_at IS NOT NULL
  `;
}

export function clusterSeedHasAnyOwnerSql(sql, csAlias = 'cs') {
  const a = assertSafeTableAlias(csAlias);
  const raw = `(EXISTS (SELECT 1 FROM campaign_pin_graph_seeds cpgs WHERE cpgs.seed_pin_id = ${a}.pin_id)
    OR EXISTS (SELECT 1 FROM competitor_seed_pins csp WHERE csp.pin_id = ${a}.pin_id)
    OR EXISTS (SELECT 1 FROM workspace_watchlist ww WHERE ww.entity_type = 'pin' AND ww.entity_key = ${a}.pin_id AND ww.last_swept_at IS NOT NULL))`;
  return (typeof sql === 'function' && typeof sql.unsafe === 'function')
    ? sql.unsafe(raw)
    : { __sqlFrag: true, strings: [raw], raw: [raw], args: [], toString: () => raw };
}
