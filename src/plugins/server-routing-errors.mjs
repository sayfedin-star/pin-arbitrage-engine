/**
 * Fastify Server Error Handler, Route-Aware 405/404 Not-Found Routing, and `/api/health`
 * (`src/plugins/server-routing-errors.mjs`)
 */

import fs from 'node:fs';
import path from 'node:path';
import { getPoolStats, isTransientPgConnectionError } from '../db/client.mjs';
import { getWorkspaceCacheRegistryStats } from '../lib/cache-registry.mjs';
import { collectDiskTelemetry } from '../db/disk-telemetry.mjs';
import { isLoopbackIp } from '../lib/validators.mjs';
import { isReservedKeywordRouteSegment, safeDecodeUriParam } from '../domain/keyword-slug.mjs';
import { HEALTH_RESPONSE_200_SCHEMA } from '../routes/schemas/hot-responses.mjs';
import { buildOkResponseSchema } from '../routes/schemas/shared-primitives.mjs';
import { appendVaryHeader } from '../http/compression.mjs';
import {
  RESERVED_KEYWORD_SLUGS,
  redactSecrets,
  normalizePath,
  jsonResponse,
  methodNotAllowedResponse
} from '../http/security-and-response.mjs';

const HTTP_METHOD_ORDER = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];
const ALLOWED_CAMPAIGN_ROOMS = new Set(['keywords', 'creators', 'domains', 'settings', 'discover', 'newborn', 'taxonomy', 'promoted-ads', 'promoted']);
const BAD_URL_HTML = '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><title>400 Bad Request</title></head><body><h1>400 Bad Request</h1><p>Malformed percent-encoding in request URL.</p></body></html>';
const NO_STORE_CACHE = 'private, no-store, no-cache, must-revalidate';
const STATIC_ASSET_EXT_RE = /\.(?:ico|png|jpe?g|gif|svg|webp|css|js|map|woff2?|ttf|xml|txt|json)$/i;
const RETIRED_PARAM_SLUGS = {
  '/api/folders/:id': [2, new Set(['items'])],
  '/api/newborn/runs/:id': [3, new Set(['clear-empty', 'bulk-delete'])],
  '/api/folders/:id/pin-graph-seeds/:pinId': [4, new Set(['dispatch'])],
  '/api/folders/:id/tracked-pins/:pinId': [4, new Set(['sync-top-n'])]
};
const ERROR_STATUS_CODES = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  405: 'METHOD_NOT_ALLOWED',
  413: 'PAYLOAD_TOO_LARGE',
  415: 'UNSUPPORTED_MEDIA_TYPE',
  503: 'SERVICE_UNAVAILABLE'
};

let cachedGitCommitSha = null;

function sendNoStoreReply(reply, status, contentType, payload, extraHeaders = null) {
  reply
    .code(status)
    .header('Content-Type', contentType)
    .header('Cache-Control', NO_STORE_CACHE)
    .header('Pragma', 'no-cache');
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) reply.header(k, v);
  }
  return reply.send(payload);
}

