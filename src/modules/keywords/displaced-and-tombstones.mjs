/**
 * Keyword Displaced SERP Vault, Workspace Ownership Guards & Tombstone Removal Service (`< 390 LOC`)
 * Extracted from src/modules/keywords/service.mjs; formatting & scoring helpers live in `./displaced-helpers.mjs`.
 */

import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql
} from '../workspaces/workspace-velocity-sql.mjs';
import { jsonbParam, runInTx } from '../../db/client.mjs';
import {
  sanitizeVisualAnnotationsWire,
  computeVacuumOpportunityScore,
  slimSerpPinMetadata,
  formatDisplacedPinRow
} from './displaced-helpers.mjs';

export {
  sanitizeVisualAnnotationsWire,
  computeVacuumOpportunityScore,
  slimSerpPinMetadata
};

/**
 * Fail-closed ownership guard verifying that `keywordId` belongs to `workspaceId` via either
 * `keyword_folder_items` (grouped in a workspace folder) OR `workspace_keywords` (ungrouped).
 * Symmetric across ALL workspaces (`WS1 === WSN`).
 */
export async function assertKeywordInWorkspace(sql, keywordId, workspaceId) {
  const kid = parseStrictPositiveInt(keywordId);
  const wid = parseStrictPositiveInt(workspaceId);
  if (kid === null) {
    const err = new Error('Valid numeric keyword ID is required.');
    err.status = 400;
    throw err;
  }
  if (wid === null) {
    const err = new Error('Valid numeric workspace ID is required.');
    err.status = 400;
    throw err;
  }
  if (!sql || typeof sql !== 'function') {
    const err = new Error(`Keyword ${kid} not found in workspace ${wid}.`);
    err.status = 404;
    throw err;
  }
  const rows = await sql`
    WITH kw_workspaces AS (
      SELECT DISTINCT kf.workspace_id AS wid
      FROM keyword_folder_items kfi
      JOIN keyword_folders kf ON kf.id = kfi.folder_id
      WHERE kfi.keyword_id = ${kid}
      UNION
      SELECT DISTINCT wk.workspace_id AS wid
      FROM workspace_keywords wk
      WHERE wk.keyword_id = ${kid}
    )
    SELECT
      BOOL_OR(wid = ${wid}) AS owned,
      COUNT(DISTINCT wid) FILTER (WHERE wid <> ${wid})::int AS other_workspace_count
    FROM kw_workspaces;
  `;
  const row = Array.isArray(rows) ? rows[0] : null;
  const owned = row && 'owned' in row
    ? Boolean(row.owned)
    : Boolean(row && (row.keyword_id || row.id));
  if (!owned) {
    const err = new Error(`Keyword ${kid} not found in workspace ${wid}.`);
    err.status = 404;
    throw err;
  }
  return {
    keyword_id: kid,
    owned: true,
    otherWorkspaceCount: Number(row?.other_workspace_count || 0)
  };
}

/**
 * Batched fail-closed keyword ownership guard (`O(1)` DB query for `N` IDs).
 * Preserves exact input-order 400/404 Error parity with `assertKeywordInWorkspace`.
 */
export async function assertKeywordsInWorkspace(sql, keywordIds = [], workspaceId) {
  const wid = parseStrictPositiveInt(workspaceId);
  if (wid === null) {
    const err = new Error('Valid numeric workspace ID is required.');
    err.status = 400;
    throw err;
  }
  if (!Array.isArray(keywordIds) || keywordIds.length === 0) return [];
  const normalizedIds = [];
  for (const rawId of keywordIds) {
    const kid = parseStrictPositiveInt(rawId);
    if (kid === null) {
      const err = new Error('Valid numeric keyword ID is required.');
      err.status = 400;
      throw err;
    }
    normalizedIds.push(kid);
  }
  if (normalizedIds.length === 1) {
    return [await assertKeywordInWorkspace(sql, normalizedIds[0], wid)];
  }
  if (!sql || typeof sql !== 'function') {
    const err = new Error(`Keyword ${normalizedIds[0]} not found in workspace ${wid}.`);
    err.status = 404;
    throw err;
  }
  const uniqueIds = Array.from(new Set(normalizedIds));
  const rows = await sql`
    SELECT DISTINCT kfi.keyword_id
    FROM keyword_folder_items kfi
    JOIN keyword_folders kf ON kf.id = kfi.folder_id
    WHERE kf.workspace_id = ${wid}
      AND kfi.keyword_id = ANY(${uniqueIds}::int[])
    UNION
    SELECT DISTINCT wk.keyword_id
    FROM workspace_keywords wk
    WHERE wk.workspace_id = ${wid}
      AND wk.keyword_id = ANY(${uniqueIds}::int[]);
  `;
  const ownedSet = new Set((Array.isArray(rows) ? rows : []).map((r) => Number(r?.keyword_id)).filter((n) => n > 0));
  for (const kid of normalizedIds) {
    if (!ownedSet.has(kid)) {
      const err = new Error(`Keyword ${kid} not found in workspace ${wid}.`);
      err.status = 404;
      throw err;
    }
  }
  return normalizedIds.map((kid) => ({ keyword_id: kid, owned: true }));
}

