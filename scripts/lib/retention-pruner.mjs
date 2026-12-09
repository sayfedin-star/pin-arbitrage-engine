/**
 * scripts/lib/retention-pruner.mjs
 *
 * Layer-6 Pure-JS/SQL Batched Sliding-Window Telemetry Retention Pruner (`< 220 LOC`).
 * Invoked strictly during global all-workspace Stage-2 consolidation sweeps (`mode === 'keyword_sweep'`,
 * wildcard/empty `TARGET_KEYWORD`, `workspaceId === null`).
 *
 * Sacred Invariants:
 * - Strictly preserves `MIN(recorded_date)` Day-1 anchor baseline row per `pin_id` in
 *   `pins_daily_metrics` forever (required by Pulse, Campaign Tracking, and Pin Dossier).
 * - Batched `LIMIT 5000` deletes with bounded per-table batch budget to avoid long locks or WAL spikes.
 * - Never touches `universal_master_pins`, `workspace_settings`, cookies, active SERP rows,
 *   or permanent `'interest_taxonomy'` dictionary rows in `trends_cache` (exempted in `purgeExpiredTrendsCache`).
 */

import { purgeExpiredVisualCache } from '../../src/modules/keywords/visual-lens-cache.mjs';
import { purgeExpiredTrendsCache } from '../../src/modules/keywords/trends-cache.mjs';

