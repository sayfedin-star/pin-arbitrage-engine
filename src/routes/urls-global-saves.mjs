/**
 * Native Fastify URL Global Saves Routes
 * (src/routes/urls-global-saves.mjs)
 *
 * Registers `GET /api/urls/global-saves` and `POST /api/urls/batch-global-saves`
 * using `../modules/pins/url-global-saves-service.mjs` and `./urls-global-saves-policy.mjs`.
 */

import { chunkArray } from '../utils.mjs';
import { isFatalPgSqlError } from '../db/retry.mjs';
import { safeDecodeUriParam } from '../domain/keyword-slug.mjs';
import { sanitizeDestinationUrl } from '../core/pinterest/index.mjs';
import {
  normalizeExactPinUrlForCount,
  canonicalizeArticleUrlForCount
} from '../core/pinterest/urls.mjs';
import {
  apiOk,
  apiError,
  safeWaitUntil,
  redactSecrets,
  guardDirectModeCircuitBreaker,
  invalidateWorkspaceEdgeCache
} from '../http/security-and-response.mjs';
import { pinDossierCache } from '../lib/cache-registry.mjs';
import {
  queryDbCachedUrlGlobalSaves,
  persistUrlGlobalSavesWriteBack,
  reconcileArticleUrlGlobalSaves
} from '../modules/pins/url-global-saves-service.mjs';
import {
  verifySameOriginBrowserOrApiRequest,
  enforceBatchGlobalSavesRateLimit,
  createSingleUrlSavesRateLimiter
} from './urls-global-saves-policy.mjs';
import { resolveEffectiveWorkspaceId } from './route-helpers.mjs';

const MAX_BATCH_RAW_URLS = 50;
const MAX_ALIASES_PER_CANONICAL = 8;

/**
 * Native Fastify plugin registering `GET /api/urls/global-saves` and `POST /api/urls/batch-global-saves`.
 */
