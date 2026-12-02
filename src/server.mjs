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
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import { getSqlClient, getActiveSqlClient, getPoolStats, drainSqlClient, isTransientPgConnectionError } from './db/client.mjs';
import { parseTrustedProxyOption, normalizeRawUrlPathForRouter, hasMalformedRequestTarget, isLoopbackIp } from './lib/validators.mjs';
import { authGatePlugin } from './plugins/auth-gate.mjs';
import { apiRoutesPlugin } from './plugins/api-routes.mjs';
import { pagesRoutesPlugin } from './routes/pages.mjs';
import { HEALTH_RESPONSE_200_SCHEMA } from './routes/schemas/hot-responses.mjs';
import {
  RESERVED_KEYWORD_SLUGS,
  requestContextStorage,
  redactSecrets,
  normalizePath,
  jsonResponse,
  methodNotAllowedResponse,
  resolveRuntimeEnvMode,
  verifyApiAuthentication,
  registerDefaultBackgroundQueue,
  drainRegisteredQueues
} from './http/security-and-response.mjs';
import { registerCompressionHook } from './http/compression.mjs';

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
  return getSqlClient({ DATABASE_URL: targetDsn }, { applicationName: 'pae-server' });
}

const HTTP_METHOD_ORDER = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];
const ALLOWED_CAMPAIGN_ROOMS = new Set(['keywords', 'creators', 'domains', 'settings', 'discover', 'newborn']);
const STATIC_ASSET_EXT_RE = /\.(?:ico|png|jpe?g|gif|svg|webp|css|js|map|woff2?|ttf|xml|txt|json)$/i;

/**
 * Concurrency-limited, bounded in-memory background task queue (p-limit(4), maxPending=250).
 */
export class AsyncTaskQueue {
  constructor(concurrency = 4, maxPending = 250) {
    if (concurrency && typeof concurrency === 'object') {
      this.concurrency = Math.max(1, Number(concurrency.concurrency) || 4);
      this.maxPending = Math.max(1, Number(concurrency.maxPending) || 250);
    } else {
      this.concurrency = Math.max(1, Number(concurrency) || 4);
      this.maxPending = Math.max(1, Number(maxPending) || 250);
    }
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

const serverBackgroundTaskQueue = new AsyncTaskQueue(4, 250);
registerDefaultBackgroundQueue(serverBackgroundTaskQueue);

let cachedGitCommitSha = null;

function getGitCommitSha(forceRefresh = false) {
  if (cachedGitCommitSha && !forceRefresh) return cachedGitCommitSha;
  if (process.env.COMMIT_SHA && !forceRefresh) {
    cachedGitCommitSha = process.env.COMMIT_SHA.trim();
    return cachedGitCommitSha;
  }
  if (process.env.GITHUB_SHA && !forceRefresh) {
    cachedGitCommitSha = process.env.GITHUB_SHA.trim();
    return cachedGitCommitSha;
  }
  try {
    const gitHeadPath = path.resolve(process.cwd(), '.git/HEAD');
    if (fs.existsSync(gitHeadPath)) {
      const headRef = fs.readFileSync(gitHeadPath, 'utf8').trim();
      if (headRef.startsWith('ref: ')) {
        const refPath = path.resolve(process.cwd(), '.git', headRef.slice(5));
        if (fs.existsSync(refPath)) {
          cachedGitCommitSha = fs.readFileSync(refPath, 'utf8').trim();
          return cachedGitCommitSha;
        }
        const packedRefsPath = path.resolve(process.cwd(), '.git/packed-refs');
        if (fs.existsSync(packedRefsPath)) {
          const targetRef = headRef.slice(5);
          const lines = fs.readFileSync(packedRefsPath, 'utf8').split('\n');
          for (const line of lines) {
            if (line.endsWith(targetRef)) {
              const [sha] = line.split(' ');
              if (sha) {
                cachedGitCommitSha = sha.trim();
                return cachedGitCommitSha;
              }
            }
          }
        }
      }
      cachedGitCommitSha = headRef;
      return cachedGitCommitSha;
    }
  } catch (_) {}
  return 'unknown';
}

function formatAllowHeader(methodSet) {
  const ordered = [];
  for (const m of HTTP_METHOD_ORDER) {
    if (m === 'OPTIONS' || methodSet.has(m)) {
      ordered.push(m);
    }
  }
  return ordered.join(', ');
}

function matchesParamRoutePattern(entry, pathname, reqSegs) {
  if (entry.segments.length !== reqSegs.length) return false;
  for (let i = 0; i < entry.segments.length; i++) {
    const seg = entry.segments[i];
    if (seg.startsWith(':')) {
      if (!reqSegs[i]) return false;
    } else if (seg !== reqSegs[i]) {
      return false;
    }
  }

  // Prevent retired/reserved page paths from triggering 405 instead of 404
  if (entry.rawUrl === '/:username' || entry.rawUrl === '/:username/:boardSlug') {
    const firstLower = reqSegs[0].toLowerCase();
    if (firstLower === 'api' || RESERVED_KEYWORD_SLUGS.has(firstLower) || STATIC_ASSET_EXT_RE.test(pathname)) {
      return false;
    }
  } else if (entry.rawUrl === '/keywords/:slug') {
    if (RESERVED_KEYWORD_SLUGS.has(reqSegs[1].toLowerCase())) return false;
  } else if (entry.rawUrl === '/campaigns/:folderId/:room') {
    if (!ALLOWED_CAMPAIGN_ROOMS.has(reqSegs[2].toLowerCase())) return false;
  } else if (entry.rawUrl === '/:username/pin/:pin_id' || entry.rawUrl === '/:username/pins/:pin_id') {
    const firstLower = reqSegs[0].toLowerCase();
    if (firstLower === 'api' || RESERVED_KEYWORD_SLUGS.has(firstLower)) return false;
  }

  return true;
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
    bodyLimit: 10 * 1024 * 1024,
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

  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    if (!body || !body.trim()) {
      return done(null, {});
    }
    try {
      done(null, JSON.parse(body));
    } catch (err) {
      err.statusCode = 400;
      done(err, undefined);
    }
  });

