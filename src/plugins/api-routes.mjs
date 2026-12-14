/**
 * src/plugins/api-routes.mjs
 *
 * Native Fastify v5 Radix-Tree API Plugin.
 * Encapsulates an API-scoped `preHandler` hook (circuit breaker, DB availability gate,
 * active workspace resolution, `request.paeApi` population) and registers all 17 native
 * domain route plugins plus `POST /api/cache/invalidate`.
 */

import { getSqlClient } from '../db/client.mjs';
import {
  parseWorkspaceIdFromRequest,
  resolveActiveWorkspaceId,
  invalidateWorkspaceCache
} from '../modules/workspaces/context.mjs';
import { CANONICAL_CACHE_SCOPES } from '../lib/cache-epochs.mjs';
import {
  invalidateWorkspaceCaches,
  invalidateWorkspaceSettingsBootstrapCache
} from '../lib/cache-registry.mjs';
import {
  inMemoryRunProgressCache,
  activeRunAbortControllers
} from '../modules/newborn/run-queue-state.mjs';
import { normalizeRawUrlPathForRouter } from '../lib/validators.mjs';
import { sanitizeParsedJsonBody } from '../http/json-body-sanitizer.mjs';
import { parseStrictPositiveInt } from '../modules/workspaces/entity-lifecycle.mjs';
import {
  requestContextStorage,
  checkPinterestCircuitBreaker,
  getCorsHeaders,
  jsonResponse,
  apiError,
  invalidateEdgeCache,
  invalidateWorkspaceEdgeCache
} from '../http/security-and-response.mjs';

import { NEWBORN_CRAWLER_PATHS } from '../routes/newborn-helpers.mjs';
import { workspacesRoutesPlugin } from '../routes/workspaces.mjs';
import { watchlistRoutesPlugin } from '../routes/watchlist.mjs';
import { pulseRoutesPlugin } from '../routes/pulse.mjs';
import { domainsRoutesPlugin } from '../routes/domains.mjs';
import { foldersRoutesPlugin } from '../routes/folders.mjs';
import { pinsRoutesPlugin } from '../routes/pins.mjs';
import { urlGlobalSavesRoutesPlugin } from '../routes/urls-global-saves.mjs';
import { newbornSettingsRoutesPlugin } from '../routes/newborn-settings-routes.mjs';
import { newbornCandidatesRoutesPlugin } from '../routes/newborn-candidates-routes.mjs';
import { newbornRunsRoutesPlugin } from '../routes/newborn-runs-routes.mjs';
import { creatorsCrudRoutesPlugin } from '../routes/creators-crud-routes.mjs';
import { creatorsSyncRoutesPlugin } from '../routes/creators-sync-routes.mjs';
import { creatorsBoardsRoutesPlugin } from '../routes/creators-boards-routes.mjs';
import { creatorsAnalyticsRoutesPlugin } from '../routes/creators-analytics-routes.mjs';
import { keywordsCrudRoutesPlugin } from '../routes/keywords-crud-routes.mjs';
import { keywordsSerpRoutesPlugin } from '../routes/keywords-serp-routes.mjs';
import { keywordsExpansionRoutesPlugin } from '../routes/keywords-expansion-routes.mjs';
import { registerPostCrawlFanoutRoute } from '../routes/post-crawl-fanout-route.mjs';

const CANONICAL_SCOPE_SET = new Set(CANONICAL_CACHE_SCOPES);
const GLOBAL_WILDCARD_SCOPES = new Set(['global', 'all', 'all_folders', '*']);

const FLEET_ROUTABLE_NEWBORN_PATHS = new Set([
  '/api/newborn/cluster/hunt',
  '/api/newborn/cluster/build',
  '/api/newborn/cluster/enrich',
  '/api/newborn/discover'
]);

