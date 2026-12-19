/**
 * scripts/lib/retention-pruner.mjs
 *
 * Layer-6 Pure-JS/SQL Batched Sliding-Window Telemetry Retention Pruner (`<= 418 NL`).
 * Invoked strictly during global all-workspace Stage-2 consolidation sweeps (`mode === 'keyword_sweep'`,
 * wildcard/empty `TARGET_KEYWORD`, `workspaceId === null`).
 *
 * Sacred Invariants:
 * - Strictly preserves global `MIN(recorded_date)` AND every workspace's Day-1 PDM anchor
 *   baseline row per `(workspace_id, pin_id)` in `pins_daily_metrics` forever (`WS1 === WSN`).
 * - Propagates fatal PostgreSQL SQLSTATE errors (`22*`/`23*`/`42*`) immediately via `isFatalPgSqlError`.
 * - Batch-nullifies `workspace_newborn_pins.last_run_id` strictly BEFORE deleting terminal `newborn_runs`.
 * - Never touches `universal_master_pins`, `workspace_settings`, cookies, active SERP rows,
 *   `'queued_newborn'`/`'tracked_keyword'` expansions, or mapped rows (`mapped = TRUE`) in `pinterest_interest_taxonomy`.
 */

import { Semaphore } from '../../src/utils.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { purgeExpiredTrendsCache } from '../../src/modules/keywords/trends-cache.mjs';
import {
  INTAKE_BATCH_RETENTION_DAYS,
  MAX_INTAKE_BATCHES_PER_ROW
} from '../../src/modules/keywords/intake-helpers.mjs';
import {
  deletePinsDailyMetricsBatch,
  deleteKeywordSerpDailyHistoryBatch,
  deleteKeywordPopularPinsHistoryBatch,
  deleteStaleKeywordExpansionsBatch,
  deleteDisplacedSerpPositionsBatch,
  deleteDisplacedGuestUnresolvedBatch,
  deleteInactivePromotedPinsBatch,
  nullifyPrunableNewbornPinLastRunBatch,
  deleteTerminalNewbornRunsBatch,
  deleteCompetitorHistorySnapshotsBatch,
  pruneWorkspaceKeywordIntakeBatches,
  pruneTrackedKeywordIntakeMetaBatch,
  deleteExpiredUnmappedTaxonomyBatch
} from './retention-pruner-queries.mjs';

const RETENTION_DEFAULTS = Object.freeze({
  batchSize: 5000,
  maxBatchesPerTable: 20,
  pdmRetentionDays: 95,
  serpDailyHistoryDays: 95,
  popularPinsHistoryDays: 95,
  keywordExpansionsDays: 45,
  serpDisplacedDays: 60,
  guestUnresolvedDisplacedDays: 14,
  promotedInactiveDays: 45,
  newbornTerminalRunsDays: 60,
  competitorSnapshotsDays: 90,
  intakeBatchRetentionDays: INTAKE_BATCH_RETENTION_DAYS,
  maxIntakeBatchesPerRow: MAX_INTAKE_BATCHES_PER_ROW
});

async function runBatchedDelete(runOneBatch, { batchSize, maxBatchesPerTable, label }) {
  let totalDeleted = 0;
  let batches = 0;
  try {
    for (let i = 0; i < maxBatchesPerTable; i++) {
      const deleted = await runOneBatch(batchSize);
      const count = Array.isArray(deleted) ? deleted.length : Math.max(0, Number(deleted) || 0);
      totalDeleted += count;
      batches += 1;
      if (count < batchSize) break;
    }
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    console.warn(`[retention-pruner] ${label} warning:`, err?.message || String(err));
  }
  return { deleted: totalDeleted, batches };
}

/**
 * Executes batched sliding-window telemetry retention pruning across time-series & cache tables.
 */
