/**
 * src/routes/keywords-crud-routes.mjs
 *
 * Native Fastify Route Plugin for Keywords CRUD, Sync, Settings, Status & Pin Deletion:
 * - GET / POST / DELETE /api/keywords
 * - POST /api/keywords/sync, /settings, /status
 * - DELETE /api/keywords/:keywordId/pins/:pinId
 */

import {
  assertKeywordInWorkspace,
  listKeywords,
  addKeyword,
  resolveKeywordBySlug,
  crawlKeywordSERP
} from '../modules/keywords/service.mjs';
import { runModularKeywordIntake } from '../modules/keywords/intake-orchestrator.mjs';
import { invalidateFolderCache, invalidateGlobalPulseCache } from '../lib/cache-registry.mjs';
import { isCampaignFolderMetadataPaused } from '../lib/sql-guards.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  assertFolderInWorkspace,
  resolveActivePinterestCookie
} from '../modules/workspaces/context.mjs';
import { parseStrictPositiveInt } from '../modules/workspaces/entity-lifecycle.mjs';
import { dispatchGitHubWorkflow, resolveGitHubAuth, validateWorkflowChoiceInputs } from '../http/github-workflow.mjs';
import {
  jsonResponse,
  clampLimit,
  checkPinterestCircuitBreaker,
  sendPinterestCircuitBreakerResponse,
  buildCanonicalCacheKey,
  getCachedOrFetch,
  invalidateEdgeCache,
  invalidateWorkspaceEdgeCache,
  redactSecrets,
  safeWaitUntil,
  tripPinterestCircuitBreaker
} from '../http/security-and-response.mjs';
import { registerKeywordMutationSubroutes } from './keywords-mutation-routes.mjs';

async function invalidateKeywordMutationCaches(workspaceId, extraKeys = []) {
  await invalidateWorkspaceEdgeCache(
    workspaceId,
    'keywords', 'folders', 'domains:leaderboard', 'domains:dossier', 'creators', 'search:autocomplete',
    ...extraKeys
  );
  invalidateFolderCache(null, workspaceId);
  invalidateGlobalPulseCache(workspaceId).catch(() => {});
}

