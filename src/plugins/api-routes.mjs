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
  resolveActiveWorkspaceId
} from '../modules/workspaces/context.mjs';
import { invalidateFolderCache, invalidateGlobalPulseCache } from '../lib/cache-registry.mjs';
import { normalizeRawUrlPathForRouter } from '../lib/validators.mjs';
import {
  requestContextStorage,
  checkPinterestCircuitBreaker,
  getCorsHeaders,
  jsonResponse,
  invalidateEdgeCache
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

const CREATOR_CRAWLER_PATHS = new Set([
  '/api/creators/dispatch-crawl',
  '/api/creators/sync',
  '/api/creators/sync-boards',
  '/api/creators/sync-pins',
  '/api/creators/fast-refresh',
  '/api/creators/audit-sweep',
  '/api/creators/quick-pulse',
  '/api/creators/deep-harvest',
  '/api/creators/related-pins/harvest-live'
]);

const FLEET_ROUTABLE_NEWBORN_PATHS = new Set([
  '/api/newborn/cluster/hunt',
  '/api/newborn/discover',
  '/api/newborn/snowball'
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
    pathname === '/api/keywords/trends' ||
    pathname === '/api/keywords/trends/popular-pins' ||
    pathname === '/api/keywords/related-interests' ||
    pathname === '/api/keywords/typeahead' ||
    pathname === '/api/newborn/idea-intelligence'
  );
}

function isNonDbApiRoute(method, pathname) {
  return (
    pathname === '/api/cache/invalidate' ||
    pathname === '/api/pins/resolve-shortlink' ||
    pathname === '/api/urls/global-saves' ||
    pathname === '/api/urls/batch-global-saves' ||
    (method === 'GET' && (
      pathname === '/api/workspaces' ||
      pathname === '/api/workspaces/settings' ||
      pathname === '/api/newborn/settings' ||
      pathname === '/api/newborn/launchpad' ||
      pathname === '/api/newborn/idea-intelligence' ||
      pathname === '/api/newborn/clusters'
    )) ||
    (method === 'POST' && pathname === '/api/workspaces/switch') ||
    pathname.startsWith('/api/boards/') ||
    pathname.endsWith('/latest-pins')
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
    const sql = env?.SQL_CLIENT || (effectiveDsn ? getSqlClient(env) : null);

    // 2. Pinterest Rate-Limit Circuit Breaker Gate
    const isMutatingMethod = method === 'POST' || method === 'DELETE' || method === 'PUT' || method === 'PATCH';
    const isProxyGet = isPinterestOutboundProxyGet(method, pathname);
    const isLiveScrapeGet = isProxyGet || (
      method === 'GET' && searchParams.get('refresh') === 'true' && (
        pathname === '/api/creators/board-detail' ||
        pathname.startsWith('/api/pins/')
      )
    );
    const isCrawlerEndpoint =
      pathname === '/api/keywords/sync' ||
      pathname === '/api/keywords/trends' ||
      pathname === '/api/keywords/trends/refresh' ||
      CREATOR_CRAWLER_PATHS.has(pathname) ||
      (NEWBORN_CRAWLER_PATHS.has(pathname) && !FLEET_ROUTABLE_NEWBORN_PATHS.has(pathname)) ||
      /^\/api\/newborn\/candidates\/[^/]+\/fetch-account$/.test(pathname) ||
      (pathname.startsWith('/api/pins/') && pathname.endsWith('/sync')) ||
      isLiveScrapeGet;

    if (isCrawlerEndpoint && (isMutatingMethod || isLiveScrapeGet)) {
      const cb = await checkPinterestCircuitBreaker(env);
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
          reason: cb.reason
        });
      }
    }

    // 3. Database Availability Gate (preserving non-DB allowlist)
    if (!sql && !isNonDbApiRoute(method, pathname)) {
      return jsonResponse({
        error: 'DATABASE_URL secret is not set on server environment.',
        hint: 'Configure DATABASE_URL in .env or environment settings.'
      }, 500, 0, null, reply);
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

  // Authenticated Cache Invalidation Endpoint
  app.post('/api/cache/invalidate', async (request) => {
    const { env: routeEnv, ctx: routeCtx } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    invalidateFolderCache();
    await invalidateEdgeCache();
    await invalidateGlobalPulseCache(routeEnv, routeCtx).catch(() => {});
    return jsonResponse({
      success: true,
      invalidated: true,
      epoch: String(Date.now()),
      scope: body?.scope || 'all',
      event: body?.event || 'manual'
    });
  });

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
