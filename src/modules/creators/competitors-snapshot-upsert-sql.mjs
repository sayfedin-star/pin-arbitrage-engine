/**
 * src/modules/creators/competitors-snapshot-upsert-sql.mjs
 *
 * Layer-4 Canonical Creator `10M+` Ceiling-Retention & `competitor_history_snapshots`
 * Batch Upsert SSOT (`<= 115 NL`, `S5`, 0 SCCs).
 * Unifies `competitors-sync-persist.mjs`, `creator-profile-metrics-queries.mjs`,
 * `creator-velocity-phase1a.mjs`, and `creator-velocity-profile-flush.mjs`:
 * - Canonical `{10_000_000, 10_000_001}` ceiling retention (preserves authentic `> 10,000,001`,
 *   normalizes clamp `10,000,000 -> 10,000,001`, suppresses ceiling deltas to `0`)
 * - Removes monotonic `GREATEST` ratchets on snapshot `total_pins`/`total_boards`
 * - Deterministically deduplicated & sorted `jsonb_to_recordset` batch upsert with HOT `WHERE` guard
 */

import { PINTEREST_CLAMP_VALUE, PINTEREST_CEILING_VALUE } from '../../core/pinterest/pin-metrics.mjs';
import { jsonbParam } from '../../db/client.mjs';
import { clampPgBigInt, clampPgInt4 } from '../../domain/pg-payload-guards.mjs';
import { assertSafeSqlColumn, makeRawSqlFragment } from '../../lib/sql-guards.mjs';

/**
 * Emits the canonical `10M+` ceiling-retention SQL `CASE` expression preserving authentic
 * `> 10,000,001` values while normalizing `10,000,000`/`10,000,001` clamp readings.
 */
export function buildCreatorCeilingExprSql(sql, { incomingCol, existingCol } = {}) {
  const inc = makeRawSqlFragment(sql, assertSafeSqlColumn(incomingCol));
  const ext = makeRawSqlFragment(sql, assertSafeSqlColumn(existingCol));
  const cl = PINTEREST_CLAMP_VALUE;
  const ce = PINTEREST_CEILING_VALUE;
  return sql`CASE WHEN ${inc} IN (${cl}, ${ce}) AND ${ext} > ${ce} THEN ${ext} WHEN ${inc} IN (${cl}, ${ce}) THEN ${ce} WHEN ${inc} > 0 THEN ${inc} ELSE ${ext} END`;
}

/**
 * Emits the canonical `10M+` ceiling delta suppression SQL `CASE` expression (`0` on clamp/ceiling).
 */
export function buildCreatorCeilingDeltaExprSql(sql, { incomingMetricCol, incomingDeltaCol } = {}) {
  const met = makeRawSqlFragment(sql, assertSafeSqlColumn(incomingMetricCol));
  const del = makeRawSqlFragment(sql, assertSafeSqlColumn(incomingDeltaCol));
  const cl = PINTEREST_CLAMP_VALUE;
  const ce = PINTEREST_CEILING_VALUE;
  return sql`CASE WHEN ${met} IN (${cl}, ${ce}) AND ${del} IS NOT NULL THEN 0 ELSE ${del} END`;
}

/**
 * Deduplicates `records` by `competitor_id`, then batch-upserts daily `competitor_history_snapshots`
 * rows in `cp.username ASC` order (aligning FK `FOR KEY SHARE` locks with `DELETE` `FOR UPDATE`
 * locks) with canonical `10M+` ceiling retention and HOT guard.
 */
