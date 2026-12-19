/**
 * src/routes/creators-sync-routes.mjs
 *
 * Native Fastify Route Plugin for Unified Creator Crawl Dispatch (Fleet + Direct mode):
 * - POST /api/creators/dispatch-crawl (all 4 crawl scopes: full_sweep/all_pins, single_board, multi_board/selected_boards, metrics_only/pulse_only, plus discovery & refresh)
 */

import { isTransientPgConnectionError } from '../db/client.mjs';
import { isFatalPgSqlError } from '../db/retry.mjs';
import { syncCompetitorProfile } from '../modules/creators/competitors-crud.mjs';
import { getOrSyncBoardDetail, syncCompetitorBoardPins } from '../modules/creators/boards-service.mjs';
import { quickPulseCreator, runFullSweepCreator } from '../modules/creators/creator-harvest-and-archive.mjs';
import { normalizeFolderMetadata } from '../modules/keywords/folders-crossover-helpers.mjs';
import { schedulePostCrawlFanout } from '../modules/fanout/post-crawl-fanout.mjs';
import { getWorkspaceSettings } from '../modules/workspaces/context.mjs';
import { invalidateWorkspaceMutation } from '../modules/workspaces/workspace-invalidation.mjs';
import { normalizePinterestUsername } from '../domain/normalizers.mjs';
import { matchesTargetBoard } from '../domain/board-matcher.mjs';
import { dispatchGitHubWorkflow, resolveGitHubAuth, validateWorkflowChoiceInputs } from '../http/github-workflow.mjs';
import {
  apiError,
  apiOk,
  guardDirectModeCircuitBreaker,
  jsonResponse,
  redactSecrets,
  safeWaitUntil,
  tripPinterestCircuitBreaker
} from '../http/security-and-response.mjs';
import {
  assertFullSweepOrUpgrade,
  normalizeCreatorCrawlMode,
  parseTargetBoardsInput
} from './creators-dispatch-helpers.mjs';
import {
  isFolderPausedForCreators,
  resolveCreatorBatchOrSingleTargets,
  validateOptionalFolderParam
} from './creators-route-helpers.mjs';
import {
  rejectForbiddenClientCookie,
  resolveEffectiveWorkspaceId,
  safeNum
} from './route-helpers.mjs';
import { handleRouteContractError } from './route-contract.mjs';

const CREATOR_MUTATION_SCOPES = Object.freeze(['creators', 'domains', 'folders', 'pins', 'pulse', 'search', 'watchlist']);
const invalidateCreatorsSyncState = (wid, folderId = null) => invalidateWorkspaceMutation(wid, {
  ...(folderId ? { folderId } : {}),
  scopes: CREATOR_MUTATION_SCOPES,
  edgePrefixes: ['pinarchive', 'domains:leaderboard', 'domains:dossier', 'search:autocomplete']
});

function isPidgetsHostAlias(host) {
  const norm = String(host || '').trim().toLowerCase();
  return norm === 'pidgets' || norm === 'widgets' || norm === 'widgets.pinterest.com';
}

function shouldTripDirectCrawlErrorBreaker(err) {
  const status = Number(err?.status);
  const msg = String(err?.message || '');
  const isRateLimit = status === 429 || err?.rate_limited === true || msg.includes('429');
  const isForbidden = status === 403 || msg.includes('403');
  if (!isRateLimit && !isForbidden) return { trip: false, host: 'www' };
  const rawHost = String(err?.host || 'www').trim().toLowerCase() || 'www';
  if (isPidgetsHostAlias(rawHost)) return { trip: isRateLimit, host: 'pidgets' };
  return { trip: true, host: rawHost };
}

