/**
 * scripts/lib/creator-fleet-inline-fastpath.mjs
 *
 * Extracted Mode A / B / C creator matrix task assembly, bounded matrix compaction,
 * and Stage 0 inline fast-path executor (`<= 5` due creators, `<= 25` tracked pins,
 * `<= 2` full_sweep due, `pulse_only` or `maxPages <= 3`) for `scripts/creator-fleet.mjs`.
 */

import { formatOpaqueShardLabel } from '../../src/lib/ci-redaction.mjs';
import { resolveOptionAShardCount, shouldUseCompactMatrix } from './fleet-matrix.mjs';
import { appendStepSummary, emitFleetDispatchOutputs } from './fleet-runner.mjs';
import { runCreatorVelocityWorker } from '../creator-velocity-crawler.mjs';

const CREATOR_INLINE_MAX_CREATORS = 5;
const CREATOR_INLINE_MAX_TRACKED_PINS = 25;
const CREATOR_INLINE_MAX_FULL_SWEEP_DUE = 2;
const CREATOR_INLINE_MAX_PAGES = 3;

export function buildModeACreatorSweepPlan({
  activeProfiles = [],
  counts = {},
  rawCrawlMode = '',
  validatedMaxPages = null,
  laneBudget,
  baseTask,
  exceedsBoardCompactThreshold = false
}) {
  const crawlMode = rawCrawlMode || 'refresh';
  const isPulseOnlyDispatch = crawlMode === 'pulse_only';
  const maxPages = isPulseOnlyDispatch ? 1 : (validatedMaxPages ?? 3);

  if (activeProfiles.length === 0 && (isPulseOnlyDispatch || counts.fullSweepDueCreators === 0)) {
    console.log('[!] Warning: Zero active creator profiles found. Emitting empty matrix.');
    return {
      matrixTasks: [],
      summaryDetails: {
        mode: isPulseOnlyDispatch ? 'Scheduled Pulse-Only Creator Sweep (0 Active Accounts)' : 'Scheduled Creator Sweep (0 Active Accounts)',
        accountsCount: 0,
        activeTrackedPinsCount: isPulseOnlyDispatch ? 0 : counts.activeTrackedPinsCount,
        activeWatchlistCreators: counts.activeWatchlistCreators,
        fullSweepDueCreators: isPulseOnlyDispatch ? 0 : counts.fullSweepDueCreators,
        runnersAssigned: 0
      },
      crawlMode,
      maxPages,
      targetAccounts: []
    };
  }

  const activeShards = resolveOptionAShardCount({
    workload: activeProfiles.length,
    itemsPerShard: 80,
    minShards: 1,
    maxShards: laneBudget.maxShards
  });
  const fullSweepShards = isPulseOnlyDispatch
    ? 0
    : resolveOptionAShardCount({
        workload: counts.fullSweepDueCreators,
        itemsPerShard: 5,
        minShards: 1,
        maxShards: laneBudget.maxShards
      });
  const workerCount = Math.max(activeShards, fullSweepShards);
  const compactMatrix = shouldUseCompactMatrix({ itemCount: activeProfiles.length }) || exceedsBoardCompactThreshold;

  const matrixTasks = Array.from({ length: workerCount }, (_, w) => {
    const chunk = activeProfiles.filter((_, idx) => idx % workerCount === w);
    const displayLabel = chunk.length > 0
      ? formatOpaqueShardLabel({ slot: w + 1, total: workerCount, count: chunk.length, unit: 'creators' })
      : formatOpaqueShardLabel({ slot: w + 1, total: workerCount, extra: 'Tracked Pins' });
    return {
      mode: 'creator_sweep', target_account: '', display_label: displayLabel, account_name: displayLabel,
      account_id: compactMatrix ? null : (chunk[0]?.id ?? activeProfiles[0]?.id ?? null),
      account_ids: compactMatrix ? '' : chunk.map((p) => p.id).join(','),
      all_account_ids: '', accounts_count: chunk.length, compact_matrix: compactMatrix,
      tracked_pins_total: isPulseOnlyDispatch ? 0 : counts.activeTrackedPinsCount,
      full_sweep_due_creators: isPulseOnlyDispatch ? 0 : counts.fullSweepDueCreators,
      worker_index: w, worker_slot: w + 1, worker_total: workerCount, max_pages: maxPages, crawl_mode: crawlMode, ...baseTask
    };
  });

  const summaryDetails = {
    mode: isPulseOnlyDispatch
      ? `Global Pulse-Only Creator Sweep (${workerCount} Worker${workerCount === 1 ? '' : 's'})`
      : `Global Phased Creator Swarm (${workerCount} Worker${workerCount === 1 ? '' : 's'})`,
    accountsCount: activeProfiles.length, accountIds: activeProfiles.map((p) => p.id),
    activeTrackedPinsCount: isPulseOnlyDispatch ? 0 : counts.activeTrackedPinsCount,
    activeWatchlistCreators: counts.activeWatchlistCreators,
    fullSweepDueCreators: isPulseOnlyDispatch ? 0 : counts.fullSweepDueCreators,
    runnersAssigned: matrixTasks.length
  };
  return { matrixTasks, summaryDetails, crawlMode, maxPages, targetAccounts: activeProfiles };
}

