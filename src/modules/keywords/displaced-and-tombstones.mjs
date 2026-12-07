/**
 * Keyword Displaced SERP Vault, Vacuum Opportunity Scoring & Tombstone Removal Service
 * Extracted from src/modules/keywords/service.mjs
 *
 * Pure leaf module within src/modules/keywords/ (zero sibling imports) so
 * serp-dossier-service.mjs and folders-crud.mjs depend downward cleanly with zero cycles.
 */

import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { serpWorkspaceVelocityLateralSql } from '../../lib/sql-guards.mjs';
import { jsonbParam, runInTx } from '../../db/client.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import {
  decodeWireTextOnce,
  isWireDecoded,
  markWireDecoded,
  sanitizeHttpUrl,
  sanitizeWireAnnotations,
  sanitizeWireMetadata
} from '../../domain/wire-sanitizer.mjs';

export function sanitizeVisualAnnotationsWire(raw) {
  return Array.isArray(raw) ? sanitizeWireAnnotations(raw) : raw;
}

/**
 * Calculates continuous Decay- & Competition-Adjusted SERP Vacuum Opportunity Score (0..100)
 */
export function computeVacuumOpportunityScore({ lastKnownRank = 30, domainlessTop10Count = 0, saveCount = 0, medianTop10Saves = 100 } = {}) {
  const rank = Math.max(1, Number(lastKnownRank || 30));
  const rankScore = 55.0 * Math.exp(-0.045 * (rank - 1));
  const domainlessGapScore = Math.min(25, Number(domainlessTop10Count || 0) * 8);
  const savesRatio = Number(saveCount || 0) / Math.max(100, Number(medianTop10Saves || 100));
  const compScore = Math.min(20, Math.round(15.0 * savesRatio));
  return Math.min(100, Math.max(10, Math.round(rankScore + domainlessGapScore + compScore)));
}

/**
 * Slims heavy universal_master_pins.metadata JSONB (~2.4 KiB/pin) down to the exact
 * allowlist consumed by SERP Matrix, Cards, Intelligence, and Pin Row UIs.
 */
