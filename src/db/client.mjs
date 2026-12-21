/**
 * Unified PostgreSQL Client (Native VPS PostgreSQL SSOT)
 * Direct, zero-proxy postgres.js connection pool for the Unified Single-Database Architecture.
 */

import postgres from 'postgres';
import { sanitizeForJsonb } from '../utils.mjs';
import { buildPostgresClientOptions } from './client-config.mjs';
import {
  isTransientPgConnectionError,
  isStatementTimeoutError,
  isRetryablePgLockError,
  withDbRetry
} from './retry.mjs';
import {
  CLIENT_POOL_METRICS,
  getGlobalQueryMetrics,
  attachTransactionBridge
} from './tx-bridge.mjs';

export {
  isTransientPgConnectionError,
  isStatementTimeoutError,
  isRetryablePgLockError,
  withDbRetry
};

let sharedClient = null;
let sharedDsn = null;

function clearSharedClientIfMatching(pgClient, wrappedClient) {
  if (sharedClient === pgClient || sharedClient === wrappedClient) {
    sharedClient = null;
    sharedDsn = null;
  }
}

/**
 * Sanitizes a JS value (stripping null bytes & lone surrogates, handling BigInt/Date/cycles)
 * and binds it as a typed JSONB parameter (`OID 3802`) via `sql.json(clean)` when available,
 * or falls back to `JSON.stringify(clean)` for minimal mocks without `.json()`.
 *
 * @param {Function|null|undefined} sql
 * @param {unknown} value
 * @returns {unknown}
 */
export function jsonbParam(sql, value) {
  if (value === null || value === undefined) return null;
  const clean = sanitizeForJsonb(value);
  if (sql && typeof sql.json === 'function') {
    return sql.json(clean);
  }
  return JSON.stringify(clean);
}

/**
 * Creates a clean direct postgres.js client for the Unified Single-Database system.
 *
 * @param {string} dsn - PostgreSQL connection string
 * @param {object} [options] - Connection pool options
 * @returns {Function} postgres.js SQL tag function
 */
export function createSqlClient(dsn, options = {}) {
  const cleanDsn = String(
    dsn ||
    (typeof process !== 'undefined' ? process.env?.DATABASE_URL : '') ||
    ''
  ).trim();

  if (!cleanDsn) {
    throw new Error('[db/client] DATABASE_URL is required to initialize the PostgreSQL client.');
  }

  const pgClient = postgres(cleanDsn, buildPostgresClientOptions(cleanDsn, options));
  return attachTransactionBridge(pgClient, options.retry, { onEnd: clearSharedClientIfMatching });
}

/**
 * Returns the shared singleton PostgreSQL client for the active process.
 *
 * @param {object} [env] - Optional environment bindings
 * @param {object} [options] - Optional client creation options (e.g. `{ applicationName }`)
 * @returns {Function}
 */
export function getSqlClient(env = null, options = {}) {
  if (env?.SQL_CLIENT) {
    return env.SQL_CLIENT;
  }

  const dsn = String(
    env?.DATABASE_URL ||
    (typeof process !== 'undefined' ? process.env?.DATABASE_URL : '') ||
    ''
  ).trim();

  if (sharedClient) {
    const isEnded = Boolean(CLIENT_POOL_METRICS.get(sharedClient)?.ended);
    if (!isEnded && sharedDsn === dsn) {
      return sharedClient;
    }
    try {
      if (!isEnded && typeof sharedClient.end === 'function') {
        sharedClient.end({ timeout: 5 }).catch(() => {});
      }
    } catch (_) {}
    sharedClient = null;
    sharedDsn = null;
  }

  const clientOpts = options && typeof options === 'object' ? { ...options } : {};
  if (!clientOpts.applicationName && env?.APPLICATION_NAME) {
    clientOpts.applicationName = env.APPLICATION_NAME;
  }
  sharedClient = createSqlClient(dsn, clientOpts);
  sharedDsn = dsn;
  return sharedClient;
}

/**
 * Returns real-time connection pool and query telemetry metrics.
 *
 * @param {Function} [client] - Optional postgres client instance
 * @returns {{ active: number, idle: number, waiting: number, max: number, total_executed: number }}
 */
