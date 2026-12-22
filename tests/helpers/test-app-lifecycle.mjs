/**
 * tests/helpers/test-app-lifecycle.mjs
 *
 * High-Speed Faithful Pooled Fastify Test Harness (`GT-SP-01..08`, `<= 380 NL`, zero filesystem imports).
 *
 * Pools & reuses initialized Fastify v5 application instances keyed by immutable plugin
 * configuration signature (`TRUSTED_PROXY_CIDRS`, `TRUST_CLOUDFLARE_HEADER`, `allowDevIframe`,
 * `isProdMode`), atomically resetting `env` keys in-place and clearing all process-local
 * caches, monotonic cache epochs, all Pinterest host circuit breakers, auth login rate-limit
 * state, and idle in-memory run progress before & after every test, with guaranteed clean
 * `app.close()` teardown registered via `node:test`'s `after(...)`.
 */

import { after } from 'node:test';
import { createFastifyApp } from '../../src/server.mjs';
import { resolveRuntimeEnvMode } from '../../src/http/auth-gate.mjs';
import { _resetLoginRateLimiterForTest } from '../../src/http/client-ip.mjs';
import { _resetFleetDispatchCooldownForTest } from '../../src/routes/fleet-dispatch-cooldown.mjs';
import { parseTrustedProxyOption } from '../../src/lib/validators.mjs';
import { _resetCacheEpochsForTest } from '../../src/lib/cache-epochs.mjs';
import { invalidateWorkspaceCaches } from '../../src/lib/cache-registry.mjs';
import { resetAllPinterestCircuitBreakers } from '../../src/lib/circuit-breaker.mjs';
import { requestContextStorage, invalidateEdgeCache } from '../../src/http/security-and-response.mjs';
import { invalidateWorkspaceCache } from '../../src/modules/workspaces/context.mjs';
import { inMemoryRunProgressCache, activeRunAbortControllers } from '../../src/modules/newborn/run-queue-state.mjs';
import {
  createMockSql,
  TEST_API_KEY,
  TEST_SHIELD_PIN,
  TEST_ENCRYPTION_KEY_HEX
} from './mock-harness.mjs';

const UNPOOLABLE_ENV_KEYS = Object.freeze([
  'ACTIVITY_NOW_FN',
  'TASK_QUEUE',
  'MAX_QUEUE_PENDING',
  'QUEUE_MAX_PENDING',
  'QUEUE_CONCURRENCY'
]);

const TEST_SUPPRESSED_SECRET_KEYS = Object.freeze([
  'API_SECRET_KEY',
  'ADMIN_KEY',
  'INTERNAL_INGEST_KEY',
  'PIN_ARBITRAGE_SECRET'
]);

const poolBySignature = new Map();
let totalCreatedCount = 0;
let totalReusedCount = 0;
let afterHookRegistered = false;

function ensureRootAfterTeardown() {
  if (afterHookRegistered) return;
  if (!process.env.NODE_TEST_CONTEXT) return;
  afterHookRegistered = true;
  try {
    after(async () => {
      await closeAllPooledTestApps();
    });
  } catch (_) {
    afterHookRegistered = false;
  }
}

/**
 * Resets all process-local caches, cache epochs, Pinterest host circuit breakers,
 * login rate-limiter store, workspace cache, and idle run-progress cache.
 */
export async function resetTestRuntimeState() {
  invalidateWorkspaceCaches(null);
  await invalidateEdgeCache();
  invalidateWorkspaceCache();
  _resetCacheEpochsForTest();
  resetAllPinterestCircuitBreakers();
  _resetLoginRateLimiterForTest();
  _resetFleetDispatchCooldownForTest();
  for (const runId of Array.from(inMemoryRunProgressCache.keys())) {
    if (!activeRunAbortControllers.has(runId)) {
      inMemoryRunProgressCache.delete(runId);
    }
  }
}

function buildEffectiveCustomEnv({ sql, env = {}, raw = false } = {}) {
  const overrides = env && typeof env === 'object' ? { ...env } : {};
  if (raw) {
    if (sql !== undefined && !Object.prototype.hasOwnProperty.call(overrides, 'SQL_CLIENT')) {
      overrides.SQL_CLIENT = sql;
    }
    return overrides;
  }
  return {
    NODE_ENV: 'test',
    ENVIRONMENT: 'test',
    DATABASE_URL: '',
    SQL_CLIENT: sql !== undefined ? sql : createMockSql(),
    API_SECRET_KEY: TEST_API_KEY,
    SHIELD_PIN: TEST_SHIELD_PIN,
    COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX,
    ...overrides
  };
}