export const RETENTION_DEFAULTS = Object.freeze({
  batchSize: 5000,
  maxBatchesPerTable: 20,
  visualCacheBatchLimit: 10_000,
  pdmRetentionDays: 95,
  serpDisplacedDays: 60,
  guestUnresolvedDisplacedDays: 45,
  promotedInactiveDays: 45,
  newbornTerminalRunsDays: 60,
  competitorSnapshotsDays: 90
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
  const visualCacheBatchLimit = Math.max(100, Number(options.visualCacheBatchLimit) || RETENTION_DEFAULTS.visualCacheBatchLimit);
  const pdmDays = Math.max(30, Number(options.pdmRetentionDays) || RETENTION_DEFAULTS.pdmRetentionDays);
  const serpDisplacedDays = Math.max(14, Number(options.serpDisplacedDays) || RETENTION_DEFAULTS.serpDisplacedDays);
  const guestUnresolvedDays = Math.max(14, Number(options.guestUnresolvedDisplacedDays) || RETENTION_DEFAULTS.guestUnresolvedDisplacedDays);
  const promotedDays = Math.max(14, Number(options.promotedInactiveDays) || RETENTION_DEFAULTS.promotedInactiveDays);
  const newbornRunsDays = Math.max(14, Number(options.newbornTerminalRunsDays) || RETENTION_DEFAULTS.newbornTerminalRunsDays);
  const compSnapsDays = Math.max(30, Number(options.competitorSnapshotsDays) || RETENTION_DEFAULTS.competitorSnapshotsDays);

  let visualCachePurged = 0;
  try {
    visualCachePurged = Number(await purgeExpiredVisualCache(sql, visualCacheBatchLimit)) || 0;
    if (visualCachePurged > 0) console.log(`  ✓ Purged ${visualCachePurged} expired visual search cache entries.`);
  } catch (err) {
    console.warn('[retention-pruner] visual cache warning:', err?.message || String(err));
  }

  let trendsCachePurged = 0;
  try {
    trendsCachePurged = Number(await purgeExpiredTrendsCache(sql)) || 0;
    if (trendsCachePurged > 0) console.log(`  ✓ Purged ${trendsCachePurged} expired trends cache entries.`);
  } catch (err) {
    console.warn('[retention-pruner] trends cache warning:', err?.message || String(err));
  }

  // 1. pins_daily_metrics (> 95d) STRICTLY preserving MIN(recorded_date) Day-1 anchor baseline per pin_id forever
  const pdmRes = await runBatchedDelete(
    (lim) => sql`
      WITH doomed AS (
        SELECT pdm.pin_id, pdm.recorded_date
        FROM pins_daily_metrics pdm
        WHERE pdm.recorded_date < ((NOW() AT TIME ZONE 'UTC')::date - ${pdmDays}::int)
          AND pdm.recorded_date > (
            SELECT MIN(p2.recorded_date)
            FROM pins_daily_metrics p2
            WHERE p2.pin_id = pdm.pin_id
          )
        LIMIT ${lim}
      )
      DELETE FROM pins_daily_metrics target
      USING doomed d
      WHERE target.pin_id = d.pin_id
        AND target.recorded_date = d.recorded_date
      RETURNING target.pin_id;
    `,
    { batchSize, maxBatchesPerTable, label: 'pins_daily_metrics' }
  );

  // 2. Displaced keyword_serp_positions (> 60d)
  const kspRes = await runBatchedDelete(
    (lim) => sql`
      WITH doomed AS (
        SELECT ksp.workspace_id, ksp.keyword_id, ksp.pin_id
        FROM keyword_serp_positions ksp
        WHERE ksp.is_displaced = TRUE
          AND COALESCE(ksp.displaced_date, ksp.updated_at) < NOW() - (${serpDisplacedDays}::int * INTERVAL '1 day')
        LIMIT ${lim}
      )
      DELETE FROM keyword_serp_positions target
      USING doomed d
      WHERE target.workspace_id = d.workspace_id
        AND target.keyword_id = d.keyword_id
        AND target.pin_id = d.pin_id
      RETURNING target.pin_id;
    `,
    { batchSize, maxBatchesPerTable, label: 'keyword_serp_positions' }
  );

  // 3. Displaced keyword_serp_guest_unresolved (> 45d)
  const ksguRes = await runBatchedDelete(
    (lim) => sql`
      WITH doomed AS (
        SELECT ksgu.workspace_id, ksgu.keyword_id, ksgu.image_signature
        FROM keyword_serp_guest_unresolved ksgu
        WHERE ksgu.is_displaced = TRUE
          AND COALESCE(ksgu.displaced_date, ksgu.last_seen_at) < NOW() - (${guestUnresolvedDays}::int * INTERVAL '1 day')
        LIMIT ${lim}
      )
      DELETE FROM keyword_serp_guest_unresolved target
      USING doomed d
      WHERE target.workspace_id = d.workspace_id
        AND target.keyword_id = d.keyword_id
        AND target.image_signature = d.image_signature
      RETURNING target.image_signature;
    `,
    { batchSize, maxBatchesPerTable, label: 'keyword_serp_guest_unresolved' }
  );

  // 4. Inactive keyword_serp_promoted_pins (> 45d)
  const ksppRes = await runBatchedDelete(
    (lim) => sql`
      WITH doomed AS (
        SELECT kspp.workspace_id, kspp.keyword_id, kspp.ad_identity_key
        FROM keyword_serp_promoted_pins kspp
        WHERE kspp.is_active_latest = FALSE
          AND kspp.last_seen_at < NOW() - (${promotedDays}::int * INTERVAL '1 day')
        LIMIT ${lim}
      )
      DELETE FROM keyword_serp_promoted_pins target
      USING doomed d
      WHERE target.workspace_id = d.workspace_id
        AND target.keyword_id = d.keyword_id
        AND target.ad_identity_key = d.ad_identity_key
      RETURNING target.ad_identity_key;
    `,
    { batchSize, maxBatchesPerTable, label: 'keyword_serp_promoted_pins' }
  );

  // 5. Terminal newborn_runs (> 60d, ON DELETE SET NULL on workspace_newborn_pins & CASCADE on newborn_run_candidates)
  const nrunsRes = await runBatchedDelete(
    (lim) => sql`
      WITH doomed AS (
        SELECT nr.id
        FROM newborn_runs nr
        WHERE nr.status IN ('completed', 'failed', 'cancelled')
          AND nr.started_at < NOW() - (${newbornRunsDays}::int * INTERVAL '1 day')
        LIMIT ${lim}
      )
      DELETE FROM newborn_runs target
      USING doomed d
      WHERE target.id = d.id
      RETURNING target.id;
    `,
    { batchSize, maxBatchesPerTable, label: 'newborn_runs' }
  );

  // 6. competitor_history_snapshots (> 90d)
  const chsRes = await runBatchedDelete(
    (lim) => sql`
      WITH doomed AS (
        SELECT chs.id
        FROM competitor_history_snapshots chs
        WHERE chs.recorded_date < ((NOW() AT TIME ZONE 'UTC')::date - ${compSnapsDays}::int)
        LIMIT ${lim}
      )
      DELETE FROM competitor_history_snapshots target
      USING doomed d
      WHERE target.id = d.id
      RETURNING target.id;
    `,
    { batchSize, maxBatchesPerTable, label: 'competitor_history_snapshots' }
  );

  const summary = {
    visual_cache: visualCachePurged,
    trends_cache: trendsCachePurged,
    pins_daily_metrics: pdmRes.deleted,
    keyword_serp_positions: kspRes.deleted,
    keyword_serp_guest_unresolved: ksguRes.deleted,
    keyword_serp_promoted_pins: ksppRes.deleted,
    newborn_runs: nrunsRes.deleted,
    competitor_history_snapshots: chsRes.deleted
  };
  const totalPruned = Object.values(summary).reduce((acc, n) => acc + n, 0);
  if (totalPruned > 0) {
    console.log(`  ✓ Telemetry retention prune summary: ${JSON.stringify(summary)}`);
  }
  return summary;
}
