/**
 * src/routes/keywords-sync-route.mjs
 *
 * Extracted `POST /api/keywords/sync` route registration (`< 420 LOC`):
 * - Single keyword sync (`keyword_id` / `id` / `slug` / `keyword`) in `fleet` or `direct` mode
 * - Batch `keyword_ids[]` (`1..500`) single-dispatch CSV fleet sync to `keyword-intelligence-velocity.yml`
 */

import {
  assertKeywordInWorkspace,
  assertKeywordsInWorkspace,
  resolveKeywordBySlug,
  crawlKeywordSERP
} from '../modules/keywords/service.mjs';
import { isCampaignFolderMetadataPaused } from '../lib/sql-guards.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  assertFolderInWorkspace,
  getWorkspaceSettingsBundle
} from '../modules/workspaces/context.mjs';
import { parseStrictPositiveInt } from '../modules/workspaces/entity-lifecycle.mjs';
import { dispatchGitHubWorkflow, resolveGitHubAuth, validateWorkflowChoiceInputs } from '../http/github-workflow.mjs';
import {
  jsonResponse,
  checkPinterestCircuitBreaker,
  safeWaitUntil
} from '../http/security-and-response.mjs';

const MAX_BATCH_KEYWORD_SYNC = 500;
const primStr = (v) => (typeof v === 'string' || typeof v === 'number' ? String(v) : '');

const tokenMissingRes = () => jsonResponse({
  success: false,
  error: 'GITHUB_TOKEN_MISSING',
  message: 'Fleet execution mode requires GITHUB_TOKEN or GITHUB_PAT to be configured on the server.'
}, 503);

function folderPauseErrorRes(folder, force) {
  if (!folder || force) return null;
  if (folder.serp_crawl_enabled === false) {
    return jsonResponse({ success: false, error: 'CAMPAIGN_SERP_CRAWL_DISABLED', message: 'SERP crawling is disabled for this campaign folder.' }, 409);
  }
  if (isCampaignFolderMetadataPaused(folder.metadata)) {
    return jsonResponse({ success: false, error: 'FOLDER_CRAWLING_PAUSED', message: 'Crawling is paused or fleet ingestion is blocked for this campaign folder.' }, 409);
  }
  return null;
}

async function queryKeywordsForFleetDispatch(sql, ids, numericWid) {
  return sql`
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
    WHERE tk.id = ANY(${ids}::int[]);
  `;
}

