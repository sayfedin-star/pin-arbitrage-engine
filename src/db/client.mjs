/**
 * Unified PostgreSQL Client (Native VPS PostgreSQL SSOT)
 * Direct, zero-proxy postgres.js connection pool for the Unified Single-Database Architecture.
 */

import net from 'node:net';
import postgres from 'postgres';
import { sanitizeForJsonb } from '../utils.mjs';
import { isReadOnlyQuery } from './sql-readonly.mjs';
import { isTransientPgConnectionError, isStatementTimeoutError, withDbRetry } from './retry.mjs';
import {
  CLIENT_POOL_METRICS,
  getGlobalQueryMetrics,
  attachTransactionBridge
} from './tx-bridge.mjs';

export {
  isReadOnlyQuery,
  isTransientPgConnectionError,
  isStatementTimeoutError,
  withDbRetry,
  attachTransactionBridge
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
 * Computes a ±20% jittered connection max_lifetime (in seconds) to prevent
 * thundering-herd pool reconnect storms when all connections expire simultaneously.
 *
 * @param {number|null|false} baseSeconds
 * @param {() => number} [jitterFn=Math.random]
 * @returns {number|null|false}
 */
export function applyLifetimeJitter(baseSeconds, jitterFn = Math.random) {
  if (baseSeconds === null || baseSeconds === false) return baseSeconds;
  const base = Number(baseSeconds);
  if (!Number.isFinite(base) || base <= 0) return 0;
  const rawRand = typeof jitterFn === 'function' ? Number(jitterFn()) : Math.random();
  const clampedRand = Number.isFinite(rawRand) ? Math.min(1, Math.max(0, rawRand)) : 0.5;
  // Maps [0, 1] -> [0.8, 1.2] (±20% jitter)
  const factor = 0.8 + (clampedRand * 0.4);
  return Math.max(1, Math.round(base * factor));
}

function resolveApplicationName(options = {}) {
  const raw = String(
    options.applicationName ||
    options.connection?.application_name ||
    (typeof process !== 'undefined' ? process.env?.PGAPPNAME : '') ||
    'pae-node'
  ).trim();
  return (raw || 'pae-node').slice(0, 63);
}

function isLoopbackPgHost(rawHost) {
  if (typeof rawHost !== 'string') return false;
  const h = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!h) return false;
  if (h === 'localhost' || h === '::1' || h === '0:0:0:0:0:0:0:1') return true;
  if (h.startsWith('::ffff:')) {
    const mapped = h.slice(7);
    if (net.isIPv4(mapped)) return mapped.startsWith('127.');
    if (/^7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(mapped)) return true;
  }
  return net.isIPv4(h) && h.startsWith('127.');
}

function stripPortFromHostToken(token) {
  const trimmed = String(token || '').trim();
  if (!trimmed || trimmed.startsWith('/')) return trimmed;
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    return closeIdx !== -1 ? trimmed.slice(1, closeIdx) : trimmed.slice(1);
  }
  const firstColon = trimmed.indexOf(':');
  const lastColon = trimmed.lastIndexOf(':');
  if (firstColon !== -1 && firstColon === lastColon) {
    return trimmed.slice(0, firstColon);
  }
  return trimmed;
}

