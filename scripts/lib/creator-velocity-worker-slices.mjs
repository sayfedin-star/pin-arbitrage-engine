/**
 * scripts/lib/creator-velocity-worker-slices.mjs
 *
 * Assigned creator slice resolution and multi-account batch worker engine
 * extracted from `scripts/creator-velocity-crawler.mjs`.
 */

import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { normalizePinterestUsername } from '../../src/domain/normalizers.mjs';
import { matchesTargetBoard, parseTargetBoardsTokens } from '../../src/domain/board-matcher.mjs';
import { syncCompetitorProfile } from '../../src/modules/creators/competitors-crud.mjs';
import { syncCompetitorBoards, syncCompetitorBoardPins } from '../../src/modules/creators/boards-service.mjs';
import { syncCompetitorPins } from '../../src/modules/creators/creator-ingest.mjs';
import { creatorNotRemoved404Sql } from '../../src/modules/fanout/creator-metrics-due-sql.mjs';
import { creatorNotPersonalStatusSql } from '../../src/modules/workspaces/entity-status-sql.mjs';
import { Semaphore } from '../../src/utils.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import {
  shardModSql,
  activeCreatorFolderFilterSql,
  watchlistCreatorActivePredicateSql,
  trackedCreatorPinWatchlistGuardSql
} from '../../src/lib/sql-guards.mjs';
import { redactCreator, redactText } from '../../src/lib/ci-redaction.mjs';
import {
  PHASE2_PIDGETS_DEDUP_MINUTES,
  resolveCreatorSyncBounds,
  stampWatchlistCreatorSweep,
  syncPinsToMasterCatalog
} from './creator-velocity-context.mjs';
import { buildCreatorPhase2FreshnessClause } from './creator-velocity-velocity.mjs';
import {
  prehydrateCreatorCatalogWithPidgets,
  processCreatorCatalogPin
} from './creator-velocity-pin-refresh.mjs';
import { runPhase1ABatchPulse } from './creator-velocity-phase1a.mjs';

export async function resolveAssignedAccountIds(dbSql, cfg) {
  if (Array.isArray(cfg.accountIdsInput) && cfg.accountIdsInput.length > 0) {
    return cfg.accountIdsInput;
  }
  if (Array.isArray(cfg.allAccountIdsInput) && cfg.allAccountIdsInput.length > 0) {
    return cfg.allAccountIdsInput.filter((_, idx) => idx % cfg.workerTotal === cfg.workerIndex);
  }
  if (cfg.mode === 'multi_account_batch' && Array.isArray(cfg.targetAccountsInput) && cfg.targetAccountsInput.length > 0) {
    const targetAccounts = cfg.targetAccountsInput.map((u) => String(u || '').replace(/^@+/, '').trim().toLowerCase()).filter(Boolean);
    const batchRows = await dbSql`
      WITH ordered_targets AS (
        SELECT
          cp.id,
          (ROW_NUMBER() OVER (
            ORDER BY array_position(${targetAccounts}::text[], cp.username) ASC NULLS LAST, cp.id ASC
          ) - 1) AS row_idx
        FROM competitor_profiles cp
        WHERE cp.username = ANY(${targetAccounts}::text[])
      )
      SELECT id FROM ordered_targets
      WHERE MOD(row_idx, ${cfg.workerTotal}) = ${cfg.workerIndex};
    `;
    return (Array.isArray(batchRows) ? batchRows : []).map((r) => Number(r.id)).filter((id) => Number.isInteger(id) && id > 0);
  }

  if (cfg.folderIdInput !== null) {
    const folderRows = await dbSql`
      WITH ordered_creators AS (
        SELECT cp.id, (ROW_NUMBER() OVER (ORDER BY cp.id ASC) - 1) AS row_idx
        FROM competitor_profiles cp
        WHERE ${creatorNotRemoved404Sql(dbSql, 'cp')}
          AND ${creatorNotPersonalStatusSql(dbSql, 'cp')}
          AND EXISTS (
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
      SELECT cp.id, (ROW_NUMBER() OVER (ORDER BY cp.id ASC) - 1) AS row_idx
      FROM competitor_profiles cp
      WHERE ${creatorNotRemoved404Sql(dbSql, 'cp')}
        AND ${creatorNotPersonalStatusSql(dbSql, 'cp')}
        AND (
          EXISTS (
            SELECT 1 FROM workspace_watchlist ww
            LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
            WHERE ww.entity_type = 'creator'
              AND (${cfg.workspaceIdInput}::int IS NULL OR ww.workspace_id = ${cfg.workspaceIdInput})
              AND ww.is_paused = FALSE
              AND ww.entity_key = cp.username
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
              AND (
                EXISTS (SELECT 1 FROM folder_competitor_items fci_w WHERE fci_w.workspace_id = wctp.workspace_id AND fci_w.competitor_id = cp.id AND fci_w.is_active = TRUE)
                OR EXISTS (SELECT 1 FROM workspace_watchlist ww_w WHERE ww_w.workspace_id = wctp.workspace_id AND ww_w.entity_type = 'creator' AND ww_w.entity_key = cp.username)
              )
              AND ${trackedCreatorPinWatchlistGuardSql(dbSql, { wctpAlias: 'wctp', cpAlias: 'cp' })}
          )
        )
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
      ORDER BY array_position(${targetAccounts}::text[], cp.username) ASC NULLS LAST, cp.id ASC;
    `;
    const ids = (Array.isArray(rows) ? rows : []).map((r) => Number(r.id)).filter((id) => Number.isInteger(id) && id > 0);
    if (ids.length > 0) return ids;
  }
  return Array.isArray(fallbackIds) ? fallbackIds : [];
}

