/**
 * scripts/lib/keyword-fleet-gains.mjs
 *
 * Keyset-paginated rolling window save/repin gains batch refresher (5d/7d/10d/15d)
 * and consumed/expired intake metadata pruner for `scripts/keyword-fleet.mjs`.
 */

import { jsonbParam } from '../../src/db/client.mjs';
import { calculateRollingGainsFromSnapshots } from '../../src/lib/math-rolling-gains.mjs';
import { toNullableNumber } from '../../src/lib/validators.mjs';
import { clampInt, toPositiveIntOrNull } from './fleet-matrix.mjs';

/**
 * Recomputes rolling save gains (5d, 7d, 10d, 15d) from recent `pins_daily_metrics`
 * (Index-Only Scan over `idx_pdm_recorded_date (recorded_date, pin_id)` within `recentHours`)
 * joined to `universal_master_pins` instead of scanning 100% of UMP on every run.
 * When `clearStaleGlobal === true` (global nightly sweep), also clears stale non-null gains
 * on pins whose `last_scraped_at < NOW() - INTERVAL '15 days'` in bounded keyset chunks.
 */
export async function refreshRollingWindowGainsBatch(
  sql,
  { pageSize = 2000, nowUtc: injectedNowUtc = null, recentHours = 48, clearStaleGlobal = false } = {}
) {
  const nowUtc = injectedNowUtc ? new Date(injectedNowUtc) : new Date();
  const safePageSize = clampInt(pageSize, 2000, 1, 10000);
  const safeRecentHours = clampInt(recentHours, 48, 1, 24 * 365);
  const normalizeIntGain = (val) => {
    const num = toNullableNumber(val);
    return num === null ? null : Math.round(num);
  };

  let lastPinId = '';
  let totalUpdated = 0;

  while (true) {
    const pinRows = await sql`
      WITH recent_pins AS (
        SELECT DISTINCT pdm.pin_id
        FROM pins_daily_metrics pdm
        WHERE pdm.recorded_date >= ((NOW() AT TIME ZONE 'UTC') - (${safeRecentHours}::int * INTERVAL '1 hour'))::date
          AND pdm.pin_id > ${lastPinId}
        ORDER BY pdm.pin_id ASC
        LIMIT ${safePageSize}
      )
      SELECT ump.pin_id, ump.is_hydrated, ump.created_at_pinterest, ump.gains_5d, ump.gains_7d, ump.gains_10d, ump.gains_15d, ump.delta_repins_24h, ump.daily_repin_velocity
      FROM recent_pins rp
      JOIN universal_master_pins ump ON ump.pin_id = rp.pin_id
      ORDER BY ump.pin_id ASC;
    `;

    if (!Array.isArray(pinRows) || pinRows.length === 0) break;

    const pagePinIds = pinRows.map((p) => String(p.pin_id || '')).filter(Boolean);
    if (pagePinIds.length === 0) break;

    const eligiblePins = pinRows.filter((p) => (
      p.is_hydrated !== false
      || p.gains_5d != null
      || p.gains_7d != null
      || p.gains_10d != null
      || p.gains_15d != null
    ));
    const eligiblePinIds = eligiblePins.map((p) => String(p.pin_id || '')).filter(Boolean);

    const snapRows = eligiblePinIds.length > 0
      ? await sql`
          SELECT pin_id, recorded_date::text AS recorded_date, save_count, repin_count, daily_save_velocity, is_hydrated
          FROM pins_daily_metrics
          WHERE pin_id = ANY(${eligiblePinIds}::text[])
            AND recorded_date >= ((NOW() AT TIME ZONE 'UTC')::date - INTERVAL '25 days')::date
            AND save_count IS NOT NULL
          ORDER BY pin_id ASC, recorded_date DESC;
        `
      : [];

    const snapsByPin = new Map();
    for (const row of snapRows) {
      const pid = String(row.pin_id || '');
      if (!pid) continue;
      let bucket = snapsByPin.get(pid);
      if (!bucket) {
        bucket = [];
        snapsByPin.set(pid, bucket);
      }
      bucket.push(row);
    }

    const changed = [];
    for (const pin of eligiblePins) {
      const pid = String(pin.pin_id || '');
      if (!pid) continue;
      const rawSnaps = snapsByPin.get(pid) || [];
      const snaps = (rawSnaps.length > 0 && !rawSnaps[0].created_at_pinterest)
        ? [{ ...rawSnaps[0], created_at_pinterest: pin.created_at_pinterest || null }, ...rawSnaps.slice(1)]
        : rawSnaps;
      const computed = calculateRollingGainsFromSnapshots(snaps, nowUtc);
      const next5 = normalizeIntGain(computed.gains_5d);
      const next7 = normalizeIntGain(computed.gains_7d);
      const next10 = normalizeIntGain(computed.gains_10d);
      const next15 = normalizeIntGain(computed.gains_15d);
      const distinctSnapDates = new Set(snaps.map((s) => String(s.recorded_date || '').slice(0, 10)).filter(Boolean));
      const hasMultiDaySnaps = distinctSnapDates.size >= 2;
      const nextDeltaRepins24h = hasMultiDaySnaps ? normalizeIntGain(computed.delta_repins_24h) : null;
      const nextDailyRepinVel = hasMultiDaySnaps
        ? toNullableNumber(computed.daily_repin_velocity ?? computed.delta_repins_24h)
        : null;

      if (
        normalizeIntGain(pin.gains_5d) !== next5 ||
        normalizeIntGain(pin.gains_7d) !== next7 ||
        normalizeIntGain(pin.gains_10d) !== next10 ||
        normalizeIntGain(pin.gains_15d) !== next15 ||
        normalizeIntGain(pin.delta_repins_24h) !== nextDeltaRepins24h ||
        toNullableNumber(pin.daily_repin_velocity) !== nextDailyRepinVel
      ) {
        changed.push({
          pin_id: pid,
          gains_5d: next5,
          gains_7d: next7,
          gains_10d: next10,
          gains_15d: next15,
          delta_repins_24h: nextDeltaRepins24h,
          daily_repin_velocity: nextDailyRepinVel
        });
      }
    }

    changed.sort((a, b) => a.pin_id.localeCompare(b.pin_id));
    const CHUNK_SIZE = 500;
    for (let i = 0; i < changed.length; i += CHUNK_SIZE) {
      const chunk = changed.slice(i, i + CHUNK_SIZE);
      await sql`
        UPDATE universal_master_pins ump
        SET
          gains_5d = u.gains_5d,
          gains_7d = u.gains_7d,
          gains_10d = u.gains_10d,
          gains_15d = u.gains_15d,
          delta_repins_24h = u.delta_repins_24h,
          daily_repin_velocity = u.daily_repin_velocity
        FROM jsonb_to_recordset(${jsonbParam(sql, chunk)}) AS u(
          pin_id text,
          gains_5d bigint,
          gains_7d bigint,
          gains_10d bigint,
          gains_15d bigint,
          delta_repins_24h bigint,
          daily_repin_velocity numeric
        )
        WHERE ump.pin_id = u.pin_id
          AND (
            ump.gains_5d IS DISTINCT FROM u.gains_5d
            OR ump.gains_7d IS DISTINCT FROM u.gains_7d
            OR ump.gains_10d IS DISTINCT FROM u.gains_10d
            OR ump.gains_15d IS DISTINCT FROM u.gains_15d
            OR ump.delta_repins_24h IS DISTINCT FROM u.delta_repins_24h
            OR ump.daily_repin_velocity IS DISTINCT FROM u.daily_repin_velocity
          );
      `;
    }

    totalUpdated += changed.length;
    lastPinId = pagePinIds[pagePinIds.length - 1];
    if (pinRows.length < safePageSize) break;
  }

  if (clearStaleGlobal === true) {
    let staleLastPinId = '';
    const MAX_STALE_PAGES = 50;
    for (let page = 0; page < MAX_STALE_PAGES; page++) {
      const cleared = await sql`
        WITH stale AS (
          SELECT ump.pin_id
          FROM universal_master_pins ump
          WHERE ump.pin_id > ${staleLastPinId}
            AND ump.last_scraped_at < NOW() - INTERVAL '15 days'
            AND (
              ump.gains_5d IS NOT NULL
              OR ump.gains_7d IS NOT NULL
              OR ump.gains_10d IS NOT NULL
              OR ump.gains_15d IS NOT NULL
            )
          ORDER BY ump.pin_id ASC
          LIMIT ${safePageSize}
        )
        UPDATE universal_master_pins ump
        SET gains_5d = NULL, gains_7d = NULL, gains_10d = NULL, gains_15d = NULL
        FROM stale s
        WHERE ump.pin_id = s.pin_id
        RETURNING ump.pin_id;
      `;
      const clearedRows = Array.isArray(cleared) ? cleared : [];
      if (clearedRows.length === 0) break;
      totalUpdated += clearedRows.length;
      const sortedIds = clearedRows.map((r) => String(r?.pin_id || '')).filter(Boolean).sort();
      if (sortedIds.length === 0 || clearedRows.length < safePageSize) break;
      staleLastPinId = sortedIds[sortedIds.length - 1];
    }
  }

  return totalUpdated;
}