function parsePgDsnHostsAndParams(dsn) {
  const raw = String(dsn || '').trim();
  if (!raw) return { hosts: [], params: new Map(), rawLowerParams: new Set(), isUnixSocket: false };
  let urlObj = null;
  let hosts = [];
  try {
    const schemeIdx = raw.indexOf('://');
    if (schemeIdx !== -1) {
      const afterScheme = raw.slice(schemeIdx + 3);
      const authorityEnd = afterScheme.search(/[/?#]/);
      const authority = authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd);
      const atIdx = authority.lastIndexOf('@');
      const hostPart = decodeURIComponent(atIdx === -1 ? authority : authority.slice(atIdx + 1));
      if (hostPart.includes(',')) {
        hosts = hostPart.split(',').map(stripPortFromHostToken).filter(Boolean);
        urlObj = new URL(raw.replace(hostPart, hostPart.split(',')[0]));
      } else {
        urlObj = new URL(raw);
        if (urlObj.hostname) hosts = [urlObj.hostname.replace(/^\[|\]$/g, '')];
      }
    } else {
      urlObj = new URL(raw);
      if (urlObj.hostname) hosts = [urlObj.hostname.replace(/^\[|\]$/g, '')];
    }
  } catch (_) {
    return { hosts: [], params: new Map(), rawLowerParams: new Set(), isUnixSocket: false };
  }

  const params = new Map();
  const rawLowerParams = new Set();
  for (const [k, v] of urlObj.searchParams.entries()) {
    const lowerKey = String(k).trim().toLowerCase();
    params.set(lowerKey, String(v ?? '').trim());
    if (k === lowerKey) rawLowerParams.add(lowerKey);
  }
  const queryHost = params.get('host') || '';
  if (hosts.length === 0 && queryHost) {
    if (queryHost.startsWith('/')) return { hosts: [], params, rawLowerParams, isUnixSocket: true };
    hosts = queryHost.split(',').map(stripPortFromHostToken).filter(Boolean);
  }
  const isUnixSocket = hosts.some((h) => h.startsWith('/'));
  return { hosts, params, rawLowerParams, isUnixSocket };
}

/**
 * Resolves the effective postgres.js `ssl` option for `dsn` + `options`:
 * - Honors caller-supplied explicit `options.ssl` unchanged.
 * - Honors explicit connection string `sslmode` / `ssl` / `sslrootcert=system` parameters
 *   (returning `false` when TLS is explicitly disabled, e.g. `sslmode=disable`).
 * - Leaves loopback (`127.0.0.0/8`, `localhost`, `::1`) and Unix socket connections unchanged.
 * - Automatically enforces `'require'` TLS for any non-loopback PostgreSQL host.
 */
export function resolveSqlSslOption(dsn, options = {}) {
  if (options && Object.prototype.hasOwnProperty.call(options, 'ssl') && options.ssl !== undefined) {
    return options.ssl;
  }
  const parsed = parsePgDsnHostsAndParams(dsn);
  const rawSslMode = parsed.params.get('sslmode');
  const rawSsl = parsed.params.get('ssl');
  const explicitParam = rawSslMode || rawSsl || '';
  if (explicitParam) {
    const norm = explicitParam.toLowerCase();
    if (norm === 'disable' || norm === 'false' || norm === '0') return false;
    const isNativeLowerParam = (rawSslMode && parsed.rawLowerParams.has('sslmode')) || (rawSsl && parsed.rawLowerParams.has('ssl'));
    return isNativeLowerParam ? undefined : norm;
  }
  if ((parsed.params.get('sslrootcert') || '').toLowerCase() === 'system') {
    return undefined;
  }
  if (options?.path || parsed.isUnixSocket) {
    return undefined;
  }

  const optHostRaw = options?.hostname ?? options?.host;
  let hosts = parsed.hosts;
  if (optHostRaw !== undefined && optHostRaw !== null && String(optHostRaw).trim() !== '') {
    const list = Array.isArray(optHostRaw) ? optHostRaw : String(optHostRaw).split(',');
    hosts = list.map(stripPortFromHostToken).filter(Boolean);
    if (hosts.some((h) => h.startsWith('/'))) return undefined;
  }
  if (hosts.length === 0) {
    const envHost = typeof process !== 'undefined' ? String(process.env?.PGHOST || '').trim() : '';
    if (!envHost || envHost.startsWith('/')) return undefined;
    hosts = envHost.split(',').map(stripPortFromHostToken).filter(Boolean);
  }
  return hosts.some((h) => !isLoopbackPgHost(h)) ? 'require' : undefined;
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

  const isCi = typeof process !== 'undefined' && Boolean(process.env?.GITHUB_ACTIONS);
  const defaultMax = isCi ? 3 : 15;
  const parseSafePoolMax = (raw, fallback) => {
    if (raw === undefined || raw === null || raw === '') return fallback;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
  };
  const requestedMax = options.max !== undefined
    ? parseSafePoolMax(options.max, defaultMax)
    : parseSafePoolMax(typeof process !== 'undefined' ? process.env?.PG_POOL_MAX : undefined, defaultMax);
  // Cap GITHUB_ACTIONS pool size to 3-4 connections
  const maxConnections = isCi ? Math.max(1, Math.min(requestedMax, 4)) : Math.max(1, requestedMax);
  const defaultStatementTimeoutMs = isCi ? 45000 : 15000;
  const resolvedStatementTimeoutMs = Number(options.connection?.statement_timeout ?? defaultStatementTimeoutMs);
  const defaultIdleInTxTimeoutMs = Math.max(isCi ? 60000 : 30000, resolvedStatementTimeoutMs);
  const resolvedApplicationName = resolveApplicationName(options);

  let maxLifetimeOption;
  if (typeof options.max_lifetime === 'function') {
    maxLifetimeOption = options.max_lifetime;
  } else if (options.max_lifetime === 0 || options.max_lifetime === null || options.max_lifetime === false) {
    maxLifetimeOption = options.max_lifetime;
  } else {
    const baseMaxLifetime = Number(options.max_lifetime ?? (isCi ? 180 : 300));
    maxLifetimeOption = Number.isFinite(baseMaxLifetime) && baseMaxLifetime > 0
      ? () => applyLifetimeJitter(baseMaxLifetime, options.jitterFn)
      : 0;
  }

  const rawJitOpt = options.connection?.jit;
  const rawJitEnv = typeof process !== 'undefined' ? process.env?.PG_JIT : undefined;
  const resolvedJit = (rawJitOpt !== undefined && rawJitOpt !== null && String(rawJitOpt).trim() !== '')
    ? String(rawJitOpt).trim()
    : ((rawJitEnv !== undefined && rawJitEnv !== null && String(rawJitEnv).trim() !== '')
      ? String(rawJitEnv).trim()
      : 'off');

  const resolvedSsl = resolveSqlSslOption(cleanDsn, options);
  const pgClient = postgres(cleanDsn, {
    max: maxConnections,
    ...(resolvedSsl !== undefined ? { ssl: resolvedSsl } : {}),
    idle_timeout: Number(options.idle_timeout ?? 20),
    connect_timeout: Number(options.connect_timeout ?? 10),
    max_lifetime: maxLifetimeOption,
    keep_alive: Number(options.keep_alive ?? (isCi ? 15 : 30)),
    onnotice: typeof options.onnotice === 'function' ? options.onnotice : () => {},
    connection: {
      ...(options.connection || {}),
      jit: resolvedJit,
      application_name: resolvedApplicationName,
      statement_timeout: resolvedStatementTimeoutMs,
      idle_in_transaction_session_timeout: Number(
        options.connection?.idle_in_transaction_session_timeout ?? defaultIdleInTxTimeoutMs
      )
    },
    prepare: true,
    transform: {
      undefined: null
    },
    types: {
      json: {
        to: 3802,
        from: [114, 3802],
        serialize: (x) => JSON.stringify(x),
        parse: (x) => (typeof x === 'string' ? JSON.parse(x) : x)
      }
    }
  });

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
