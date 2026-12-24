/**
 * Canonical Relational Creator Dismissals SQL Builders & Atomic Write Helpers
 * (`src/modules/workspaces/creator-dismissals-sql.mjs`)
 *
 * Layer-3 pure leaf (`< 230 NL`, 0 SCCs) backed by `public.workspace_dismissed_creators`
 * (`UNIQUE NULLS NOT DISTINCT (workspace_id, folder_id, username)`).
 * Imports ONLY `../../domain/normalizers.mjs`, `../../lib/validators.mjs`,
 * `../../lib/sql-guards.mjs`, and `./settings-helpers.mjs`.
 */

import { normalizePinterestUsername } from '../../domain/normalizers.mjs';
import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import {
  assertSafeSqlColumn,
  assertSafeTableAlias,
  makeRawSqlFragment
} from '../../lib/sql-guards.mjs';
import { parsePositiveWorkspaceId } from './settings-helpers.mjs';

function resolveOptionalColumnExpr(rawExpr) {
  if (rawExpr === null || rawExpr === undefined || String(rawExpr).trim() === '') return null;
  return assertSafeSqlColumn(rawExpr);
}

function buildInlineParameterizedFrag(sql, strings, values) {
  if (values.length === 0) {
    return makeRawSqlFragment(sql, strings[0]);
  }
  if (typeof sql === 'function' && typeof sql.unsafe === 'function') {
    const tpl = Object.freeze(Object.assign([...strings], { raw: [...strings] }));
    return sql(tpl, ...values);
  }
  const text = strings.reduce(
    (acc, part, idx) => acc + part + (idx < values.length ? `$${idx + 1}` : ''),
    ''
  );
  return {
    __sqlFrag: true,
    __isSqlFragment: true,
    text,
    values,
    strings,
    raw: strings,
    args: values,
    toString: () => strings.reduce(
      (acc, part, idx) => acc + part + (idx < values.length ? values[idx] : ''),
      ''
    )
  };
}

/**
 * Emits a correlated `NOT EXISTS` anti-join excluding creators dismissed either at the
 * workspace level (`folder_id IS NULL`) or for the specific campaign folder (`folder_id = <fid>`).
 */
export function buildFolderNotDismissedCreatorSql(sql, {
  workspaceId = null,
  folderId = null,
  workspaceIdExpr = null,
  folderIdExpr = null,
  usernameExpr,
  alias = 'wdc'
} = {}) {
  const a = assertSafeTableAlias(alias);
  const userCol = assertSafeSqlColumn(usernameExpr);
  const wsCol = resolveOptionalColumnExpr(workspaceIdExpr);
  const fidCol = resolveOptionalColumnExpr(folderIdExpr);

  let wid = null;
  if (!wsCol) {
    wid = parsePositiveWorkspaceId(workspaceId);
    if (!wid) {
      throw new TypeError('buildFolderNotDismissedCreatorSql requires a valid workspaceId or workspaceIdExpr');
    }
  }

  let fid = null;
  if (!fidCol && folderId !== null && folderId !== undefined) {
    fid = parseStrictPositiveInt(folderId);
    if (!fid) {
      throw new TypeError(`Invalid folderId for buildFolderNotDismissedCreatorSql: ${JSON.stringify(folderId)}`);
    }
  }

  const strings = [`NOT EXISTS (SELECT 1 FROM workspace_dismissed_creators ${a} WHERE ${a}.workspace_id = `];
  const values = [];

  if (wsCol) {
    strings[strings.length - 1] += wsCol;
  } else {
    values.push(wid);
    strings.push('');
  }

  strings[strings.length - 1] += ` AND ${a}.username = ${userCol}`;

  if (fidCol) {
    strings[strings.length - 1] += ` AND (${a}.folder_id IS NULL OR ${a}.folder_id = ${fidCol}))`;
  } else if (fid !== null) {
    strings[strings.length - 1] += ` AND (${a}.folder_id IS NULL OR ${a}.folder_id = `;
    values.push(fid);
    strings.push('))');
  } else {
    strings[strings.length - 1] += ` AND ${a}.folder_id IS NULL)`;
  }

  return buildInlineParameterizedFrag(sql, strings, values);
}

/**
 * Emits a correlated `NOT EXISTS` anti-join for global multi-workspace `(workspace_id, folder_id, username)`
 * discovery tuples where `folder_id` may be `NULL` (unfoldered/watchlist) or a positive campaign folder ID.
 */
