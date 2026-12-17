/**
 * src/routes/keywords-expansion-routes.mjs
 *
 * Native Fastify Route Plugin for Keyword Expansion, Autocomplete, Trends,
 * Related Interests & Fleet Workflow Dispatch.
 */

import { assertKeywordInWorkspace } from '../modules/keywords/displaced-and-tombstones.mjs';
import { fetchKeywordTypeahead } from '../modules/keywords/typeahead.mjs';
import { listKeywordExpansions, routeKeywordExpansions } from '../modules/keywords/expansion-engine.mjs';
import { runModularKeywordIntake } from '../modules/keywords/intake-orchestrator.mjs';
import { MAX_INTAKE_KEYWORDS, validateIntakeBatchId } from '../modules/keywords/intake-helpers.mjs';
import { normalizeFolderMetadata } from '../modules/keywords/folders-crossover-helpers.mjs';
import {
  normalizeTrendCountry,
  fetchPinterestTrends,
  fetchPinterestTrendsPopularPins,
  fetchKeywordRelatedInterests
} from '../modules/keywords/trends-service.mjs';
import {
  cacheFolderTrends,
  invalidateFolderCache,
  invalidateGlobalPulseCache,
  invalidateWorkspaceCaches
} from '../lib/cache-registry.mjs';
import { isCampaignFolderMetadataPaused } from '../lib/sql-guards.mjs';
import { assertFolderInWorkspace } from '../modules/workspaces/context.mjs';
import { parseStrictPositiveInt, parseStrictPositiveIntList } from '../modules/workspaces/entity-lifecycle.mjs';
import { dispatchGitHubWorkflow, parseStrictWorkflowBoolean } from '../http/github-workflow.mjs';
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
  sendPinterestCircuitBreakerResponse,
  buildCanonicalCacheKey,
  getCachedOrFetch,
  invalidateWorkspaceEdgeCache,
  handleScopedHttpError,
  redactSecrets
} from '../http/security-and-response.mjs';
import {
  parsePaginationParams,
  primStr,
  rejectForbiddenClientCookie,
  resolveEffectiveWorkspaceId,
  resolveOptionalScopedId,
  sendRateLimitedResponse
} from './route-helpers.mjs';

const INVALID_COUNTRY_MSG = 'Invalid country code. Must be a 2-letter ISO-3166 alpha-2 code (e.g. US).';
const EXPANSION_ACTION_MAP = {
  discard: 'dismissed', dismiss: 'dismissed', dismissed: 'dismissed',
  newborn: 'queued_newborn', queued_newborn: 'queued_newborn',
  track: 'tracked_keyword', tracked_keyword: 'tracked_keyword', suggested: 'suggested'
};
const INTAKE_OPTION_KEYS = [
  'country', 'execution_mode', 'run_expansion', 'run_serp', 'run_newborn',
  'extract_newborn_pins', 'serp_top_n', 'enable_related_pins', 'surfaces',
  'capsule_mode', 'force'
];

async function hydrateTrendsCollageFallback(sql, result, term, country, force, { workspaceId, keywordId = null, env }) {
  if (!result?.success || !sql || !term) return;
  const hasExisting = Array.isArray(result.collage_images) && result.collage_images.length > 0;
  if (hasExisting && Array.isArray(result.popular_pins) && result.popular_pins.some((p) => p?.resolved_pin_id)) return;
  if (hasExisting && !keywordId) return;
  const popResult = await fetchPinterestTrendsPopularPins(sql, term, country, force && !hasExisting, { workspaceId, keywordId, env });
  if (!popResult?.success) return;
  if (Array.isArray(popResult.popular_pins) && popResult.popular_pins.length > 0) {
    result.popular_pins = popResult.popular_pins;
    result.effective_popular_pins = popResult.effective_popular_pins || popResult.popular_pins;
  }
  if (Array.isArray(popResult.collage_images) && popResult.collage_images.length > 0) {
    result.collage_images = popResult.collage_images;
  }
}

