#!/usr/bin/env node

/**
 * Pinterest Algorithmic Arbitrage Engine (PAE)
 * Universal Fastify v5 Node.js Application Server
 *
 * Native Fastify radix-tree runtime with Dual-Auth Gate (Path A API key + Path B session/CSRF),
 * strict CIDR-bounded `trustProxy`, and p-limit(4) non-blocking background queue.
 *
 * // [INVARIANT: FASTIFY-NATIVE-RUNTIME]
 * // [INVARIANT: NON-BLOCKING-QUEUE-EXECUTION]
 * // [INVARIANT: ZERO-WEB-FETCH-BRIDGE-HEALTH]
 */

import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import { getSqlClient, getActiveSqlClient, drainSqlClient } from './db/client.mjs';
import { closeSafeExternalFetch } from './lib/net-guard.mjs';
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
import {
  AsyncTaskQueue,
  registerHttpActivityTracker,
  registerSecurityHeadersHook,
  registerGracefulShutdown,
  resolveDefaultListenHost
} from './http/server-lifecycle.mjs';

export { AsyncTaskQueue, resolveDefaultListenHost };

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

  const activityTracker = registerHttpActivityTracker(app, {
    activityNowFn: customEnv.ACTIVITY_NOW_FN
  });

  const isProcessTestRuntime = (
    Boolean(globalThis.__PAE_TEST_MODE__) ||
    (typeof process !== 'undefined' && (process.env?.NODE_ENV === 'test' || process.env?.ENVIRONMENT === 'test'))
  );
  const envMode = resolveRuntimeEnvMode(customEnv);
  const isProdMode = envMode.isProd;
  const isTestMode = envMode.isTest;
  const allowDevIframe = !isProdMode && envMode.isDev;

  registerSecurityHeadersHook(app, { isProdMode, allowDevIframe });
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

  const dbWsBridge = attachDbWsBridge(app.server, {
    env,
    onActivity: () => activityTracker.markActivity()
  });
  activityTracker.setDbWsBridge(dbWsBridge);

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
    try {
      await closeSafeExternalFetch();
    } catch (netErr) {
      console.warn('[server.mjs onClose net-guard warning]:', netErr?.message || netErr);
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
  registerInternalServerRoutes(app, {
    env,
    taskQueue,
    getServerSqlClient,
    getHttpActivityStats: () => activityTracker.getHttpActivityStats()
  });

  // 5. Native Fastify Domain API Plugin & SSR Pages Plugin (zero catch-all route handlers)
  app.register(apiRoutesPlugin, { env, ctx });
  app.register(pagesRoutesPlugin, { env, ctx, allowDevIframe });

  // 6. Native 405 Method Not Allowed & 404 Not Found Handler
  routeTracker.registerNotFoundHandler();

  return app;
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
    registerGracefulShutdown(app, customEnv.SQL_CLIENT || getServerSqlClient(resolvedDsn), serverBackgroundTaskQueue);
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