function isPinterestOutboundProxyGet(method, pathname) {
  if (method !== 'GET') return false;
  return (
    pathname === '/api/keywords/visual-search' ||
    pathname === '/api/urls/global-saves' ||
    pathname === '/api/pins/resolve-shortlink' ||
    /^\/api\/pins\/[^/]+\/annotations-intel$/.test(pathname) ||
    /^\/api\/boards\/[^/]+\/sections$/.test(pathname) ||
    /^\/api\/creators\/[^/]+\/latest-pins$/.test(pathname) ||
    /^\/api\/creators\/[^/]+\/boards\/[^/]+\/latest-pins$/.test(pathname) ||
    pathname === '/api/keywords/trends' ||
    pathname === '/api/keywords/trends/popular-pins' ||
    pathname === '/api/keywords/related-interests' ||
    pathname === '/api/keywords/typeahead' ||
    pathname === '/api/newborn/idea-intelligence'
  );
}

function resolveOutboundCircuitBreakerHost(pathname) {
  if (pathname === '/api/keywords/trends' || pathname === '/api/keywords/trends/popular-pins') {
    return 'trends';
  }
  if (
    pathname === '/api/urls/global-saves' ||
    pathname === '/api/urls/batch-global-saves' ||
    pathname === '/api/pins/resolve-shortlink'
  ) {
    return 'api';
  }
  if (
    /^\/api\/creators\/[^/]+\/latest-pins$/.test(pathname) ||
    /^\/api\/creators\/[^/]+\/boards\/[^/]+\/latest-pins$/.test(pathname) ||
    /^\/api\/pins\/[^/]+\/related-pins\/hydrate$/.test(pathname)
  ) {
    return 'pidgets';
  }
  return 'www';
}

function isNonDbApiRoute(method, pathname) {
  return (
    pathname === '/api/cache/invalidate' ||
    pathname === '/api/cache/post-crawl-fanout' ||
    pathname === '/api/pins/resolve-shortlink' ||
    pathname === '/api/urls/global-saves' ||
    pathname === '/api/urls/batch-global-saves' ||
    (method === 'GET' && (
      pathname === '/api/workspaces' ||
      pathname === '/api/workspaces/settings' ||
      pathname === '/api/newborn/launchpad' ||
      pathname === '/api/newborn/idea-intelligence' ||
      pathname === '/api/newborn/clusters'
    )) ||
    (method === 'POST' && pathname === '/api/workspaces/switch')
  );
}

/**
 * Registers all native Fastify v5 domain API route plugins under an encapsulated
 * `preHandler` hook that populates `request.paeApi`.
 */