async function handleBatchKeywordIdsSync({
  sql, workspaceId, numericWid, env, body, folderRow, crawlScope, execMode,
  invalidateKeywordMutationCaches, handleKeywordScopedErr
}) {
  if (!Array.isArray(body.keyword_ids) || body.keyword_ids.length === 0) {
    return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid non-empty array of positive integer keyword_ids is required.' }, 400);
  }
  const parsedIds = [];
  for (const raw of body.keyword_ids) {
    const pid = parseStrictPositiveInt(raw);
    if (!pid) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer keyword_ids array is required.' }, 400);
    parsedIds.push(pid);
  }
  const uniqueIds = [...new Set(parsedIds)];
  if (uniqueIds.length > MAX_BATCH_KEYWORD_SYNC) {
    return jsonResponse({ success: false, error: 'BAD_REQUEST', message: `Batch keyword sync is limited to at most ${MAX_BATCH_KEYWORD_SYNC} unique keywords per request.` }, 400);
  }
  if (execMode === 'direct') {
    return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Batch keyword_ids sync requires fleet execution_mode.' }, 400);
  }

  try {
    await assertKeywordsInWorkspace(sql, uniqueIds, numericWid);
  } catch (err) {
    return handleKeywordScopedErr(err);
  }

  if (!resolveGitHubAuth(env, { allowPat: true }).token) return tokenMissingRes();

  let runnableIds = uniqueIds;
  let skippedCount = 0;
  if (!folderRow && !body.force) {
    const linkedRows = await sql`
      SELECT kfi.keyword_id, kf.id AS folder_id, kf.serp_crawl_enabled, kf.metadata
      FROM keyword_folder_items kfi
      JOIN keyword_folders kf ON kf.id = kfi.folder_id
      WHERE kfi.keyword_id = ANY(${uniqueIds}::int[])
        AND kfi.workspace_id = ${numericWid}
        AND kf.workspace_id = ${numericWid};
    `;
    const byKw = new Map();
    for (const r of (Array.isArray(linkedRows) ? linkedRows : [])) {
      const kid = Number(r?.keyword_id);
      if (!Number.isInteger(kid) || kid <= 0) continue;
      if (!byKw.has(kid)) byKw.set(kid, []);
      byKw.get(kid).push(r);
    }
    runnableIds = [];
    let allSkippedDisabled = true;
    for (const kid of uniqueIds) {
      const folders = byKw.get(kid);
      if (!folders || folders.length === 0 || folders.some((f) => f && f.serp_crawl_enabled !== false && !isCampaignFolderMetadataPaused(f.metadata))) {
        runnableIds.push(kid);
      } else {
        skippedCount++;
        if (!folders.every((f) => f && f.serp_crawl_enabled === false)) allSkippedDisabled = false;
      }
    }
    if (runnableIds.length === 0) {
      return jsonResponse({
        success: false,
        error: allSkippedDisabled ? 'CAMPAIGN_SERP_CRAWL_DISABLED' : 'FOLDER_CRAWLING_PAUSED',
        message: allSkippedDisabled
          ? 'SERP crawling is disabled for all campaign folders linked to these keywords.'
          : 'Crawling is paused or fleet ingestion is blocked for all campaign folders linked to these keywords.'
      }, 409);
    }
  }

  const kwRows = await queryKeywordsForFleetDispatch(sql, runnableIds, numericWid);
  const rowById = new Map((Array.isArray(kwRows) ? kwRows : []).map((r) => [Number(r.id), r]));
  const seenKw = new Set();
  const kws = [];
  const dispatchedIds = [];
  let maxTargetPinCount = null;
  for (const kid of runnableIds) {
    const row = rowById.get(kid);
    const term = primStr(row?.keyword).trim();
    if (!term || seenKw.has(term.toLowerCase())) continue;
    seenKw.add(term.toLowerCase());
    kws.push(term);
    dispatchedIds.push(kid);
    const tc = Number(row?.target_pin_count);
    if (Number.isFinite(tc) && tc > 0 && (maxTargetPinCount === null || tc > maxTargetPinCount)) maxTargetPinCount = tc;
  }
  if (kws.length === 0) {
    return jsonResponse({ success: false, error: 'NOT_FOUND', message: 'No matching keywords found in workspace.' }, 404);
  }

  const rawDispatchMax = body.max_serp_pins ?? body.max_pins ?? folderRow?.serp_top_n ?? maxTargetPinCount ?? '';
  const dRes = await dispatchGitHubWorkflow(env, {
    workflowFile: 'keyword-intelligence-velocity.yml',
    allowPat: true,
    timeoutMs: 10000,
    inputs: {
      target_keyword: kws.join(','),
      ...(folderRow ? { folder_id: String(folderRow.id) } : {}),
      workspace_id: String(numericWid),
      crawl_scope: crawlScope,
      max_pins: primStr(rawDispatchMax).trim(),
      enable_serp_harvest: 'true'
    }
  });
  if (!dRes?.ok) {
    return jsonResponse({ success: false, error: dRes?.error || 'DISPATCH_FAILED', message: dRes?.error || 'Failed to dispatch keyword-intelligence-velocity.yml' }, dRes?.status || 502);
  }
  await invalidateKeywordMutationCaches(workspaceId);
  return jsonResponse({
    success: true, accepted: true, queued: true, dispatched: true, execution_mode: 'fleet',
    dispatched_count: kws.length, skipped_count: skippedCount, keyword_ids: dispatchedIds, keywords: kws
  }, 202);
}

