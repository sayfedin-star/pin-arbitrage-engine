/**
 * Fastify Server Error Handler & Route-Aware 405/404 Not-Found Routing Helper
 */

import { isTransientPgConnectionError } from '../db/client.mjs';
import { isReservedKeywordRouteSegment, safeDecodeUriParam } from '../domain/keyword-slug.mjs';
import {
  RESERVED_KEYWORD_SLUGS,
  redactSecrets,
  normalizePath,
  jsonResponse,
  methodNotAllowedResponse
} from './security-and-response.mjs';

const HTTP_METHOD_ORDER = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];
const ALLOWED_CAMPAIGN_ROOMS = new Set(['keywords', 'creators', 'domains', 'settings', 'discover', 'newborn', 'taxonomy', 'promoted-ads', 'promoted']);
const BAD_URL_HTML = '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><title>400 Bad Request</title></head><body><h1>400 Bad Request</h1><p>Malformed percent-encoding in request URL.</p></body></html>';
const RETIRED_FOLDER_ID_SLUGS = new Set(['items']);
const RETIRED_NEWBORN_RUN_ID_SLUGS = new Set(['clear-empty', 'bulk-delete']);
const RETIRED_PIN_GRAPH_SEED_SLUGS = new Set(['dispatch']);
const RETIRED_TRACKED_PIN_SLUGS = new Set(['sync-top-n']);
const STATIC_ASSET_EXT_RE = /\.(?:ico|png|jpe?g|gif|svg|webp|css|js|map|woff2?|ttf|xml|txt|json)$/i;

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
    if (isReservedKeywordRouteSegment(reqSegs[1])) return false;
  } else if (entry.rawUrl === '/campaigns/:folderId/:room') {
    if (!ALLOWED_CAMPAIGN_ROOMS.has(reqSegs[2].toLowerCase())) return false;
  } else if (entry.rawUrl === '/api/folders/:id') {
    if (RETIRED_FOLDER_ID_SLUGS.has(reqSegs[2].toLowerCase())) return false;
  } else if (entry.rawUrl === '/api/newborn/runs/:id') {
    if (RETIRED_NEWBORN_RUN_ID_SLUGS.has(reqSegs[3].toLowerCase())) return false;
  } else if (entry.rawUrl === '/api/folders/:id/pin-graph-seeds/:pinId') {
    if (RETIRED_PIN_GRAPH_SEED_SLUGS.has(reqSegs[4].toLowerCase())) return false;
  } else if (entry.rawUrl === '/api/folders/:id/tracked-pins/:pinId') {
    if (RETIRED_TRACKED_PIN_SLUGS.has(reqSegs[4].toLowerCase())) return false;
  }

  return true;
}

/**
 * Registers the JSON content-type parser and canonical Fastify error handler
 * (including 503 DB_UNAVAILABLE, 413 PAYLOAD_TOO_LARGE, and 415 UNSUPPORTED_MEDIA_TYPE).
 */
export function registerServerErrorHandler(app) {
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
        return reply
          .code(400)
          .header('Content-Type', 'text/html; charset=utf-8')
          .header('Cache-Control', 'private, no-store, no-cache, must-revalidate')
          .header('Pragma', 'no-cache')
          .header('X-Content-Type-Options', 'nosniff')
          .send(BAD_URL_HTML);
      }
      return reply
        .code(400)
        .header('Content-Type', 'application/json; charset=utf-8')
        .header('Cache-Control', 'private, no-store, no-cache, must-revalidate')
        .header('Pragma', 'no-cache')
        .send({
          success: false,
          error: 'BAD_REQUEST',
          code: 'INVALID_URL_ENCODING',
          message: redactSecrets(err?.message || 'Malformed percent-encoding in request URL.')
        });
    }
    if (!isSyntax && !(err?.statusCode || err?.status) && isTransientPgConnectionError(err)) {
      return reply
        .code(503)
        .header('Content-Type', 'application/json; charset=utf-8')
        .header('Cache-Control', 'private, no-store, no-cache, must-revalidate')
        .header('Pragma', 'no-cache')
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
      : status === 415 ? 'UNSUPPORTED_MEDIA_TYPE'
      : status === 503 ? 'SERVICE_UNAVAILABLE'
      : 'INTERNAL_SERVER_ERROR';
    return reply
      .code(status)
      .header('Content-Type', 'application/json; charset=utf-8')
      .header('Cache-Control', 'private, no-store, no-cache, must-revalidate')
      .header('Pragma', 'no-cache')
      .send({
        success: false,
        error: errorCode,
        message: redactSecrets(err?.message || 'An unexpected internal error occurred')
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

        return reply
          .code(404)
          .header('Content-Type', 'text/plain; charset=utf-8')
          .header('Cache-Control', 'private, no-store, no-cache, must-revalidate')
          .header('Pragma', 'no-cache')
          .header('X-Content-Type-Options', 'nosniff')
          .send('Page Not Found');
      });
    }
  };
}
