/**
 * Unified Fleet Runner & CLI Lifecycle Engine (scripts/lib/fleet-runner.mjs)
 *
 * Centralizes:
 * 1. .env loading via native Node.js `process.loadEnvFile()`
 * 2. Undici keep-alive HTTP dispatcher bootstrap
 * 3. InstaBox Activity Lease acquisition, renewal & teardown (`PUT` / `DELETE /activity-leases/{taskId}`)
 * 4. `runFleetLifecycle(taskName, async ({ sql, lease }) => ...)` guaranteeing `lease.stop()`
 *    and `sql.end({ timeout: 3 })` in `finally` on both success and uncaught errors
 * 5. Deterministic 20-worker modulo validation (`workerIndex`, `workerTotal`)
 * 6. GitHub Actions outputs (`writeGitHubOutput`), step summaries (`appendStepSummary`),
 *    CLI flag parsing (`parseCliFlags`), and terminal progress bars (`renderProgressBar`)
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createSqlClient } from '../../src/db/client.mjs';

const DEFAULT_LEASE_RENEW_INTERVAL_MS = 240_000; // 4 minutes
const DEFAULT_LEASE_TTL_SECONDS = 600; // 10 minutes
export const DEFAULT_FLEET_WORKER_TOTAL = 20;
const DEFAULT_ORIGIN_POOL_LIMITS = Object.freeze({
  'https://widgets.pinterest.com': 8,
  'https://www.pinterest.com': 12,
  'https://trends.pinterest.com': 4,
  'https://api.pinterest.com': 4
});

function normalizeOriginKey(urlOrOrigin) {
  if (!urlOrOrigin) return '';
  try {
    return new URL(String(urlOrOrigin)).origin.toLowerCase();
  } catch (_) {
    const raw = String(urlOrOrigin).trim().toLowerCase().replace(/\/+$/, '');
    if (!raw) return '';
    if (raw.startsWith('http://') || raw.startsWith('https://')) return raw;
    return `https://${raw}`;
  }
}

function sleepAbortable(ms, signal = null) {
  const duration = Math.max(0, Number(ms) || 0);
  if (duration === 0) return Promise.resolve();
  if (signal?.aborted) {
    return Promise.reject(signal.reason || new DOMException('The operation was aborted.', 'AbortError'));
  }
  return new Promise((resolve, reject) => {
    let timer = null;
    const onAbort = () => {
      if (timer !== null) clearTimeout(timer);
      reject(signal.reason || new DOMException('The operation was aborted.', 'AbortError'));
    };
    timer = setTimeout(() => {
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
      resolve();
    }, duration);
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/**
 * Loads `.env` variables into `process.env` when present on disk using native `process.loadEnvFile()`.
 */
export function loadDotEnvIfPresent(envFilePath = '.env') {
  const resolved = path.resolve(process.cwd(), envFilePath);
  if (!fs.existsSync(resolved)) return false;

  if (typeof process.loadEnvFile === 'function') {
    try {
      process.loadEnvFile(resolved);
      return true;
    } catch (_) {}
  }

  try {
    const content = fs.readFileSync(resolved, 'utf8');
    for (const line of content.split('\n')) {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith('#') && trimmed.includes('=')) {
        const idx = trimmed.indexOf('=');
        const k = trimmed.slice(0, idx).trim();
        let v = trimmed.slice(idx + 1).trim();
        if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
          v = v.slice(1, -1);
        }
        if (k && process.env[k] === undefined) {
          process.env[k] = v;
        }
      }
    }
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * Dynamically initializes scoped per-origin Undici keep-alive `Pool` dispatchers
 * (plus a fallback `Agent` for non-Pinterest origins) without mutating
 * Node's undocumented global dispatcher symbol (`Symbol.for('undici.globalDispatcher.1')`).
 */