/**
 * Retrieve persistent displaced pins for a keyword from keyword_serp_positions (is_displaced = TRUE)
 * with calculated live deltas and arbitrage vacuum opportunity score.
 */
export async function getKeywordDisplacedPins(sql, keywordId, options = {}) {
  const kid = Number(keywordId);
  if (!kid) throw new Error('Valid keyword ID is required');

  const { limit = 500, offset = 0, status = 'ALL', workspaceId = null } = options;
  if (workspaceId !== null && workspaceId !== undefined) {
    await assertKeywordInWorkspace(sql, kid, workspaceId);
  }
  const wid = (Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0) ? Number(workspaceId) : 1;
  const cleanStatus = String(status || 'ALL').trim();
  if (cleanStatus && cleanStatus !== 'ALL' && cleanStatus !== 'displaced_active') {
    return {
      success: true,
      keyword_id: kid,
      total: 0,
      pins: []
    };
  }
  const lim = Math.min(500, Math.max(1, Number(limit) || 500));
  const off = Math.max(0, Number(offset) || 0);

  const anchorsCteSql = buildWorkspacePinAdmissionAnchorsCteSql(sql, {
    wid,
    pinIdsCteName: 'displaced_ksp',
    pinIdColumn: 'pin_id',
    anchorCteName: 'ws_pin_anchors'
  });
  const velLateralSql = buildWorkspaceDailyVelocityLateralSql(sql, {
    pinIdExpr: 'ksp.pin_id',
    umpAlias: 'ump',
    anchorDateCol: 'resolved_anchor.anchor_date',
    lateralAlias: 'ws_vel'
  });
  const [rawRows, cntRows, activeStatsRows] = await Promise.all([
    sql`
      WITH displaced_ksp AS (
        SELECT
          ksp.keyword_id,
          ksp.pin_id,
          ksp.last_known_rank,
          ksp.last_known_guest_rank,
          ksp.guest_seen_count,
          ksp.guest_first_seen_at,
          ksp.guest_last_seen_at,
          ksp.serp_presence,
          ksp.first_seen_at,
          ksp.displaced_date,
          ksp.vacuum_opportunity_score,
          ksp.updated_at
        FROM keyword_serp_positions ksp
        WHERE ksp.workspace_id = ${wid}
          AND ksp.keyword_id = ${kid}
          AND ksp.is_displaced = TRUE
          AND NOT EXISTS (
            SELECT 1 FROM keyword_ignored_pins kip
            WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ${kid} AND kip.pin_id = ksp.pin_id
          )
        ORDER BY ksp.vacuum_opportunity_score DESC NULLS LAST, COALESCE(ksp.last_known_rank, ksp.last_known_guest_rank) ASC NULLS LAST
        LIMIT ${lim} OFFSET ${off}
      ),
      ${anchorsCteSql}
      SELECT
        ksp.keyword_id,
        ksp.pin_id,
        ump.title,
        COALESCE(ump.clean_domain, '') AS domain,
        ump.destination_url,
        ump.image_url,
        ump.creator_username,
        ump.board_name,
        ksp.last_known_rank,
        ksp.last_known_guest_rank,
        ksp.guest_seen_count,
        ksp.guest_first_seen_at,
        ksp.guest_last_seen_at,
        ksp.serp_presence,
        ksp.first_seen_at,
        ksp.displaced_date,
        'displaced_active' AS status,
        ump.save_count AS current_saves,
        ump.save_count,
        ump.repin_count AS current_repins,
        ump.repin_count,
        ump.comment_count AS current_comments,
        ump.comment_count,
        ump.share_count AS current_shares,
        ump.share_count,
        CASE WHEN ${liveMasterPinPredicateSql(sql, 'ump')} THEN ws_vel.daily_save_velocity ELSE NULL END AS daily_save_velocity,
        CASE WHEN ${liveMasterPinPredicateSql(sql, 'ump')} THEN ws_vel.daily_save_velocity ELSE NULL END AS calculated_daily_velocity,
        CASE WHEN ${liveMasterPinPredicateSql(sql, 'ump')} THEN ws_vel.daily_repin_velocity ELSE NULL END AS daily_repin_velocity,
        CASE WHEN ${liveMasterPinPredicateSql(sql, 'ump')} THEN ws_vel.delta_saves_24h ELSE NULL END AS delta_saves_24h,
        CASE WHEN ${liveMasterPinPredicateSql(sql, 'ump')} THEN ws_vel.delta_repins_24h ELSE NULL END AS delta_repins_24h,
        ws_vel.is_day1_blocked,
        ksp.vacuum_opportunity_score,
        COALESCE(ump.alt_text, '') AS seo_alt_text,
        COALESCE(ump.visual_annotations, '[]'::jsonb) AS annotations,
        COALESCE(NULLIF(ump.dominant_color, ''), '#888888') AS dominant_color,
        ump.created_at_pinterest,
        COALESCE(NULLIF(ump.creation_method, ''), 'pinterest_platform') AS creation_method,
        COALESCE(ump.metadata, '{}'::jsonb) AS metadata,
        ksp.updated_at AS created_at
      FROM displaced_ksp ksp
      JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
      LEFT JOIN ws_pin_anchors pa ON pa.pin_id = ksp.pin_id
      LEFT JOIN LATERAL (SELECT COALESCE(pa.anchor_date, (ksp.first_seen_at AT TIME ZONE 'UTC')::date) AS anchor_date) resolved_anchor ON TRUE
      ${velLateralSql}
      ORDER BY ksp.vacuum_opportunity_score DESC NULLS LAST, COALESCE(ksp.last_known_rank, ksp.last_known_guest_rank) ASC NULLS LAST;
    `,
    sql`
      SELECT COUNT(*)::int AS total
      FROM keyword_serp_positions ksp
      WHERE ksp.workspace_id = ${wid}
        AND ksp.keyword_id = ${kid}
        AND ksp.is_displaced = TRUE
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ${kid} AND kip.pin_id = ksp.pin_id
        );
    `,
    sql`
      SELECT
        COALESCE(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY ump.save_count), 500)::numeric AS median_saves,
        COUNT(*) FILTER (WHERE ump.is_linkless = TRUE OR ump.clean_domain IS NULL)::int AS domainless_top10
      FROM keyword_serp_positions ksp
      JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
      WHERE ksp.workspace_id = ${wid}
        AND ksp.keyword_id = ${kid}
        AND ksp.is_displaced = FALSE
        AND (ksp.rank_position <= 10 OR ksp.guest_rank_position <= 10)
        AND ${liveMasterPinPredicateSql(sql, 'ump')};
    `
  ]);

  const rows = Array.isArray(rawRows) ? rawRows : [];
  const cntRow = cntRows?.[0];
  const activeStatsRow = activeStatsRows?.[0];

  const medianTop10Saves = Math.max(100, Number(activeStatsRow?.median_saves || 500));
  const domainlessTop10Count = Math.max(0, Number(activeStatsRow?.domainless_top10 || 0));

  for (const pin of rows) {
    formatDisplacedPinRow(pin, { domainlessTop10Count, medianTop10Saves });
  }

  return {
    success: true,
    keyword_id: kid,
    total: cntRow?.total || rows.length,
    pins: rows
  };
}

