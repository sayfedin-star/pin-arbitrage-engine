/**
 * src/routes/creators-sync-direct.mjs
 *
 * Extracted Direct-Mode execution & safety caps (`MAX_DIRECT_CREATORS = 10`,
 * `MAX_DIRECT_TARGET_BOARDS = 10`, disconnect `AbortController`) for
 * `POST /api/creators/dispatch-crawl` (`src/routes/creators-sync-routes.mjs`).
 */

import { isTransientPgConnectionError } from '../db/client.mjs';
import { isFatalPgSqlError } from '../db/retry.mjs';
import { isPidgetsHostAlias } from '../lib/pinterest-hosts.mjs';
import { getPinterestCircuitBreaker } from '../lib/circuit-breaker.mjs';
import { syncCompetitorProfile } from '../modules/creators/competitors-crud.mjs';
import { isNonActiveProfileSyncResult } from '../modules/creators/competitors-profile-sync-helpers.mjs';
import { getOrSyncBoardDetail, syncCompetitorBoardPins } from '../modules/creators/boards-service.mjs';
import { quickPulseCreator, runFullSweepCreator } from '../modules/creators/creator-harvest-and-archive.mjs';
import { schedulePostCrawlFanout } from '../modules/fanout/post-crawl-fanout.mjs';
import { normalizePinterestUsername } from '../domain/normalizers.mjs';
import { matchesTargetBoard } from '../domain/board-matcher.mjs';
import {
  apiOk,
  redactSecrets,
  safeWaitUntil,
  tripPinterestCircuitBreaker
} from '../http/security-and-response.mjs';
import { safeNum } from './route-helpers.mjs';
import { handleRouteContractError } from './route-contract.mjs';
import { createDisconnectAbortController } from './route-bounds-helpers.mjs';

export const MAX_DIRECT_CREATORS = 10;
export const MAX_DIRECT_TARGET_BOARDS = 10;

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