export function registerKeywordSyncRoute(app, { invalidateKeywordMutationCaches, handleKeywordScopedErr }) {
  app.post('/api/keywords/sync', async (request, reply) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    if (body && typeof body === 'object' && !Array.isArray(body) && Object.prototype.hasOwnProperty.call(body, 'cookie')) {
      return jsonResponse({ success: false, error: 'CLIENT_COOKIE_FORBIDDEN', message: 'Raw cookies cannot be passed in request payloads. Configure cookies in Workspace Settings.' }, 400);
    }

    if (body.crawl_scope !== undefined && body.crawl_scope !== null && (typeof body.crawl_scope !== 'string' || !body.crawl_scope.trim())) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Invalid crawl_scope.' }, 400);
    }
    const crawlScope = (body.crawl_scope ? body.crawl_scope.trim() : '') || 'all_pins';
    const scopeCheck = validateWorkflowChoiceInputs('keyword-intelligence-velocity.yml', { crawl_scope: crawlScope });
    if (!scopeCheck.ok) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: scopeCheck.message }, 400);

    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const rawFolderId = body.folder_id !== undefined ? body.folder_id : body.folderId;
    let explicitFolderId = null;
    let folderRow = null;
    if (rawFolderId !== undefined && rawFolderId !== null && rawFolderId !== '') {
      explicitFolderId = parseStrictPositiveInt(rawFolderId);
      if (!explicitFolderId) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer folder_id is required' }, 400);
      try {
        folderRow = await assertFolderInWorkspace(sql, explicitFolderId, numericWid);
      } catch (err) {
        return handleKeywordScopedErr(err);
      }
    }

    const folderBlocked = folderPauseErrorRes(folderRow, body.force);
    if (folderBlocked) return folderBlocked;

    const rawExec = body?.execution_mode;
    if (rawExec !== undefined && rawExec !== null && typeof rawExec !== 'string') {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'execution_mode must be a string.' }, 400);
    }
    const execMode = (rawExec || 'fleet').trim().toLowerCase();

    if (Object.prototype.hasOwnProperty.call(body, 'keyword_ids') && body.keyword_ids !== undefined) {
      return handleBatchKeywordIdsSync({
        sql, workspaceId, numericWid, env, body, folderRow, crawlScope, execMode,
        invalidateKeywordMutationCaches, handleKeywordScopedErr
      });
    }

    const rawKeywordId = body.keyword_id !== undefined ? body.keyword_id : body.id;
    let keywordId = null;
    if (rawKeywordId !== undefined && rawKeywordId !== null && rawKeywordId !== '') {
      keywordId = parseStrictPositiveInt(rawKeywordId);
      if (!keywordId) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer keyword_id is required' }, 400);
    }

    const slug = body.slug || body.keyword;
    let resolvedKw = null;
    try {
      if (keywordId) {
        await assertKeywordInWorkspace(sql, keywordId, numericWid);
      } else if (slug) {
        resolvedKw = await resolveKeywordBySlug(sql, slug, false, { workspaceId: numericWid, folderId: explicitFolderId });
        if (!resolvedKw) {
          if (!folderRow) {
            const [defaultFolder] = await sql`SELECT id, serp_crawl_enabled, metadata FROM keyword_folders WHERE workspace_id = ${numericWid} ORDER BY id ASC LIMIT 1;`;
            const defaultBlocked = folderPauseErrorRes(defaultFolder, body.force);
            if (defaultBlocked) return defaultBlocked;
          }
          if (execMode !== 'direct' && !resolveGitHubAuth(env, { allowPat: true }).token) return tokenMissingRes();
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
      if (!resolveGitHubAuth(env, { allowPat: true }).token) return tokenMissingRes();
      if (!resolvedKw) {
        const kwRows = await queryKeywordsForFleetDispatch(sql, [keywordId], numericWid);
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
        return jsonResponse({ success: false, error: dRes?.error || 'DISPATCH_FAILED', message: dRes?.error || 'Failed to dispatch keyword-intelligence-velocity.yml' }, dRes?.status || 502);
      }
      await invalidateKeywordMutationCaches(workspaceId);
      return jsonResponse({
        success: true, accepted: true, queued: true, dispatched: true, execution_mode: 'fleet',
        keyword_id: keywordId, keyword: targetKw
      }, 202);
    }

    const cb = await checkPinterestCircuitBreaker(env);
    if (cb?.active) {
      if (reply && typeof reply.header === 'function') {
        reply.header('Retry-After', String(cb.remaining_seconds));
        reply.header('X-Circuit-Breaker', 'OPEN');
      }
      return jsonResponse({
        success: false, error: 'PINTEREST_RATE_LIMITED',
        message: `Pinterest rate-limit circuit breaker is active. Operations cooling down for ${cb.remaining_seconds}s.`,
        retry_after: cb.remaining_seconds, reason: cb.reason, ...(cb.host ? { host: cb.host } : {})
      }, 429, 0);
    }

    const settingsBundle = await getWorkspaceSettingsBundle(sql, numericWid, { includeCookieEnc: true, env });
    const activeCookie = settingsBundle?.resolvedCookie || null;
    const rawPagesVal = body.max_pages;
    const crawlPages = rawPagesVal !== undefined ? Math.max(1, Math.min(40, ((typeof rawPagesVal === 'number' || typeof rawPagesVal === 'string') && Number(rawPagesVal)) || 2)) : undefined;
    const maxPins = body.max_pins ?? body.max_serp_pins;

    const res = await crawlKeywordSERP(sql, keywordId, {
      cookie: activeCookie?.rawCookie ?? '',
      wsSettings: settingsBundle?.wsSettings || null,
      resolvedCookie: activeCookie,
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
}