export async function upsertCompetitorHistorySnapshotsBatchSql(
  sql,
  records = [],
  { hasCatalogRollups = false } = {}
) {
  if (typeof sql !== 'function' || !Array.isArray(records) || records.length === 0) {
    return [];
  }

  const byId = new Map();
  for (const r of records) {
    const cid = Number(r?.competitor_id);
    if (!Number.isInteger(cid) || cid <= 0 || cid > 2147483647) continue;
    const rawMeta = r.snap_meta ?? r.metadata;
    const snapMeta = (rawMeta && typeof rawMeta === 'object' && !Array.isArray(rawMeta)) ? rawMeta : {};
    byId.set(cid, {
      competitor_id: cid,
      monthly_reach: clampPgBigInt(r.monthly_reach, { fallback: 0, min: 0 }),
      profile_views: clampPgBigInt(r.profile_views, { fallback: 0, min: 0 }),
      follower_count: clampPgInt4(r.follower_count, { fallback: 0, min: 0 }),
      total_pins: clampPgInt4(r.total_pins, { fallback: 0, min: 0 }),
      total_boards: clampPgInt4(r.total_boards, { fallback: 0, min: 0 }),
      snap_meta: snapMeta
    });
  }
  const sorted = Array.from(byId.values()).sort((a, b) => a.competitor_id - b.competitor_id);
  if (sorted.length === 0) return [];

  const reachExpr = () => buildCreatorCeilingExprSql(sql, {
    incomingCol: 'EXCLUDED.monthly_reach',
    existingCol: 'competitor_history_snapshots.monthly_reach'
  });
  const viewsExpr = () => buildCreatorCeilingExprSql(sql, {
    incomingCol: 'EXCLUDED.profile_views',
    existingCol: 'competitor_history_snapshots.profile_views'
  });
  const catalogRollupWhereSql = hasCatalogRollups
    ? sql`
        OR (
          (competitor_history_snapshots.metadata->>'total_saves') IS DISTINCT FROM (EXCLUDED.metadata->>'total_saves')
          OR (competitor_history_snapshots.metadata->>'total_repins') IS DISTINCT FROM (EXCLUDED.metadata->>'total_repins')
        )`
    : sql``;

  return await sql`
    INSERT INTO competitor_history_snapshots (
      competitor_id, monthly_reach, profile_views, follower_count,
      total_pins, total_boards, recorded_date, metadata
    )
    SELECT
      cp.id,
      CASE WHEN u.monthly_reach IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN ${PINTEREST_CEILING_VALUE} ELSE u.monthly_reach END,
      CASE WHEN u.profile_views IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN ${PINTEREST_CEILING_VALUE} ELSE u.profile_views END,
      u.follower_count,
      u.total_pins,
      u.total_boards,
      (NOW() AT TIME ZONE 'UTC')::date,
      COALESCE(u.snap_meta, '{}'::jsonb)
    FROM jsonb_to_recordset(${jsonbParam(sql, sorted)}) AS u(
      competitor_id int, monthly_reach bigint, profile_views bigint,
      follower_count int, total_pins int, total_boards int, snap_meta jsonb
    )
    JOIN competitor_profiles cp ON cp.id = u.competitor_id
    ORDER BY cp.username ASC, cp.id ASC
    ON CONFLICT (competitor_id, recorded_date) DO UPDATE SET
      monthly_reach = ${reachExpr()},
      profile_views = ${viewsExpr()},
      follower_count = CASE WHEN EXCLUDED.follower_count > 0 THEN EXCLUDED.follower_count ELSE competitor_history_snapshots.follower_count END,
      total_pins = CASE WHEN EXCLUDED.total_pins > 0 THEN EXCLUDED.total_pins ELSE competitor_history_snapshots.total_pins END,
      total_boards = CASE WHEN EXCLUDED.total_boards > 0 THEN EXCLUDED.total_boards ELSE competitor_history_snapshots.total_boards END,
      metadata = (CASE WHEN jsonb_typeof(competitor_history_snapshots.metadata) = 'object' THEN competitor_history_snapshots.metadata ELSE '{}'::jsonb END)
        || (CASE WHEN jsonb_typeof(EXCLUDED.metadata) = 'object' THEN EXCLUDED.metadata ELSE '{}'::jsonb END)
    WHERE (${reachExpr()}) IS DISTINCT FROM competitor_history_snapshots.monthly_reach
      OR (${viewsExpr()}) IS DISTINCT FROM competitor_history_snapshots.profile_views
      OR (CASE WHEN EXCLUDED.follower_count > 0 THEN EXCLUDED.follower_count ELSE competitor_history_snapshots.follower_count END) IS DISTINCT FROM competitor_history_snapshots.follower_count
      OR (CASE WHEN EXCLUDED.total_pins > 0 THEN EXCLUDED.total_pins ELSE competitor_history_snapshots.total_pins END) IS DISTINCT FROM competitor_history_snapshots.total_pins
      OR (CASE WHEN EXCLUDED.total_boards > 0 THEN EXCLUDED.total_boards ELSE competitor_history_snapshots.total_boards END) IS DISTINCT FROM competitor_history_snapshots.total_boards${catalogRollupWhereSql};
  `;
}