async function runMultiAccountBatchPhase2Slice(dbSql, batchIds, cfg, { signal = null } = {}) {
  if (!Array.isArray(batchIds) || batchIds.length === 0 || signal?.aborted) return 0;
  const workerIndex = Number.isInteger(Number(cfg?.workerIndex)) && Number(cfg.workerIndex) >= 0 ? Number(cfg.workerIndex) : 0;
  const workerTotal = Number.isInteger(Number(cfg?.workerTotal)) && Number(cfg.workerTotal) >= 1 ? Number(cfg.workerTotal) : 1;
  const cleanWid = Number.isInteger(Number(cfg?.workspaceIdInput)) && Number(cfg.workspaceIdInput) > 0 ? Number(cfg.workspaceIdInput) : null;
  const maxLimit = Math.max(1, Math.min(5000, Number(cfg?.phase2MaxPins) || 1000));
  const freshnessClause = buildCreatorPhase2FreshnessClause(dbSql, {
    pidgetsDedupMinutes: PHASE2_PIDGETS_DEDUP_MINUTES,
    deepFreshnessHours: Number(cfg?.phase2FreshHours) || 18
  });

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
      ORDER BY wctp.pin_id ASC, wctp.enrolled_at DESC
    )
    SELECT * FROM candidate_tracked
    ORDER BY last_scraped_at ASC NULLS FIRST, saves DESC NULLS LAST
    LIMIT ${maxLimit};
  `;
  const slice = Array.isArray(rows) ? rows : [];
  if (slice.length === 0 || signal?.aborted) return 0;

  const refreshedPins = [];
  const masterPinsToSync = [];
  let refreshedCount = 0;
  let deepUsed = 0;
  const maxDeep = Number.isFinite(Number(cfg?.phase2MaxDeepFallback)) ? Math.max(0, Number(cfg.phase2MaxDeepFallback)) : 100;
  const tryConsumeDeepFallbackFn = () => {
    if (deepUsed >= maxDeep) return false;
    deepUsed += 1;
    return true;
  };
  const pidgetsMap = await prehydrateCreatorCatalogWithPidgets(slice, {
    useFreshnessGate: true, useUmpFields: false, includeAllValidPins: true, signal
  });
  const sem = new Semaphore(8);
  await Promise.allSettled(slice.map((p) => sem.run(async () => {
    if (signal?.aborted) return;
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
  return refreshedCount;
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
      if (profileRes?.pruned || profileRes?.tombstoned || profileRes?.is_removed_404) { accountsProcessed++; continue; }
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

    if (!signal?.aborted && shouldCrawlBoards && !shardBoardsAcrossWorkers) {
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
        if (isFatalPgSqlError(bQueryErr)) throw bQueryErr;
        errors.push(redactSecrets(redactText(bQueryErr?.message || String(bQueryErr), { handles: [targetAccount], env })));
      }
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

  if (!signal?.aborted && shouldCrawlBoards && shardBoardsAcrossWorkers) {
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
        if (cnt >= syncBounds.maxBoards) continue;
        perCreatorCounts.set(cid, cnt + 1);
        eligibleBoards.push({ cid, uname, board: b });
      }
      const myBoards = eligibleBoards.filter((_, idx) => idx % workerTotal === workerIndex);
      const boardSem = new Semaphore(4);
      await Promise.allSettled(myBoards.map(({ cid, uname, board }) => boardSem.run(async () => {
        if (signal?.aborted) return;
        try {
          const bRes = await syncCompetitorBoardPinsFn(dbSql, cid, uname, board, {
            mode: 'discovery', maxPages: Math.min(20, targetPages), cookie: '', workspaceId: workspaceIdInput, signal, env
          });
          if (bRes?.ok !== false) boardsCrawled++;
        } catch (bErr) {
          errors.push(redactSecrets(redactText(bErr?.message || String(bErr), { handles: [uname], env })));
        }
      })));
    } catch (shardedErr) {
      if (isFatalPgSqlError(shardedErr)) throw shardedErr;
      errors.push(redactSecrets(redactText(shardedErr?.message || String(shardedErr), { env })));
    }
  }

  let phase2RefreshedCount = 0;
  if (!signal?.aborted && allBatchAccounts.length > 0) {
    try {
      phase2RefreshedCount = await runMultiAccountBatchPhase2Slice(
        dbSql, allBatchAccounts.map((a) => Number(a.id)), cfg, { signal }
      );
    } catch (p2Err) {
      if (isFatalPgSqlError(p2Err)) throw p2Err;
      errors.push(redactSecrets(redactText(p2Err?.message || String(p2Err), { env })));
    }
  }

  return { mode: 'multi_account_batch', crawlMode, accountsAssigned: accounts.length, accountsProcessed, boardsCrawled, phase2RefreshedCount, stampedCount, errors };
}
