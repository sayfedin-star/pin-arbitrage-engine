/**
 * Native Fastify v5 Dual-Auth Gate & Request Context Plugin (src/plugins/auth-gate.mjs)
 * Non-encapsulated root plugin (`Symbol.for('skip-override') = true`).
 */

import {
  hasMalformedRequestTarget,
  sanitizeRequestHost,
  normalizeRawUrlPathForRouter,
  sanitizeNextRedirectPath
} from '../lib/validators.mjs';
import {
  SESSION_COOKIE_NAME,
  CSRF_HEADER_NAME,
  SESSION_MAX_AGE_SEC,
  LOGIN_MAX_FAILURES,
  LOGIN_LOCKOUT_WINDOW_MS,
  timingSafeEqualStr,
  inspectAuthConfig,
  hasForbiddenQueryApiKey,
  verifyMachineApiKey,
  issueSessionCookie,
  buildClearSessionCookieHeader,
  verifySessionCookie,
  verifyCookieCsrf,
  getTrustedClientIp,
  checkLoginRateLimit,
  recordLoginFailure,
  clearLoginFailures,
  isPublicUnauthenticatedRoute
} from '../http/auth-gate.mjs';
import { HTML_HEADERS, requestContextStorage, getCorsHeaders } from '../http/security-and-response.mjs';
import { sanitizeParsedJsonBody } from '../http/json-body-sanitizer.mjs';
import { parseWorkspaceIdFromRequest } from '../modules/workspaces/context.mjs';
import { getLoginPageHtml } from '../ui/login/index.mjs';

function buildPageHtmlHeaders(allowDevIframe) {
  if (!allowDevIframe) return HTML_HEADERS;
  const headers = {
    ...HTML_HEADERS,
    'Content-Security-Policy': HTML_HEADERS['Content-Security-Policy'].replace("frame-ancestors 'none';", 'frame-ancestors *;')
  };
  delete headers['X-Frame-Options'];
  return headers;
}

function sendAuthJson(reply, status, payload, dynamicCors = null, extraHeaders = null) {
  reply.code(status);
  reply.header('Content-Type', 'application/json; charset=utf-8');
  reply.header('Cache-Control', 'private, no-store, no-cache, must-revalidate');
  reply.header('Pragma', 'no-cache');
  if (dynamicCors) {
    for (const [k, v] of Object.entries(dynamicCors)) reply.header(k, v);
  }
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) reply.header(k, v);
  }
  return reply.send(payload);
}

const PUBLIC_GET_ROUTE_PATTERNS = new Set([
  '/login',
  '/api/health',
  '/pae-shell.js',
  '/robots.txt',
  '/favicon.ico',
  '/favicon.svg',
  '/favicon.png',
  '/assets/js/:assetFile',
  '/vendor/:assetFile'
]);

const PUBLIC_POST_ROUTE_PATTERNS = new Set([
  '/api/auth/login',
  '/api/auth/logout'
]);

function matchesPublicRoutePattern(method, routePattern) {
  if (typeof routePattern !== 'string' || !routePattern) return false;
  if (method === 'GET' || method === 'HEAD') return PUBLIC_GET_ROUTE_PATTERNS.has(routePattern);
  if (method === 'POST') return PUBLIC_POST_ROUTE_PATTERNS.has(routePattern);
  return false;
}