export function dedupeDirectCrawlTargets(resolvedTargets) {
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

export async function executeDirectCreatorCrawl({
  sql, env, ctx, request, reply, body, numericWid, folderId = null, dispatchMode, targetBoardsInfo, targets, invalidateCreatorsSyncState
}) {
  const boundedTargets = targets.slice(0, MAX_DIRECT_CREATORS);
  const { controller, cleanup } = createDisconnectAbortController(request, reply);

  try {
    if (dispatchMode === 'pulse_only') {
      try {
        if (boundedTargets.length === 1) {
          const result = await quickPulseCreator(sql, boundedTargets[0].id, '', { workspaceId: numericWid, pulseOnly: true });
          invalidateCreatorsSyncState(numericWid, folderId);
          if (!isNonActiveProfileSyncResult(result)) {
            schedulePostCrawlFanout({ sql, env, ctx, workspaceId: numericWid, folderId, source: 'creators_direct_pulse', scopes: ['creators', 'watchlist', 'pins'] });
          }
          return apiOk({ execution_mode: 'direct', crawl_mode: 'pulse_only', ...result });
        }
        const results = [];
        const batchSkipBoardsMeta = body.sync_boards !== true;
        for (const t of boundedTargets) {
          if (controller.signal.aborted) {
            results.push({ id: t.rawId, username: t.username, ok: false, aborted: true, error: 'CLIENT_DISCONNECTED' });
            continue;
          }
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
        if (results.some((r) => r.ok && !isNonActiveProfileSyncResult(r))) {
          schedulePostCrawlFanout({ sql, env, ctx, workspaceId: numericWid, folderId, source: 'creators_direct_pulse', scopes: ['creators', 'watchlist', 'pins'] });
        }
        return apiOk({ execution_mode: 'direct', crawl_mode: 'pulse_only', results });
      } catch (err) {
        const tripInfo = shouldTripDirectCrawlErrorBreaker(err);
        if (tripInfo.trip && !getPinterestCircuitBreaker(tripInfo.host).isOpen()) {
          const tripSec = Math.max(tripInfo.host === 'pidgets' ? 600 : 1, Number(err?.retryAfterSeconds ?? err?.remainingSeconds ?? err?.retryAfter ?? err?.retry_after) || (tripInfo.host === 'pidgets' ? 600 : 900));
          safeWaitUntil(ctx, () => {
            if (!getPinterestCircuitBreaker(tripInfo.host).isOpen()) {
              return tripPinterestCircuitBreaker(env, `Rate limit in dispatch-crawl pulse: ${err.message}`, tripSec, tripInfo.host);
            }
          }, 'tripPinterestCircuitBreaker');
        }
        return await handleRouteContractError(err, { env, reply, fatalPgErrorCode: 'DIRECT_PULSE_FAILED', fallbackCode: 'DIRECT_PULSE_FAILED' });
      }
    }

    if (targetBoardsInfo.hasTargetBoards) {
      try {
        const primary = boundedTargets[0];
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
          if (!row || boardsToSync.length >= MAX_DIRECT_TARGET_BOARDS) return;
          const key = String(row.board_id || row.name || '').trim().toLowerCase();
          if (!key || seenBoardKeys.has(key)) return;
          seenBoardKeys.add(key);
          boardsToSync.push(row);
        };

        const storedList = Array.isArray(storedRows) ? storedRows : [];
        for (const row of storedList) {
          if (boardsToSync.length >= MAX_DIRECT_TARGET_BOARDS) break;
          if (matchesTargetBoard({ ...row, username: primary.username }, targetBoardsInfo.serialized)) addBoardRow(row);
        }
        for (const boardToken of targetBoardsInfo.targets.slice(0, MAX_DIRECT_TARGET_BOARDS)) {
          if (controller.signal.aborted || boardsToSync.length >= MAX_DIRECT_TARGET_BOARDS) break;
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
          if (controller.signal.aborted) break;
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
              const targetHost = isPidgetsRlHost ? 'pidgets' : rawRlHost;
              const tripSec = Math.max(isPidgetsRlHost ? 600 : 1, Number(pinSyncRes?.retry_after ?? pinSyncRes?.retryAfter) || (isPidgetsRlHost ? 600 : 900));
              if (!getPinterestCircuitBreaker(targetHost).isOpen()) {
                await tripPinterestCircuitBreaker(
                  env,
                  `Rate limit in direct board crawl (@${primary.username}): ${redactSecrets(pinSyncRes?.error || 'HTTP 429/403')}`,
                  tripSec,
                  targetHost
                ).catch(() => {});
              }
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
        let hasActiveSweep = false;
        for (const t of boundedTargets) {
          const sweepRes = await runFullSweepCreator(sql, t.id, sweepOpts);
          if (!isNonActiveProfileSyncResult(sweepRes)) hasActiveSweep = true;
        }
        invalidateCreatorsSyncState(numericWid, folderId);
        if (hasActiveSweep) {
          schedulePostCrawlFanout({ sql, env, ctx, workspaceId: numericWid, folderId, source: 'creators_direct_full_sweep', scopes: ['creators', 'pins', 'domains', 'folders'] });
        }
      } catch (err) {
        const tripInfo = shouldTripDirectCrawlErrorBreaker(err);
        if (tripInfo.trip && !getPinterestCircuitBreaker(tripInfo.host).isOpen()) {
          const tripSec = Math.max(tripInfo.host === 'pidgets' ? 600 : 1, Number(err?.retryAfterSeconds ?? err?.remainingSeconds ?? err?.retryAfter ?? err?.retry_after) || (tripInfo.host === 'pidgets' ? 600 : 900));
          await tripPinterestCircuitBreaker(env, `Rate limit in direct dispatch-crawl: ${err.message}`, tripSec, tripInfo.host).catch(() => {});
        }
      }
    }, 'creatorFullSweep');
    return apiOk({
      accepted: true,
      queued: true,
      execution_mode: 'direct',
      crawl_mode: dispatchMode,
      workspace_id: numericWid,
      target: boundedTargets[0]?.username || '',
      message: 'Creator full sweep queued in background.'
    }, 202, 0);
  } finally {
    cleanup();
  }
}
