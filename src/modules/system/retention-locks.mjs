/**
 * src/modules/system/retention-locks.mjs
 *
 * Layer-4 Unified Per-Workspace & Global Retention Concurrency Guard (`<= 160 NL`, 0 SCCs).
 * Combines a per-workspace in-process mutex (`WeakMap<object, Set<number>>`) with PostgreSQL 16
 * session advisory locks on a dedicated `reservedConn` (`RETENTION_LOCK_CLASS_ID = 706165910`).
 */

import { isFatalPgSqlError } from '../../db/retry.mjs';
import { parseStrictPositiveInt } from '../../lib/validators.mjs';

export const RETENTION_LOCK_CLASS_ID = 706165910;

const DEFAULT_SCOPE_KEY = Object.freeze({});
const IN_PROCESS_LOCKS = new WeakMap();

function resolveScopeObject(scopeKey, sql) {
  const base = scopeKey || sql || null;
  const cand = base?.noRetry || base;
  return (cand && (typeof cand === 'object' || typeof cand === 'function')) ? cand : DEFAULT_SCOPE_KEY;
}

function findBusyInProcessId(set, wid) {
  if (!set || set.size === 0) return null;
  if (wid === null) return set.values().next().value ?? 0;
  if (set.has(0)) return 0;
  return set.has(wid) ? wid : null;
}

function makeAcquiredLock(releaseFn) {
  let released = false;
  return { acquired: true, release: async () => { if (!released) { released = true; await releaseFn(); } } };
}

/** Synchronous in-process busy check (`WS1` never blocks `WS2`; global sweep `0` blocks all). */
export function isRetentionBusyInProcess(scopeKey, workspaceId = null) {
  const set = IN_PROCESS_LOCKS.get(resolveScopeObject(scopeKey, null));
  if (!set || set.size === 0) return false;
  if (workspaceId === null || workspaceId === undefined) return set.size > 0;
  const wid = parseStrictPositiveInt(workspaceId);
  return wid !== null && (set.has(0) || set.has(wid));
}

/** Acquires the per-workspace in-process mutex and PG16 session advisory lock(s). */
export async function acquireRetentionLock(sql, { workspaceId = null, scopeKey = null } = {}) {
  const wid = (workspaceId === null || workspaceId === undefined) ? null : parseStrictPositiveInt(workspaceId);
  if (workspaceId !== null && workspaceId !== undefined && wid === null) {
    throw Object.assign(new RangeError('Invalid workspaceId for retention lock.'), { status: 400, statusCode: 400, code: 'BAD_REQUEST' });
  }

  const rawSql = sql?.noRetry || sql;
  const scopeObj = resolveScopeObject(scopeKey, rawSql);
  const existingSet = IN_PROCESS_LOCKS.get(scopeObj);
  const busyId = findBusyInProcessId(existingSet, wid);
  if (busyId !== null) return { acquired: false, reason: 'in_process', busyWorkspaceId: busyId };

  const set = existingSet || new Set();
  if (!existingSet) IN_PROCESS_LOCKS.set(scopeObj, set);
  const inProcessKey = wid ?? 0;
  set.add(inProcessKey);

  let inProcessCleared = false;
  const clearInProcess = () => {
    if (inProcessCleared) return;
    inProcessCleared = true;
    set.delete(inProcessKey);
    if (set.size === 0) IN_PROCESS_LOCKS.delete(scopeObj);
  };

  if (!rawSql || typeof rawSql !== 'function') return makeAcquiredLock(clearInProcess);

  if (typeof rawSql.reserve === 'function') {
    let reservedConn = null;
    let connReleased = false;
    const lockedIds = [];
    const teardownReserved = async () => {
      try {
        if (reservedConn) {
          for (let i = lockedIds.length - 1; i >= 0; i -= 1) {
            const id = lockedIds[i];
            await reservedConn`SELECT pg_advisory_unlock(${RETENTION_LOCK_CLASS_ID}, ${id});`.catch(() => {});
          }
          lockedIds.length = 0;
          if (!connReleased && typeof reservedConn.release === 'function') {
            connReleased = true;
            try {
              await reservedConn.release();
            } catch (_) {}
          }
        }
      } finally {
        clearInProcess();
      }
    };

    const failContended = async (busyWorkspaceId) => {
      await teardownReserved();
      return { acquired: false, reason: 'advisory_lock', busyWorkspaceId };
    };
    const tryLockReserved = async (id) => {
      const rows = await reservedConn`SELECT pg_try_advisory_lock(${RETENTION_LOCK_CLASS_ID}, ${id}) AS locked;`;
      if (rows?.[0]?.locked !== true) return false;
      lockedIds.push(id);
      return true;
    };

    try {
      reservedConn = await rawSql.reserve();
      if (wid !== null) {
        if (!(await tryLockReserved(wid))) return await failContended(wid);
      } else {
        if (!(await tryLockReserved(0))) return await failContended(0);
        const wsRows = await reservedConn`SELECT id FROM public.workspaces ORDER BY id ASC;`;
        const wsIds = Array.from(new Set(
          (Array.isArray(wsRows) ? wsRows : []).map((r) => parseStrictPositiveInt(r?.id)).filter((id) => id !== null)
        )).sort((a, b) => a - b);
        for (const wId of wsIds) {
          if (!(await tryLockReserved(wId))) return await failContended(wId);
        }
      }
      return makeAcquiredLock(teardownReserved);
    } catch (err) {
      await teardownReserved();
      if (isFatalPgSqlError(err)) throw err;
      throw err;
    }
  }

  if (typeof rawSql.savepoint === 'function') return makeAcquiredLock(clearInProcess);

  const lockObjId = wid !== null ? wid : 0;
  try {
    const rows = await rawSql`SELECT pg_try_advisory_lock(${RETENTION_LOCK_CLASS_ID}, ${lockObjId}) AS locked;`;
    if (rows?.[0]?.locked === false) {
      clearInProcess();
      return { acquired: false, reason: 'advisory_lock', busyWorkspaceId: lockObjId };
    }
  } catch (err) {
    clearInProcess();
    if (isFatalPgSqlError(err)) throw err;
    throw err;
  }

  return makeAcquiredLock(async () => {
    try {
      await rawSql`SELECT pg_advisory_unlock(${RETENTION_LOCK_CLASS_ID}, ${lockObjId});`.catch(() => {});
    } finally {
      clearInProcess();
    }
  });
}
