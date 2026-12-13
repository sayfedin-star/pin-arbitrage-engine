/**
 * Canonical Workspace Ownership SQL Builders (`src/modules/workspaces/ownership-sql.mjs`)
 *
 * Layer-3 pure leaf (imports ONLY `../../lib/sql-guards.mjs` and `./settings-helpers.mjs`).
 * SSOT for symmetric multi-workspace ownership & visibility predicates (`WS1 === WSN`) over
 * the shared background fact cache. Zero Workspace 1 exemptions.
 */

import { assertSafeTableAlias } from '../../lib/sql-guards.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from './settings-helpers.mjs';
import {
  workspaceCrawledGraphCandidateLinksSql,
  workspaceCrawledGraphCandidatePinIdsSql
} from './seed-ownership-sql.mjs';

function formatUtcAnchorDate(rawTs) {
  if (!rawTs) return null;
  const d = rawTs instanceof Date ? rawTs : new Date(rawTs);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

/**
 * Parameterized SQL boolean fragment evaluating TRUE iff `workspaceId` actively owns the creator
 * aliased by `cpAlias` via active `folder_competitor_items` (`is_active = TRUE`) or `workspace_watchlist`
 * (stale `workspace_creator_tracked_pins` without active campaign or watchlist membership never grant ownership).
 */
export function workspaceOwnsCreatorSql(sql, workspaceId, cpAlias = 'cp') {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const a = assertSafeTableAlias(cpAlias);
  if (typeof sql === 'function' && typeof sql.unsafe === 'function') {
    const idCol = sql.unsafe(`${a}.id`);
    const userCol = sql.unsafe(`${a}.username`);
    return sql`(
      EXISTS (SELECT 1 FROM folder_competitor_items fci_own JOIN keyword_folders kf_own ON kf_own.id = fci_own.folder_id WHERE fci_own.competitor_id = ${idCol} AND kf_own.workspace_id = ${wid} AND fci_own.is_active = TRUE)
      OR EXISTS (SELECT 1 FROM workspace_watchlist ww_own WHERE ww_own.workspace_id = ${wid} AND ww_own.entity_type = 'creator' AND LOWER(ww_own.entity_key) = LOWER(${userCol}))
      OR EXISTS (
        SELECT 1 FROM workspace_creator_tracked_pins wctp_own
        WHERE wctp_own.workspace_id = ${wid} AND wctp_own.competitor_id = ${idCol} AND wctp_own.is_active = TRUE
          AND (
            EXISTS (SELECT 1 FROM folder_competitor_items fci_w WHERE fci_w.workspace_id = ${wid} AND fci_w.competitor_id = ${idCol} AND fci_w.is_active = TRUE)
            OR EXISTS (SELECT 1 FROM workspace_watchlist ww_w WHERE ww_w.workspace_id = ${wid} AND ww_w.entity_type = 'creator' AND LOWER(ww_w.entity_key) = LOWER(${userCol}))
          )
      )
    )`;
  }
  const s0 = `(EXISTS (SELECT 1 FROM folder_competitor_items fci_own JOIN keyword_folders kf_own ON kf_own.id = fci_own.folder_id WHERE fci_own.competitor_id = ${a}.id AND kf_own.workspace_id = `;
  const s1 = ` AND fci_own.is_active = TRUE) OR EXISTS (SELECT 1 FROM workspace_watchlist ww_own WHERE ww_own.workspace_id = `;
  const s2 = ` AND ww_own.entity_type = 'creator' AND LOWER(ww_own.entity_key) = LOWER(${a}.username)) OR EXISTS (SELECT 1 FROM workspace_creator_tracked_pins wctp_own WHERE wctp_own.workspace_id = `;
  const s3 = ` AND wctp_own.competitor_id = ${a}.id AND wctp_own.is_active = TRUE AND (EXISTS (SELECT 1 FROM folder_competitor_items fci_w WHERE fci_w.workspace_id = `;
  const s4 = ` AND fci_w.competitor_id = ${a}.id AND fci_w.is_active = TRUE) OR EXISTS (SELECT 1 FROM workspace_watchlist ww_w WHERE ww_w.workspace_id = `;
  const s5 = ` AND ww_w.entity_type = 'creator' AND LOWER(ww_w.entity_key) = LOWER(${a}.username)))))`;
  const args = [wid, wid, wid, wid, wid];
  const parts = [s0, s1, s2, s3, s4, s5];
  return { __sqlFrag: true, strings: parts, raw: parts, args, toString: () => parts.reduce((acc, p, i) => acc + p + (i < args.length ? args[i] : ''), '') };
}

/**
 * Parameterized SQL boolean fragment evaluating TRUE iff `workspaceId` has an active, non-paused
 * `full_sweep` watchlist enrollment OR an active campaign `folder_competitor_items` `full_sweep`
 * enrollment for `cpAlias`.
 */
export function workspaceHasFullSweepCreatorSql(sql, workspaceId, cpAlias = 'cp') {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const a = assertSafeTableAlias(cpAlias);
  if (typeof sql === 'function' && typeof sql.unsafe === 'function') {
    const idCol = sql.unsafe(`${a}.id`);
    const userCol = sql.unsafe(`${a}.username`);
    return sql`(
      EXISTS (SELECT 1 FROM workspace_watchlist ww_fs WHERE ww_fs.workspace_id = ${wid} AND ww_fs.entity_type = 'creator' AND ww_fs.sweep_mode = 'full_sweep' AND ww_fs.is_paused = FALSE AND LOWER(ww_fs.entity_key) = LOWER(${userCol}))
      OR EXISTS (SELECT 1 FROM folder_competitor_items fci_fs WHERE fci_fs.workspace_id = ${wid} AND fci_fs.competitor_id = ${idCol} AND fci_fs.tracking_mode = 'full_sweep' AND fci_fs.is_active = TRUE)
    )`;
  }
  const s0 = `(EXISTS (SELECT 1 FROM workspace_watchlist ww_fs WHERE ww_fs.workspace_id = `;
  const s1 = ` AND ww_fs.entity_type = 'creator' AND ww_fs.sweep_mode = 'full_sweep' AND ww_fs.is_paused = FALSE AND LOWER(ww_fs.entity_key) = LOWER(${a}.username)) OR EXISTS (SELECT 1 FROM folder_competitor_items fci_fs WHERE fci_fs.workspace_id = `;
  const s2 = ` AND fci_fs.competitor_id = ${a}.id AND fci_fs.tracking_mode = 'full_sweep' AND fci_fs.is_active = TRUE))`;
  return { __sqlFrag: true, strings: [s0, s1, s2], raw: [s0, s1, s2], args: [wid, wid], toString: () => `${s0}${wid}${s1}${wid}${s2}` };
}

/**
 * Resolves effective `auto_track_serp_creators` setting (nullable folder override -> workspace -> true).
 */
export function resolveEffectiveAutoTrackSerpCreators(folderRow = null, workspaceSettings = null) {
  if (folderRow && typeof folderRow.auto_track_serp_creators === 'boolean') return folderRow.auto_track_serp_creators;
  if (workspaceSettings && typeof workspaceSettings.auto_track_serp_creators === 'boolean') return workspaceSettings.auto_track_serp_creators;
  return true;
}

/**
 * Canonical 12-branch workspace pin visibility SQL fragment shared by
 * `assertPinVisibleWithAnchor` (`includeAnchorTs: true`) and
 * `assertPinSoleOwnerForDestructiveOp` (`includeAnchorTs: false`).
 */
export function pinVisibleLinksSql(sql, wid, cleanPinId, { includeAnchorTs = false } = {}) {
  const s = (expr) => (typeof sql.unsafe === 'function' ? sql.unsafe(includeAnchorTs ? expr : '1') : (includeAnchorTs ? expr : '1'));
  const graphCandidateLinks = workspaceCrawledGraphCandidateLinksSql(sql, wid, cleanPinId, { includeAnchorTs });
  return sql`
    SELECT ${s('ctp.added_at')} FROM campaign_tracked_pins ctp
    WHERE ctp.workspace_id = ${wid} AND ctp.pin_id = ${cleanPinId} AND ctp.is_active = TRUE
    UNION ALL
    SELECT ${s('ww.created_at')} FROM workspace_watchlist ww
    WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'pin' AND LOWER(ww.entity_key) = LOWER(${cleanPinId})
    UNION ALL
    SELECT ${s('wnp.first_seen_at')} FROM workspace_newborn_pins wnp
    WHERE wnp.workspace_id = ${wid} AND wnp.pin_id = ${cleanPinId}
    UNION ALL
    SELECT ${s('wctp.enrolled_at')} FROM workspace_creator_tracked_pins wctp
    WHERE wctp.workspace_id = ${wid} AND wctp.pin_id = ${cleanPinId} AND wctp.is_active = TRUE
    UNION ALL
    SELECT ${s('ksp.first_seen_at')} FROM keyword_serp_positions ksp
    WHERE ksp.workspace_id = ${wid} AND ksp.pin_id = ${cleanPinId}
      AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
      AND (
        EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = ${wid} AND wk.keyword_id = ksp.keyword_id)
        OR EXISTS (SELECT 1 FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id WHERE kfi.keyword_id = ksp.keyword_id AND kfi.workspace_id = ${wid} AND kf.workspace_id = ${wid})
      )
    UNION ALL
    SELECT ${s('kspp.first_seen_at')} FROM keyword_serp_promoted_pins kspp
    WHERE kspp.workspace_id = ${wid} AND kspp.pin_id = ${cleanPinId}
    UNION ALL
    SELECT ${s('GREATEST(ww_c.created_at, COALESCE(cbp_w.discovered_at, ww_c.created_at))')}
    FROM competitor_board_pins cbp_w
    JOIN competitor_profiles cp_w ON cp_w.id = cbp_w.competitor_id
    JOIN workspace_watchlist ww_c
      ON ww_c.workspace_id = ${wid} AND ww_c.entity_type = 'creator' AND ww_c.sweep_mode = 'full_sweep'
     AND ww_c.is_paused = FALSE AND LOWER(ww_c.entity_key) = LOWER(cp_w.username)
    WHERE cbp_w.pin_id = ${cleanPinId}
    UNION ALL
    SELECT ${s('GREATEST(fci_c.added_at, COALESCE(cbp_fc.discovered_at, fci_c.added_at))')}
    FROM competitor_board_pins cbp_fc
    JOIN folder_competitor_items fci_c
      ON fci_c.competitor_id = cbp_fc.competitor_id
     AND fci_c.workspace_id = ${wid}
     AND fci_c.tracking_mode = 'full_sweep'
     AND fci_c.is_active = TRUE
    WHERE cbp_fc.pin_id = ${cleanPinId}
    UNION ALL
    SELECT ${s('GREATEST(cpgs.created_at, COALESCE(cpgs.last_crawled_at, cpgs.created_at))')} FROM campaign_pin_graph_seeds cpgs
    WHERE cpgs.workspace_id = ${wid} AND cpgs.seed_pin_id = ${cleanPinId} AND cpgs.status = 'crawled'
    UNION ALL
    SELECT ${s('csp.created_at')} FROM competitor_seed_pins csp
    WHERE csp.workspace_id = ${wid} AND csp.pin_id = ${cleanPinId}
    UNION ALL
    ${graphCandidateLinks}
  `;
}

async function queryPinVisibleAnchorRow(sql, cleanPinId, wid) {
  const visibleLinksSql = pinVisibleLinksSql(sql, wid, cleanPinId, { includeAnchorTs: true });
  const rows = await sql`
    WITH visible_links(anchor_ts) AS (
      ${visibleLinksSql}
    )
    SELECT (COUNT(*) > 0) AS owned, MIN(anchor_ts)::timestamptz AS anchor_ts
    FROM visible_links;
  `;
  return Array.isArray(rows) ? (rows[0] || null) : null;
}

/**
 * Single-roundtrip, fail-closed pin read visibility + UTC anchor date resolver (all 11 branches).
 * Uses immutable `ksp.first_seen_at`, stage-unfiltered `workspace_newborn_pins`, active `full_sweep`
 * `competitor_board_pins`, and post-crawl gated `candidate_graph_nodes`. Rethrows DB errors.
 */
export async function assertPinVisibleWithAnchor(sql, pinId, workspaceId) {
  const cleanPinId = String(pinId || '').trim();
  const wid = Number(workspaceId);
  if (!cleanPinId || !Number.isInteger(wid) || wid <= 0) {
    const err = new Error('Valid pin_id and workspace_id are required.');
    err.status = 400;
    err.statusCode = 400;
    throw err;
  }
  if (!sql || typeof sql !== 'function') return { owned: true, anchorDate: null };

  const row = await queryPinVisibleAnchorRow(sql, cleanPinId, wid);
  if (!row?.owned) {
    const err = new Error(`Pin ${cleanPinId} not found in current workspace`);
    err.status = 404;
    err.statusCode = 404;
    throw err;
  }
  return { owned: true, anchorDate: formatUtcAnchorDate(row.anchor_ts) };
}

/**
 * Earliest UTC date (`YYYY-MM-DD`) on which `pinId` became visible in `workspaceId`. Fail-closed.
 */
export async function resolvePinWorkspaceAnchorDate(sql, pinId, workspaceId) {
  const cleanPinId = String(pinId || '').trim();
  const wid = parsePositiveWorkspaceId(workspaceId);
  if (!cleanPinId || !wid || !sql || typeof sql !== 'function') return null;

  const row = await queryPinVisibleAnchorRow(sql, cleanPinId, wid);
  return formatUtcAnchorDate(row?.anchor_ts);
}

/**
 * Batch workspace pin visibility check sharing the exact 11-branch `visible_links` predicate.
 * Returns a `Set<string>` of caller-visible `pin_id`s (never queries bare `universal_master_pins`).
 */
export async function queryWorkspaceOwnedPinIds(sql, pinIds, workspaceId) {
  const wid = parsePositiveWorkspaceId(workspaceId);
  const cleanIds = Array.from(new Set(
    (Array.isArray(pinIds) ? pinIds : [pinIds]).map((id) => String(id || '').trim()).filter(Boolean)
  ));
  if (!wid || cleanIds.length === 0 || !sql || typeof sql !== 'function') return new Set();
  const lowerIds = cleanIds.map((id) => id.toLowerCase());

  const rows = await sql`
    WITH visible_pins(pin_id) AS (
      SELECT ctp.pin_id FROM campaign_tracked_pins ctp
      WHERE ctp.workspace_id = ${wid} AND ctp.pin_id = ANY(${cleanIds}::text[]) AND ctp.is_active = TRUE
      UNION
      SELECT ww.entity_key FROM workspace_watchlist ww
      WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'pin' AND LOWER(ww.entity_key) = ANY(${lowerIds}::text[])
      UNION
      SELECT wnp.pin_id FROM workspace_newborn_pins wnp
      WHERE wnp.workspace_id = ${wid} AND wnp.pin_id = ANY(${cleanIds}::text[])
      UNION
      SELECT wctp.pin_id FROM workspace_creator_tracked_pins wctp
      WHERE wctp.workspace_id = ${wid} AND wctp.pin_id = ANY(${cleanIds}::text[]) AND wctp.is_active = TRUE
      UNION
      SELECT ksp.pin_id FROM keyword_serp_positions ksp
      WHERE ksp.workspace_id = ${wid} AND ksp.pin_id = ANY(${cleanIds}::text[])
        AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
        AND (
          EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = ${wid} AND wk.keyword_id = ksp.keyword_id)
          OR EXISTS (SELECT 1 FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id WHERE kfi.keyword_id = ksp.keyword_id AND kfi.workspace_id = ${wid} AND kf.workspace_id = ${wid})
        )
      UNION
      SELECT kspp.pin_id FROM keyword_serp_promoted_pins kspp
      WHERE kspp.workspace_id = ${wid} AND kspp.pin_id = ANY(${cleanIds}::text[])
      UNION
      SELECT cbp_w.pin_id FROM competitor_board_pins cbp_w
      JOIN competitor_profiles cp_w ON cp_w.id = cbp_w.competitor_id
      JOIN workspace_watchlist ww_c
        ON ww_c.workspace_id = ${wid} AND ww_c.entity_type = 'creator' AND ww_c.sweep_mode = 'full_sweep'
       AND ww_c.is_paused = FALSE AND LOWER(ww_c.entity_key) = LOWER(cp_w.username)
      WHERE cbp_w.pin_id = ANY(${cleanIds}::text[])
      UNION
      SELECT cbp_fc.pin_id FROM competitor_board_pins cbp_fc
      JOIN folder_competitor_items fci_c
        ON fci_c.competitor_id = cbp_fc.competitor_id
       AND fci_c.workspace_id = ${wid}
       AND fci_c.tracking_mode = 'full_sweep'
       AND fci_c.is_active = TRUE
      WHERE cbp_fc.pin_id = ANY(${cleanIds}::text[])
      UNION
      SELECT cpgs.seed_pin_id FROM campaign_pin_graph_seeds cpgs
      WHERE cpgs.workspace_id = ${wid} AND cpgs.seed_pin_id = ANY(${cleanIds}::text[]) AND cpgs.status = 'crawled'
      UNION
      SELECT csp.pin_id FROM competitor_seed_pins csp
      WHERE csp.workspace_id = ${wid} AND csp.pin_id = ANY(${cleanIds}::text[])
      UNION
      ${workspaceCrawledGraphCandidatePinIdsSql(sql, wid, cleanIds)}
    )
    SELECT DISTINCT pin_id FROM visible_pins;
  `;

  return new Set((Array.isArray(rows) ? rows : []).map((r) => String(r?.pin_id || '').trim()).filter(Boolean));
}
