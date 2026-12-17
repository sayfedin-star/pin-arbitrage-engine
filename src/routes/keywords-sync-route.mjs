/**
 * src/routes/keywords-sync-route.mjs
 *
 * Unified `POST /api/keywords/sync` route registration:
 * - Single keyword sync (`keyword_id` / `id` / `slug` / `keyword`) in `fleet` or `direct` mode
 * - Batch `keyword_ids[]` (`1..500`) single-dispatch CSV fleet sync to `keyword-intelligence-velocity.yml`
 */

import { assertKeywordInWorkspace, assertKeywordsInWorkspace } from '../modules/keywords/displaced-and-tombstones.mjs';
import { resolveKeywordBySlug } from '../modules/keywords/settings.mjs';
import { crawlKeywordSERP } from '../modules/keywords/serp-crawler.mjs';
import { generateIntakeBatchId, MAX_INTAKE_KEYWORDS } from '../modules/keywords/intake-helpers.mjs';
import { runModularKeywordIntake } from '../modules/keywords/intake-orchestrator.mjs';
import {
  buildUnknownSlugSyncPayload,
  rollbackIntakeBatchMetadata,
  stampWorkspaceKeywordsIntakeBatch
} from '../modules/keywords/intake-rollback.mjs';
import { isCampaignFolderMetadataPaused } from '../lib/sql-guards.mjs';
import {
  assertFolderInWorkspace,
  getWorkspaceSettings,
  getWorkspaceSettingsBundle
} from '../modules/workspaces/context.mjs';
import { parseStrictPositiveInt } from '../modules/workspaces/entity-lifecycle.mjs';
import { dispatchGitHubWorkflow } from '../http/github-workflow.mjs';
import { verifyGitHubDispatchPreflight } from '../http/github-workflow-preflight.mjs';
import { schedulePostCrawlFanout } from '../modules/fanout/post-crawl-fanout.mjs';
import {
  jsonResponse,
  checkPinterestCircuitBreaker,
  safeWaitUntil
} from '../http/security-and-response.mjs';
import {
  hasOwn,
  primStr,
  rejectForbiddenClientCookie,
  resolveEffectiveWorkspaceId,
  sendRateLimitedResponse
} from './route-helpers.mjs';

const preflightErrorRes = (pf) => jsonResponse({
  success: false,
  error: pf?.code || 'GITHUB_TOKEN_MISSING',
  message: pf?.message || 'Fleet execution mode requires GITHUB_TOKEN or GITHUB_PAT to be configured on the server.'
}, pf?.status || 503);

const dispatchFailureRes = (dRes) => {
  const status = dRes?.missingToken ? 503 : (dRes?.status === 503 ? 503 : 502);
  const code = dRes?.missingToken ? 'GITHUB_TOKEN_MISSING' : 'GITHUB_DISPATCH_FAILED';
  return jsonResponse({ success: false, error: code, message: dRes?.error || 'Failed to dispatch keyword-intelligence-velocity.yml' }, status);
};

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

