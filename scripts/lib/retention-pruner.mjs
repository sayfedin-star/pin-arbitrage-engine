/**
 * scripts/lib/retention-pruner.mjs
 *
 * Layer-6 3-Class Opt-In Telemetry Retention Pruner (`<= 418 NL`, 0 SCCs).
 * Supports both global all-workspace sweeps (maintenance/consolidate cron) and
 * workspace-scoped manual prunes (`POST /api/workspaces/retention/prune`, `dryRun: true|false`).
 *
 * 3-Class Policy (`WS1 === WSN`, 100% Data Preservation Default):
 * - Class A (ephemeral TTL caches/tokens): ALWAYS auto-cleaned in global sweeps regardless of
 *   `retention_enabled` (`trends_cache` batched `LIMIT 5000`, expired unmapped taxonomy, intake tokens).
 * - Class B (workspace-scoped history): pruned strictly for workspaces with `retention_enabled = TRUE`
 *   using each workspace's own `retention_days` (0 rows deleted for `retention_enabled = FALSE`).
 * - Class C (shared global history: `pins_daily_metrics`, `keyword_popular_pins_history`,
 *   `competitor_history_snapshots`): eligible ONLY IF every owning workspace has `retention_enabled = TRUE`
 *   AND `recorded_date < UTC today - MAX(owner.retention_days)` (or exclusively owned by target workspace
 *   in manual workspace mode), while preserving global `MIN(recorded_date)` + every owning workspace's Day-1 anchor.
 * - Uses monotonic ascending keyset cursors bounded by a 60s wall-clock budget (zero 100k/anchor stall ceiling).
 */

import { Semaphore } from '../../src/utils.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { parseStrictPositiveInt } from '../../src/lib/validators.mjs';
import { purgeExpiredTrendsCache } from '../../src/modules/keywords/trends-cache.mjs';
import {
  INTAKE_BATCH_RETENTION_DAYS,
  MAX_INTAKE_BATCHES_PER_ROW
} from '../../src/modules/keywords/intake-helpers.mjs';
import {
  deleteExpiredTrendsCacheBatch,
  deleteExpiredUnmappedTaxonomyBatch,
  pruneWorkspaceKeywordIntakeBatches,
  pruneTrackedKeywordIntakeMetaBatch
} from './retention-pruner-class-a-queries.mjs';
import {
  loadRetentionEnabledWorkspaces,
  loadWorkspaceRetentionPolicy,
  deleteKeywordSerpDailyHistoryBatch,
  deleteStaleKeywordExpansionsBatch,
  deleteDisplacedSerpPositionsBatch,
  deleteDisplacedGuestUnresolvedBatch,
  deleteInactivePromotedPinsBatch,
  nullifyPrunableNewbornPinLastRunBatch,
  deleteTerminalNewbornRunsBatch
} from './retention-pruner-queries.mjs';
import { prunePinsDailyMetricsBatch } from './retention-pruner-pdm-queries.mjs';
import {
  pruneKeywordPopularPinsHistoryBatch,
  pruneCompetitorHistorySnapshotsBatch
} from './retention-pruner-shared-queries.mjs';

const RETENTION_DEFAULTS = Object.freeze({
  batchSize: 5000,
  defaultRetentionDays: 95,
  timeBudgetMs: 60_000,
  intakeBatchRetentionDays: INTAKE_BATCH_RETENTION_DAYS,
  maxIntakeBatchesPerRow: MAX_INTAKE_BATCHES_PER_ROW
});

function clampRetentionDays(raw, fallback = RETENTION_DEFAULTS.defaultRetentionDays) {
  const n = Math.round(Number(raw));
  return Number.isFinite(n) ? Math.min(3650, Math.max(30, n)) : fallback;
}

function parseRowCount(res) {
  if (Array.isArray(res)) {
    if (res.length === 1 && res[0] && typeof res[0] === 'object' && 'cnt' in res[0]) {
      return Math.max(0, Number(res[0].cnt) || 0);
    }
    return res.length;
  }
  return Math.max(0, Number(res) || 0);
}

