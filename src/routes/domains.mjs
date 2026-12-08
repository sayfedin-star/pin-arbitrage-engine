/**
 * src/routes/domains.mjs
 *
 * Domain Intelligence & SERP Monopoly Native Fastify Route Plugin (`< 320 LOC`).
 * Handles workspace-isolated domain leaderboard, deep dossiers, arbitrage blueprints,
 * and registers enrichment/status routes via `./domains-enrichment-routes.mjs`.
 */

import { normalizeExternalDomain } from '../domain/pin-intelligence.mjs';
import { normalizeDomainType } from '../modules/domains/rollup-workspace-scope.mjs';
import {
  listDomainsIntelligenceFast,
  refreshDomainIntelligenceRollup
} from '../modules/domains/rollup-leaderboard-service.mjs';
import {
  getDomainDeepDossier,
  generateDomainArbitrageBlueprint
} from '../modules/domains/dossier-blueprint-service.mjs';
import {
  apiOk,
  apiError,
  jsonResponse,
  clampLimit,
  buildCanonicalCacheKey,
  getCachedOrFetch,
  invalidateWorkspaceEdgeCache,
  redactSecrets
} from '../http/security-and-response.mjs';
import {
  isOrganicVaultName,
  getErrorStatus,
  validateFolderScope,
  validateKeywordScope,
  queryAllowedDomainSet,
  queryIsDomainAllowedInWorkspace,
  queryPinnedDomainSet,
  buildEmptyDomainsResponse,
  bustDomainCaches
} from './domains-helpers.mjs';
import { registerDomainEnrichmentRoutes } from './domains-enrichment-routes.mjs';
import { API_ERROR_RESPONSES } from './schemas/hot-responses.mjs';
import { DOMAINS_LIST_200_SCHEMA } from './schemas/domains-pulse-schema.mjs';

export { queryAllowedDomainSet };