async function handleBatchKeywordIdsSync({
  sql, workspaceId, numericWid, env, body, folderRow, execMode,
  invalidateKeywordMutationCaches, handleKeywordScopedErr
}) {
  if (!Array.isArray(body.keyword_ids) || body.keyword_ids.length === 0) {
    return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid non-empty array of positive integer keyword_ids is required.' }, 400);
  }
  if (body.keyword_ids.length > MAX_INTAKE_KEYWORDS) {
    return jsonResponse({ success: false, error: 'BAD_REQUEST', message: `Batch keyword sync is limited to at most ${MAX_INTAKE_KEYWORDS} keywords per request.` }, 400);
  }
  const parsedIds = [];
  for (const raw of body.keyword_ids) {
    const pid = parseStrictPositiveInt(raw);
    if (!pid) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer keyword_ids array is required.' }, 400);
    parsedIds.push(pid);
  }
  const uniqueIds = [...new Set(parsedIds)];
  if (uniqueIds.length > MAX_INTAKE_KEYWORDS) {
    return jsonResponse({ success: false, error: 'BAD_REQUEST', message: `Batch keyword sync is limited to at most ${MAX_INTAKE_KEYWORDS} unique keywords per request.` }, 400);
  }
  if (execMode === 'direct') {
    return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Batch keyword_ids sync requires fleet execution_mode.' }, 400);
  }

  try {
    await assertKeywordsInWorkspace(sql, uniqueIds, numericWid);
  } catch (err) {
    return handleKeywordScopedErr(err);
  }

  const pfBatch = verifyGitHubDispatchPreflight(env, { allowPat: true });
  if (!pfBatch.ok) return preflightErrorRes(pfBatch);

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
  if (kws.length === 0) return jsonResponse({ success: false, error: 'NOT_FOUND', message: 'No matching keywords found in workspace.' }, 404);

  const rawDispatchMax = body.max_serp_pins ?? body.max_pins ?? folderRow?.serp_top_n ?? maxTargetPinCount ?? '';
  const intakeBatchId = generateIntakeBatchId(numericWid);
  const sortedDispatchIds = dispatchedIds.slice().sort((a, b) => a - b);
  await stampWorkspaceKeywordsIntakeBatch(sql, {
    workspaceId: numericWid,
    keywordIds: sortedDispatchIds,
    intakeBatchId,
    batchEntry: { created_at: new Date().toISOString(), source: 'keywords_sync_batch', run_expansion: false }
  });
  const dRes = await dispatchGitHubWorkflow(env, {
    workflowFile: 'keyword-intelligence-velocity.yml',
    allowPat: true,
    timeoutMs: 10000,
    inputs: {
      target_keyword: '',
      intake_batch_id: intakeBatchId,
      ...(folderRow ? { folder_id: String(folderRow.id) } : {}),
      workspace_id: String(numericWid),
      max_pins: primStr(rawDispatchMax).trim(),
      enable_serp_harvest: 'true'
    }
  });
  if (!dRes?.ok) {
    await rollbackIntakeBatchMetadata(sql, { workspaceId: numericWid, keywordIds: sortedDispatchIds, intakeBatchId, clearTrackedIntakeKey: false });
    return dispatchFailureRes(dRes);
  }
  await invalidateKeywordMutationCaches(workspaceId);
  return jsonResponse({
    success: true, accepted: true, queued: true, dispatched: true, execution_mode: 'fleet',
    intake_batch_id: intakeBatchId,
    dispatched_count: kws.length, skipped_count: skippedCount, keyword_ids: dispatchedIds, keywords: kws
  }, 202);
}