export async function runTelemetryRetentionPruner(sql, options = {}) {
  const batchSize = Math.max(1, Math.min(20_000, Number(options.batchSize) || RETENTION_DEFAULTS.batchSize));
  const maxBatchesPerTable = Math.max(1, Math.min(100, Number(options.maxBatchesPerTable) || RETENTION_DEFAULTS.maxBatchesPerTable));
  const pdmDays = Math.max(30, Number(options.pdmRetentionDays) || RETENTION_DEFAULTS.pdmRetentionDays);
  const serpHistoryDays = Math.max(30, Number(options.serpDailyHistoryDays) || RETENTION_DEFAULTS.serpDailyHistoryDays);
  const popularPinsHistoryDays = Math.max(30, Number(options.popularPinsHistoryDays) || RETENTION_DEFAULTS.popularPinsHistoryDays);
  const keywordExpansionsDays = Math.max(14, Number(options.keywordExpansionsDays) || RETENTION_DEFAULTS.keywordExpansionsDays);
  const serpDisplacedDays = Math.max(14, Number(options.serpDisplacedDays) || RETENTION_DEFAULTS.serpDisplacedDays);
  const guestUnresolvedDays = Math.max(7, Number(options.guestUnresolvedDisplacedDays) || RETENTION_DEFAULTS.guestUnresolvedDisplacedDays);
  const promotedDays = Math.max(14, Number(options.promotedInactiveDays) || RETENTION_DEFAULTS.promotedInactiveDays);
  const newbornRunsDays = Math.max(14, Number(options.newbornTerminalRunsDays) || RETENTION_DEFAULTS.newbornTerminalRunsDays);
  const compSnapsDays = Math.max(30, Number(options.competitorSnapshotsDays) || RETENTION_DEFAULTS.competitorSnapshotsDays);
  const intakeBatchDays = Math.max(1, Number(options.intakeBatchRetentionDays) || RETENTION_DEFAULTS.intakeBatchRetentionDays);
  const maxIntakeBatches = Math.max(1, Math.min(64, Number(options.maxIntakeBatchesPerRow) || RETENTION_DEFAULTS.maxIntakeBatchesPerRow));

  let trendsCachePurged = 0;
  try {
    trendsCachePurged = Number(await purgeExpiredTrendsCache(sql)) || 0;
    if (trendsCachePurged > 0) console.log(`  ✓ Purged ${trendsCachePurged} expired trends cache entries.`);
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    console.warn('[retention-pruner] trends cache warning:', err?.message || String(err));
  }

  const opts = (label) => ({ batchSize, maxBatchesPerTable, label });
  const isInsideTx = Boolean(sql && typeof sql.savepoint === 'function');
  const requestedConcurrency = Math.max(1, Math.min(6, Number(options.concurrency) || 3));
  const concurrency = isInsideTx ? 1 : requestedConcurrency;

  const summary = {
    trends_cache: trendsCachePurged,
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

  // Independent retention lanes with bounded parallelism (concurrency=1 inside PG transactions).
  // Strictly preserves causal chains:
  //   (a) nullifyPrunableNewbornPinLastRunBatch -> deleteTerminalNewbornRunsBatch
  //   (b) pruneWorkspaceKeywordIntakeBatches -> pruneTrackedKeywordIntakeMetaBatch
  const lanes = [
    async () => { summary.pins_daily_metrics = (await runBatchedDelete((lim) => deletePinsDailyMetricsBatch(sql, { pdmDays, lim }), opts('pins_daily_metrics'))).deleted; },
    async () => { summary.keyword_serp_daily_history = (await runBatchedDelete((lim) => deleteKeywordSerpDailyHistoryBatch(sql, { serpHistoryDays, lim }), opts('keyword_serp_daily_history'))).deleted; },
    async () => { summary.keyword_popular_pins_history = (await runBatchedDelete((lim) => deleteKeywordPopularPinsHistoryBatch(sql, { popularPinsHistoryDays, lim }), opts('keyword_popular_pins_history'))).deleted; },
    async () => { summary.keyword_expansions = (await runBatchedDelete((lim) => deleteStaleKeywordExpansionsBatch(sql, { keywordExpansionsDays, lim }), opts('keyword_expansions'))).deleted; },
    async () => { summary.keyword_serp_positions = (await runBatchedDelete((lim) => deleteDisplacedSerpPositionsBatch(sql, { serpDisplacedDays, lim }), opts('keyword_serp_positions'))).deleted; },
    async () => { summary.keyword_serp_guest_unresolved = (await runBatchedDelete((lim) => deleteDisplacedGuestUnresolvedBatch(sql, { guestUnresolvedDays, lim }), opts('keyword_serp_guest_unresolved'))).deleted; },
    async () => { summary.keyword_serp_promoted_pins = (await runBatchedDelete((lim) => deleteInactivePromotedPinsBatch(sql, { promotedDays, lim }), opts('keyword_serp_promoted_pins'))).deleted; },
    async () => {
      summary.workspace_newborn_pins_last_run_nullified = (await runBatchedDelete((lim) => nullifyPrunableNewbornPinLastRunBatch(sql, { newbornRunsDays, lim }), opts('workspace_newborn_pins_last_run'))).deleted;
      summary.newborn_runs = (await runBatchedDelete((lim) => deleteTerminalNewbornRunsBatch(sql, { newbornRunsDays, lim }), opts('newborn_runs'))).deleted;
    },
    async () => { summary.competitor_history_snapshots = (await runBatchedDelete((lim) => deleteCompetitorHistorySnapshotsBatch(sql, { compSnapsDays, lim }), opts('competitor_history_snapshots'))).deleted; },
    async () => {
      summary.workspace_keywords_intake_batches = (await runBatchedDelete((lim) => pruneWorkspaceKeywordIntakeBatches(sql, { intakeBatchDays, maxIntakeBatches, lim }), opts('workspace_keywords_intake_batches'))).deleted;
      summary.tracked_keywords_intake_meta = (await runBatchedDelete((lim) => pruneTrackedKeywordIntakeMetaBatch(sql, { intakeBatchDays, lim }), opts('tracked_keywords_intake_meta'))).deleted;
    },
    async () => { summary.pinterest_interest_taxonomy = (await runBatchedDelete((lim) => deleteExpiredUnmappedTaxonomyBatch(sql, { lim }), opts('pinterest_interest_taxonomy'))).deleted; }
  ];

  if (concurrency <= 1) {
    for (const lane of lanes) await lane();
  } else {
    const sem = new Semaphore(concurrency);
    const settled = await Promise.allSettled(lanes.map((lane) => sem.run(lane)));
    for (const res of settled) {
      if (res.status === 'rejected' && isFatalPgSqlError(res.reason)) throw res.reason;
    }
  }

  const totalPruned = Object.values(summary).reduce((acc, n) => acc + n, 0);
  if (totalPruned > 0) {
    console.log(`  ✓ Telemetry retention prune summary: ${JSON.stringify(summary)}`);
  }
  return summary;
}
