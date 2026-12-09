/**
 * scripts/lib/fleet-lease-and-http.mjs
 *
 * Extracted `.env` bootstrap, scoped per-origin Undici keep-alive `Pool` dispatcher,
 * and InstaBox Activity Lease acquisition/renewal/teardown for `fleet-runner.mjs`.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_LEASE_RENEW_INTERVAL_MS = 240_000; // 4 minutes
const DEFAULT_LEASE_TTL_SECONDS = 600; // 10 minutes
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
  const envObj = opts.env && typeof opts.env === 'object' ? opts.env : process.env;

  const sanitizedName = String(rawTaskName || 'cli-worker')
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'cli-worker';

  const runIdRaw = String(opts.githubRunId ?? envObj?.GITHUB_RUN_ID ?? '')
    .replace(/[^a-zA-Z0-9_-]+/g, '')
    .slice(0, 20);
  const shardRaw = String(opts.workerIndex ?? envObj?.WORKER_INDEX ?? envObj?.SHARD_NUMBER ?? '')
    .replace(/[^a-zA-Z0-9_-]+/g, '')
    .slice(0, 8);
  const nonce = crypto.randomBytes(4).toString('hex');
  const suffix = [
    runIdRaw ? `r${runIdRaw}` : '',
    shardRaw ? `w${shardRaw}` : '',
    `p${pid}`,
    nonce
  ].filter(Boolean).join('-');
  const maxNameLen = Math.max(8, 96 - 5 - suffix.length);
  const defaultTaskId = `pae-${sanitizedName.slice(0, maxNameLen)}-${suffix}`;
  const taskId = String(opts.taskId || defaultTaskId)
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
