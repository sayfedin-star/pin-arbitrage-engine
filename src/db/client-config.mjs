/**
 * Pure PostgreSQL connection/SSL/JIT/TimeZone option builders for `src/db/client.mjs`.
 */

import net from 'node:net';
import { stripPgNulBytes } from '../domain/pg-payload-guards.mjs';

const MOCK_OID_3802_SYM = Symbol.for('pae.mock.oid3802');

function isPlainRowObject(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  if (val.__isSqlFragment || val[MOCK_OID_3802_SYM] === true || typeof val.then === 'function') return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function sanitizeBoundParam(val, depth = 0) {
  if (typeof val === 'string') return stripPgNulBytes(val);
  if (Array.isArray(val) && depth < 8) {
    let copy = null;
    for (let i = 0; i < val.length; i++) {
      const el = val[i];
      const cleanEl = sanitizeBoundParam(el, depth + 1);
      if (cleanEl !== el) {
        if (!copy) copy = val.slice();
        copy[i] = cleanEl;
      }
    }
    return copy || val;
  }
  return val;
}

function sanitizePlainRowObject(obj) {
  let copy = null;
  for (const key of Object.keys(obj)) {
    const val = obj[key];
    const cleanVal = sanitizeBoundParam(val, 0);
    if (cleanVal !== val) {
      if (!copy) copy = Object.getPrototypeOf(obj) === null ? Object.assign(Object.create(null), obj) : { ...obj };
      copy[key] = cleanVal;
    }
  }
  return copy || obj;
}

export function sanitizeSqlCallArgs(args) {
  if (!args || args.length === 0) return args;
  const first = args[0];
  if (Array.isArray(first) && Object.hasOwn(first, 'raw')) {
    let copy = null;
    for (let i = 1; i < args.length; i++) {
      const clean = sanitizeBoundParam(args[i], 0);
      if (clean !== args[i]) {
        if (!copy) copy = args.slice();
        copy[i] = clean;
      }
    }
    return copy || args;
  }
  if (typeof first === 'string') {
    const cleanFirst = stripPgNulBytes(first);
    return cleanFirst === first ? args : [cleanFirst, ...args.slice(1)];
  }
  if (Array.isArray(first)) {
    let copy = null;
    for (let i = 0; i < first.length; i++) {
      const el = first[i];
      const cleanEl = isPlainRowObject(el) ? sanitizePlainRowObject(el) : sanitizeBoundParam(el, 0);
      if (cleanEl !== el) {
        if (!copy) copy = first.slice();
        copy[i] = cleanEl;
      }
    }
    return copy ? [copy, ...args.slice(1)] : args;
  }
  if (isPlainRowObject(first)) {
    const cleanFirst = sanitizePlainRowObject(first);
    return cleanFirst === first ? args : [cleanFirst, ...args.slice(1)];
  }
  return args;
}

export function sanitizeUnsafeArgs(args) {
  if (!args || args.length < 2 || !Array.isArray(args[1])) return args;
  const cleanParams = sanitizeBoundParam(args[1], 0);
  if (cleanParams === args[1]) return args;
  const copy = args.slice();
  copy[1] = cleanParams;
  return copy;
}

export function wrapArrayHelper(origArray) {
  return (...args) => {
    if (args.length === 0) return origArray();
    if (Array.isArray(args[0])) {
      const cleanArr = sanitizeBoundParam(args[0], 0);
      return cleanArr === args[0] ? origArray(...args) : origArray(cleanArr, ...args.slice(1));
    }
    return origArray(...sanitizeBoundParam(args, 0));
  };
}

export function wrapScopedTxClient(scopedClient) {
  if (typeof scopedClient !== 'function' || scopedClient.__paeScopedSanitized) return scopedClient;
  const origUnsafe = typeof scopedClient.unsafe === 'function' ? scopedClient.unsafe.bind(scopedClient) : null;
  const safeUnsafe = origUnsafe ? (...args) => origUnsafe(...sanitizeUnsafeArgs(args)) : null;
  const safeArray = typeof scopedClient.array === 'function' ? wrapArrayHelper(scopedClient.array.bind(scopedClient)) : null;
  const safeJson = typeof scopedClient.json === 'function' ? scopedClient.json.bind(scopedClient) : null;
  const origSavepoint = typeof scopedClient.savepoint === 'function' ? scopedClient.savepoint.bind(scopedClient) : null;
  const safeSavepoint = origSavepoint
    ? (...spArgs) => {
        if (Array.isArray(spArgs[0]) && Object.hasOwn(spArgs[0], 'raw')) {
          return origSavepoint(...sanitizeSqlCallArgs(spArgs));
        }
        const cbIdx = spArgs.findLastIndex((a) => typeof a === 'function');
        if (cbIdx === -1) return origSavepoint(...spArgs);
        const wrappedSpArgs = spArgs.map((arg, idx) => (
          idx !== cbIdx ? arg : async (sp, ...rest) => await arg(wrapScopedTxClient(sp), ...rest)
        ));
        return origSavepoint(...wrappedSpArgs);
      }
    : null;

  return new Proxy(scopedClient, {
    get(target, prop, receiver) {
      if (prop === '__paeScopedSanitized') return true;
      if (prop === 'unsafe' && safeUnsafe) return safeUnsafe;
      if (prop === 'array' && safeArray) return safeArray;
      if (prop === 'json' && safeJson) return safeJson;
      if (prop === 'savepoint' && safeSavepoint) return safeSavepoint;
      return Reflect.get(target, prop, receiver);
    },
    apply(target, thisArg, args) {
      return Reflect.apply(target, thisArg, sanitizeSqlCallArgs(args));
    }
  });
}

function applyLifetimeJitter(baseSeconds, jitterFn = Math.random) {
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

function resolveSqlSslOption(dsn, options = {}) {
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

function parseSafePoolMax(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

const NON_SHARD_CI_APP_RE = /(?:consolidat|mainten|retention|migrat|rollup|finaliz|dispatch|plan|pg16-test)/i;
const SHARD_CI_APP_RE = /(?:velocity|crawler|worker|shard|cluster-intelligence|domain-enrich|creator-profile-metrics|taxonomy-harvester|newborn)/i;

function isCiShardWorkerConnection({ isCi, applicationName, maxConnections, env }) {
  if (!isCi) return false;
  if (NON_SHARD_CI_APP_RE.test(applicationName)) return false;
  if (maxConnections === 1) return true;
  const workerTotal = Number(env?.WORKER_TOTAL ?? env?.SHARD_TOTAL ?? 0);
  if (Number.isFinite(workerTotal) && workerTotal > 1) return true;
  if (env?.WORKER_INDEX !== undefined && String(env.WORKER_INDEX).trim() !== '') return true;
  if (env?.SHARD_NUMBER !== undefined && String(env.SHARD_NUMBER).trim() !== '') return true;
  return SHARD_CI_APP_RE.test(applicationName);
}

function resolveOptionalConnParam(optVal, envVal, fallback) {
  if (optVal !== undefined && optVal !== null && String(optVal).trim() !== '') {
    return String(optVal).trim();
  }
  if (envVal !== undefined && envVal !== null && String(envVal).trim() !== '') {
    return String(envVal).trim();
  }
  return fallback;
}

function resolveLockTimeout(optVal, envVal, fallbackMs) {
  const raw = (optVal !== undefined && optVal !== null && String(optVal).trim() !== '')
    ? optVal
    : ((envVal !== undefined && envVal !== null && String(envVal).trim() !== '') ? envVal : undefined);
  if (raw === undefined) return fallbackMs;
  const n = Number(raw);
  if (Number.isFinite(n) && n >= 0) return Math.trunc(n);
  const trimmed = String(raw).trim();
  return /^\d+(?:ms|s|min|h|d)$/i.test(trimmed) ? trimmed : fallbackMs;
}

export function buildPostgresClientOptions(cleanDsn, options = {}) {
  const procEnv = typeof process !== 'undefined' ? (process.env || {}) : {};
  const isCi = Boolean(procEnv.GITHUB_ACTIONS);
  const defaultMax = isCi ? 3 : 15;
  const requestedMax = options.max !== undefined
    ? parseSafePoolMax(options.max, defaultMax)
    : parseSafePoolMax(procEnv.PG_POOL_MAX, defaultMax);
  // Cap GITHUB_ACTIONS pool size to 3-4 connections
  const maxConnections = isCi ? Math.max(1, Math.min(requestedMax, 4)) : Math.max(1, requestedMax);
  const defaultStatementTimeoutMs = isCi ? 45000 : 15000;
  const resolvedStatementTimeoutMs = Number(options.connection?.statement_timeout ?? defaultStatementTimeoutMs);
  const defaultLockTimeoutMs = isCi ? 15000 : 8000;
  const resolvedLockTimeout = resolveLockTimeout(
    options.connection?.lock_timeout,
    procEnv.PG_LOCK_TIMEOUT,
    defaultLockTimeoutMs
  );
  const defaultIdleInTxTimeoutMs = Math.max(isCi ? 60000 : 30000, resolvedStatementTimeoutMs);
  const resolvedApplicationName = resolveApplicationName(options);
  const isShardWorker = isCiShardWorkerConnection({
    isCi,
    applicationName: resolvedApplicationName,
    maxConnections,
    env: procEnv
  });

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

  const resolvedJit = resolveOptionalConnParam(options.connection?.jit, procEnv.PG_JIT, 'off');
  const resolvedWorkMem = resolveOptionalConnParam(
    options.connection?.work_mem,
    procEnv.PG_WORK_MEM,
    isShardWorker ? '16MB' : '64MB'
  );
  const resolvedMaxParallelWorkers = resolveOptionalConnParam(
    options.connection?.max_parallel_workers_per_gather,
    procEnv.PG_MAX_PARALLEL_WORKERS_PER_GATHER,
    isShardWorker ? '0' : '2'
  );

  const resolvedSsl = resolveSqlSslOption(cleanDsn, options);
  return {
    max: maxConnections,
    ...(resolvedSsl !== undefined ? { ssl: resolvedSsl } : {}),
    idle_timeout: Number(options.idle_timeout ?? 20),
    connect_timeout: Number(options.connect_timeout ?? 10),
    max_lifetime: maxLifetimeOption,
    keep_alive: Number(options.keep_alive ?? (isCi ? 15 : 30)),
    onnotice: typeof options.onnotice === 'function' ? options.onnotice : () => {},
    connection: {
      ...(options.connection || {}),
      TimeZone: String(options.connection?.TimeZone ?? options.connection?.timezone ?? 'UTC'),
      jit: resolvedJit,
      work_mem: resolvedWorkMem,
      max_parallel_workers_per_gather: resolvedMaxParallelWorkers,
      application_name: resolvedApplicationName,
      statement_timeout: resolvedStatementTimeoutMs,
      lock_timeout: resolvedLockTimeout,
      idle_in_transaction_session_timeout: Number(
        options.connection?.idle_in_transaction_session_timeout ?? defaultIdleInTxTimeoutMs
      )
    },
    prepare: true,
    transform: {
      undefined: null
    },
    types: {
      string: {
        to: 25,
        from: [25, 1043, 1042],
        serialize: (x) => stripPgNulBytes(x)
      },
      json: {
        to: 3802,
        from: [114, 3802],
        serialize: (x) => JSON.stringify(x),
        parse: (x) => (typeof x === 'string' ? JSON.parse(x) : x)
      }
    }
  };
}
