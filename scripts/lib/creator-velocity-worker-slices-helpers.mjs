/**
 * scripts/lib/creator-velocity-worker-slices-helpers.mjs
 *
 * Extracted Phase-2 tracked-pin hydration and single/sharded board crawl passes
 * for `scripts/lib/creator-velocity-worker-slices.mjs` (`<= 418 NL`, 0 SCCs).
 * Uses `runSettledFatalSafe` and rethrows fatal PostgreSQL SQLSTATE errors (`22*`/`23*`/`42*`).
 */

import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { normalizePinterestUsername } from '../../src/domain/normalizers.mjs';
import { matchesTargetBoard } from '../../src/domain/board-matcher.mjs';
import { creatorNotRemoved404Sql } from '../../src/modules/fanout/creator-metrics-due-sql.mjs';
import { creatorNotPersonalStatusSql } from '../../src/modules/workspaces/entity-status-sql.mjs';
import { Semaphore } from '../../src/utils.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import {
  shardModSql,
  trackedCreatorPinWatchlistGuardSql
} from '../../src/lib/sql-guards.mjs';
import { redactText } from '../../src/lib/ci-redaction.mjs';
import { runSettledFatalSafe } from './fleet-runner.mjs';
import {
  PHASE2_PIDGETS_DEDUP_MINUTES,
  syncPinsToMasterCatalog
} from './creator-velocity-context.mjs';
import { buildCreatorPhase2FreshnessClause } from './creator-velocity-velocity.mjs';
import {
  prehydrateCreatorCatalogWithPidgets,
  processCreatorCatalogPin
} from './creator-velocity-pin-refresh.mjs';