export function getPoolStats(client = null) {
  const { activeQueryCount, totalQueryCount } = getGlobalQueryMetrics();
  const targetClient = client || sharedClient;
  if (!targetClient) {
    return { active: 0, idle: 0, waiting: 0, max: 0, total_executed: totalQueryCount };
  }
  const isCi = typeof process !== 'undefined' && Boolean(process.env?.GITHUB_ACTIONS);
  const defaultMax = isCi ? 3 : 15;
  const envMax = Number(typeof process !== 'undefined' ? process.env?.PG_POOL_MAX : undefined);
  const rawFallbackMax = Number.isFinite(envMax) && envMax > 0 ? Math.floor(envMax) : defaultMax;
  const fallbackMax = isCi ? Math.max(1, Math.min(rawFallbackMax, 4)) : Math.max(1, rawFallbackMax);
  const rawMax = Number(targetClient.options?.max);
  const max = Number.isFinite(rawMax) && rawMax > 0 ? Math.floor(rawMax) : fallbackMax;

  const metrics = CLIENT_POOL_METRICS.get(targetClient);
  const inFlight = metrics ? Math.max(0, metrics.inFlight) : Math.max(0, activeQueryCount);
  const totalExecuted = metrics ? metrics.totalExecuted : totalQueryCount;
  const ended = Boolean(metrics?.ended);
  const active = Math.min(max, inFlight);
  const waiting = Math.max(0, inFlight - max);
  const idle = ended ? 0 : Math.max(0, max - active);

  return {
    active,
    idle,
    waiting,
    max,
    total_executed: totalExecuted
  };
}

/**
 * Gracefully drains the shared PostgreSQL connection pool.
 *
 * @param {object} [options]
 * @param {number} [options.timeout=5] - Seconds before timing out connection draining
 * @returns {Promise<void>}
 */
export async function drainSqlClient({ timeout = 5 } = {}) {
  if (sharedClient) {
    const client = sharedClient;
    sharedClient = null;
    sharedDsn = null;
    if (typeof client.end === 'function') {
      await client.end({ timeout });
    }
  }
}

/**
 * Returns the currently initialized shared PostgreSQL client if active and not ended,
 * without creating a new connection pool.
 */
export function getActiveSqlClient() {
  if (!sharedClient) return null;
  if (CLIENT_POOL_METRICS.get(sharedClient)?.ended) {
    sharedClient = null;
    sharedDsn = null;
    return null;
  }
  return sharedClient;
}

/**
 * Executes `fn(tx)` inside a PostgreSQL transaction when `sql.begin` is supported,
 * otherwise runs `fn(sql)` directly (for lightweight mock SQL functions in unit tests).
 *
 * @template T
 * @param {Function} sql
 * @param {(tx: Function) => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function runInTx(sql, fn) {
  if (typeof fn !== 'function') {
    throw new TypeError('runInTx requires a callback function');
  }
  if (sql && typeof sql.begin === 'function') {
    return await sql.begin(async (tx) => fn(tx));
  }
  return await fn(sql);
}

/**
 * Executes `fn(tx)` inside a retryable PostgreSQL transaction using `sql?.noRetry || sql`
 * with full-jitter exponential backoff on server-aborted lock/deadlock/serialization SQLSTATEs
 * (`40P01`, `55P03`, `40001`) and pre-callback transient connection drops (`53300`/`08*`).
 * Degrades cleanly on active `tx` handles (`.savepoint` without `.begin`) and bare unit-test mocks.
 *
 * @template T
 * @param {Function} sql
 * @param {(tx: Function) => Promise<T>} fn
 * @param {object} [options]
 * @returns {Promise<T>}
 */
export async function runInRetryableTx(sql, fn, options = {}) {
  if (typeof fn !== 'function') {
    throw new TypeError('runInRetryableTx requires a callback function');
  }
  const txSql = sql?.noRetry || sql;
  if (txSql && typeof txSql.begin !== 'function' && typeof txSql.savepoint === 'function') {
    return await fn(txSql);
  }
  return await withDbRetry(() => runInTx(txSql, fn), {
    maxRetries: 4,
    baseDelayMs: 120,
    maxDelayMs: 2500,
    retryOnLockConflict: true,
    fullJitter: true,
    ...options
  });
}

/**
 * Executes `fn(sp)` inside a PostgreSQL SAVEPOINT when supported by `tx`,
 * rolling back to the savepoint on error without poisoning the outer transaction.
 *
 * @template T
 * @param {Function} tx
 * @param {string} name - Safe SQL identifier for the savepoint
 * @param {(sp: Function) => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function runInSavepoint(tx, name, fn) {
  if (typeof fn !== 'function') {
    throw new TypeError('runInSavepoint requires a callback function');
  }
  const cleanName = String(name || 'sp_step').trim();
  if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/.test(cleanName)) {
    throw new Error(`Unsafe PostgreSQL savepoint name: ${String(name)}`);
  }
  if (tx && typeof tx.savepoint === 'function') {
    return await tx.savepoint(cleanName, async (sp) => fn(sp));
  }
  if (tx && typeof tx.unsafe === 'function') {
    await tx.unsafe(`SAVEPOINT ${cleanName}`);
    try {
      const res = await fn(tx);
      await tx.unsafe(`RELEASE SAVEPOINT ${cleanName}`);
      return res;
    } catch (err) {
      await tx.unsafe(`ROLLBACK TO SAVEPOINT ${cleanName}`).catch(() => {});
      throw err;
    }
  }
  return await fn(tx);
}
