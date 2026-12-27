/**
 * src/routes/keywords-expansion-routes.mjs
 *
 * Native Fastify Route Plugin for Keyword Expansion, Autocomplete, Trends,
 * Related Interests & Fleet Workflow Dispatch.
 */

import { isFatalPgSqlError } from '../db/retry.mjs';
import { assertKeywordInWorkspace } from '../modules/keywords/displaced-and-tombstones.mjs';
import { fetchKeywordTypeahead } from '../modules/keywords/typeahead.mjs';
import { listKeywordExpansions, routeKeywordExpansions } from '../modules/keywords/expansion-engine.mjs';
import { runModularKeywordIntake } from '../modules/keywords/intake-orchestrator.mjs';
import { MAX_INTAKE_KEYWORDS, validateIntakeBatchId } from '../modules/keywords/intake-helpers.mjs';
import { normalizeTrendCountry, fetchPinterestTrends, fetchPinterestTrendsPopularPins, fetchKeywordRelatedInterests } from '../modules/keywords/trends-service.mjs';
import { formatExpansionRouteWireResponse } from '../modules/keywords/intake-wire.mjs';
import { invalidateWorkspaceCaches } from '../lib/cache-registry.mjs';
import { enforceKeywordExpansionsWireBudget } from '../lib/wire-budget-compactors.mjs';
import { assertFolderInWorkspace, invalidateWorkspaceCache, resolveEffectiveExecutionMode } from '../modules/workspaces/context.mjs';
import { parseStrictPositiveInt, parseStrictPositiveIntList } from '../modules/workspaces/entity-lifecycle.mjs';
import { dispatchGitHubWorkflow, parseStrictWorkflowBoolean } from '../http/github-workflow.mjs';
import { isBrowserSessionRequest } from '../http/auth-gate.mjs';
import { searchMultiEntityAutocomplete, normalizeAutocompleteQuery, AUTOCOMPLETE_DEFAULT_LIMIT, AUTOCOMPLETE_MAX_LIMIT } from '../modules/search/autocomplete-service.mjs';
import { jsonResponse, clampLimit, checkPinterestCircuitBreaker, buildCanonicalCacheKey, getCachedOrFetch, invalidateEdgeCache, redactSecrets } from '../http/security-and-response.mjs';
import { parsePaginationParams, primStr, rejectForbiddenClientCookie, resolveEffectiveWorkspaceId, resolveOptionalScopedId, sendRateLimitedResponse } from './route-helpers.mjs';
import { handleRouteContractError } from './route-contract.mjs';
import { verifyKeywordWorkflowDispatchOwnership, resolveKeywordDispatchTriggerSource } from './keywords-dispatch-helpers.mjs';
import { acquireFleetDispatchCooldown, parseStrictClampedMaxSerpPins, parseStrictClampedMaxCatalogInspect } from './fleet-dispatch-cooldown.mjs';
import { applyOvernightCollisionGuard } from '../modules/overnight/overnight-collision-guard.mjs';
import { buildOkResponseSchema } from './schemas/shared-primitives.mjs';
import { SEARCH_AUTOCOMPLETE_200_SCHEMA } from './schemas/keywords-taxonomy-schemas.mjs';

