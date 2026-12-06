/**
 * Canonical Workspace Ownership SQL Builders (`src/modules/workspaces/ownership-sql.mjs`)
 *
 * Layer-3 pure leaf (imports ONLY `../../lib/sql-guards.mjs` and `./settings-helpers.mjs`).
 * Single Source of Truth (SSOT) for symmetric multi-workspace ownership predicates (`WS1 === WSN`)
 * over the shared background fact cache (`competitor_profiles`, `competitor_board_pins`).
 *
 * Zero `competitor_profiles.source_folder_id` queries and zero Workspace 1 exemptions.
 */

import { assertSafeTableAlias } from '../../lib/sql-guards.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from './settings-helpers.mjs';

function makeSqlFragment(sql, prefix, arg, suffix) {
  if (typeof sql === 'function' && typeof sql.unsafe === 'function') {
    return sql`${sql.unsafe(prefix)}${arg}${sql.unsafe(suffix)}`;
  }
  return {
    __sqlFrag: true,
    strings: [prefix, suffix],
    raw: [prefix, suffix],
    args: [arg],
    toString: () => `${prefix}${arg}${suffix}`
  };
}

/**
 * Returns a parameterized SQL boolean fragment evaluating TRUE iff `workspaceId` owns the
 * creator aliased by `cpAlias` via ANY of the 3 canonical V6 workspace link tables:
 *   1. `folder_competitor_items` (joined to `keyword_folders` in `workspaceId`)
 *   2. `workspace_watchlist` (`entity_type = 'creator'`)
 *   3. `workspace_creator_tracked_pins`
 */
export function workspaceOwnsCreatorSql(sql, workspaceId, cpAlias = 'cp') {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const a = assertSafeTableAlias(cpAlias);
  if (typeof sql === 'function' && typeof sql.unsafe === 'function') {
    const idCol = sql.unsafe(`${a}.id`);
    const userCol = sql.unsafe(`${a}.username`);
    return sql`(
      EXISTS (
        SELECT 1
        FROM folder_competitor_items fci_own
        JOIN keyword_folders kf_own ON kf_own.id = fci_own.folder_id
        WHERE fci_own.competitor_id = ${idCol}
          AND kf_own.workspace_id = ${wid}
      )
      OR EXISTS (
        SELECT 1
        FROM workspace_watchlist ww_own
        WHERE ww_own.workspace_id = ${wid}
          AND ww_own.entity_type = 'creator'
          AND LOWER(ww_own.entity_key) = LOWER(${userCol})
      )
      OR EXISTS (
        SELECT 1
        FROM workspace_creator_tracked_pins wctp_own
        WHERE wctp_own.workspace_id = ${wid}
          AND wctp_own.competitor_id = ${idCol}
      )
    )`;
  }
  const body = `(
    EXISTS (
      SELECT 1
      FROM folder_competitor_items fci_own
      JOIN keyword_folders kf_own ON kf_own.id = fci_own.folder_id
      WHERE fci_own.competitor_id = ${a}.id
        AND kf_own.workspace_id = `;
  const mid1 = `
    )
    OR EXISTS (
      SELECT 1
      FROM workspace_watchlist ww_own
      WHERE ww_own.workspace_id = `;
  const mid2 = `
        AND ww_own.entity_type = 'creator'
        AND LOWER(ww_own.entity_key) = LOWER(${a}.username)
    )
    OR EXISTS (
      SELECT 1
      FROM workspace_creator_tracked_pins wctp_own
      WHERE wctp_own.workspace_id = `;
  const tail = `
        AND wctp_own.competitor_id = ${a}.id
    )
  )`;
  return {
    __sqlFrag: true,
    strings: [body, mid1, mid2, tail],
    raw: [body, mid1, mid2, tail],
    args: [wid, wid, wid],
    toString: () => `${body}${wid}${mid1}${wid}${mid2}${wid}${tail}`
  };
}

/**
 * Returns a parameterized SQL boolean fragment evaluating TRUE iff `workspaceId` has an
 * active, non-paused `full_sweep` watchlist enrollment for the creator aliased by `cpAlias`.
 * Strictly gates workspace visibility of `competitor_boards` / `competitor_board_pins`.
 */