export function buildModeCMultiAccountPlan({
  activeTargets = [],
  rawCrawlMode = '',
  validatedMaxPages = null,
  laneBudget,
  baseTask,
  ciRedact = false,
  exceedsBoardCompactThreshold = false
}) {
  const crawlMode = rawCrawlMode || 'sharded_boards';
  const isPulseOnlyDispatch = crawlMode === 'pulse_only';
  const maxPages = isPulseOnlyDispatch ? 1 : (validatedMaxPages ?? 1000);
  const workerCount = resolveOptionAShardCount({
    workload: activeTargets.length,
    itemsPerShard: isPulseOnlyDispatch ? 80 : 5,
    minShards: 1,
    maxShards: laneBudget.maxShards
  });
  const compactMatrix = shouldUseCompactMatrix({ itemCount: activeTargets.length }) || exceedsBoardCompactThreshold;
  const allBatchIdsCsv = compactMatrix ? '' : activeTargets.map((p) => p.id).join(',');

  const matrixTasks = Array.from({ length: workerCount }, (_, w) => {
    const chunk = activeTargets.filter((_, idx) => idx % workerCount === w);
    const displayLabel = chunk.length > 0
      ? formatOpaqueShardLabel({ slot: w + 1, total: workerCount, count: chunk.length, unit: 'creators', extra: crawlMode })
      : formatOpaqueShardLabel({ slot: w + 1, total: workerCount, extra: `${crawlMode} shard` });
    return {
      mode: 'multi_account_batch',
      target_account: (ciRedact || compactMatrix) ? '' : chunk.map((p) => p.username).join(','),
      display_label: displayLabel, account_name: displayLabel,
      account_id: compactMatrix ? null : (chunk[0]?.id ?? null),
      account_ids: compactMatrix ? '' : chunk.map((p) => p.id).join(','),
      all_account_ids: allBatchIdsCsv, accounts_count: chunk.length, compact_matrix: compactMatrix,
      worker_index: w, worker_slot: w + 1, worker_total: workerCount, max_pages: maxPages, crawl_mode: crawlMode, ...baseTask
    };
  });

  const summaryDetails = {
    mode: `Multi-Account Parallel Batch (${activeTargets.length} Creators -> ${workerCount} Worker${workerCount === 1 ? '' : 's'})`,
    accountId: activeTargets[0]?.id ?? 0, accountsCount: activeTargets.length,
    accountIds: activeTargets.map((p) => p.id), runnersAssigned: matrixTasks.length
  };
  return { matrixTasks, summaryDetails, crawlMode, maxPages, targetAccounts: activeTargets };
}