const INVALID_COUNTRY_MSG = 'Invalid country code. Must be a 2-letter ISO-3166 alpha-2 code (e.g. US).';
const EXPANSION_ACTION_MAP = {
  discard: 'dismissed', dismiss: 'dismissed', dismissed: 'dismissed',
  newborn: 'queued_newborn', queued_newborn: 'queued_newborn',
  track: 'tracked_keyword', tracked_keyword: 'tracked_keyword', suggested: 'suggested'
};
const INTAKE_OPTION_KEYS = [
  'country', 'execution_mode', 'run_expansion', 'run_serp', 'run_newborn',
  'extract_newborn_pins', 'serp_top_n', 'surfaces',
  'guest_only_discovery', 'strict_create', 'create_folder',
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
  app.get('/api/keywords/typeahead', async (request, reply) => {
    const { env, searchParams } = request.paeApi;
    const cb = await checkPinterestCircuitBreaker(env, 'www');
    if (cb?.active) return sendRateLimitedResponse(reply, cb);
    try {
      const result = await fetchKeywordTypeahead(searchParams.get('q') || searchParams.get('term') || '');
      return jsonResponse(result, 200, 30);
    } catch (err) {
      return await handleRouteContractError(err, { env, reply });
    }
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
    return jsonResponse(enforceKeywordExpansionsWireBudget({ success: true, expansions: list, items: list, count: list.length }), 200, 15);
  });

  app.post('/api/keywords/expansions/route', async (request, reply) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const cookieErr = rejectForbiddenClientCookie(body);
    if (cookieErr) return cookieErr;
    const fRes = await resolveOptionalScopedId(body.folder_id ?? body.folderId ?? null, 'folder_id', assertFolderInWorkspace, sql, workspaceId);
    if (!fRes.ok) return fRes.response;
    const rawCreateFolder = body.create_folder ?? body.createFolder ?? null;
    if (rawCreateFolder !== null && rawCreateFolder !== undefined && (typeof rawCreateFolder !== 'object' || Array.isArray(rawCreateFolder))) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'create_folder must be an object.' }, 400);
    }
    if (rawCreateFolder?.name !== undefined && rawCreateFolder?.name !== null && typeof rawCreateFolder.name !== 'string') {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'create_folder.name must be a string.' }, 400);
    }
    const createFolderName = typeof rawCreateFolder?.name === 'string' && rawCreateFolder.name.trim() ? rawCreateFolder.name.trim() : null;
    const rawNewFolderName = body.new_folder_name ?? body.newFolderName ?? null;
    if (rawNewFolderName !== null && rawNewFolderName !== undefined && typeof rawNewFolderName !== 'string') {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'new_folder_name must be a string.' }, 400);
    }
    const newFolderName = createFolderName || (typeof rawNewFolderName === 'string' && rawNewFolderName.trim() ? rawNewFolderName.trim() : null);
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
        message: 'Campaign selection is required when routing expansions as tracked_keyword: provide a valid folder_id, create_folder, or a non-empty new_folder_name.'
      }, 400);
    }

    let intakeOptions = null;
    if (routingStatus === 'tracked_keyword') {
      intakeOptions = {};
      for (const k of INTAKE_OPTION_KEYS) {
        if (body[k] !== undefined) intakeOptions[k] = body[k];
      }
      if (rawCreateFolder && intakeOptions.create_folder === undefined) intakeOptions.create_folder = rawCreateFolder;
      if (newFolderName) intakeOptions.new_folder_name = newFolderName;
    }
    const touchesNewFolder = Boolean(newFolderName || rawCreateFolder);
    try {
      const result = await routeKeywordExpansions(sql, {
        workspaceId, folderId: fRes.id, new_folder_name: newFolderName,
        expansionIds: parsedExp.ids, routingStatus, trackedKeywordId: kwRes.id,
        env, ctx,
        runKeywordIntakeFn: routingStatus === 'tracked_keyword' ? runModularKeywordIntake : null,
        intakeOptions
      });
      invalidateWorkspaceCaches(workspaceId, {
        scopes: ['keywords', 'folders', 'domains', 'creators', 'pins', 'taxonomy', 'pulse', 'newborn']
      });
      if (touchesNewFolder || result?.folder_created) {
        invalidateWorkspaceCache();
        await invalidateEdgeCache('workspaces');
      }
      const payload = formatExpansionRouteWireResponse({ success: true, routing_status: routingStatus, ...result });
      return jsonResponse(payload);
    } catch (err) {
      if (err?.partial_dispatch === true) {
        invalidateWorkspaceCaches(workspaceId, {
          scopes: ['keywords', 'folders', 'domains', 'creators', 'pins', 'taxonomy', 'pulse', 'newborn']
        });
        if (touchesNewFolder) {
          invalidateWorkspaceCache();
          await invalidateEdgeCache('workspaces');
        }
      }
      if (err?.code === 'CAMPAIGN_REQUIRED' && !err?.status && !err?.statusCode) {
        err.status = 400;
      }
      return await handleRouteContractError(err, { env, reply, allowedStatuses: [400, 404, 409, 429, 502, 503] });
    }
  });

  // 2. GET /api/search/autocomplete
  app.get('/api/search/autocomplete', buildOkResponseSchema(SEARCH_AUTOCOMPLETE_200_SCHEMA), async (request) => {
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
    } catch (err) {
      if (isFatalPgSqlError(err)) throw err;
      console.warn('[search-autocomplete] Degraded empty fallback after transient error:', redactSecrets(err?.message || String(err)));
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

    try {
      const result = await fetchPinterestTrends(term, country, true, { sql, workspaceId, folderId: fRes.id, seedKeywordId: kwRes.id, env });
      await hydrateTrendsCollageFallback(sql, result, term, country, true, { workspaceId, keywordId: kwRes.id, env });
      if (result?.success) {
        invalidateWorkspaceCaches(workspaceId, {
          folderId: fRes.id,
          keywordId: fRes.id ? null : kwRes.id,
          scopes: ['trends', 'taxonomy']
        });
      }
      return jsonResponse(result, result.success ? 200 : 400);
    } catch (err) {
      return await handleRouteContractError(err, { env, reply });
    }
  });

  // 3B. GET /api/keywords/trends
  app.get('/api/keywords/trends', async (request, reply) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const term = searchParams.get('term') || searchParams.get('q') || searchParams.get('keyword') || '';
    const country = normalizeTrendCountry(searchParams.get('country'), { defaultCountry: 'US' });
    if (!country) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: INVALID_COUNTRY_MSG }, 400);
    const rawKwId = searchParams.get('keyword_id') ?? searchParams.get('keywordId');
    const kwRes = await resolveOptionalScopedId(rawKwId, 'keyword_id', assertKeywordInWorkspace, sql, workspaceId);
    if (!kwRes.ok) return kwRes.response;
    const cb = await checkPinterestCircuitBreaker(env, 'trends');
    if (cb?.active) return sendRateLimitedResponse(reply, cb);
    const force = searchParams.get('force') === 'true' || searchParams.get('refresh') === 'true';
    try {
      const result = await fetchPinterestTrends(term, country, force, { sql, workspaceId, seedKeywordId: kwRes.id, persistExpansions: false, env });
      await hydrateTrendsCollageFallback(sql, result, term, country, force, { workspaceId, keywordId: kwRes.id, env });
      return jsonResponse(result, result.success ? 200 : 400, (result.success && !force) ? 30 : 0);
    } catch (err) {
      return await handleRouteContractError(err, { env, reply });
    }
  });

  // 4. GET /api/keywords/related-interests
  app.get('/api/keywords/related-interests', async (request, reply) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const q = searchParams.get('q') || searchParams.get('term') || searchParams.get('query') || '';
    const mode = searchParams.get('mode') || 'both';
    if (!['both', 'related', 'additions'].includes(mode)) {
      return jsonResponse({ success: false, error: 'Invalid mode. Allowed values: both, related, additions' }, 400);
    }
    if (!q || q.trim().length < 2) {
      return jsonResponse({ success: false, error: 'Query term must be at least 2 characters' }, 400);
    }
    const cb = await checkPinterestCircuitBreaker(env, 'www');
    if (cb?.active) return sendRateLimitedResponse(reply, cb);
    try {
      return jsonResponse(await fetchKeywordRelatedInterests(q, mode, { sql, workspaceId }), 200, 30);
    } catch (err) {
      return await handleRouteContractError(err, { env, reply });
    }
  });

  // 5. POST /api/keywords/dispatch-workflow (strict workspace ownership across all 4 targeting modes)
  app.post('/api/keywords/dispatch-workflow', async (request, reply) => {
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
    const rawWsToken = String(body.workspace_id ?? '').trim().toLowerCase();
    const requestedAllWorkspaces = rawWsToken === 'all';
    if (requestedAllWorkspaces && isBrowserSessionRequest(request)) {
      return jsonResponse({ success: false, error: 'CROSS_WORKSPACE_DISPATCH_FORBIDDEN', message: 'Browser session callers may not dispatch global all-workspace workflows.' }, 403);
    }
    const isMachineAllScope = requestedAllWorkspaces && !folderIdInput && !targetKw && !String(body.intake_batch_id || '').trim();
    if (requestedAllWorkspaces && !isMachineAllScope) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'workspace_id="all" cannot be combined with folder_id, target_keyword, or intake_batch_id.' }, 400);
    }
    const numericWid = resolveEffectiveWorkspaceId(workspaceId);
    const batchCheck = validateIntakeBatchId(body.intake_batch_id, isMachineAllScope ? null : numericWid);
    if (!batchCheck.ok) return jsonResponse({ success: false, error: batchCheck.code || 'BAD_REQUEST', message: batchCheck.message }, 400);

    let explicitSerpHarvest = null;
    if (body.enable_serp_harvest !== undefined && body.enable_serp_harvest !== null && body.enable_serp_harvest !== '') {
      const parsedSerp = parseStrictWorkflowBoolean(body.enable_serp_harvest);
      if (!parsedSerp.ok) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Invalid enable_serp_harvest: must be a boolean (true/false/1/0).' }, 400);
      explicitSerpHarvest = parsedSerp.value === 'true';
    }

    const rawExecMode = body.execution_mode ?? body.executionMode;
    let effectiveExecMode;
    try {
      effectiveExecMode = resolveEffectiveExecutionMode({ requestedMode: rawExecMode ?? null, env });
    } catch (err) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: err.message }, 400);
    }

    try {
      if (!isMachineAllScope && effectiveExecMode === 'direct' && body.force_fleet !== true) {
        return jsonResponse({
          success: false,
          error: 'DIRECT_EXECUTION_MODE_ACTIVE',
          code: 'DIRECT_EXECUTION_MODE_ACTIVE',
          execution_mode: 'direct',
          message: 'Direct (VPS) execution mode requested on workflow-only trigger. Use fleet mode or set force_fleet: true.'
        }, 409);
      }

      const ownRes = isMachineAllScope
        ? { ok: true, resolvedSerpEnabled: explicitSerpHarvest !== null ? explicitSerpHarvest : true }
        : await verifyKeywordWorkflowDispatchOwnership(sql, {
            folderIdInput,
            targetKw,
            batchId: batchCheck.batchId,
            explicitSerpHarvest,
            numericWid,
            env,
            reply
          });
      if (!ownRes.ok) return ownRes.response;

      const serpCheck = parseStrictClampedMaxSerpPins(body.max_serp_pins);
      if (!serpCheck.ok) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: serpCheck.message }, 400);
      const catCheck = parseStrictClampedMaxCatalogInspect(body.max_catalog_inspect);
      if (!catCheck.ok) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: catCheck.message }, 400);
      const triggerSource = resolveKeywordDispatchTriggerSource(body, { isBrowserSession: isBrowserSessionRequest(request) });
      const inputs = {
        target_keyword: targetKw, intake_batch_id: batchCheck.batchId, folder_id: folderIdInput,
        workspace_id: isMachineAllScope ? 'all' : String(numericWid),
        max_serp_pins: serpCheck.value, max_catalog_inspect: catCheck.value ?? '0',
        enable_serp_harvest: ownRes.resolvedSerpEnabled ? 'true' : 'false',
        ...(triggerSource ? { trigger_source: triggerSource } : {})
      };
      for (const boolField of ['force_refresh', 'force_deep_refresh']) {
        if (body[boolField] !== undefined && body[boolField] !== null && body[boolField] !== '') {
          const parsed = parseStrictWorkflowBoolean(body[boolField]);
          if (!parsed.ok) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: `Invalid ${boolField}: must be a boolean (true/false/1/0).` }, 400);
          inputs[boolField] = parsed.value;
        }
      }

      const overnightGuard = await applyOvernightCollisionGuard(sql, {
        workflowFile: 'keyword-intelligence-velocity.yml', workspaceId: isMachineAllScope ? 'all' : numericWid,
        isScoped: Boolean((targetKw.trim() && !/^(?:all|cron|\*)$/i.test(targetKw.trim())) || folderIdInput || batchCheck.batchId), force: body.force === true || body.force === 'true'
      }, reply);
      if (overnightGuard.blocked) return overnightGuard.response;

      const cooldown = acquireFleetDispatchCooldown(app, {
        env, workspaceId: isMachineAllScope ? 'all' : numericWid, workflow: 'keyword-intelligence-velocity.yml',
        route: 'keywords_dispatch_workflow', scopeKey: `f:${folderIdInput || '-'}|b:${batchCheck.batchId || '-'}|k:${targetKw.trim().toLowerCase() || 'all'}`
      });
      if (!cooldown.ok) return cooldown.send(reply);
      let dRes;
      try {
        dRes = await dispatchGitHubWorkflow(env, { workflowFile: 'keyword-intelligence-velocity.yml', allowPat: true, timeoutMs: 8000, inputs });
      } catch (dispErr) {
        cooldown.release();
        throw dispErr;
      }
      if (!dRes.ok) {
        cooldown.release();
        return jsonResponse({ success: false, error: dRes.missingToken ? 'GITHUB_TOKEN_MISSING' : dRes.error, message: dRes.error }, dRes.missingToken ? 503 : (dRes.status || 502));
      }
      cooldown.commit();
      const og = overnightGuard.decision;
      return jsonResponse({ success: true, message: 'Workflow dispatched successfully', ...(og?.overnight_active ? { overnight_active: true, shard_cap: og.shard_cap, ...(og.overnight_override ? { overnight_override: true } : {}) } : {}) });
    } catch (err) {
      return await handleRouteContractError(err, { env, reply, allowedStatuses: [400, 404, 409, 429, 502, 503] });
    }
  });
}