export function workspaceHasFullSweepCreatorSql(sql, workspaceId, cpAlias = 'cp') {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const a = assertSafeTableAlias(cpAlias);
  return makeSqlFragment(
    sql,
    `EXISTS (
      SELECT 1
      FROM workspace_watchlist ww_fs
      WHERE ww_fs.workspace_id = `,
    wid,
    `
        AND ww_fs.entity_type = 'creator'
        AND ww_fs.sweep_mode = 'full_sweep'
        AND ww_fs.is_paused = FALSE
        AND LOWER(ww_fs.entity_key) = LOWER(${a}.username)
    )`
  );
}

/**
 * Resolves effective `auto_track_serp_creators` setting (nullable campaign override
 * inheriting workspace default, which defaults to `true`).
 */
export function resolveEffectiveAutoTrackSerpCreators(folderRow = null, workspaceSettings = null) {
  if (folderRow && typeof folderRow.auto_track_serp_creators === 'boolean') {
    return folderRow.auto_track_serp_creators;
  }
  if (workspaceSettings && typeof workspaceSettings.auto_track_serp_creators === 'boolean') {
    return workspaceSettings.auto_track_serp_creators;
  }
  return true;
}

/**
 * Verifies whether a pin belongs to the caller's workspace across all canonical workspace-scoped
 * pin membership tables (campaign_tracked_pins active, workspace_watchlist, workspace_newborn_pins,
 * workspace_creator_tracked_pins active, keyword_serp_positions, keyword_serp_promoted_pins,
 * full_sweep active competitor_board_pins, campaign_pin_graph_seeds + candidate_graph_nodes,
 * competitor_seed_pins + candidate_graph_nodes).
 * Returns `{ owned: true, otherWorkspaceCount }` or throws HTTP 404 when foreign/unowned.
 */
export async function assertPinInWorkspace(sql, pinId, workspaceId) {
  const cleanPinId = String(pinId || '').trim();
  const wid = Number(workspaceId);
  if (!cleanPinId || !Number.isInteger(wid) || wid <= 0) {
    const err = new Error('Valid pin_id and workspace_id are required.');
    err.status = 400;
    throw err;
  }
  if (!sql || typeof sql !== 'function') {
    return { owned: true, otherWorkspaceCount: 0 };
  }

  const rows = await sql`
    WITH pin_workspaces AS (
      SELECT DISTINCT ctp.workspace_id AS wid
      FROM campaign_tracked_pins ctp
      WHERE ctp.pin_id = ${cleanPinId}
        AND ctp.is_active = TRUE
      UNION
      SELECT DISTINCT ww.workspace_id AS wid
      FROM workspace_watchlist ww
      WHERE ww.entity_type = 'pin' AND ww.entity_key = ${cleanPinId}
      UNION
      SELECT DISTINCT wnp.workspace_id AS wid
      FROM workspace_newborn_pins wnp
      WHERE wnp.pin_id = ${cleanPinId}
      UNION
      SELECT DISTINCT wctp.workspace_id AS wid
      FROM workspace_creator_tracked_pins wctp
      WHERE wctp.pin_id = ${cleanPinId}
        AND wctp.is_active = TRUE
      UNION
      SELECT DISTINCT ksp.workspace_id AS wid
      FROM keyword_serp_positions ksp
      WHERE ksp.pin_id = ${cleanPinId}
        AND (
          EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = ksp.workspace_id AND wk.keyword_id = ksp.keyword_id)
          OR EXISTS (
            SELECT 1 FROM keyword_folder_items kfi
            JOIN keyword_folders kf ON kf.id = kfi.folder_id
            WHERE kfi.keyword_id = ksp.keyword_id AND kf.workspace_id = ksp.workspace_id
          )
        )
      UNION
      SELECT DISTINCT kspp.workspace_id AS wid
      FROM keyword_serp_promoted_pins kspp
      WHERE kspp.pin_id = ${cleanPinId}
      UNION
      SELECT DISTINCT ww_c.workspace_id AS wid
      FROM competitor_board_pins cbp_w
      JOIN competitor_profiles cp_w ON cp_w.id = cbp_w.competitor_id
      JOIN workspace_watchlist ww_c
        ON ww_c.entity_type = 'creator'
       AND ww_c.sweep_mode = 'full_sweep'
       AND ww_c.is_paused = FALSE
       AND LOWER(ww_c.entity_key) = LOWER(cp_w.username)
      WHERE cbp_w.pin_id = ${cleanPinId}
      UNION
      SELECT DISTINCT cpgs.workspace_id AS wid
      FROM campaign_pin_graph_seeds cpgs
      WHERE cpgs.seed_pin_id = ${cleanPinId}
      UNION
      SELECT DISTINCT cpgs.workspace_id AS wid
      FROM candidate_graph_nodes cgn
      JOIN campaign_pin_graph_seeds cpgs ON cpgs.seed_pin_id = cgn.seed_pin_id
      WHERE cgn.candidate_pin_id = ${cleanPinId}
      UNION
      SELECT DISTINCT csp.workspace_id AS wid
      FROM competitor_seed_pins csp
      WHERE csp.pin_id = ${cleanPinId}
      UNION
      SELECT DISTINCT csp.workspace_id AS wid
      FROM candidate_graph_nodes cgn_c
      JOIN competitor_seed_pins csp ON csp.pin_id = cgn_c.seed_pin_id
      WHERE cgn_c.candidate_pin_id = ${cleanPinId}
    )
    SELECT
      BOOL_OR(wid = ${wid}) AS owned,
      COUNT(*) FILTER (WHERE wid <> ${wid})::int AS other_workspace_count
    FROM pin_workspaces;
  `;

  const row = Array.isArray(rows) ? rows[0] : null;
  const owned = Boolean(row?.owned);
  const otherWorkspaceCount = Number(row?.other_workspace_count || 0);
  if (!owned) {
    const err = new Error(`Pin ${cleanPinId} not found in current workspace`);
    err.status = 404;
    throw err;
  }
  return { owned: true, otherWorkspaceCount };
}

