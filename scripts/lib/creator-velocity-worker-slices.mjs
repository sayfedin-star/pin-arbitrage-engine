/**
 * scripts/lib/creator-velocity-worker-slices.mjs
 *
 * Assigned creator slice resolution and multi-account batch worker engine
 * extracted from `scripts/creator-velocity-crawler.mjs`.
 */

import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { sleep } from '../../src/core/pinterest/index.mjs';
import { normalizePinterestUsername } from '../../src/domain/normalizers.mjs';
import { parseTargetBoardsTokens } from '../../src/domain/board-matcher.mjs';
import { syncCompetitorProfile } from '../../src/modules/creators/competitors-crud.mjs';
import { isNonActiveProfileSyncResult } from '../../src/modules/creators/competitors-profile-sync-helpers.mjs';
import { syncCompetitorBoards, syncCompetitorBoardPins } from '../../src/modules/creators/boards-service.mjs';
import { syncCompetitorPins } from '../../src/modules/creators/creator-ingest.mjs';
import { creatorNotRemoved404Sql } from '../../src/modules/workspaces/creator-metrics-due-sql.mjs';
import { creatorNotPersonalStatusSql } from '../../src/modules/workspaces/entity-status-sql.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import {
  activeCreatorFolderFilterSql,
  watchlistCreatorActivePredicateSql
} from '../../src/lib/sql-guards.mjs';
import { redactCreator, redactText } from '../../src/lib/ci-redaction.mjs';
import {
  resolveCreatorSyncBounds,
  stampWatchlistCreatorSweep,
  stage2TrackedPinEligibilitySql,
  stage2FolderEligibilityJoinsSql,
  stage2FolderEligibilityWhereSql
} from './creator-velocity-context.mjs';
import { runPhase1ABatchPulse } from './creator-velocity-phase1a.mjs';
import {
  crawlShardedBatchBoardsPass,
  crawlSingleCreatorBoardsPass,
  runMultiAccountBatchPhase2Slice
} from './creator-velocity-worker-slices-helpers.mjs';

