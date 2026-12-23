/**
 * src/routes/keywords-sync-route.mjs
 *
 * Unified `POST /api/keywords/sync` route registration:
 * - Single keyword sync (`keyword_id` / `id` / `slug` / `keyword`) in `fleet` or `direct` mode
 * - Batch `keyword_ids[]` (`1..500`) single-dispatch CSV fleet sync to `keyword-intelligence-velocity.yml`
 */

import { assertKeywordInWorkspace } from '../modules/keywords/displaced-and-tombstones.mjs';
import { safeDecodeUriParam } from '../domain/keyword-slug.mjs';
import { resolveKeywordBySlug } from '../modules/keywords/settings.mjs';
import { crawlKeywordSERP } from '../modules/keywords/serp-crawler.mjs';
import { resolveEffectiveCapsuleMode } from '../modules/keywords/serp-crawler-shard-ctx.mjs';
import { runModularKeywordIntake } from '../modules/keywords/intake-orchestrator.mjs';
import { buildUnknownSlugSyncPayload } from '../modules/keywords/intake-rollback.mjs';
import { isCampaignFolderMetadataPaused } from '../lib/sql-guards.mjs';
import {
  assertFolderInWorkspace,
  getWorkspaceSettingsBundle,
  resolveEffectiveExecutionMode
} from '../modules/workspaces/context.mjs';
import { parseStrictPositiveInt } from '../modules/workspaces/entity-lifecycle.mjs';
import { invalidateWorkspaceMutation } from '../modules/workspaces/workspace-invalidation.mjs';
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
import {
  dispatchFailureRes,
  folderPauseErrorRes,
  handleBatchKeywordIdsSync,
  preflightErrorRes,
  queryKeywordsForFleetDispatch,
  resolveClampedDirectCrawlPages,
  resolveClampedSerpMaxPins
} from './keywords-sync-helpers.mjs';
import { handleRouteContractError } from './route-contract.mjs';
import { acquireFleetDispatchCooldown } from './fleet-dispatch-cooldown.mjs';
import { applyOvernightCollisionGuard } from '../modules/overnight/overnight-collision-guard.mjs';

