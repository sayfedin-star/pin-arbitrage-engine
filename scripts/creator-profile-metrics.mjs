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
import {
  fetchUserResource,
  randomJitterMs,
  sleep
} from '../src/core/pinterest/index.mjs';
import {
  markCompetitorRemoved404,
  pruneDeadZeroOneCreators
} from '../src/modules/creators/competitors-crud.mjs';
import { Semaphore } from '../src/utils.mjs';
import { redactSecrets } from '../src/http/security-and-response.mjs';
import { redactCreator } from '../src/lib/ci-redaction.mjs';
import {
  CREATOR_PROFILE_NEG_DEAD_TTL_SECONDS,
  CREATOR_PROFILE_NEG_TRANSIENT_TTL_SECONDS,
  classifyFetchedCreatorProfile,
  upsertCreatorProfileNegCacheBatch,
  upsertCreatorNonBusinessCacheBatch,
  stampCreatorProfileAttemptedBatch
} from '../src/modules/fanout/creator-metrics-due-sql.mjs';
import {
  clampInt,
  parseBoolFlag,
  parseOptionalPositiveInt,
  parseOptionalWorkspaceId,
  toPositiveIntOrNull
} from './lib/fleet-matrix.mjs';
import {
  parseCliFlags,
  runFleetLifecycle,
  runSettledFatalSafe,
  writeGitHubOutput
} from './lib/fleet-runner.mjs';
import {
  MAX_CREATOR_METRICS_SHARDS,
  buildCreatorProfileMetricRecord,
  computeCreatorMetricsShardCount,
  countDueCreatorMetricsTargets,
  loadDueCreatorMetricsTargets,
  loadCreatorHistoryBaselinesBatch,
  upsertCreatorProfileMetricsBatch
} from './lib/creator-profile-metrics-queries.mjs';

const VALID_MODES = new Set(['due_only', 'workspace_sync', 'force_all']);

function parseCliArgs(argv = process.argv.slice(2), env = process.env) {
  const { flags } = parseCliFlags(argv, { booleanFlags: ['plan', 'force', 'force-refresh'] });
  const rawMode = String(flags.mode ?? env.CREATOR_METRICS_MODE ?? 'due_only').trim().toLowerCase();
  const mode = VALID_MODES.has(rawMode) ? rawMode : 'due_only';
  const plan = parseBoolFlag(flags.plan, false);
  const workspaceId = parseOptionalWorkspaceId(flags['workspace-id'] ?? flags.workspace_id ?? env.WORKSPACE_ID);
  const folderId = parseOptionalPositiveInt(flags['folder-id'] ?? flags.folder_id ?? env.FOLDER_ID, 'FOLDER_ID');
  const forceRefresh = parseBoolFlag(flags['force-refresh'] ?? flags.force ?? env.FORCE_REFRESH, false) || mode === 'force_all';
  const triggerSource = String(flags['trigger-source'] ?? env.TRIGGER_SOURCE ?? 'manual').trim().toLowerCase() || 'manual';

  const workerTotal = clampInt(flags['worker-total'] ?? flags['shard-total'] ?? env.WORKER_TOTAL, 1, 1, MAX_CREATOR_METRICS_SHARDS);
  const workerIndex = clampInt(flags['worker-index'] ?? flags['shard-index'] ?? env.WORKER_INDEX, 0, 0, workerTotal - 1);
  const concurrency = clampInt(flags.concurrency ?? env.CONCURRENCY, 6, 1, 10);

  return {
    plan, mode, workspaceId, folderId, forceRefresh,
    triggerSource, workerIndex, workerTotal, concurrency
  };
}

async function runPlan(sql, cfg) {
  const dueCount = await countDueCreatorMetricsTargets(sql, {
    workspaceId: cfg.workspaceId,
    folderId: cfg.folderId,
    forceAll: cfg.forceRefresh
  });
  const shardCount = computeCreatorMetricsShardCount(dueCount);
  const shards = Array.from({ length: shardCount }, (_, idx) => ({
    worker_index: idx,
    worker_total: shardCount,
    shard_slot: idx + 1
  }));
  const hasDue = dueCount > 0 && shardCount > 0;
  await writeGitHubOutput('has_due', hasDue ? 'true' : 'false');
  await writeGitHubOutput('due_count', String(dueCount));
  await writeGitHubOutput('shard_count', String(shardCount));
  await writeGitHubOutput('shards', JSON.stringify(shards));
  console.log(
    `[CreatorProfileMetrics:Plan] mode=${cfg.mode} ws=${cfg.workspaceId ?? 'all'} folder=${cfg.folderId ?? 'all'} ` +
    `trigger=${cfg.triggerSource} force=${cfg.forceRefresh} due=${dueCount} shards=${shardCount} (max=${MAX_CREATOR_METRICS_SHARDS})`
  );
}