function handleKeywordScopedErr(err, reply = null) {
  if (err?.status === 429 && err?.code === 'PINTEREST_RATE_LIMITED') {
    return sendPinterestCircuitBreakerResponse({
      remaining_seconds: err.retryAfter,
      reason: err.reason
    }, reply);
  }
  if (err?.status === 503) {
    return jsonResponse({
      success: false,
      error: err.code || 'GITHUB_TOKEN_MISSING',
      message: redactSecrets(err.message)
    }, 503);
  }
  if (err?.status === 404 || err?.status === 400 || err?.status === 409) {
    return jsonResponse({
      success: false,
      error: err.code || (err.status === 409 ? 'KEYWORD_SHARED' : (err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST')),
      message: redactSecrets(err.message)
    }, err.status);
  }
  throw err;
}

export async function keywordsCrudRoutesPlugin(app) {
  // 1. GET /api/keywords
  app.get('/api/keywords', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const search = searchParams.get('search') || '';
    const limit = clampLimit(searchParams.get('limit'), 1000, 1000);
    const offset = Math.max(0, parseInt(searchParams.get('offset'), 10) || 0);
    const forceRefresh = searchParams.get('refresh') === 'true';
    const rawFolderId = searchParams.get('folder_id') ?? searchParams.get('folder');

    let folderId = null;
    if (rawFolderId !== null && String(rawFolderId).trim() !== '') {
      const parsedFolder = parseStrictPositiveInt(rawFolderId);
      if (!parsedFolder) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer folder_id is required' }, 400);
      }
      folderId = parsedFolder;
      try {
        await assertFolderInWorkspace(sql, folderId, workspaceId);
      } catch (err) {
        if (err?.status === 404 || err?.statusCode === 404) {
          return jsonResponse({ success: false, error: 'NOT_FOUND', message: redactSecrets(err.message || 'Folder not found in current workspace') }, 404);
        }
        throw err;
      }
    }

    const cacheKey = buildCanonicalCacheKey('keywords:hub', { workspace_id: workspaceId, search, limit, offset, folder_id: folderId });
    if (forceRefresh) {
      await invalidateWorkspaceEdgeCache(workspaceId, 'keywords');
      await invalidateEdgeCache(cacheKey);
    }

    try {
      const keywords = await getCachedOrFetch(
        cacheKey,
        () => listKeywords(sql, { search, limit, offset, folderId, workspaceId }),
        21600000,
        3600000,
        { forceRefresh }
      );
      return jsonResponse({ success: true, keywords: Array.isArray(keywords) ? keywords : [], source: 'unified_postgres' }, 200, 8);
    } catch (err) {
      console.error('[Keywords Error]', err.message);
      return jsonResponse({
        success: false, error: 'DB_UNAVAILABLE', degraded: true,
        message: 'Keywords hub temporarily unavailable while database is waking up. Retry in 3 seconds.'
      }, 503, 0, { 'Retry-After': '3' });
    }
  });

  // 2. POST /api/keywords
  app.post('/api/keywords', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    let row;
    try {
      row = await addKeyword(sql, body, {
        workspaceId: numericWid,
        folderId: body?.folder_id ?? body?.folderId ?? null,
        autoLinkDefaultFolder: true
      });
    } catch (err) {
      return handleKeywordScopedErr(err);
    }
    await invalidateKeywordMutationCaches(numericWid);
    return jsonResponse({ success: true, keyword: row });
  });

  // 2B. POST /api/keywords/intake (Modular Keyword Intake + 4-Source Expansion + Optional SERP/Newborn/Related Pins)
  app.post('/api/keywords/intake', async (request, reply) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    if (body && typeof body === 'object' && !Array.isArray(body) && Object.prototype.hasOwnProperty.call(body, 'cookie')) {
      return jsonResponse({
        success: false, error: 'CLIENT_COOKIE_FORBIDDEN',
        message: 'Raw cookies cannot be passed in request payloads. Configure cookies in Workspace Settings.'
      }, 400);
    }
    try {
      const result = await runModularKeywordIntake(sql, { ...body, workspaceId, env, ctx });
      await invalidateKeywordMutationCaches(workspaceId);
      return jsonResponse(result);
    } catch (err) {
      return handleKeywordScopedErr(err, reply);
    }
  });

  // 3. POST /api/keywords/sync
  app.post('/api/keywords/sync', async (request, reply) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    if (body && typeof body === 'object' && !Array.isArray(body) && Object.prototype.hasOwnProperty.call(body, 'cookie')) {
      return jsonResponse({
        success: false, error: 'CLIENT_COOKIE_FORBIDDEN',
        message: 'Raw cookies cannot be passed in request payloads. Configure cookies in Workspace Settings.'
      }, 400);
    }

    // Pre-flight 1: validate crawl_scope before any DB write or keyword auto-creation
    const primStr = (v) => (typeof v === 'string' || typeof v === 'number' ? String(v) : '');
    if (body.crawl_scope !== undefined && body.crawl_scope !== null && (typeof body.crawl_scope !== 'string' || !body.crawl_scope.trim())) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Invalid crawl_scope.' }, 400);
    }
    const crawlScope = (body.crawl_scope ? body.crawl_scope.trim() : '') || 'all_pins';
    const scopeCheck = validateWorkflowChoiceInputs('keyword-intelligence-velocity.yml', { crawl_scope: crawlScope });
    if (!scopeCheck.ok) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: scopeCheck.message }, 400);
    }

    // Pre-flight 2: validate non-empty keyword_id / id
    const rawKeywordId = body.keyword_id !== undefined ? body.keyword_id : body.id;
    let keywordId = null;
    if (rawKeywordId !== undefined && rawKeywordId !== null && rawKeywordId !== '') {
      keywordId = parseStrictPositiveInt(rawKeywordId);
      if (!keywordId) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer keyword_id is required' }, 400);
      }
    }

    // Pre-flight 3: validate non-empty folder_id / folderId & enforce ownership
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const rawFolderId = body.folder_id !== undefined ? body.folder_id : body.folderId;
    let explicitFolderId = null;
    let folderRow = null;
    if (rawFolderId !== undefined && rawFolderId !== null && rawFolderId !== '') {
      explicitFolderId = parseStrictPositiveInt(rawFolderId);
      if (!explicitFolderId) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer folder_id is required' }, 400);
      }
      try {
        folderRow = await assertFolderInWorkspace(sql, explicitFolderId, numericWid);
      } catch (err) {
        return handleKeywordScopedErr(err);
      }
    }

    // Pre-flight 4: enforce explicit campaign folder pause/disabled gates BEFORE resolveKeywordBySlug auto-creation
    if (folderRow && !body.force && folderRow.serp_crawl_enabled === false) {
      return jsonResponse({
        success: false,
        error: 'CAMPAIGN_SERP_CRAWL_DISABLED',
        message: 'SERP crawling is disabled for this campaign folder.'
      }, 409);
    }
    if (folderRow && !body.force && isCampaignFolderMetadataPaused(folderRow.metadata)) {
      return jsonResponse({
        success: false,
        error: 'FOLDER_CRAWLING_PAUSED',
        message: 'Crawling is paused or fleet ingestion is blocked for this campaign folder.'
      }, 409);
    }

    // Pre-flight 5: resolve existing keyword (read-only first) and assert ownership / pause / fleet auth BEFORE any auto-create
    const rawExec = body?.execution_mode ?? body?.executionMode;
    if (rawExec !== undefined && rawExec !== null && typeof rawExec !== 'string') {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'execution_mode must be a string.' }, 400);
    }
    const execMode = (rawExec || 'fleet').trim().toLowerCase();
    const slug = body.slug || body.keyword;
    let resolvedKw = null;
    try {
      if (keywordId) {
        await assertKeywordInWorkspace(sql, keywordId, numericWid);
      } else if (slug) {
        resolvedKw = await resolveKeywordBySlug(sql, slug, false, { workspaceId: numericWid, folderId: explicitFolderId });
        if (!resolvedKw) {
          if (!folderRow) {
            const [defaultFolder] = await sql`
              SELECT id, serp_crawl_enabled, metadata
              FROM keyword_folders
              WHERE workspace_id = ${numericWid}
              ORDER BY id ASC
              LIMIT 1;
            `;
            if (defaultFolder && !body.force && defaultFolder.serp_crawl_enabled === false) {
              return jsonResponse({
                success: false,
                error: 'CAMPAIGN_SERP_CRAWL_DISABLED',
                message: 'SERP crawling is disabled for this campaign folder.'
              }, 409);
            }
            if (defaultFolder && !body.force && isCampaignFolderMetadataPaused(defaultFolder.metadata)) {
              return jsonResponse({
                success: false,
                error: 'FOLDER_CRAWLING_PAUSED',
                message: 'Crawling is paused or fleet ingestion is blocked for this campaign folder.'
              }, 409);
            }
          }
          if (execMode !== 'direct' && !resolveGitHubAuth(env, { allowPat: true }).token) {
            return jsonResponse({
              success: false,
              error: 'GITHUB_TOKEN_MISSING',
              message: 'Fleet execution mode requires GITHUB_TOKEN or GITHUB_PAT to be configured on the server.'
            }, 503);
          }
          resolvedKw = await resolveKeywordBySlug(sql, slug, true, { workspaceId: numericWid, folderId: explicitFolderId });
        }
        if (resolvedKw) keywordId = Number(resolvedKw.id);
        if (!keywordId) return jsonResponse({ error: 'keyword_id or slug is required' }, 400);
        await assertKeywordInWorkspace(sql, keywordId, numericWid);
      } else {
        return jsonResponse({ error: 'keyword_id or slug is required' }, 400);
      }
    } catch (err) {
      return handleKeywordScopedErr(err);
    }
    if (!folderRow && !body.force) {
      const linkedFolders = await sql`
        SELECT kf.id, kf.serp_crawl_enabled, kf.metadata
        FROM keyword_folder_items kfi
        JOIN keyword_folders kf ON kf.id = kfi.folder_id
        WHERE kfi.keyword_id = ${keywordId}
          AND kfi.workspace_id = ${numericWid}
          AND kf.workspace_id = ${numericWid};
      `;
      if (Array.isArray(linkedFolders) && linkedFolders.length > 0) {
        const hasRunnable = linkedFolders.some((f) => f && f.serp_crawl_enabled !== false && !isCampaignFolderMetadataPaused(f.metadata));
        if (!hasRunnable) {
          const allDisabled = linkedFolders.every((f) => f && f.serp_crawl_enabled === false);
          return jsonResponse({
            success: false,
            error: allDisabled ? 'CAMPAIGN_SERP_CRAWL_DISABLED' : 'FOLDER_CRAWLING_PAUSED',
            message: allDisabled
              ? 'SERP crawling is disabled for all campaign folders linked to this keyword.'
              : 'Crawling is paused or fleet ingestion is blocked for all campaign folders linked to this keyword.'
          }, 409);
        }
      }
    }

    if (execMode !== 'direct') {
      const { token } = resolveGitHubAuth(env, { allowPat: true });
      if (!token) {
        return jsonResponse({
          success: false,
          error: 'GITHUB_TOKEN_MISSING',
          message: 'Fleet execution mode requires GITHUB_TOKEN or GITHUB_PAT to be configured on the server.'
        }, 503);
      }
      if (!resolvedKw) {
        const kwRows = await sql`
          SELECT
            tk.id,
            tk.keyword,
            COALESCE(
              (SELECT MAX(COALESCE(kfi.serp_top_n, kf.serp_top_n))
               FROM keyword_folder_items kfi
               JOIN keyword_folders kf ON kf.id = kfi.folder_id
               WHERE kfi.keyword_id = tk.id AND kf.workspace_id = ${numericWid}),
              ws.default_serp_top_n,
              25
            )::int AS target_pin_count
          FROM tracked_keywords tk
          LEFT JOIN workspace_settings ws ON ws.workspace_id = ${numericWid}
          WHERE tk.id = ${keywordId}
          LIMIT 1;
        `;
        resolvedKw = kwRows?.[0] || null;
      }
      const targetKw = primStr(body.target_keyword || body.keyword || resolvedKw?.keyword || slug).trim();
      const rawDispatchMax = body.max_serp_pins ?? body.max_pins ?? folderRow?.serp_top_n ?? resolvedKw?.target_pin_count ?? '';
      const dRes = await dispatchGitHubWorkflow(env, {
        workflowFile: 'keyword-intelligence-velocity.yml',
        allowPat: true,
        timeoutMs: 10000,
        inputs: {
          target_keyword: targetKw,
          ...(folderRow ? { folder_id: String(folderRow.id) } : {}),
          workspace_id: String(numericWid),
          crawl_scope: crawlScope,
          max_pins: primStr(rawDispatchMax).trim(),
          enable_serp_harvest: 'true'
        }
      });
      if (!dRes?.ok) {
        return jsonResponse({
          success: false,
          error: dRes?.error || 'DISPATCH_FAILED',
          message: dRes?.error || 'Failed to dispatch keyword-intelligence-velocity.yml'
        }, dRes?.status || 502);
      }
      await invalidateKeywordMutationCaches(workspaceId);
      return jsonResponse({
        success: true,
        accepted: true,
        queued: true,
        dispatched: true,
        execution_mode: 'fleet',
        keyword_id: keywordId,
        keyword: targetKw
      }, 202);
    }

    const cb = await checkPinterestCircuitBreaker(env);
    if (cb?.active) {
      if (reply && typeof reply.header === 'function') {
        reply.header('Retry-After', String(cb.remaining_seconds));
        reply.header('X-Circuit-Breaker', 'OPEN');
      }
      return jsonResponse({
        success: false,
        error: 'PINTEREST_RATE_LIMITED',
        message: `Pinterest rate-limit circuit breaker is active. Operations cooling down for ${cb.remaining_seconds}s.`,
        retry_after: cb.remaining_seconds,
        reason: cb.reason,
        ...(cb.host ? { host: cb.host } : {})
      }, 429, 0);
    }

    const activeCookie = await resolveActivePinterestCookie(sql, { workspaceId: numericWid, env });
    const hasExplicitPages = body.crawl_pages !== undefined || body.max_pages !== undefined;
    const rawPagesVal = body.crawl_pages ?? body.max_pages;
    const crawlPages = hasExplicitPages ? Math.max(1, Math.min(40, ((typeof rawPagesVal === 'number' || typeof rawPagesVal === 'string') && Number(rawPagesVal)) || 2)) : undefined;
    const maxPins = body.max_pins ?? body.max_serp_pins;

    const res = await crawlKeywordSERP(sql, keywordId, {
      cookie: activeCookie?.rawCookie ?? '',
      workspaceId: numericWid,
      folderId: folderRow ? Number(folderRow.id) : null,
      folder_serp_top_n: folderRow?.serp_top_n ?? null,
      folder_pin_graph_rules: folderRow?.pin_graph_rules || {},
      pin_graph_rules: body.pin_graph_rules || {},
      enable_related_pins: Boolean(body.enable_related_pins),
      capsule_mode: body.capsule_mode === 'raw_capsule' ? 'raw_capsule' : 'smart_compound',
      force: Boolean(body.force),
      ...(crawlPages !== undefined ? { crawl_pages: crawlPages } : {}),
      ...(maxPins !== undefined && maxPins !== null && maxPins !== '' ? { max_pins: maxPins } : {}),
      skip_top_enrich: true,
      env,
      ctx
    });

    if (res?.success) await invalidateKeywordMutationCaches(workspaceId);

    const { token } = resolveGitHubAuth(env, { allowPat: true });
    if (body.dispatch_workflow === true && token && res?.success) {
      const targetKw = res.keyword || body.target_keyword || body.keyword || resolvedKw?.keyword || '';
      const rawDispatchMax = body.max_serp_pins || body.max_pins || resolvedKw?.target_pin_count || '';
      safeWaitUntil(ctx, () => dispatchGitHubWorkflow(env, {
        workflowFile: 'keyword-intelligence-velocity.yml',
        allowPat: true,
        timeoutMs: 10000,
        inputs: {
          target_keyword: targetKw,
          workspace_id: String(numericWid),
          crawl_scope: crawlScope,
          max_pins: primStr(rawDispatchMax).trim(),
          enable_serp_harvest: body.enable_serp_harvest !== undefined ? (primStr(body.enable_serp_harvest) || String(Boolean(body.enable_serp_harvest))) : 'false'
        }
      }), 'github_workflow_dispatch');
    }

    if (res?.status === 429 || res?.status === 403 || (typeof res?.error === 'string' && (res.error.includes('429') || res.error.includes('403')))) {
      safeWaitUntil(ctx, () => tripPinterestCircuitBreaker(env, `HTTP ${res?.status || 429} Rate Limit/Block in /api/keywords/sync`, 900), 'tripPinterestCircuitBreaker');
    }

    const syncSucceeded = Boolean(res?.success);
    return jsonResponse({
      success: syncSucceeded,
      status: syncSucceeded ? 'success' : 'failed',
      keyword_id: keywordId,
      result: {
        ...res,
        success: syncSucceeded,
        status: syncSucceeded ? 'completed' : 'failed',
        crawled_pins: Number(res?.crawled_pins ?? res?.pins_collected ?? 0),
        message: res?.message || (syncSucceeded ? 'Synchronized successfully' : (res?.error || 'SERP synchronization failed'))
      }
    });
  });

  registerKeywordMutationSubroutes(app, { invalidateKeywordMutationCaches, handleKeywordScopedErr });
}
