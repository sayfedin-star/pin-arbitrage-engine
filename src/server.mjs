#!/usr/bin/env node

/**
 * Pinterest Algorithmic Arbitrage Engine (PAE)
 * Universal Fastify v5 Node.js Application Server
 *
 * Native Fastify radix-tree runtime with Dual-Auth Gate (Path A API key + Path B session/CSRF),
 * strict CIDR-bounded `trustProxy`, `fast-json-stringify` response schemas, and p-limit(4)
 * non-blocking background queue.
 *
 * // [INVARIANT: FASTIFY-NATIVE-RUNTIME]
 * // [INVARIANT: NON-BLOCKING-QUEUE-EXECUTION]
 * // [INVARIANT: ZERO-WEB-FETCH-BRIDGE-HEALTH]
 */

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import { getSqlClient, getActiveSqlClient, drainSqlClient } from './db/client.mjs';
import { parseTrustedProxyOption, normalizeRawUrlPathForRouter, hasMalformedRequestTarget } from './lib/validators.mjs';
import { authGatePlugin } from './plugins/auth-gate.mjs';
import { apiRoutesPlugin } from './plugins/api-routes.mjs';
import { pagesRoutesPlugin } from './routes/pages.mjs';
import {
  requestContextStorage,
  redactSecrets,
  resolveRuntimeEnvMode,
  registerDefaultBackgroundQueue,
  drainRegisteredQueues
} from './http/security-and-response.mjs';
import { registerConditionalCacheHook } from './http/conditional-cache.mjs';
import { registerCompressionHook } from './http/compression.mjs';
import {
  registerServerErrorHandler,
  registerRouteMethodTracker,
  registerInternalServerRoutes
} from './http/server-routing-errors.mjs';
import { attachDbWsBridge } from './http/db-ws-bridge.mjs';

/**
 * Concurrency-limited, bounded in-memory background task queue (p-limit(4), maxPending=250).
 * // [INVARIANT: NON-BLOCKING-QUEUE-EXECUTION]
 */
export class AsyncTaskQueue {
  constructor(concurrency = 4, maxPending = 250) {
    const opts = (concurrency && typeof concurrency === 'object') ? concurrency : { concurrency, maxPending };
    this.concurrency = Math.max(1, Number(opts.concurrency) || 4);
    this.maxPending = Math.max(1, Number(opts.maxPending) || 250);
    this.running = 0;
    this.queue = [];
  }

  get isSaturated() {
    return this.queue.length >= this.maxPending;
  }

  add(task) {
    if (this.queue.length >= this.maxPending) {
      const err = new Error(`Background task queue saturated (pending=${this.queue.length}, maxPending=${this.maxPending})`);
      err.code = 'QUEUE_SATURATED';
      err.statusCode = 503;
      err.status = 503;
      return Promise.reject(err);
    }

    return new Promise((resolve, reject) => {
      this.queue.push({
        fn: typeof task === 'function' ? task : () => task,
        resolve,
        reject
      });
      this._drain();
    });
  }

  _drain() {
    while (this.running < this.concurrency && this.queue.length > 0) {
      const item = this.queue.shift();
      this.running++;
      Promise.resolve()
        .then(() => item.fn())
        .then((res) => {
          item.resolve(res);
        })
        .catch((err) => {
          console.warn('[server.mjs background task note]:', err?.message || err);
          item.reject(err);
        })
        .finally(() => {
          this.running--;
          this._drain();
        });
    }
  }

  get pending() {
    return this.queue.length;
  }

  get active() {
    return this.running;
  }

