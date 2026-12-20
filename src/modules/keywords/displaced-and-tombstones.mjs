/**
 * Keyword Displaced SERP Vault, Workspace Ownership Guards & Tombstone Removal Service (`< 390 LOC`)
 * Extracted from src/modules/keywords/service.mjs; formatting & scoring helpers live in `./displaced-helpers.mjs`.
 */

import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { deriveDisplacedOrigin } from '../../domain/dual-serp-origin.mjs';
import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql
} from '../workspaces/workspace-velocity-sql.mjs';
import { jsonbParam, runInTx } from '../../db/client.mjs';
import {
  sanitizeVisualAnnotationsWire,
  slimSerpPinMetadata,
  formatDisplacedPinRow
} from './displaced-helpers.mjs';

export {
  sanitizeVisualAnnotationsWire,
  slimSerpPinMetadata
};

function statusError(status, message) {
  return Object.assign(new Error(message), { status });
}

/**
 * Fail-closed ownership guard verifying that `keywordId` belongs to `workspaceId` via either
 * `keyword_folder_items` (grouped in a workspace folder) OR `workspace_keywords` (ungrouped).
 * Symmetric across ALL workspaces (`WS1 === WSN`).
 */
export async function assertKeywordInWorkspace(sql, keywordId, workspaceId) {
  const kid = parseStrictPositiveInt(keywordId);
  const wid = parseStrictPositiveInt(workspaceId);
  if (kid === null) throw statusError(400, 'Valid numeric keyword ID is required.');
  if (wid === null) throw statusError(400, 'Valid numeric workspace ID is required.');
  if (!sql || typeof sql !== 'function') throw statusError(404, `Keyword ${kid} not found in workspace ${wid}.`);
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
  const owned = row && 'owned' in row ? Boolean(row.owned) : Boolean(row && (row.keyword_id || row.id));
  if (!owned) throw statusError(404, `Keyword ${kid} not found in workspace ${wid}.`);
  return { keyword_id: kid, owned: true, otherWorkspaceCount: Number(row?.other_workspace_count || 0) };
}

/**
 * Batched fail-closed keyword ownership guard (`O(1)` DB query for `N` IDs).
 * Preserves exact input-order 400/404 Error parity with `assertKeywordInWorkspace`.
 */
