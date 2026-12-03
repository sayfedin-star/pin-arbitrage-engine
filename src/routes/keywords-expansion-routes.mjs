/**
 * src/routes/keywords-expansion-routes.mjs
 *
 * Native Fastify Route Plugin for Keyword Expansion, Autocomplete, Trends, Related Interests & Fleet Dispatch:
 * - GET /api/keywords/typeahead
 * - GET /api/search/autocomplete
 * - GET / POST /api/keywords/trends
 * - POST /api/keywords/trends/refresh
 * - GET /api/keywords/trends/popular-pins
 * - GET /api/keywords/related-interests
 * - POST /api/keywords/dispatch-workflow
 * (Retired `/api/keywords/autocomplete` omitted.)
 */

import { assertKeywordInWorkspace, fetchKeywordTypeahead } from '../modules/keywords/service.mjs';
import {
  listKeywordExpansions,
  routeKeywordExpansions
} from '../modules/keywords/expansion-engine.mjs';
import {
  normalizeTrendCountry,
  fetchPinterestTrends,
  fetchPinterestTrendsPopularPins,
  fetchKeywordRelatedInterests,
  sanitizePopularPinsList
} from '../modules/keywords/trends-service.mjs';
import { normalizeFolderMetadata } from '../modules/keywords/folders-crossover-helpers.mjs';
import { isCampaignFolderMetadataPaused } from '../lib/sql-guards.mjs';
import { cacheFolderTrends, invalidateFolderCache, invalidateGlobalPulseCache } from '../lib/cache-registry.mjs';
import { DEFAULT_WORKSPACE_ID, assertFolderInWorkspace } from '../modules/workspaces/context.mjs';
import { parseStrictPositiveInt, parseStrictPositiveIntList } from '../modules/workspaces/entity-lifecycle.mjs';
import { dispatchGitHubWorkflow, validateWorkflowChoiceInputs } from '../http/github-workflow.mjs';
import {
  searchMultiEntityAutocomplete,
  normalizeAutocompleteQuery,
  AUTOCOMPLETE_DEFAULT_LIMIT,
  AUTOCOMPLETE_MAX_LIMIT
} from '../modules/search/autocomplete-service.mjs';
import {
  jsonResponse,
  clampLimit,
  checkPinterestCircuitBreaker,
  buildCanonicalCacheKey,
  getCachedOrFetch,
  invalidateEdgeCache,
  redactSecrets
} from '../http/security-and-response.mjs';

function handleScopedExpansionErr(err) {
  const status = err?.status ?? err?.statusCode;
  if (status === 400 || status === 404) {
    return jsonResponse({ success: false, error: status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message: err.message }, status);
  }
  throw err;
}

async function resolveOptionalScopedId(raw, fieldName, assertFn, sql, workspaceId) {
  if (raw === null || raw === undefined || (typeof raw === 'string' && raw.trim() === '')) {
    return { ok: true, id: null };
  }
  const parsed = parseStrictPositiveInt(raw);
  if (!parsed) {
    return { ok: false, response: jsonResponse({ success: false, error: 'BAD_REQUEST', message: `Valid positive integer ${fieldName} is required` }, 400) };
  }
  try {
    await assertFn(sql, parsed, workspaceId);
  } catch (err) {
    return { ok: false, response: handleScopedExpansionErr(err) };
  }
  return { ok: true, id: parsed };
}

