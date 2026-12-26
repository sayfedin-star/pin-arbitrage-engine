/**
 * Canonical Relational Campaign Pin Dismissals SQL Builders & Batch Lookup Helpers
 * (`src/modules/workspaces/campaign-dismissals-sql.mjs`)
 *
 * Layer-3 pure leaf (`<= 160 NL`, 0 SCCs, imports strictly `L0..L1`) backed by
 * `public.campaign_dismissed_pins` (`PRIMARY KEY (workspace_id, folder_id, pin_id)`).
 * Authoritative SSOT for all folder-scoped pin dismissal read/exclusion predicates
 * across `postgres.js`, `fragSqlAdapter` / `sqlFrag`, and offline mock SQL harnesses.
 */

import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { assertSafeSqlColumn, assertSafeTableAlias } from '../../lib/sql-guards.mjs';
import { buildSqlOrFrag } from '../../lib/sql-fragments.mjs';

const DEFAULT_BATCH_CHUNK_SIZE = 500;

function resolveOptionalColumnExpr(rawExpr) {
  if (rawExpr === null || rawExpr === undefined || String(rawExpr).trim() === '') return null;
  return assertSafeSqlColumn(rawExpr);
}

function normalizePinIdList(pinIds) {
  if (!Array.isArray(pinIds) || pinIds.length === 0) return [];
  return Array.from(new Set(
    pinIds
      .filter((id) => typeof id === 'string' || typeof id === 'number')
      .map((id) => String(id).trim())
      .filter(Boolean)
  )).sort((a, b) => (a < b ? -1 : (a > b ? 1 : 0)));
}

/**
 * Emits an index-backed correlated `NOT EXISTS` (or `EXISTS` when `negate: false`) predicate
 * against `campaign_dismissed_pins` over `(workspace_id, folder_id, pin_id)`.
 * Supports both literal IDs (`workspaceId`, `folderId`, `pinId`) and validated column expressions
 * (`workspaceIdExpr`, `folderIdExpr`, `pinIdExpr`) across `postgres.js`, `fragSqlAdapter`, and mocks.
 */
export function buildCampaignNotDismissedPinSql(sql, {
  workspaceId = null,
  workspaceIdExpr = null,
  folderId = null,
  folderIdExpr = null,
  pinId = null,
  pinIdExpr = null,
  alias = 'cdp',
  negate = true
} = {}) {
  const a = assertSafeTableAlias(alias);
  const wsCol = resolveOptionalColumnExpr(workspaceIdExpr);
  const fidCol = resolveOptionalColumnExpr(folderIdExpr);
  const pinCol = resolveOptionalColumnExpr(pinIdExpr);

  let wid = null;
  if (!wsCol) {
    wid = parseStrictPositiveInt(workspaceId);
    if (!wid) {
      throw new TypeError('buildCampaignNotDismissedPinSql requires a valid workspaceId or workspaceIdExpr');
    }
  }

  let fid = null;
  if (!fidCol) {
    fid = parseStrictPositiveInt(folderId);
    if (!fid) {
      throw new TypeError('buildCampaignNotDismissedPinSql requires a valid folderId or folderIdExpr');
    }
  }

  let cleanPinId = null;
  if (!pinCol) {
    const rawPin = pinId !== null && pinId !== undefined ? String(pinId).trim() : '';
    if (!rawPin) {
      throw new TypeError('buildCampaignNotDismissedPinSql requires a valid pinId or pinIdExpr');
    }
    cleanPinId = rawPin;
  }

  const quant = negate === false ? 'EXISTS' : 'NOT EXISTS';
  return buildSqlOrFrag(sql, (t, raw) => {
    const wsRef = wsCol ? raw(wsCol) : wid;
    const fidRef = fidCol ? raw(fidCol) : fid;
    const pinRef = pinCol ? raw(pinCol) : cleanPinId;
    return t`${raw(quant)} (SELECT 1 FROM campaign_dismissed_pins ${raw(a)} WHERE ${raw(`${a}.workspace_id`)} = ${wsRef} AND ${raw(`${a}.folder_id`)} = ${fidRef} AND ${raw(`${a}.pin_id`)} = ${pinRef})`;
  });
}

/**
 * Emits a NULL-safe folder-scoped exclusion predicate for `workspace_newborn_pins`:
 * - When `folderId` is a positive integer: excludes `(ws, folderId, <wnp>.pin_id)` directly.
 * - When `folderId` is `null`/`undefined`: emits `(<wnp>.folder_id IS NULL OR NOT EXISTS ...)`
 *   so unfoldered newborn pins (`folder_id IS NULL`) are NEVER suppressed by dismissals in unrelated folders.
 * When both `workspaceId` and `workspaceIdExpr` are omitted, correlates against `<wnp>.workspace_id`.
 */