export function buildModeBSingleAccountPlan({
  accRow,
  rawCrawlMode = '',
  validatedMaxPages = null,
  laneBudget,
  baseTask,
  ciRedact = false,
  exceedsBoardCompactThreshold = false
}) {
  const crawlMode = rawCrawlMode || 'sharded_boards';
  const isPulseOnlyDispatch = crawlMode === 'pulse_only';
  const maxPages = isPulseOnlyDispatch ? 1 : (validatedMaxPages ?? 1000);
  const effectivePinWorkload = isPulseOnlyDispatch ? 1 : Math.max(Math.max(0, Number(accRow.total_pins) || 0), maxPages * 25);
  const workerCount = resolveOptionAShardCount({
    workload: effectivePinWorkload,
    itemsPerShard: isPulseOnlyDispatch ? 80 : 5000,
    minShards: 1,
    maxShards: laneBudget.maxShards
  });

  const matrixTasks = Array.from({ length: workerCount }, (_, idx) => {
    const displayLabel = formatOpaqueShardLabel({ slot: idx + 1, total: workerCount, entityLabel: 'Creator', entityId: accRow.id, extra: crawlMode });
    return {
      mode: 'single_account_swarm', target_account: ciRedact ? '' : accRow.username,
      display_label: displayLabel, account_name: `Creator #${accRow.id}`,
      account_id: accRow.id, account_ids: String(accRow.id), all_account_ids: String(accRow.id), accounts_count: 1,
      compact_matrix: exceedsBoardCompactThreshold,
      worker_index: idx, worker_slot: idx + 1, worker_total: workerCount, max_pages: maxPages, crawl_mode: crawlMode, ...baseTask
    };
  });

  const summaryDetails = {
    mode: `Single-Account Distributed Swarm (${workerCount} Worker${workerCount === 1 ? '' : 's'})`,
    targetAccount: `Creator #${accRow.id}`, accountId: accRow.id, runnersAssigned: matrixTasks.length
  };
  return { matrixTasks, summaryDetails, crawlMode, maxPages, targetAccounts: [accRow] };
}

export function compactCreatorMatrixTasks(tasks = []) {
  return tasks.map((t) => ({
    ...t,
    target_account: '',
    target_boards: '',
    account_id: t.mode === 'single_account_swarm' ? t.account_id : null,
    account_ids: t.mode === 'single_account_swarm' ? t.account_ids : '',
    all_account_ids: t.mode === 'single_account_swarm' ? t.all_account_ids : '',
    compact_matrix: true
  }));
}

/**
 * Evaluates Stage 2 inline fast-path eligibility (`<= 5` creators, `<= 25` tracked pins,
 * `<= 2` full_sweep due, and `pulse_only` or `maxPages <= 3`). Defaults OFF when
 * `CREATOR_INLINE_FASTPATH` is unset and no `runInlineWorkerFn` is injected.
 */
export function shouldRunCreatorInlineFastPath({
  env = process.env,
  runInlineWorkerFn = null,
  creatorsCount = 0,
  activeTrackedPinsCount = 0,
  fullSweepDueCreators = 0,
  crawlMode = 'refresh',
  maxPages = 1000
} = {}) {
  const rawFlag = String(env?.CREATOR_INLINE_FASTPATH ?? '').trim().toLowerCase();
  const enabled = rawFlag === 'false'
    ? false
    : (rawFlag === 'true' || typeof runInlineWorkerFn === 'function');
  if (!enabled) return false;

  const count = Number(creatorsCount || 0);
  if (!Number.isFinite(count) || count < 1 || count > CREATOR_INLINE_MAX_CREATORS) return false;

  const trackedPins = Number(activeTrackedPinsCount || 0);
  if (!Number.isFinite(trackedPins) || trackedPins > CREATOR_INLINE_MAX_TRACKED_PINS) return false;

  const fullSweepDue = Number(fullSweepDueCreators || 0);
  if (!Number.isFinite(fullSweepDue) || fullSweepDue > CREATOR_INLINE_MAX_FULL_SWEEP_DUE) return false;

  const normMode = String(crawlMode || '').trim().toLowerCase();
  const pages = Number(maxPages);
  return normMode === 'pulse_only' || (Number.isFinite(pages) && pages > 0 && pages <= CREATOR_INLINE_MAX_PAGES);
}

/**
 * Executes Stage 1 worker crawl + Stage 2 consolidation inline inside Stage 0 for small
 * creator batches (`1..5`), emitting `ran_inline=true`, `task_count=0`, `matrix_tasks=[]`.
 */
