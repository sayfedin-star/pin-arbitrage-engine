/**
 * src/routes/creators-direct-crawl.mjs
 *
 * Direct-mode creator crawl execution (pulse_only, targeted boards sync,
 * and background full sweep) extracted from `creators-sync-routes.mjs`.
 */

import { isTransientPgConnectionError } from '../db/client.mjs';
import { isFatalPgSqlError } from '../db/retry.mjs';
import { syncCompetitorProfile } from '../modules/creators/competitors-crud.mjs';
import { getOrSyncBoardDetail, syncCompetitorBoardPins } from '../modules/creators/boards-service.mjs';
import { quickPulseCreator, runFullSweepCreator } from '../modules/creators/creator-analytics.mjs';
import { normalizePinterestUsername } from '../domain/normalizers.mjs';
import { matchesTargetBoard } from '../domain/board-matcher.mjs';
import {
  apiOk,
  apiError,
  redactSecrets,
  safeWaitUntil,
  tripPinterestCircuitBreaker
} from '../http/security-and-response.mjs';
import {
  resolveWorkspaceCookieForCreators,
  invalidateCreatorsCache,
  guardDirectModeCircuitBreaker
} from './creators-route-helpers.mjs';
import { schedulePostCrawlFanout } from '../modules/fanout/post-crawl-fanout.mjs';

const safeOptNum = (v, fb) => ((typeof v === 'number' || typeof v === 'string') && v !== '' && Number.isFinite(Number(v)) ? Number(v) : fb);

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
  if (isPidgetsHostAlias(rawHost)) {
    return { trip: isRateLimit, host: 'pidgets' };
  }
  return { trip: true, host: rawHost };
}

export async function executeDirectCreatorCrawl({
  sql, env, ctx, reply, body, numericWid, folderId = null, dispatchMode, targetBoardsInfo, resolvedTargets
}) {
  if (await guardDirectModeCircuitBreaker(env, reply, 'www')) return;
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
  const seenTargetKeys = new Set();
  const targets = [];
  for (const t of rawTargets) {
    const key = normalizePinterestUsername(t.username) || String(t.id);
    if (!key || seenTargetKeys.has(key)) continue;
    seenTargetKeys.add(key);
    targets.push(t);
  }

  if (dispatchMode === 'pulse_only') {
    const cookie = await resolveWorkspaceCookieForCreators(sql, numericWid, env);
    try {
      if (targets.length === 1) {
        const result = await quickPulseCreator(sql, targets[0].id, cookie, { workspaceId: numericWid, pulseOnly: true });
        await invalidateCreatorsCache(numericWid);
        schedulePostCrawlFanout({ sql, env, ctx, workspaceId: numericWid, folderId, source: 'creators_direct_pulse', scopes: ['creators', 'watchlist', 'pins'] });
        return apiOk({ execution_mode: 'direct', crawl_mode: 'pulse_only', ...result });
      }
      const results = [];
      const batchSkipBoardsMeta = body.sync_boards !== true;
      for (const t of targets) {
        try {
          const r = await quickPulseCreator(sql, t.id, cookie, {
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
      await invalidateCreatorsCache(numericWid);
      if (results.some((r) => r.ok)) {
        schedulePostCrawlFanout({ sql, env, ctx, workspaceId: numericWid, folderId, source: 'creators_direct_pulse', scopes: ['creators', 'watchlist', 'pins'] });
      }
      return apiOk({ execution_mode: 'direct', crawl_mode: 'pulse_only', results });
    } catch (err) {
      if (isTransientPgConnectionError(err)) throw err;
      const tripInfo = shouldTripDirectCrawlErrorBreaker(err);
      if (tripInfo.trip) {
        safeWaitUntil(ctx, () => tripPinterestCircuitBreaker(env, `Rate limit in dispatch-crawl pulse: ${err.message}`, 900, tripInfo.host), 'tripPinterestCircuitBreaker');
      }
      return apiError('DIRECT_PULSE_FAILED', redactSecrets(err?.message || String(err)), 500);
    }
  }

  if (targetBoardsInfo.hasTargetBoards) {
    const wsCookie = await resolveWorkspaceCookieForCreators(sql, numericWid, env);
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
        if (matchesTargetBoard({ ...row, username: primary.username }, targetBoardsInfo.serialized)) {
          addBoardRow(row);
        }
      }

      for (const boardToken of targetBoardsInfo.targets) {
        const alreadyMatched = storedList.some((row) => matchesTargetBoard({ ...row, username: primary.username }, [boardToken]));
        if (alreadyMatched) continue;
        const boardData = await getOrSyncBoardDetail(sql, primary.username, boardToken, {
          forceRefresh: true,
          allowScrape: true,
          readOnly: false,
          cookie: wsCookie,
          workspaceId: numericWid,
          hasFullSweep: true
        });
        if (boardData && (boardData.board_id || boardData.name)) {
          addBoardRow(boardData);
        }
      }

      const maxBoardPages = Math.max(1, Math.min(safeOptNum(body.max_pages_per_board ?? body.max_pages, 10), 50));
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
          const isPidgetsIsolated403 = isPidgetsRlHost && Number(pinSyncRes?.status) === 403;
          if (!isPidgetsIsolated403) {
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

      await invalidateCreatorsCache(numericWid);
      schedulePostCrawlFanout({ sql, env, ctx, workspaceId: numericWid, folderId, source: 'creators_direct_boards', scopes: ['creators', 'pins', 'domains'] });
      return apiOk({
        execution_mode: 'direct',
        crawl_mode: dispatchMode,
        boards_crawled: syncedBoards.filter((b) => b.ok).length,
        total_pins_ingested: totalPinsIngested,
        rate_limited: rateLimited,
        board: syncedBoards[0] || null,
        boards: syncedBoards
      }, 200, 0);
    } catch (err) {
      if (isTransientPgConnectionError(err)) throw err;
      return apiError('BOARD_SYNC_FAILED', redactSecrets(err?.message || String(err)), 500);
    }
  }

  const sweepOpts = {
    workspaceId: numericWid,
    env,
    incrementalDays: Math.max(1, Math.min(safeOptNum(body.incremental_days, 7), 90)),
    maxBoards: Math.max(1, Math.min(safeOptNum(body.max_boards, 25), 100)),
    maxPagesPerBoard: Math.max(1, Math.min(safeOptNum(body.max_pages_per_board, 10), 50)),
    maxPages: Math.max(1, Math.min(safeOptNum(body.max_pages, 40), 200)),
    maxDurationMs: Math.max(10_000, Math.min(safeOptNum(body.max_duration_ms, 90_000), 180_000))
  };
  safeWaitUntil(ctx, async () => {
    try {
      for (const t of targets) {
        await runFullSweepCreator(sql, t.id, sweepOpts);
      }
      await invalidateCreatorsCache(numericWid);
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
