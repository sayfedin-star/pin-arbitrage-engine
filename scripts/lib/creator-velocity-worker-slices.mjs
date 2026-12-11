/**
 * scripts/lib/creator-velocity-worker-slices.mjs
 *
 * Assigned creator slice resolution and multi-account batch worker engine
 * extracted from `scripts/creator-velocity-crawler.mjs`.
 */

import { normalizePinterestUsername } from '../../src/domain/normalizers.mjs';
import { matchesTargetBoard, parseTargetBoardsTokens } from '../../src/domain/board-matcher.mjs';
import { syncCompetitorProfile } from '../../src/modules/creators/competitors-crud.mjs';
import { syncCompetitorBoards, syncCompetitorBoardPins } from '../../src/modules/creators/boards-service.mjs';
import { syncCompetitorPins } from '../../src/modules/creators/creator-ingest.mjs';
import { Semaphore } from '../../src/utils.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import {
  activeCreatorFolderFilterSql,
  watchlistCreatorActivePredicateSql,
  trackedCreatorPinWatchlistGuardSql
} from '../../src/lib/sql-guards.mjs';
import { redactCreator, redactText } from '../../src/lib/ci-redaction.mjs';
import {
  resolveCreatorSyncBounds,
  stampWatchlistCreatorSweep
} from './creator-velocity-context.mjs';
import { runPhase1ABatchPulse } from './creator-velocity-phase1a.mjs';

export async function resolveAssignedAccountIds(dbSql, cfg) {
  let allFleetAccountIds = cfg.allAccountIdsInput.length > 0
    ? cfg.allAccountIdsInput
    : (cfg.accountIdsInput.length > 0 ? cfg.accountIdsInput : []);

  if (cfg.hasExplicitAccountIdsEnv) {
    return cfg.accountIdsInput;
  }
  if (cfg.hasExplicitAllAccountIdsEnv) {
    return cfg.allAccountIdsInput.filter((_, idx) => idx % cfg.workerTotal === cfg.workerIndex);
  }
  if (allFleetAccountIds.length > 0) {
    return allFleetAccountIds.filter((_, idx) => idx % cfg.workerTotal === cfg.workerIndex);
  }

  if (cfg.folderIdInput !== null) {
    const folderRows = await dbSql`
      WITH ordered_creators AS (
        SELECT cp.id, (ROW_NUMBER() OVER (ORDER BY cp.last_synced_at ASC NULLS FIRST, cp.id ASC) - 1) AS row_idx
        FROM competitor_profiles cp
        WHERE EXISTS (
            SELECT 1
            FROM folder_competitor_items fci
            JOIN keyword_folders kf ON kf.id = fci.folder_id
            WHERE fci.competitor_id = cp.id
              AND fci.folder_id = ${cfg.folderIdInput}
              AND fci.is_active = TRUE
              AND (${cfg.workspaceIdInput}::int IS NULL OR kf.workspace_id = ${cfg.workspaceIdInput})
              AND ${activeCreatorFolderFilterSql(dbSql, 'kf')}
          )
      )
      SELECT id FROM ordered_creators
      WHERE MOD(row_idx, ${cfg.workerTotal}) = ${cfg.workerIndex};
    `;
    return folderRows.map((r) => Number(r.id)).filter((id) => Number.isInteger(id) && id > 0);
  }

  const rows = await dbSql`
    WITH ordered_creators AS (
      SELECT cp.id, (ROW_NUMBER() OVER (ORDER BY cp.last_synced_at ASC NULLS FIRST, cp.id ASC) - 1) AS row_idx
      FROM competitor_profiles cp
      WHERE (
          EXISTS (
            SELECT 1 FROM workspace_watchlist ww
            LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
            WHERE ww.entity_type = 'creator'
              AND (${cfg.workspaceIdInput}::int IS NULL OR ww.workspace_id = ${cfg.workspaceIdInput})
              AND ww.is_paused = FALSE
              AND LOWER(ww.entity_key) = LOWER(cp.username)
              AND ${watchlistCreatorActivePredicateSql(dbSql, { wwAlias: 'ww', wsAlias: 'ws' })}
          )
          OR EXISTS (
            SELECT 1
            FROM folder_competitor_items fci
            JOIN keyword_folders kf ON kf.id = fci.folder_id AND kf.workspace_id = fci.workspace_id
            WHERE fci.competitor_id = cp.id
              AND fci.is_active = TRUE
              AND (${cfg.workspaceIdInput}::int IS NULL OR kf.workspace_id = ${cfg.workspaceIdInput})
              AND ${activeCreatorFolderFilterSql(dbSql, 'kf')}
          )
          OR EXISTS (
            SELECT 1 FROM workspace_creator_tracked_pins wctp
            WHERE (${cfg.workspaceIdInput}::int IS NULL OR wctp.workspace_id = ${cfg.workspaceIdInput})
              AND wctp.competitor_id = cp.id
              AND wctp.is_active = TRUE
              AND ${trackedCreatorPinWatchlistGuardSql(dbSql, { wctpAlias: 'wctp', cpAlias: 'cp' })}
          )
        )
    )
    SELECT id FROM ordered_creators
    WHERE MOD(row_idx, ${cfg.workerTotal}) = ${cfg.workerIndex};
  `;

  return rows.map((r) => Number(r.id)).filter((id) => Number.isInteger(id) && id > 0);
}