export async function executeCreatorInlineFastPath({
  sql,
  env = process.env,
  signal = null,
  mode,
  targetAccounts = [],
  rawTargetAccount = '',
  targetBoards = '',
  personalBoardsOnly = true,
  workspaceId = null,
  folderId = null,
  crawlMode = 'refresh',
  maxPages = 3,
  telemetryCounts = {},
  githubOutputPath = null,
  stepSummaryPath = null,
  runInlineWorkerFn = null,
  consolidateFn,
  pruneDeadZeroOneCreatorsFn
}) {
  const accountIds = targetAccounts
    .map((a) => Number(a?.id))
    .filter((id) => Number.isInteger(id) && id > 0);
  const idsCsv = accountIds.join(',');

  const inlineWorkerEnv = {
    ...env,
    MODE: mode,
    WORKSPACE_ID: workspaceId !== null ? String(workspaceId) : 'all',
    FOLDER_ID: folderId !== null ? String(folderId) : '',
    COMPACT_MATRIX: 'false',
    ACCOUNT_ID: accountIds[0] != null ? String(accountIds[0]) : '',
    ACCOUNT_IDS: idsCsv,
    ALL_ACCOUNT_IDS: idsCsv,
    WORKER_INDEX: '0',
    WORKER_TOTAL: '1',
    CRAWL_MODE: crawlMode,
    MAX_PAGES: String(maxPages),
    PERSONAL_BOARDS_ONLY: personalBoardsOnly ? 'true' : 'false',
    TARGET_ACCOUNT: mode === 'creator_sweep' ? '' : (rawTargetAccount || ''),
    TARGET_BOARDS: targetBoards || '',
    FORCE_REFRESH: String(env?.FORCE_REFRESH || 'false'),
    TRIGGER_SOURCE: String(env?.TRIGGER_SOURCE || 'manual'),
    ...(stepSummaryPath ? { GITHUB_STEP_SUMMARY: stepSummaryPath } : {})
  };

  console.log(
    `\n[⚡] Stage 0 Inline Fast-Path engaged: mode=${mode}, creators=${targetAccounts.length}, ` +
    `crawlMode=${crawlMode}, maxPages=${maxPages} (1 VM total, skipping Stage 1/2 fan-out).`
  );

  const workerFn = typeof runInlineWorkerFn === 'function' ? runInlineWorkerFn : runCreatorVelocityWorker;
  const inlineWorkerResult = await workerFn({ sql, signal, env: inlineWorkerEnv });

  const inlineConsolidateEnv = {
    ...env,
    MODE: mode,
    WORKSPACE_ID: workspaceId !== null ? String(workspaceId) : 'all',
    TARGET_ACCOUNT: rawTargetAccount || '',
    STAGE1_RESULT: 'success',
    ...(stepSummaryPath ? { GITHUB_STEP_SUMMARY: stepSummaryPath } : {})
  };
  const inlineConsolidateResult = await consolidateFn({
    sql,
    env: inlineConsolidateEnv,
    pruneDeadZeroOneCreatorsFn
  });

  await emitFleetDispatchOutputs({
    mode,
    matrixTasks: [],
    githubOutputPath,
    extraOutputs: { ran_inline: 'true' },
    label: 'Creator fleet matrix_tasks'
  });

  if (stepSummaryPath) {
    appendStepSummary(
      `\n> ⚡ **Stage 0 Inline Fast-Path**: executed **${targetAccounts.length}** creator(s) inline in Stage 0 (\`mode=${mode}\`, \`ran_inline=true\`, \`task_count=0\`).\n`,
      stepSummaryPath
    );
  }

  console.log('\n================================================================');
  console.log(`✅ CREATOR FLEET INLINE FAST-PATH COMPLETE (mode=${mode}, creators=${targetAccounts.length}, tasks=0, ran_inline=true)`);
  console.log('================================================================');

  return {
    mode,
    taskCount: 0,
    matrixTasks: [],
    ranInline: true,
    ...telemetryCounts,
    inlineWorkerResult,
    inlineConsolidateResult
  };
}