async function runBatchedDelete(runOneBatch, { batchSize, maxBatches, deadlineMs, dryRun, label, markExhausted }) {
  let totalAffected = 0;
  let batches = 0;
  try {
    if (dryRun) {
      const rows = await runOneBatch(batchSize);
      return { affected: parseRowCount(rows), batches: 1 };
    }
    while (batches < maxBatches) {
      if (Date.now() >= deadlineMs) {
        markExhausted();
        break;
      }
      const res = await runOneBatch(batchSize);
      const count = parseRowCount(res);
      totalAffected += count;
      batches += 1;
      if (count < batchSize) break;
    }
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    console.warn(`[retention-pruner] ${label} warning:`, err?.message || String(err));
  }
  return { affected: totalAffected, batches };
}

async function runKeysetBatchLoop(runOneBatch, extractNextCursor, { batchSize, maxBatches, deadlineMs, label, markExhausted }) {
  let totalAffected = 0;
  let batches = 0;
  let cursor = null;
  let prevCursorKey = null;
  try {
    while (batches < maxBatches) {
      if (Date.now() >= deadlineMs) {
        markExhausted();
        break;
      }
      const rows = await runOneBatch(batchSize, cursor);
      const row = Array.isArray(rows) ? rows[0] : null;
      batches += 1;
      if (!row || typeof row !== 'object') break;
      const affected = Math.max(0, Number(row.affected_count) || 0);
      const scanned = Math.max(0, Number(row.scanned_count) || 0);
      totalAffected += affected;
      if (scanned < batchSize) break;
      const next = extractNextCursor(row);
      if (!next || !next.key || next.key === prevCursorKey) break;
      prevCursorKey = next.key;
      cursor = next.cursor;
    }
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    console.warn(`[retention-pruner] ${label} warning:`, err?.message || String(err));
  }
  return { affected: totalAffected, batches };
}

async function executeLanes(lanes, concurrency) {
  if (concurrency <= 1) {
    for (const lane of lanes) await lane();
    return;
  }
  const sem = new Semaphore(concurrency);
  const settled = await Promise.allSettled(lanes.map((lane) => sem.run(lane)));
  for (const res of settled) {
    if (res.status === 'rejected' && isFatalPgSqlError(res.reason)) throw res.reason;
  }
}

/**
 * Executes 3-class retention pruning in either global sweep mode (`workspaceId: null`)
 * or workspace-scoped manual mode (`workspaceId: <positiveInt>, dryRun: true | false`).
 */
