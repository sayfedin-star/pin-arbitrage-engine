/**
 * Pure PostgreSQL connection/SSL/JIT/TimeZone option builders for `src/db/client.mjs`.
 */

import net from 'node:net';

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
  };
}