/**
 * Prunes consumed `intake_batch_id` / `intake_batches` entries from `workspace_keywords.metadata`
 * and stale/expired `intake_ws_<wid>` keys from `tracked_keywords.metadata`.
 */
export async function pruneConsumedAndExpiredIntakeMetadata(sql, {
  intakeBatchId = '',
  workspaceId = null,
  isGlobalSweep = false,
  ttlDays = 7
} = {}) {
  const summary = { wk_pruned: 0, tk_pruned: 0 };
  if (!sql || typeof sql !== 'function') return summary;
  const cleanBatchId = String(intakeBatchId || '').trim();
  const wid = toPositiveIntOrNull(workspaceId);
  const safeTtlDays = clampInt(ttlDays, 7, 1, 90);

  if (cleanBatchId && wid !== null) {
    const wkUpdated = await sql`
      WITH target_rows AS (
        SELECT wk.workspace_id, wk.keyword_id, wk.metadata
        FROM workspace_keywords wk
        WHERE wk.workspace_id = ${wid}
          AND wk.metadata ?| ARRAY['intake_batches', 'intake_batch_id']
          AND (
            wk.metadata->>'intake_batch_id' = ${cleanBatchId}
            OR (jsonb_typeof(wk.metadata->'intake_batches') = 'object' AND wk.metadata->'intake_batches' ? ${cleanBatchId})
          )
      ),
      recomputed AS (
        SELECT
          tr.workspace_id,
          tr.keyword_id,
          COALESCE(
            (
              SELECT jsonb_object_agg(e.key, e.value)
              FROM jsonb_each(
                CASE WHEN jsonb_typeof(tr.metadata->'intake_batches') = 'object' THEN tr.metadata->'intake_batches' ELSE '{}'::jsonb END
              ) AS e(key, value)
              WHERE e.key <> ${cleanBatchId}
                AND (
                  NOT (e.value->>'created_at' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T')
                  OR (e.value->>'created_at')::timestamptz >= NOW() - (${safeTtlDays}::int * INTERVAL '1 day')
                )
            ),
            '{}'::jsonb
          ) AS remaining_batches
        FROM target_rows tr
      )
      UPDATE workspace_keywords wk
      SET
        metadata = CASE
          WHEN r.remaining_batches = '{}'::jsonb AND wk.metadata->>'intake_batch_id' = ${cleanBatchId}
            THEN (wk.metadata - 'intake_batches') - 'intake_batch_id'
          WHEN r.remaining_batches = '{}'::jsonb
            THEN wk.metadata - 'intake_batches'
          WHEN wk.metadata->>'intake_batch_id' = ${cleanBatchId}
            THEN jsonb_set(wk.metadata - 'intake_batch_id', '{intake_batches}', r.remaining_batches, true)
          ELSE
            jsonb_set(wk.metadata, '{intake_batches}', r.remaining_batches, true)
        END,
        updated_at = NOW()
      FROM recomputed r
      WHERE wk.workspace_id = r.workspace_id
        AND wk.keyword_id = r.keyword_id
      RETURNING wk.keyword_id, (r.remaining_batches = '{}'::jsonb) AS batches_empty;
    `;
    summary.wk_pruned += Array.isArray(wkUpdated) ? wkUpdated.length : 0;

    const emptyKwIds = Array.from(new Set(
      (wkUpdated || [])
        .filter((r) => r?.batches_empty === true)
        .map((r) => toPositiveIntOrNull(r.keyword_id))
        .filter((n) => n !== null)
    ));
    if (emptyKwIds.length > 0) {
      const widKey = `intake_ws_${wid}`;
      const tkUpdated = await sql`
        UPDATE tracked_keywords
        SET metadata = metadata - ${widKey}, updated_at = NOW()
        WHERE id = ANY(${emptyKwIds}::int[])
          AND jsonb_typeof(metadata) = 'object'
          AND metadata ? ${widKey}
        RETURNING id;
      `;
      summary.tk_pruned += Array.isArray(tkUpdated) ? tkUpdated.length : 0;
    }
  }

  if (isGlobalSweep) {
    const expiredWk = await sql`
      WITH stale_wk AS (
        SELECT wk.workspace_id, wk.keyword_id, wk.metadata
        FROM workspace_keywords wk
        WHERE jsonb_typeof(wk.metadata) = 'object'
          AND wk.metadata ?| ARRAY['intake_batches', 'intake_batch_id']
          AND (
            (jsonb_typeof(wk.metadata->'intake_batches') = 'object' AND wk.metadata->'intake_batches' <> '{}'::jsonb)
            OR (wk.metadata ? 'intake_batch_id' AND wk.updated_at < NOW() - (${safeTtlDays}::int * INTERVAL '1 day'))
          )
        LIMIT 5000
      ),
      recomputed AS (
        SELECT
          sw.workspace_id,
          sw.keyword_id,
          sw.metadata->>'intake_batch_id' AS current_batch_id,
          COALESCE(
            (
              SELECT jsonb_object_agg(e.key, e.value)
              FROM jsonb_each(
                CASE WHEN jsonb_typeof(sw.metadata->'intake_batches') = 'object' THEN sw.metadata->'intake_batches' ELSE '{}'::jsonb END
              ) AS e(key, value)
              WHERE e.value->>'created_at' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
                AND (e.value->>'created_at')::timestamptz >= NOW() - (${safeTtlDays}::int * INTERVAL '1 day')
            ),
            '{}'::jsonb
          ) AS remaining_batches
        FROM stale_wk sw
      )
      UPDATE workspace_keywords wk
      SET
        metadata = CASE
          WHEN r.remaining_batches = '{}'::jsonb
            THEN (wk.metadata - 'intake_batches') - 'intake_batch_id'
          WHEN r.current_batch_id IS NOT NULL AND NOT (r.remaining_batches ? r.current_batch_id)
            THEN jsonb_set(wk.metadata - 'intake_batch_id', '{intake_batches}', r.remaining_batches, true)
          ELSE
            jsonb_set(wk.metadata, '{intake_batches}', r.remaining_batches, true)
        END,
        updated_at = NOW()
      FROM recomputed r
      WHERE wk.workspace_id = r.workspace_id
        AND wk.keyword_id = r.keyword_id
        AND (
          r.remaining_batches <> COALESCE(CASE WHEN jsonb_typeof(wk.metadata->'intake_batches') = 'object' THEN wk.metadata->'intake_batches' ELSE '{}'::jsonb END, '{}'::jsonb)
          OR (r.remaining_batches = '{}'::jsonb AND (wk.metadata ? 'intake_batches' OR wk.metadata ? 'intake_batch_id'))
        )
      RETURNING wk.workspace_id, wk.keyword_id;
    `;
    summary.wk_pruned += Array.isArray(expiredWk) ? expiredWk.length : 0;

    const expiredTk = await sql`
      WITH stale_tk AS (
        SELECT tk.id, tk.metadata
        FROM tracked_keywords tk
        WHERE jsonb_typeof(tk.metadata) = 'object'
          AND tk.metadata <> '{}'::jsonb
          AND tk.updated_at < NOW() - (${safeTtlDays}::int * INTERVAL '1 day')
          AND EXISTS (
            SELECT 1 FROM jsonb_object_keys(tk.metadata) AS k
            WHERE k ~ '^intake_ws_[1-9][0-9]*$'
          )
        LIMIT 5000
      ),
      pruned_tk AS (
        SELECT
          st.id,
          COALESCE(
            (
              SELECT jsonb_object_agg(e.key, e.value)
              FROM jsonb_each(st.metadata) AS e(key, value)
              WHERE NOT (
                e.key ~ '^intake_ws_[1-9][0-9]*$'
                AND NOT EXISTS (
                  SELECT 1 FROM workspace_keywords wk
                  WHERE wk.keyword_id = st.id
                    AND wk.workspace_id = SUBSTRING(e.key FROM '^intake_ws_([0-9]+)$')::int
                    AND jsonb_typeof(wk.metadata->'intake_batches') = 'object'
                    AND wk.metadata->'intake_batches' <> '{}'::jsonb
                )
              )
            ),
            '{}'::jsonb
          ) AS cleaned_metadata
        FROM stale_tk st
      )
      UPDATE tracked_keywords tk
      SET metadata = pt.cleaned_metadata, updated_at = NOW()
      FROM pruned_tk pt
      WHERE tk.id = pt.id
        AND tk.metadata IS DISTINCT FROM pt.cleaned_metadata
      RETURNING tk.id;
    `;
    summary.tk_pruned += Array.isArray(expiredTk) ? expiredTk.length : 0;
  }

  return summary;
}