export async function bootstrapUndiciKeepAliveDispatcher(setDefaultDispatcherFn = null) {
  let multiOriginDispatcher = null;
  try {
    const undiciMod = await import('undici').catch(() => null);
    const AgentCtor = undiciMod?.Agent || undiciMod?.default?.Agent;
    const PoolCtor = undiciMod?.Pool || undiciMod?.default?.Pool;
    const undiciFetch = undiciMod?.fetch || undiciMod?.default?.fetch;
    const attachUndiciFetch = (target) => {
      if (target && typeof undiciFetch === 'function') {
        Object.defineProperty(target, 'fetch', {
          value: undiciFetch,
          enumerable: false,
          configurable: true
        });
      }
      return target;
    };
    if (AgentCtor && PoolCtor) {
      const pools = new Map();
      const originLimits = { ...DEFAULT_ORIGIN_POOL_LIMITS };
      for (const [origin, connections] of Object.entries(originLimits)) {
        pools.set(origin, attachUndiciFetch(new PoolCtor(origin, {
          keepAliveTimeout: 30000,
          connections,
          pipelining: 1
        })));
      }
      const fallbackAgent = attachUndiciFetch(new AgentCtor({
        keepAliveTimeout: 30000,
        connections: 20,
        pipelining: 1
      }));

      const getDispatcherForOrigin = (urlOrOrigin) => {
        const originKey = normalizeOriginKey(urlOrOrigin);
        return (originKey && pools.get(originKey)) || fallbackAgent;
      };

      const dispatch = (opts, handler) => {
        const originInput = opts?.origin || opts?.url || '';
        const target = getDispatcherForOrigin(originInput);
        return target.dispatch(opts, handler);
      };

      const closeAll = async () => {
        const targets = [...pools.values(), fallbackAgent];
        await Promise.allSettled(targets.map((d) => (
          typeof d?.close === 'function' ? d.close() : Promise.resolve()
        )));
      };

      const destroyAll = async (err) => {
        const targets = [...pools.values(), fallbackAgent];
        await Promise.allSettled(targets.map((d) => (
          typeof d?.destroy === 'function' ? d.destroy(err) : Promise.resolve()
        )));
      };

      multiOriginDispatcher = attachUndiciFetch({
        pools,
        originLimits,
        fallbackAgent,
        getDispatcherForOrigin,
        dispatch,
        close: closeAll,
        destroy: destroyAll
      });

      if (typeof setDefaultDispatcherFn === 'function') {
        setDefaultDispatcherFn(multiOriginDispatcher);
      }
    } else if (AgentCtor) {
      multiOriginDispatcher = attachUndiciFetch(new AgentCtor({ keepAliveTimeout: 30000, connections: 50, pipelining: 1 }));
      if (typeof setDefaultDispatcherFn === 'function') {
        setDefaultDispatcherFn(multiOriginDispatcher);
      }
    }
  } catch (err) {
    console.warn('[fleet-runner] Undici keep-alive agent bootstrap warning:', err?.message || err);
  }
  return multiOriginDispatcher;
}

/**
 * Acquires, periodically renews (every 240s), and cleanly releases (on `await lease.stop()`)
 * an official InstaBox Activity Lease (`PUT` / `DELETE /v1/machines/{id}/activity-leases/{taskId}`).
 *
 * @param {string|number|object} [taskNameOrOptions='cli-worker']
 * @param {object} [maybeOptions={}]
 * @returns {{ active: boolean, taskId: string, ready: Promise<boolean>, stop: () => Promise<void> }}
 */