export async function runMultiAccountBatchPhase2Slice(dbSql, batchIds, cfg, { signal = null, deadlineMs = null } = {}) {
  if (!Array.isArray(batchIds) || batchIds.length === 0 || signal?.aborted) return 0;
  const workerIndex = Number.isInteger(Number(cfg?.workerIndex)) && Number(cfg.workerIndex) >= 0 ? Number(cfg.workerIndex) : 0;
  const workerTotal = Number.isInteger(Number(cfg?.workerTotal)) && Number(cfg.workerTotal) >= 1 ? Number(cfg.workerTotal) : 1;
  const cleanWid = Number.isInteger(Number(cfg?.workspaceIdInput)) && Number(cfg.workspaceIdInput) > 0 ? Number(cfg.workspaceIdInput) : null;
  const parsedMax = cfg?.phase2MaxPins !== null && cfg?.phase2MaxPins !== undefined && cfg?.phase2MaxPins !== '' ? Number(cfg.phase2MaxPins) : NaN;
  const maxTotalPins = Number.isFinite(parsedMax) && parsedMax > 0 ? Math.floor(parsedMax) : Infinity;
  const effBatchSize = 1000;
  const freshnessClause = buildCreatorPhase2FreshnessClause(dbSql, {
    pidgetsDedupMinutes: PHASE2_PIDGETS_DEDUP_MINUTES,
    deepFreshnessHours: Number(cfg?.phase2FreshHours) || 18
  });

  let totalProcessed = 0;
  let refreshedCount = 0;
  let deepUsed = 0;
  const seenPinIds = new Set();
  const maxDeep = Number.isFinite(Number(cfg?.phase2MaxDeepFallback)) ? Math.max(0, Number(cfg.phase2MaxDeepFallback)) : 100;
  const tryConsumeDeepFallbackFn = () => {
    if (deepUsed >= maxDeep) return false;
    deepUsed += 1;
    return true;
  };

  while (!signal?.aborted && totalProcessed < maxTotalPins) {
    if (deadlineMs && Date.now() >= deadlineMs) break;
    const remaining = Number.isFinite(maxTotalPins) ? Math.max(1, maxTotalPins - totalProcessed) : effBatchSize;
    const batchLim = Math.min(effBatchSize, remaining);
    const excludeArr = seenPinIds.size > 0 ? Array.from(seenPinIds) : [];
    const excludeClause = excludeArr.length > 0 ? dbSql`AND NOT (wctp.pin_id = ANY(${excludeArr}::text[]))` : dbSql``;

    const rows = await dbSql`
      WITH candidate_tracked AS (
        SELECT DISTINCT ON (wctp.pin_id)
          wctp.pin_id, wctp.competitor_id, wctp.workspace_id, cp.username AS account_username,
          p.board_name, p.board_id, p.save_count AS saves, p.repin_count AS repins,
          p.comment_count AS comments, p.share_count, p.daily_save_velocity AS velocity,
          p.updated_at AS last_updated_at, p.created_at_pinterest, p.last_scraped_at,
          p.visual_annotations, p.image_signature, p.is_hydrated, p.creation_method,
          p.is_repin, p.root_pin_id, p.root_age_verified, p.metadata AS ump_metadata
        FROM public.workspace_creator_tracked_pins wctp
        INNER JOIN public.competitor_profiles cp ON cp.id = wctp.competitor_id
        INNER JOIN public.universal_master_pins p ON p.pin_id = wctp.pin_id
        WHERE wctp.is_active = TRUE
          AND wctp.competitor_id = ANY(${batchIds}::int[])
          AND ${creatorNotRemoved404Sql(dbSql, 'cp')}
          AND ${creatorNotPersonalStatusSql(dbSql, 'cp')}
          AND ${shardModSql(dbSql, 'wctp.pin_id', workerIndex, workerTotal)}
          AND (${cleanWid}::int IS NULL OR wctp.workspace_id = ${cleanWid})
          AND ${trackedCreatorPinWatchlistGuardSql(dbSql, { wctpAlias: 'wctp', cpAlias: 'cp' })}
          AND ${freshnessClause}
          ${excludeClause}
        ORDER BY wctp.pin_id ASC, wctp.enrolled_at DESC
      )
      SELECT * FROM candidate_tracked
      ORDER BY last_scraped_at ASC NULLS FIRST, saves DESC NULLS LAST
      LIMIT ${batchLim};
    `;
    const slice = Array.isArray(rows) ? rows : [];
    if (slice.length === 0 || signal?.aborted) break;

    const prevSeenSize = seenPinIds.size;
    const uniqueSlice = [];
    for (const r of slice) {
      const pid = String(r?.pin_id || '').trim();
      if (!pid || seenPinIds.has(pid)) continue;
      seenPinIds.add(pid);
      uniqueSlice.push(r);
    }
    if (uniqueSlice.length === 0 && seenPinIds.size === prevSeenSize) break;
    totalProcessed += uniqueSlice.length;

    const refreshedPins = [];
    const masterPinsToSync = [];
    const pidgetsMap = await prehydrateCreatorCatalogWithPidgets(uniqueSlice, {
      useFreshnessGate: true, useUmpFields: false, includeAllValidPins: true, signal
    });
    const sem = new Semaphore(8);
    await runSettledFatalSafe(uniqueSlice.map((p) => sem.run(async () => {
      if (signal?.aborted || (deadlineMs && Date.now() >= deadlineMs)) return;
      const res = await processCreatorCatalogPin(
        p,
        { useFreshnessGate: true, useUmpFields: false, tryConsumeDeepFallbackFn },
        { refreshedPins, masterPinsToSync, pidgetsMap }
      );
      if (res?.refreshed) refreshedCount += 1;
    })));
    if (refreshedPins.length > 0 && masterPinsToSync.length > 0) {
      await syncPinsToMasterCatalog(dbSql, masterPinsToSync);
    }
    if (slice.length < batchLim || (deadlineMs && Date.now() >= deadlineMs)) break;
  }
  return refreshedCount;
}