export async function apiRoutesPlugin(app, options = {}) {
  const env = options.env || {};
  const ctx = options.ctx || null;

  app.decorateRequest('paeApi', null);

  app.addHook('preHandler', async (request, reply) => {
    const reqUrl = String(request.url || '/api');
    const qIdx = reqUrl.indexOf('?');
    const rawPathname = qIdx === -1 ? reqUrl : reqUrl.slice(0, qIdx);
    const searchParams = new URLSearchParams(qIdx === -1 ? '' : reqUrl.slice(qIdx + 1));
    const pathname = normalizeRawUrlPathForRouter(rawPathname);
    const method = (request.method || 'GET').toUpperCase();

    // 1. Unified SQL Client Resolution (respect explicit empty DATABASE_URL override)
    const effectiveDsn = Object.prototype.hasOwnProperty.call(env || {}, 'DATABASE_URL')
      ? env.DATABASE_URL
      : process.env?.DATABASE_URL;
    const sql = env?.SQL_CLIENT || (effectiveDsn ? getSqlClient(env, { connection: { jit: 'off' } }) : null);

    // 2. Pinterest Rate-Limit Circuit Breaker Gate (direct-egress proxy/crawler endpoints only; fleet-routable & validated direct routes gate internally)
    const isMutatingMethod = method === 'POST' || method === 'DELETE' || method === 'PUT' || method === 'PATCH';
    if (isMutatingMethod && request.body !== undefined && !request._paeJsonParsed) {
      const ct = String(request.headers?.['content-type'] || '').toLowerCase();
      const isJsonCt = ct.includes('application/json') || ct.includes('+json');
      let candidate = request.body;
      if (!isJsonCt) {
        if (Buffer.isBuffer(candidate)) candidate = candidate.toString('utf8');
        if (typeof candidate === 'string') {
          const trimmed = candidate.trim();
          if (!trimmed) {
            candidate = {};
          } else {
            try {
              candidate = JSON.parse(trimmed);
            } catch (_) {
              return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Request body must be a JSON object.' }, 400, -1);
            }
          }
        }
      }
      if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Request body must be a JSON object.' }, 400, -1);
      }
      request.body = sanitizeParsedJsonBody(candidate);
      request._paeJsonParsed = true;
    }
    const isProxyGet = isPinterestOutboundProxyGet(method, pathname);
    const isCrawlerEndpoint =
      (NEWBORN_CRAWLER_PATHS.has(pathname) && !FLEET_ROUTABLE_NEWBORN_PATHS.has(pathname)) ||
      /^\/api\/newborn\/candidates\/[^/]+\/fetch-account$/.test(pathname) ||
      /^\/api\/pins\/[^/]+\/related-pins\/hydrate$/.test(pathname) ||
      isProxyGet;

    if (isCrawlerEndpoint && (isMutatingMethod || isProxyGet)) {
      const cbHost = resolveOutboundCircuitBreakerHost(pathname);
      const cb = await checkPinterestCircuitBreaker(env, cbHost);
      if (cb?.active) {
        const requestOrigin = request.headers?.origin || request.headers?.Origin || null;
        const dynamicCors = getCorsHeaders(requestOrigin, env);
        reply.code(429);
        reply.header('Content-Type', 'application/json; charset=utf-8');
        reply.header('Retry-After', String(cb.remaining_seconds));
        reply.header('X-Circuit-Breaker', 'OPEN');
        for (const [k, v] of Object.entries(dynamicCors)) {
          reply.header(k, v);
        }
        return reply.send({
          success: false,
          error: 'PINTEREST_RATE_LIMITED',
          message: `Pinterest rate-limit circuit breaker is active. Operations cooling down for ${cb.remaining_seconds}s.`,
          retry_after: cb.remaining_seconds,
          reason: cb.reason,
          ...(cb.host ? { host: cb.host } : {})
        });
      }
    }

    // 3. Database Availability Gate (preserving non-DB allowlist)
    if (!sql && !isNonDbApiRoute(method, pathname)) {
      return apiError(
        'DB_UNAVAILABLE',
        'Database connection unavailable.',
        503,
        { hint: 'Configure DATABASE_URL in .env or environment settings.' },
        null,
        reply
      );
    }

    // 4. Active Workspace Resolution & AsyncLocalStorage / `request.paeApi` Binding
    const outerStore = requestContextStorage.getStore();
    const externalCustomCtx = outerStore?.customCtx && outerStore.customCtx !== ctx ? outerStore.customCtx : null;
    const effectiveCtx = externalCustomCtx || ctx;
    const workspaceId = sql
      ? await resolveActiveWorkspaceId(sql, request, searchParams)
      : parseWorkspaceIdFromRequest(request, searchParams);
    if (outerStore) {
      outerStore.workspaceId = workspaceId;
      outerStore.ctx = effectiveCtx;
    }

    request.paeApi = {
      sql,
      workspaceId,
      env,
      ctx: effectiveCtx,
      searchParams
    };
  });

  // Authenticated Cache Invalidation Endpoint (atomic multi-scope + machine all-workspaces sentinel + gated resets)
  app.post('/api/cache/invalidate', async (request) => {
    const { workspaceId, searchParams } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    if (body?.scope !== undefined && body?.scope !== null && typeof body.scope !== 'string') {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'scope must be a string.' }, 400, -1);
    }
    if (body?.scopes !== undefined && body?.scopes !== null) {
      if (!Array.isArray(body.scopes) || body.scopes.some((s) => typeof s !== 'string' || !s.trim())) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'scopes must be an array of non-empty strings.' }, 400, -1);
      }
    }
    if (body?.event !== undefined && body?.event !== null && typeof body.event !== 'string') {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'event must be a string.' }, 400, -1);
    }
    const rawBodyWid = body?.workspace_id;
    const hasBodyWid = rawBodyWid !== undefined && rawBodyWid !== null && (typeof rawBodyWid !== 'string' || rawBodyWid.trim() !== '');
    let bodyWorkspaceId = null;
    let isAllWorkspacesSentinel = false;
    if (hasBodyWid) {
      if (typeof rawBodyWid === 'string' && rawBodyWid.trim().toLowerCase() === 'all') {
        isAllWorkspacesSentinel = true;
      } else {
        bodyWorkspaceId = parseStrictPositiveInt(rawBodyWid);
        if (!bodyWorkspaceId) {
          return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer workspace_id or "all" is required.' }, 400, -1);
        }
      }
    } else if (searchParams?.has?.('workspace_id') && String(searchParams.get('workspace_id') || '').trim().toLowerCase() === 'all') {
      isAllWorkspacesSentinel = true;
    }

    const rawCookieHeader = Array.isArray(request.headers?.cookie)
      ? request.headers.cookie.join('; ')
      : String(request.headers?.cookie || '');
    const rawEdgeAuth = Array.isArray(request.headers?.['x-pae-edge-auth'])
      ? request.headers['x-pae-edge-auth'].join(',')
      : String(request.headers?.['x-pae-edge-auth'] || '');
    const isBrowserSessionCaller = (
      request.authMode === 'session'
      || request.paeAuthMode === 'session'
      || rawEdgeAuth.split(',').some((p) => p.trim().toLowerCase() === 'cookie')
      || /(?:^|;)\s*(?:pae_shield_auth|pae_session)=/i.test(rawCookieHeader)
    );
    if (isBrowserSessionCaller && (isAllWorkspacesSentinel || (bodyWorkspaceId !== null && bodyWorkspaceId !== workspaceId))) {
      return jsonResponse({
        success: false,
        error: 'CROSS_WORKSPACE_CACHE_FLUSH_FORBIDDEN',
        message: 'Browser session callers may only invalidate cache for their active workspace.'
      }, 403, -1);
    }

    const targetWorkspaceId = isBrowserSessionCaller ? workspaceId : (bodyWorkspaceId || workspaceId);
    const hasExplicitNumericWorkspace = !isAllWorkspacesSentinel && Boolean(
      bodyWorkspaceId !== null
      || request.headers?.['x-workspace-id']
      || /(?:^|;\s*)pae_workspace_id=\d+/i.test(rawCookieHeader)
      || (searchParams?.has?.('workspace_id') && String(searchParams.get('workspace_id') || '').trim().toLowerCase() !== 'all')
    );
    const rawFid = body?.folder_id ?? searchParams?.get('folder_id') ?? null;
    let folderId = null;
    if (rawFid !== null && rawFid !== undefined && rawFid !== '') {
      folderId = parseStrictPositiveInt(rawFid);
      if (!folderId) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer folder_id is required.' }, 400, -1);
      }
    }

    const requestedScopes = [];
    const pushScopeToken = (raw) => {
      const tok = String(raw || '').trim().toLowerCase();
      if (tok && !requestedScopes.includes(tok)) requestedScopes.push(tok);
    };
    if (typeof body?.scope === 'string') {
      for (const part of body.scope.split(',')) pushScopeToken(part);
    }
    if (Array.isArray(body?.scopes)) {
      for (const item of body.scopes) pushScopeToken(item);
    }
    const hasGlobalWildcard = requestedScopes.some((s) => GLOBAL_WILDCARD_SCOPES.has(s));
    const hasWorkspaceWildcard = requestedScopes.includes('workspace');
    const specificScopes = requestedScopes.filter((s) => !GLOBAL_WILDCARD_SCOPES.has(s) && s !== 'workspace');
    const isSpecificScope = specificScopes.length > 0 && !hasGlobalWildcard && !hasWorkspaceWildcard;

    const isGlobal = isBrowserSessionCaller ? false : (
      isAllWorkspacesSentinel
      || hasGlobalWildcard
      || (!hasExplicitNumericWorkspace && !folderId && !hasWorkspaceWildcard)
    );

    let regRes = null;
    let effectiveScopes = specificScopes;
    if (isGlobal) {
      if (isSpecificScope) {
        effectiveScopes = specificScopes.includes('newborn') && !specificScopes.includes('domains')
          ? [...specificScopes, 'domains']
          : specificScopes;
        regRes = invalidateWorkspaceCaches(null, { scopes: effectiveScopes });
        const nonCanonical = effectiveScopes.filter((s) => !CANONICAL_SCOPE_SET.has(s) && s !== 'settings');
        if (nonCanonical.length > 0) await invalidateEdgeCache(...nonCanonical);
      } else {
        regRes = invalidateWorkspaceCaches(null);
        await invalidateEdgeCache();
      }
    } else if (isSpecificScope) {
      regRes = invalidateWorkspaceCaches(targetWorkspaceId, { folderId, scopes: specificScopes });
      const nonCanonical = specificScopes.filter((s) => !CANONICAL_SCOPE_SET.has(s) && s !== 'settings');
      if (nonCanonical.length > 0) await invalidateWorkspaceEdgeCache(targetWorkspaceId, ...nonCanonical);
    } else {
      regRes = invalidateWorkspaceCaches(targetWorkspaceId, { folderId });
      await invalidateWorkspaceEdgeCache(targetWorkspaceId);
    }

    const expandedSet = new Set([...effectiveScopes, ...(regRes?.expanded_scopes || [])]);
    const regEvictedSet = new Set(regRes?.evicted_caches || []);
    const intersectsSettings = !isSpecificScope || hasWorkspaceWildcard || expandedSet.has('workspace_settings') || expandedSet.has('settings');
    const intersectsWorkspaces = !isSpecificScope || hasWorkspaceWildcard || expandedSet.has('workspaces');
    const intersectsNewborn = !isSpecificScope || expandedSet.has('newborn');

    if (intersectsSettings && !regEvictedSet.has('workspaceSettingsBootstrapCache')) {
      invalidateWorkspaceSettingsBootstrapCache(isGlobal ? null : targetWorkspaceId);
    }
    if (intersectsWorkspaces) {
      invalidateWorkspaceCache();
    }
    if (intersectsNewborn) {
      for (const [runId, entry] of inMemoryRunProgressCache.entries()) {
        if (activeRunAbortControllers.has(runId)) continue;
        if (isGlobal || Number(entry?.workspace_id) === Number(targetWorkspaceId)) {
          inMemoryRunProgressCache.delete(runId);
        }
      }
    }

    const effectiveScope = isBrowserSessionCaller && (requestedScopes.length === 0 || hasGlobalWildcard)
      ? 'workspace'
      : (typeof body?.scope === 'string' && body.scope.trim()
          ? body.scope.trim()
          : (effectiveScopes.length === 1
              ? effectiveScopes[0]
              : (effectiveScopes.length > 1 ? effectiveScopes.join(',') : (hasWorkspaceWildcard ? 'workspace' : 'all'))));
    const responseScopes = isSpecificScope ? effectiveScopes : [effectiveScope];

    return jsonResponse({
      success: true,
      invalidated: true,
      invalidated_all_workspaces: isGlobal,
      epoch: String(Date.now()),
      scope: effectiveScope,
      scopes: responseScopes,
      workspace_id: isGlobal && isAllWorkspacesSentinel ? 'all' : targetWorkspaceId,
      ...(folderId ? { folder_id: folderId } : {}),
      event: body?.event || 'manual'
    });
  });

  // Machine-Authenticated 3-Pronged Post-Crawl Fan-Out Endpoint (+1 Route -> 185 / 155)
  registerPostCrawlFanoutRoute(app);

  // Register all 17 native radix-tree domain API route plugins
  app.register(workspacesRoutesPlugin);
  app.register(watchlistRoutesPlugin);
  app.register(pulseRoutesPlugin);
  app.register(domainsRoutesPlugin);
  app.register(foldersRoutesPlugin);
  app.register(pinsRoutesPlugin);
  app.register(urlGlobalSavesRoutesPlugin);
  app.register(newbornSettingsRoutesPlugin);
  app.register(newbornCandidatesRoutesPlugin);
  app.register(newbornRunsRoutesPlugin);
  app.register(creatorsCrudRoutesPlugin);
  app.register(creatorsSyncRoutesPlugin);
  app.register(creatorsBoardsRoutesPlugin);
  app.register(creatorsAnalyticsRoutesPlugin);
  app.register(keywordsCrudRoutesPlugin);
  app.register(keywordsSerpRoutesPlugin);
  app.register(keywordsExpansionRoutesPlugin);
}