export async function domainsRoutesPlugin(app) {
  // 1a. POST /api/domains/refresh-rollup (workspace-scoped)
  app.post('/api/domains/refresh-rollup', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const numericWid = Number(workspaceId) || 1;
    try {
      const refreshResult = await refreshDomainIntelligenceRollup(sql, { workspaceId: numericWid, throwOnError: true });
      if (refreshResult?.success === false) {
        return apiError('ROLLUP_REFRESH_FAILED', redactSecrets(refreshResult.error || 'Rollup refresh failed'), 500, { refreshed: false });
      }
      await bustDomainCaches(numericWid);
      return apiOk({ refreshed: true, workspace_id: numericWid, ...refreshResult }, 200, 0);
    } catch (err) {
      return apiError('INTERNAL_ERROR', redactSecrets(err.message), getErrorStatus(err, 500));
    }
  });

  // 1. GET /api/domains
  app.get('/api/domains', {
    schema: {
      response: {
        200: DOMAINS_LIST_200_SCHEMA,
        ...API_ERROR_RESPONSES
      }
    }
  }, async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    try {
      const canMutateInBackground = Boolean(
        request.authMode === 'api_key' || request.authMode === 'session' || request.authMode === 'dev_bypass'
      );
      const isForceRefresh = searchParams.get('refresh') === 'true' || searchParams.get('force') === 'true';
      const numericWid = Number(workspaceId) || 1;
      const [validatedFolderId, validatedKeywordId] = await Promise.all([
        validateFolderScope(sql, searchParams.get('folder_id'), numericWid),
        validateKeywordScope(sql, searchParams.get('keyword_id'), numericWid)
      ]);

      if (isForceRefresh && canMutateInBackground) {
        await invalidateWorkspaceEdgeCache(numericWid, 'domains:leaderboard');
      }

      const pinnedOnly = searchParams.get('pinned_only') === 'true' || searchParams.get('pinned_only') === '1';
      const domainType = normalizeDomainType(searchParams.get('domain_type') || searchParams.get('type') || 'all');

      const cacheParams = {
        workspaceId: numericWid,
        workspaceScope: 1,
        pinnedOnly: pinnedOnly ? 1 : 0,
        domainType,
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
            workspaceScoped: true,
            pinnedScoped: true
          });
        }

        const raw = await listDomainsIntelligenceFast(sql, {
          ...queryParams,
          ...(pinnedDomainSet ? { allowedDomains: Array.from(pinnedDomainSet) } : {})
        });

        return {
          ...raw,
          workspace_id: numericWid,
          workspace_scoped: true,
          pinned_scoped: pinnedOnly
        };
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
    if (!domain) return apiError('BAD_REQUEST', 'domain query parameter is required', 400);
    try {
      const canMutateInBackground = Boolean(
        request.authMode === 'api_key' || request.authMode === 'session' || request.authMode === 'dev_bypass'
      );
      const numericWid = Number(workspaceId) || 1;
      const rawDomain = domain.trim();
      const isOrganicVault = isOrganicVaultName(rawDomain);
      const cleanDomain = isOrganicVault ? 'uploaded by user' : normalizeExternalDomain(rawDomain);
      if (!cleanDomain || (!isOrganicVault && !cleanDomain.includes('.'))) {
        return apiError('BAD_REQUEST', 'Valid domain is required', 400);
      }

      const [validatedFolderId, validatedKeywordId] = await Promise.all([
        validateFolderScope(sql, searchParams.get('folder_id'), numericWid),
        validateKeywordScope(sql, searchParams.get('keyword_id'), numericWid)
      ]);
      const isForceRefresh = searchParams.get('refresh') === 'true' || searchParams.get('force') === 'true';
      const folderId = validatedFolderId ? String(validatedFolderId) : null;
      const keywordId = validatedKeywordId ? String(validatedKeywordId) : null;

      if (!validatedFolderId && !validatedKeywordId) {
        const isAllowed = await queryIsDomainAllowedInWorkspace(sql, numericWid, cleanDomain);
        if (!isAllowed) {
          return jsonResponse({
            success: false,
            error: 'NOT_FOUND',
            message: isOrganicVault
              ? 'No linkless organic pins found in current workspace'
              : 'Domain not found in current workspace'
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
        await bustDomainCaches(numericWid);
      }

      const dossier = await getCachedOrFetch(
        cacheKey,
        () => getDomainDeepDossier(sql, cleanDomain, { folderId, keywordId, workspaceId: numericWid, env, fastPath: true }),
        60000,
        900000,
        { forceRefresh: isForceRefresh, timeoutMs: 27000 }
      );
      if ((isOrganicVault || validatedFolderId || validatedKeywordId) && Number(dossier?.summary?.total_pins || 0) === 0) {
        return jsonResponse({
          success: false,
          error: 'NOT_FOUND',
          message: isOrganicVault
            ? 'No linkless organic pins found in current scope'
            : 'Domain not found in current scope'
        }, 404);
      }
      return apiOk(dossier, 200, 30);
    } catch (err) {
      return apiError('INTERNAL_ERROR', redactSecrets(err.message), getErrorStatus(err, 500));
    }
  });

  // 3. GET /api/domains/blueprint
  app.get('/api/domains/blueprint', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const domain = searchParams.get('domain');
    if (!domain) return apiError('BAD_REQUEST', 'domain query parameter is required', 400);
    try {
      const numericWid = Number(workspaceId) || 1;
      const rawDomain = domain.trim();
      const isOrganicVault = isOrganicVaultName(rawDomain);
      const cleanDomain = isOrganicVault ? 'uploaded by user' : normalizeExternalDomain(rawDomain);
      if (!cleanDomain || (!isOrganicVault && !cleanDomain.includes('.'))) {
        return apiError('BAD_REQUEST', 'Valid domain is required', 400);
      }
      const [validatedFolderId, validatedKeywordId] = await Promise.all([
        validateFolderScope(sql, searchParams.get('folder_id'), numericWid),
        validateKeywordScope(sql, searchParams.get('keyword_id'), numericWid)
      ]);
      const folderId = validatedFolderId ? String(validatedFolderId) : null;
      const keywordId = validatedKeywordId ? String(validatedKeywordId) : null;

      if (!validatedFolderId && !validatedKeywordId) {
        const isAllowed = await queryIsDomainAllowedInWorkspace(sql, numericWid, cleanDomain);
        if (!isAllowed) {
          return jsonResponse({
            success: false,
            error: 'NOT_FOUND',
            message: isOrganicVault
              ? 'No linkless organic pins found in current workspace'
              : 'Domain not found in current workspace'
          }, 404);
        }
      }

      const blueprint = await generateDomainArbitrageBlueprint(sql, cleanDomain, {
        folderId,
        keywordId,
        workspaceId: numericWid
      });
      if ((isOrganicVault || validatedFolderId || validatedKeywordId) && Number(blueprint?.total_pins || 0) === 0) {
        return jsonResponse({
          success: false,
          error: 'NOT_FOUND',
          message: isOrganicVault
            ? 'No linkless organic pins found in current scope'
            : 'Domain not found in current scope'
        }, 404);
      }
      return apiOk(blueprint, 200, 30);
    } catch (err) {
      return apiError('INTERNAL_ERROR', redactSecrets(err.message), getErrorStatus(err, 500));
    }
  });

  // 4..10 Enrichment & Status Routes (+1 unified POST /api/domains/enrich)
  registerDomainEnrichmentRoutes(app);
}