/**
 * Computes the earliest UTC calendar date (`YYYY-MM-DD`) on which `pinId` entered `workspaceId`
 * across all workspace-scoped membership tables. Used to anchor daily trajectory and velocity
 * so prior snapshots collected for another workspace never leak fake Day-1 velocity.
 */
export async function resolvePinWorkspaceAnchorDate(sql, pinId, workspaceId) {
  const cleanPinId = String(pinId || '').trim();
  const wid = parsePositiveWorkspaceId(workspaceId);
  if (!cleanPinId || !wid || !sql || typeof sql !== 'function') return null;

  try {
    const rows = await sql`
      SELECT MIN(ts)::timestamptz AS anchor_ts
      FROM (
        SELECT first_seen_at AS ts FROM keyword_serp_positions WHERE workspace_id = ${wid} AND pin_id = ${cleanPinId}
        UNION ALL
        SELECT first_seen_at AS ts FROM keyword_serp_promoted_pins WHERE workspace_id = ${wid} AND pin_id = ${cleanPinId}
        UNION ALL
        SELECT first_seen_at AS ts FROM workspace_newborn_pins WHERE workspace_id = ${wid} AND pin_id = ${cleanPinId}
        UNION ALL
        SELECT added_at AS ts FROM campaign_tracked_pins WHERE workspace_id = ${wid} AND pin_id = ${cleanPinId}
        UNION ALL
        SELECT created_at AS ts FROM workspace_watchlist WHERE workspace_id = ${wid} AND entity_type = 'pin' AND entity_key = ${cleanPinId}
        UNION ALL
        SELECT enrolled_at AS ts FROM workspace_creator_tracked_pins WHERE workspace_id = ${wid} AND pin_id = ${cleanPinId}
        UNION ALL
        SELECT created_at AS ts FROM campaign_pin_graph_seeds WHERE workspace_id = ${wid} AND seed_pin_id = ${cleanPinId}
        UNION ALL
        SELECT created_at AS ts FROM competitor_seed_pins WHERE workspace_id = ${wid} AND pin_id = ${cleanPinId}
      ) ws_entries
      WHERE ts IS NOT NULL;
    `;
    const anchorTs = rows?.[0]?.anchor_ts;
    if (!anchorTs) return null;
    const d = anchorTs instanceof Date ? anchorTs : new Date(anchorTs);
    return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
  } catch (_) {
    return null;
  }
}
