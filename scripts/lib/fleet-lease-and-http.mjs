/**
 * scripts/lib/fleet-lease-and-http.mjs
 *
 * Extracted `.env` bootstrap and scoped per-origin Undici keep-alive `Pool` dispatcher
 * for `fleet-runner.mjs` (100% provider-agnostic; zero external VM/lease glue).
 */

import fs from 'node:fs';
import path from 'node:path';
import { PINTEREST_ORIGINS } from '../../src/lib/pinterest-hosts.mjs';

const DEFAULT_ORIGIN_POOL_LIMITS = Object.freeze({
  [PINTEREST_ORIGINS.WIDGETS]: 8,
  [PINTEREST_ORIGINS.WWW]: 12,
  [PINTEREST_ORIGINS.TRENDS]: 4,
  [PINTEREST_ORIGINS.API]: 4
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