export async function resolveAssignedAccountIds(dbSql, cfg) {
  if (Array.isArray(cfg.accountIdsInput) && cfg.accountIdsInput.length > 0) {
    return cfg.accountIdsInput;
  }
  if (cfg.hasExplicitAccountIdsEnv && !cfg.compactMatrix) {
    return [];
  }
  if (Array.isArray(cfg.allAccountIdsInput) && cfg.allAccountIdsInput.length > 0) {
    return cfg.allAccountIdsInput.filter((_, idx) => idx % cfg.workerTotal === cfg.workerIndex);
  }
  if (cfg.mode === 'multi_account_batch') {
    if (!Array.isArray(cfg.targetAccountsInput) || cfg.targetAccountsInput.length === 0) return [];
    const targetAccounts = cfg.targetAccountsInput.map((u) => String(u || '').replace(/^@+/, '').trim().toLowerCase()).filter(Boolean);
    if (targetAccounts.length === 0) return [];
    const batchRows = await dbSql`
      WITH ordered_targets AS (
        SELECT
          cp.id,
          (ROW_NUMBER() OVER (
            ORDER BY array_position(${targetAccounts}::text[], cp.username) ASC NULLS LAST, cp.id ASC
          ) - 1) AS row_idx
        FROM competitor_profiles cp
        WHERE cp.username = ANY(${targetAccounts}::text[])
          AND ${creatorNotPersonalStatusSql(dbSql, 'cp')}
      )
      SELECT id FROM ordered_targets
      WHERE MOD(row_idx, ${cfg.workerTotal}) = ${cfg.workerIndex};
    `;
    return (Array.isArray(batchRows) ? batchRows : []).map((r) => Number(r.id)).filter((id) => Number.isInteger(id) && id > 0);
  }

  const wid = cfg.workspaceIdInput ?? null;
  const kfWidSql = wid !== null ? dbSql`AND kf.workspace_id = ${wid}` : dbSql``;
  const fciWidSql = wid !== null ? dbSql`AND fci.workspace_id = ${wid}` : dbSql``;
  const wwWidSql = wid !== null ? dbSql`AND ww.workspace_id = ${wid}` : dbSql``;
  const wctpWidSql = wid !== null ? dbSql`AND wctp.workspace_id = ${wid}` : dbSql``;

  if (cfg.folderIdInput !== null) {
    const folderRows = await dbSql`
      WITH ordered_creators AS (
        SELECT cp.id, (ROW_NUMBER() OVER (ORDER BY cp.id ASC) - 1) AS row_idx
        FROM folder_competitor_items fci
        JOIN keyword_folders kf ON kf.id = fci.folder_id AND kf.workspace_id = fci.workspace_id
        JOIN competitor_profiles cp ON cp.id = fci.competitor_id
        ${stage2FolderEligibilityJoinsSql(dbSql, { fciAlias: 'fci', cpAlias: 'cp' })}
        WHERE fci.folder_id = ${cfg.folderIdInput}
          AND fci.is_active = TRUE
          ${fciWidSql}
          ${kfWidSql}
          AND ${activeCreatorFolderFilterSql(dbSql, 'kf')}
          AND ${stage2FolderEligibilityWhereSql(dbSql, { fciAlias: 'fci' })}
          AND ${creatorNotRemoved404Sql(dbSql, 'cp')}
          AND ${creatorNotPersonalStatusSql(dbSql, 'cp')}
      )
      SELECT id FROM ordered_creators
      WHERE MOD(row_idx, ${cfg.workerTotal}) = ${cfg.workerIndex};
    `;
    return folderRows.map((r) => Number(r.id)).filter((id) => Number.isInteger(id) && id > 0);
  }

  const rows = await dbSql`
    WITH candidate_creator_ids AS (
      SELECT cp_w.id
      FROM workspace_watchlist ww
      JOIN competitor_profiles cp_w ON cp_w.username = ww.entity_key
      LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
      WHERE ww.entity_type = 'creator'
        ${wwWidSql}
        AND ww.is_paused = FALSE
        AND ${watchlistCreatorActivePredicateSql(dbSql, { wwAlias: 'ww', wsAlias: 'ws' })}
      UNION
      SELECT fci.competitor_id AS id
      FROM folder_competitor_items fci
      JOIN keyword_folders kf ON kf.id = fci.folder_id AND kf.workspace_id = fci.workspace_id
      WHERE fci.is_active = TRUE
        AND fci.tracking_mode = 'full_sweep'
        ${fciWidSql}
        ${kfWidSql}
        AND ${activeCreatorFolderFilterSql(dbSql, 'kf')}
      UNION
      SELECT wctp.competitor_id AS id
      FROM workspace_creator_tracked_pins wctp
      JOIN competitor_profiles cp_t ON cp_t.id = wctp.competitor_id
      WHERE wctp.is_active = TRUE
        ${wctpWidSql}
        AND ${stage2TrackedPinEligibilitySql(dbSql, { wctpAlias: 'wctp', cpAlias: 'cp_t' })}
    ),
    ordered_creators AS (
      SELECT cp.id, (ROW_NUMBER() OVER (ORDER BY cp.id ASC) - 1) AS row_idx
      FROM candidate_creator_ids cci
      JOIN competitor_profiles cp ON cp.id = cci.id
      WHERE ${creatorNotRemoved404Sql(dbSql, 'cp')}
        AND ${creatorNotPersonalStatusSql(dbSql, 'cp')}
    )
    SELECT id FROM ordered_creators
    WHERE MOD(row_idx, ${cfg.workerTotal}) = ${cfg.workerIndex};
  `;

  return rows.map((r) => Number(r.id)).filter((id) => Number.isInteger(id) && id > 0);
}