export function startInstaBoxActivityLease(taskNameOrOptions = 'cli-worker', maybeOptions = {}) {
  let rawTaskName = 'cli-worker';
  let opts = {};

  if (typeof taskNameOrOptions === 'string') {
    rawTaskName = taskNameOrOptions;
    opts = maybeOptions && typeof maybeOptions === 'object' ? maybeOptions : {};
  } else if (typeof taskNameOrOptions === 'number') {
    opts = { intervalMs: taskNameOrOptions };
  } else if (taskNameOrOptions && typeof taskNameOrOptions === 'object') {
    opts = taskNameOrOptions;
    if (typeof opts.taskName === 'string') {
      rawTaskName = opts.taskName;
    }
  }

  const machineId = String(opts.machineId ?? process.env.INSTABOX_MACHINE_ID ?? '').trim();
  const apiKey = String(opts.apiKey ?? process.env.INSTABOX_API_KEY ?? '').trim();
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const rawInterval = Number(opts.intervalMs ?? DEFAULT_LEASE_RENEW_INTERVAL_MS);
  const intervalMs = Number.isFinite(rawInterval) && rawInterval > 0
    ? Math.max(10, Math.floor(rawInterval))
    : DEFAULT_LEASE_RENEW_INTERVAL_MS;
  const rawTtl = Number(opts.ttlSeconds ?? DEFAULT_LEASE_TTL_SECONDS);
  const ttlSeconds = Number.isFinite(rawTtl) && rawTtl > 0
    ? Math.max(60, Math.floor(rawTtl))
    : DEFAULT_LEASE_TTL_SECONDS;
  const pid = opts.pid ?? process.pid;

  const sanitizedName = String(rawTaskName || 'cli-worker')
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'cli-worker';
  const taskId = String(opts.taskId || `pae-${sanitizedName}-${pid}`)
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .slice(0, 96);

  if (!machineId || !apiKey || typeof fetchFn !== 'function') {
    return {
      active: false,
      taskId,
      ready: Promise.resolve(false),
      stop: async () => {}
    };
  }

  const leaseUrl = `https://api.instabox.sh/v1/machines/${encodeURIComponent(machineId)}/activity-leases/${encodeURIComponent(taskId)}`;
  const authHeaders = {
    'Authorization': `Bearer ${apiKey}`,
    'X-API-Key': apiKey
  };

  let stopped = false;
  let inflightRenewal = null;

  const acquireOrRenew = () => {
    if (stopped) return Promise.resolve(false);
    if (inflightRenewal) return inflightRenewal;
    let trackedPromise = null;
    const req = (async () => {
      try {
        const res = await fetchFn(leaseUrl, {
          method: 'PUT',
          headers: {
            ...authHeaders,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ ttlSeconds }),
          signal: AbortSignal.timeout(8000)
        });
        if (res?.body && !res.bodyUsed) {
          await res.body.cancel().catch(() => {});
        }
        if (!res?.ok) {
          console.warn(`[fleet-runner] Activity lease PUT returned HTTP ${res?.status ?? 'unknown'} for ${taskId}`);
          return false;
        }
        return true;
      } catch (err) {
        console.warn(`[fleet-runner] Activity lease PUT failed for ${taskId}:`, err?.message || err);
        return false;
      }
    })();
    trackedPromise = req.finally(() => {
      if (inflightRenewal === trackedPromise) {
        inflightRenewal = null;
      }
    });
    inflightRenewal = trackedPromise;
    return trackedPromise;
  };

  const initialPromise = acquireOrRenew();

  const timer = setInterval(() => {
    if (stopped || inflightRenewal) return;
    acquireOrRenew().catch(() => {});
  }, intervalMs);
  timer.unref?.();

  return {
    active: true,
    taskId,
    ready: initialPromise,
    stop: async () => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      await initialPromise.catch(() => {});
      if (inflightRenewal) {
        await inflightRenewal.catch(() => {});
      }
      try {
        const res = await fetchFn(leaseUrl, {
          method: 'DELETE',
          headers: authHeaders,
          signal: AbortSignal.timeout(8000)
        });
        if (res?.body && !res.bodyUsed) {
          await res.body.cancel().catch(() => {});
        }
        if (res && !res.ok && res.status !== 404) {
          console.warn(`[fleet-runner] Activity lease DELETE returned HTTP ${res.status} for ${taskId}`);
        }
      } catch (err) {
        console.warn(`[fleet-runner] Activity lease DELETE warning for ${taskId}:`, err?.message || err);
      }
    }
  };
}

