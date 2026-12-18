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
 *   or mapped dictionary rows (`mapped = TRUE`) in `pinterest_interest_taxonomy`
 *   (only expired `mapped = FALSE` rows in `pinterest_interest_taxonomy` are pruned).
 */

import { purgeExpiredTrendsCache } from '../../src/modules/keywords/trends-cache.mjs';
import {
  INTAKE_BATCH_RETENTION_DAYS,
  MAX_INTAKE_BATCHES_PER_ROW
} from '../../src/modules/keywords/intake-helpers.mjs';

const RETENTION_DEFAULTS = Object.freeze({
  batchSize: 5000,
  maxBatchesPerTable: 20,
  pdmRetentionDays: 95,
  serpDisplacedDays: 60,
  guestUnresolvedDisplacedDays: 45,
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
  const serpDisplacedDays = Math.max(14, Number(options.serpDisplacedDays) || RETENTION_DEFAULTS.serpDisplacedDays);
  const guestUnresolvedDays = Math.max(14, Number(options.guestUnresolvedDisplacedDays) || RETENTION_DEFAULTS.guestUnresolvedDisplacedDays);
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

  // 7. Prune stale/excess workspace_keywords.metadata.intake_batches (> 7d or > 16 entries)
  const wkBatchesRes = await runBatchedDelete(
    (lim) => sql`
      WITH candidates AS (
        SELECT wk.workspace_id, wk.keyword_id, wk.metadata
        FROM workspace_keywords wk
        WHERE jsonb_typeof(wk.metadata) = 'object'
          AND (
            (
              jsonb_typeof(wk.metadata->'intake_batches') = 'object'
              AND (
                (SELECT COUNT(*) FROM jsonb_object_keys(wk.metadata->'intake_batches')) > ${maxIntakeBatches}::int
                OR EXISTS (
                  SELECT 1
                  FROM jsonb_each(wk.metadata->'intake_batches') AS e(k, v)
                  WHERE jsonb_typeof(e.v) <> 'object'
                     OR CASE
                       WHEN (e.v->>'created_at') ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]'
                       THEN (e.v->>'created_at')::timestamptz < NOW() - (${intakeBatchDays}::int * INTERVAL '1 day')
                       ELSE TRUE
                     END
                )
              )
            )
            OR (
              wk.metadata ? 'intake_batch_id'
              AND (
                jsonb_typeof(wk.metadata->'intake_batches') <> 'object'
                OR NOT ((wk.metadata->'intake_batches') ? (wk.metadata->>'intake_batch_id'))
              )
              AND wk.updated_at < NOW() - (${intakeBatchDays}::int * INTERVAL '1 day')
            )
          )
        LIMIT ${lim}
      ),
      recomputed AS (
        SELECT
          c.workspace_id,
          c.keyword_id,
          c.metadata,
          COALESCE(
            (
              SELECT jsonb_object_agg(p.k, p.v)
              FROM (
                SELECT e.key AS k, e.value AS v
                FROM jsonb_each(
                  CASE WHEN jsonb_typeof(c.metadata->'intake_batches') = 'object' THEN c.metadata->'intake_batches' ELSE '{}'::jsonb END
                ) AS e(key, value)
                WHERE jsonb_typeof(e.value) = 'object'
                  AND CASE
                    WHEN (e.value->>'created_at') ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]'
                    THEN (e.value->>'created_at')::timestamptz >= NOW() - (${intakeBatchDays}::int * INTERVAL '1 day')
                    ELSE FALSE
                  END
                ORDER BY (
                  CASE
                    WHEN (e.value->>'created_at') ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]'
                    THEN (e.value->>'created_at')::timestamptz
                    ELSE NULL
                  END
                ) DESC NULLS LAST, e.key DESC
                LIMIT ${maxIntakeBatches}
              ) AS p
            ),
            '{}'::jsonb
          ) AS kept_batches
        FROM candidates c
      )
      UPDATE workspace_keywords target
      SET metadata = CASE
            WHEN r.kept_batches = '{}'::jsonb THEN
              (r.metadata - 'intake_batches') - 'intake_batch_id'
            WHEN (r.metadata ? 'intake_batch_id') AND NOT (r.kept_batches ? (r.metadata->>'intake_batch_id')) THEN
              jsonb_set(r.metadata - 'intake_batch_id', '{intake_batches}', r.kept_batches, true)
            ELSE
              jsonb_set(r.metadata, '{intake_batches}', r.kept_batches, true)
          END,
          updated_at = NOW()
      FROM recomputed r
      WHERE target.workspace_id = r.workspace_id
        AND target.keyword_id = r.keyword_id
      RETURNING target.keyword_id;
    `,
    { batchSize, maxBatchesPerTable, label: 'workspace_keywords_intake_batches' }
  );

  // 8. Prune stale intake_ws_<wid> keys on tracked_keywords.metadata (> 7d)
  const tkMetaRes = await runBatchedDelete(
    (lim) => sql`
      WITH candidates AS (
        SELECT tk.id, tk.metadata, tk.updated_at
        FROM tracked_keywords tk
        WHERE jsonb_typeof(tk.metadata) = 'object'
          AND EXISTS (
            SELECT 1
            FROM jsonb_each(tk.metadata) AS e(k, v)
            WHERE e.k ~ '^intake_ws_[1-9][0-9]*$'
              AND (
                CASE
                  WHEN jsonb_typeof(e.v) = 'object'
                    AND (e.v->>'created_at') ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]'
                  THEN (e.v->>'created_at')::timestamptz < NOW() - (${intakeBatchDays}::int * INTERVAL '1 day')
                  ELSE tk.updated_at < NOW() - (${intakeBatchDays}::int * INTERVAL '1 day')
                END
              )
          )
        LIMIT ${lim}
      ),
      cleaned AS (
        SELECT
          c.id,
          COALESCE(
            (
              SELECT jsonb_object_agg(e.key, e.value)
              FROM jsonb_each(c.metadata) AS e(key, value)
              WHERE NOT (
                e.key ~ '^intake_ws_[1-9][0-9]*$'
                AND CASE
                  WHEN jsonb_typeof(e.value) = 'object'
                    AND (e.value->>'created_at') ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]'
                  THEN (e.value->>'created_at')::timestamptz < NOW() - (${intakeBatchDays}::int * INTERVAL '1 day')
                  ELSE c.updated_at < NOW() - (${intakeBatchDays}::int * INTERVAL '1 day')
                END
              )
            ),
            '{}'::jsonb
          ) AS next_meta
        FROM candidates c
      )
      UPDATE tracked_keywords target
      SET metadata = cl.next_meta,
          updated_at = NOW()
      FROM cleaned cl
      WHERE target.id = cl.id
      RETURNING target.id;
    `,
    { batchSize, maxBatchesPerTable, label: 'tracked_keywords_intake_meta' }
  );

  // 9. Prune expired unmapped rows from pinterest_interest_taxonomy (45d TTL; NEVER prune mapped = TRUE)
  const pitRes = await runBatchedDelete(
    (lim) => sql`
      WITH doomed AS (
        SELECT pit.ctid
        FROM pinterest_interest_taxonomy pit
        WHERE pit.mapped = FALSE
          AND pit.expires_at <= NOW()
        LIMIT ${lim}
      )
      DELETE FROM pinterest_interest_taxonomy target
      USING doomed d
      WHERE target.ctid = d.ctid
        AND target.mapped = FALSE
      RETURNING target.slug;
    `,
    { batchSize, maxBatchesPerTable, label: 'pinterest_interest_taxonomy' }
  );

  const summary = {
    trends_cache: trendsCachePurged,
    pinterest_interest_taxonomy: pitRes.deleted,
    pins_daily_metrics: pdmRes.deleted,
    keyword_serp_positions: kspRes.deleted,
    keyword_serp_guest_unresolved: ksguRes.deleted,
    keyword_serp_promoted_pins: ksppRes.deleted,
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
