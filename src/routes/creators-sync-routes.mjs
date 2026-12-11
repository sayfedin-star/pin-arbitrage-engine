/**
 * src/routes/creators-sync-routes.mjs
 *
 * Native Fastify Route Plugin for Unified Creator Crawl Dispatch & Related-Pins Workflow:
 * - POST /api/creators/dispatch-crawl (all 4 crawl scopes: full_sweep/all_pins, single_board, multi_board/selected_boards, metrics_only/pulse_only, plus discovery & refresh)
 * - POST /api/creators/related-pins/dispatch-workflow
 */

import { normalizeFolderMetadata } from '../modules/keywords/folders-crossover-helpers.mjs';
import { DEFAULT_WORKSPACE_ID } from '../modules/workspaces/context.mjs';
import { normalizePinterestUsername } from '../domain/normalizers.mjs';
import { dispatchGitHubWorkflow, resolveGitHubAuth, validateWorkflowChoiceInputs } from '../http/github-workflow.mjs';
import {
  apiOk,
  apiError,
  jsonResponse
} from '../http/security-and-response.mjs';
import {
  assertFullSweepOrUpgrade,
  normalizeCreatorCrawlMode,
  parseTargetBoardsInput
} from './creators-dispatch-helpers.mjs';
import {
  CLIENT_COOKIE_FORBIDDEN_PAYLOAD,
  hasForbiddenClientCookie,
  invalidateCreatorsCache,
  isFolderPausedForCreators,
  guardDirectModeCircuitBreaker,
  handleDispatchRelatedWorkflow,
  resolveCreatorBatchOrSingleTargets,
  validateOptionalFolderParam
} from './creators-route-helpers.mjs';
import { executeDirectCreatorCrawl } from './creators-direct-crawl.mjs';
import { schedulePostCrawlFanout } from '../modules/fanout/post-crawl-fanout.mjs';