  app.setErrorHandler((err, _request, reply) => {
    const isSyntax = err instanceof SyntaxError || err?.name === 'SyntaxError' || err?.code === 'FST_ERR_CTP_INVALID_JSON_BODY';
    if (!isSyntax && !(err?.statusCode || err?.status) && isTransientPgConnectionError(err)) {
      return reply
        .code(503)
        .header('Content-Type', 'application/json; charset=utf-8')
        .header('Retry-After', '3')
        .send({
          success: false,
          error: 'DB_UNAVAILABLE',
          degraded: true,
          message: redactSecrets(err?.message || 'Database temporarily unavailable. Retry in 3 seconds.')
        });
    }
    const status = isSyntax ? 400 : (err?.statusCode || err?.status || 500);
    const errorCode = status === 400 ? 'BAD_REQUEST'
      : status === 401 ? 'UNAUTHORIZED'
      : status === 403 ? 'FORBIDDEN'
      : status === 404 ? 'NOT_FOUND'
      : status === 405 ? 'METHOD_NOT_ALLOWED'
      : status === 409 ? (err?.code || 'CONFLICT')
      : status === 413 ? 'PAYLOAD_TOO_LARGE'
      : status === 503 ? 'SERVICE_UNAVAILABLE'
      : 'INTERNAL_SERVER_ERROR';
    return reply
      .code(status)
      .header('Content-Type', 'application/json; charset=utf-8')
      .send({
        success: false,
        error: errorCode,
        message: redactSecrets(err?.message || 'An unexpected internal error occurred')
      });
  });

  const isProcessTestRuntime = (
    Boolean(globalThis.__PAE_TEST_MODE__) ||
    (typeof process !== 'undefined' && (process.env?.NODE_ENV === 'test' || process.env?.ENVIRONMENT === 'test'))
  );
  const envMode = resolveRuntimeEnvMode(customEnv);
  const isProdMode = envMode.isProd;
  const isTestMode = envMode.isTest;
  const allowDevIframe = !isProdMode && envMode.isDev;

  app.addHook('onSend', async (_request, reply, payload) => {
    if (!reply.hasHeader('X-Content-Type-Options')) reply.header('X-Content-Type-Options', 'nosniff');
    if (!allowDevIframe && !reply.hasHeader('X-Frame-Options')) reply.header('X-Frame-Options', 'DENY');
    if (!reply.hasHeader('Referrer-Policy')) reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    return payload;
  });

  registerCompressionHook(app);

  // Track registered route methods via onRoute so disallowed methods return 405 + Allow header
  const staticRouteMethods = new Map();
  const paramRoutes = [];
  const paramRouteByKey = new Map();

  app.addHook('onRoute', (routeOptions) => {
    const rawUrl = String(routeOptions.url || '/');
    const methods = Array.isArray(routeOptions.method) ? routeOptions.method : [routeOptions.method];
    const isParam = rawUrl.includes(':') || rawUrl.includes('*');

    if (!isParam) {
      const key = normalizePath(rawUrl);
      let set = staticRouteMethods.get(key);
      if (!set) {
        set = new Set();
        staticRouteMethods.set(key, set);
      }
      for (const m of methods) {
        if (m) set.add(String(m).toUpperCase());
      }
      return;
    }

    let entry = paramRouteByKey.get(rawUrl);
    if (!entry) {
      entry = { rawUrl, segments: rawUrl.split('/').filter(Boolean), methods: new Set() };
      paramRouteByKey.set(rawUrl, entry);
      paramRoutes.push(entry);
    }
    for (const m of methods) {
      if (m) entry.methods.add(String(m).toUpperCase());
    }
  });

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

