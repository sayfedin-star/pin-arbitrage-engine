#!/usr/bin/env node
/**
 * scripts/creator-profile-metrics.mjs
 *
 * Prong 1 Dedicated Zero-Cookie Creator Profile Metrics CLI & Shard Planner.
 * - Zero cookies, zero board sweeps, zero `workspace_watchlist` writes.
 * - Hydrates public profile header metrics, suppresses `10,000,001` (10M+) ceiling anomalies,
 *   writes `competitor_history_snapshots`, and runs Watchlist-safe dead `0/0` & `1/1` pruning.
 * - Scoped 1-to-1 with orphan-creator reapers to accepted/active discovery surfaces,
 *   strictly excluding raw unpromoted `candidate_graph_nodes`.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isFatalPgSqlError } from '../src/db/retry.mjs';
import { fetchUserResource, globalPinterestCircuitBreaker, randomJitterMs, sleep } from '../src/core/pinterest/index.mjs';
import { markCompetitorRemoved404, markExistingCreatorsPersonalChurn, pruneDeadZeroOneCreators } from '../src/modules/creators/competitors-crud.mjs';
import { Semaphore, sliceItemsForShard } from '../src/utils.mjs';
import { redactSecrets } from '../src/http/security-and-response.mjs';
import { redactCreator } from '../src/lib/ci-redaction.mjs';
import {
  CREATOR_PROFILE_NEG_DEAD_TTL_SECONDS, CREATOR_PROFILE_NEG_TRANSIENT_TTL_SECONDS,
  classifyFetchedCreatorProfile, isExistingBusinessProfileRow, upsertCreatorProfileNegCacheBatch,
  upsertCreatorNonBusinessCacheBatch, stampCreatorProfileAttemptedBatch
} from '../src/modules/workspaces/creator-metrics-due-sql.mjs';
import { clampInt, parseBoolFlag, parseOptionalPositiveInt, parseOptionalWorkspaceId, toPositiveIntOrNull } from './lib/fleet-matrix.mjs';
import { parseCliFlags, runFleetLifecycle, runSettledFatalSafe, writeGitHubOutput } from './lib/fleet-runner.mjs';
import { getSystemSettings, resolveEffectiveDailyFreshnessCap } from '../src/modules/system/system-settings-store.mjs';
import { resolveFleetLaneBudget } from '../src/lib/fleet-lane-budget.mjs';
import { syncStage0OvernightHeartbeatOrCap } from '../src/modules/overnight/overnight-collision-guard.mjs';
import {
  CREATOR_METRICS_MANIFEST_CACHE_KIND, CREATOR_METRICS_SOFT_WALL_CLOCK_MS,
  buildCreatorMetricsManifestKey, saveCreatorMetricsManifestSnapshot, loadCreatorMetricsManifestSnapshot
} from './lib/creator-profile-metrics-manifest.mjs';
import { finalizeSingleShardManifestSafe } from './lib/trends-cache-manifest-ssot.mjs';
import { runCreatorMetricsFinalize } from './lib/creator-profile-metrics-links.mjs';
import {
  MAX_CREATOR_METRICS_SHARDS, buildCreatorProfileMetricRecord, computeCreatorMetricsShardCount,
  collectDueCreatorMetricsUsernames, loadCreatorMetricsTargetsByUsernames, loadDueCreatorMetricsTargets,
  loadCreatorHistoryBaselinesBatch, upsertCreatorProfileMetricsBatch
} from './lib/creator-profile-metrics-queries.mjs';

const VALID_MODES = new Set(['due_only', 'workspace_sync', 'force_all']);

function parseCliArgs(argv = process.argv.slice(2), env = process.env) {
  const { flags } = parseCliFlags(argv, { booleanFlags: ['plan', 'finalize', 'skip-autolink', 'force', 'force-refresh', 'enforce-daily-freshness-cap'] });
  const rawMode = String(flags.mode ?? env.CREATOR_METRICS_MODE ?? 'due_only').trim().toLowerCase();
  const mode = VALID_MODES.has(rawMode) ? rawMode : 'due_only';
  const [plan, finalize] = [parseBoolFlag(flags.plan, false), parseBoolFlag(flags.finalize, false)];
  const skipAutoLink = parseBoolFlag(flags['skip-autolink'] ?? flags.skip_autolink ?? env.SKIP_AUTOLINK, false);
  const workspaceId = parseOptionalWorkspaceId(flags['workspace-id'] ?? flags.workspace_id ?? env.WORKSPACE_ID);
  const folderId = parseOptionalPositiveInt(flags['folder-id'] ?? flags.folder_id ?? env.FOLDER_ID, 'FOLDER_ID');
  const forceRefresh = parseBoolFlag(flags['force-refresh'] ?? flags.force ?? env.FORCE_REFRESH, false) || mode === 'force_all';
  const rawCap = flags['enforce-daily-freshness-cap'] ?? flags.enforce_daily_freshness_cap;
  const enforceDailyFreshnessCap = rawCap === undefined ? undefined : (parseBoolFlag(rawCap, false) ? true : (['false', '0', 'no', 'off'].includes(String(rawCap).trim().toLowerCase()) ? false : undefined));
  const triggerSource = String(flags['trigger-source'] ?? env.TRIGGER_SOURCE ?? 'manual').trim().toLowerCase() || 'manual';
  const manifestKey = String(flags['manifest-key'] ?? flags.manifest_key ?? env.MANIFEST_KEY ?? '').trim();
  const softWallClockMs = clampInt(flags['soft-wall-clock-ms'] ?? flags.soft_wall_clock_ms ?? env.CREATOR_METRICS_SOFT_WALL_CLOCK_MS ?? env.SOFT_WALL_CLOCK_MS, CREATOR_METRICS_SOFT_WALL_CLOCK_MS, 1000, 120 * 60 * 1000);
  const workerTotal = clampInt(flags['worker-total'] ?? flags['shard-total'] ?? env.WORKER_TOTAL, 1, 1, MAX_CREATOR_METRICS_SHARDS);
  const workerIndex = clampInt(flags['worker-index'] ?? flags['shard-index'] ?? env.WORKER_INDEX, 0, 0, workerTotal - 1);
  const concurrency = clampInt(flags.concurrency ?? env.CONCURRENCY, 6, 1, 10);
  return { plan, finalize, skipAutoLink, mode, workspaceId, folderId, forceRefresh, enforceDailyFreshnessCap, triggerSource, manifestKey, softWallClockMs, workerIndex, workerTotal, concurrency, env };
}

async function runPlan(sql, cfg) {
  const effEnv = cfg.env || process.env;
  const enforceDailyFreshnessCap = resolveEffectiveDailyFreshnessCap(await getSystemSettings(sql), { env: effEnv, explicitOverride: cfg.enforceDailyFreshnessCap });
  const dueUsernames = await collectDueCreatorMetricsUsernames(sql, { workspaceId: cfg.workspaceId, folderId: cfg.folderId, forceAll: cfg.forceRefresh, enforceDailyFreshnessCap });
  const dueCount = dueUsernames.length;
  const baseBudget = resolveFleetLaneBudget({ workflow: 'creator_metrics', triggerSource: cfg.triggerSource, env: effEnv });
  const shouldSyncOvernight = cfg.triggerSource === 'overnight' || dueCount > 0;
  const overnightSync = shouldSyncOvernight
    ? await syncStage0OvernightHeartbeatOrCap(sql, {
        stage: 'creator_profile_metrics', workflowFile: 'creator-profile-metrics.yml',
        triggerSource: cfg.triggerSource, workspaceScope: cfg.workspaceId ?? 'all',
        githubRunId: effEnv.GITHUB_RUN_ID || null, baseMaxShards: baseBudget.maxShards
      })
    : { maxShards: baseBudget.maxShards, capped: false };
  const budget = { ...baseBudget, maxShards: overnightSync.maxShards };
  const shardCount = computeCreatorMetricsShardCount(dueCount, { triggerSource: cfg.triggerSource, maxShards: overnightSync.capped ? overnightSync.maxShards : null, env: effEnv });
  const shards = Array.from({ length: shardCount }, (_, idx) => ({ worker_index: idx, worker_total: shardCount, shard_slot: idx + 1 }));
  const hasDue = dueCount > 0 && shardCount > 0;
  let manifestKey = '';
  if (hasDue) {
    manifestKey = buildCreatorMetricsManifestKey({ mode: cfg.mode, workspaceId: cfg.workspaceId, folderId: cfg.folderId });
    await saveCreatorMetricsManifestSnapshot(sql, {
      key: manifestKey, usernames: dueUsernames, mode: cfg.mode,
      workspaceId: cfg.workspaceId, folderId: cfg.folderId
    });
  }
  await writeGitHubOutput('has_due', hasDue ? 'true' : 'false');
  await writeGitHubOutput('due_count', String(dueCount));
  await writeGitHubOutput('shard_count', String(shardCount));
  await writeGitHubOutput('shards', JSON.stringify(shards));
  await writeGitHubOutput('manifest_key', manifestKey);
  console.log(
    `[CreatorProfileMetrics:Plan] mode=${cfg.mode} ws=${cfg.workspaceId ?? 'all'} folder=${cfg.folderId ?? 'all'} ` +
    `trigger=${cfg.triggerSource} lane=${budget.lane} force=${cfg.forceRefresh} due=${dueCount} ` +
    `shards=${shardCount}/${budget.maxShards} manifest=${manifestKey || 'none'}`
  );
  return { hasDue, dueCount, shardCount, shards, manifestKey, lane: budget.lane, maxShards: budget.maxShards };
}

async function pruneDeadEntriesWatchlistSafe(sql, deadEntries) {
  if (!Array.isArray(deadEntries) || deadEntries.length === 0) {
    return { deletedCount: 0, protectedCount: 0, strikeRecordedCount: 0, deletedHandles: [] };
  }
  const byReason = new Map();
  for (const item of deadEntries) {
    const id = toPositiveIntOrNull(item?.id);
    if (id === null) continue;
    const reason = item?.deadReason === 'not_found' ? 'not_found' : 'inactive';
    if (!byReason.has(reason)) byReason.set(reason, new Set());
    byReason.get(reason).add(id);
  }
  let [deletedCount, protectedCount, strikeRecordedCount] = [0, 0, 0];
  const deletedHandles = [];
  for (const [deadReason, idSet] of byReason.entries()) {
    const res = await pruneDeadZeroOneCreators(sql, {
      competitorIds: [...idSet].sort((a, b) => a - b),
      includeUnsynced: true,
      confirmedDead: true,
      deadReason,
      workspaceId: null
    });
    deletedCount += Number(res?.deleted_count || 0);
    protectedCount += Array.isArray(res?.protected_ids) ? res.protected_ids.length : 0;
    strikeRecordedCount += Array.isArray(res?.strike_recorded_ids) ? res.strike_recorded_ids.length : 0;
    for (const username of (res?.deleted_usernames || [])) {
      if (username) deletedHandles.push({ username, status: deadReason });
    }
  }
  return { deletedCount, protectedCount, strikeRecordedCount, deletedHandles };
}

async function runWorker(sql, cfg, { fetchUserResourceFn = fetchUserResource, circuitBreaker = globalPinterestCircuitBreaker, skipJitter = false, signal = null } = {}) {
  let targets = null;
  let usedManifest = false;
  if (cfg.manifestKey) {
    const manifestUsers = await loadCreatorMetricsManifestSnapshot(sql, { key: cfg.manifestKey });
    if (Array.isArray(manifestUsers)) {
      usedManifest = true;
      const shardUsers = sliceItemsForShard(manifestUsers, cfg.workerIndex, cfg.workerTotal);
      targets = await loadCreatorMetricsTargetsByUsernames(sql, shardUsers);
    }
  }
  if (!targets) {
    const enforceDailyFreshnessCap = resolveEffectiveDailyFreshnessCap(await getSystemSettings(sql), { env: cfg.env || process.env, explicitOverride: cfg.enforceDailyFreshnessCap });
    targets = await loadDueCreatorMetricsTargets(sql, { workspaceId: cfg.workspaceId, folderId: cfg.folderId, forceAll: cfg.forceRefresh, enforceDailyFreshnessCap, workerIndex: cfg.workerIndex, workerTotal: cfg.workerTotal });
  }

  console.log(
    `[CreatorProfileMetrics] Shard ${cfg.workerIndex + 1}/${cfg.workerTotal} ` +
    `(mode=${cfg.mode}, ws=${cfg.workspaceId ?? 'all'}, folder=${cfg.folderId ?? 'all'}, targets=${targets.length}, conc=${cfg.concurrency}, manifest=${cfg.manifestKey ? 'snapshot' : 'live'})`
  );
  if (targets.length === 0) {
    await finalizeSingleShardManifestSafe(sql, {
      cacheKind: CREATOR_METRICS_MANIFEST_CACHE_KIND,
      key: cfg.manifestKey, workerTotal: cfg.workerTotal, usedManifest, signal, logTag: 'CreatorProfileMetrics'
    });
    return { hydrated: 0, batchesFlushed: 0, softWallClockHit: false, errors: 0, watchlistProtected: 0 };
  }

  const existingIds = targets.map((t) => toPositiveIntOrNull(t.id)).filter((id) => id !== null);
  const historyMap = await loadCreatorHistoryBaselinesBatch(sql, existingIds);

  const sem = new Semaphore(cfg.concurrency);
  const BATCH_SIZE = 75;
  const wallLimitMs = Number.isFinite(Number(cfg.softWallClockMs)) && Number(cfg.softWallClockMs) > 0
    ? Number(cfg.softWallClockMs)
    : CREATOR_METRICS_SOFT_WALL_CLOCK_MS;
  const deadlineMs = wallLimitMs > 0 ? (Date.now() + wallLimitMs) : null;

  let [hydrated, deadNewSkipped, errors, hardErrors, ceilingGuardHits] = [0, 0, 0, 0, 0];
  let [tombstoned404, deadPruned, watchlistProtected, strikeRecorded, personalChurned, personalUnlinked] = [0, 0, 0, 0, 0, 0];
  let [nonBizCached, negCached, attemptedStamped, batchesFlushed, circuitBreakerDeferred] = [0, 0, 0, 0, 0];
  let [softWallClockHit, circuitOpenStopped, circuitOpenWarned] = [false, false, false];
  const isCircuitOpen = () => Boolean(circuitBreaker?.isOpen?.());
  const noteCircuitOpen = (context = '') => {
    circuitOpenStopped = true;
    if (!circuitOpenWarned) {
      circuitOpenWarned = true;
      const remMs = Number(circuitBreaker?.getRemainingCooldownMs?.() ?? 0);
      const remSec = Number.isFinite(remMs) && remMs > 0 ? Math.max(1, Math.ceil(remMs / 1000)) : null;
      console.warn(
        `[CreatorProfileMetrics] Pinterest www circuit breaker is OPEN${remSec !== null ? ` (${remSec}s cooldown)` : ''}` +
        `${context ? ` ${context}` : ''} — deferring remaining targets without cooldown stamping.`
      );
    }
  };

  for (let offset = 0; offset < targets.length; offset += BATCH_SIZE) {
    if (signal?.aborted) break;
    if (circuitOpenStopped || isCircuitOpen()) {
      circuitBreakerDeferred += (targets.length - offset);
      noteCircuitOpen(`at ${offset}/${targets.length}`);
      break;
    }
    if (deadlineMs && Date.now() >= deadlineMs) {
      softWallClockHit = true;
      console.warn(`[CreatorProfileMetrics] Soft wall-clock budget reached after ${offset}/${targets.length} target(s) — exiting cleanly.`);
      break;
    }

    const batchTargets = targets.slice(offset, offset + BATCH_SIZE);
    const [batchPositive, batchDeadExisting, batchTombstone404, batchPersonalIds] = [[], [], [], []];
    const [batchNonBiz, batchNeg, batchTransientIds] = [[], [], []];
    const batchPersonalMeta = new Map();
    const recordNeg = (username, status, ttlSeconds) => batchNeg.push({ username, status, ttlSeconds });

    await runSettledFatalSafe(batchTargets.map((acc) => sem.run(async () => {
      if (signal?.aborted) return;
      if (circuitOpenStopped || isCircuitOpen()) {
        circuitBreakerDeferred += 1;
        noteCircuitOpen(`at ${offset}/${targets.length}`);
        return;
      }
      try {
        const res = await fetchUserResourceFn(acc.username, '');
        if (!res?.ok) {
          const rawStatus = Number(res?.httpStatus ?? res?.status ?? 0);
          if (res?.notFound === true || rawStatus === 404 || rawStatus === 410) {
            const httpStatus = rawStatus === 410 ? 410 : 404;
            if (acc.id) {
              batchTombstone404.push({ id: acc.id, username: acc.username, httpStatus, source: res?.source || 'unknown' });
            } else {
              deadNewSkipped += 1;
              batchNonBiz.push({ handle: acc.username, classification: 'not_found', is_personal_account: false, httpStatus });
              recordNeg(acc.username, 'not_found', CREATOR_PROFILE_NEG_DEAD_TTL_SECONDS);
            }
          } else if (isCircuitOpen() || res?.circuitBreakerOpen === true) {
            circuitBreakerDeferred += 1;
            noteCircuitOpen(`after ${redactCreator(acc.username, { id: acc.id })}`);
          } else {
            errors += 1;
            if (!(rawStatus === 429 || res?.rate_limited === true)) hardErrors += 1;
            if (acc.id) batchTransientIds.push(acc.id);
            else recordNeg(acc.username, 'transient_error', CREATOR_PROFILE_NEG_TRANSIENT_TTL_SECONDS);
          }
          return;
        }

        const isExistingBiz = isExistingBusinessProfileRow(acc);
        const classified = classifyFetchedCreatorProfile(res, acc.username, { isExistingBusinessProfile: isExistingBiz });
        if (classified.classification === 'personal') {
          if (acc.id) {
            batchPersonalIds.push(acc.id);
            if (isExistingBiz) batchPersonalMeta.set(acc.id, { username: acc.username, classified });
            else { batchNonBiz.push(classified); recordNeg(acc.username, 'personal', CREATOR_PROFILE_NEG_DEAD_TTL_SECONDS); }
          } else {
            deadNewSkipped += 1;
            batchNonBiz.push(classified);
            recordNeg(acc.username, 'personal', CREATOR_PROFILE_NEG_DEAD_TTL_SECONDS);
          }
          return;
        }
        if (classified.classification === 'dead_shell' || (!acc.id && !classified.eligible)) {
          if (acc.id) {
            if (isExistingBiz) batchDeadExisting.push({ id: acc.id, username: acc.username, deadReason: 'inactive' });
          } else {
            deadNewSkipped += 1;
            if (classified.shouldCache30d) batchNonBiz.push(classified);
            recordNeg(acc.username, classified.classification || 'inactive', CREATOR_PROFILE_NEG_DEAD_TTL_SECONDS);
          }
          return;
        }

        const hist = acc.id ? (historyMap.get(acc.id) || {}) : {};
        const built = buildCreatorProfileMetricRecord(acc, res, hist, { mode: 'metrics' });
        if (built.dead) {
          if (acc.id) batchDeadExisting.push({ id: acc.id, username: acc.username, deadReason: 'inactive' });
          else { deadNewSkipped += 1; recordNeg(acc.username, 'inactive', CREATOR_PROFILE_NEG_DEAD_TTL_SECONDS); }
          return;
        }
        if (built.ceilingSuppressed) ceilingGuardHits += 1;
        batchPositive.push(built.record);
      } catch (err) {
        if (isFatalPgSqlError(err)) throw err;
        if (err?.code === 'CIRCUIT_BREAKER_OPEN' || err?.name === 'CircuitBreakerOpenError' || isCircuitOpen()) {
          circuitBreakerDeferred += 1;
          noteCircuitOpen(`after ${redactCreator(acc.username, { id: acc.id })}`);
          return;
        }
        errors += 1;
        hardErrors += 1;
        if (acc.id) batchTransientIds.push(acc.id);
        else recordNeg(acc.username, 'transient_error', CREATOR_PROFILE_NEG_TRANSIENT_TTL_SECONDS);
        console.warn(`[CreatorProfileMetrics] Warning for ${redactCreator(acc.username, { id: acc.id })}:`, redactSecrets(err?.message || String(err)));
      } finally {
        if (!skipJitter && !signal?.aborted && !circuitOpenStopped && !isCircuitOpen()) await sleep(randomJitterMs(100, 220));
      }
    })));

    // Flush ALL positive records AND negative/personal/404/dead/transient cooldowns INSIDE every 75-row batch
    if (batchPositive.length > 0) hydrated += await upsertCreatorProfileMetricsBatch(sql, batchPositive, { forceRefresh: cfg.forceRefresh });
    if (batchPersonalIds.length > 0) {
      const churnStats = await markExistingCreatorsPersonalChurn(sql, batchPersonalIds);
      personalChurned += Number(churnStats?.churned_count || 0);
      personalUnlinked += Number(churnStats?.unlinked_count || 0);
      strikeRecorded += Number(churnStats?.strike_recorded_count || 0);
      for (const cid of (churnStats?.churned_ids || [])) {
        const meta = batchPersonalMeta.get(cid);
        if (meta) { batchNonBiz.push(meta.classified); recordNeg(meta.username, 'personal', CREATOR_PROFILE_NEG_DEAD_TTL_SECONDS); }
      }
    }
    if (batchTombstone404.length > 0) {
      const tombStats = await markCompetitorRemoved404(sql, { entries: batchTombstone404 });
      tombstoned404 += Number(tombStats?.tombstoned_count || 0);
      strikeRecorded += Number(tombStats?.strike_recorded_count || 0);
      const [tombSet, sameDaySet] = [new Set(tombStats?.tombstoned_ids || []), new Set(tombStats?.same_day_skipped_ids || [])];
      for (const e of batchTombstone404) {
        console.log(`[CreatorProfileMetrics] 404/410 Creator #${e.id} httpStatus=${e.httpStatus} source=${e.source} outcome=${tombSet.has(e.id) ? 'removed_404' : (sameDaySet.has(e.id) ? 'same_day_skipped' : 'strike_recorded')}`);
      }
    }
    if (batchDeadExisting.length > 0) {
      const pruneStats = await pruneDeadEntriesWatchlistSafe(sql, batchDeadExisting);
      deadPruned += pruneStats.deletedCount;
      watchlistProtected += pruneStats.protectedCount;
      strikeRecorded += pruneStats.strikeRecordedCount;
      for (const pruned of pruneStats.deletedHandles) recordNeg(pruned.username, pruned.status || 'inactive', CREATOR_PROFILE_NEG_DEAD_TTL_SECONDS);
    }
    if (batchTransientIds.length > 0) attemptedStamped += await stampCreatorProfileAttemptedBatch(sql, batchTransientIds);
    if (batchNonBiz.length > 0) nonBizCached += await upsertCreatorNonBusinessCacheBatch(sql, batchNonBiz);
    if (batchNeg.length > 0) negCached += await upsertCreatorProfileNegCacheBatch(sql, batchNeg);
    batchesFlushed += 1;
  }

  let autoLinked = 0;
  if (!cfg.skipAutoLink && !cfg.manifestKey && hydrated > 0 && !signal?.aborted) {
    autoLinked = Number((await runCreatorMetricsFinalize(sql, cfg))?.linked || 0);
  }
  console.log(
    `[CreatorProfileMetrics] Done shard ${cfg.workerIndex + 1}/${cfg.workerTotal}: ` +
    `hydrated=${hydrated}, autoLinked=${autoLinked}, ceilingGuarded=${ceilingGuardHits}, tombstoned404=${tombstoned404}, deadPruned=${deadPruned}, ` +
    `strikeRecorded=${strikeRecorded}, watchlistProtected=${watchlistProtected}, personalChurned=${personalChurned}, personalUnlinked=${personalUnlinked}, deadNewSkipped=${deadNewSkipped}, ` +
    `nonBizCached=${nonBizCached}, negCached=${negCached}, attemptedStamped=${attemptedStamped}, circuitDeferred=${circuitBreakerDeferred}, errors=${errors}, batches=${batchesFlushed}` +
    `${softWallClockHit ? ' [soft-wall-clock]' : ''}${circuitOpenStopped ? ' [circuit-breaker-open]' : ''}`
  );
  const hasHardFailure = circuitOpenStopped ? (hardErrors > 0) : (errors > 0);
  const hasProgress = hydrated > 0 || tombstoned404 > 0 || deadPruned > 0 || watchlistProtected > 0 || strikeRecorded > 0 || personalChurned > 0 || deadNewSkipped > 0 || nonBizCached > 0;
  if (hasHardFailure && !hasProgress && !signal?.aborted) {
    throw new Error(`Creator profile metrics shard ${cfg.workerIndex + 1}/${cfg.workerTotal} failed 100% of targets (0 hydrated, errors=${errors}, targets=${targets.length})`);
  }
  await finalizeSingleShardManifestSafe(sql, {
    cacheKind: CREATOR_METRICS_MANIFEST_CACHE_KIND,
    key: cfg.manifestKey, workerTotal: cfg.workerTotal, usedManifest, signal, logTag: 'CreatorProfileMetrics'
  });
  return {
    hydrated, autoLinked, batchesFlushed, softWallClockHit, circuitBreakerOpen: circuitOpenStopped, circuitBreakerDeferred,
    negCached, nonBizCached, personalChurned, tombstoned404, deadPruned, watchlistProtected, strikeRecorded, deadNewSkipped, errors
  };
}

export {
  parseCliArgs as parseCliArgsForTest,
  runPlan as runPlanForTest,
  runWorker as runWorkerForTest,
  runCreatorMetricsFinalize as runFinalizeForTest
};

const isDirectRun = Boolean(
  process.argv[1] && (
    fileURLToPath(import.meta.url) === path.resolve(process.argv[1]) ||
    process.argv[1].endsWith('creator-profile-metrics.mjs')
  )
);

if (isDirectRun) {
  const cliCfg = parseCliArgs(process.argv.slice(2), process.env);
  runFleetLifecycle(
    'creator-profile-metrics',
    async ({ sql, signal }) => {
      if (cliCfg.plan) await runPlan(sql, cliCfg);
      else if (cliCfg.finalize) await runCreatorMetricsFinalize(sql, cliCfg);
      else await runWorker(sql, cliCfg, { signal });
    },
    {
      sqlOptions: {
        ...(cliCfg.plan ? { applicationName: 'creator-profile-metrics-plan' } : (cliCfg.finalize ? { applicationName: 'creator-profile-metrics-finalize' } : {})),
        max: clampInt(process.env.PG_POOL_MAX, 1, 1, 4),
        connection: { statement_timeout: 120000 }
      },
      worker: { workerIndex: cliCfg.workerIndex, workerTotal: cliCfg.workerTotal, defaultTotal: 1 },
      overnightHeartbeat: { triggerSource: cliCfg.triggerSource, workspaceScope: cliCfg.workspaceId ?? 'all', immediate: !cliCfg.plan && !cliCfg.finalize },
      leaseReadyTimeoutMs: 4000,
      skipStartupJitter: cliCfg.plan || cliCfg.finalize
    }
  ).catch((err) => {
    console.error('[CreatorProfileMetrics] Fatal:', redactSecrets(err?.message || String(err)));
    process.exit(1);
  });
}