export async function keywordsExpansionRoutesPlugin(app) {
  // 1. GET /api/keywords/typeahead
  app.get('/api/keywords/typeahead', async (request) => {
    const { searchParams } = request.paeApi;
    const result = await fetchKeywordTypeahead(searchParams.get('q') || searchParams.get('term') || '');
    return jsonResponse(result, 200, 30);
  });

  // 1B. GET /api/keywords/expansions & POST /api/keywords/expansions/route
  app.get('/api/keywords/expansions', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const fRes = await resolveOptionalScopedId(searchParams.get('folder_id'), 'folder_id', assertFolderInWorkspace, sql, workspaceId);
    if (!fRes.ok) return fRes.response;
    const sRes = await resolveOptionalScopedId(searchParams.get('seed_keyword_id'), 'seed_keyword_id', assertKeywordInWorkspace, sql, workspaceId);
    if (!sRes.ok) return sRes.response;
    const rawSourceTypes = searchParams.get('source_types') || '';
    const { limit, offset } = parsePaginationParams(searchParams, { defaultLimit: 100, maxLimit: 500 });
    const items = await listKeywordExpansions(sql, {
      workspaceId,
      folderId: fRes.id,
      seedKeywordId: sRes.id,
      clusterId: searchParams.get('cluster_id') ? parseStrictPositiveInt(searchParams.get('cluster_id')) : null,
      seedPinId: searchParams.get('seed_pin_id') || null,
      sourceType: searchParams.get('source_type') || null,
      sourceTypes: rawSourceTypes ? rawSourceTypes.split(',').map((s) => s.trim()).filter(Boolean) : null,
      routingStatus: searchParams.get('routing_status') || searchParams.get('status') || null,
      seedTerm: searchParams.get('seed_term') || searchParams.get('q') || null,
      limit,
      offset
    });
    const list = Array.isArray(items) ? items : [];
    return jsonResponse({ success: true, expansions: list, items: list, count: list.length }, 200, 15);
  });

  app.post('/api/keywords/expansions/route', async (request, reply) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const cookieErr = rejectForbiddenClientCookie(body);
    if (cookieErr) return cookieErr;
    const fRes = await resolveOptionalScopedId(body.folder_id ?? body.folderId ?? null, 'folder_id', assertFolderInWorkspace, sql, workspaceId);
    if (!fRes.ok) return fRes.response;
    const rawNewFolderName = body.new_folder_name ?? body.newFolderName ?? null;
    if (rawNewFolderName !== null && rawNewFolderName !== undefined && typeof rawNewFolderName !== 'string') {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'new_folder_name must be a string.' }, 400);
    }
    const newFolderName = typeof rawNewFolderName === 'string' && rawNewFolderName.trim() ? rawNewFolderName.trim() : null;
    if (newFolderName && newFolderName.length > 255) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Campaign name must be 255 characters or fewer.' }, 400);
    }
    const rawExpIds = body.expansion_ids !== undefined ? body.expansion_ids : body.ids;
    if (Array.isArray(rawExpIds) && rawExpIds.length > MAX_INTAKE_KEYWORDS) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: `Routing expansions is limited to at most ${MAX_INTAKE_KEYWORDS} items per request.` }, 400);
    }
    const parsedExp = parseStrictPositiveIntList(rawExpIds);
    if (!parsedExp.ok) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid non-empty array of positive integer expansion_ids is required' }, 400);
    }
    const rawActionVal = body.routing_status ?? body.action ?? 'tracked_keyword';
    if (typeof rawActionVal !== 'string') return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Invalid routing_status.' }, 400);
    const routingStatus = EXPANSION_ACTION_MAP[rawActionVal.trim().toLowerCase()] || 'tracked_keyword';
    const kwRes = await resolveOptionalScopedId(body.tracked_keyword_id, 'tracked_keyword_id', assertKeywordInWorkspace, sql, workspaceId);
    if (!kwRes.ok) return kwRes.response;
    if (routingStatus === 'tracked_keyword' && !fRes.id && !newFolderName) {
      return jsonResponse({
        success: false,
        error: 'CAMPAIGN_REQUIRED',
        code: 'CAMPAIGN_REQUIRED',
        message: 'Campaign selection is required when routing expansions as tracked_keyword: provide a valid folder_id or a non-empty new_folder_name.'
      }, 400);
    }

    let intakeOptions = null;
    if (routingStatus === 'tracked_keyword') {
      intakeOptions = {};
      for (const k of INTAKE_OPTION_KEYS) {
        if (body[k] !== undefined) intakeOptions[k] = body[k];
      }
      if (newFolderName) intakeOptions.new_folder_name = newFolderName;
    }
    try {
      const result = await routeKeywordExpansions(sql, {
        workspaceId, folderId: fRes.id, new_folder_name: newFolderName,
        expansionIds: parsedExp.ids, routingStatus, trackedKeywordId: kwRes.id,
        env, ctx,
        runKeywordIntakeFn: routingStatus === 'tracked_keyword' ? runModularKeywordIntake : null,
        intakeOptions
      });
      const effectiveFolderId = result?.folder_id ?? fRes.id;
      await invalidateWorkspaceEdgeCache(workspaceId, 'keywords', 'folders');
      invalidateFolderCache(effectiveFolderId, workspaceId);
      invalidateGlobalPulseCache(workspaceId, effectiveFolderId).catch(() => {});
      return jsonResponse({ success: true, routing_status: routingStatus, ...result });
    } catch (err) {
      if (err?.partial_dispatch === true) {
        await invalidateWorkspaceEdgeCache(workspaceId, 'keywords', 'folders');
        invalidateFolderCache(fRes.id, workspaceId);
        invalidateGlobalPulseCache(workspaceId, fRes.id).catch(() => {});
      }
      if ((err?.status ?? err?.statusCode) === 429 && err?.code === 'PINTEREST_RATE_LIMITED') {
        return sendPinterestCircuitBreakerResponse({ remaining_seconds: err.retryAfter, reason: err.reason }, reply);
      }
      if (err?.code === 'CAMPAIGN_REQUIRED') {
        return jsonResponse({ success: false, error: 'CAMPAIGN_REQUIRED', code: 'CAMPAIGN_REQUIRED', message: redactSecrets(err.message) }, 400);
      }
      return handleScopedHttpError(err, [400, 404, 409, 502, 503]);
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
      return jsonResponse(await searchMultiEntityAutocomplete(null, { query: q, limit: lim }), 200, 15);
    }
    try {
      const cacheKey = buildCanonicalCacheKey('search:autocomplete', {
        workspace_id: workspaceId, q: norm.lower, limit: lim, types: typesParam || 'all', projectId
      });
      const payload = await getCachedOrFetch(cacheKey, () => searchMultiEntityAutocomplete(sql, {
        query: q, limit: lim, types: typesParam || null, projectId, workspaceId
      }), 15000, 45000);
      return jsonResponse(payload, 200, 15);
    } catch (_) {
      return jsonResponse({
        success: true, source: 'empty_fallback', query: norm.raw,
        counts: { keywords: 0, creators: 0, folders: 0, domains: 0, pins: 0, total: 0 },
        entities: { keywords: [], creators: [], folders: [], domains: [], pins: [] },
        results: [], degraded: true
      }, 200, 0);
    }
  });

  // 3A. POST /api/keywords/trends/refresh
  app.post('/api/keywords/trends/refresh', async (request, reply) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const rawTerm = body.term ?? body.keyword ?? body.q ?? searchParams.get('term') ?? searchParams.get('q');
    if (rawTerm !== undefined && rawTerm !== null && typeof rawTerm !== 'string') {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'term must be a string.' }, 400);
    }
    const term = String(rawTerm || '').trim();
    const country = normalizeTrendCountry(body.country ?? searchParams.get('country'), { defaultCountry: 'US' });
    if (!country) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: INVALID_COUNTRY_MSG }, 400);
    if (!term) return jsonResponse({ error: 'term is required' }, 400);

    const rawFid = body.folder_id !== undefined ? body.folder_id : (body.folderId !== undefined ? body.folderId : (searchParams.get('folder_id') ?? searchParams.get('folderId')));
    const fRes = await resolveOptionalScopedId(rawFid, 'folder_id', assertFolderInWorkspace, sql, workspaceId);
    if (!fRes.ok) return fRes.response;
    const rawKwId = body.keyword_id !== undefined ? body.keyword_id : (body.keywordId !== undefined ? body.keywordId : (searchParams.get('keyword_id') ?? searchParams.get('keywordId')));
    const kwRes = await resolveOptionalScopedId(rawKwId, 'keyword_id', assertKeywordInWorkspace, sql, workspaceId);
    if (!kwRes.ok) return kwRes.response;

    const cb = await checkPinterestCircuitBreaker(env, 'trends');
    if (cb?.active) return sendRateLimitedResponse(reply, cb);

    const result = await fetchPinterestTrends(term, country, true, { sql, workspaceId, folderId: fRes.id, seedKeywordId: kwRes.id, env });
    await hydrateTrendsCollageFallback(sql, result, term, country, true, { workspaceId, keywordId: kwRes.id, env });
    if (result?.success) {
      invalidateWorkspaceCaches(workspaceId, { folderId: fRes.id, scopes: ['trends', 'taxonomy'] });
      await invalidateWorkspaceEdgeCache(workspaceId, 'trends', 'taxonomy').catch(() => {});
      cacheFolderTrends(term, result, workspaceId);
    }
    return jsonResponse(result, result.success ? 200 : 400);
  });

  // 3B. GET /api/keywords/trends
  app.get('/api/keywords/trends', async (request) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const term = searchParams.get('term') || searchParams.get('q') || searchParams.get('keyword') || '';
    const country = normalizeTrendCountry(searchParams.get('country'), { defaultCountry: 'US' });
    if (!country) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: INVALID_COUNTRY_MSG }, 400);
    const rawKwId = searchParams.get('keyword_id') ?? searchParams.get('keywordId');
    const kwRes = await resolveOptionalScopedId(rawKwId, 'keyword_id', assertKeywordInWorkspace, sql, workspaceId);
    if (!kwRes.ok) return kwRes.response;
    const force = searchParams.get('force') === 'true' || searchParams.get('refresh') === 'true';
    const result = await fetchPinterestTrends(term, country, force, { sql, workspaceId, seedKeywordId: kwRes.id, persistExpansions: false, env });
    await hydrateTrendsCollageFallback(sql, result, term, country, force, { workspaceId, keywordId: kwRes.id, env });
    if (result?.success) cacheFolderTrends(term, result, workspaceId);
    return jsonResponse(result, result.success ? 200 : 400, (result.success && !force) ? 30 : 0);
  });

  // 3C. GET /api/keywords/trends/popular-pins
  app.get('/api/keywords/trends/popular-pins', async (request) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const term = searchParams.get('term') || searchParams.get('q') || searchParams.get('keyword') || '';
    const country = normalizeTrendCountry(searchParams.get('country'), { defaultCountry: 'US' });
    if (!country) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: INVALID_COUNTRY_MSG }, 400);
    const rawKwId = searchParams.get('keyword_id') ?? searchParams.get('keywordId');
    const kwRes = await resolveOptionalScopedId(rawKwId, 'keyword_id', assertKeywordInWorkspace, sql, workspaceId);
    if (!kwRes.ok) return kwRes.response;
    const force = searchParams.get('force') === 'true' || searchParams.get('refresh') === 'true';
    if (!term) return jsonResponse({ error: 'term is required' }, 400);
    const result = await fetchPinterestTrendsPopularPins(sql, term, country, force, { workspaceId, keywordId: kwRes.id, env });
    return jsonResponse(result, result.success ? 200 : 400, (result.success && !force) ? 30 : 0);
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
      return jsonResponse(await fetchKeywordRelatedInterests(q, mode), 200, 30);
    } catch (err) {
      return jsonResponse({ success: false, error: 'INTERNAL_ERROR', message: redactSecrets(err.message) }, 500);
    }
  });

  // 5. POST /api/keywords/dispatch-workflow (symmetric WS1 === WSN keyword ownership)
  app.post('/api/keywords/dispatch-workflow', async (request) => {
    const { sql, workspaceId, env } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const rawTargetKw = body.target_keyword ?? body.keyword;
    if (rawTargetKw !== undefined && rawTargetKw !== null && typeof rawTargetKw !== 'string') {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'target_keyword must be a string.' }, 400);
    }
    const targetKw = rawTargetKw || '';
    if (body.folder_id !== undefined && body.folder_id !== null && typeof body.folder_id !== 'string' && typeof body.folder_id !== 'number') {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer folder_id is required' }, 400);
    }
    const folderIdInput = primStr(body.folder_id).trim();
    const numericWid = resolveEffectiveWorkspaceId(workspaceId);
    const batchCheck = validateIntakeBatchId(body.intake_batch_id, numericWid);
    if (!batchCheck.ok) return jsonResponse({ success: false, error: batchCheck.code || 'BAD_REQUEST', message: batchCheck.message }, 400);

    let explicitSerpHarvest = null;
    if (body.enable_serp_harvest !== undefined && body.enable_serp_harvest !== null && body.enable_serp_harvest !== '') {
      const parsedSerp = parseStrictWorkflowBoolean(body.enable_serp_harvest);
      if (!parsedSerp.ok) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Invalid enable_serp_harvest: must be a boolean (true/false/1/0).' }, 400);
      explicitSerpHarvest = parsedSerp.value === 'true';
    }
    let resolvedSerpEnabled = explicitSerpHarvest !== null ? explicitSerpHarvest : true;

    if (folderIdInput) {
      const parsedFolder = parseStrictPositiveInt(folderIdInput);
      if (!parsedFolder) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer folder_id is required' }, 400);
      let folderRow;
      try {
        folderRow = await assertFolderInWorkspace(sql, parsedFolder, workspaceId);
      } catch (err) {
        return handleScopedHttpError(err);
      }
      const folderMeta = normalizeFolderMetadata(folderRow?.metadata);
      const requestedSerpHarvest = explicitSerpHarvest !== null ? explicitSerpHarvest : (folderMeta.enable_serp_harvest !== undefined ? Boolean(folderMeta.enable_serp_harvest) : true);
      const effectiveSerpEnabled = folderRow?.serp_crawl_enabled !== false && requestedSerpHarvest;
      if (isCampaignFolderMetadataPaused(folderMeta) || (!effectiveSerpEnabled && folderRow?.velocity_tracking_enabled === false)) {
        return jsonResponse({
          success: false, error: 'FOLDER_CRAWLING_PAUSED',
          message: 'Crawling is paused or fleet ingestion is blocked for this campaign. Update Settings & Pruning to resume.'
        }, 409);
      }
      resolvedSerpEnabled = effectiveSerpEnabled;
    } else if (String(targetKw || '').trim()) {
      const targetKwList = [...new Set(
        String(targetKw).split(',').map((s) => s.trim().toLowerCase()).filter((s) => Boolean(s) && s !== 'all' && s !== 'cron' && s !== '*')
      )];
      const requestedSerpHarvest = explicitSerpHarvest !== null ? explicitSerpHarvest : true;
      if (targetKwList.length > 0) {
        const [linkedRows, wsKwRows] = await Promise.all([
          sql`
            SELECT LOWER(tk.keyword) AS kw, kf.metadata, COALESCE(kfi.is_active, TRUE) AS item_active,
              COALESCE(kf.serp_crawl_enabled, TRUE) AS serp_crawl_enabled,
              COALESCE(kf.velocity_tracking_enabled, TRUE) AS velocity_tracking_enabled
            FROM tracked_keywords tk
            JOIN keyword_folder_items kfi ON kfi.keyword_id = tk.id
            JOIN keyword_folders kf ON kf.id = kfi.folder_id
            WHERE LOWER(tk.keyword) = ANY(${targetKwList}) AND kfi.workspace_id = ${numericWid} AND kf.workspace_id = ${numericWid};
          `,
          sql`
            SELECT LOWER(tk.keyword) AS kw, COALESCE(wk.is_active, TRUE) AS is_active
            FROM workspace_keywords wk JOIN tracked_keywords tk ON tk.id = wk.keyword_id
            WHERE wk.workspace_id = ${numericWid} AND LOWER(tk.keyword) = ANY(${targetKwList});
          `
        ]);
        const callerByKw = new Map();
        for (const row of (Array.isArray(linkedRows) ? linkedRows : [])) {
          const key = String(row?.kw || '').trim().toLowerCase();
          if (!key) continue;
          if (!callerByKw.has(key)) callerByKw.set(key, []);
          const paused = isCampaignFolderMetadataPaused(normalizeFolderMetadata(row.metadata)) || row.item_active === false;
          callerByKw.get(key).push({
            serpCrawlEnabled: !paused && row.serp_crawl_enabled !== false && requestedSerpHarvest,
            velocityTrackingEnabled: !paused && row.velocity_tracking_enabled !== false
          });
        }
        const wsKwActiveByKw = new Map();
        for (const row of (Array.isArray(wsKwRows) ? wsKwRows : [])) {
          const key = String(row?.kw || '').trim().toLowerCase();
          if (key) wsKwActiveByKw.set(key, row.is_active !== false);
        }
        const ownedTargets = targetKwList.filter((kw) => callerByKw.has(kw) || wsKwActiveByKw.has(kw));
        if (ownedTargets.length === 0) {
          return jsonResponse({ success: false, error: 'NOT_FOUND', message: 'Target keyword not found in current workspace.' }, 404);
        }
        const hasAnyCrawlable = ownedTargets.some((kw) => {
          const entries = callerByKw.get(kw);
          return entries?.length ? entries.some((e) => e.serpCrawlEnabled || e.velocityTrackingEnabled) : wsKwActiveByKw.get(kw) === true;
        });
        if (!hasAnyCrawlable) {
          return jsonResponse({
            success: false, error: 'FOLDER_CRAWLING_PAUSED',
            message: 'Crawling is paused or fleet ingestion is blocked for all campaigns linked to the target keyword(s). Update Settings & Pruning to resume.'
          }, 409);
        }
        resolvedSerpEnabled = ownedTargets.some((kw) => {
          const entries = callerByKw.get(kw);
          return entries?.length ? entries.some((e) => e.serpCrawlEnabled) : (wsKwActiveByKw.get(kw) === true && requestedSerpHarvest);
        });
      }
    }

    const maxPinsInput = primStr(body.max_pins).trim();
    const inputs = {
      target_keyword: targetKw,
      intake_batch_id: batchCheck.batchId,
      folder_id: folderIdInput,
      workspace_id: String(numericWid),
      max_pins: maxPinsInput,
      max_serp_pins: primStr(body.max_serp_pins).trim() || maxPinsInput,
      max_catalog_inspect: primStr(body.max_catalog_inspect).trim() || '0',
      enable_serp_harvest: resolvedSerpEnabled ? 'true' : 'false'
    };
    for (const boolField of ['force_refresh', 'force_deep_refresh']) {
      if (body[boolField] !== undefined && body[boolField] !== null && body[boolField] !== '') {
        const parsed = parseStrictWorkflowBoolean(body[boolField]);
        if (!parsed.ok) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: `Invalid ${boolField}: must be a boolean (true/false/1/0).` }, 400);
        inputs[boolField] = parsed.value;
      }
    }

    const dRes = await dispatchGitHubWorkflow(env, { workflowFile: 'keyword-intelligence-velocity.yml', allowPat: true, timeoutMs: 8000, inputs });
    if (!dRes.ok) return jsonResponse({ success: false, error: dRes.missingToken ? 'GITHUB_TOKEN_MISSING' : dRes.error, message: dRes.error }, dRes.missingToken ? 503 : (dRes.status || 502));
    return jsonResponse({ success: true, message: 'Workflow dispatched successfully' });
  });
}