/**
 * Computes the immutable Fastify plugin boot signature (`TRUSTED_PROXY_CIDRS`,
 * `TRUST_CLOUDFLARE_HEADER`, `allowDevIframe`, `isProdMode`) and whether the config is poolable.
 */
export function computeAppPoolSignature(customEnv = {}) {
  const envObj = customEnv && typeof customEnv === 'object' ? customEnv : {};
  const poolable = UNPOOLABLE_ENV_KEYS.every((k) => envObj[k] === undefined);

  const cidrs = parseTrustedProxyOption(envObj.TRUSTED_PROXY_CIDRS ?? process.env.TRUSTED_PROXY_CIDRS);
  const trustCfRaw = Object.prototype.hasOwnProperty.call(envObj, 'TRUST_CLOUDFLARE_HEADER')
    ? envObj.TRUST_CLOUDFLARE_HEADER
    : process.env.TRUST_CLOUDFLARE_HEADER;
  const trustCf = String(trustCfRaw ?? '').trim();
  const envMode = resolveRuntimeEnvMode(envObj);
  const isProdMode = envMode.isProd;
  const allowDevIframe = !isProdMode && envMode.isDev;

  const signature = JSON.stringify({
    cidrs,
    trustCf,
    allowDevIframe,
    isProdMode
  });
  return { signature, poolable, cidrs, trustCf, allowDevIframe, isProdMode };
}

function computeTargetLiveEnv(customEnv, { baseProcessEnv }) {
  const isProcessTestRuntime = (
    Boolean(globalThis.__PAE_TEST_MODE__) ||
    process.env?.NODE_ENV === 'test' ||
    process.env?.ENVIRONMENT === 'test'
  );
  const envMode = resolveRuntimeEnvMode(customEnv);
  const isTestMode = envMode.isTest;

  const resolvedDatabaseUrl = customEnv.DATABASE_URL !== undefined
    ? customEnv.DATABASE_URL
    : ((isTestMode || isProcessTestRuntime) ? '' : (baseProcessEnv.DATABASE_URL || ''));
  const resolvedEnvironment = Object.prototype.hasOwnProperty.call(customEnv, 'ENVIRONMENT')
    ? customEnv.ENVIRONMENT
    : (baseProcessEnv.ENVIRONMENT || (isTestMode ? 'test' : ''));
  const resolvedNodeEnv = Object.prototype.hasOwnProperty.call(customEnv, 'NODE_ENV')
    ? customEnv.NODE_ENV
    : (baseProcessEnv.NODE_ENV || (isTestMode ? 'test' : ''));

  const next = {
    ...baseProcessEnv,
    SQL_CLIENT: customEnv.SQL_CLIENT || null,
    DATABASE_URL: resolvedDatabaseUrl,
    ...customEnv,
    ENVIRONMENT: resolvedEnvironment,
    NODE_ENV: resolvedNodeEnv
  };

  if (isTestMode || isProcessTestRuntime) {
    if (TEST_SUPPRESSED_SECRET_KEYS.every((k) => customEnv[k] === undefined)) {
      for (const k of TEST_SUPPRESSED_SECRET_KEYS) next[k] = '';
    }
    if (customEnv.API_SECRET_KEY_PREV === undefined) next.API_SECRET_KEY_PREV = '';
    if (customEnv.SHIELD_PIN === undefined) next.SHIELD_PIN = '';
    if (customEnv.SESSION_HMAC_SECRET === undefined) next.SESSION_HMAC_SECRET = '';
  }
  return next;
}

function applyLiveEnvInPlace(liveEnv, targetEnv) {
  for (const key of Object.keys(liveEnv)) {
    if (!Object.prototype.hasOwnProperty.call(targetEnv, key)) {
      delete liveEnv[key];
    }
  }
  for (const [key, val] of Object.entries(targetEnv)) {
    liveEnv[key] = val;
  }
}

async function bootPooledEntry(customEnv, signature) {
  const probeBootEnv = { ...customEnv, SQL_CLIENT: null, DATABASE_URL: '' };
  const app = createFastifyApp(probeBootEnv);
  let liveEnv = null;
  app.addHook('onRequest', async () => {
    if (!liveEnv) {
      const store = requestContextStorage.getStore();
      if (store?.env) liveEnv = store.env;
    }
  });
  await app.ready();
  // Capture exact internal `env` reference via one zero-SQL loopback health probe
  await app.inject({ method: 'GET', url: '/api/health' });
  if (!liveEnv) {
    await app.close();
    throw new Error('[test-app-lifecycle] Failed to capture live Fastify env reference.');
  }
  totalCreatedCount += 1;
  return { app, liveEnv, signature, inUse: true };
}