/**
 * Validates and resolves 20-worker modulo slice coordinates (`workerIndex`, `workerTotal`, `workerSlot`).
 * Supports both `WORKER_INDEX`/`WORKER_TOTAL` (0-based) and `SHARD_NUMBER`/`SHARD_TOTAL` (1-based).
 */
export function resolveWorkerPartition(options = {}) {
  const env = options.env || process.env || {};
  const defaultTotal = options.defaultTotal ?? DEFAULT_FLEET_WORKER_TOTAL;

  const rawTotal = options.workerTotal ?? env.WORKER_TOTAL ?? env.SHARD_TOTAL;
  let workerTotal = defaultTotal;
  if (rawTotal !== undefined && rawTotal !== null && String(rawTotal).trim() !== '') {
    const parsedTotal = Number(rawTotal);
    if (!Number.isInteger(parsedTotal) || parsedTotal < 1) {
      throw new RangeError(`Invalid workerTotal "${rawTotal}": must be a positive integer >= 1.`);
    }
    workerTotal = parsedTotal;
  }

  let workerIndex = 0;
  let hasExplicitIndex = false;

  if (options.workerIndex !== undefined && options.workerIndex !== null && String(options.workerIndex).trim() !== '') {
    const parsedIdx = Number(options.workerIndex);
    if (!Number.isInteger(parsedIdx) || parsedIdx < 0 || parsedIdx >= workerTotal) {
      throw new RangeError(`Invalid workerIndex "${options.workerIndex}": must be an integer in [0, ${workerTotal - 1}].`);
    }
    workerIndex = parsedIdx;
    hasExplicitIndex = true;
  } else if (env.SHARD_NUMBER !== undefined && String(env.SHARD_NUMBER).trim() !== '') {
    const parsedShardNum = Number(env.SHARD_NUMBER);
    if (!Number.isInteger(parsedShardNum) || parsedShardNum < 1 || parsedShardNum > workerTotal) {
      throw new RangeError(`Invalid SHARD_NUMBER "${env.SHARD_NUMBER}": must be an integer in [1, ${workerTotal}].`);
    }
    workerIndex = parsedShardNum - 1;
    hasExplicitIndex = true;
  } else if (env.WORKER_INDEX !== undefined && String(env.WORKER_INDEX).trim() !== '') {
    const parsedIdx = Number(env.WORKER_INDEX);
    if (!Number.isInteger(parsedIdx) || parsedIdx < 0 || parsedIdx >= workerTotal) {
      throw new RangeError(`Invalid WORKER_INDEX "${env.WORKER_INDEX}": must be an integer in [0, ${workerTotal - 1}].`);
    }
    workerIndex = parsedIdx;
    hasExplicitIndex = true;
  } else if (env.SHARD_INDEX !== undefined && String(env.SHARD_INDEX).trim() !== '') {
    const parsedIdx = Number(env.SHARD_INDEX);
    if (!Number.isInteger(parsedIdx) || parsedIdx < 0 || parsedIdx >= workerTotal) {
      throw new RangeError(`Invalid SHARD_INDEX "${env.SHARD_INDEX}": must be an integer in [0, ${workerTotal - 1}].`);
    }
    workerIndex = parsedIdx;
    hasExplicitIndex = true;
  }

  return {
    workerIndex,
    workerTotal,
    workerSlot: workerIndex + 1,
    hasExplicitIndex
  };
}

/**
 * Executes a CLI / Fleet task inside a hardened lifecycle wrapper that guarantees
 * `await lease.stop()` and `await sql.end({ timeout: 3 })` run unconditionally in `finally`
 * on both normal completion and uncaught exceptions.
 *
 * @param {string} taskName
 * @param {(ctx: { sql: any, lease: any, dispatcher: any, workerIndex: number, workerTotal: number, workerSlot: number }) => Promise<any>} taskFn
 * @param {object} [options={}]
 */