export async function runMultiAccountBatchWorker(
  dbSql,
  myAccounts = [],
  cfg = {},
  {
    env = process.env,
    signal = null,
    runPhase1ABatchPulseFn = runPhase1ABatchPulse,
    syncCompetitorProfileFn = syncCompetitorProfile,
    syncCompetitorBoardsFn = syncCompetitorBoards,
    syncCompetitorPinsFn = syncCompetitorPins,
    syncCompetitorBoardPinsFn = syncCompetitorBoardPins,
    stampWatchlistCreatorSweepFn = stampWatchlistCreatorSweep
  } = {}
) {
  const accounts = Array.isArray(myAccounts) ? myAccounts.filter((a) => a && Number(a.id) > 0) : [];
  const crawlMode = String(cfg?.crawlMode || 'sharded_boards').trim().toLowerCase();
  const workspaceIdInput = cfg?.workspaceIdInput ?? null;
  const personalBoardsOnly = cfg?.personalBoardsOnly !== false;
  const targetBoardTokens = parseTargetBoardsTokens(cfg?.targetBoardsInput || '').map((s) => s.toLowerCase());
  const hasTargetBoards = targetBoardTokens.length > 0;
  const syncBounds = resolveCreatorSyncBounds(env, { defaultMaxPages: cfg?.maxPages ?? 1000 });
  const targetPages = crawlMode === 'pulse_only' ? 1 : Math.min(2000, crawlMode === 'refresh' ? 3 : syncBounds.maxPages);

  if (accounts.length === 0 || signal?.aborted) {
    return { mode: 'multi_account_batch', crawlMode, accountsAssigned: 0, accountsProcessed: 0, boardsCrawled: 0, stampedCount: 0, errors: [] };
  }
  if (crawlMode === 'pulse_only') {
    const phase1aRes = await runPhase1ABatchPulseFn(dbSql, accounts, {
      signal, concurrency: 2, ownerLockedBoardsMeta: false, syncBoardsMetadata: true, workspaceId: workspaceIdInput
    });
    return {
      mode: 'multi_account_batch', crawlMode, accountsAssigned: accounts.length,
      accountsProcessed: phase1aRes.accountsProcessed, boardsCrawled: 0, stampedCount: 0, phase1aRes, errors: []
    };
  }

  let accountsProcessed = 0, boardsCrawled = 0, stampedCount = 0;
  const errors = [];
  for (const acc of accounts) {
    if (signal?.aborted) break;
    const targetId = Number(acc.id);
    const targetAccount = normalizePinterestUsername(acc.username) || String(acc.username || '').replace(/^@+/, '').trim().toLowerCase();
    if (!targetAccount) continue;
    const creatorLabel = redactCreator(targetAccount, { id: targetId, env });
    let hadRateLimitOrFatal = false;

    try {
      const profileRes = await syncCompetitorProfileFn(dbSql, targetAccount, '', {
        pulseOnly: false, ...(workspaceIdInput ? { workspaceId: workspaceIdInput } : {})
      });
      if (profileRes?.pruned) { accountsProcessed++; continue; }
    } catch (err) {
      const msg = redactSecrets(redactText(err?.message || String(err), { handles: [targetAccount], env }));
      console.warn(`[MultiBatch] Profile sync warning (${creatorLabel}):`, msg);
      errors.push(msg);
    }

    if (signal?.aborted) break;
    try {
      await syncCompetitorBoardsFn(dbSql, targetId, targetAccount, '');
    } catch (err) {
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
        const msg = redactSecrets(redactText(err?.message || String(err), { handles: [targetAccount], env }));
        console.warn(`[MultiBatch] Created pins warning (${creatorLabel}):`, msg);
        errors.push(msg);
      }
    }

    if (!signal?.aborted && (crawlMode === 'sharded_boards' || hasTargetBoards || crawlMode !== 'refresh')) {
      try {
        const boards = await dbSql`SELECT board_id, name, url, metadata FROM competitor_boards WHERE competitor_id = ${targetId} ORDER BY pin_count DESC NULLS LAST, board_id ASC;`;
        let filtered = Array.isArray(boards) ? boards : [];
        if (personalBoardsOnly) filtered = filtered.filter((b) => !b.metadata?.is_group_board && !b.metadata?.is_collaborative);
        if (hasTargetBoards) filtered = filtered.filter((b) => matchesTargetBoard({ ...b, username: b?.username || targetAccount }, targetBoardTokens));
        const boardSem = new Semaphore(4);
        await Promise.allSettled(filtered.slice(0, syncBounds.maxBoards).map((b) => boardSem.run(async () => {
          if (signal?.aborted) return;
          try {
            const bRes = await syncCompetitorBoardPinsFn(dbSql, targetId, targetAccount, b, {
              mode: 'discovery', maxPages: Math.min(20, targetPages), cookie: '', workspaceId: workspaceIdInput, signal, env
            });
            if (bRes?.ok !== false) boardsCrawled++;
            if (bRes?.rate_limited || ['rate_limited', 'circuit_breaker_open', 'aborted'].includes(bRes?.stopped_reason)) hadRateLimitOrFatal = true;
          } catch (bErr) {
            errors.push(redactSecrets(redactText(bErr?.message || String(bErr), { handles: [targetAccount], env })));
          }
        })));
      } catch (bQueryErr) {
        errors.push(redactSecrets(redactText(bQueryErr?.message || String(bQueryErr), { handles: [targetAccount], env })));
      }
    }

    await dbSql`UPDATE competitor_profiles SET updated_at = NOW() WHERE id = ${targetId};`.catch(() => {});
    if (!hasTargetBoards && !hadRateLimitOrFatal && !signal?.aborted) {
      const stamped = await stampWatchlistCreatorSweepFn(dbSql, { username: targetAccount, workspaceId: workspaceIdInput, forceStamp: true }).catch(() => []);
      stampedCount += Array.isArray(stamped) ? stamped.length : 0;
    }
    accountsProcessed++;
  }
  return { mode: 'multi_account_batch', crawlMode, accountsAssigned: accounts.length, accountsProcessed, boardsCrawled, stampedCount, errors };
}