/**
 * Acquires a pooled (or dedicated, when unpoolable options are passed) Fastify `app`
 * with atomically reset `env` and cleared process-local runtime state.
 */
export async function acquireTestApp({ sql, env = {}, raw = false } = {}) {
  ensureRootAfterTeardown();
  const customEnv = buildEffectiveCustomEnv({ sql, env, raw });
  const sigInfo = computeAppPoolSignature(customEnv);

  await resetTestRuntimeState();

  if (!sigInfo.poolable) {
    const app = createFastifyApp(customEnv);
    await app.ready();
    let released = false;
    const release = async () => {
      if (released) return;
      released = true;
      try {
        await app.close();
      } finally {
        await resetTestRuntimeState();
      }
    };
    return { app, env: null, signature: sigInfo.signature, pooled: false, release };
  }

  let bucket = poolBySignature.get(sigInfo.signature);
  if (!bucket) {
    bucket = [];
    poolBySignature.set(sigInfo.signature, bucket);
  }

  let entry = bucket.find((item) => !item.inUse) || null;
  const freshBaseEnv = { ...process.env };
  if (entry) {
    entry.inUse = true;
    totalReusedCount += 1;
    const targetEnv = computeTargetLiveEnv(customEnv, { baseProcessEnv: freshBaseEnv });
    applyLiveEnvInPlace(entry.liveEnv, targetEnv);
  } else {
    entry = await bootPooledEntry(customEnv, sigInfo.signature);
    const targetEnv = computeTargetLiveEnv(customEnv, { baseProcessEnv: freshBaseEnv });
    applyLiveEnvInPlace(entry.liveEnv, targetEnv);
    bucket.push(entry);
  }

  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    try {
      try {
        await entry.app.taskQueue?.drain?.(4000);
      } catch (_) {}
      const cleanDefault = buildEffectiveCustomEnv({ sql: createMockSql(), env: {}, raw: false });
      const cleanEnv = computeTargetLiveEnv(cleanDefault, { baseProcessEnv: { ...process.env } });
      applyLiveEnvInPlace(entry.liveEnv, cleanEnv);
      await resetTestRuntimeState();
    } finally {
      entry.inUse = false;
    }
  };

  return { app: entry.app, env: entry.liveEnv, signature: sigInfo.signature, pooled: true, release };
}

/**
 * Ergonomic async wrapper: acquires a pooled Fastify `app`, runs `fn(app, lease)`,
 * and guarantees in-place env + cache/breaker/rate-limiter reset in `finally`.
 */
export async function withTestApp(optionsOrFn, maybeFn = null) {
  const hasOpts = typeof optionsOrFn !== 'function';
  const opts = hasOpts ? (optionsOrFn || {}) : {};
  const fn = hasOpts ? maybeFn : optionsOrFn;
  if (typeof fn !== 'function') throw new TypeError('withTestApp requires a callback function');
  const lease = await acquireTestApp(opts);
  try {
    return await fn(lease.app, lease);
  } finally {
    await lease.release();
  }
}

/**
 * Drop-in pooled Fastify app proxy whose `.close()` releases & resets the pooled app
 * without tearing down the compiled Fastify radix tree until suite `after(...)`.
 */
export async function createPooledTestApp(options = {}) {
  const lease = await acquireTestApp(options);
  return new Proxy(lease.app, {
    get(target, prop, receiver) {
      if (prop === 'close') return () => lease.release();
      if (prop === '__paeLease') return lease;
      const val = Reflect.get(target, prop, receiver);
      return typeof val === 'function' ? val.bind(target) : val;
    }
  });
}

/**
 * Returns live pool telemetry for verifying app reuse & signature partitioning.
 */
export function getTestAppPoolStats() {
  let activeLeases = 0;
  let idleCount = 0;
  for (const bucket of poolBySignature.values()) {
    for (const entry of bucket) {
      if (entry.inUse) activeLeases += 1;
      else idleCount += 1;
    }
  }
  return {
    activeLeases,
    idleCount,
    totalCreated: totalCreatedCount,
    totalReused: totalReusedCount,
    signatures: Array.from(poolBySignature.keys())
  };
}

/**
 * Cleanly closes every pooled Fastify app instance and resets all process-local state.
 */
export async function closeAllPooledTestApps() {
  const entries = [];
  for (const bucket of poolBySignature.values()) {
    entries.push(...bucket);
  }
  poolBySignature.clear();
  for (const entry of entries) {
    entry.inUse = false;
    try {
      await entry.app.close();
    } catch (_) {}
  }
  await resetTestRuntimeState();
}

ensureRootAfterTeardown();
