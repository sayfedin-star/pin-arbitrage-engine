/**
 * Fastify Server Lifecycle, TCP Activity Accounting, Security Headers & Shutdown Primitives
 * (`src/http/server-lifecycle.mjs`)
 *
 * Extracted from `src/server.mjs` so both modules remain strictly `<= 418 NL` with zero cycles.
 * Tracks `activeHttpRequests` on `reply.raw` `'finish'`/`'close'` (plus `onResponse`/`onRequestAbort`
 * safety net) with an idempotent once-guard — never `request.raw.once('close')`.
 */

import { drainSqlClient } from '../db/client.mjs';
import { resolveRuntimeEnvMode } from './auth-gate.mjs';
import { isTrustedProxyPeerIp } from './client-ip.mjs';
import { requestContextStorage } from './security-and-response.mjs';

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

function isHealthProbeRequest(request) {
  const raw = String(request?.url || '');
  const qIdx = raw.indexOf('?');
  const pathPart = (qIdx === -1 ? raw : raw.slice(0, qIdx)).replace(/\/+$/, '') || '/';
  return pathPart.toLowerCase() === '/api/health';
}

/**
 * Tracks non-health in-flight HTTP requests and idle window for 4-gate VM suspend protection.
 * Listens on `reply.raw` `'finish'` and `'close'` (plus Fastify `onResponse`/`onRequestAbort`
 * safety net) with an idempotent once-guard so HTTP/1.1 request body end never prematurely
 * decrements `active_http_requests` while a response is still in flight.
 */
export function registerHttpActivityTracker(app, { activityNowFn = Date.now } = {}) {
  const nowFn = typeof activityNowFn === 'function' ? activityNowFn : Date.now;
  let activeHttpRequests = 0;
  let lastRequestAtMs = nowFn();
  let dbWsBridge = null;
  const trackedActiveRequests = new WeakSet();

  const releaseActiveRequest = (request) => {
    if (!request || !trackedActiveRequests.has(request)) return;
    trackedActiveRequests.delete(request);
    activeHttpRequests = Math.max(0, activeHttpRequests - 1);
    lastRequestAtMs = nowFn();
  };

  app.addHook('onRequest', async (request, reply) => {
    if (isHealthProbeRequest(request) || trackedActiveRequests.has(request)) return;
    trackedActiveRequests.add(request);
    activeHttpRequests += 1;
    lastRequestAtMs = nowFn();

    const rawReply = reply?.raw;
    if (rawReply && typeof rawReply.once === 'function') {
      let settled = false;
      const settle = () => {
        if (settled) return;
        settled = true;
        rawReply.removeListener?.('finish', settle);
        rawReply.removeListener?.('close', settle);
        releaseActiveRequest(request);
      };
      if (rawReply.writableEnded || rawReply.destroyed) {
        settle();
      } else {
        rawReply.once('finish', settle);
        rawReply.once('close', settle);
      }
    }
  });

  app.addHook('onResponse', async (request) => { releaseActiveRequest(request); });
  app.addHook('onRequestAbort', async (request) => { releaseActiveRequest(request); });

  return {
    setDbWsBridge(bridge) {
      dbWsBridge = bridge;
    },
    markActivity() {
      lastRequestAtMs = nowFn();
    },
    getHttpActivityStats() {
      const activeBridge = dbWsBridge ? dbWsBridge.getActiveCount() : 0;
      return {
        active_http_requests: activeHttpRequests,
        active_db_bridge_sockets: activeBridge,
        seconds_since_last_request: activeBridge > 0
          ? 0
          : Math.max(0, Math.floor((nowFn() - lastRequestAtMs) / 1000))
      };
    }
  };
}

/**
 * Registers baseline HTTP security headers (nosniff, X-Frame-Options, Referrer-Policy,
 * Permissions-Policy, and conditional HSTS gated on trusted proxy peers for `x-forwarded-proto`).
 */
export function registerSecurityHeadersHook(app, { isProdMode = true, allowDevIframe = false, env = null } = {}) {
  app.addHook('onSend', async (request, reply, payload) => {
    if (!reply.hasHeader('X-Content-Type-Options')) reply.header('X-Content-Type-Options', 'nosniff');
    if (!allowDevIframe && !reply.hasHeader('X-Frame-Options')) reply.header('X-Frame-Options', 'DENY');
    if (!reply.hasHeader('Referrer-Policy')) reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    if (!reply.hasHeader('Permissions-Policy')) {
      reply.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    }
    const effectiveEnv = env ?? requestContextStorage.getStore()?.env ?? request?.paeApi?.env ?? {};
    const rawPeerIp = String(
      request?.raw?.socket?.remoteAddress ||
      request?.socket?.remoteAddress ||
      request?.raw?.connection?.remoteAddress ||
      request?.ip ||
      ''
    ).trim();
    const forwardedProto = String(request?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    const isTrustedForwardedHttps = forwardedProto === 'https' && Boolean(rawPeerIp) && isTrustedProxyPeerIp(rawPeerIp, effectiveEnv);
    if ((isProdMode || request?.protocol === 'https' || isTrustedForwardedHttps) && !reply.hasHeader('Strict-Transport-Security')) {
      reply.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    return payload;
  });
}

/**
 * Attaches SIGTERM/SIGINT graceful shutdown handlers to drain Fastify, queues, and PG pools.
 */
export function registerGracefulShutdown(app, sqlClient = null, fallbackQueue = null) {
  let isShuttingDown = false;
  const shutdown = async (signal) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log(`[PAE Server] Received ${signal}. Starting graceful shutdown...`);
    try {
      if (app && typeof app.close === 'function') {
        await app.close();
      } else {
        if (fallbackQueue && typeof fallbackQueue.drain === 'function') {
          await fallbackQueue.drain(4000);
        }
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
 * - Binds `0.0.0.0` ONLY in production when explicit `INSTABOX_MACHINE_ID` is configured.
 * - Otherwise defaults strictly to loopback `127.0.0.1` (24/7 dedicated VPS, dev, and test).
 */
export function resolveDefaultListenHost(
  explicitHost = undefined,
  customEnv = {},
  { procEnv = process.env } = {}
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
    ? Boolean(String(envObj.INSTABOX_MACHINE_ID || '').trim())
    : Boolean(String(procEnv?.INSTABOX_MACHINE_ID || '').trim());

  return (isInstabox && isProdEnv) ? '0.0.0.0' : '127.0.0.1';
}