export async function runFleetLifecycle(taskName, taskFn, options = {}) {
  if (typeof taskFn !== 'function') {
    throw new TypeError('runFleetLifecycle requires an async task callback function.');
  }

  const isTestEnv = process.env.NODE_ENV === 'test' || Boolean(process.env.NODE_TEST_CONTEXT);
  const {
    sqlClient = null,
    sqlOptions = undefined,
    requireDb = true,
    lease: injectedLease = null,
    leaseOptions = {},
    dispatcher: injectedDispatcher = null,
    setDefaultDispatcher = null,
    loadEnv = !isTestEnv,
    createSqlClientFn = createSqlClient,
    worker: workerOptions = {},
    registerSignalHandlers = true,
    exitOnSignal = !isTestEnv,
    onSignal = null
  } = options;

  const shouldLoadEnv = options.loadEnv !== undefined ? Boolean(options.loadEnv) : Boolean(loadEnv);
  if (shouldLoadEnv) {
    loadDotEnvIfPresent();
  }

  const dispatcher = injectedDispatcher || (
    setDefaultDispatcher
      ? await bootstrapUndiciKeepAliveDispatcher(setDefaultDispatcher)
      : null
  );

  const sanitizedTask = String(taskName || 'cli-worker')
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'cli-worker';

  const lease = injectedLease || startInstaBoxActivityLease(taskName, leaseOptions);
  let sql = sqlClient || null;
  let cleanupPromise = null;

  const cleanupResources = () => {
    if (!cleanupPromise) {
      cleanupPromise = (async () => {
        try {
          if (lease && typeof lease.stop === 'function') {
            await lease.stop();
          }
        } catch (_) {}
        try {
          if (sql && typeof sql.end === 'function') {
            await sql.end({ timeout: 3 });
          }
        } catch (_) {}
        try {
          if (dispatcher && typeof dispatcher.close === 'function') {
            await dispatcher.close();
          }
        } catch (_) {}
        try {
          if (!injectedDispatcher && typeof setDefaultDispatcher === 'function') {
            setDefaultDispatcher(null);
          }
        } catch (_) {}
      })();
    }
    return cleanupPromise;
  };

  const abortController = new AbortController();
  let receivedSignal = null;
  let handleSignal = null;
  if (registerSignalHandlers) {
    handleSignal = (sig) => {
      const exitCode = sig === 'SIGINT' ? 130 : 143;
      if (typeof onSignal === 'function') {
        try { onSignal(sig); } catch (_) {}
      }
      if (!receivedSignal) {
        // First signal: cooperative abort so in-flight DB batches unwind cleanly before finally closes sql
        receivedSignal = sig;
        if (!abortController.signal.aborted) {
          abortController.abort(new Error(`Fleet worker received ${sig}`));
        }
        return;
      }
      // Second signal: force teardown and exit
      cleanupResources().finally(() => {
        if (exitOnSignal) {
          process.exit(exitCode);
        }
      });
    };
    process.on('SIGTERM', handleSignal);
    process.on('SIGINT', handleSignal);
  }

  try {
    const dbUrl = options.dbUrl !== undefined ? options.dbUrl : process.env.DATABASE_URL;
    if (!sql) {
      if (dbUrl) {
        const mergedSqlOptions = {
          applicationName: `pae-${sanitizedTask}`.slice(0, 63),
          ...(sqlOptions && typeof sqlOptions === 'object' ? sqlOptions : {})
        };
        sql = createSqlClientFn(dbUrl, mergedSqlOptions);
      } else if (requireDb) {
        throw new Error(`DATABASE_URL environment variable is required for ${taskName}.`);
      }
    }

    const worker = resolveWorkerPartition(workerOptions);
    if (
      process.env.NODE_ENV !== 'test' &&
      !process.env.NODE_TEST_CONTEXT &&
      worker.workerTotal > 1 &&
      !options.skipStartupJitter
    ) {
      const jitterMs = Math.max(0, ((worker.workerSlot - 1) * 750) + Math.floor(Math.random() * 1500));
      if (jitterMs > 0) {
        await sleepAbortable(jitterMs, abortController.signal);
      }
    }
    const result = await taskFn({
      sql,
      lease,
      dispatcher,
      signal: abortController.signal,
      ...worker
    });
    if (receivedSignal && exitOnSignal) {
      process.exitCode = receivedSignal === 'SIGINT' ? 130 : 143;
    }
    return result;
  } finally {
    if (handleSignal) {
      process.off('SIGTERM', handleSignal);
      process.off('SIGINT', handleSignal);
    }
    await cleanupResources();
  }
}

