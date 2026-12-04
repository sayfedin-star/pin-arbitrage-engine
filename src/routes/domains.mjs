/**
 * src/routes/domains.mjs
 *
 * Domain Intelligence & SERP Monopoly Native Fastify Route Plugin.
 * Handles domain leaderboard, deep dossiers, arbitrage blueprints,
 * WHOIS domain age caching, and ads.txt monetization discovery.
 */

import { normalizeCleanDomain } from '../modules/domains/domain-constants.mjs';
import {
  fetchAndCacheDomainAdNetwork,
  enrichMissingAdNetworksBatch,
  getDatabaseMonetizationStats,
  enrichNextUncheckedAdsBatch
} from '../modules/domains/ad-network-service.mjs';
import {
  fetchAndCacheDomainAge,
  enrichMissingDomainsBatch,
  getDatabaseEnrichmentStats,
  enrichNextUncheckedBatch
} from '../modules/domains/whois-age-service.mjs';
import {
  listDomainsIntelligenceFast,
  refreshDomainIntelligenceRollup
} from '../modules/domains/rollup-leaderboard-service.mjs';
import {
  getDomainDeepDossier,
  generateDomainArbitrageBlueprint
} from '../modules/domains/dossier-blueprint-service.mjs';
import {
  jsonResponse,
  clampLimit,
  buildCanonicalCacheKey,
  getCachedOrFetch,
  invalidateEdgeCache,
  redactSecrets
} from '../http/security-and-response.mjs';
import {
  isOrganicVaultName,
  normalizeDomainKey,
  getErrorStatus,
  validateFolderScope,
  validateKeywordScope,
  queryAllowedDomainSet,
  queryPinnedDomainSet,
  recomputeOverviewFromDomains,
  buildEmptyDomainsResponse,
  extractMissingEnrichmentDomains,
  bustDomainCaches
} from './domains-helpers.mjs';

export { queryAllowedDomainSet };