export async function urlGlobalSavesRoutesPlugin(app) {
  // Per-server-registration GET rate limiter so isolated test app instances do not collide.
  const singleUrlRateLimiter = createSingleUrlSavesRateLimiter();

  app.get('/api/urls/global-saves', async (request, reply) => {
    const paeApi = request.paeApi || {};
    const { sql = null, env = {}, workspaceId = null } = paeApi;
    const effectiveWid = resolveEffectiveWorkspaceId(workspaceId);
    const rateLimit = singleUrlRateLimiter.check(request, env, effectiveWid);
    if (rateLimit.limited) {
      return apiError(
        'RATE_LIMITED',
        'Too many global-saves requests. Please retry shortly.',
        429,
        { retry_after_seconds: rateLimit.retryAfterSec },
        { 'Retry-After': String(rateLimit.retryAfterSec) },
        reply
      );
    }

    const searchParams = paeApi.searchParams || new URL(request.fullUrl || request.url || '/', 'http://127.0.0.1').searchParams;
    const rawUrl = searchParams.get('url') || searchParams.get('destination_url') || '';
    if (!rawUrl) {
      return apiError('BAD_REQUEST', 'Missing url query parameter', 400, null, null, reply);
    }
    if (rawUrl.includes('%') && !safeDecodeUriParam(rawUrl).ok) {
      return apiError('BAD_REQUEST', 'Invalid percent-encoding in destination url', 400, null, null, reply);
    }
    const exactUrl = normalizeExactPinUrlForCount(rawUrl);
    const cleanUrl = sanitizeDestinationUrl(rawUrl);
    if (!cleanUrl || !exactUrl) {
      return apiError('BAD_REQUEST', 'Invalid destination url', 400, null, null, reply);
    }

    try {
      const fetchRes = await reconcileArticleUrlGlobalSaves(sql, exactUrl, {
        persist: false,
        workspaceId: effectiveWid
      });
      const count = Number(fetchRes?.count || 0);
      if (fetchRes && fetchRes.ok) {
        // [INVARIANT: READ-ONLY-GET-SAFE] Never persist DB mutations inside GET /api/urls/global-saves
        return apiOk({
          url: exactUrl,
          count,
          global_saves: count,
          variants: fetchRes.variants || []
        }, 200, 86400, null, reply);
      }
      return apiError(
        'URL_SAVES_FETCH_FAILED',
        fetchRes?.error || 'Failed to fetch URL global saves.',
        502,
        { url: exactUrl, count: 0, global_saves: 0 },
        null,
        reply
      );
    } catch (err) {
      return apiError(
        'FETCH_FAILED',
        redactSecrets(err?.message || String(err)),
        500,
        { url: exactUrl, count: 0, global_saves: 0 },
        null,
        reply
      );
    }
  });

  app.post('/api/urls/batch-global-saves', async (request, reply) => {
    const { sql = null, env = {}, ctx = null, workspaceId = null } = request.paeApi || {};
    const effectiveWid = resolveEffectiveWorkspaceId(workspaceId);
    const originCheck = verifySameOriginBrowserOrApiRequest(request, env);
    if (!originCheck.allowed) {
      return apiError('FORBIDDEN', originCheck.reason || 'Cross-origin request rejected.', 403, null, null, reply);
    }

    const rateLimit = enforceBatchGlobalSavesRateLimit(request, { env });
    if (rateLimit.limited) {
      return apiError(
        'RATE_LIMITED',
        'Too many batch-global-saves requests. Please retry shortly.',
        429,
        { retry_after_seconds: rateLimit.retryAfterSec },
        { 'Retry-After': String(rateLimit.retryAfterSec) },
        reply
      );
    }

    let body = {};
    try {
      body = typeof request.json === 'function' ? await request.json() : (request.body || {});
    } catch (_) {
      body = {};
    }

    const rawList = Array.isArray(body?.urls) ? body.urls : (Array.isArray(body?.destination_urls) ? body.destination_urls : []);
    if (rawList.length > MAX_BATCH_RAW_URLS) {
      return apiError(
        'TOO_MANY_URLS',
        `Maximum ${MAX_BATCH_RAW_URLS} URLs per batch-global-saves request.`,
        400,
        null,
        null,
        reply
      );
    }
    const canonicalToRawMap = new Map();
    const canonicalToExactMap = new Map();
    const cleanUrls = [];
    for (const rawItem of rawList) {
      const rawStr = typeof rawItem === 'string' ? rawItem : '';
      if (!rawStr || (rawStr.includes('%') && !safeDecodeUriParam(rawStr).ok)) continue;
      const sanitized = sanitizeDestinationUrl(rawStr);
      const exact = normalizeExactPinUrlForCount(rawStr) || sanitized;
      const canonical = canonicalizeArticleUrlForCount(rawStr) || exact;
      if (!canonical) continue;
      if (!canonicalToRawMap.has(canonical)) {
        if (cleanUrls.length >= 15) continue;
        canonicalToRawMap.set(canonical, new Set([canonical]));
        canonicalToExactMap.set(canonical, new Set());
        cleanUrls.push(canonical);
      }
      const rawAliases = canonicalToRawMap.get(canonical);
      const exactAliases = canonicalToExactMap.get(canonical);
      if (sanitized && rawAliases.size < MAX_ALIASES_PER_CANONICAL) rawAliases.add(sanitized);
      if (exact) {
        if (rawAliases.size < MAX_ALIASES_PER_CANONICAL) rawAliases.add(exact);
        if (exactAliases.size < MAX_ALIASES_PER_CANONICAL) exactAliases.add(exact);
      }
    }

    if (cleanUrls.length === 0) {
      return apiOk({ results: {}, counts: {}, total: 0 }, 200, 0, null, reply);
    }

    const results = {};
    const uncached = [];
    const dbCachedMap = await queryDbCachedUrlGlobalSaves(sql, cleanUrls, canonicalToRawMap, {
      workspaceId: effectiveWid
    });

    for (const u of cleanUrls) {
      const lookupKey = u.replace(/\/+$/, '') || u;
      const cachedCount = dbCachedMap.get(lookupKey);
      if (cachedCount && cachedCount > 0) {
        results[u] = cachedCount;
        for (const rawAlias of (canonicalToRawMap.get(u) || [])) {
          results[rawAlias] = cachedCount;
        }
      } else {
        uncached.push(u);
      }
    }

    const writeBackEntries = [];
    if (uncached.length > 0) {
      if (await guardDirectModeCircuitBreaker(env, reply, 'api')) return;
      const URL_FETCH_CONCURRENCY = 8;
      const fetchResults = [];
      for (const chunk of chunkArray(uncached, URL_FETCH_CONCURRENCY)) {
        const chunkRes = await Promise.allSettled(chunk.map((u) => {
          const exactSet = Array.from(canonicalToExactMap.get(u) || []);
          const primaryExact = exactSet[0] || u;
          return reconcileArticleUrlGlobalSaves(sql, primaryExact, {
            extraExactUrls: exactSet.slice(1),
            persist: false,
            workspaceId: effectiveWid
          });
        }));
        for (const res of chunkRes) {
          if (res.status === 'rejected' && isFatalPgSqlError(res.reason)) throw res.reason;
        }
        fetchResults.push(...chunkRes);
      }

      for (let i = 0; i < uncached.length; i++) {
        const targetUrl = uncached[i];
        const res = fetchResults[i];
        if (res.status === 'fulfilled' && res.value?.ok) {
          const count = Number(res.value.count || 0);
          const resolvedUrl = canonicalizeArticleUrlForCount(res.value.canonical_url || targetUrl) || targetUrl;
          results[targetUrl] = count;
          results[resolvedUrl] = count;
          for (const rawAlias of (canonicalToRawMap.get(targetUrl) || [])) {
            results[rawAlias] = count;
          }
          for (const queriedUrl of (res.value.queried_urls || [])) {
            results[queriedUrl] = count;
          }
          writeBackEntries.push({
            url: resolvedUrl,
            exactUrls: Array.from(new Set([...(canonicalToExactMap.get(targetUrl) || []), ...(res.value.queried_urls || [])])),
            count
          });
        } else {
          results[targetUrl] = 0;
          for (const rawAlias of (canonicalToRawMap.get(targetUrl) || [])) {
            results[rawAlias] = 0;
          }
        }
      }
    }

    if (sql && writeBackEntries.length > 0) {
      const parsedWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;
      safeWaitUntil(ctx, async () => {
        const writeBack = await persistUrlGlobalSavesWriteBack(sql, writeBackEntries);
        if (!writeBack || writeBack.updatedCount <= 0) return;
        for (const affectedPinId of (writeBack.pinIds || [])) {
          const pinTail = `:${affectedPinId}`;
          const pinMid = `:${affectedPinId}:`;
          pinDossierCache.deleteKeysMatching((k) =>
            typeof k === 'string' && (k.endsWith(pinTail) || k.includes(pinMid))
          );
        }
        await invalidateWorkspaceEdgeCache(parsedWid, 'pins', 'keywords');
      }, 'write_back_batch_global_saves');
    }

    return apiOk({
      results,
      counts: results,
      total: Object.keys(results).length
    }, 200, 0, null, reply);
  });
}