/**
 * Appends a `key=value` pair to `$GITHUB_OUTPUT` when running in GitHub Actions.
 */
export async function writeGitHubOutput(key, value, githubOutputPath = process.env.GITHUB_OUTPUT || null) {
  if (!githubOutputPath) return false;
  try {
    const strVal = String(value ?? '');
    if (strVal.includes('\n') || strVal.includes('\r')) {
      const delimiter = `PAE_EOF_${crypto.randomBytes(8).toString('hex')}`;
      fs.appendFileSync(githubOutputPath, `${key}<<${delimiter}\n${strVal}\n${delimiter}\n`, 'utf8');
    } else {
      fs.appendFileSync(githubOutputPath, `${key}=${strVal}\n`, 'utf8');
    }
    return true;
  } catch (err) {
    console.warn(`[!] Failed writing to GITHUB_OUTPUT: ${err.message}`);
    return false;
  }
}

/**
 * Appends Markdown telemetry to `$GITHUB_STEP_SUMMARY` when running in GitHub Actions.
 */
export function appendStepSummary(markdown, stepSummaryPath = process.env.GITHUB_STEP_SUMMARY || null) {
  if (!stepSummaryPath || !markdown) return false;
  try {
    fs.appendFileSync(stepSummaryPath, String(markdown), 'utf8');
    return true;
  } catch (err) {
    console.warn(`[!] Failed writing to GITHUB_STEP_SUMMARY: ${err.message}`);
    return false;
  }
}

/**
 * Renders a unicode terminal progress bar: `[████░░░░] 50.0% (5/10)`
 */
export function renderProgressBar(current, total, width = 30) {
  const safeTotal = Math.max(1, total);
  const ratio = total > 0 ? Math.min(1, Math.max(0, current / safeTotal)) : 0;
  const filled = Math.round(width * ratio);
  const empty = width - filled;
  const bar = '█'.repeat(filled) + '░'.repeat(empty);
  const pct = (ratio * 100).toFixed(1);
  return `[${bar}] ${pct}% (${current}/${total})`;
}

/**
 * Parses CLI flags (`--key=value`, `--key value`, `--boolean-flag`) into a null-prototype object.
 * Honors `--` end-of-flags terminator and optional `booleanFlags` allowlist.
 */
export function parseCliFlags(argv = process.argv.slice(2), options = {}) {
  const flags = Object.create(null);
  const positionals = [];
  const args = Array.isArray(argv) ? argv : [];
  const booleanSet = new Set(
    Array.isArray(options?.booleanFlags) || options?.booleanFlags instanceof Set
      ? Array.from(options.booleanFlags).map((f) => String(f).replace(/^--/, '').trim())
      : []
  );

  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i++) {
    const token = String(args[i] ?? '');
    if (afterDoubleDash) {
      positionals.push(token);
      continue;
    }
    if (token === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!token.startsWith('--')) {
      positionals.push(token);
      continue;
    }
    const body = token.slice(2);
    const eqIdx = body.indexOf('=');
    if (eqIdx !== -1) {
      const k = body.slice(0, eqIdx).trim();
      const v = body.slice(eqIdx + 1).trim();
      if (k && k !== '__proto__' && k !== 'constructor' && k !== 'prototype') {
        flags[k] = v;
      }
    } else {
      const k = body.trim();
      if (!k || k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      if (booleanSet.has(k)) {
        flags[k] = true;
        continue;
      }
      const next = args[i + 1];
      if (next !== undefined && !String(next).startsWith('--')) {
        flags[k] = String(next).trim();
        i++;
      } else {
        flags[k] = true;
      }
    }
  }

  return { flags, positionals };
}