async function pruneDeadEntriesWatchlistSafe(sql, deadEntries) {
  if (!Array.isArray(deadEntries) || deadEntries.length === 0) {
    return { deletedCount: 0, protectedCount: 0, deletedHandles: [] };
  }
  const byReason = new Map();
  for (const item of deadEntries) {
    const id = toPositiveIntOrNull(item?.id);
    if (id === null) continue;
    const reason = item?.deadReason === 'not_found' ? 'not_found' : 'inactive';
    if (!byReason.has(reason)) byReason.set(reason, new Set());
    byReason.get(reason).add(id);
  }
  let deletedCount = 0;
  let protectedCount = 0;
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
    for (const username of (res?.deleted_usernames || [])) {
      if (username) deletedHandles.push({ username, status: deadReason });
    }
  }
  return { deletedCount, protectedCount, deletedHandles };
}

async function runWorker(sql, cfg, { fetchUserResourceFn = fetchUserResource, skipJitter = false } = {}) {
  const targets = await loadDueCreatorMetricsTargets(sql, {
    workspaceId: cfg.workspaceId,
    folderId: cfg.folderId,
    forceAll: cfg.forceRefresh,
    workerIndex: cfg.workerIndex,
    workerTotal: cfg.workerTotal
  });

  console.log(
    `[CreatorProfileMetrics] Shard ${cfg.workerIndex + 1}/${cfg.workerTotal} ` +
    `(mode=${cfg.mode}, ws=${cfg.workspaceId ?? 'all'}, folder=${cfg.folderId ?? 'all'}, targets=${targets.length}, conc=${cfg.concurrency})`
  );
  if (targets.length === 0) return;

  const existingIds = targets.map((t) => toPositiveIntOrNull(t.id)).filter((id) => id !== null);
  const historyMap = await loadCreatorHistoryBaselinesBatch(sql, existingIds);

  const sem = new Semaphore(cfg.concurrency);
  const flushSem = new Semaphore(1);
  const buffer = [];
  const deadExisting = [];
  const tombstone404Existing = [];
  const personalExistingIds = [];
  const nonBusinessCacheEntries = [];
  const negCacheEntries = [];
  const transientExistingIds = [];
  let hydrated = 0;
  let deadNewSkipped = 0;
  let errors = 0;
  let ceilingGuardHits = 0;
  const BATCH_SIZE = 75;

  const flushChunk = async (chunk) => {
    if (!chunk || chunk.length === 0) return;
    await flushSem.run(async () => {
      hydrated += await upsertCreatorProfileMetricsBatch(sql, chunk);
    });
  };
  const recordNeg = (username, status, ttlSeconds) => negCacheEntries.push({ username, status, ttlSeconds });

  await runSettledFatalSafe(targets.map((acc) => sem.run(async () => {
    try {
      const res = await fetchUserResourceFn(acc.username, '');
      if (!res?.ok) {
        const rawStatus = Number(res?.httpStatus ?? res?.status ?? 0);
        if (res?.notFound === true || rawStatus === 404 || rawStatus === 410) {
          const httpStatus = rawStatus === 410 ? 410 : 404;
          if (acc.id) {
            tombstone404Existing.push({ id: acc.id, username: acc.username, httpStatus });
          } else {
            deadNewSkipped += 1;
            nonBusinessCacheEntries.push({ handle: acc.username, classification: 'not_found', is_personal_account: false, httpStatus });
            recordNeg(acc.username, 'not_found', CREATOR_PROFILE_NEG_DEAD_TTL_SECONDS);
          }
        } else {
          errors += 1;
          if (acc.id) transientExistingIds.push(acc.id);
          else recordNeg(acc.username, 'transient_error', CREATOR_PROFILE_NEG_TRANSIENT_TTL_SECONDS);
        }
        return;
      }

      const classified = classifyFetchedCreatorProfile(res, acc.username);
      if (classified.classification === 'personal') {
        if (acc.id) personalExistingIds.push(acc.id);
        else deadNewSkipped += 1;
        nonBusinessCacheEntries.push(classified);
        recordNeg(acc.username, 'personal', CREATOR_PROFILE_NEG_DEAD_TTL_SECONDS);
        return;
      }
      if (!acc.id && !classified.eligible) {
        deadNewSkipped += 1;
        if (classified.shouldCache30d) nonBusinessCacheEntries.push(classified);
        recordNeg(acc.username, classified.classification || 'inactive', CREATOR_PROFILE_NEG_DEAD_TTL_SECONDS);
        return;
      }

      const hist = acc.id ? (historyMap.get(acc.id) || {}) : {};
      const built = buildCreatorProfileMetricRecord(acc, res, hist, { mode: 'metrics' });
      if (built.dead) {
        if (acc.id) deadExisting.push({ id: acc.id, username: acc.username, deadReason: 'inactive' });
        else { deadNewSkipped += 1; recordNeg(acc.username, 'inactive', CREATOR_PROFILE_NEG_DEAD_TTL_SECONDS); }
        return;
      }
      if (built.ceilingSuppressed) ceilingGuardHits += 1;
      buffer.push(built.record);
      if (buffer.length >= BATCH_SIZE) await flushChunk(buffer.splice(0, BATCH_SIZE));
    } catch (err) {
      if (isFatalPgSqlError(err)) throw err;
      errors += 1;
      if (acc.id) transientExistingIds.push(acc.id);
      else recordNeg(acc.username, 'transient_error', CREATOR_PROFILE_NEG_TRANSIENT_TTL_SECONDS);
      console.warn(
        `[CreatorProfileMetrics] Warning for ${redactCreator(acc.username, { id: acc.id })}:`,
        redactSecrets(err?.message || String(err))
      );
    } finally {
      if (!skipJitter) await sleep(randomJitterMs(100, 220));
    }
  })));

  if (buffer.length > 0) await flushChunk(buffer.splice(0, buffer.length));

  if (personalExistingIds.length > 0) {
    await sql`
      UPDATE competitor_profiles
      SET profile_status = 'personal', last_synced_at = NOW(), updated_at = NOW()
      WHERE id = ANY(${[...new Set(personalExistingIds)]}::int[]);
    `;
  }
  const tombStats = await markCompetitorRemoved404(sql, { entries: tombstone404Existing });
  const pruneStats = await pruneDeadEntriesWatchlistSafe(sql, deadExisting);
  for (const pruned of pruneStats.deletedHandles) {
    recordNeg(pruned.username, pruned.status || 'inactive', CREATOR_PROFILE_NEG_DEAD_TTL_SECONDS);
  }
  const attemptedStamped = await stampCreatorProfileAttemptedBatch(sql, transientExistingIds);
  const nonBizCached = await upsertCreatorNonBusinessCacheBatch(sql, nonBusinessCacheEntries);
  const negCached = await upsertCreatorProfileNegCacheBatch(sql, negCacheEntries);
  console.log(
    `[CreatorProfileMetrics] Done shard ${cfg.workerIndex + 1}/${cfg.workerTotal}: ` +
    `hydrated=${hydrated}, ceilingGuarded=${ceilingGuardHits}, tombstoned404=${tombStats.tombstoned_count}, deadPruned=${pruneStats.deletedCount}, ` +
    `watchlistProtected=${pruneStats.protectedCount}, deadNewSkipped=${deadNewSkipped}, ` +
    `nonBizCached=${nonBizCached}, negCached=${negCached}, attemptedStamped=${attemptedStamped}, errors=${errors}`
  );
}

export {
  parseCliArgs as parseCliArgsForTest,
  runWorker as runWorkerForTest
};

const isDirectRun = Boolean(
  process.argv[1] && (
    fileURLToPath(import.meta.url) === path.resolve(process.argv[1]) ||
    process.argv[1].endsWith('creator-profile-metrics.mjs')
  )
);

if (isDirectRun) {
  runFleetLifecycle(
    'creator-profile-metrics',
    async ({ sql }) => {
      const cfg = parseCliArgs(process.argv.slice(2), process.env);
      if (cfg.plan) await runPlan(sql, cfg);
      else await runWorker(sql, cfg);
    },
    {
      sqlOptions: { max: clampInt(process.env.PG_POOL_MAX, 1, 1, 4) },
      leaseReadyTimeoutMs: 4000,
      skipStartupJitter: true
    }
  ).catch((err) => {
    console.error('[CreatorProfileMetrics] Fatal:', redactSecrets(err?.message || String(err)));
    process.exit(1);
  });
}
