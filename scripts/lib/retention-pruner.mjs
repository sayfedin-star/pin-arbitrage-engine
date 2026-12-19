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

  const pdmRes = await runBatchedDelete((lim) => deletePinsDailyMetricsBatch(sql, { pdmDays, lim }), opts('pins_daily_metrics'));
  const ksdhRes = await runBatchedDelete((lim) => deleteKeywordSerpDailyHistoryBatch(sql, { serpHistoryDays, lim }), opts('keyword_serp_daily_history'));
  const kpphRes = await runBatchedDelete((lim) => deleteKeywordPopularPinsHistoryBatch(sql, { popularPinsHistoryDays, lim }), opts('keyword_popular_pins_history'));
  const keRes = await runBatchedDelete((lim) => deleteStaleKeywordExpansionsBatch(sql, { keywordExpansionsDays, lim }), opts('keyword_expansions'));
  const kspRes = await runBatchedDelete((lim) => deleteDisplacedSerpPositionsBatch(sql, { serpDisplacedDays, lim }), opts('keyword_serp_positions'));
  const ksguRes = await runBatchedDelete((lim) => deleteDisplacedGuestUnresolvedBatch(sql, { guestUnresolvedDays, lim }), opts('keyword_serp_guest_unresolved'));
  const ksppRes = await runBatchedDelete((lim) => deleteInactivePromotedPinsBatch(sql, { promotedDays, lim }), opts('keyword_serp_promoted_pins'));
  const wnpNullRes = await runBatchedDelete((lim) => nullifyPrunableNewbornPinLastRunBatch(sql, { newbornRunsDays, lim }), opts('workspace_newborn_pins_last_run'));
  const nrunsRes = await runBatchedDelete((lim) => deleteTerminalNewbornRunsBatch(sql, { newbornRunsDays, lim }), opts('newborn_runs'));
  const chsRes = await runBatchedDelete((lim) => deleteCompetitorHistorySnapshotsBatch(sql, { compSnapsDays, lim }), opts('competitor_history_snapshots'));
  const wkBatchesRes = await runBatchedDelete((lim) => pruneWorkspaceKeywordIntakeBatches(sql, { intakeBatchDays, maxIntakeBatches, lim }), opts('workspace_keywords_intake_batches'));
  const tkMetaRes = await runBatchedDelete((lim) => pruneTrackedKeywordIntakeMetaBatch(sql, { intakeBatchDays, lim }), opts('tracked_keywords_intake_meta'));
  const pitRes = await runBatchedDelete((lim) => deleteExpiredUnmappedTaxonomyBatch(sql, { lim }), opts('pinterest_interest_taxonomy'));

  const summary = {
    trends_cache: trendsCachePurged,
    pinterest_interest_taxonomy: pitRes.deleted,
    pins_daily_metrics: pdmRes.deleted,
    keyword_serp_daily_history: ksdhRes.deleted,
    keyword_popular_pins_history: kpphRes.deleted,
    keyword_expansions: keRes.deleted,
    keyword_serp_positions: kspRes.deleted,
    keyword_serp_guest_unresolved: ksguRes.deleted,
    keyword_serp_promoted_pins: ksppRes.deleted,
    workspace_newborn_pins_last_run_nullified: wnpNullRes.deleted,
    newborn_runs: nrunsRes.deleted,
    competitor_history_snapshots: chsRes.deleted,
    workspace_keywords_intake_batches: wkBatchesRes.deleted,
    tracked_keywords_intake_meta: tkMetaRes.deleted
  };
  const totalPruned = Object.values(summary).reduce((acc, n) => acc + n, 0);
  if (totalPruned > 0) {
    console.log(`  ✓ Telemetry retention prune summary: ${JSON.stringify(summary)}`);
  }
  return summary;
}