export function buildNewbornNotDismissedPinSql(sql, {
  workspaceId = null,
  workspaceIdExpr = null,
  folderId = null,
  wnpAlias = 'wnp',
  alias = 'cdp'
} = {}) {
  const w = assertSafeTableAlias(wnpAlias);
  const a = assertSafeTableAlias(alias);
  const wsCol = resolveOptionalColumnExpr(workspaceIdExpr);
  const hasWsLiteral = workspaceId !== null && workspaceId !== undefined && workspaceId !== '';
  const effWsExpr = (!wsCol && !hasWsLiteral) ? `${w}.workspace_id` : wsCol;

  if (folderId !== null && folderId !== undefined && folderId !== '') {
    const fid = parseStrictPositiveInt(folderId);
    if (!fid) {
      throw new TypeError(`Invalid folderId for buildNewbornNotDismissedPinSql: ${JSON.stringify(folderId)}`);
    }
    return buildCampaignNotDismissedPinSql(sql, {
      workspaceId: hasWsLiteral ? workspaceId : null,
      workspaceIdExpr: effWsExpr,
      folderId: fid,
      pinIdExpr: `${w}.pin_id`,
      alias: a
    });
  }

  return buildSqlOrFrag(sql, (t, raw) => {
    const notDism = buildCampaignNotDismissedPinSql(t, {
      workspaceId: hasWsLiteral ? workspaceId : null,
      workspaceIdExpr: effWsExpr,
      folderIdExpr: `${w}.folder_id`,
      pinIdExpr: `${w}.pin_id`,
      alias: a
    });
    return t`(${raw(`${w}.folder_id`)} IS NULL OR ${notDism})`;
  });
}

/**
 * Emits a composable `SELECT pin_id FROM campaign_dismissed_pins` fragment for single-roundtrip
 * `UNION` checks (e.g. combining dismissed pins with non-live master tombstones inside a transaction).
 */
export function buildCampaignDismissedPinIdsSelectSql(sql, { workspaceId, folderId, pinIds = [] } = {}) {
  const wid = parseStrictPositiveInt(workspaceId);
  const fid = parseStrictPositiveInt(folderId);
  const cleanIds = normalizePinIdList(pinIds);
  if (!wid || !fid || cleanIds.length === 0) {
    return buildSqlOrFrag(sql, (t) => t`SELECT NULL::varchar(64) AS pin_id WHERE FALSE`);
  }
  return buildSqlOrFrag(
    sql,
    (t) => t`SELECT pin_id FROM campaign_dismissed_pins WHERE workspace_id = ${wid} AND folder_id = ${fid} AND pin_id = ANY(${cleanIds}::text[])`
  );
}

/**
 * Executes a chunked batch PK lookup of dismissed `pin_id`s in `(workspaceId, folderId)`.
 * Short-circuits with `0` SQL queries when `folderId` is missing/invalid or `pinIds` is empty.
 */
export async function queryCampaignDismissedPinIds(sql, {
  workspaceId,
  folderId,
  pinIds = [],
  chunkSize = DEFAULT_BATCH_CHUNK_SIZE
} = {}) {
  const dismissedSet = new Set();
  if (typeof sql !== 'function') return dismissedSet;
  const wid = parseStrictPositiveInt(workspaceId);
  const fid = parseStrictPositiveInt(folderId);
  const cleanIds = normalizePinIdList(pinIds);
  if (!wid || !fid || cleanIds.length === 0) return dismissedSet;
  const step = Math.max(1, Math.min(2000, Math.trunc(Number(chunkSize) || DEFAULT_BATCH_CHUNK_SIZE)));
  for (let offset = 0; offset < cleanIds.length; offset += step) {
    const chunk = cleanIds.slice(offset, offset + step);
    const rows = await sql`
      SELECT pin_id
      FROM campaign_dismissed_pins
      WHERE workspace_id = ${wid}
        AND folder_id = ${fid}
        AND pin_id = ANY(${chunk}::text[]);
    `;
    for (const row of (Array.isArray(rows) ? rows : [])) {
      const pid = String(row?.pin_id || '').trim();
      if (pid) dismissedSet.add(pid);
    }
  }
  return dismissedSet;
}
