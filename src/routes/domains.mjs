/**
 * src/routes/domains.mjs
 *
 * Domain Intelligence, SERP Monopoly & Rising Pins Pulse Native Fastify Route Plugin.
 * Handles workspace-isolated domain leaderboard, deep dossiers, enrichment/status routes
 * (via `./domains-enrichment-routes.mjs`), and `GET /api/pulse/:window` (`24h` | `3d`).
 */

import { normalizeExternalDomain } from '../domain/pin-intelligence-domain.mjs';
import { domainIntelligenceCache } from '../lib/cache-registry.mjs';
import { normalizeDomainType } from '../modules/domains/rollup-workspace-scope.mjs';
import { parseNumericThresholdFilters } from '../modules/domains/domain-velocity-sentinel.mjs';
import { listDomainsIntelligenceFast, refreshDomainIntelligenceRollup } from '../modules/domains/rollup-leaderboard-service.mjs';
import { maybeAutoDispatchDomainEnrichment } from '../modules/domains/rollup-self-heal.mjs';
import { getDomainDeepDossier } from '../modules/domains/dossier-blueprint-service.mjs';
import { getGlobal24hPulseService } from '../modules/pulse/service.mjs';
import { parseStrictPulseWindow } from '../modules/pulse/pulse-single-pass-helpers.mjs';
import { assertFolderInWorkspace } from '../modules/workspaces/context.mjs';
import { parseStrictPositiveInt } from '../modules/workspaces/entity-lifecycle.mjs';
import {
  apiOk,
  apiError,
  jsonResponse,
  clampLimit,
  buildCanonicalCacheKey,
  invalidateWorkspaceEdgeCache,
  redactSecrets
} from '../http/security-and-response.mjs';
import {
  enforceCampaignDomainsWireBudget,
  parseCampaignRoomPagination
} from '../lib/wire-budget.mjs';
import {
  isOrganicVaultName,
  getErrorStatus,
  validateFolderScope,
  validateKeywordScope,
  queryIsDomainAllowedInWorkspace,
  queryPinnedDomainSet,
  buildEmptyDomainsResponse,
  bustDomainCaches,
  bustDomainDossierCache
} from './domains-helpers.mjs';
import { registerDomainEnrichmentRoutes } from './domains-enrichment-routes.mjs';
import { handleRouteContractError } from './route-contract.mjs';
import { DOMAINS_LIST_200_SCHEMA, DOMAIN_DOSSIER_200_SCHEMA, PULSE_24H_200_SCHEMA } from './schemas/domains-pulse-schema.mjs';
import { buildOkResponseSchema } from './schemas/shared-primitives.mjs';
import {
  isAuthenticatedRequest,
  isBypassCacheQuery,
  isTruthyQueryVal,
  resolveEffectiveWorkspaceId
} from './route-helpers.mjs';