export async function keywordsExpansionRoutesPlugin(app) {
  // 1. GET /api/keywords/typeahead
  app.get('/api/keywords/typeahead', async (request) => {
    const { searchParams } = request.paeApi;
    const q = searchParams.get('q') || searchParams.get('term') || '';
    const result = await fetchKeywordTypeahead(q);
    return jsonResponse(result);
  });

  // 1B. GET /api/keywords/expansions & POST /api/keywords/expansions/route
  app.get('/api/keywords/expansions', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const fRes = await resolveOptionalScopedId(searchParams.get('folder_id'), 'folder_id', assertFolderInWorkspace, sql, workspaceId);
    if (!fRes.ok) return fRes.response;
    const sRes = await resolveOptionalScopedId(searchParams.get('seed_keyword_id'), 'seed_keyword_id', assertKeywordInWorkspace, sql, workspaceId);
    if (!sRes.ok) return sRes.response;
    const sourceType = searchParams.get('source_type') || null;
    const routingStatus = searchParams.get('routing_status') || searchParams.get('status') || null;
    const seedTerm = searchParams.get('seed_term') || searchParams.get('q') || null;
    const limit = clampLimit(searchParams.get('limit'), 100, 500);
    const offset = Math.max(0, parseInt(searchParams.get('offset'), 10) || 0);
    const items = await listKeywordExpansions(sql, {
      workspaceId, folderId: fRes.id, seedKeywordId: sRes.id, sourceType, routingStatus, seedTerm, limit, offset
    });
    const list = Array.isArray(items) ? items : [];
    return jsonResponse({ success: true, expansions: list, items: list, count: list.length });
  });

  app.post('/api/keywords/expansions/route', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const fRes = await resolveOptionalScopedId(body.folder_id ?? null, 'folder_id', assertFolderInWorkspace, sql, workspaceId);
    if (!fRes.ok) return fRes.response;
    const folderId = fRes.id;
    const rawExpIds = body.expansion_ids !== undefined ? body.expansion_ids : body.ids;
    const parsedExp = parseStrictPositiveIntList(rawExpIds);
    if (!parsedExp.ok) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid non-empty array of positive integer expansion_ids is required' }, 400);
    }
    const expansionIds = parsedExp.ids;
    const rawActionVal = body.routing_status ?? body.action ?? 'tracked_keyword';
    if (typeof rawActionVal !== 'string') return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Invalid routing_status.' }, 400);
    const rawAction = rawActionVal.trim().toLowerCase();
    const actionMap = {
      discard: 'dismissed', dismiss: 'dismissed', dismissed: 'dismissed',
      newborn: 'queued_newborn', queued_newborn: 'queued_newborn',
      track: 'tracked_keyword', tracked_keyword: 'tracked_keyword', suggested: 'suggested'
    };
    const routingStatus = actionMap[rawAction] || 'tracked_keyword';
    const kwRes = await resolveOptionalScopedId(body.tracked_keyword_id, 'tracked_keyword_id', assertKeywordInWorkspace, sql, workspaceId);
    if (!kwRes.ok) return kwRes.response;
    const trackedKeywordId = kwRes.id;
    try {
      const result = await routeKeywordExpansions(sql, {
        workspaceId, folderId, expansionIds, routingStatus, trackedKeywordId
      });
      await Promise.all(['keywords', 'folders'].map((k) => Promise.resolve(invalidateEdgeCache(k)).catch(() => {})));
      invalidateFolderCache(folderId, workspaceId);
      invalidateGlobalPulseCache(workspaceId, folderId).catch(() => {});
      return jsonResponse({ success: true, routing_status: routingStatus, ...result });
    } catch (err) {
      return handleScopedExpansionErr(err);
    }
  });

  // 2. GET /api/search/autocomplete
  app.get('/api/search/autocomplete', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const q = String(searchParams.get('q') || searchParams.get('query') || '').trim();
    const lim = clampLimit(searchParams.get('limit'), AUTOCOMPLETE_DEFAULT_LIMIT, AUTOCOMPLETE_MAX_LIMIT);
    const typesParam = searchParams.get('types') || '';
    const projectId = searchParams.get('project_id') || 'default';
    const norm = normalizeAutocompleteQuery(q);

    if (norm.tooShort) {
      const emptyRes = await searchMultiEntityAutocomplete(null, { query: q, limit: lim });
      return jsonResponse(emptyRes, 200, 15);
    }

    try {
      const cacheKey = buildCanonicalCacheKey('search:autocomplete', {
        workspace_id: workspaceId,
        q: norm.lower,
        limit: lim,
        types: typesParam || 'all',
        projectId
      });
      const payload = await getCachedOrFetch(cacheKey, () => searchMultiEntityAutocomplete(sql, {
        query: q,
        limit: lim,
        types: typesParam || null,
        projectId,
        workspaceId
      }), 15000, 45000);
      return jsonResponse(payload, 200, 15);
    } catch (_) {
      return jsonResponse({
        success: true,
        source: 'empty_fallback',
        query: norm.raw,
        counts: { keywords: 0, creators: 0, folders: 0, domains: 0, total: 0 },
        entities: { keywords: [], creators: [], folders: [], domains: [] },
        results: [],
        degraded: true
      }, 200, 0);
    }
  });

  // 3A. POST /api/keywords/trends & POST /api/keywords/trends/refresh
  async function handleTrendsRefresh(request, reply) {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    let body = {};
    try { body = await request.json(); } catch (_) {}
    const rawTerm = body.term ?? body.keyword ?? body.q ?? searchParams.get('term') ?? searchParams.get('q');
    if (rawTerm !== undefined && rawTerm !== null && typeof rawTerm !== 'string') {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'term must be a string.' }, 400);
    }
    const term = String(rawTerm || '').trim();
    const rawCountry = body.country ?? searchParams.get('country');
    const country = normalizeTrendCountry(rawCountry, { defaultCountry: 'US' });
    if (!country) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Invalid country code. Must be a 2-letter ISO-3166 alpha-2 code (e.g. US).' }, 400);
    }
    if (!term) return jsonResponse({ error: 'term is required' }, 400);

    const rawFid = body.folder_id !== undefined
      ? body.folder_id
      : (body.folderId !== undefined ? body.folderId : (searchParams.get('folder_id') ?? searchParams.get('folderId')));
    const fRes = await resolveOptionalScopedId(rawFid, 'folder_id', assertFolderInWorkspace, sql, workspaceId);
    if (!fRes.ok) return fRes.response;
    const folderId = fRes.id;
    const rawKwId = body.keyword_id !== undefined
      ? body.keyword_id
      : (body.keywordId !== undefined ? body.keywordId : (searchParams.get('keyword_id') ?? searchParams.get('keywordId')));
    const kwRes = await resolveOptionalScopedId(rawKwId, 'keyword_id', assertKeywordInWorkspace, sql, workspaceId);
    if (!kwRes.ok) return kwRes.response;
    const seedKeywordId = kwRes.id;
    const cb = await checkPinterestCircuitBreaker(env);
    if (cb?.active) {
      if (reply && typeof reply.header === 'function') {
        reply.header('Retry-After', String(cb.remaining_seconds));
        reply.header('X-Circuit-Breaker', 'OPEN');
      }
      return jsonResponse({ success: false, error: 'PINTEREST_RATE_LIMITED', message: `Pinterest rate-limit circuit breaker is active. Operations cooling down for ${cb.remaining_seconds}s.`, retry_after: cb.remaining_seconds, reason: cb.reason }, 429);
    }
    const result = await fetchPinterestTrends(term, country, true, { sql, workspaceId, folderId, seedKeywordId });
    if (result && result.success) {
      cacheFolderTrends(term, result);
    }
    if (result && result.success && sql && term) {
      try {
        const popResult = await fetchPinterestTrendsPopularPins(sql, term, country, true);
        if (popResult?.success && popResult?.popular_pins) {
          result.popular_pins = popResult.popular_pins;
        }
        if ((!result.collage_images || result.collage_images.length === 0) && popResult?.collage_images?.length > 0) {
          result.collage_images = popResult.collage_images;
        }
      } catch (_) {}
    }
    return jsonResponse(result, result.success ? 200 : 400);
  }
  app.post('/api/keywords/trends', handleTrendsRefresh);
  app.post('/api/keywords/trends/refresh', handleTrendsRefresh);

  // 3B. GET /api/keywords/trends ([INVARIANT: READ-ONLY-GET-SAFE])
  app.get('/api/keywords/trends', async (request) => {
    const { sql, searchParams } = request.paeApi;
    const term = searchParams.get('term') || searchParams.get('q') || searchParams.get('keyword') || '';
    const country = normalizeTrendCountry(searchParams.get('country'), { defaultCountry: 'US' });
    if (!country) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Invalid country code. Must be a 2-letter ISO-3166 alpha-2 code (e.g. US).' }, 400);
    }
    const force = searchParams.get('force') === 'true' || searchParams.get('refresh') === 'true';
    const result = await fetchPinterestTrends(term, country, force);
    if (result && result.success) {
      cacheFolderTrends(term, result);
    }
    if (result && result.success && sql && term) {
      try {
        const clean = term.trim().toLowerCase();
        const [kw] = await sql`
          SELECT popular_pins FROM tracked_keywords WHERE LOWER(keyword) = ${clean} LIMIT 1;
        `;
        if (!force && kw && Array.isArray(kw.popular_pins) && kw.popular_pins.length > 0) {
          result.popular_pins = sanitizePopularPinsList(kw.popular_pins);
        } else if (force || !kw?.popular_pins || kw.popular_pins.length === 0) {
          const popResult = await fetchPinterestTrendsPopularPins(null, term, country, force);
          if (popResult?.success && popResult?.popular_pins) {
            result.popular_pins = popResult.popular_pins;
          }
          if ((!result.collage_images || result.collage_images.length === 0) && popResult?.collage_images?.length > 0) {
            result.collage_images = popResult.collage_images;
          }
        }
      } catch (_) {}
    }
    return jsonResponse(result, result.success ? 200 : 400);
  });

  // 3C. GET /api/keywords/trends/popular-pins ([INVARIANT: READ-ONLY-GET-SAFE])
  app.get('/api/keywords/trends/popular-pins', async (request) => {
    const { searchParams } = request.paeApi;
    const term = searchParams.get('term') || searchParams.get('q') || searchParams.get('keyword') || '';
    const country = normalizeTrendCountry(searchParams.get('country'), { defaultCountry: 'US' });
    if (!country) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Invalid country code. Must be a 2-letter ISO-3166 alpha-2 code (e.g. US).' }, 400);
    }
    const force = searchParams.get('force') === 'true' || searchParams.get('refresh') === 'true';
    if (!term) return jsonResponse({ error: 'term is required' }, 400);
    const result = await fetchPinterestTrendsPopularPins(null, term, country, force);
    return jsonResponse(result, result.success ? 200 : 400);
  });

  // 4. GET /api/keywords/related-interests
  app.get('/api/keywords/related-interests', async (request) => {
    const { searchParams } = request.paeApi;
    const q = searchParams.get('q') || searchParams.get('term') || searchParams.get('query') || '';
    const mode = searchParams.get('mode') || 'both';
    if (!['both', 'related', 'additions'].includes(mode)) {
      return jsonResponse({ success: false, error: 'Invalid mode. Allowed values: both, related, additions' }, 400);
    }
    if (!q || q.trim().length < 2) {
      return jsonResponse({ success: false, error: 'Query term must be at least 2 characters' }, 400);
    }
    try {
      const result = await fetchKeywordRelatedInterests(q, mode);
      return jsonResponse(result);
    } catch (err) {
      return jsonResponse({
        success: false,
        error: 'INTERNAL_ERROR',
        message: redactSecrets(err.message)
      }, 500);
    }
  });

  // 5. POST /api/keywords/dispatch-workflow
  app.post('/api/keywords/dispatch-workflow', async (request) => {
    const { sql, workspaceId, env } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const primStr = (v) => (typeof v === 'string' || typeof v === 'number' ? String(v) : '');
    const rawTargetKw = body.target_keyword ?? body.keyword;
    if (rawTargetKw !== undefined && rawTargetKw !== null && typeof rawTargetKw !== 'string') {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'target_keyword must be a string.' }, 400);
    }
    const targetKw = rawTargetKw || '';
    if (body.folder_id !== undefined && body.folder_id !== null && typeof body.folder_id !== 'string' && typeof body.folder_id !== 'number') {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer folder_id is required' }, 400);
    }
    const folderIdInput = primStr(body.folder_id).trim();
    if (body.crawl_scope !== undefined && body.crawl_scope !== null && (typeof body.crawl_scope !== 'string' || !body.crawl_scope.trim())) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Invalid crawl_scope.' }, 400);
    }
    const crawlScopeInput = (body.crawl_scope ? body.crawl_scope.trim() : '') || 'all_pins';
    const scopeCheck = validateWorkflowChoiceInputs('keyword-intelligence-velocity.yml', { crawl_scope: crawlScopeInput });
    if (!scopeCheck.ok) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: scopeCheck.message }, 400);
    }

    const parseRequestedSerpHarvest = (raw, fallback = true) => {
      if (raw === undefined || raw === null || raw === '') return Boolean(fallback);
      if (raw === false || raw === 0) return false;
      const s = primStr(raw).trim().toLowerCase();
      return s !== 'false' && s !== '0';
    };

    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    let resolvedSerpEnabled = parseRequestedSerpHarvest(body.enable_serp_harvest, true);
    if (folderIdInput) {
      const parsedFolder = parseStrictPositiveInt(folderIdInput);
      if (!parsedFolder) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer folder_id is required' }, 400);
      }
      let folderRow = null;
      try {
        folderRow = await assertFolderInWorkspace(sql, parsedFolder, workspaceId);
      } catch (err) {
        return handleScopedExpansionErr(err);
      }
      const folderMeta = normalizeFolderMetadata(folderRow?.metadata);
      const serpEnabled = folderRow?.serp_crawl_enabled !== false;
      const velocityEnabled = folderRow?.velocity_tracking_enabled !== false;
      const requestedSerpHarvest = parseRequestedSerpHarvest(
        body.enable_serp_harvest,
        folderMeta.enable_serp_harvest !== undefined ? Boolean(folderMeta.enable_serp_harvest) : true
      );
      const effectiveSerpEnabled = serpEnabled && requestedSerpHarvest;
      const isPaused = isCampaignFolderMetadataPaused(folderMeta);
      if (isPaused || (!effectiveSerpEnabled && !velocityEnabled)) {
        return jsonResponse({
          success: false,
          error: 'FOLDER_CRAWLING_PAUSED',
          message: 'Crawling is paused or fleet ingestion is blocked for this campaign. Update Settings & Pruning to resume.'
        }, 409);
      }
      resolvedSerpEnabled = effectiveSerpEnabled;
    } else if (String(targetKw || '').trim()) {
      const targetKwList = [...new Set(
        String(targetKw)
          .split(',')
          .map((s) => s.trim().toLowerCase())
          .filter((s) => Boolean(s) && s !== 'all' && s !== 'cron' && s !== '*')
      )];
      const requestedSerpHarvest = parseRequestedSerpHarvest(body.enable_serp_harvest, true);
      if (targetKwList.length > 0) {
        const linkedRows = await sql`
          SELECT
            LOWER(tk.keyword) AS kw,
            COALESCE(kf.workspace_id, 1)::int AS workspace_id,
            kf.metadata,
            COALESCE(kf.serp_crawl_enabled, TRUE) AS serp_crawl_enabled,
            COALESCE(kf.velocity_tracking_enabled, TRUE) AS velocity_tracking_enabled
          FROM tracked_keywords tk
          JOIN keyword_folder_items kfi ON kfi.keyword_id = tk.id
          JOIN keyword_folders kf ON kf.id = kfi.folder_id
          WHERE LOWER(tk.keyword) = ANY(${targetKwList});
        `;
        const callerByKw = new Map();
        const foreignCountByKw = new Map();
        for (const row of (Array.isArray(linkedRows) ? linkedRows : [])) {
          const key = String(row?.kw || '').trim().toLowerCase();
          if (!key) continue;
          const rowWsId = row?.workspace_id != null ? Number(row.workspace_id) : numericWid;
          if (rowWsId !== numericWid) {
            foreignCountByKw.set(key, (foreignCountByKw.get(key) || 0) + 1);
            continue;
          }
          if (!callerByKw.has(key)) callerByKw.set(key, []);
          const paused = isCampaignFolderMetadataPaused(normalizeFolderMetadata(row.metadata));
          callerByKw.get(key).push({
            paused,
            serpCrawlEnabled: !paused && row.serp_crawl_enabled !== false && requestedSerpHarvest,
            velocityTrackingEnabled: !paused && row.velocity_tracking_enabled !== false
          });
        }
        const ownedTargets = targetKwList.filter((kw) => {
          const entries = callerByKw.get(kw) || [];
          const foreignCount = foreignCountByKw.get(kw) || 0;
          return entries.length > 0 || (numericWid === DEFAULT_WORKSPACE_ID && foreignCount === 0);
        });
        if (ownedTargets.length === 0) {
          return jsonResponse({
            success: false,
            error: 'NOT_FOUND',
            message: 'Target keyword not found in current workspace.'
          }, 404);
        }
        const hasAnyCrawlableTarget = ownedTargets.some((kw) => {
          const entries = callerByKw.get(kw);
          if (!entries || entries.length === 0) return true;
          return entries.some((entry) => entry.serpCrawlEnabled || entry.velocityTrackingEnabled);
        });
        if (!hasAnyCrawlableTarget) {
          return jsonResponse({
            success: false,
            error: 'FOLDER_CRAWLING_PAUSED',
            message: 'Crawling is paused or fleet ingestion is blocked for all campaigns linked to the target keyword(s). Update Settings & Pruning to resume.'
          }, 409);
        }
        resolvedSerpEnabled = ownedTargets.some((kw) => {
          const entries = callerByKw.get(kw);
          if (!entries || entries.length === 0) return requestedSerpHarvest;
          return entries.some((entry) => entry.serpCrawlEnabled);
        });
      }
    }

    const maxPinsInput = primStr(body.max_pins).trim();
    const maxSerpPinsInput = primStr(body.max_serp_pins).trim() || maxPinsInput;
    const maxCatalogInspectInput = primStr(body.max_catalog_inspect).trim() || '0';
    const enableSerpHarvestInput = resolvedSerpEnabled ? 'true' : 'false';

    const dRes = await dispatchGitHubWorkflow(env, {
      workflowFile: 'keyword-intelligence-velocity.yml',
      allowPat: true,
      timeoutMs: 8000,
      inputs: {
        target_keyword: targetKw,
        folder_id: folderIdInput,
        workspace_id: String(numericWid),
        crawl_scope: crawlScopeInput,
        max_pins: maxPinsInput,
        max_serp_pins: maxSerpPinsInput,
        max_catalog_inspect: maxCatalogInspectInput,
        enable_serp_harvest: enableSerpHarvestInput
      }
    });
    if (!dRes.ok) {
      return jsonResponse({ success: false, error: dRes.missingToken ? 'GITHUB_TOKEN_MISSING' : dRes.error, message: dRes.error }, dRes.missingToken ? 503 : (dRes.status || 502));
    }
    return jsonResponse({ success: true, message: 'Workflow dispatched successfully' });
  });
}