export async function assertKeywordsInWorkspace(sql, keywordIds = [], workspaceId) {
  const wid = parseStrictPositiveInt(workspaceId);
  if (wid === null) throw statusError(400, 'Valid numeric workspace ID is required.');
  if (!Array.isArray(keywordIds) || keywordIds.length === 0) return [];
  const normalizedIds = keywordIds.map((rawId) => {
    const kid = parseStrictPositiveInt(rawId);
    if (kid === null) throw statusError(400, 'Valid numeric keyword ID is required.');
    return kid;
  });
  if (normalizedIds.length === 1) return [await assertKeywordInWorkspace(sql, normalizedIds[0], wid)];
  if (!sql || typeof sql !== 'function') throw statusError(404, `Keyword ${normalizedIds[0]} not found in workspace ${wid}.`);
  const uniqueIds = Array.from(new Set(normalizedIds));
  const rows = await sql`
    SELECT DISTINCT kfi.keyword_id
    FROM keyword_folder_items kfi
    JOIN keyword_folders kf ON kf.id = kfi.folder_id
    WHERE kf.workspace_id = ${wid} AND kfi.keyword_id = ANY(${uniqueIds}::int[])
    UNION
    SELECT DISTINCT wk.keyword_id
    FROM workspace_keywords wk
    WHERE wk.workspace_id = ${wid} AND wk.keyword_id = ANY(${uniqueIds}::int[]);
  `;
  const ownedSet = new Set((Array.isArray(rows) ? rows : []).map((r) => Number(r?.keyword_id)).filter((n) => n > 0));
  for (const kid of normalizedIds) {
    if (!ownedSet.has(kid)) throw statusError(404, `Keyword ${kid} not found in workspace ${wid}.`);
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

  const {
    limit = 10, offset = 0, status = 'ALL', filter = 'all', vault_filter = null,
    q = '', format = 'ALL', sort = '', tag = '', domain = '', creator = '',
    workspaceId = null, skipOwnershipCheck = false
  } = options;
  if (!skipOwnershipCheck && workspaceId !== null && workspaceId !== undefined) {
    await assertKeywordInWorkspace(sql, kid, workspaceId);
  }
  const wid = (Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0) ? Number(workspaceId) : 1;
  const cleanStatus = String(status || 'ALL').trim();
  const rawFilter = String(vault_filter || filter || 'all').trim().toLowerCase();
  const vaultFilter = (rawFilter === 'resolved' || rawFilter === 'unresolved') ? rawFilter : 'all';
  if (cleanStatus && cleanStatus !== 'ALL' && cleanStatus !== 'displaced_active') {
    return {
      success: true, keyword_id: kid, filter: vaultFilter,
      total: 0, all_total: 0, resolved_total: 0, unresolved_total: 0, displaced_unresolved_total: 0,
      limit: 10, offset: 0, page: 1, total_pages: 1, pins: []
    };
  }
  const lim = Math.min(500, Math.max(1, Number(limit) || 10));
  const off = Math.max(0, Number(offset) || 0);
  const qClean = String(q || '').trim().toLowerCase();
  const qPat = qClean ? `%${qClean.replace(/[\\%_]/g, '\\$&')}%` : null;
  const domClean = String(domain || '').trim().toLowerCase().replace(/^www\./, '');
  const creatorClean = String(creator || '').replace(/^@+/, '').trim().toLowerCase();
  const tagList = String(tag || '').split(/[|,]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
  const fmtRaw = String(format || 'ALL').trim().toUpperCase();
  const fmtClean = ['STANDARD IMAGE', 'VIDEO PIN', 'IDEA PIN', 'PRODUCT PIN', 'CAROUSEL'].includes(fmtRaw) ? fmtRaw : 'ALL';
  const sortRaw = String(sort || '').trim().toLowerCase();
  const sortClean = ['rank', 'velocity', 'saves', 'age', 'vacuum'].includes(sortRaw) ? sortRaw : 'vacuum';
  const hasResFilter = Boolean(qPat || domClean || creatorClean || tagList.length > 0 || fmtClean !== 'ALL');
  const unresExcluded = Boolean(tagList.length > 0 || (fmtClean !== 'ALL' && fmtClean !== 'STANDARD IMAGE'));
  const qResSql = qPat ? sql`AND (LOWER(COALESCE(ump.title,'')) LIKE ${qPat} ESCAPE '\\' OR LOWER(COALESCE(ump.clean_domain,'')) LIKE ${qPat} ESCAPE '\\' OR LOWER(COALESCE(ump.board_name,'')) LIKE ${qPat} ESCAPE '\\' OR LOWER(COALESCE(ump.creator_username,'')) LIKE ${qPat} ESCAPE '\\' OR LOWER(COALESCE(ump.metadata->'pinner'->>'full_name','')) LIKE ${qPat} ESCAPE '\\' OR ksp.pin_id::text LIKE ${qPat} ESCAPE '\\')` : sql``;
  const domResSql = domClean ? sql`AND REGEXP_REPLACE(LOWER(COALESCE(ump.clean_domain,'')), '^www\\.', '') = ${domClean}` : sql``;
  const creResSql = creatorClean ? sql`AND (LOWER(REGEXP_REPLACE(COALESCE(ump.creator_username,''), '^@+', '')) = ${creatorClean} OR LOWER(COALESCE(ump.metadata->'pinner'->>'full_name','')) = ${creatorClean})` : sql``;
  const tagResSql = tagList.length > 0 ? sql`AND NOT EXISTS (SELECT 1 FROM UNNEST(${tagList}::text[]) req(t) WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(ump.visual_annotations,'[]'::jsonb)) va WHERE LOWER(COALESCE(va->>'name', va->>'label', va->>'tag', TRIM(BOTH '"' FROM va::text))) = req.t))` : sql``;
  const fmtResSql = fmtClean === 'VIDEO PIN' ? sql`AND ump.is_video = TRUE`
    : (fmtClean === 'PRODUCT PIN' ? sql`AND ump.is_product = TRUE`
      : (fmtClean === 'CAROUSEL' ? sql`AND (COALESCE((ump.metadata->>'is_carousel')::boolean, FALSE) = TRUE OR LOWER(COALESCE(ump.creation_method,'')) LIKE '%carousel%')`
        : (fmtClean === 'IDEA PIN' ? sql`AND ump.is_linkless = TRUE AND (LOWER(COALESCE(ump.creation_method,'')) IN ('idea_pin','story_pin') OR UPPER(COALESCE(ump.metadata->>'format','')) = 'IDEA PIN')`
          : (fmtClean === 'STANDARD IMAGE' ? sql`AND COALESCE(ump.is_video, FALSE) = FALSE AND COALESCE(ump.is_product, FALSE) = FALSE` : sql``))));
  const resJoinUmpSql = (hasResFilter || sortClean === 'saves' || sortClean === 'age') ? sql`JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id` : sql``;
  const resCteOrderSql = sortClean === 'saves' ? sql`ORDER BY ump.save_count DESC NULLS LAST, COALESCE(ksp.last_known_rank, ksp.last_known_guest_rank) ASC NULLS LAST LIMIT ${lim} OFFSET ${off}`
    : (sortClean === 'age' ? sql`ORDER BY ump.created_at_pinterest DESC NULLS LAST, ksp.displaced_date DESC NULLS LAST LIMIT ${lim} OFFSET ${off}`
      : (sortClean === 'rank' ? sql`ORDER BY LEAST(COALESCE(ksp.last_known_rank, 999), COALESCE(ksp.last_known_guest_rank, 999)) ASC, ksp.vacuum_opportunity_score DESC NULLS LAST LIMIT ${lim} OFFSET ${off}`
        : (sortClean === 'velocity' ? sql`` : sql`ORDER BY ksp.vacuum_opportunity_score DESC NULLS LAST, COALESCE(ksp.last_known_rank, ksp.last_known_guest_rank) ASC NULLS LAST LIMIT ${lim} OFFSET ${off}`)));
  const resOuterOrderSql = sortClean === 'velocity' ? sql`ORDER BY CASE WHEN NOT ws_vel.is_tombstoned THEN ws_vel.daily_save_velocity ELSE NULL END DESC NULLS LAST, ump.save_count DESC NULLS LAST LIMIT ${lim} OFFSET ${off}`
    : (sortClean === 'saves' ? sql`ORDER BY ump.save_count DESC NULLS LAST, COALESCE(ksp.last_known_rank, ksp.last_known_guest_rank) ASC NULLS LAST`
      : (sortClean === 'age' ? sql`ORDER BY ump.created_at_pinterest DESC NULLS LAST, ksp.displaced_date DESC NULLS LAST`
        : (sortClean === 'rank' ? sql`ORDER BY LEAST(COALESCE(ksp.last_known_rank, 999), COALESCE(ksp.last_known_guest_rank, 999)) ASC, ksp.vacuum_opportunity_score DESC NULLS LAST`
          : sql`ORDER BY ksp.vacuum_opportunity_score DESC NULLS LAST, COALESCE(ksp.last_known_rank, ksp.last_known_guest_rank) ASC NULLS LAST`)));
  const unresFilterSql = unresExcluded ? sql`AND FALSE` : sql`
    ${qPat ? sql`AND (LOWER(COALESCE(ksgu.title,'')) LIKE ${qPat} ESCAPE '\\' OR LOWER(COALESCE(ksgu.clean_domain,ksgu.domain,'')) LIKE ${qPat} ESCAPE '\\' OR LOWER(COALESCE(ksgu.board_name,'')) LIKE ${qPat} ESCAPE '\\' OR LOWER(COALESCE(ksgu.creator_username,'')) LIKE ${qPat} ESCAPE '\\')` : sql``}
    ${domClean ? sql`AND REGEXP_REPLACE(LOWER(COALESCE(ksgu.clean_domain,ksgu.domain,'')), '^www\\.', '') = ${domClean}` : sql``}
    ${creatorClean ? sql`AND LOWER(REGEXP_REPLACE(COALESCE(ksgu.creator_username,''), '^@+', '')) = ${creatorClean}` : sql``}`;
  const unresOrderSql = sortClean === 'saves' ? sql`ksgu.save_count DESC NULLS LAST, ksgu.last_known_guest_rank ASC NULLS LAST`
    : (sortClean === 'rank' ? sql`ksgu.last_known_guest_rank ASC NULLS LAST, ksgu.displaced_date DESC NULLS LAST`
      : sql`ksgu.displaced_date DESC NULLS LAST, ksgu.last_known_guest_rank ASC NULLS LAST`);

  const anchorsCteSql = buildWorkspacePinAdmissionAnchorsCteSql(sql, {
    wid, pinIdsCteName: 'displaced_ksp', pinIdColumn: 'pin_id', anchorCteName: 'ws_pin_anchors'
  });
  const velLateralSql = buildWorkspaceDailyVelocityLateralSql(sql, {
    pinIdExpr: 'ksp.pin_id', umpAlias: 'ump', anchorDateCol: 'resolved_anchor.anchor_date', lateralAlias: 'ws_vel'
  });

  const resolvedQuery = () => sql`
    WITH displaced_ksp AS (
      SELECT
        ksp.keyword_id, ksp.pin_id, ksp.last_known_rank, ksp.last_known_guest_rank,
        ksp.guest_seen_count, ksp.guest_first_seen_at, ksp.guest_last_seen_at, ksp.auth_last_seen_at,
        ksp.serp_presence, ksp.first_seen_at, ksp.displaced_date,
        ksp.vacuum_opportunity_score, ksp.updated_at
      FROM keyword_serp_positions ksp
      ${resJoinUmpSql}
      WHERE ksp.workspace_id = ${wid} AND ksp.keyword_id = ${kid} AND ksp.is_displaced = TRUE
        AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ${kid} AND kip.pin_id = ksp.pin_id)
        ${qResSql} ${domResSql} ${creResSql} ${tagResSql} ${fmtResSql}
      ${resCteOrderSql}
    ),
    ${anchorsCteSql}
    SELECT
      'resolved'::text AS vault_kind, ksp.keyword_id, ksp.pin_id, NULL::text AS image_signature,
      ump.title, COALESCE(ump.clean_domain, '') AS domain, ump.destination_url, ump.image_url,
      ump.creator_username, ump.board_name, ksp.last_known_rank, ksp.last_known_guest_rank,
      ksp.guest_seen_count, ksp.guest_first_seen_at, ksp.guest_last_seen_at, ksp.auth_last_seen_at, ksp.serp_presence,
      ksp.first_seen_at, ksp.displaced_date, ump.pin_status, ump.deleted_at,
      ump.save_count AS current_saves, ump.save_count, ump.repin_count AS current_repins, ump.repin_count,
      ump.comment_count AS current_comments, ump.comment_count, ump.share_count AS current_shares, ump.share_count,
      CASE WHEN NOT ws_vel.is_tombstoned THEN ws_vel.daily_save_velocity ELSE NULL END AS daily_save_velocity,
      CASE WHEN NOT ws_vel.is_tombstoned THEN ws_vel.daily_save_velocity ELSE NULL END AS calculated_daily_velocity,
      CASE WHEN NOT ws_vel.is_tombstoned THEN ws_vel.daily_repin_velocity ELSE NULL END AS daily_repin_velocity,
      CASE WHEN NOT ws_vel.is_tombstoned THEN ws_vel.delta_saves_24h ELSE NULL END AS delta_saves_24h,
      CASE WHEN NOT ws_vel.is_tombstoned THEN ws_vel.delta_repins_24h ELSE NULL END AS delta_repins_24h,
      ws_vel.is_day1_blocked, ksp.vacuum_opportunity_score,
      COALESCE(ump.alt_text, '') AS seo_alt_text, COALESCE(ump.visual_annotations, '[]'::jsonb) AS annotations,
      COALESCE(NULLIF(ump.dominant_color, ''), '#888888') AS dominant_color, ump.created_at_pinterest,
      COALESCE(ump.is_product, FALSE) AS is_product, COALESCE(ump.is_video, FALSE) AS is_video,
      COALESCE(NULLIF(ump.creation_method, ''), 'pinterest_platform') AS creation_method,
      ump.last_scraped_at, COALESCE(ump.metadata, '{}'::jsonb) AS metadata, ksp.updated_at AS created_at
    FROM displaced_ksp ksp
    JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
    LEFT JOIN ws_pin_anchors pa ON pa.pin_id = ksp.pin_id
    LEFT JOIN LATERAL (SELECT COALESCE(pa.anchor_date, (ksp.first_seen_at AT TIME ZONE 'UTC')::date) AS anchor_date) resolved_anchor ON TRUE
    ${velLateralSql}
    ${resOuterOrderSql};
  `;

  const unresolvedQuery = (uLim = lim, uOff = off) => sql`
    SELECT
      'unresolved'::text AS vault_kind, ksgu.keyword_id, NULL::text AS pin_id, ksgu.image_signature,
      ksgu.title, COALESCE(ksgu.clean_domain, ksgu.domain, '') AS domain, ksgu.destination_url, ksgu.image_url,
      ksgu.creator_username, ksgu.board_name, NULL::int AS last_known_rank, ksgu.last_known_guest_rank,
      ksgu.guest_seen_count, ksgu.first_seen_at AS guest_first_seen_at, ksgu.last_seen_at AS guest_last_seen_at,
      NULL::timestamptz AS auth_last_seen_at, 'guest_unresolved'::text AS serp_presence, ksgu.first_seen_at,
      ksgu.displaced_date, 'live'::text AS pin_status,
      ksgu.save_count AS current_saves, ksgu.save_count, ksgu.repin_count AS current_repins, ksgu.repin_count,
      NULL::int AS current_comments, NULL::int AS comment_count, NULL::int AS current_shares, NULL::int AS share_count,
      NULL::double precision AS daily_save_velocity, NULL::double precision AS calculated_daily_velocity,
      NULL::double precision AS daily_repin_velocity, NULL::int AS delta_saves_24h, NULL::int AS delta_repins_24h,
      TRUE AS is_day1_blocked, NULL::double precision AS vacuum_opportunity_score,
      ''::text AS seo_alt_text, '[]'::jsonb AS annotations,
      COALESCE(NULLIF(ksgu.dominant_color, ''), '#888888') AS dominant_color, NULL::timestamptz AS created_at_pinterest,
      FALSE AS is_product, FALSE AS is_video,
      'pinterest_platform'::text AS creation_method, ksgu.last_seen_at AS last_scraped_at,
      '{}'::jsonb AS metadata, ksgu.updated_at AS created_at
    FROM keyword_serp_guest_unresolved ksgu
    WHERE ksgu.workspace_id = ${wid} AND ksgu.keyword_id = ${kid} AND ksgu.is_displaced = TRUE
      ${unresFilterSql}
    ORDER BY ${unresOrderSql}
    LIMIT ${uLim} OFFSET ${uOff};
  `;

  const [resolvedRowsRaw, initialUnresolvedRaw, cntRows, activeStatsRows] = await Promise.all([
    vaultFilter === 'unresolved' ? Promise.resolve([]) : resolvedQuery(),
    vaultFilter === 'unresolved' ? unresolvedQuery(lim, off) : Promise.resolve(null),
    sql`
      WITH displaced_union AS (
        SELECT 'resolved'::text AS kind
        FROM keyword_serp_positions ksp
        ${hasResFilter ? sql`JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id` : sql``}
        WHERE ksp.workspace_id = ${wid} AND ksp.keyword_id = ${kid} AND ksp.is_displaced = TRUE
          AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ${kid} AND kip.pin_id = ksp.pin_id)
          ${qResSql} ${domResSql} ${creResSql} ${tagResSql} ${fmtResSql}
        UNION ALL
        SELECT 'unresolved'::text AS kind
        FROM keyword_serp_guest_unresolved ksgu
        WHERE ksgu.workspace_id = ${wid} AND ksgu.keyword_id = ${kid} AND ksgu.is_displaced = TRUE
          ${unresFilterSql}
      )
      SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE kind = 'resolved')::int AS resolved_total, COUNT(*) FILTER (WHERE kind = 'unresolved')::int AS unresolved_total
      FROM displaced_union;
    `,
    sql`
      SELECT
        COALESCE(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY ump.save_count), 500)::numeric AS median_saves,
        COUNT(*) FILTER (WHERE ump.is_linkless = TRUE OR ump.clean_domain IS NULL)::int AS domainless_top10
      FROM keyword_serp_positions ksp
      JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
      WHERE ksp.workspace_id = ${wid} AND ksp.keyword_id = ${kid} AND ksp.is_displaced = FALSE
        AND (ksp.rank_position <= 10 OR ksp.guest_rank_position <= 10)
        AND ${liveMasterPinPredicateSql(sql, 'ump')};
    `
  ]);

  const safeResolvedRaw = Array.isArray(resolvedRowsRaw) ? resolvedRowsRaw : [];
  let unresolvedRowsRaw = initialUnresolvedRaw;
  if (vaultFilter === 'all') {
    const remainingLim = lim - safeResolvedRaw.length;
    const cntResTotal = Number(cntRows?.[0]?.resolved_total ?? safeResolvedRaw.length);
    if (remainingLim > 0) {
      const unresOff = Math.max(0, off - cntResTotal);
      unresolvedRowsRaw = await unresolvedQuery(remainingLim, unresOff);
    } else {
      unresolvedRowsRaw = [];
    }
  }

  const activeStatsRow = activeStatsRows?.[0];
  const medianTop10Saves = Math.max(100, Number(activeStatsRow?.median_saves || 500));
  const domainlessTop10Count = Math.max(0, Number(activeStatsRow?.domainless_top10 || 0));

  const parsePosRank = (v) => (v !== null && v !== undefined && v !== '' && typeof v !== 'boolean' && Number.isFinite(Number(v)) && Number(v) >= 1 ? Number(v) : null);
  const resolvedRows = (Array.isArray(resolvedRowsRaw) ? resolvedRowsRaw : []).map((pin) => {
    const out = { ...pin, is_displaced: true, vault_kind: 'resolved', is_unresolved_guest: false };
    formatDisplacedPinRow(out, { domainlessTop10Count, medianTop10Saves });
    return out;
  });
  const unresolvedRows = (Array.isArray(unresolvedRowsRaw) ? unresolvedRowsRaw : []).map((u) => ({
    ...u, is_displaced: true, vault_kind: 'unresolved', is_unresolved_guest: true, is_deleted: false, deleted_status: null,
    last_known_rank: null, last_known_guest_rank: parsePosRank(u.last_known_guest_rank),
    displaced_origin: deriveDisplacedOrigin({ ...u, is_displaced: true, vault_kind: 'unresolved' }),
    title: u.title != null ? decodeHtmlEntities(String(u.title)) : '',
    board_name: u.board_name != null ? decodeHtmlEntities(String(u.board_name)) : '',
    destination_url: sanitizeHttpUrl(toSafePrimitiveString(u.destination_url)),
    image_url: sanitizeHttpUrl(toSafePrimitiveString(u.image_url)),
    save_count: u.save_count != null ? Number(u.save_count) : null,
    repin_count: u.repin_count != null ? Number(u.repin_count) : null,
    guest_seen_count: Number(u.guest_seen_count || 1)
  }));

  const rows = vaultFilter === 'resolved'
    ? resolvedRows
    : (vaultFilter === 'unresolved' ? unresolvedRows : [...resolvedRows, ...unresolvedRows].slice(0, lim));

  const cntRow = cntRows?.[0] || {};
  const resolvedTotal = Number(cntRow.resolved_total ?? resolvedRows.length);
  const unresolvedTotal = Number(cntRow.unresolved_total ?? unresolvedRows.length);
  const allTotal = Number(cntRow.total ?? (resolvedTotal + unresolvedTotal));
  const selectedTotal = vaultFilter === 'resolved' ? resolvedTotal : (vaultFilter === 'unresolved' ? unresolvedTotal : allTotal);

  return {
    success: true, keyword_id: kid, filter: vaultFilter,
    total: selectedTotal, all_total: allTotal, resolved_total: resolvedTotal,
    unresolved_total: unresolvedTotal, displaced_unresolved_total: unresolvedTotal,
    limit: lim, offset: off, page: Math.floor(off / lim) + 1, total_pages: Math.max(1, Math.ceil(selectedTotal / lim)),
    pins: rows
  };
}

/**
 * Canonical SERP Tombstone & Position Removal Helper.
 * Atomically records tombstones in keyword_ignored_pins and removes matching (keyword_id, pin_id)
 * rows from keyword_serp_positions so deleted/pruned pins never resurrect on future crawls.
 */
export async function ignoreAndRemoveSerpPinForTest(sql, {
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
    await assertKeywordsInWorkspace(sql, uniqueKids, workspaceId);
  }

  const wid = (Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0) ? Number(workspaceId) : 1;
  const execInTx = (fn) => (inTransaction ? fn(sql) : runInTx(sql, fn));

  const deletedRows = await execInTx(async (tx) => {
    if (normalizedPairs.length === 1) {
      const [{ keyword_id: kid, pin_id: pid, ignored_reason: ignReason }] = normalizedPairs;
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
    }
    await tx`
      INSERT INTO keyword_ignored_pins (workspace_id, keyword_id, pin_id, ignored_reason, ignored_at)
      SELECT ${wid}, x.keyword_id, x.pin_id, x.ignored_reason, NOW()
      FROM jsonb_to_recordset(${jsonbParam(tx, normalizedPairs)}) AS x(keyword_id int, pin_id text, ignored_reason text)
      ORDER BY x.keyword_id ASC, x.pin_id ASC
      ON CONFLICT (workspace_id, keyword_id, pin_id) DO UPDATE SET
        ignored_reason = EXCLUDED.ignored_reason,
        ignored_at = NOW();
    `;
    return await tx`
      DELETE FROM keyword_serp_positions ksp
      USING jsonb_to_recordset(${jsonbParam(tx, normalizedPairs)}) AS x(keyword_id int, pin_id text, ignored_reason text)
      WHERE ksp.workspace_id = ${wid} AND ksp.keyword_id = x.keyword_id AND ksp.pin_id = x.pin_id
      RETURNING ksp.keyword_id, ksp.pin_id;
    `;
  });

  const safeDeleted = Array.isArray(deletedRows) ? deletedRows : [];
  return {
    deletedCount: safeDeleted.length,
    deletedPinIds: Array.from(new Set(safeDeleted.map((r) => String(r?.pin_id || '').trim()).filter(Boolean))),
    pairs: normalizedPairs
  };
}