  const configuredMaxPending = customEnv.MAX_QUEUE_PENDING ?? customEnv.QUEUE_MAX_PENDING;
  const taskQueue = customEnv.TASK_QUEUE instanceof AsyncTaskQueue
    ? customEnv.TASK_QUEUE
    : (configuredMaxPending !== undefined
      ? new AsyncTaskQueue(customEnv.QUEUE_CONCURRENCY || 4, configuredMaxPending)
      : serverBackgroundTaskQueue);
  app.decorate('taskQueue', taskQueue);

  app.addHook('onClose', async () => {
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

  // 2. Native Fastify GET /api/health (minimal unauth; full diagnostics only when authenticated)
  app.get('/api/health', {
    schema: {
      response: {
        200: HEALTH_RESPONSE_200_SCHEMA
      }
    }
  }, async (request, reply) => {
    const currentSql = env.SQL_CLIENT || getServerSqlClient(env.DATABASE_URL);
    let dbStatus = 'disconnected';
    let dbError = null;

    if (currentSql) {
      const probeSql = currentSql.noRetry || currentSql;
      try {
        await probeSql`SELECT 1 as alive;`;
        dbStatus = 'connected';
      } catch (err) {
        dbError = err?.message || String(err);
      }
    }

    const isHealthy = dbStatus === 'connected' || !env.DATABASE_URL;
    const isAuthenticated = request.authMode === 'api_key' || request.authMode === 'session';

    if (!isAuthenticated) {
      const unauthPayload = {
        ok: isHealthy,
        status: isHealthy ? 'healthy' : 'degraded'
      };
      if (isLoopbackIp(request.ip)) {
        unauthPayload.commit = getGitCommitSha();
      }
      return reply
        .code(isHealthy ? 200 : 503)
        .header('Content-Type', 'application/json')
        .header('Cache-Control', 'no-store, no-cache, must-revalidate')
        .send(unauthPayload);
    }

    const poolStats = getPoolStats(currentSql);
    const payload = {
      ok: isHealthy,
      status: isHealthy ? 'healthy' : 'degraded',
      server: 'node_native_pae_server',
      database: dbStatus,
      database_pool: poolStats,
      pool: poolStats,
      topology: 'unified_postgres',
      commit: getGitCommitSha(),
      uptime_seconds: Math.floor(process.uptime()),
      background_queue: {
        pending: taskQueue.pending,
        active: taskQueue.active,
        max_pending: taskQueue.maxPending
      },
      timestamp: new Date().toISOString()
    };

    if (dbError) payload.error = redactSecrets(dbError);

    return reply
      .code(isHealthy ? 200 : 503)
      .header('Content-Type', 'application/json')
      .header('Cache-Control', 'no-store, no-cache, must-revalidate')
      .send(payload);
  });

  function enforceInternalAdminAuth(request, reply) {
    const auth = verifyApiAuthentication(request, env);
    if (!auth.authorized) {
      reply
        .code(auth.status || 401)
        .header('Content-Type', 'application/json')
        .header('Cache-Control', 'no-store, no-cache, must-revalidate, private')
        .send(auth.payload || {
          success: false,
          error: 'UNAUTHORIZED',
          message: auth.reason || 'Unauthorized.'
        });
      return false;
    }
    return true;
  }

  function sendQueueSaturatedReply(reply) {
    return reply
      .code(503)
      .header('Content-Type', 'application/json')
      .header('Cache-Control', 'no-store, no-cache, must-revalidate, private')
      .header('Retry-After', '5')
      .send({
        success: false,
        queued: false,
        error: 'QUEUE_SATURATED',
        message: `Ingestion queue saturated (pending=${taskQueue.pending}, maxPending=${taskQueue.maxPending}). Please retry shortly.`
      });
  }

  // 3. Native Fastify POST /api/internal/ingest
  app.post('/api/internal/ingest', async (request, reply) => {
    if (!enforceInternalAdminAuth(request, reply)) {
      return;
    }

    if (taskQueue.isSaturated) {
      return sendQueueSaturatedReply(reply);
    }

    const currentSql = env.SQL_CLIENT || getServerSqlClient(env.DATABASE_URL);
    if (!currentSql) {
      return reply
        .code(503)
        .header('Content-Type', 'application/json')
        .header('Cache-Control', 'no-store, no-cache, must-revalidate, private')
        .header('Retry-After', '3')
        .send({
          success: false,
          queued: false,
          error: 'DB_UNAVAILABLE',
          message: 'Database connection unavailable. Internal ingestion rejected.'
        });
    }

    const payload = request.body || {};
    const items = Array.isArray(payload.pins) ? payload.pins : (Array.isArray(payload.items) ? payload.items : []);
    const creator = payload.creator || payload.account_username || null;
    const ingestType = payload.type || (creator ? 'creator_pins' : 'pins');

    if (items.length > 0) {
      taskQueue.add(async () => {
        try {
          const { ingestPinsBatch } = await import('./modules/pins/repository.mjs');
          if (creator) {
            await ingestPinsBatch(currentSql, items, creator, {
              pillar: 'creator_hub',
              filterQualified: Boolean(payload.filterQualified)
            });
          } else {
            await ingestPinsBatch(currentSql, items, { pillar: 'internal_ingest' });
          }
        } catch (ingestErr) {
          console.error('[POST /api/internal/ingest background note]:', redactSecrets(ingestErr?.message || String(ingestErr)));
        }
      }).catch((qErr) => {
        console.warn('[POST /api/internal/ingest queue note]:', qErr?.message || qErr);
      });
    }

    return reply
      .code(202)
      .header('Content-Type', 'application/json')
      .header('Cache-Control', 'no-store, no-cache, must-revalidate, private')
      .send({
        success: true,
        queued: true,
        type: ingestType,
        received: items.length,
        creator: creator || null,
        message: `Successfully accepted and queued ${items.length} items for background ingestion.`
      });
  });

  // 4. Native Fastify GET /api/internal/queue
  app.get('/api/internal/queue', async (request, reply) => {
    if (!enforceInternalAdminAuth(request, reply)) {
      return;
    }

    return reply
      .code(200)
      .header('Content-Type', 'application/json')
      .header('Cache-Control', 'no-store, no-cache, must-revalidate, private')
      .send({
        success: true,
        pending: taskQueue.pending,
        active: taskQueue.active,
        max_pending: taskQueue.maxPending
      });
  });

  // 5. Native Fastify Domain API Plugin & SSR Pages Plugin (zero catch-all route handlers)
  app.register(apiRoutesPlugin, { env, ctx });
  app.register(pagesRoutesPlugin, { env, ctx, allowDevIframe });

  // 6. Native 405 Method Not Allowed & 404 Not Found Handler
  app.setNotFoundHandler((request, reply) => {
    const method = (request.method || 'GET').toUpperCase();
    const rawReqUrl = String(request.url || '/');
    const qIdx = rawReqUrl.indexOf('?');
    const pathname = normalizePath(qIdx === -1 ? rawReqUrl : rawReqUrl.slice(0, qIdx));

    const exactMethods = staticRouteMethods.get(pathname);
    if (exactMethods && exactMethods.size > 0 && !exactMethods.has(method)) {
      return methodNotAllowedResponse(formatAllowHeader(exactMethods), null, reply);
    }

    const reqSegs = pathname.split('/').filter(Boolean);
    const matchedParamMethods = new Set();
    for (const entry of paramRoutes) {
      if (matchesParamRoutePattern(entry, pathname, reqSegs)) {
        for (const m of entry.methods) matchedParamMethods.add(m);
      }
    }
    if (matchedParamMethods.size > 0 && !matchedParamMethods.has(method)) {
      return methodNotAllowedResponse(formatAllowHeader(matchedParamMethods), null, reply);
    }

    const pathLower = pathname.toLowerCase();
    if (pathLower === '/api' || pathLower.startsWith('/api/')) {
      return jsonResponse({
        success: false,
        error: 'NOT_FOUND',
        message: `Endpoint '${pathname}' not found on pin-arbitrage-engine API.`
      }, 404, 0, null, reply);
    }

    return reply
      .code(404)
      .header('Content-Type', 'text/plain; charset=utf-8')
      .header('Cache-Control', 'no-cache, no-store, must-revalidate')
      .header('X-Content-Type-Options', 'nosniff')
      .send('Page Not Found');
  });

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

  const resolvedNodeEnv = Object.prototype.hasOwnProperty.call(envObj, 'NODE_ENV')
    ? String(envObj.NODE_ENV ?? '').trim().toLowerCase()
    : String(procEnv?.NODE_ENV ?? '').trim().toLowerCase();
  const resolvedEnv = Object.prototype.hasOwnProperty.call(envObj, 'ENVIRONMENT')
    ? String(envObj.ENVIRONMENT ?? '').trim().toLowerCase()
    : String(procEnv?.ENVIRONMENT ?? '').trim().toLowerCase();

  const isTestEnv = resolvedNodeEnv === 'test' || resolvedEnv === 'test';
  const isProdEnv = !isTestEnv && (resolvedNodeEnv === 'production' || resolvedEnv === 'production');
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