function dedupeDirectCrawlTargets(resolvedTargets) {
  const rawTargets = resolvedTargets.isBatch
    ? resolvedTargets.ownedTargets.map((item) => ({
      id: item.owned?.id || item.rawId,
      rawId: item.rawId,
      username: normalizePinterestUsername(item.owned?.username || item.rawId) || String(item.rawId),
      hasFullSweep: item.owned?.hasFullSweep === true
    }))
    : [{
      id: resolvedTargets.owned?.id || resolvedTargets.singleResolved.target,
      rawId: resolvedTargets.singleResolved.target,
      username: normalizePinterestUsername(resolvedTargets.owned?.username || resolvedTargets.singleResolved.target) || String(resolvedTargets.singleResolved.target),
      hasFullSweep: resolvedTargets.owned?.hasFullSweep === true
    }];
  const seen = new Set();
  return rawTargets.filter((t) => {
    const key = normalizePinterestUsername(t.username) || String(t.id);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function executeDirectCreatorCrawl({
  sql, env, ctx, reply, body, numericWid, folderId = null, dispatchMode, targetBoardsInfo, resolvedTargets
}) {
  const targets = dedupeDirectCrawlTargets(resolvedTargets);

  if (dispatchMode === 'pulse_only') {
    try {
      if (targets.length === 1) {
        const result = await quickPulseCreator(sql, targets[0].id, '', { workspaceId: numericWid, pulseOnly: true });
        invalidateCreatorsSyncState(numericWid, folderId);
        schedulePostCrawlFanout({ sql, env, ctx, workspaceId: numericWid, folderId, source: 'creators_direct_pulse', scopes: ['creators', 'watchlist', 'pins'] });
        return apiOk({ execution_mode: 'direct', crawl_mode: 'pulse_only', ...result });
      }
      const results = [];
      const batchSkipBoardsMeta = body.sync_boards !== true;
      for (const t of targets) {
        try {
          const r = await quickPulseCreator(sql, t.id, '', {
            workspaceId: numericWid,
            pulseOnly: true,
            syncCompetitorProfileFn: (s, u, c, o) => syncCompetitorProfile(s, u, c, { ...o, skipBoardsMetadata: batchSkipBoardsMeta })
          });
          results.push({ id: t.rawId, username: t.username, ok: true, ...r });
        } catch (itemErr) {
          if (isTransientPgConnectionError(itemErr) || isFatalPgSqlError(itemErr)) throw itemErr;
          results.push({ id: t.rawId, username: t.username, ok: false, error: redactSecrets(itemErr?.message || String(itemErr)) });
        }
      }
      invalidateCreatorsSyncState(numericWid, folderId);
      if (results.some((r) => r.ok)) {
        schedulePostCrawlFanout({ sql, env, ctx, workspaceId: numericWid, folderId, source: 'creators_direct_pulse', scopes: ['creators', 'watchlist', 'pins'] });
      }
      return apiOk({ execution_mode: 'direct', crawl_mode: 'pulse_only', results });
    } catch (err) {
      const tripInfo = shouldTripDirectCrawlErrorBreaker(err);
      if (tripInfo.trip) {
        safeWaitUntil(ctx, () => tripPinterestCircuitBreaker(env, `Rate limit in dispatch-crawl pulse: ${err.message}`, 900, tripInfo.host), 'tripPinterestCircuitBreaker');
      }
      return await handleRouteContractError(err, { env, reply, fatalPgErrorCode: 'DIRECT_PULSE_FAILED', fallbackCode: 'DIRECT_PULSE_FAILED' });
    }
  }

  if (targetBoardsInfo.hasTargetBoards) {
    try {
      const primary = targets[0];
      const numericPrimaryId = Number.isInteger(Number(primary.id)) && Number(primary.id) > 0 ? Number(primary.id) : null;
      const storedRows = numericPrimaryId
        ? await sql`
            SELECT board_id, name, url, pin_count, follower_count, metadata
            FROM competitor_boards
            WHERE competitor_id = ${numericPrimaryId}
            ORDER BY (CASE WHEN board_id NOT LIKE 'cb-%' THEN 0 ELSE 1 END) ASC, pin_count DESC NULLS LAST;
          `
        : [];
      const boardsToSync = [];
      const seenBoardKeys = new Set();
      const addBoardRow = (row) => {
        if (!row) return;
        const key = String(row.board_id || row.name || '').trim().toLowerCase();
        if (!key || seenBoardKeys.has(key)) return;
        seenBoardKeys.add(key);
        boardsToSync.push(row);
      };

      const storedList = Array.isArray(storedRows) ? storedRows : [];
      for (const row of storedList) {
        if (matchesTargetBoard({ ...row, username: primary.username }, targetBoardsInfo.serialized)) addBoardRow(row);
      }
      for (const boardToken of targetBoardsInfo.targets) {
        if (storedList.some((row) => matchesTargetBoard({ ...row, username: primary.username }, [boardToken]))) continue;
        const boardData = await getOrSyncBoardDetail(sql, primary.username, boardToken, {
          forceRefresh: true,
          allowScrape: true,
          readOnly: false,
          cookie: '',
          workspaceId: numericWid,
          hasFullSweep: true
        });
        if (boardData && (boardData.board_id || boardData.name)) addBoardRow(boardData);
      }

      const maxBoardPages = Math.max(1, Math.min(safeNum(body.max_pages_per_board ?? body.max_pages, 10), 50));
      const syncedBoards = [];
      let totalPinsIngested = 0;
      let rateLimited = false;
      for (const boardRow of boardsToSync) {
        const pinSyncRes = await syncCompetitorBoardPins(sql, primary.id, primary.username, boardRow, {
          mode: 'daily',
          maxPages: maxBoardPages,
          env
        });
        const fetchedCount = Number(pinSyncRes?.total_fetched ?? pinSyncRes?.crawled ?? 0);
        totalPinsIngested += fetchedCount;
        syncedBoards.push({
          board_id: boardRow.board_id || pinSyncRes?.board_id || null,
          name: boardRow.name || pinSyncRes?.board_name || null,
          url: boardRow.url || null,
          ok: Boolean(pinSyncRes?.ok),
          pins_ingested: fetchedCount,
          pages_crawled: Number(pinSyncRes?.pages_crawled || 0),
          ...(pinSyncRes?.board_stats ? { stats: pinSyncRes.board_stats } : {}),
          ...(pinSyncRes?.stopped_reason ? { stopped_reason: pinSyncRes.stopped_reason } : {})
        });
        if (pinSyncRes?.rate_limited || pinSyncRes?.stopped_reason === 'rate_limited') {
          const rawRlHost = pinSyncRes?.rate_limited_host || 'www';
          const isPidgetsRlHost = isPidgetsHostAlias(rawRlHost);
          if (!(isPidgetsRlHost && Number(pinSyncRes?.status) === 403)) {
            rateLimited = true;
            await tripPinterestCircuitBreaker(
              env,
              `Rate limit in direct board crawl (@${primary.username}): ${redactSecrets(pinSyncRes?.error || 'HTTP 429/403')}`,
              900,
              isPidgetsRlHost ? 'pidgets' : rawRlHost
            ).catch(() => {});
            break;
          }
        }
      }

      invalidateCreatorsSyncState(numericWid, folderId);
      schedulePostCrawlFanout({ sql, env, ctx, workspaceId: numericWid, folderId, source: 'creators_direct_boards', scopes: ['creators', 'pins', 'domains'] });
      return apiOk({
        execution_mode: 'direct', crawl_mode: dispatchMode, boards_crawled: syncedBoards.filter((b) => b.ok).length,
        total_pins_ingested: totalPinsIngested, rate_limited: rateLimited, board: syncedBoards[0] || null, boards: syncedBoards
      }, 200, 0);
    } catch (err) {
      return await handleRouteContractError(err, { env, reply, fatalPgErrorCode: 'BOARD_SYNC_FAILED', fallbackCode: 'BOARD_SYNC_FAILED' });
    }
  }

  const sweepOpts = {
    workspaceId: numericWid,
    env,
    incrementalDays: Math.max(1, Math.min(safeNum(body.incremental_days, 7), 90)),
    maxBoards: Math.max(1, Math.min(safeNum(body.max_boards, 25), 100)),
    maxPagesPerBoard: Math.max(1, Math.min(safeNum(body.max_pages_per_board, 10), 50)),
    maxPages: Math.max(1, Math.min(safeNum(body.max_pages, 40), 200)),
    maxDurationMs: Math.max(10_000, Math.min(safeNum(body.max_duration_ms, 90_000), 180_000))
  };
  safeWaitUntil(ctx, async () => {
    try {
      for (const t of targets) await runFullSweepCreator(sql, t.id, sweepOpts);
      invalidateCreatorsSyncState(numericWid, folderId);
      schedulePostCrawlFanout({ sql, env, ctx, workspaceId: numericWid, folderId, source: 'creators_direct_full_sweep', scopes: ['creators', 'pins', 'domains', 'folders'] });
    } catch (err) {
      const tripInfo = shouldTripDirectCrawlErrorBreaker(err);
      if (tripInfo.trip) {
        await tripPinterestCircuitBreaker(env, `Rate limit in direct dispatch-crawl: ${err.message}`, 900, tripInfo.host).catch(() => {});
      }
    }
  }, 'creatorFullSweep');
  return apiOk({
    accepted: true,
    queued: true,
    execution_mode: 'direct',
    crawl_mode: dispatchMode,
    workspace_id: numericWid,
    target: targets[0]?.username || '',
    message: 'Creator full sweep queued in background.'
  }, 202, 0);
}

export async function creatorsSyncRoutesPlugin(app) {
  // 1. POST /api/creators/dispatch-crawl (unified creator crawl dispatch across all 4 scopes)
  app.post('/api/creators/dispatch-crawl', async (request, reply) => {
    const { sql, workspaceId, env, ctx, searchParams } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const cookieErr = rejectForbiddenClientCookie(body, {
      allowEmpty: true,
      message: 'Client-supplied cookies are rejected; workspace cookies are resolved server-side.'
    });
    if (cookieErr) return cookieErr;

    const folderCheck = await validateOptionalFolderParam(sql, body, searchParams, ['folder_id', 'folderId'], workspaceId);
    if (!folderCheck.ok) return jsonResponse(folderCheck.payload, folderCheck.status);
    if (folderCheck.folderRow && isFolderPausedForCreators(normalizeFolderMetadata(folderCheck.folderRow?.metadata))) {
      return apiError('FOLDER_COMPETITORS_PAUSED', 'Competitor crawling is paused or fleet ingestion is blocked for this campaign.', 409);
    }

    const targetBoardsInfo = parseTargetBoardsInput(body, searchParams);
    if (!targetBoardsInfo.ok) return jsonResponse(targetBoardsInfo.payload, targetBoardsInfo.status);
    const modeNorm = normalizeCreatorCrawlMode(body, { hasTargetBoards: targetBoardsInfo.hasTargetBoards });
    if (!modeNorm.ok) return jsonResponse(modeNorm.payload, modeNorm.status);
    const dispatchMode = modeNorm.crawlMode;

    const choiceCheck = validateWorkflowChoiceInputs('crawler-pipeline.yml', { crawl_mode: dispatchMode });
    if (!choiceCheck.ok) return apiError(choiceCheck.code || 'BAD_REQUEST', choiceCheck.message, choiceCheck.status || 400);
    if (body.personal_boards_only !== undefined && body.personal_boards_only !== null && typeof body.personal_boards_only !== 'boolean') {
      return apiError('BAD_REQUEST', 'personal_boards_only must be a boolean.', 400);
    }

    const numericWid = resolveEffectiveWorkspaceId(workspaceId);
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

    const rawExec = body?.execution_mode;
    if (rawExec !== undefined && rawExec !== null && typeof rawExec !== 'string') return apiError('BAD_REQUEST', 'execution_mode must be a string.', 400);
    const explicitExec = typeof rawExec === 'string' ? rawExec.trim().toLowerCase() : '';
    if (explicitExec && explicitExec !== 'fleet' && explicitExec !== 'direct') return apiError('BAD_REQUEST', `Invalid execution_mode "${rawExec}". Expected fleet or direct.`, 400);
    const wsSettings = explicitExec ? null : await getWorkspaceSettings(sql, numericWid);
    const effectiveExecMode = explicitExec || (String(wsSettings?.execution_mode || 'fleet').trim().toLowerCase() === 'direct' ? 'direct' : 'fleet');

    if (effectiveExecMode === 'direct') {
      if (await guardDirectModeCircuitBreaker(env, reply, 'www')) return;
      if (sweepCheck.needsUpgrade) {
        const committed = await assertFullSweepOrUpgrade(sql, { ...sweepGateArgs, dryRun: false });
        if (!committed.ok) return committed.response;
        if (committed.upgraded) {
          invalidateCreatorsSyncState(numericWid, folderCheck.folderId);
          schedulePostCrawlFanout({ sql, env, ctx, workspaceId: numericWid, folderId: folderCheck.folderId, source: 'creators_sweep_upgrade', scopes: ['creators', 'watchlist'] });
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
    if (usernames.length > 500) return apiError('BAD_REQUEST', 'Batch creator dispatch is limited to at most 500 unique creators.', 400);

    const { token: ghToken } = resolveGitHubAuth(env, { allowPat: true });
    if (!ghToken) {
      return apiError('GITHUB_TOKEN_MISSING', 'GITHUB_TOKEN secret is not configured in server environment.', 503, { execution_mode: 'fleet' });
    }
    if (sweepCheck.needsUpgrade) {
      const committed = await assertFullSweepOrUpgrade(sql, { ...sweepGateArgs, dryRun: false });
      if (!committed.ok) return committed.response;
      if (committed.upgraded) invalidateCreatorsSyncState(numericWid, folderCheck.folderId);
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

    const dRes = await dispatchGitHubWorkflow(env, {
      workflowFile: 'crawler-pipeline.yml',
      inputs: {
        target_account: usernames.join(','),
        folder_id: folderCheck.folderId !== null ? String(folderCheck.folderId) : '',
        target_boards: isPulseOnly ? '' : targetBoardsInfo.serialized,
        crawl_mode: dispatchMode,
        max_pages: maxPages,
        personal_boards_only: String(personalBoardsOnlyBool),
        workspace_id: String(numericWid)
      },
      allowPat: true
    });
    const results = usernames.map((targetUser) => (dRes.ok ? { username: targetUser, ok: true } : { username: targetUser, ok: false, error: dRes.error }));
    const successCount = dRes.ok ? usernames.length : 0;
    if (successCount === 0) {
      return apiError('GITHUB_DISPATCH_FAILED', results[0]?.error || 'Failed to dispatch creator crawl to GitHub Actions.', 502, {
        execution_mode: 'fleet',
        dispatched_count: 0,
        total: usernames.length,
        crawl_mode: dispatchMode,
        workspace_id: numericWid,
        results
      });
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
}