export async function resolveAllBatchAccountIds(dbSql, cfg, fallbackIds = []) {
  if (Array.isArray(cfg.allAccountIdsInput) && cfg.allAccountIdsInput.length > 0) {
    return cfg.allAccountIdsInput;
  }
  if (cfg.mode === 'multi_account_batch' && Array.isArray(cfg.targetAccountsInput) && cfg.targetAccountsInput.length > 0) {
    const targetAccounts = cfg.targetAccountsInput.map((u) => String(u || '').replace(/^@+/, '').trim().toLowerCase()).filter(Boolean);
    const rows = await dbSql`
      SELECT cp.id
      FROM competitor_profiles cp
      WHERE cp.username = ANY(${targetAccounts}::text[])
        AND ${creatorNotPersonalStatusSql(dbSql, 'cp')}
      ORDER BY array_position(${targetAccounts}::text[], cp.username) ASC NULLS LAST, cp.id ASC;
    `;
    const ids = (Array.isArray(rows) ? rows : []).map((r) => Number(r.id)).filter((id) => Number.isInteger(id) && id > 0);
    if (ids.length > 0) return ids;
  }
  return Array.isArray(fallbackIds) ? fallbackIds : [];
}

async function waitForSiblingBoardsSyncBarrier(dbSql, {
  allBatchAccounts = [],
  ownAccountIds = new Set(),
  barrierStartMs = Date.now(),
  signal = null,
  pollMs = 500,
  timeoutMs = 30_000,
  sleepFn = sleep
} = {}) {
  const siblingIds = allBatchAccounts
    .map((a) => Number(a?.id))
    .filter((id) => Number.isInteger(id) && id > 0 && !ownAccountIds.has(id));
  if (siblingIds.length === 0 || signal?.aborted || typeof dbSql !== 'function') return;

  const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 30_000);
  const safePollMs = Math.max(10, Math.min(2000, Number(pollMs) || 500));
  const freshCutoffMs = barrierStartMs - 120_000;

  while (!signal?.aborted) {
    const rows = await dbSql`
      SELECT id, boards_last_synced_at, profile_status, deleted_at
      FROM competitor_profiles
      WHERE id = ANY(${siblingIds}::int[]);
    `;
    if (!Array.isArray(rows) || rows.length === 0) return;

    const allReady = rows.every((r) => {
      if (!r) return true;
      const st = String(r.profile_status || '').trim().toLowerCase();
      if (r.deleted_at != null || st === 'removed_404' || st === 'personal') return true;
      if (!r.boards_last_synced_at) return false;
      const ts = new Date(r.boards_last_synced_at).getTime();
      return Number.isFinite(ts) && ts >= freshCutoffMs;
    });
    if (allReady || Date.now() >= deadline) return;
    await sleepFn(Math.min(safePollMs, Math.max(10, deadline - Date.now())));
  }
}