export function slimSerpPinMetadata(rawMeta) {
  if (!rawMeta || typeof rawMeta !== 'object' || Array.isArray(rawMeta)) return {};
  const metaDecoded = isWireDecoded(rawMeta);
  const slim = {};
  const scalarKeys = [
    'pin_age_days', 'format', 'aspect_ratio', 'aspect_ratio_tier',
    'is_new', 'rank_delta', 'prev_rank', 'baseline_date',
    'is_deleted', 'status', 'raw_saves', 'repin_count',
    'board_name', 'creation_method', 'method', 'created_at', 'created_at_pinterest'
  ];
  for (const k of scalarKeys) {
    if (rawMeta[k] !== undefined && rawMeta[k] !== null && rawMeta[k] !== '') {
      slim[k] = k === 'board_name' ? decodeWireTextOnce(rawMeta[k], metaDecoded) : rawMeta[k];
    }
  }
  if (rawMeta.deltas && typeof rawMeta.deltas === 'object' && !Array.isArray(rawMeta.deltas)) {
    slim.deltas = sanitizeWireMetadata(rawMeta.deltas, { parseJson: false });
  }
  if (rawMeta.pinner && typeof rawMeta.pinner === 'object') {
    const p = rawMeta.pinner;
    const pinnerDecoded = metaDecoded || isWireDecoded(p);
    const slimPinner = {};
    if (p.username) slimPinner.username = p.username;
    if (p.full_name) slimPinner.full_name = decodeWireTextOnce(p.full_name, pinnerDecoded);
    if (p.follower_count !== undefined && p.follower_count !== null) slimPinner.follower_count = p.follower_count;
    if (p.image_small_url) {
      const safeAvatar = sanitizeHttpUrl(toSafePrimitiveString(p.image_small_url));
      if (safeAvatar) slimPinner.image_small_url = safeAvatar;
    }
    if (Object.keys(slimPinner).length > 0) slim.pinner = markWireDecoded(slimPinner);
  }
  return markWireDecoded(slim);
}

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
  // Currently all non-ignored displaced pins have status 'displaced_active'
  if (cleanStatus && cleanStatus !== 'ALL' && cleanStatus !== 'displaced_active') {
    return {
      success: true,
      keyword_id: kid,
      total: 0,
      pins: []
    };
  }
  // Bound page size to <= 500 displaced pins per query
  const lim = Math.min(500, Math.max(1, Number(limit) || 500));
  const off = Math.max(0, Number(offset) || 0);

  const { selectColsSql: wsVelSelectSql, joinLateralSql: wsVelLateralSql } = serpWorkspaceVelocityLateralSql(sql, {
    includeCalculatedAlias: true
  });
  // Query keyword_serp_positions joined with universal_master_pins in parallel (surface real DB errors)
  const [rawRows, cntRows, activeStatsRows] = await Promise.all([
    sql`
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
        ${wsVelSelectSql},
        ksp.vacuum_opportunity_score,
        COALESCE(ump.alt_text, '') AS seo_alt_text,
        COALESCE(ump.visual_annotations, '[]'::jsonb) AS annotations,
        COALESCE(NULLIF(ump.dominant_color, ''), '#888888') AS dominant_color,
        ump.created_at_pinterest,
        COALESCE(NULLIF(ump.creation_method, ''), 'pinterest_platform') AS creation_method,
        COALESCE(ump.metadata, '{}'::jsonb) AS metadata,
        ksp.updated_at AS created_at
      FROM keyword_serp_positions ksp
      JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
      ${wsVelLateralSql}
      WHERE ksp.workspace_id = ${wid}
        AND ksp.keyword_id = ${kid}
        AND ksp.is_displaced = TRUE
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ${kid} AND kip.pin_id = ksp.pin_id
        )
      ORDER BY ksp.vacuum_opportunity_score DESC NULLS LAST, COALESCE(ksp.last_known_rank, ksp.last_known_guest_rank) ASC NULLS LAST
      LIMIT ${lim} OFFSET ${off};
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
        AND (ksp.rank_position <= 10 OR ksp.guest_rank_position <= 10);
    `
  ]);

  const rows = Array.isArray(rawRows) ? rawRows : [];
  const cntRow = cntRows?.[0];
  const activeStatsRow = activeStatsRows?.[0];

  const medianTop10Saves = Math.max(100, Number(activeStatsRow?.median_saves || 500));
  const domainlessTop10Count = Math.max(0, Number(activeStatsRow?.domainless_top10 || 0));

  // Calculate live deltas and continuous vacuum opportunity score for each pin
  for (const pin of rows) {
    pin.save_count = pin.save_count != null ? Number(pin.save_count) : (pin.current_saves != null ? Number(pin.current_saves) : null);
    pin.repin_count = pin.repin_count != null ? Number(pin.repin_count) : (pin.current_repins != null ? Number(pin.current_repins) : null);
    pin.comment_count = pin.comment_count != null ? Number(pin.comment_count) : (pin.current_comments != null ? Number(pin.current_comments) : null);
    pin.share_count = pin.share_count != null ? Number(pin.share_count) : (pin.current_shares != null ? Number(pin.current_shares) : null);
    if (pin.daily_save_velocity === undefined && pin.calculated_velocity !== undefined) {
      pin.daily_save_velocity = pin.calculated_velocity != null ? Number(pin.calculated_velocity) : null;
    } else if (pin.daily_save_velocity !== null && pin.daily_save_velocity !== undefined) {
      pin.daily_save_velocity = Number(pin.daily_save_velocity);
    }
    pin.guest_seen_count = Number(pin.guest_seen_count || 0);
    pin.last_known_guest_rank = pin.last_known_guest_rank != null ? Number(pin.last_known_guest_rank) : null;
    pin.current_saves = pin.save_count;
    pin.current_repins = pin.repin_count;
    pin.current_comments = pin.comment_count;
    pin.current_shares = pin.share_count;
    pin.destination_url = sanitizeHttpUrl(toSafePrimitiveString(pin.destination_url));
    pin.image_url = sanitizeHttpUrl(toSafePrimitiveString(pin.image_url));
    if (Array.isArray(pin.annotations)) pin.annotations = sanitizeVisualAnnotationsWire(pin.annotations);
    if (pin.title != null) pin.title = decodeHtmlEntities(pin.title);
    if (pin.description != null) pin.description = decodeHtmlEntities(pin.description);
    if (pin.seo_alt_text != null) pin.seo_alt_text = decodeHtmlEntities(pin.seo_alt_text);
    const rawBoardName = pin.board_name || pin.metadata?.board_name || null;
    pin.board_name = rawBoardName != null ? decodeHtmlEntities(rawBoardName) : null;
    pin.creation_method = pin.creation_method || pin.metadata?.creation_method || pin.metadata?.method || null;
    pin.created_at_pinterest = pin.created_at_pinterest || pin.metadata?.created_at_pinterest || pin.metadata?.created_at || null;
    pin.metadata = slimSerpPinMetadata(pin.metadata);
    markWireDecoded(pin);

    if (!pin.vacuum_opportunity_score || pin.vacuum_opportunity_score === 0) {
      pin.vacuum_opportunity_score = computeVacuumOpportunityScore({
        lastKnownRank: pin.last_known_rank ?? pin.last_known_guest_rank ?? 30,
        domainlessTop10Count,
        saveCount: pin.save_count,
        medianTop10Saves
      });
    }
  }

  return {
    success: true,
    keyword_id: kid,
    total: cntRow?.total || rows.length,
    pins: rows
  };
}

/**
 * Canonical SERP Tombstone & Position Removal Helper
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