export async function creatorsSyncRoutesPlugin(app) {
  // 1. POST /api/creators/dispatch-crawl (unified creator crawl dispatch across all 4 scopes)
  app.post('/api/creators/dispatch-crawl', async (request, reply) => {
    const { sql, workspaceId, env, ctx, searchParams } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    if (hasForbiddenClientCookie(body)) return jsonResponse(CLIENT_COOKIE_FORBIDDEN_PAYLOAD, 400);

    const folderCheck = await validateOptionalFolderParam(sql, body, searchParams, ['folder_id', 'folderId'], workspaceId);
    if (!folderCheck.ok) return jsonResponse(folderCheck.payload, folderCheck.status);
    if (folderCheck.folderRow && isFolderPausedForCreators(normalizeFolderMetadata(folderCheck.folderRow?.metadata))) {
      return apiError(
        'FOLDER_COMPETITORS_PAUSED',
        'Competitor crawling is paused or fleet ingestion is blocked for this campaign.',
        409
      );
    }

    const targetBoardsInfo = parseTargetBoardsInput(body, searchParams);
    if (!targetBoardsInfo.ok) return jsonResponse(targetBoardsInfo.payload, targetBoardsInfo.status);

    const modeNorm = normalizeCreatorCrawlMode(body, { hasTargetBoards: targetBoardsInfo.hasTargetBoards });
    if (!modeNorm.ok) return jsonResponse(modeNorm.payload, modeNorm.status);
    const dispatchMode = modeNorm.crawlMode;

    const choiceCheck = validateWorkflowChoiceInputs('crawler-pipeline.yml', { crawl_mode: dispatchMode });
    if (!choiceCheck.ok) {
      return apiError(choiceCheck.code || 'BAD_REQUEST', choiceCheck.message, choiceCheck.status || 400);
    }

    if (body.personal_boards_only !== undefined && body.personal_boards_only !== null && typeof body.personal_boards_only !== 'boolean') {
      return apiError('BAD_REQUEST', 'personal_boards_only must be a boolean.', 400);
    }

    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const resolvedTargets = await resolveCreatorBatchOrSingleTargets(sql, body, searchParams, numericWid, {
      allowUsernamesArray: true,
      maxBatchSize: 500,
      missingMessage: 'username, target_account, or competitor_id is required'
    });
    if (!resolvedTargets.ok) return resolvedTargets.response;

    const sweepGateArgs = {
      owned: resolvedTargets.isBatch ? null : resolvedTargets.owned,
      ownedTargets: resolvedTargets.isBatch ? resolvedTargets.ownedTargets : null,
      body,
      workspaceId: numericWid,
      crawlMode: dispatchMode
    };
    const sweepCheck = await assertFullSweepOrUpgrade(sql, { ...sweepGateArgs, dryRun: true });
    if (!sweepCheck.ok) return sweepCheck.response;

    if (body?.execution_mode === 'direct') {
      if (await guardDirectModeCircuitBreaker(env, reply, 'www')) return;
      if (sweepCheck.needsUpgrade) {
        const committed = await assertFullSweepOrUpgrade(sql, { ...sweepGateArgs, dryRun: false });
        if (!committed.ok) return committed.response;
        if (committed.upgraded) {
          await invalidateCreatorsCache(numericWid);
          schedulePostCrawlFanout({
            sql,
            env,
            ctx,
            workspaceId: numericWid,
            folderId: folderCheck.folderId,
            source: 'creators_sweep_upgrade',
            scopes: ['creators', 'watchlist']
          });
        }
      }
      return executeDirectCreatorCrawl({
        sql, env, ctx, reply, body, numericWid, folderId: folderCheck.folderId, dispatchMode, targetBoardsInfo, resolvedTargets
      });
    }

    const rawUsernames = resolvedTargets.isBatch
      ? resolvedTargets.ownedTargets.map((item) => normalizePinterestUsername(item.owned?.username || item.rawId) || String(item.rawId))
      : [normalizePinterestUsername(resolvedTargets.owned?.username || resolvedTargets.singleResolved.target) || String(resolvedTargets.singleResolved.target)];
    const usernames = [...new Set(rawUsernames.filter(Boolean))];
    if (usernames.length > 500) {
      return apiError('BAD_REQUEST', 'Batch creator dispatch is limited to at most 500 unique creators.', 400);
    }

    const { token: ghToken } = resolveGitHubAuth(env, { allowPat: true });
    if (!ghToken) {
      return apiError(
        'GITHUB_TOKEN_MISSING',
        'GITHUB_TOKEN secret is not configured in server environment.',
        503,
        { execution_mode: 'fleet' }
      );
    }

    if (sweepCheck.needsUpgrade) {
      const committed = await assertFullSweepOrUpgrade(sql, { ...sweepGateArgs, dryRun: false });
      if (!committed.ok) return committed.response;
      if (committed.upgraded) await invalidateCreatorsCache(numericWid);
    }

    const isPulseOnly = dispatchMode === 'pulse_only';
    const defaultMaxPages = isPulseOnly ? 1 : (dispatchMode === 'refresh' ? 10 : dispatchMode === 'discovery' ? 3 : 500);
    const rawMaxPages = (typeof body.max_pages === 'number' || typeof body.max_pages === 'string') ? Number(body.max_pages) : NaN;
    const maxPages = isPulseOnly
      ? '1'
      : String(Number.isFinite(rawMaxPages) && rawMaxPages > 0 ? Math.min(Math.floor(rawMaxPages), 500) : defaultMaxPages);
    const personalBoardsOnlyBool = (body.personal_boards_only === undefined || body.personal_boards_only === null)
      ? !targetBoardsInfo.hasTargetBoards
      : body.personal_boards_only;
    const personalOnly = String(personalBoardsOnlyBool);
    const serializedBoards = isPulseOnly ? '' : targetBoardsInfo.serialized;

    const dRes = await dispatchGitHubWorkflow(env, {
      workflowFile: 'crawler-pipeline.yml',
      inputs: {
        target_account: usernames.join(','),
        folder_id: folderCheck.folderId !== null ? String(folderCheck.folderId) : '',
        target_boards: serializedBoards,
        crawl_mode: dispatchMode,
        max_pages: maxPages,
        personal_boards_only: personalOnly,
        workspace_id: String(numericWid)
      },
      allowPat: true
    });
    const results = usernames.map((targetUser) => (
      dRes.ok ? { username: targetUser, ok: true } : { username: targetUser, ok: false, error: dRes.error }
    ));
    const successCount = dRes.ok ? usernames.length : 0;
    if (successCount === 0) {
      return apiError(
        'GITHUB_DISPATCH_FAILED',
        results[0]?.error || 'Failed to dispatch creator crawl to GitHub Actions.',
        502,
        {
          execution_mode: 'fleet',
          dispatched_count: 0,
          total: usernames.length,
          crawl_mode: dispatchMode,
          workspace_id: numericWid,
          results
        }
      );
    }

    const modeLabel = isPulseOnly
      ? 'Lightweight Profile Pulse'
      : targetBoardsInfo.hasTargetBoards
        ? `Targeted Board Sync (${targetBoardsInfo.targets.length} board${targetBoardsInfo.targets.length === 1 ? '' : 's'})`
        : dispatchMode === 'refresh'
          ? 'Winning Pins Refresh'
          : dispatchMode === 'discovery'
            ? `Recent Pins Discovery (${maxPages} pages)`
            : `Full Catalog & Boards (${maxPages} pages)`;

    return apiOk({
      accepted: true,
      queued: true,
      dispatched: true,
      execution_mode: 'fleet',
      workflow: 'crawler-pipeline.yml',
      dispatched_count: successCount,
      total: usernames.length,
      crawl_mode: dispatchMode,
      max_pages: maxPages,
      personal_boards_only: personalBoardsOnlyBool,
      ...(targetBoardsInfo.hasTargetBoards ? { target_boards: targetBoardsInfo.targets } : {}),
      workspace_id: numericWid,
      message: `${modeLabel} dispatched successfully on GitHub Actions for ${successCount} creator(s)!`,
      results
    }, 202, 0);
  });

  // 2. POST /api/creators/related-pins/dispatch-workflow
  app.post('/api/creators/related-pins/dispatch-workflow', handleDispatchRelatedWorkflow);
}
