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
