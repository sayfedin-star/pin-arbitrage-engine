/**
 * Native Fastify URL Global Saves Routes
 * (src/routes/urls-global-saves.mjs)
 *
 * Registers `GET /api/urls/global-saves` and `POST /api/urls/batch-global-saves`
 * using the extracted guards/DB helpers in `./urls-global-saves-guards.mjs`.
 */

import { chunkArray } from '../utils.mjs';
import { sanitizeDestinationUrl, canonicalizeArticleUrlForCount, fetchUrlGlobalSaves } from '../core/pinterest/index.mjs';
import {
  apiOk,
  apiError,
  safeWaitUntil,
  redactSecrets,
  guardDirectModeCircuitBreaker
} from '../http/security-and-response.mjs';
import {
  BATCH_GLOBAL_SAVES_MAX_KEYS,
  _resetBatchGlobalSavesRateLimit,
  _getBatchGlobalSavesRateStoreStats,
  verifySameOriginBrowserOrApiRequest,
  enforceBatchGlobalSavesRateLimit,
  queryDbCachedUrlGlobalSaves,
  persistUrlGlobalSavesWriteBack
} from './urls-global-saves-guards.mjs';

export {
  BATCH_GLOBAL_SAVES_MAX_KEYS,
  _resetBatchGlobalSavesRateLimit,
  _getBatchGlobalSavesRateStoreStats,
  verifySameOriginBrowserOrApiRequest,
  enforceBatchGlobalSavesRateLimit
};

/**
 * Native Fastify plugin registering `GET /api/urls/global-saves` and `POST /api/urls/batch-global-saves`.
 */
export async function urlGlobalSavesRoutesPlugin(app) {
  app.get('/api/urls/global-saves', async (request, reply) => {
    const paeApi = request.paeApi || {};
    const searchParams = paeApi.searchParams || new URL(request.fullUrl || request.url || '/', 'http://127.0.0.1').searchParams;
    const rawUrl = searchParams.get('url') || searchParams.get('destination_url') || '';
    if (!rawUrl) {
      return apiError('BAD_REQUEST', 'Missing url query parameter', 400, null, null, reply);
    }
    const cleanUrl = sanitizeDestinationUrl(rawUrl);
    if (!cleanUrl) {
      return apiError('BAD_REQUEST', 'Invalid destination url', 400, null, null, reply);
    }

    try {
      const fetchRes = await fetchUrlGlobalSaves(cleanUrl);
      const count = Number(fetchRes?.count || 0);
      if (fetchRes && fetchRes.ok) {
        // [INVARIANT: READ-ONLY-GET-SAFE] Never persist DB mutations inside GET /api/urls/global-saves
        return apiOk({
          url: cleanUrl,
          count,
          global_saves: count
        }, 200, 86400, null, reply);
      }
      return apiError(
        'URL_SAVES_FETCH_FAILED',
        fetchRes?.error || 'Failed to fetch URL global saves.',
        502,
        { url: cleanUrl, count: 0, global_saves: 0 },
        null,
        reply
      );
    } catch (err) {
      return apiError(
        'FETCH_FAILED',
        redactSecrets(err?.message || String(err)),
        500,
        { url: cleanUrl, count: 0, global_saves: 0 },
        null,
        reply
      );
    }
  });

  app.post('/api/urls/batch-global-saves', async (request, reply) => {
    const { sql = null, env = {}, ctx = null } = request.paeApi || {};
    const originCheck = verifySameOriginBrowserOrApiRequest(request, env);
    if (!originCheck.allowed) {
      return apiError('FORBIDDEN', originCheck.reason || 'Cross-origin request rejected.', 403, null, null, reply);
    }

    const rateLimit = enforceBatchGlobalSavesRateLimit(request);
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
    const canonicalToRawMap = new Map();
    const cleanUrls = [];
    for (const rawItem of rawList) {
      const rawStr = typeof rawItem === 'string' ? rawItem : '';
      const sanitized = sanitizeDestinationUrl(rawStr);
      const canonical = canonicalizeArticleUrlForCount(rawStr) || sanitized;
      if (!canonical) continue;
      if (!canonicalToRawMap.has(canonical)) {
        if (cleanUrls.length >= 15) continue;
        canonicalToRawMap.set(canonical, new Set([canonical]));
        cleanUrls.push(canonical);
      }
      if (sanitized) canonicalToRawMap.get(canonical).add(sanitized);
    }

    if (cleanUrls.length === 0) {
      return apiOk({ results: {}, counts: {}, total: 0 }, 200, 0, null, reply);
    }

    const results = {};
    const uncached = [];
    const dbCachedMap = await queryDbCachedUrlGlobalSaves(sql, cleanUrls, canonicalToRawMap);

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
      if (await guardDirectModeCircuitBreaker(env, reply, 'pidgets')) return;
      const URL_FETCH_CONCURRENCY = 8;
      const fetchResults = [];
      for (const chunk of chunkArray(uncached, URL_FETCH_CONCURRENCY)) {
        const chunkRes = await Promise.allSettled(chunk.map(u => fetchUrlGlobalSaves(u)));
        fetchResults.push(...chunkRes);
      }

      for (let i = 0; i < uncached.length; i++) {
        const targetUrl = uncached[i];
        const res = fetchResults[i];
        if (res.status === 'fulfilled' && res.value?.ok) {
          const count = Number(res.value.count || 0);
          const resolvedUrl = canonicalizeArticleUrlForCount(res.value.url || targetUrl) || targetUrl;
          results[targetUrl] = count;
          results[resolvedUrl] = count;
          for (const rawAlias of (canonicalToRawMap.get(targetUrl) || [])) {
            results[rawAlias] = count;
          }
          writeBackEntries.push({ url: resolvedUrl, count });
        } else {
          results[targetUrl] = 0;
          for (const rawAlias of (canonicalToRawMap.get(targetUrl) || [])) {
            results[rawAlias] = 0;
          }
        }
      }
    }

    if (sql && writeBackEntries.length > 0) {
      safeWaitUntil(ctx, () => persistUrlGlobalSavesWriteBack(sql, writeBackEntries), 'write_back_batch_global_saves');
    }

    return apiOk({
      results,
      counts: results,
      total: Object.keys(results).length
    }, 200, 0, null, reply);
  });
}