export async function runTelemetryRetentionPruner(sql, options = {}) {
  const targetWorkspaceId = options.workspaceId !== undefined && options.workspaceId !== null
    ? parseStrictPositiveInt(options.workspaceId)
    : null;
  if (options.workspaceId !== undefined && options.workspaceId !== null && !targetWorkspaceId) {
    throw Object.assign(new Error('Invalid workspaceId for retention pruner.'), { status: 400, statusCode: 400, code: 'BAD_REQUEST' });
  }
  const isWorkspaceScoped = targetWorkspaceId !== null;
  const dryRun = Boolean(options.dryRun === true);
  const batchSize = Math.max(1, Math.min(20_000, Number(options.batchSize) || RETENTION_DEFAULTS.batchSize));
  const maxBatches = options.maxBatchesPerTable !== undefined && options.maxBatchesPerTable !== null
    ? Math.max(1, Math.min(100_000, Math.trunc(Number(options.maxBatchesPerTable))))
    : Number.POSITIVE_INFINITY;
  const timeBudgetMs = Math.max(500, Math.min(300_000, Number(options.timeBudgetMs) || RETENTION_DEFAULTS.timeBudgetMs));
  const deadlineMs = Date.now() + timeBudgetMs;
  const intakeBatchDays = Math.max(1, Number(options.intakeBatchRetentionDays) || RETENTION_DEFAULTS.intakeBatchRetentionDays);
  const maxIntakeBatches = Math.max(1, Math.min(64, Number(options.maxIntakeBatchesPerRow) || RETENTION_DEFAULTS.maxIntakeBatchesPerRow));
  const isInsideTx = Boolean(sql && typeof sql.savepoint === 'function');
  const concurrency = isInsideTx ? 1 : Math.max(1, Math.min(6, Number(options.concurrency) || 3));

  let budgetExhausted = false;
  const markExhausted = () => { budgetExhausted = true; };

  const counts = {
    trends_cache: 0,
    pinterest_interest_taxonomy: 0,
    pins_daily_metrics: 0,
    keyword_serp_daily_history: 0,
    keyword_popular_pins_history: 0,
    keyword_expansions: 0,
    keyword_serp_positions: 0,
    keyword_serp_guest_unresolved: 0,
    keyword_serp_promoted_pins: 0,
    workspace_newborn_pins_last_run_nullified: 0,
    newborn_runs: 0,
    competitor_history_snapshots: 0,
    workspace_keywords_intake_batches: 0,
    tracked_keywords_intake_meta: 0
  };

  // Class A: Ephemeral TTL caches & intake tokens — ALWAYS cleaned in global sweep mode.
  if (!isWorkspaceScoped && !dryRun) {
    const classALanes = [
      async () => {
        const res = await runBatchedDelete(
          (lim) => deleteExpiredTrendsCacheBatch(sql, { lim }),
          { batchSize, maxBatches, deadlineMs, dryRun: false, label: 'trends_cache', markExhausted }
        );
        counts.trends_cache = res.affected;
        if (res.affected > 0) {
          try {
            await purgeExpiredTrendsCache(async () => []);
          } catch (err) {
            if (isFatalPgSqlError(err)) throw err;
            console.warn('[retention-pruner] trends cache memory clear warning:', err?.message || String(err));
          }
          console.log(`  ✓ Purged ${counts.trends_cache} expired trends cache entries.`);
        }
      },
      async () => {
        counts.pinterest_interest_taxonomy = (await runBatchedDelete(
          (lim) => deleteExpiredUnmappedTaxonomyBatch(sql, { lim }),
          { batchSize, maxBatches, deadlineMs, dryRun: false, label: 'pinterest_interest_taxonomy', markExhausted }
        )).affected;
      },
      async () => {
        counts.workspace_keywords_intake_batches = (await runBatchedDelete(
          (lim) => pruneWorkspaceKeywordIntakeBatches(sql, { intakeBatchDays, maxIntakeBatches, lim }),
          { batchSize, maxBatches, deadlineMs, dryRun: false, label: 'workspace_keywords_intake_batches', markExhausted }
        )).affected;
        counts.tracked_keywords_intake_meta = (await runBatchedDelete(
          (lim) => pruneTrackedKeywordIntakeMetaBatch(sql, { intakeBatchDays, lim }),
          { batchSize, maxBatches, deadlineMs, dryRun: false, label: 'tracked_keywords_intake_meta', markExhausted }
        )).affected;
      }
    ];
    await executeLanes(classALanes, concurrency);
  }

  // Determine opt-in eligibility & effective retention window for Class B + Class C.
  let enabledWorkspaceCount = 0;
  let effectiveRetentionDays = null;
  let minCutoffDays = RETENTION_DEFAULTS.defaultRetentionDays;
  let shouldRunHistoryPrune = false;

  const requireOptIn = Boolean(options.requireOptIn === true);
  if (isWorkspaceScoped) {
    const rows = await loadWorkspaceRetentionPolicy(sql, targetWorkspaceId);
    const row = Array.isArray(rows) ? rows[0] : null;
    const savedDays = clampRetentionDays(row?.retention_days, RETENTION_DEFAULTS.defaultRetentionDays);
    effectiveRetentionDays = options.retentionDays !== undefined && options.retentionDays !== null
      ? clampRetentionDays(options.retentionDays, savedDays)
      : savedDays;
    minCutoffDays = effectiveRetentionDays;
    enabledWorkspaceCount = row?.retention_enabled === true ? 1 : 0;
    shouldRunHistoryPrune = !requireOptIn || enabledWorkspaceCount > 0;
  } else {
    const enabledRows = await loadRetentionEnabledWorkspaces(sql);
    const enabledList = Array.isArray(enabledRows) ? enabledRows : [];
    enabledWorkspaceCount = enabledList.length;
    if (enabledWorkspaceCount > 0) {
      minCutoffDays = Math.min(...enabledList.map((r) => clampRetentionDays(r?.retention_days)));
      shouldRunHistoryPrune = true;
    }
  }

  if (shouldRunHistoryPrune) {
    const bOpts = (label) => ({ batchSize, maxBatches, deadlineMs, dryRun, label, markExhausted });
    const kOpts = (label) => ({ batchSize, maxBatches, deadlineMs, label, markExhausted });
    const classBArgs = { workspaceId: targetWorkspaceId, retentionDays: effectiveRetentionDays ?? minCutoffDays, dryRun };

    const historyLanes = [
      // Class B — workspace-scoped history tables
      async () => {
        counts.keyword_serp_daily_history = (await runBatchedDelete(
          (lim) => deleteKeywordSerpDailyHistoryBatch(sql, { ...classBArgs, lim }),
          bOpts('keyword_serp_daily_history')
        )).affected;
      },
      async () => {
        counts.keyword_expansions = (await runBatchedDelete(
          (lim) => deleteStaleKeywordExpansionsBatch(sql, { ...classBArgs, lim }),
          bOpts('keyword_expansions')
        )).affected;
      },
      async () => {
        counts.keyword_serp_positions = (await runBatchedDelete(
          (lim) => deleteDisplacedSerpPositionsBatch(sql, { ...classBArgs, lim }),
          bOpts('keyword_serp_positions')
        )).affected;
      },
      async () => {
        counts.keyword_serp_guest_unresolved = (await runBatchedDelete(
          (lim) => deleteDisplacedGuestUnresolvedBatch(sql, { ...classBArgs, lim }),
          bOpts('keyword_serp_guest_unresolved')
        )).affected;
      },
      async () => {
        counts.keyword_serp_promoted_pins = (await runBatchedDelete(
          (lim) => deleteInactivePromotedPinsBatch(sql, { ...classBArgs, lim }),
          bOpts('keyword_serp_promoted_pins')
        )).affected;
      },
      async () => {
        counts.workspace_newborn_pins_last_run_nullified = (await runBatchedDelete(
          (lim) => nullifyPrunableNewbornPinLastRunBatch(sql, { ...classBArgs, lim }),
          bOpts('workspace_newborn_pins_last_run')
        )).affected;
        counts.newborn_runs = (await runBatchedDelete(
          (lim) => deleteTerminalNewbornRunsBatch(sql, { ...classBArgs, lim }),
          bOpts('newborn_runs')
        )).affected;
      },
      // Class C — shared global history tables (keyset cursor + multi-workspace intersection + Day-1 anchors)
      async () => {
        counts.pins_daily_metrics = (await runKeysetBatchLoop(
          (lim, cur) => prunePinsDailyMetricsBatch(sql, {
            minCutoffDays,
            workspaceId: targetWorkspaceId,
            retentionDays: effectiveRetentionDays ?? minCutoffDays,
            lim,
            cursorDate: cur?.date || null,
            cursorPinId: cur?.pinId || null,
            dryRun
          }),
          (row) => (row.last_recorded_date && row.last_pin_id
            ? { key: `${row.last_recorded_date}|${row.last_pin_id}`, cursor: { date: String(row.last_recorded_date), pinId: String(row.last_pin_id) } }
            : null),
          kOpts('pins_daily_metrics')
        )).affected;
      },
      async () => {
        counts.keyword_popular_pins_history = (await runKeysetBatchLoop(
          (lim, cur) => pruneKeywordPopularPinsHistoryBatch(sql, {
            minCutoffDays,
            workspaceId: targetWorkspaceId,
            retentionDays: effectiveRetentionDays ?? minCutoffDays,
            lim,
            cursorDate: cur?.date || null,
            cursorKeywordId: cur?.keywordId ?? null,
            cursorCountry: cur?.country || null,
            cursorSlotRank: cur?.slotRank ?? null,
            dryRun
          }),
          (row) => (row.last_recorded_date && row.last_keyword_id != null && row.last_country && row.last_slot_rank != null
            ? {
                key: `${row.last_recorded_date}|${row.last_keyword_id}|${row.last_country}|${row.last_slot_rank}`,
                cursor: {
                  date: String(row.last_recorded_date),
                  keywordId: Number(row.last_keyword_id),
                  country: String(row.last_country).trim(),
                  slotRank: Number(row.last_slot_rank)
                }
              }
            : null),
          kOpts('keyword_popular_pins_history')
        )).affected;
      },
      async () => {
        counts.competitor_history_snapshots = (await runKeysetBatchLoop(
          (lim, cur) => pruneCompetitorHistorySnapshotsBatch(sql, {
            minCutoffDays,
            workspaceId: targetWorkspaceId,
            retentionDays: effectiveRetentionDays ?? minCutoffDays,
            lim,
            cursorDate: cur?.date || null,
            cursorId: cur?.id ?? null,
            dryRun
          }),
          (row) => (row.last_recorded_date && row.last_id != null
            ? { key: `${row.last_recorded_date}|${row.last_id}`, cursor: { date: String(row.last_recorded_date), id: Number(row.last_id) } }
            : null),
          kOpts('competitor_history_snapshots')
        )).affected;
      }
    ];
    await executeLanes(historyLanes, concurrency);
  }

  const classA = {
    trends_cache: counts.trends_cache,
    pinterest_interest_taxonomy: counts.pinterest_interest_taxonomy,
    workspace_keywords_intake_batches: counts.workspace_keywords_intake_batches,
    tracked_keywords_intake_meta: counts.tracked_keywords_intake_meta
  };
  const classB = {
    keyword_serp_daily_history: counts.keyword_serp_daily_history,
    keyword_expansions: counts.keyword_expansions,
    keyword_serp_positions: counts.keyword_serp_positions,
    keyword_serp_guest_unresolved: counts.keyword_serp_guest_unresolved,
    keyword_serp_promoted_pins: counts.keyword_serp_promoted_pins,
    newborn_runs: counts.newborn_runs
  };
  const classC = {
    pins_daily_metrics: counts.pins_daily_metrics,
    keyword_popular_pins_history: counts.keyword_popular_pins_history,
    competitor_history_snapshots: counts.competitor_history_snapshots
  };
  const nullified = {
    workspace_newborn_pins_last_run_nullified: counts.workspace_newborn_pins_last_run_nullified
  };
  const sumObj = (obj) => Object.values(obj).reduce((acc, n) => acc + n, 0);
  const classATotal = sumObj(classA);
  const classBTotal = sumObj(classB);
  const classCTotal = sumObj(classC);
  const totals = {
    class_a: classATotal,
    class_b: classBTotal,
    class_c: classCTotal,
    total: classATotal + classBTotal + classCTotal,
    nullified: counts.workspace_newborn_pins_last_run_nullified
  };

  if ((totals.total > 0 || totals.nullified > 0) && !dryRun) {
    console.log(`  ✓ Telemetry retention prune summary (${isWorkspaceScoped ? `ws=${targetWorkspaceId}` : 'global'}): ${JSON.stringify(counts)}`);
  }

  return {
    ...counts,
    mode: isWorkspaceScoped ? (requireOptIn ? 'workspace_sweep' : 'workspace_manual') : 'global_sweep',
    dry_run: dryRun,
    workspace_id: targetWorkspaceId,
    retention_days: effectiveRetentionDays,
    enabled_workspace_count: enabledWorkspaceCount,
    budget_exhausted: budgetExhausted,
    classes: { class_a: classA, class_b: classB, class_c: classC },
    nullified,
    totals
  };
}