export async function domainsRoutesPlugin(app) {
  // 1a. POST /api/domains/refresh-rollup (workspace-scoped + fail-open self-healing enrichment dispatch)
  app.post('/api/domains/refresh-rollup', async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    const numericWid = resolveEffectiveWorkspaceId(workspaceId);
    try {
      const refreshResult = await refreshDomainIntelligenceRollup(sql, { workspaceId: numericWid, throwOnError: true });
      if (refreshResult?.success === false) {
        return apiError('ROLLUP_REFRESH_FAILED', redactSecrets(refreshResult.error || 'Rollup refresh failed'), 500, { refreshed: false });
      }
      await bustDomainCaches(numericWid, { scopeToWorkspace: true });
      const enrichmentDispatch = await maybeAutoDispatchDomainEnrichment(sql, { workspaceId: numericWid, env });
      return apiOk({
        refreshed: true,
        workspace_id: numericWid,
        ...refreshResult,
        enrichment_dispatch: enrichmentDispatch
      }, 200, 0);
    } catch (err) {
      return await handleRouteContractError(err, { env, reply });
    }
  });

  // 1. GET /api/domains
  app.get('/api/domains', buildOkResponseSchema(DOMAINS_LIST_200_SCHEMA), async (request, reply) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    try {
      const canMutateInBackground = isAuthenticatedRequest(request);
      const isForceRefresh = isBypassCacheQuery(searchParams);
      const numericWid = resolveEffectiveWorkspaceId(workspaceId);
      const thresholdFilters = parseNumericThresholdFilters({
        minSaves: searchParams.get('min_saves'),
        minVelocity: searchParams.get('min_velocity') ?? searchParams.get('min_daily_velocity'),
        savesFilter: searchParams.get('saves_filter'),
        velocityFilter: searchParams.get('velocity_filter') || searchParams.get('daily_velocity') || searchParams.get('daily_velocity_filter'),
        strict: true
      });
      const [validatedFolderId, validatedKeywordId] = await Promise.all([
        validateFolderScope(sql, searchParams.get('folder_id'), numericWid),
        validateKeywordScope(sql, searchParams.get('keyword_id'), numericWid)
      ]);

      if (isForceRefresh && canMutateInBackground) {
        domainIntelligenceCache.invalidateWorkspace(numericWid, 'domains:leaderboard');
        await invalidateWorkspaceEdgeCache(numericWid, 'domains:leaderboard');
      }

      const pinnedOnly = searchParams.get('pinned_only') === 'true' || searchParams.get('pinned_only') === '1';
      const domainType = normalizeDomainType(searchParams.get('domain_type') || searchParams.get('type') || 'all');
      const isExport = searchParams.get('export') === 'csv'
        || searchParams.get('for_export') === 'true'
        || searchParams.get('for_export') === '1';
      const roomPg = (validatedFolderId && !isExport)
        ? parseCampaignRoomPagination(searchParams, { defaultLimit: 10, maxLimit: 50 })
        : null;

      const cacheParams = {
        workspaceId: numericWid,
        workspaceScope: 1,
        pinnedOnly: pinnedOnly ? 1 : 0,
        domainType,
        search: searchParams.get('search') || '',
        folderId: validatedFolderId ? String(validatedFolderId) : '',
        keywordId: validatedKeywordId ? String(validatedKeywordId) : '',
        pillar: searchParams.get('pillar') || 'all',
        adNetwork: searchParams.get('ad_network') || 'all',
        ageFilter: searchParams.get('age_filter') || 'all',
        rankFilter: searchParams.get('rank_filter') || 'all',
        savesFilter: thresholdFilters.savesFilter,
        velocityFilter: thresholdFilters.velocityFilter,
        minSaves: thresholdFilters.minSaves !== null ? String(thresholdFilters.minSaves) : '',
        minVelocity: thresholdFilters.minVelocity !== null ? String(thresholdFilters.minVelocity) : '',
        sizeFilter: searchParams.get('size_filter') || 'all',
        logicMode: searchParams.get('logic_mode') || 'and',
        minPins: Number(searchParams.get('min_pins') || 1),
        sortBy: searchParams.get('sort') || 'visibility',
        page: roomPg ? roomPg.page : Math.max(1, Number(searchParams.get('page') || 1)),
        limit: roomPg ? roomPg.limit : clampLimit(searchParams.get('limit'), 10, 10000)
      };
      const queryParams = {
        ...cacheParams,
        minSaves: thresholdFilters.minSaves,
        minVelocity: thresholdFilters.minVelocity,
        workspaceId: numericWid,
        allowBackgroundRefresh: false
      };
      const cacheKey = buildCanonicalCacheKey('domains:leaderboard', cacheParams);

      const fetchDomains = async () => {
        const pinnedDomainSet = pinnedOnly ? await queryPinnedDomainSet(sql, numericWid, validatedFolderId) : null;
        if (pinnedOnly && (!pinnedDomainSet || pinnedDomainSet.size === 0)) {
          return buildEmptyDomainsResponse({
            page: Math.max(1, Number(cacheParams.page) || 1),
            limit: Math.max(1, Number(cacheParams.limit) || 10),
            workspaceId: numericWid,
            workspaceScoped: true,
            pinnedScoped: true
          });
        }
        const raw = await listDomainsIntelligenceFast(sql, {
          ...queryParams,
          ...(pinnedDomainSet ? { allowedDomains: Array.from(pinnedDomainSet) } : {})
        });
        return { ...raw, workspace_id: numericWid, workspace_scoped: true, pinned_scoped: pinnedOnly };
      };

      const bypassCacheForLargeExport = isExport || cacheParams.limit > 200;
      const data = (isForceRefresh || bypassCacheForLargeExport)
        ? await fetchDomains()
        : await domainIntelligenceCache.getOrFetch(cacheKey, fetchDomains, {
            ttlMs: 21_600_000,
            staleMs: 3_600_000,
            forceRefresh: isForceRefresh,
            shouldCache: (val) => Boolean(val && val.success !== false && !val.degraded)
          });

      const wirePayload = (validatedFolderId && !isExport)
        ? enforceCampaignDomainsWireBudget({ success: true, ...data })
        : { success: true, ...data };
      return jsonResponse(wirePayload, 200, bypassCacheForLargeExport ? 0 : 15);
    } catch (err) {
      return await handleRouteContractError(err, { env, reply });
    }
  });

  // 2. GET /api/domains/dossier
  app.get('/api/domains/dossier', buildOkResponseSchema(DOMAIN_DOSSIER_200_SCHEMA), async (request, reply) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const domain = searchParams.get('domain');
    if (!domain) return apiError('BAD_REQUEST', 'domain query parameter is required', 400);
    try {
      const canMutateInBackground = isAuthenticatedRequest(request);
      const numericWid = resolveEffectiveWorkspaceId(workspaceId);
      const rawDomain = domain.trim();
      const isOrganicVault = isOrganicVaultName(rawDomain);
      const cleanDomain = isOrganicVault ? 'uploaded by user' : normalizeExternalDomain(rawDomain);
      if (!cleanDomain || (!isOrganicVault && !cleanDomain.includes('.'))) {
        return apiError('BAD_REQUEST', 'Valid domain is required', 400);
      }

      const rawFolderId = searchParams.get('folder_id');
      const rawKeywordId = searchParams.get('keyword_id');
      const parsedFolderId = rawFolderId !== null && String(rawFolderId).trim() !== ''
        ? parseStrictPositiveInt(rawFolderId)
        : null;
      if (rawFolderId !== null && String(rawFolderId).trim() !== '' && !parsedFolderId) {
        return apiError('BAD_REQUEST', 'Valid numeric folder_id is required.', 400);
      }
      const parsedKeywordId = rawKeywordId !== null && String(rawKeywordId).trim() !== ''
        ? parseStrictPositiveInt(rawKeywordId)
        : null;
      if (rawKeywordId !== null && String(rawKeywordId).trim() !== '' && !parsedKeywordId) {
        return apiError('BAD_REQUEST', 'Valid numeric keyword_id is required.', 400);
      }

      const isForceRefresh = isBypassCacheQuery(searchParams);
      const folderId = parsedFolderId ? String(parsedFolderId) : null;
      const keywordId = parsedKeywordId ? String(parsedKeywordId) : null;
      const cacheKey = buildCanonicalCacheKey('domains:dossier', { workspaceId: numericWid, domain: cleanDomain, folderId, keywordId });

      if (!isForceRefresh) {
        const warmDossier = domainIntelligenceCache.get(cacheKey);
        if (warmDossier && warmDossier.success !== false && !warmDossier.degraded) {
          return apiOk(warmDossier, 200, 30);
        }
      }

      const [validatedFolderId, validatedKeywordId] = await Promise.all([
        validateFolderScope(sql, rawFolderId, numericWid),
        validateKeywordScope(sql, rawKeywordId, numericWid)
      ]);

      if (!validatedFolderId && !validatedKeywordId && !(await queryIsDomainAllowedInWorkspace(sql, numericWid, cleanDomain))) {
        return jsonResponse({
          success: false,
          error: 'NOT_FOUND',
          message: isOrganicVault ? 'No linkless organic pins found in current workspace' : 'Domain not found in current workspace'
        }, 404);
      }

      if (isForceRefresh && canMutateInBackground) {
        await bustDomainDossierCache(numericWid, { cacheKey });
      }

      const requiresNonEmptyPins = Boolean(isOrganicVault || validatedFolderId || validatedKeywordId);
      const dossier = await domainIntelligenceCache.getOrFetch(
        cacheKey,
        () => getDomainDeepDossier(sql, cleanDomain, { folderId, keywordId, workspaceId: numericWid, env, fastPath: true }),
        {
          ttlMs: 60_000,
          staleMs: 900_000,
          forceRefresh: isForceRefresh,
          shouldCache: (val) => Boolean(
            val && val.success !== false && !val.degraded
            && (!requiresNonEmptyPins || Number(val?.summary?.total_pins || 0) > 0)
          )
        }
      );
      if ((isOrganicVault || validatedFolderId || validatedKeywordId) && Number(dossier?.summary?.total_pins || 0) === 0) {
        const isPinnedInFolder = Boolean(
          validatedFolderId && !isOrganicVault && !validatedKeywordId
          && (await queryPinnedDomainSet(sql, numericWid, validatedFolderId)).has(cleanDomain)
        );
        if (!isPinnedInFolder) {
          return jsonResponse({
            success: false,
            error: 'NOT_FOUND',
            message: isOrganicVault ? 'No linkless organic pins found in current scope' : 'Domain not found in current scope'
          }, 404);
        }
      }
      return apiOk(dossier, 200, 30);
    } catch (err) {
      return await handleRouteContractError(err, { env, reply });
    }
  });

  // 3..9 Enrichment & Status Routes (+1 unified POST /api/domains/enrich)
  registerDomainEnrichmentRoutes(app);

  // 10. Rising Pins Pulse: GET /api/pulse/:window (strictly accepts ONLY '24h' and '3d')
  app.get('/api/pulse/:window', buildOkResponseSchema(PULSE_24H_200_SCHEMA), async (request, reply) => {
    const { sql, workspaceId, env, ctx, searchParams } = request.paeApi;
    const folderId = searchParams.get('folder_id') || searchParams.get('folderId') || '';
    const forceRefresh = isTruthyQueryVal(searchParams.get('force_refresh'))
      || isTruthyQueryVal(searchParams.get('refresh'))
      || isTruthyQueryVal(searchParams.get('force'));
    const bypassCache = isTruthyQueryVal(searchParams.get('bypass_cache'));

    try {
      const pathWindow = parseStrictPulseWindow(request.params?.window).window;
      const queryWindowRaw = searchParams.get('window');
      const windowParam = (queryWindowRaw !== null && String(queryWindowRaw).trim() !== '')
        ? parseStrictPulseWindow(queryWindowRaw).window
        : pathWindow;

      if (folderId && folderId !== 'all') {
        const parsedFid = parseStrictPositiveInt(folderId);
        if (!parsedFid) {
          return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer folder_id is required' }, 400);
        }
        await assertFolderInWorkspace(sql, parsedFid, workspaceId);
      }

      const payload = await getGlobal24hPulseService(sql, env, {
        folderId, workspaceId, window: windowParam, forceRefresh, bypassCache, ctx
      });
      return jsonResponse(payload, 200, 10);
    } catch (err) {
      if (getErrorStatus(err, 500) >= 500) {
        console.error('[Pulse Route Error]', redactSecrets(err?.message || String(err)));
      }
      return await handleRouteContractError(err, { env, reply, fallbackCode: 'PULSE_SERVICE_ERROR' });
    }
  });
}