export function buildTupleNotDismissedCreatorSql(sql, {
  workspaceIdExpr,
  folderIdExpr,
  usernameExpr,
  alias = 'wdc'
} = {}) {
  const a = assertSafeTableAlias(alias);
  const wsCol = assertSafeSqlColumn(workspaceIdExpr);
  const fidCol = assertSafeSqlColumn(folderIdExpr);
  const userCol = assertSafeSqlColumn(usernameExpr);
  return makeRawSqlFragment(
    sql,
    `NOT EXISTS (SELECT 1 FROM workspace_dismissed_creators ${a} WHERE ${a}.workspace_id = ${wsCol} AND ${a}.username = ${userCol} AND (${a}.folder_id IS NULL OR (${fidCol} IS NOT NULL AND ${a}.folder_id = ${fidCol})))`
  );
}

/**
 * Acquires transaction-scoped PostgreSQL advisory locks (`pg_advisory_xact_lock`) for
 * `(workspaceId, username)` pairs in deterministic ascending order to serialize concurrent
 * creator dismissals against in-flight campaign auto-linking (`P2-3`).
 *
 * Accepts a single username string or an array of username strings; normalizes via
 * `normalizePinterestUsername`, deduplicates, and sorts ASC.
 */
export async function lockCreatorDismissalTx(tx, workspaceId, usernames) {
  const wid = parsePositiveWorkspaceId(workspaceId);
  if (!wid || typeof tx !== 'function') return [];
  const rawList = Array.isArray(usernames) ? usernames : [usernames];
  const sorted = Array.from(new Set(
    rawList
      .map((u) => normalizePinterestUsername(u))
      .filter((u) => u && u.length <= 128)
  )).sort((a, b) => (a < b ? -1 : (a > b ? 1 : 0)));
  if (sorted.length === 0) return [];
  await tx`
    SELECT pg_advisory_xact_lock(2147000101, hashtext(${wid}::text || ':' || ordered.u))
    FROM (
      SELECT u, ord
      FROM UNNEST(${sorted}::text[]) WITH ORDINALITY AS t(u, ord)
      ORDER BY ord ASC
    ) ordered;
  `;
  return sorted;
}

/**
 * Atomically records a workspace-wide creator dismissal (`folder_id = NULL`).
 */
export async function dismissCreatorInWorkspace(sqlOrTx, workspaceId, username) {
  const wid = parsePositiveWorkspaceId(workspaceId);
  const clean = normalizePinterestUsername(username);
  if (!wid || !clean || clean.length > 128 || typeof sqlOrTx !== 'function') return false;
  await sqlOrTx`
    INSERT INTO workspace_dismissed_creators (workspace_id, folder_id, username)
    VALUES (${wid}, NULL, ${clean})
    ON CONFLICT (workspace_id, folder_id, username) DO NOTHING;
  `;
  return true;
}

/**
 * Atomically records a campaign-folder-scoped creator dismissal (`folder_id = fid`).
 */
export async function dismissCreatorInFolder(sqlOrTx, workspaceId, folderId, username) {
  const wid = parsePositiveWorkspaceId(workspaceId);
  const fid = parseStrictPositiveInt(folderId);
  const clean = normalizePinterestUsername(username);
  if (!wid || !fid || !clean || clean.length > 128 || typeof sqlOrTx !== 'function') return false;
  await sqlOrTx`
    INSERT INTO workspace_dismissed_creators (workspace_id, folder_id, username)
    VALUES (${wid}, ${fid}, ${clean})
    ON CONFLICT (workspace_id, folder_id, username) DO NOTHING;
  `;
  return true;
}

/**
 * Atomically clears creator dismissal(s) upon explicit operator re-tracking:
 * - When `folderId` is a positive integer: clears both workspace-wide (`folder_id IS NULL`)
 *   and that campaign's (`folder_id = fid`) dismissal while preserving unrelated folders.
 * - When `folderId` is null: clears only the workspace-wide (`folder_id IS NULL`) dismissal.
 */
export async function clearCreatorDismissal(sqlOrTx, workspaceId, username, { folderId = null } = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId);
  const clean = normalizePinterestUsername(username);
  if (!wid || !clean || clean.length > 128 || typeof sqlOrTx !== 'function') return false;
  const fid = parseStrictPositiveInt(folderId);
  if (fid) {
    await sqlOrTx`
      DELETE FROM workspace_dismissed_creators
      WHERE workspace_id = ${wid}
        AND username = ${clean}
        AND (folder_id IS NULL OR folder_id = ${fid});
    `;
  } else {
    await sqlOrTx`
      DELETE FROM workspace_dismissed_creators
      WHERE workspace_id = ${wid}
        AND username = ${clean}
        AND folder_id IS NULL;
    `;
  }
  return true;
}