function attachRequestShims(request, fullUrl) {
  if (typeof request.headers.get !== 'function') {
    request.headers.get = (name) => {
      const val = request.headers[String(name).toLowerCase()];
      if (Array.isArray(val)) return val.join(', ');
      return val !== undefined ? String(val) : null;
    };
  }
  if (typeof request.json !== 'function') {
    request.json = async () => {
      if (request._paeJsonParsed) return request.body;
      if (request.body === undefined) return {};
      const assertPlainObj = (val) => {
        if (!val || typeof val !== 'object' || Array.isArray(val)) {
          const err = new Error('Request body must be a JSON object.');
          err.status = 400;
          err.statusCode = 400;
          throw err;
        }
        return sanitizeParsedJsonBody(val);
      };
      const ct = String(request.headers?.['content-type'] || '').toLowerCase();
      if (ct.includes('application/json') || ct.includes('+json')) {
        return assertPlainObj(request.body);
      }
      if (request.body === null) return assertPlainObj(null);
      if (typeof request.body === 'string') {
        const trimmed = request.body.trim();
        return trimmed ? assertPlainObj(JSON.parse(trimmed)) : {};
      }
      if (Buffer.isBuffer(request.body)) {
        const trimmed = request.body.toString('utf8').trim();
        return trimmed ? assertPlainObj(JSON.parse(trimmed)) : {};
      }
      return assertPlainObj(request.body);
    };
  }
  if (typeof request.text !== 'function') {
    request.text = async () => {
      if (request.body === undefined || request.body === null) return '';
      if (typeof request.body === 'string') return request.body;
      if (Buffer.isBuffer(request.body)) return request.body.toString('utf8');
      return JSON.stringify(request.body);
    };
  }
  request.fullUrl = fullUrl;
  request.authMode = null;
  request.csrfToken = '';
}