export function registerKeywordSyncRoute(app, { invalidateKeywordMutationCaches, handleKeywordScopedErr }) {
  app.post('/api/keywords/sync', async (request, reply) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const cookieErr = rejectForbiddenClientCookie(body);
    if (cookieErr) return cookieErr;

    const numericWid = resolveEffectiveWorkspaceId(workspaceId);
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
    let execMode = typeof rawExec === 'string' ? rawExec.trim().toLowerCase() : '';
    if (!execMode) {
      const wsSettings = await getWorkspaceSettings(sql, numericWid);
      execMode = String(wsSettings?.execution_mode || 'fleet').trim().toLowerCase() === 'direct' ? 'direct' : 'fleet';
    }

    if (hasOwn(body, 'keyword_ids') && body.keyword_ids !== undefined) {
      return handleBatchKeywordIdsSync({ sql, workspaceId, numericWid, env, body, folderRow, execMode, invalidateKeywordMutationCaches, handleKeywordScopedErr });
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
          let decodedSlug = String(slug);
          try { decodedSlug = decodeURIComponent(decodedSlug); } catch (_) {}
          const normalizedTerm = decodedSlug.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
          if (normalizedTerm.length < 2) return jsonResponse({ error: 'keyword_id or slug is required' }, 400);
          const { keyword: _k, slug: _s, seed_keyword: _sk, seed_keywords: _sks, keywords: _kws, term: _t, query: _q, ...cleanSyncBody } = body || {};
          const intakeResult = await runModularKeywordIntake(sql, {
            ...cleanSyncBody,
            keywords: [normalizedTerm],
            workspaceId: numericWid,
            folderId: explicitFolderId,
            folder_id: explicitFolderId,
            execution_mode: execMode,
            run_serp: true,
            ...(body.max_serp_pins ?? body.max_pins ? { serp_top_n: body.max_serp_pins ?? body.max_pins } : {}),
            env,
            ctx
          });
          await invalidateKeywordMutationCaches(workspaceId);
          const out = buildUnknownSlugSyncPayload(intakeResult, normalizedTerm, execMode);
          return jsonResponse(out.body, out.status);
        }
        keywordId = Number(resolvedKw.id);
        if (!keywordId) return jsonResponse({ error: 'keyword_id or slug is required' }, 400);
        await assertKeywordInWorkspace(sql, keywordId, numericWid);
      } else {
        return jsonResponse({ error: 'keyword_id or slug is required' }, 400);
      }
    } catch (err) {
      return handleKeywordScopedErr(err, reply);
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
      const pfSingle = verifyGitHubDispatchPreflight(env, { allowPat: true });
      if (!pfSingle.ok) return preflightErrorRes(pfSingle);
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
          intake_batch_id: '',
          ...(folderRow ? { folder_id: String(folderRow.id) } : {}),
          workspace_id: String(numericWid),
          max_pins: primStr(rawDispatchMax).trim(),
          enable_serp_harvest: 'true'
        }
      });
      if (!dRes?.ok) return dispatchFailureRes(dRes);
      await invalidateKeywordMutationCaches(workspaceId);
      return jsonResponse({
        success: true, accepted: true, queued: true, dispatched: true, execution_mode: 'fleet',
        keyword_id: keywordId, keyword: targetKw
      }, 202);
    }

    const cb = await checkPinterestCircuitBreaker(env);
    if (cb?.active) return sendRateLimitedResponse(reply, cb);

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
      skip_top_enrich: body.skip_top_enrich === true,
      authLeaseMode: 'interactive',
      env,
      ctx
    });

    if (res?.success) {
      await invalidateKeywordMutationCaches(workspaceId);
      schedulePostCrawlFanout({
        sql, env, ctx, workspaceId: numericWid,
        folderId: folderRow ? Number(folderRow.id) : null,
        keywordId,
        source: 'keywords_direct_sync',
        scopes: ['keywords', 'folders', 'pulse', 'pins', 'domains', 'creators']
      });
    }

    if (body.dispatch_workflow === true && verifyGitHubDispatchPreflight(env, { allowPat: true }).ok && res?.success) {
      const targetKw = res.keyword || body.target_keyword || body.keyword || resolvedKw?.keyword || '';
      const rawDispatchMax = body.max_serp_pins || body.max_pins || resolvedKw?.target_pin_count || '';
      safeWaitUntil(ctx, () => dispatchGitHubWorkflow(env, {
        workflowFile: 'keyword-intelligence-velocity.yml',
        allowPat: true,
        timeoutMs: 10000,
        inputs: {
          target_keyword: targetKw,
          intake_batch_id: '',
          workspace_id: String(numericWid),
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
      auth_busy_degraded: Boolean(res?.auth_busy_degraded),
      result: {
        ...res,
        success: syncSucceeded,
        status: syncSucceeded ? 'completed' : 'failed',
        auth_busy_degraded: Boolean(res?.auth_busy_degraded),
        crawled_pins: Number(res?.crawled_pins ?? res?.pins_collected ?? 0),
        message: res?.message || (syncSucceeded ? 'Synchronized successfully' : (res?.error || 'SERP synchronization failed'))
      }
    });
  });
}