export async function runMultiAccountBatchWorker(
  dbSql,
  myAccounts = [],
  cfg = {},
  {
    env = process.env,
    signal = null,
    deadlineMs = null,
    runPhase1ABatchPulseFn = runPhase1ABatchPulse,
    syncCompetitorProfileFn = syncCompetitorProfile,
    syncCompetitorBoardsFn = syncCompetitorBoards,
    syncCompetitorPinsFn = syncCompetitorPins,
    syncCompetitorBoardPinsFn = syncCompetitorBoardPins,
    stampWatchlistCreatorSweepFn = stampWatchlistCreatorSweep,
    sleepFn = sleep
  } = {}
) {
  const accounts = Array.isArray(myAccounts) ? myAccounts.filter((a) => a && Number(a.id) > 0) : [];
  const allBatchAccounts = (Array.isArray(cfg?.allBatchAccounts) && cfg.allBatchAccounts.length > 0)
    ? cfg.allBatchAccounts.filter((a) => a && Number(a.id) > 0)
    : accounts;
  const workerIndex = Number.isInteger(Number(cfg?.workerIndex)) && Number(cfg.workerIndex) >= 0 ? Number(cfg.workerIndex) : 0;
  const workerTotal = Number.isInteger(Number(cfg?.workerTotal)) && Number(cfg.workerTotal) >= 1 ? Number(cfg.workerTotal) : 1;
  const crawlMode = String(cfg?.crawlMode || 'sharded_boards').trim().toLowerCase();
  const workspaceIdInput = cfg?.workspaceIdInput ?? null;
  const personalBoardsOnly = cfg?.personalBoardsOnly !== false;
  const targetBoardTokens = parseTargetBoardsTokens(cfg?.targetBoardsInput || '').map((s) => s.toLowerCase());
  const hasTargetBoards = targetBoardTokens.length > 0;
  const syncBounds = resolveCreatorSyncBounds(env, { defaultMaxPages: cfg?.maxPages ?? 1000 });
  const targetPages = crawlMode === 'pulse_only' ? 1 : Math.min(2000, crawlMode === 'refresh' ? 3 : syncBounds.maxPages);

  if (allBatchAccounts.length === 0 || signal?.aborted) {
    return { mode: 'multi_account_batch', crawlMode, accountsAssigned: 0, accountsProcessed: 0, boardsCrawled: 0, phase2RefreshedCount: 0, stampedCount: 0, errors: [] };
  }
  if (crawlMode === 'pulse_only') {
    if (accounts.length === 0) {
      return { mode: 'multi_account_batch', crawlMode, accountsAssigned: 0, accountsProcessed: 0, boardsCrawled: 0, phase2RefreshedCount: 0, stampedCount: 0, errors: [] };
    }
    const phase1aRes = await runPhase1ABatchPulseFn(dbSql, accounts, {
      signal, concurrency: 2, ownerLockedBoardsMeta: false, syncBoardsMetadata: true, workspaceId: workspaceIdInput
    });
    return {
      mode: 'multi_account_batch', crawlMode, accountsAssigned: accounts.length,
      accountsProcessed: phase1aRes.accountsProcessed, boardsCrawled: 0, phase2RefreshedCount: 0, stampedCount: 0, phase1aRes, errors: []
    };
  }

  const shouldCrawlBoards = crawlMode === 'sharded_boards' || hasTargetBoards || crawlMode !== 'refresh';
  const shardBoardsAcrossWorkers = workerTotal > 1 && allBatchAccounts.length < workerTotal;
  const barrierStartMs = Date.now();
  const ownAccountIds = new Set(accounts.map((a) => Number(a.id)).filter((id) => Number.isInteger(id) && id > 0));
  const nonActiveOwnIds = new Set();
  let accountsProcessed = 0, boardsCrawled = 0, stampedCount = 0;
  const errors = [];
  for (const acc of accounts) {
    if (signal?.aborted || (deadlineMs && Date.now() >= deadlineMs)) break;
    const targetId = Number(acc.id);
    const targetAccount = normalizePinterestUsername(acc.username) || String(acc.username || '').replace(/^@+/, '').trim().toLowerCase();
    if (!targetAccount) continue;
    const creatorLabel = redactCreator(targetAccount, { id: targetId, env });
    let hadRateLimitOrFatal = false;

    try {
      const profileRes = await syncCompetitorProfileFn(dbSql, targetAccount, '', {
        pulseOnly: false, ...(workspaceIdInput ? { workspaceId: workspaceIdInput } : {})
      });
      if (isNonActiveProfileSyncResult(profileRes) || profileRes?.reason === 'DEAD_ZERO_OR_ONE_CREATOR') {
        nonActiveOwnIds.add(targetId);
        accountsProcessed++;
        continue;
      }
    } catch (err) {
      if (isFatalPgSqlError(err)) throw err;
      const msg = redactSecrets(redactText(err?.message || String(err), { handles: [targetAccount], env }));
      console.warn(`[MultiBatch] Profile sync warning (${creatorLabel}):`, msg);
      errors.push(msg);
    }

    if (signal?.aborted) break;
    try {
      await syncCompetitorBoardsFn(dbSql, targetId, targetAccount, '');
    } catch (err) {
      if (isFatalPgSqlError(err)) throw err;
      const msg = redactSecrets(redactText(err?.message || String(err), { handles: [targetAccount], env }));
      console.warn(`[MultiBatch] Boards sync warning (${creatorLabel}):`, msg);
      errors.push(msg);
    }

    if (!hasTargetBoards && !signal?.aborted) {
      try {
        const pinRes = await syncCompetitorPinsFn(dbSql, targetId, targetAccount, {
          mode: crawlMode === 'refresh' ? 'refresh' : (crawlMode === 'discovery' ? 'discovery' : 'sharded_boards'),
          maxPages: targetPages, cookie: '', workspaceId: workspaceIdInput, signal
        });
        if (pinRes?.rate_limited || ['rate_limited', 'circuit_breaker_open', 'aborted'].includes(pinRes?.stopped_reason)) hadRateLimitOrFatal = true;
      } catch (err) {
        if (isFatalPgSqlError(err)) throw err;
        const msg = redactSecrets(redactText(err?.message || String(err), { handles: [targetAccount], env }));
        console.warn(`[MultiBatch] Created pins warning (${creatorLabel}):`, msg);
        errors.push(msg);
      }
    }

    if (!signal?.aborted && shouldCrawlBoards && !shardBoardsAcrossWorkers) {
      const bPass = await crawlSingleCreatorBoardsPass({
        dbSql, targetId, targetAccount, personalBoardsOnly, hasTargetBoards,
        targetBoardTokens, maxBoards: syncBounds.maxBoards, targetPages, workspaceIdInput,
        signal, env, syncCompetitorBoardPinsFn, errors
      });
      boardsCrawled += bPass.boardsCrawled;
      if (bPass.hadRateLimitOrFatal) hadRateLimitOrFatal = true;
    }

    await dbSql`UPDATE competitor_profiles SET updated_at = NOW() WHERE id = ${targetId};`.catch((updErr) => {
      if (isFatalPgSqlError(updErr)) throw updErr;
      const msg = redactSecrets(redactText(updErr?.message || String(updErr), { handles: [targetAccount], env }));
      console.warn(`[MultiBatch] Profile timestamp update warning (${creatorLabel}):`, msg);
      errors.push(msg);
    });
    if (!hasTargetBoards && !hadRateLimitOrFatal && !signal?.aborted) {
      const stamped = await stampWatchlistCreatorSweepFn(dbSql, { username: targetAccount, workspaceId: workspaceIdInput, forceStamp: true }).catch((stampErr) => {
        if (isFatalPgSqlError(stampErr)) throw stampErr;
        const msg = redactSecrets(redactText(stampErr?.message || String(stampErr), { handles: [targetAccount], env }));
        console.warn(`[MultiBatch] Watchlist sweep stamp warning (${creatorLabel}):`, msg);
        errors.push(msg);
        return [];
      });
      stampedCount += Array.isArray(stamped) ? stamped.length : 0;
    }
    accountsProcessed++;
  }

  const activeBatchAccounts = allBatchAccounts.filter((a) => !nonActiveOwnIds.has(Number(a.id)));
  if (!signal?.aborted && !(deadlineMs && Date.now() >= deadlineMs) && shouldCrawlBoards && shardBoardsAcrossWorkers && activeBatchAccounts.length > 0) {
    await waitForSiblingBoardsSyncBarrier(dbSql, {
      allBatchAccounts: activeBatchAccounts,
      ownAccountIds,
      barrierStartMs,
      signal,
      pollMs: cfg?.boardsBarrierPollMs ?? 500,
      timeoutMs: cfg?.boardsBarrierTimeoutMs ?? 30_000,
      sleepFn
    });
    if (!signal?.aborted && !(deadlineMs && Date.now() >= deadlineMs)) {
      boardsCrawled += await crawlShardedBatchBoardsPass({
        dbSql, allBatchAccounts: activeBatchAccounts, personalBoardsOnly, hasTargetBoards, targetBoardTokens,
        maxBoards: syncBounds.maxBoards, workerIndex, workerTotal, targetPages,
        workspaceIdInput, signal, env, syncCompetitorBoardPinsFn, errors
      });
    }
  }

  let phase2RefreshedCount = 0;
  if (!signal?.aborted && !(deadlineMs && Date.now() >= deadlineMs) && activeBatchAccounts.length > 0) {
    try {
      phase2RefreshedCount = await runMultiAccountBatchPhase2Slice(
        dbSql, activeBatchAccounts.map((a) => Number(a.id)), cfg, { signal, deadlineMs }
      );
    } catch (p2Err) {
      if (isFatalPgSqlError(p2Err)) throw p2Err;
      errors.push(redactSecrets(redactText(p2Err?.message || String(p2Err), { env })));
    }
  }

  return { mode: 'multi_account_batch', crawlMode, accountsAssigned: accounts.length, accountsProcessed, boardsCrawled, phase2RefreshedCount, stampedCount, errors };
}