function getGitCommitSha(forceRefresh = false, envObj = null) {
  const envOverride = envObj?.APP_COMMIT_SHA || envObj?.COMMIT_SHA || envObj?.GITHUB_SHA;
  if (typeof envOverride === 'string' && envOverride.trim()) return envOverride.trim();
  if (cachedGitCommitSha && !forceRefresh) return cachedGitCommitSha;
  const procSha = !forceRefresh ? (process.env.COMMIT_SHA || process.env.GITHUB_SHA) : '';
  if (procSha) {
    cachedGitCommitSha = procSha.trim();
    return cachedGitCommitSha;
  }
  try {
    let gitDir = path.resolve(process.cwd(), '.git');
    if (fs.existsSync(gitDir) && fs.statSync(gitDir).isFile()) {
      const m = fs.readFileSync(gitDir, 'utf8').match(/^gitdir:[^\S\r\n]*(\S[^\r\n]*)$/im);
      if (m) gitDir = path.resolve(process.cwd(), m[1].trim());
    }
    const gitHeadPath = path.resolve(gitDir, 'HEAD');
    if (fs.existsSync(gitHeadPath)) {
      const headRef = fs.readFileSync(gitHeadPath, 'utf8').trim();
      if (headRef.startsWith('ref: ')) {
        const refRel = headRef.slice(5);
        const commonDirFile = path.resolve(gitDir, 'commondir');
        const commonDir = fs.existsSync(commonDirFile)
          ? path.resolve(gitDir, fs.readFileSync(commonDirFile, 'utf8').trim())
          : gitDir;
        for (const candidate of [path.resolve(gitDir, refRel), path.resolve(commonDir, refRel)]) {
          if (fs.existsSync(candidate)) {
            cachedGitCommitSha = fs.readFileSync(candidate, 'utf8').trim();
            return cachedGitCommitSha;
          }
        }
        const packedRefsPath = path.resolve(commonDir, 'packed-refs');
        if (fs.existsSync(packedRefsPath)) {
          for (const line of fs.readFileSync(packedRefsPath, 'utf8').split('\n')) {
            if (line.endsWith(refRel)) {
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
  cachedGitCommitSha = 'unknown';
  return cachedGitCommitSha;
}

function formatAllowHeader(methodSet) {
  return HTTP_METHOD_ORDER.filter((m) => m === 'OPTIONS' || methodSet.has(m)).join(', ');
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
    if (firstLower === 'api' || RESERVED_KEYWORD_SLUGS.has(firstLower) || STATIC_ASSET_EXT_RE.test(pathname)) return false;
  } else if (entry.rawUrl === '/keywords/:slug') {
    if (isReservedKeywordRouteSegment(reqSegs[1])) return false;
  } else if (entry.rawUrl === '/campaigns/:folderId/:room') {
    if (!ALLOWED_CAMPAIGN_ROOMS.has(reqSegs[2].toLowerCase())) return false;
  } else {
    const retiredRule = RETIRED_PARAM_SLUGS[entry.rawUrl];
    if (retiredRule && retiredRule[1].has(reqSegs[retiredRule[0]].toLowerCase())) return false;
  }
  return true;
}

/**
 * Registers the JSON content-type parser and canonical Fastify error handler
 * (including 503 DB_UNAVAILABLE, 413 PAYLOAD_TOO_LARGE, and 415 UNSUPPORTED_MEDIA_TYPE).
 */
export function registerServerErrorHandler(app) {
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    if (!body || !body.trim()) return done(null, {});
    try {
      done(null, JSON.parse(body));
    } catch (err) {
      err.statusCode = 400;
      done(err, undefined);
    }
  });

  app.setErrorHandler((err, request, reply) => {
    const isBadUrl = err instanceof URIError || err?.name === 'URIError' || err?.code === 'FST_ERR_BAD_URL';
    const isSyntax = err instanceof SyntaxError || err?.name === 'SyntaxError' || err?.code === 'FST_ERR_CTP_INVALID_JSON_BODY';
    if (isBadUrl) {
      const rawUrl = String(request?.url || '/');
      const qIdx = rawUrl.indexOf('?');
      const rawPath = (qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx)).toLowerCase();
      const isApiPath = rawPath === '/api' || rawPath.startsWith('/api/');
      const accept = String(request?.headers?.accept || '').toLowerCase();
      if (!isApiPath && accept.includes('text/html') && !accept.includes('application/json')) {
        return sendNoStoreReply(reply, 400, 'text/html; charset=utf-8', BAD_URL_HTML, { 'X-Content-Type-Options': 'nosniff' });
      }
      return sendNoStoreReply(reply, 400, 'application/json; charset=utf-8', {
        success: false,
        error: 'BAD_REQUEST',
        code: 'INVALID_URL_ENCODING',
        message: redactSecrets(err?.message || 'Malformed percent-encoding in request URL.')
      });
    }
    if (!isSyntax && !(err?.statusCode || err?.status) && isTransientPgConnectionError(err)) {
      return sendNoStoreReply(reply, 503, 'application/json; charset=utf-8', {
        success: false,
        error: 'DB_UNAVAILABLE',
        degraded: true,
        message: redactSecrets(err?.message || 'Database temporarily unavailable. Retry in 3 seconds.')
      }, { 'Retry-After': '3' });
    }
    const status = isSyntax ? 400 : (err?.statusCode || err?.status || 500);
    const errorCode = status === 409 ? (err?.code || 'CONFLICT') : (ERROR_STATUS_CODES[status] || 'INTERNAL_SERVER_ERROR');
    const existingFolder = (status === 409 && err?.existing_folder && typeof err.existing_folder === 'object' && !Array.isArray(err.existing_folder))
      ? { id: Number(err.existing_folder.id), name: String(err.existing_folder.name || '') }
      : null;
    const existingFolderId = Number.isInteger(Number(err?.existing_folder_id)) && Number(err.existing_folder_id) > 0
      ? Number(err.existing_folder_id)
      : (existingFolder && Number.isInteger(existingFolder.id) && existingFolder.id > 0 ? existingFolder.id : null);
    return sendNoStoreReply(reply, status, 'application/json; charset=utf-8', {
      success: false,
      error: errorCode,
      ...(status === 409 && err?.code ? { code: err.code } : {}),
      message: redactSecrets(err?.message || 'An unexpected internal error occurred'),
      ...(existingFolder && Number.isInteger(existingFolder.id) && existingFolder.id > 0 ? { existing_folder: existingFolder } : {}),
      ...(existingFolderId ? { existing_folder_id: existingFolderId } : {})
    });
  });
}

/**
 * Registers Fastify `onRoute` method tracking so disallowed methods return 405 + Allow header,
 * and returns a registrar for the final 405/404 `setNotFoundHandler`.
 */
export function registerRouteMethodTracker(app) {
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

  return {
    registerNotFoundHandler() {
      app.setNotFoundHandler((request, reply) => {
        const method = (request.method || 'GET').toUpperCase();
        const rawReqUrl = String(request.url || '/');
        const qIdx = rawReqUrl.indexOf('?');
        const rawPathPart = qIdx === -1 ? rawReqUrl : rawReqUrl.slice(0, qIdx);
        if (rawPathPart.includes('%') && !safeDecodeUriParam(rawPathPart).ok) {
          return jsonResponse({
            success: false,
            error: 'BAD_REQUEST',
            code: 'INVALID_URL_ENCODING',
            message: 'Malformed percent-encoding in request URL.'
          }, 400, 0, null, reply);
        }
        const pathname = normalizePath(rawPathPart);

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

        return sendNoStoreReply(reply, 404, 'text/plain; charset=utf-8', 'Page Not Found', { 'X-Content-Type-Options': 'nosniff' });
      });
    }
  };
}

/**
 * Registers native Fastify `/api/health` (minimal unauth; full diagnostics only when authenticated).
 */
export function registerInternalServerRoutes(app, { env, taskQueue, getServerSqlClient, getHttpActivityStats } = {}) {
  app.get('/api/health', buildOkResponseSchema(HEALTH_RESPONSE_200_SCHEMA), async (request, reply) => {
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
    const rawActivity = typeof getHttpActivityStats === 'function' ? getHttpActivityStats() : null;
    const activeHttpRequests = Math.max(0, Math.trunc(Number(rawActivity?.active_http_requests) || 0));
    const activeDbBridgeSockets = Math.max(0, Math.trunc(Number(rawActivity?.active_db_bridge_sockets) || 0));
    const secondsSinceLastRequest = activeDbBridgeSockets > 0
      ? 0
      : Math.max(0, Math.trunc(Number(rawActivity?.seconds_since_last_request) || 0));

    appendVaryHeader(reply, 'Cookie, Authorization, x-api-key');

    if (!isAuthenticated) {
      const unauthPayload = {
        success: isHealthy,
        status: isHealthy ? 'healthy' : 'degraded',
        ...(!isHealthy ? { error: 'DB_UNAVAILABLE', message: 'Database connection unavailable.' } : {})
      };
      const rawPeerIp = request.raw?.socket?.remoteAddress || request.socket?.remoteAddress || '';
      const hdrs = request.headers || {};
      const hasProxyHeader = Boolean(hdrs['cf-ray'] || hdrs['cf-connecting-ip'] || hdrs['x-forwarded-for']);
      if (isLoopbackIp(rawPeerIp) && isLoopbackIp(request.ip) && !hasProxyHeader) {
        unauthPayload.commit = getGitCommitSha(false, env);
        unauthPayload.active_http_requests = activeHttpRequests;
        unauthPayload.active_db_bridge_sockets = activeDbBridgeSockets;
        unauthPayload.seconds_since_last_request = secondsSinceLastRequest;
      }
      return sendNoStoreReply(reply, isHealthy ? 200 : 503, 'application/json', unauthPayload);
    }

    const poolStats = getPoolStats(currentSql);
    const diskTelemetry = await collectDiskTelemetry({
      sql: dbStatus === 'connected' ? (currentSql?.noRetry || currentSql) : null,
      env
    });
    const payload = {
      success: isHealthy,
      status: isHealthy ? 'healthy' : 'degraded',
      server: 'node_native_pae_server',
      database: dbStatus,
      database_pool: poolStats,
      pool: poolStats,
      topology: 'unified_postgres',
      commit: getGitCommitSha(false, env),
      uptime_seconds: Math.floor(process.uptime()),
      active_http_requests: activeHttpRequests,
      active_db_bridge_sockets: activeDbBridgeSockets,
      seconds_since_last_request: secondsSinceLastRequest,
      background_queue: {
        pending: taskQueue.pending,
        active: taskQueue.active,
        max_pending: taskQueue.maxPending
      },
      cache_registry: getWorkspaceCacheRegistryStats(),
      disk: diskTelemetry,
      timestamp: new Date().toISOString()
    };

    if (dbError || !isHealthy) {
      payload.error = 'DB_UNAVAILABLE';
      payload.message = dbError ? redactSecrets(dbError) : 'Database connection unavailable.';
    }

    return sendNoStoreReply(reply, isHealthy ? 200 : 503, 'application/json', payload);
  });
}