export async function domainsRoutesPlugin(app) {
  // 1a. POST /api/domains/refresh-rollup & POST /api/domains/refresh
  async function handleRefreshRollup(request) {
    const { sql } = request.paeApi;
    try {
      const refreshResult = await refreshDomainIntelligenceRollup(sql);
      if (refreshResult?.success === false) {
        return jsonResponse({
          success: false,
          refreshed: false,
          error: redactSecrets(refreshResult.error || 'Rollup refresh failed')
        }, 500, 0);
      }
      await bustDomainCaches();
      return jsonResponse({ success: true, refreshed: true, ...refreshResult }, 200, 0);
    } catch (err) {
      return jsonResponse({ success: false, error: redactSecrets(err.message) }, getErrorStatus(err, 500));
    }
  }
  app.post('/api/domains/refresh-rollup', handleRefreshRollup);
  app.post('/api/domains/refresh', handleRefreshRollup);

  // 1. GET /api/domains
  app.get('/api/domains', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    try {
      const canMutateInBackground = Boolean(
        request.authMode === 'api_key' || request.authMode === 'session' || request.authMode === 'dev_bypass'
      );
      const isForceRefresh = searchParams.get('refresh') === 'true' || searchParams.get('force') === 'true';
      const numericWid = Number(workspaceId) || 1;
      const validatedFolderId = await validateFolderScope(sql, searchParams.get('folder_id'), numericWid);
      const validatedKeywordId = await validateKeywordScope(sql, searchParams.get('keyword_id'), numericWid);

      if (isForceRefresh && canMutateInBackground) {
        await Promise.resolve(invalidateEdgeCache('domains:leaderboard'));
      }

      const enforceWorkspaceScope = numericWid > 1;
      const pinnedOnly = searchParams.get('pinned_only') === 'true' || searchParams.get('pinned_only') === '1';

      const cacheParams = {
        workspaceId: numericWid,
        workspaceScope: enforceWorkspaceScope ? 1 : 0,
        pinnedOnly: pinnedOnly ? 1 : 0,
        search: searchParams.get('search') || '',
        folderId: validatedFolderId ? String(validatedFolderId) : '',
        keywordId: validatedKeywordId ? String(validatedKeywordId) : '',
        pillar: searchParams.get('pillar') || 'all',
        preset: searchParams.get('preset') || 'all',
        adNetwork: searchParams.get('ad_network') || 'all',
        ageFilter: searchParams.get('age_filter') || 'all',
        rankFilter: searchParams.get('rank_filter') || 'all',
        savesFilter: searchParams.get('saves_filter') || 'all',
        sizeFilter: searchParams.get('size_filter') || 'all',
        logicMode: searchParams.get('logic_mode') || 'and',
        minPins: Number(searchParams.get('min_pins') || 1),
        sortBy: searchParams.get('sort') || 'visibility',
        page: Math.max(1, Number(searchParams.get('page') || 1)),
        limit: clampLimit(searchParams.get('limit'), 50, 200)
      };
      const queryParams = { ...cacheParams, workspaceId: numericWid, allowBackgroundRefresh: false };
      const cacheKey = buildCanonicalCacheKey('domains:leaderboard', cacheParams);
      const SIX_HOURS_MS = 21600000;
      const ONE_HOUR_MS = 3600000;

      const fetchDomains = async () => {
        const pageNum = Math.max(1, Number(cacheParams.page) || 1);
        const pageLim = Math.max(1, Number(cacheParams.limit) || 50);

        const pinnedDomainSet = pinnedOnly
          ? await queryPinnedDomainSet(sql, numericWid, validatedFolderId)
          : null;

        if (pinnedOnly && (!pinnedDomainSet || pinnedDomainSet.size === 0)) {
          return buildEmptyDomainsResponse({
            page: pageNum,
            limit: pageLim,
            workspaceId: numericWid,
            workspaceScoped: enforceWorkspaceScope,
            pinnedScoped: true
          });
        }

        if (enforceWorkspaceScope && !validatedFolderId && !validatedKeywordId) {
          let allowedDomains = await queryAllowedDomainSet(sql, numericWid);
          if (pinnedDomainSet) {
            allowedDomains = new Set([...allowedDomains].filter((d) => pinnedDomainSet.has(d)));
          }
          if (allowedDomains.size === 0) {
            return buildEmptyDomainsResponse({
              page: pageNum,
              limit: pageLim,
              workspaceId: numericWid,
              workspaceScoped: true,
              pinnedScoped: pinnedOnly
            });
          }

          const allowedList = Array.from(allowedDomains);
          const raw = await listDomainsIntelligenceFast(sql, {
            ...queryParams,
            allowedDomains: allowedList,
            page: 1,
            limit: Math.max(pageLim, allowedList.length, 500)
          });

          const baseDomains = Array.isArray(raw?.domains) ? raw.domains : [];
          const scopedDomains = baseDomains.filter((d) => {
            const norm = normalizeDomainKey(d?.domain || d?.clean_domain);
            return norm && allowedDomains.has(norm);
          });

          const startIdx = (pageNum - 1) * pageLim;
          const pagedDomains = scopedDomains.slice(startIdx, startIdx + pageLim);
          const missingEnrich = extractMissingEnrichmentDomains(pagedDomains);

          return {
            ...raw,
            overview: recomputeOverviewFromDomains(scopedDomains),
            domains: pagedDomains,
            ...missingEnrich,
            page: pageNum,
            limit: pageLim,
            total: scopedDomains.length,
            total_domains: scopedDomains.length,
            total_pages: Math.max(1, Math.ceil(scopedDomains.length / pageLim)),
            workspace_id: numericWid,
            workspace_scoped: true,
            pinned_scoped: pinnedOnly
          };
        }

        if (pinnedOnly && pinnedDomainSet) {
          const pinnedList = Array.from(pinnedDomainSet);
          const raw = await listDomainsIntelligenceFast(sql, {
            ...queryParams,
            allowedDomains: pinnedList,
            page: 1,
            limit: Math.max(pageLim, pinnedList.length, 500)
          });

          const baseDomains = Array.isArray(raw?.domains) ? raw.domains : [];
          const scopedDomains = baseDomains.filter((d) => {
            const norm = normalizeDomainKey(d?.domain || d?.clean_domain);
            return norm && pinnedDomainSet.has(norm);
          });

          const startIdx = (pageNum - 1) * pageLim;
          const pagedDomains = scopedDomains.slice(startIdx, startIdx + pageLim);
          const missingEnrich = extractMissingEnrichmentDomains(pagedDomains);

          return {
            ...raw,
            overview: recomputeOverviewFromDomains(scopedDomains),
            domains: pagedDomains,
            ...missingEnrich,
            page: pageNum,
            limit: pageLim,
            total: scopedDomains.length,
            total_domains: scopedDomains.length,
            total_pages: Math.max(1, Math.ceil(scopedDomains.length / pageLim)),
            workspace_id: numericWid,
            workspace_scoped: enforceWorkspaceScope,
            pinned_scoped: true
          };
        }

        const raw = await listDomainsIntelligenceFast(sql, queryParams);
        return { ...raw, workspace_id: numericWid, workspace_scoped: enforceWorkspaceScope };
      };

      const data = isForceRefresh
        ? await fetchDomains()
        : await getCachedOrFetch(cacheKey, fetchDomains, SIX_HOURS_MS, ONE_HOUR_MS, { forceRefresh: isForceRefresh });

      return jsonResponse({ success: true, ...data }, 200, 15);
    } catch (err) {
      return jsonResponse({ success: false, error: redactSecrets(err.message) }, getErrorStatus(err, 500));
    }
  });

  // 2. GET /api/domains/dossier
  app.get('/api/domains/dossier', async (request) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const domain = searchParams.get('domain');
    if (!domain) return jsonResponse({ error: 'domain query parameter is required' }, 400);
    try {
      const canMutateInBackground = Boolean(
        request.authMode === 'api_key' || request.authMode === 'session' || request.authMode === 'dev_bypass'
      );
      const numericWid = Number(workspaceId) || 1;
      const rawDomain = domain.trim();
      const isOrganicVault = isOrganicVaultName(rawDomain);
      const cleanDomain = isOrganicVault ? 'uploaded by user' : normalizeCleanDomain(rawDomain);
      if (!cleanDomain || (!isOrganicVault && !cleanDomain.includes('.'))) {
        return jsonResponse({ error: 'Valid domain is required' }, 400);
      }

      const validatedFolderId = await validateFolderScope(sql, searchParams.get('folder_id'), numericWid);
      const validatedKeywordId = await validateKeywordScope(sql, searchParams.get('keyword_id'), numericWid);
      const isForceRefresh = searchParams.get('refresh') === 'true' || searchParams.get('force') === 'true';
      const folderId = validatedFolderId ? String(validatedFolderId) : null;
      const keywordId = validatedKeywordId ? String(validatedKeywordId) : null;

      if (numericWid > 1 && !validatedFolderId && !validatedKeywordId && !isOrganicVault) {
        const allowedDomains = await queryAllowedDomainSet(sql, numericWid);
        if (!allowedDomains.has(normalizeDomainKey(cleanDomain))) {
          return jsonResponse({
            success: false,
            error: 'NOT_FOUND',
            message: 'Domain not found in current workspace'
          }, 404);
        }
      }

      const cacheKey = buildCanonicalCacheKey('domains:dossier', {
        workspaceId: numericWid,
        domain: cleanDomain,
        folderId,
        keywordId
      });
      if (isForceRefresh && canMutateInBackground) {
        await bustDomainCaches();
      }

      const dossier = await getCachedOrFetch(
        cacheKey,
        () => getDomainDeepDossier(sql, cleanDomain, { folderId, keywordId, workspaceId: numericWid, env, fastPath: true }),
        60000,
        900000,
        { forceRefresh: isForceRefresh, timeoutMs: 27000 }
      );
      return jsonResponse(dossier, 200, 30);
    } catch (err) {
      return jsonResponse({ success: false, error: redactSecrets(err.message) }, getErrorStatus(err, 500));
    }
  });

  // 3. GET /api/domains/blueprint
  app.get('/api/domains/blueprint', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const domain = searchParams.get('domain');
    if (!domain) return jsonResponse({ error: 'domain query parameter is required' }, 400);
    try {
      const numericWid = Number(workspaceId) || 1;
      const rawDomain = domain.trim();
      const isOrganicVault = isOrganicVaultName(rawDomain);
      const cleanDomain = isOrganicVault ? 'uploaded by user' : normalizeCleanDomain(rawDomain);
      if (!cleanDomain || (!isOrganicVault && !cleanDomain.includes('.'))) {
        return jsonResponse({ error: 'Valid domain is required' }, 400);
      }
      const validatedFolderId = await validateFolderScope(sql, searchParams.get('folder_id'), numericWid);
      const validatedKeywordId = await validateKeywordScope(sql, searchParams.get('keyword_id'), numericWid);
      const folderId = validatedFolderId ? String(validatedFolderId) : null;
      const keywordId = validatedKeywordId ? String(validatedKeywordId) : null;
      if (numericWid > 1 && !validatedFolderId && !validatedKeywordId && !isOrganicVault) {
        const allowedDomains = await queryAllowedDomainSet(sql, numericWid);
        if (!allowedDomains.has(normalizeDomainKey(cleanDomain))) {
          return jsonResponse({
            success: false,
            error: 'NOT_FOUND',
            message: 'Domain not found in current workspace'
          }, 404);
        }
      }
      const blueprint = await generateDomainArbitrageBlueprint(sql, cleanDomain, {
        folderId,
        keywordId,
        workspaceId: numericWid
      });
      return jsonResponse(blueprint, 200, 30);
    } catch (err) {
      return jsonResponse({ success: false, error: redactSecrets(err.message) }, getErrorStatus(err, 500));
    }
  });

  // 4. POST /api/domains/enrich-age
  app.post('/api/domains/enrich-age', async (request) => {
    const { sql, searchParams } = request.paeApi;
    try {
      const body = await request.json().catch(() => ({}));
      const safeInt = (v, fb) => ((typeof v === 'number' || typeof v === 'string') && Number(v) ? Number(v) : fb);
      if (Array.isArray(body.domains) && body.domains.length > 0) {
        const batchLimit = Math.max(1, Math.min(safeInt(body.limit, 50), 50));
        const batchRes = await enrichMissingDomainsBatch(sql, body.domains, batchLimit, { forceRefresh: Boolean(body.force) });
        await bustDomainCaches();
        return jsonResponse({ success: true, ...batchRes });
      }
      const singleDomain = body.domain || searchParams.get('domain');
      if (!singleDomain || typeof singleDomain !== 'string') return jsonResponse({ error: 'domain or domains[] is required' }, 400);
      if (isOrganicVaultName(singleDomain)) return jsonResponse({ success: false, error: 'Invalid domain format' }, 400);
      const clean = normalizeCleanDomain(singleDomain);
      if (!clean) return jsonResponse({ success: false, error: 'Invalid domain format' }, 400);
      const ageData = await fetchAndCacheDomainAge(sql, clean, {
        forceRefresh: Boolean(body.force),
        throwOnDbError: true
      });
      await bustDomainCaches();
      return jsonResponse({ success: true, age_info: ageData });
    } catch (err) {
      return jsonResponse({ success: false, error: redactSecrets(err.message) }, getErrorStatus(err, 500));
    }
  });

  // 5. POST /api/domains/enrich-ads
  app.post('/api/domains/enrich-ads', async (request) => {
    const { sql, searchParams } = request.paeApi;
    try {
      const body = await request.json().catch(() => ({}));
      const safeInt = (v, fb) => ((typeof v === 'number' || typeof v === 'string') && Number(v) ? Number(v) : fb);
      if (Array.isArray(body.domains) && body.domains.length > 0) {
        const batchLimit = Math.max(1, Math.min(safeInt(body.limit, 20), 50));
        const batchRes = await enrichMissingAdNetworksBatch(sql, body.domains, batchLimit, {
          forceRefresh: Boolean(body.force),
          throwOnDbError: true
        });
        await bustDomainCaches();
        return jsonResponse({ success: true, ...batchRes });
      }
      const singleDomain = body.domain || searchParams.get('domain');
      if (!singleDomain || typeof singleDomain !== 'string') return jsonResponse({ error: 'domain or domains[] is required' }, 400);
      if (isOrganicVaultName(singleDomain)) return jsonResponse({ success: false, error: 'Invalid domain format' }, 400);
      const clean = normalizeCleanDomain(singleDomain);
      if (!clean) return jsonResponse({ success: false, error: 'Invalid domain format' }, 400);
      const adData = await fetchAndCacheDomainAdNetwork(sql, clean, {
        forceRefresh: Boolean(body.force),
        throwOnDbError: true
      });
      await bustDomainCaches();
      return jsonResponse({ success: true, ad_info: adData });
    } catch (err) {
      return jsonResponse({ success: false, error: redactSecrets(err.message) }, getErrorStatus(err, 500));
    }
  });

  // 6. GET /api/domains/ads-status
  app.get('/api/domains/ads-status', async (request) => {
    const { sql } = request.paeApi;
    try {
      const stats = await getDatabaseMonetizationStats(sql);
      if (stats?.error) return jsonResponse({ success: false, error: redactSecrets(stats.error) }, 500, 0);
      return jsonResponse({ success: true, stats }, 200, 5);
    } catch (err) {
      return jsonResponse({ success: false, error: redactSecrets(err.message) }, getErrorStatus(err, 500));
    }
  });

  // 7. GET /api/domains/enrich-status
  app.get('/api/domains/enrich-status', async (request) => {
    const { sql } = request.paeApi;
    try {
      const stats = await getDatabaseEnrichmentStats(sql);
      if (stats?.error) return jsonResponse({ success: false, error: redactSecrets(stats.error) }, 500, 0);
      return jsonResponse({ success: true, stats }, 200, 5);
    } catch (err) {
      return jsonResponse({ success: false, error: redactSecrets(err.message) }, getErrorStatus(err, 500));
    }
  });

  // 8. POST /api/domains/enrich-all
  app.post('/api/domains/enrich-all', async (request) => {
    const { sql } = request.paeApi;
    try {
      const body = await request.json().catch(() => ({}));
      const safeInt = (v, fb) => ((typeof v === 'number' || typeof v === 'string') && Number(v) ? Number(v) : fb);
      const batchSize = Math.max(1, Math.min(safeInt(body.batch_size, 20), 50));
      const concurrency = Math.max(1, Math.min(safeInt(body.concurrency, 3), 5));
      const forceRefresh = Boolean(body.force);
      const excludeDomains = Array.isArray(body.exclude_domains) ? body.exclude_domains.slice(0, 5000) : [];
      const result = await enrichNextUncheckedBatch(sql, { batchSize, concurrency, forceRefresh, excludeDomains });
      await bustDomainCaches();
      return jsonResponse({ success: true, ...result });
    } catch (err) {
      return jsonResponse({ success: false, error: redactSecrets(err.message) }, getErrorStatus(err, 500));
    }
  });

  // 9. POST /api/domains/enrich-ads-all
  app.post('/api/domains/enrich-ads-all', async (request) => {
    const { sql } = request.paeApi;
    try {
      const body = await request.json().catch(() => ({}));
      const safeInt = (v, fb) => ((typeof v === 'number' || typeof v === 'string') && Number(v) ? Number(v) : fb);
      const batchSize = Math.max(1, Math.min(safeInt(body.batch_size, 15), 50));
      const concurrency = Math.max(1, Math.min(safeInt(body.concurrency, 2), 4));
      const forceRefresh = Boolean(body.force);
      const excludeDomains = Array.isArray(body.exclude_domains) ? body.exclude_domains.slice(0, 5000) : [];
      const result = await enrichNextUncheckedAdsBatch(sql, { batchSize, concurrency, forceRefresh, excludeDomains });
      await bustDomainCaches();
      return jsonResponse({ success: true, ...result });
    } catch (err) {
      return jsonResponse({ success: false, error: redactSecrets(err.message) }, getErrorStatus(err, 500));
    }
  });
}