export async function authGatePlugin(app, options = {}) {
  const env = options.env || {};
  const ctx = options.ctx || null;
  const loginHtmlHeaders = buildPageHtmlHeaders(Boolean(options.allowDevIframe));

  app.decorateRequest('authMode', null);
  app.decorateRequest('csrfToken', '');
  app.decorateRequest('fullUrl', '');

  // 1. Callback-style root onRequest hook entering AsyncLocalStorage so store persists into all handlers
  app.addHook('onRequest', (request, reply, done) => {
    const reqUrl = String(request.url || '/');
    const qIdx = reqUrl.indexOf('?');
    const searchParams = new URLSearchParams(qIdx === -1 ? '' : reqUrl.slice(qIdx + 1));
    const fallbackPort = process.env.PORT || 3000;
    const hostCheck = sanitizeRequestHost(request.headers?.host, fallbackPort);
    const safeHost = hostCheck.valid ? hostCheck.host : `127.0.0.1:${Number(fallbackPort) || 3000}`;
    const fullUrl = `${request.protocol || 'http'}://${safeHost}${reqUrl}`;
    attachRequestShims(request, fullUrl);

    const dynamicCors = getCorsHeaders(request.headers?.origin || null, env);
    const outerStore = requestContextStorage.getStore();
    const externalCustomCtx = outerStore?.customCtx && outerStore.customCtx !== ctx ? outerStore.customCtx : null;
    const store = {
      request,
      reply,
      env,
      ctx: externalCustomCtx || ctx,
      customCtx: externalCustomCtx,
      origin: dynamicCors['Access-Control-Allow-Origin'] || null,
      workspaceId: parseWorkspaceIdFromRequest(request, searchParams),
      csrfToken: ''
    };
    requestContextStorage.run(store, done);
  });

  // 2. Async onRequest hook enforcing Host/Path hygiene, OPTIONS, query-key ban, Dual Auth Path A/B, and CSRF
  app.addHook('onRequest', async (request, reply) => {
    // Step 0A (P0-1): Reject malformed Host headers before any routing or allowlist check
    const hostCheck = sanitizeRequestHost(request.headers?.host, process.env.PORT || 3000);
    if (!hostCheck.valid) {
      return reply
        .code(400)
        .type('application/json; charset=utf-8')
        .send({ success: false, error: 'INVALID_HOST', message: 'Malformed Host header.' });
    }

    // Step 0B (P0-2): Reject fragments (#), non-origin-form, backslash, %2F, %5C, %00, or control chars
    const rawReqUrl = request.raw?.url;
    const reqUrl = String(request.url || '/');
    if (
      (rawReqUrl !== undefined && rawReqUrl !== null && hasMalformedRequestTarget(rawReqUrl)) ||
      hasMalformedRequestTarget(reqUrl)
    ) {
      return reply
        .code(400)
        .type('application/json; charset=utf-8')
        .send({ success: false, error: 'BAD_REQUEST', message: 'Invalid characters in request path.' });
    }

    // Step 0C (P0-1): Extract path & query directly from request.url (exact parity with find-my-way)
    const method = (request.method || 'GET').toUpperCase();
    const qIdx = reqUrl.indexOf('?');
    const rawPathname = qIdx === -1 ? reqUrl : reqUrl.slice(0, qIdx);
    const searchParams = new URLSearchParams(qIdx === -1 ? '' : reqUrl.slice(qIdx + 1));
    const pathname = normalizeRawUrlPathForRouter(rawPathname);
    const pathLower = pathname.toLowerCase();
    const matchedRouteUrl = request.routeOptions?.url || '';
    request.fullUrl = `${request.protocol || 'http'}://${hostCheck.host}${reqUrl}`;
    const dynamicCors = getCorsHeaders(request.headers?.origin || null, env);

    if (method === 'OPTIONS') {
      reply.code(204);
      for (const [k, v] of Object.entries(dynamicCors)) reply.header(k, v);
      reply.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      reply.header('Access-Control-Max-Age', '86400');
      return reply.send();
    }

    if (hasForbiddenQueryApiKey(searchParams)) {
      return sendAuthJson(reply, 401, {
        success: false,
        error: 'UNAUTHORIZED',
        message: 'Passing API keys in URL query string is deprecated and forbidden. Use x-api-key or Authorization header.'
      }, dynamicCors);
    }

    const authConfig = inspectAuthConfig(env);
    const apiKeyResult = verifyMachineApiKey(request, env, authConfig);
    if (apiKeyResult.matched) {
      request.authMode = 'api_key';
    } else if (!apiKeyResult.provided && String(request.headers?.cookie || '').includes(`${SESSION_COOKIE_NAME}=`)) {
      const sessionResult = verifySessionCookie(request, env);
      if (sessionResult.valid) {
        request.authMode = 'session';
        request.csrfToken = sessionResult.csrfToken;
        const store = requestContextStorage.getStore();
        if (store) store.csrfToken = sessionResult.csrfToken;
      }
    }

    const isMutating = method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';
    const isLoginPostRoute = method === 'POST' && pathLower === '/api/auth/login' && matchedRouteUrl === '/api/auth/login';
    if (request.authMode === 'session' && isMutating && !isLoginPostRoute) {
      const csrfCheck = verifyCookieCsrf(request, env);
      if (!csrfCheck.ok) {
        return sendAuthJson(reply, 403, {
          success: false,
          error: 'CSRF_REJECTED',
          message: csrfCheck.reason || `Missing or invalid ${CSRF_HEADER_NAME} header.`
        }, dynamicCors);
      }
    }

    if (isPublicUnauthenticatedRoute(method, pathname) && matchesPublicRoutePattern(method, matchedRouteUrl)) return;

    if (authConfig.misconfigured) {
      return sendAuthJson(reply, 503, {
        success: false,
        error: 'AUTH_MISCONFIGURED',
        message: authConfig.misconfiguredReason
      }, dynamicCors);
    }

    // P3-1: Explicit invalid x-api-key / Bearer on any protected route (including SSR) returns 401 JSON immediately
    if (apiKeyResult.provided && !apiKeyResult.matched) {
      return sendAuthJson(reply, 401, {
        success: false,
        error: 'UNAUTHORIZED',
        message: 'Unauthorized: Invalid authentication token.'
      }, dynamicCors);
    }

    if (request.authMode === 'api_key' || request.authMode === 'session') return;
    if (!apiKeyResult.provided && authConfig.allowDevBypass) {
      request.authMode = 'dev_bypass';
      return;
    }

    let decodedPathLower = pathLower;
    try {
      decodedPathLower = decodeURIComponent(pathname).toLowerCase();
    } catch (_) {
      decodedPathLower = pathLower;
    }
    const isApiRequestPath = (
      pathLower === '/api' ||
      pathLower.startsWith('/api/') ||
      decodedPathLower === '/api' ||
      decodedPathLower.startsWith('/api/')
    );
    if (isApiRequestPath || (method !== 'GET' && method !== 'HEAD')) {
      return sendAuthJson(reply, 401, {
        success: false,
        error: 'UNAUTHORIZED',
        message: 'Authentication required. Sign in at /login or supply x-api-key / Authorization header.'
      }, dynamicCors);
    }

    const safeNext = sanitizeNextRedirectPath(rawReqUrl || reqUrl, '/');
    reply
      .code(302)
      .header('Location', `/login?next=${encodeURIComponent(safeNext)}`)
      .header('Cache-Control', 'private, no-store, no-cache, must-revalidate');
    return reply.send('');
  });

  // 2B. Root preHandler sanitizing mutating bodies outside apiRoutesPlugin (e.g. /api/internal/ingest, /api/auth/login)
  app.addHook('preHandler', async (request, reply) => {
    const method = (request.method || 'GET').toUpperCase();
    if (method !== 'POST' && method !== 'PUT' && method !== 'PATCH' && method !== 'DELETE') return;
    const matchedUrl = request.routeOptions?.url || '';
    if (matchedUrl === '/api/internal/ingest') {
      const dynamicCors = getCorsHeaders(request.headers?.origin || null, env);
      let candidate = request.body;
      if (candidate !== undefined) {
        const ct = String(request.headers?.['content-type'] || '').toLowerCase();
        if (!ct.includes('application/json') && !ct.includes('+json')) {
          if (Buffer.isBuffer(candidate)) candidate = candidate.toString('utf8');
          if (typeof candidate === 'string') {
            const trimmed = candidate.trim();
            if (!trimmed) candidate = {};
            else {
              try { candidate = JSON.parse(trimmed); } catch (_) {
                return sendAuthJson(reply, 400, { success: false, error: 'BAD_REQUEST', message: 'Request body must be a JSON object.' }, dynamicCors);
              }
            }
          }
        }
        if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
          return sendAuthJson(reply, 400, { success: false, error: 'BAD_REQUEST', message: 'Request body must be a JSON object.' }, dynamicCors);
        }
        const cleanBody = sanitizeParsedJsonBody(candidate);
        for (const strKey of ['type', 'creator', 'account_username']) {
          if (cleanBody[strKey] !== undefined && cleanBody[strKey] !== null && typeof cleanBody[strKey] !== 'string') {
            return sendAuthJson(reply, 400, { success: false, error: 'BAD_REQUEST', message: `${strKey} must be a string.` }, dynamicCors);
          }
        }
        for (const arrKey of ['pins', 'items']) {
          if (cleanBody[arrKey] !== undefined && cleanBody[arrKey] !== null && !Array.isArray(cleanBody[arrKey])) {
            return sendAuthJson(reply, 400, { success: false, error: 'BAD_REQUEST', message: `${arrKey} must be an array.` }, dynamicCors);
          }
        }
        request.body = cleanBody;
        request._paeJsonParsed = true;
      }
      return;
    }
    if (matchedUrl === '/api/auth/login' && request.body && typeof request.body === 'object' && !Array.isArray(request.body) && !request._paeJsonParsed) {
      request.body = sanitizeParsedJsonBody(request.body);
    }
  });

  // 3. Native Auth Routes
  app.get('/login', async (request, reply) => {
    for (const [k, v] of Object.entries(loginHtmlHeaders)) reply.header(k, v);
    if ((request.method || 'GET').toUpperCase() === 'HEAD') return reply.code(200).send('');
    const safeNext = sanitizeNextRedirectPath(typeof request.query?.next === 'string' ? request.query.next : '/', '/');
    return reply.code(200).send(getLoginPageHtml({ nextPath: safeNext }));
  });

  app.post('/api/auth/login', async (request, reply) => {
    const authConfig = inspectAuthConfig(env);
    const dynamicCors = getCorsHeaders(request.headers?.origin || null, env);

    if (authConfig.keyEqualsPin) {
      return sendAuthJson(reply, 503, { success: false, error: 'AUTH_MISCONFIGURED', message: authConfig.misconfiguredReason }, dynamicCors);
    }
    if (!authConfig.shieldPin) {
      return sendAuthJson(reply, 503, { success: false, error: 'PIN_NOT_CONFIGURED', message: 'SHIELD_PIN is not configured on server.' }, dynamicCors);
    }
    if (authConfig.misconfigured) {
      return sendAuthJson(reply, 503, { success: false, error: 'AUTH_MISCONFIGURED', message: authConfig.misconfiguredReason }, dynamicCors);
    }

    const ct = String(request.headers?.['content-type'] || '').toLowerCase();
    const isJsonContentType = ct.includes('application/json') || ct.includes('+json');
    if (!isJsonContentType) {
      return sendAuthJson(reply, 400, {
        success: false,
        error: 'BAD_REQUEST',
        message: 'Login request must use Content-Type: application/json with a JSON object body.'
      }, dynamicCors);
    }
    if (!request.body || typeof request.body !== 'object' || Array.isArray(request.body)) {
      return sendAuthJson(reply, 400, {
        success: false,
        error: 'BAD_REQUEST',
        message: 'Request body must be a JSON object.'
      }, dynamicCors);
    }
    const body = request.body;
    if (body.pin !== undefined && typeof body.pin !== 'string') {
      return sendAuthJson(reply, 400, {
        success: false,
        error: 'BAD_REQUEST',
        message: 'PIN must be a string.'
      }, dynamicCors);
    }

    const clientIp = getTrustedClientIp(request);
    const rateStatus = checkLoginRateLimit(clientIp);
    if (rateStatus.limited) {
      const retryAfterSec = rateStatus.retryAfterSec || Math.ceil(LOGIN_LOCKOUT_WINDOW_MS / 1000);
      return sendAuthJson(reply, 429, {
        success: false,
        error: 'TOO_MANY_ATTEMPTS',
        message: 'Too many failed sign-in attempts. Please retry later.',
        retry_after_seconds: retryAfterSec
      }, dynamicCors, { 'Retry-After': String(retryAfterSec) });
    }

    const candidatePin = typeof body.pin === 'string' ? body.pin.trim() : '';
    if (!candidatePin || !timingSafeEqualStr(candidatePin, authConfig.shieldPin)) {
      const failures = recordLoginFailure(clientIp);
      const remaining = Math.max(0, LOGIN_MAX_FAILURES - failures);
      return sendAuthJson(reply, 401, {
        success: false,
        error: 'UNAUTHORIZED',
        message: remaining > 0 ? `Invalid PIN. ${remaining} attempt${remaining === 1 ? '' : 's'} remaining.` : 'Invalid PIN. Account temporarily locked.'
      }, dynamicCors);
    }

    clearLoginFailures(clientIp);
    const issued = issueSessionCookie(env, {
      maxAgeSec: SESSION_MAX_AGE_SEC,
      secure: request.protocol === 'https' || authConfig.envMode.isProd
    });
    if (!issued) {
      return sendAuthJson(reply, 503, { success: false, error: 'AUTH_MISCONFIGURED', message: 'Unable to derive session signing key.' }, dynamicCors);
    }

    return sendAuthJson(reply, 200, {
      success: true,
      authenticated: true,
      csrf_token: issued.csrfToken,
      redirect_to: sanitizeNextRedirectPath(body.next, '/')
    }, dynamicCors, { 'Set-Cookie': issued.setCookie });
  });

  app.post('/api/auth/logout', async (request, reply) => {
    const authConfig = inspectAuthConfig(env);
    const dynamicCors = getCorsHeaders(request.headers?.origin || null, env);
    const secure = request.protocol === 'https' || authConfig.envMode.isProd;
    return sendAuthJson(reply, 200, { success: true }, dynamicCors, {
      'Set-Cookie': buildClearSessionCookieHeader({ secure })
    });
  });
}

authGatePlugin[Symbol.for('skip-override')] = true;