/**
 * Canonical SERP Tombstone & Position Removal Helper.
 * Atomically records tombstones in keyword_ignored_pins and removes matching (keyword_id, pin_id)
 * rows from keyword_serp_positions so deleted/pruned pins never resurrect on future crawls.
 */
export async function ignoreAndRemoveSerpPin(sql, {
  pairs = null,
  keywordId = null,
  pinId = null,
  reason = 'manual_user_deletion',
  workspaceId = null,
  inTransaction = false
} = {}) {
  if (!sql) return { deletedCount: 0, deletedPinIds: [], pairs: [] };

  const rawList = Array.isArray(pairs)
    ? pairs
    : (keywordId != null && pinId != null ? [{ keyword_id: keywordId, pin_id: pinId }] : []);

  const dedupMap = new Map();
  for (const item of rawList) {
    const kid = Number(item?.keyword_id ?? item?.keywordId ?? item?.kid);
    const pid = String(item?.pin_id ?? item?.pinId ?? item?.pid ?? '').trim();
    const itemReason = String(item?.ignored_reason || item?.reason || reason || 'manual_user_deletion');
    if (Number.isInteger(kid) && kid > 0 && pid) {
      dedupMap.set(`${kid}:${pid}`, {
        keyword_id: kid,
        pin_id: pid,
        ignored_reason: itemReason
      });
    }
  }

  const normalizedPairs = Array.from(dedupMap.values()).sort(
    (a, b) => (a.keyword_id - b.keyword_id) || a.pin_id.localeCompare(b.pin_id)
  );
  if (normalizedPairs.length === 0) {
    return { deletedCount: 0, deletedPinIds: [], pairs: [] };
  }

  if (workspaceId !== null && workspaceId !== undefined) {
    const uniqueKids = Array.from(new Set(normalizedPairs.map((p) => p.keyword_id)));
    for (const targetKid of uniqueKids) {
      await assertKeywordInWorkspace(sql, targetKid, workspaceId);
    }
  }

  const wid = (Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0) ? Number(workspaceId) : 1;
  const execInTx = (fn) => (inTransaction ? fn(sql) : runInTx(sql, fn));

  if (normalizedPairs.length === 1) {
    const [{ keyword_id: kid, pin_id: pid, ignored_reason: ignReason }] = normalizedPairs;
    const deletedRows = await execInTx(async (tx) => {
      await tx`
        INSERT INTO keyword_ignored_pins (workspace_id, keyword_id, pin_id, ignored_reason, ignored_at)
        VALUES (${wid}, ${kid}, ${pid}, ${ignReason}, NOW())
        ON CONFLICT (workspace_id, keyword_id, pin_id) DO UPDATE SET
          ignored_reason = EXCLUDED.ignored_reason,
          ignored_at = NOW();
      `;

      return await tx`
        DELETE FROM keyword_serp_positions
        WHERE workspace_id = ${wid} AND keyword_id = ${kid} AND pin_id = ${pid}
        RETURNING keyword_id, pin_id;
      `;
    });

    return {
      deletedCount: Array.isArray(deletedRows) ? deletedRows.length : 0,
      deletedPinIds: Array.from(new Set(
        (Array.isArray(deletedRows) ? deletedRows : [])
          .map((r) => String(r?.pin_id || '').trim())
          .filter(Boolean)
      )),
      pairs: normalizedPairs
    };
  }

  const deletedRows = await execInTx(async (tx) => {
    await tx`
      INSERT INTO keyword_ignored_pins (workspace_id, keyword_id, pin_id, ignored_reason, ignored_at)
      SELECT ${wid}, x.keyword_id, x.pin_id, x.ignored_reason, NOW()
      FROM jsonb_to_recordset(${jsonbParam(tx, normalizedPairs)}) AS x(
        keyword_id int,
        pin_id text,
        ignored_reason text
      )
      ORDER BY x.keyword_id ASC, x.pin_id ASC
      ON CONFLICT (workspace_id, keyword_id, pin_id) DO UPDATE SET
        ignored_reason = EXCLUDED.ignored_reason,
        ignored_at = NOW();
    `;

    return await tx`
      DELETE FROM keyword_serp_positions ksp
      USING jsonb_to_recordset(${jsonbParam(tx, normalizedPairs)}) AS x(
        keyword_id int,
        pin_id text,
        ignored_reason text
      )
      WHERE ksp.workspace_id = ${wid}
        AND ksp.keyword_id = x.keyword_id
        AND ksp.pin_id = x.pin_id
      RETURNING ksp.keyword_id, ksp.pin_id;
    `;
  });

  return {
    deletedCount: Array.isArray(deletedRows) ? deletedRows.length : 0,
    deletedPinIds: Array.from(new Set(
      (Array.isArray(deletedRows) ? deletedRows : [])
        .map((r) => String(r?.pin_id || '').trim())
        .filter(Boolean)
    )),
    pairs: normalizedPairs
  };
}