export async function crawlSingleCreatorBoardsPass({
  dbSql, targetId, targetAccount, personalBoardsOnly, hasTargetBoards,
  targetBoardTokens, maxBoards, targetPages, workspaceIdInput, signal, env,
  syncCompetitorBoardPinsFn, errors
}) {
  let boardsCrawled = 0;
  let hadRateLimitOrFatal = false;
  try {
    const boards = await dbSql`SELECT board_id, name, url, metadata FROM competitor_boards WHERE competitor_id = ${targetId} ORDER BY pin_count DESC NULLS LAST, board_id ASC;`;
    let filtered = Array.isArray(boards) ? boards : [];
    if (personalBoardsOnly) filtered = filtered.filter((b) => !b.metadata?.is_group_board && !b.metadata?.is_collaborative);
    if (hasTargetBoards) filtered = filtered.filter((b) => matchesTargetBoard({ ...b, username: b?.username || targetAccount }, targetBoardTokens));
    const boardSem = new Semaphore(4);
    await runSettledFatalSafe(filtered.slice(0, maxBoards).map((b) => boardSem.run(async () => {
      if (signal?.aborted) return;
      try {
        const bRes = await syncCompetitorBoardPinsFn(dbSql, targetId, targetAccount, b, {
          mode: 'discovery', maxPages: Math.min(20, targetPages), cookie: '', workspaceId: workspaceIdInput, signal, env
        });
        if (bRes?.ok !== false) boardsCrawled++;
        if (bRes?.rate_limited || ['rate_limited', 'circuit_breaker_open', 'aborted'].includes(bRes?.stopped_reason)) hadRateLimitOrFatal = true;
      } catch (bErr) {
        if (isFatalPgSqlError(bErr)) throw bErr;
        errors.push(redactSecrets(redactText(bErr?.message || String(bErr), { handles: [targetAccount], env })));
      }
    })));
  } catch (bQueryErr) {
    if (isFatalPgSqlError(bQueryErr)) throw bQueryErr;
    errors.push(redactSecrets(redactText(bQueryErr?.message || String(bQueryErr), { handles: [targetAccount], env })));
  }
  return { boardsCrawled, hadRateLimitOrFatal };
}

export async function crawlShardedBatchBoardsPass({
  dbSql, allBatchAccounts, personalBoardsOnly, hasTargetBoards, targetBoardTokens,
  maxBoards, workerIndex, workerTotal, targetPages, workspaceIdInput, signal, env,
  syncCompetitorBoardPinsFn, errors
}) {
  let boardsCrawled = 0;
  try {
    const batchIds = allBatchAccounts.map((a) => Number(a.id));
    const userById = new Map(allBatchAccounts.map((a) => [Number(a.id), normalizePinterestUsername(a.username) || String(a.username || '').replace(/^@+/, '').trim().toLowerCase()]));
    const rawBoards = await dbSql`
      SELECT competitor_id, board_id, name, url, metadata
      FROM competitor_boards
      WHERE competitor_id = ANY(${batchIds}::int[])
      ORDER BY competitor_id ASC, pin_count DESC NULLS LAST, board_id ASC;
    `;
    const perCreatorCounts = new Map();
    const eligibleBoards = [];
    for (const b of (Array.isArray(rawBoards) ? rawBoards : [])) {
      const cid = Number(b.competitor_id);
      const uname = userById.get(cid) || '';
      if (!uname) continue;
      if (personalBoardsOnly && (b.metadata?.is_group_board || b.metadata?.is_collaborative)) continue;
      if (hasTargetBoards && !matchesTargetBoard({ ...b, username: b?.username || uname }, targetBoardTokens)) continue;
      const cnt = perCreatorCounts.get(cid) || 0;
      if (cnt >= maxBoards) continue;
      perCreatorCounts.set(cid, cnt + 1);
      eligibleBoards.push({ cid, uname, board: b });
    }
    const myBoards = eligibleBoards.filter((_, idx) => idx % workerTotal === workerIndex);
    const boardSem = new Semaphore(4);
    await runSettledFatalSafe(myBoards.map(({ cid, uname, board }) => boardSem.run(async () => {
      if (signal?.aborted) return;
      try {
        const bRes = await syncCompetitorBoardPinsFn(dbSql, cid, uname, board, {
          mode: 'discovery', maxPages: Math.min(20, targetPages), cookie: '', workspaceId: workspaceIdInput, signal, env
        });
        if (bRes?.ok !== false) boardsCrawled++;
      } catch (bErr) {
        if (isFatalPgSqlError(bErr)) throw bErr;
        errors.push(redactSecrets(redactText(bErr?.message || String(bErr), { handles: [uname], env })));
      }
    })));
  } catch (shardedErr) {
    if (isFatalPgSqlError(shardedErr)) throw shardedErr;
    errors.push(redactSecrets(redactText(shardedErr?.message || String(shardedErr), { env })));
  }
  return boardsCrawled;
}