  async drain(timeoutMs = 4000) {
    if (this.running === 0 && this.queue.length === 0) return;
    const start = Date.now();
    while ((this.running > 0 || this.queue.length > 0) && (Date.now() - start < timeoutMs)) {
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}

// Auto-load .env if present via built-in Node 20.12+/22+ API (skipped in test mode to protect live DATABASE_URL)
const isInitialTestEnv = typeof process !== 'undefined' && (
  process.env?.NODE_ENV === 'test' ||
  process.env?.ENVIRONMENT === 'test' ||
  Boolean(process.env?.NODE_TEST_CONTEXT)
);
if (!isInitialTestEnv && typeof process !== 'undefined' && typeof process.loadEnvFile === 'function') {
  try {
    if (process.env.DATABASE_URL && process.env.DATABASE_URL.includes('your_password')) {
      delete process.env.DATABASE_URL;
    }
    process.loadEnvFile();
  } catch (_) {}
}

function getServerSqlClient(dsn) {
  const targetDsn = dsn !== undefined ? dsn : (typeof process !== 'undefined' ? process.env?.DATABASE_URL : '') || '';
  if (!targetDsn) return null;
  return getSqlClient({ DATABASE_URL: targetDsn }, { applicationName: 'pae-server', connection: { jit: 'off' } });
}

const serverBackgroundTaskQueue = new AsyncTaskQueue(4, 250);
registerDefaultBackgroundQueue(serverBackgroundTaskQueue);

function isHealthProbeRequest(request) {
  const raw = String(request?.url || '');
  const qIdx = raw.indexOf('?');
  const pathPart = (qIdx === -1 ? raw : raw.slice(0, qIdx)).replace(/\/+$/, '') || '/';
  return pathPart.toLowerCase() === '/api/health';
}

/**
 * Creates and configures the native Fastify v5 application instance.
 */
export function createFastifyApp(customEnv = {}) {
  const trustedProxyCidrs = parseTrustedProxyOption(
    customEnv.TRUSTED_PROXY_CIDRS ?? process.env.TRUSTED_PROXY_CIDRS
  );

  const app = Fastify({
    logger: false,
    keepAliveTimeout: 60000,
    bodyLimit: 1 * 1024 * 1024,
    trustProxy: trustedProxyCidrs,
    rewriteUrl(req) {
      const raw = String(req.url || '/');
      if (hasMalformedRequestTarget(raw)) return raw;
      const qIdx = raw.indexOf('?');
      const pathPart = qIdx === -1 ? raw : raw.slice(0, qIdx);
      const queryPart = qIdx === -1 ? '' : raw.slice(qIdx);
      return normalizeRawUrlPathForRouter(pathPart) + queryPart;
    }
  });

  registerServerErrorHandler(app);

  // Track non-health in-flight HTTP requests & idle window for 4-gate VM suspend protection
  const activityNowFn = typeof customEnv.ACTIVITY_NOW_FN === 'function' ? customEnv.ACTIVITY_NOW_FN : Date.now;
  let activeHttpRequests = 0;
  let lastRequestAtMs = activityNowFn();
  const trackedActiveRequests = new WeakSet();
  const releaseActiveRequest = (request) => {
    if (!trackedActiveRequests.has(request)) return;
    trackedActiveRequests.delete(request);
    activeHttpRequests = Math.max(0, activeHttpRequests - 1);
    lastRequestAtMs = activityNowFn();
  };
  app.addHook('onRequest', async (request) => {
    if (isHealthProbeRequest(request)) return;
    if (!trackedActiveRequests.has(request)) {
      trackedActiveRequests.add(request);
      activeHttpRequests += 1;
      lastRequestAtMs = activityNowFn();
      request.raw?.once?.('close', () => releaseActiveRequest(request));
    }
  });
  app.addHook('onResponse', async (request) => { releaseActiveRequest(request); });
  app.addHook('onRequestAbort', async (request) => { releaseActiveRequest(request); });
  let dbWsBridge = null;
  const getHttpActivityStats = () => {
    const activeBridge = dbWsBridge ? dbWsBridge.getActiveCount() : 0;
    return {
      active_http_requests: activeHttpRequests,
      active_db_bridge_sockets: activeBridge,
      seconds_since_last_request: activeBridge > 0
        ? 0
        : Math.max(0, Math.floor((activityNowFn() - lastRequestAtMs) / 1000))
    };
  };

  const isProcessTestRuntime = (
    Boolean(globalThis.__PAE_TEST_MODE__) ||
    (typeof process !== 'undefined' && (process.env?.NODE_ENV === 'test' || process.env?.ENVIRONMENT === 'test'))
  );
  const envMode = resolveRuntimeEnvMode(customEnv);
  const isProdMode = envMode.isProd;
  const isTestMode = envMode.isTest;
  const allowDevIframe = !isProdMode && envMode.isDev;

  app.addHook('onSend', async (request, reply, payload) => {
    if (!reply.hasHeader('X-Content-Type-Options')) reply.header('X-Content-Type-Options', 'nosniff');
    if (!allowDevIframe && !reply.hasHeader('X-Frame-Options')) reply.header('X-Frame-Options', 'DENY');
    if (!reply.hasHeader('Referrer-Policy')) reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    if (!reply.hasHeader('Permissions-Policy')) {
      reply.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    }
    const forwardedProto = String(request?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    if ((isProdMode || request?.protocol === 'https' || forwardedProto === 'https') && !reply.hasHeader('Strict-Transport-Security')) {
      reply.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    return payload;
  });

  registerConditionalCacheHook(app);
  registerCompressionHook(app);

  const routeTracker = registerRouteMethodTracker(app);

  const resolvedDatabaseUrl = customEnv.DATABASE_URL !== undefined
    ? customEnv.DATABASE_URL
    : ((isTestMode || isProcessTestRuntime) ? '' : (process.env.DATABASE_URL || ''));
  const sqlClient = customEnv.SQL_CLIENT || (resolvedDatabaseUrl ? getServerSqlClient(resolvedDatabaseUrl) : null);

  const resolvedEnvironment = Object.prototype.hasOwnProperty.call(customEnv, 'ENVIRONMENT')
    ? customEnv.ENVIRONMENT
    : (process.env.ENVIRONMENT || (isTestMode ? 'test' : ''));
  const resolvedNodeEnv = Object.prototype.hasOwnProperty.call(customEnv, 'NODE_ENV')
    ? customEnv.NODE_ENV
    : (process.env.NODE_ENV || (isTestMode ? 'test' : ''));

  const env = {
    ...process.env,
    SQL_CLIENT: sqlClient,
    DATABASE_URL: resolvedDatabaseUrl,
    ...customEnv,
    ENVIRONMENT: resolvedEnvironment,
    NODE_ENV: resolvedNodeEnv
  };

  if (isTestMode || isProcessTestRuntime) {
    if (
      customEnv.API_SECRET_KEY === undefined &&
      customEnv.ADMIN_KEY === undefined &&
      customEnv.INTERNAL_INGEST_KEY === undefined &&
      customEnv.PIN_ARBITRAGE_SECRET === undefined
    ) {
      env.API_SECRET_KEY = '';
      env.ADMIN_KEY = '';
      env.INTERNAL_INGEST_KEY = '';
      env.PIN_ARBITRAGE_SECRET = '';
    }
    if (customEnv.API_SECRET_KEY_PREV === undefined) env.API_SECRET_KEY_PREV = '';
    if (customEnv.SHIELD_PIN === undefined) env.SHIELD_PIN = '';
    if (customEnv.SESSION_HMAC_SECRET === undefined) env.SESSION_HMAC_SECRET = '';
  }

  dbWsBridge = attachDbWsBridge(app.server, {
    env,
    onActivity: () => { lastRequestAtMs = activityNowFn(); }
  });

  const configuredMaxPending = customEnv.MAX_QUEUE_PENDING ?? customEnv.QUEUE_MAX_PENDING;
  const taskQueue = customEnv.TASK_QUEUE instanceof AsyncTaskQueue
    ? customEnv.TASK_QUEUE
    : (configuredMaxPending !== undefined
      ? new AsyncTaskQueue(customEnv.QUEUE_CONCURRENCY || 4, configuredMaxPending)
      : serverBackgroundTaskQueue);
  app.decorate('taskQueue', taskQueue);

  app.addHook('preClose', async () => {
    try {
      dbWsBridge?.closeAll?.();
    } catch (bErr) {
      console.warn('[server.mjs preClose db-ws-bridge warning]:', bErr?.message || bErr);
    }
  });

  app.addHook('onClose', async () => {
    try {
      dbWsBridge?.closeAll?.();
    } catch (bErr) {
      console.warn('[server.mjs onClose db-ws-bridge warning]:', bErr?.message || bErr);
    }
    try {
      await taskQueue.drain(4000);
    } catch (qErr) {
      console.warn('[server.mjs onClose task queue drain warning]:', qErr?.message || qErr);
    }
    try {
      await drainRegisteredQueues(4000, {
        abortOnShutdown: true,
        sql: env.SQL_CLIENT || getActiveSqlClient()
      });
    } catch (nbErr) {
      console.warn('[server.mjs onClose registered queue drain warning]:', nbErr?.message || nbErr);
    }
    if (env.SQL_CLIENT && typeof env.SQL_CLIENT.end === 'function') {
      try {
        await env.SQL_CLIENT.end({ timeout: 5 });
      } catch (err) {
        console.warn('[server.mjs onClose custom sql warning]:', redactSecrets(err?.message || String(err)));
      }
    } else {
      try {
        await drainSqlClient({ timeout: 5 });
      } catch (err) {
        console.warn('[server.mjs onClose warning]:', redactSecrets(err?.message || String(err)));
      }
    }
  });

  const ctx = {
    __supportsThunkWaitUntil: true,
    waitUntil(p) {
      const store = requestContextStorage?.getStore?.();
      if (store?.customCtx && store.customCtx !== ctx && typeof store.customCtx.waitUntil === 'function') {
        const forwarded = typeof p === 'function'
          ? (store.customCtx.__supportsThunkWaitUntil === true ? p : Promise.resolve().then(() => p()))
          : p;
        return store.customCtx.waitUntil(forwarded);
      }
      if (p) {
        taskQueue.add(typeof p === 'function' ? p : () => p).catch((err) => {
          console.warn('[server.mjs background task note]:', err?.message || err);
        });
      }
    }
  };

  // 1. Root Dual-Auth Gate & Request Context Plugin (non-encapsulated)
  app.register(authGatePlugin, { env, ctx, allowDevIframe });

  // 2-4. Native Fastify /api/health, /api/internal/ingest, /api/internal/queue
  registerInternalServerRoutes(app, { env, taskQueue, getServerSqlClient, getHttpActivityStats });

  // 5. Native Fastify Domain API Plugin & SSR Pages Plugin (zero catch-all route handlers)
  app.register(apiRoutesPlugin, { env, ctx });
  app.register(pagesRoutesPlugin, { env, ctx, allowDevIframe });

  // 6. Native 405 Method Not Allowed & 404 Not Found Handler
  routeTracker.registerNotFoundHandler();

  return app;
}

function registerGracefulShutdown(app, sqlClient = null) {
  let isShuttingDown = false;
  const shutdown = async (signal) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log(`[PAE Server] Received ${signal}. Starting graceful shutdown...`);
    try {
      if (app && typeof app.close === 'function') {
        await app.close();
      } else {
        await serverBackgroundTaskQueue.drain(4000);
        if (sqlClient && typeof sqlClient.end === 'function') {
          await sqlClient.end({ timeout: 5 });
        } else {
          await drainSqlClient({ timeout: 5 });
        }
      }
      console.log('[PAE Server] Graceful shutdown completed cleanly.');
      process.exit(0);
    } catch (err) {
      console.error('[PAE Server] Fatal error during graceful shutdown:', err);
      process.exit(1);
    }
  };

  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
}

/**
 * Resolves the default HTTP bind host:
 * - Explicit `explicitHost`, `customEnv.HOST`, or `procEnv.HOST` always wins.
 * - On InstaBox production (`INSTABOX_MACHINE_ID` or `/data/app/.git`), binds `0.0.0.0`.
 * - On dedicated Linux VPS, development, or test runtimes, defaults strictly to loopback `127.0.0.1`.
 */
export function resolveDefaultListenHost(
  explicitHost = undefined,
  customEnv = {},
  { procEnv = process.env, existsSync = fs.existsSync } = {}
) {
  const envObj = customEnv && typeof customEnv === 'object' ? customEnv : {};
  const configuredHost = explicitHost || envObj.HOST || procEnv?.HOST;
  if (configuredHost) return configuredHost;

  const envMode = resolveRuntimeEnvMode({
    NODE_ENV: Object.prototype.hasOwnProperty.call(envObj, 'NODE_ENV') ? envObj.NODE_ENV : procEnv?.NODE_ENV,
    ENVIRONMENT: Object.prototype.hasOwnProperty.call(envObj, 'ENVIRONMENT') ? envObj.ENVIRONMENT : procEnv?.ENVIRONMENT
  });
  const isProdEnv = !envMode.isTest && envMode.mode === 'production';
  const isInstabox = Object.prototype.hasOwnProperty.call(envObj, 'INSTABOX_MACHINE_ID')
    ? Boolean(envObj.INSTABOX_MACHINE_ID)
    : Boolean(procEnv?.INSTABOX_MACHINE_ID || existsSync('/data/app/.git'));

  return (isInstabox && isProdEnv) ? '0.0.0.0' : '127.0.0.1';
}

/**
 * Boots the Fastify HTTP server.
 */
export async function startServer(
  port = 3000,
  host = undefined,
  customEnv = {}
) {
  const effectiveHost = resolveDefaultListenHost(host, customEnv);
  const resolvedDsn = customEnv.DATABASE_URL || (typeof process !== 'undefined' ? process.env?.DATABASE_URL : '') || '';
  const resolvedNodeEnv = customEnv.NODE_ENV || process.env.NODE_ENV || '';
  const resolvedEnv = customEnv.ENVIRONMENT || process.env.ENVIRONMENT || '';
  const isTestEnv = resolvedNodeEnv === 'test' || resolvedEnv === 'test';
  const isProdEnv = resolvedNodeEnv === 'production' || resolvedEnv === 'production';
  if (!customEnv.SQL_CLIENT && !resolvedDsn) {
    if (isProdEnv) {
      throw new Error('DATABASE_URL is not configured. Refusing to boot PAE Server without a PostgreSQL connection.');
    }
    if (!isTestEnv) {
      console.warn('[PAE Server] Warning: DATABASE_URL is not configured. Booting in disconnected dev mode (configure DATABASE_URL in .env for PostgreSQL-backed APIs).');
    }
  }
  const app = createFastifyApp(customEnv);
  await app.listen({ port: Number(port), host: effectiveHost });
  const boundHost = (effectiveHost === '0.0.0.0' || effectiveHost === '::') ? 'localhost' : effectiveHost;
  console.log(`[PAE Server] Running at http://${boundHost}:${port}`);

  const server = app.server;
  server.fastify = app;

  if (!isTestEnv && process.env.NODE_ENV !== 'test') {
    registerGracefulShutdown(app, customEnv.SQL_CLIENT || getServerSqlClient(resolvedDsn));
  }

  return server;
}

// Standalone execution entrypoint
const isDirectExecution = process.argv[1] && (
  fileURLToPath(import.meta.url) === process.argv[1] ||
  process.argv[1].endsWith('server.mjs')
);

if (isDirectExecution) {
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || undefined;
  startServer(port, host).catch(err => {
    console.error('[PAE Server] Fatal boot error:', err);
    process.exit(1);
  });
}