export function registerKeywordSyncRoute(app, { invalidateKeywordMutationCaches }) {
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
        return await handleRouteContractError(err, { env, reply, allowedStatuses: [400, 404, 409] });
      }
    }

    const folderBlocked = folderPauseErrorRes(folderRow, body.force);
    if (folderBlocked) return folderBlocked;

    let execMode;
    try {
      execMode = resolveEffectiveExecutionMode({ requestedMode: body?.execution_mode ?? null, env });
    } catch (err) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: err.message }, 400);
    }

    if (hasOwn(body, 'keyword_ids') && body.keyword_ids !== undefined) {
      let batchCooldown = null;
      if (execMode !== 'direct' && Array.isArray(body.keyword_ids) && body.keyword_ids.length > 0 && body.keyword_ids.length <= 500) {
        const parsedBatchIds = body.keyword_ids.map((id) => parseStrictPositiveInt(id));
        if (parsedBatchIds.every((pid) => pid !== null)) {
          const overnightGuard = await applyOvernightCollisionGuard(sql, {
            workflowFile: 'keyword-intelligence-velocity.yml', workspaceId: numericWid,
            isScoped: true, force: body.force === true || body.force === 'true'
          }, reply);
          if (overnightGuard.blocked) return overnightGuard.response;
          const batchScope = `batch:${folderRow ? folderRow.id : 'none'}:${[...new Set(parsedBatchIds)].sort((a, b) => a - b).join(',')}`;
          batchCooldown = acquireFleetDispatchCooldown(app, {
            env, workspaceId: numericWid, workflow: 'keyword-intelligence-velocity.yml', route: 'keywords_sync_batch', scopeKey: batchScope
          });
          if (!batchCooldown.ok) return batchCooldown.send(reply);
        }
      }
      try {
        await handleBatchKeywordIdsSync({ sql, workspaceId, numericWid, env, reply, body, folderRow, execMode, invalidateKeywordMutationCaches });
        if (reply.statusCode === 202) batchCooldown?.commit();
        else batchCooldown?.release();
        return reply;
      } catch (err) {
        batchCooldown?.release();
        throw err;
      }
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
          const hasExplicitKeyword = typeof body.keyword === 'string' && body.keyword.trim().length > 0;
          const dec = safeDecodeUriParam(slug);
          const decodedSlug = dec.ok ? dec.value : String(slug);
          const normalizedTerm = hasExplicitKeyword
            ? body.keyword.replace(/\s+/g, ' ').trim().toLowerCase()
            : decodedSlug.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
          if (normalizedTerm.length < 2) return jsonResponse({ error: 'keyword_id or slug is required' }, 400);
          const { keyword: _k, slug: _s, seed_keyword: _sk, seed_keywords: _sks, keywords: _kws, term: _t, query: _q, ...cleanSyncBody } = body || {};
          const clampedIntakeTopN = resolveClampedSerpMaxPins([body.max_serp_pins]);
          const intakeResult = await runModularKeywordIntake(sql, {
            ...cleanSyncBody,
            keywords: [normalizedTerm],
            workspaceId: numericWid,
            folderId: explicitFolderId,
            folder_id: explicitFolderId,
            execution_mode: execMode,
            run_serp: true,
            ...(clampedIntakeTopN !== null ? { serp_top_n: clampedIntakeTopN } : {}),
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
      return await handleRouteContractError(err, { env, reply, allowedStatuses: [400, 404, 409, 429, 502, 503] });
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
      const targetKw = primStr(resolvedKw?.keyword).trim();
      if (!targetKw) {
        return jsonResponse({ success: false, error: 'NOT_FOUND', message: 'Keyword not found in workspace.' }, 404);
      }
      const overnightGuard = await applyOvernightCollisionGuard(sql, {
        workflowFile: 'keyword-intelligence-velocity.yml', workspaceId: numericWid,
        isScoped: true, force: body.force === true || body.force === 'true'
      }, reply);
      if (overnightGuard.blocked) return overnightGuard.response;
      const cooldown = acquireFleetDispatchCooldown(app, {
        env, workspaceId: numericWid, workflow: 'keyword-intelligence-velocity.yml',
        route: 'keywords_sync_single', scopeKey: `kw:${keywordId}|f:${folderRow ? folderRow.id : 'none'}`
      });
      if (!cooldown.ok) return cooldown.send(reply);
      const clampedDispatchMax = resolveClampedSerpMaxPins([body.max_serp_pins, folderRow?.serp_top_n, resolvedKw?.target_pin_count]);
      let dRes;
      try {
        dRes = await dispatchGitHubWorkflow(env, {
          workflowFile: 'keyword-intelligence-velocity.yml',
          allowPat: true,
          timeoutMs: 10000,
          inputs: {
            target_keyword: targetKw,
            intake_batch_id: '',
            ...(folderRow ? { folder_id: String(folderRow.id) } : {}),
            workspace_id: String(numericWid),
            max_serp_pins: clampedDispatchMax !== null ? String(clampedDispatchMax) : '',
            enable_serp_harvest: 'true'
          }
        });
      } catch (err) {
        cooldown.release();
        throw err;
      }
      if (!dRes?.ok) {
        cooldown.release();
        return dispatchFailureRes(dRes);
      }
      cooldown.commit();
      invalidateWorkspaceMutation(numericWid, {
        keywordId,
        folderId: folderRow ? Number(folderRow.id) : null,
        scopes: ['keywords', 'folders', 'domains', 'creators', 'pins', 'taxonomy', 'pulse', 'newborn']
      });
      return jsonResponse({
        success: true, accepted: true, queued: true, dispatched: true, execution_mode: 'fleet',
        keyword_id: keywordId, keyword: targetKw
      }, 202);
    }

    const cb = await checkPinterestCircuitBreaker(env);
    if (cb?.active) return sendRateLimitedResponse(reply, cb);

    let res;
    try {
      const settingsBundle = await getWorkspaceSettingsBundle(sql, numericWid, { includeCookieEnc: true, env });
      const activeCookie = settingsBundle?.resolvedCookie || null;
      const crawlPages = resolveClampedDirectCrawlPages(body.max_pages);
      const maxSerpPins = resolveClampedSerpMaxPins([body.max_serp_pins]);
      const folderSerpTopN = resolveClampedSerpMaxPins([folderRow?.serp_top_n]);

      res = await crawlKeywordSERP(sql, keywordId, {
        cookie: activeCookie?.rawCookie ?? '',
        wsSettings: settingsBundle?.wsSettings || null,
        resolvedCookie: activeCookie,
        workspaceId: numericWid,
        folderId: folderRow ? Number(folderRow.id) : null,
        folder_serp_top_n: folderSerpTopN,
        folder_pin_graph_rules: folderRow?.pin_graph_rules || {},
        pin_graph_rules: body.pin_graph_rules || {},
        capsule_mode: resolveEffectiveCapsuleMode(body.capsule_mode, settingsBundle?.wsSettings),
        force: Boolean(body.force),
        ...(crawlPages !== undefined ? { crawl_pages: crawlPages } : {}),
        ...(maxSerpPins !== null ? { max_serp_pins: maxSerpPins } : {}),
        skip_top_enrich: body.skip_top_enrich === true,
        authLeaseMode: 'interactive',
        env,
        ctx
      });
    } catch (err) {
      return await handleRouteContractError(err, { env, reply, allowedStatuses: [400, 404, 409, 429, 502, 503] });
    }

    if (res?.success) {
      invalidateWorkspaceMutation(numericWid, {
        keywordId,
        folderId: folderRow ? Number(folderRow.id) : null,
        scopes: ['keywords', 'folders', 'domains', 'creators', 'pins', 'taxonomy', 'pulse', 'newborn']
      });
      schedulePostCrawlFanout({
        sql, env, ctx, workspaceId: numericWid,
        folderId: folderRow ? Number(folderRow.id) : null,
        keywordId,
        source: 'keywords_direct_sync',
        scopes: ['keywords', 'folders', 'pulse', 'pins', 'domains', 'creators']
      });
    }

    if (body.dispatch_workflow === true && verifyGitHubDispatchPreflight(env, { allowPat: true }).ok && res?.success) {
      if (!resolvedKw && !res.keyword) {
        const kwRows = await queryKeywordsForFleetDispatch(sql, [keywordId], numericWid);
        resolvedKw = kwRows?.[0] || null;
      }
      const targetKw = primStr(res.keyword || resolvedKw?.keyword).trim();
      if (targetKw) {
        const clampedPostMax = resolveClampedSerpMaxPins([body.max_serp_pins, folderRow?.serp_top_n, resolvedKw?.target_pin_count]);
        safeWaitUntil(ctx, () => dispatchGitHubWorkflow(env, {
          workflowFile: 'keyword-intelligence-velocity.yml',
          allowPat: true,
          timeoutMs: 10000,
          inputs: {
            target_keyword: targetKw,
            intake_batch_id: '',
            workspace_id: String(numericWid),
            max_serp_pins: clampedPostMax !== null ? String(clampedPostMax) : '',
            enable_serp_harvest: body.enable_serp_harvest !== undefined ? (primStr(body.enable_serp_harvest) || String(Boolean(body.enable_serp_harvest))) : 'false'
          }
        }), 'github_workflow_dispatch');
      }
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
