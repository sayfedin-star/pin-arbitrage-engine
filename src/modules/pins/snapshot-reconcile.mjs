/**
 * src/modules/pins/snapshot-reconcile.mjs
 *
 * Deleted snapshot tombstone writer and bridged velocity / rolling-gain reconciliation
 * extracted from `src/modules/pins/snapshot-service.mjs` (`< 240 LOC`).
 */

import { detectHydrationJump, isRepinHydrationJump } from '../../lib/math-hydration.mjs';
import { calculateDailyVelocity } from '../../lib/math-scoring.mjs';
import { calculateRollingGainsFromSnapshots } from '../../lib/math-rolling-gains.mjs';
import { jsonbParam } from '../../db/client.mjs';
import { isPinTombstoned, liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';

// Record deleted date in universal_master_pins (UPDATE only — never insert ghost UMP rows)
export async function recordDeletedSnapshotTombstone({ sql, pinId, targetDate }) {
  if (!sql || !pinId || !targetDate) return;
  await sql`
    UPDATE universal_master_pins
    SET metadata = jsonb_set(
      COALESCE(universal_master_pins.metadata, '{}'::jsonb),
      '{deleted_snapshot_dates}',
      (
        SELECT jsonb_agg(DISTINCT elem)
        FROM jsonb_array_elements_text(
          (
            CASE
              WHEN jsonb_typeof(universal_master_pins.metadata->'deleted_snapshot_dates') = 'array'
              THEN universal_master_pins.metadata->'deleted_snapshot_dates'
              ELSE '[]'::jsonb
            END
          ) || to_jsonb(${targetDate}::text)
        ) AS elem
      )
    ),
    updated_at = NOW()
    WHERE pin_id = ${pinId};
  `;
}

/**
 * Reconciles a pin's bridged daily_save_velocity, daily_repin_velocity, save_count, repin_count,
 * and rolling window gains (5d..15d) across pins_daily_metrics and universal_master_pins after
 * any snapshot deletion.
 */
export async function reconcilePinMetricsAfterSnapshotDelete({ sql, pinId }) {
  if (!sql || !pinId) return;
  // Fetch 31 rows so if >= 30 rows remain, the 30th row's prior day is visible and chrono[0] is not truncated-zeroed
  const remainingRows = await sql`
    SELECT
      recorded_date, is_hydrated, save_count, repin_count, comment_count, share_count,
      daily_save_velocity, daily_repin_velocity,
      (SELECT ump.created_at_pinterest FROM universal_master_pins ump WHERE ump.pin_id = pins_daily_metrics.pin_id) AS created_at_pinterest
    FROM pins_daily_metrics
    WHERE pin_id = ${pinId}
    ORDER BY recorded_date DESC
    LIMIT 31;
  `;

  if (!Array.isArray(remainingRows) || remainingRows.length === 0) {
    await sql`
      UPDATE universal_master_pins
      SET
        is_hydrated = FALSE,
        save_count = NULL,
        repin_count = NULL,
        daily_save_velocity = NULL,
        daily_repin_velocity = NULL,
        delta_saves_24h = NULL,
        delta_repins_24h = NULL,
        gains_5d = NULL,
        gains_7d = NULL,
        gains_10d = NULL,
        gains_15d = NULL,
        updated_at = NOW()
      WHERE pin_id = ${pinId};
    `;
    return;
  }

  const hasTruncatedPriorHistory = remainingRows.length > 30;
  // Chronological order (oldest -> newest) to recalculate bridged velocities
  const toDateKey = (val) => (val instanceof Date ? val.toISOString().slice(0, 10) : String(val || '').slice(0, 10));
  const chrono = [...remainingRows].sort((a, b) => toDateKey(a.recorded_date).localeCompare(toDateKey(b.recorded_date)));
  const sharedCreatedAt =
    chrono.find((r) => r?.created_at_pinterest || r?.created_at)?.created_at_pinterest ??
    chrono.find((r) => r?.created_at)?.created_at ??
    null;
  const updateBatch = [];
  for (let i = 0; i < chrono.length; i++) {
    const curr = chrono[i];
    const currDateStr = toDateKey(curr.recorded_date);
    // Preserve chrono[0]'s existing velocity if the query was truncated at LIMIT 31
    if (i === 0 && hasTruncatedPriorHistory) {
      curr.recomputed_save_velocity = curr.daily_save_velocity != null ? Number(curr.daily_save_velocity) : null;
      curr.recomputed_repin_velocity = curr.daily_repin_velocity != null ? Number(curr.daily_repin_velocity) : null;
      continue;
    }

    let newSaveVel = null;
    let newRepinVel = null;
    if (i > 0) {
      let prevSave = null;
      for (let j = i - 1; j >= 0; j--) {
        if (chrono[j].save_count !== null) {
          prevSave = chrono[j];
          break;
        }
      }
      let prevRepin = null;
      for (let j = i - 1; j >= 0; j--) {
        if (chrono[j].repin_count !== null) {
          prevRepin = chrono[j];
          break;
        }
      }
      if (prevSave && curr.save_count !== null) {
        const prevDateStr = toDateKey(prevSave.recorded_date);
        const daysDiff = Math.max(1, Math.round((new Date(currDateStr) - new Date(prevDateStr)) / 86400000));
        const curSavesNum = Number(curr.save_count);
        const prevSavesNum = Number(prevSave.save_count);
        const jumpOpts = {
          prevIsHydrated: Boolean(prevSave.is_hydrated),
          elapsedDays: daysDiff,
          pinCreatedAt: curr.created_at_pinterest || prevSave.created_at_pinterest || sharedCreatedAt
        };
        if (curSavesNum >= 10000001 || prevSavesNum >= 10000001) {
          newSaveVel = 0;
        } else {
          const isSaveJump = detectHydrationJump(prevSave, curr, jumpOpts);
          newSaveVel = isSaveJump
            ? 0
            : calculateDailyVelocity({
                currentSaves: curSavesNum,
                baselineSaves: prevSavesNum,
                currentRepins: Number(curr.repin_count ?? 0),
                baselineRepins: Number(prevSave.repin_count ?? 0),
                prevIsHydrated: jumpOpts.prevIsHydrated,
                pinCreatedAt: jumpOpts.pinCreatedAt,
                currentDate: currDateStr,
                baselineDate: prevDateStr,
                maxCap: 25000
              });
        }
      }
      if (prevRepin && curr.repin_count !== null) {
        const prevRepinDateStr = toDateKey(prevRepin.recorded_date);
        const repinDaysDiff = Math.max(1, Math.round((new Date(currDateStr) - new Date(prevRepinDateStr)) / 86400000));
        const curRepinsNum = Number(curr.repin_count);
        const prevRepinsNum = Number(prevRepin.repin_count);
        const repinJumpOpts = {
          prevIsHydrated: Boolean(prevRepin.is_hydrated),
          elapsedDays: repinDaysDiff,
          pinCreatedAt: curr.created_at_pinterest || prevRepin.created_at_pinterest || sharedCreatedAt
        };
        if (
          curRepinsNum >= 10000001 ||
          prevRepinsNum >= 10000001 ||
          isRepinHydrationJump(prevRepin, curr, repinJumpOpts)
        ) {
          newRepinVel = 0;
        } else {
          const repinsDiff = Math.max(0, curRepinsNum - prevRepinsNum);
          newRepinVel = Math.min(25000, Math.round((repinsDiff / repinDaysDiff) * 100) / 100);
        }
      }
    }
    curr.recomputed_save_velocity = newSaveVel;
    curr.recomputed_repin_velocity = newRepinVel;
    updateBatch.push({
      recorded_date: currDateStr,
      daily_save_velocity: newSaveVel,
      daily_repin_velocity: newRepinVel
    });
  }

  if (updateBatch.length > 0) {
    await sql`
      UPDATE pins_daily_metrics pdm
      SET
        daily_save_velocity = u.daily_save_velocity,
        daily_repin_velocity = u.daily_repin_velocity
      FROM jsonb_to_recordset(${jsonbParam(sql, updateBatch)}) AS u(
        recorded_date date,
        daily_save_velocity numeric,
        daily_repin_velocity numeric
      )
      WHERE pdm.pin_id = ${pinId} AND pdm.recorded_date = u.recorded_date;
    `;
  }

  const latest = chrono[chrono.length - 1];
  const latestSaves = latest.save_count !== null ? Number(latest.save_count) : null;
  const latestRepins = latest.repin_count !== null ? Number(latest.repin_count) : null;
  const latestSaveVel = latest.recomputed_save_velocity;
  const latestRepinVel = latest.recomputed_repin_velocity;
  const latestDeltaSaves = latestSaveVel !== null ? Math.round(latestSaveVel) : null;
  const latestDeltaRepins = latestRepinVel !== null ? Math.round(latestRepinVel) : null;

  const rolling = calculateRollingGainsFromSnapshots(
    chrono.map((r) => ({
      recorded_date: toDateKey(r.recorded_date),
      is_hydrated: r.is_hydrated === true ? true : (r.is_hydrated === false ? false : undefined),
      created_at_pinterest: r.created_at_pinterest || sharedCreatedAt || null,
      save_count: r.save_count,
      repin_count: r.repin_count,
      daily_save_velocity: r.recomputed_save_velocity
    }))
  );

  // Evaluate full tombstone status on `universal_master_pins.metadata` with the velocity
  // fast-path skip explicitly disabled (`hasVelocityColumn: false`) so deleting a snapshot
  // never resurrects non-null velocities or rolling gains onto a tombstoned master pin.
  const umpStatusRows = await sql`
    SELECT
      (NOT ${liveMasterPinPredicateSql(sql, 'ump', { hasVelocityColumn: false })}) AS is_tombstoned,
      ump.metadata
    FROM universal_master_pins ump
    WHERE ump.pin_id = ${pinId}
    LIMIT 1;
  `;
  const umpStatus = Array.isArray(umpStatusRows) ? (umpStatusRows[0] || null) : null;
  const pinIsTombstoned = Boolean(
    umpStatus?.is_tombstoned === true ||
    isPinTombstoned(umpStatus?.metadata)
  );

  const persistedSaveVel = pinIsTombstoned ? null : latestSaveVel;
  const persistedRepinVel = pinIsTombstoned ? null : latestRepinVel;
  const persistedDeltaSaves = pinIsTombstoned ? null : latestDeltaSaves;
  const persistedDeltaRepins = pinIsTombstoned ? null : latestDeltaRepins;
  const persistedGains5d = pinIsTombstoned ? null : rolling.gains_5d;
  const persistedGains7d = pinIsTombstoned ? null : rolling.gains_7d;
  const persistedGains10d = pinIsTombstoned ? null : rolling.gains_10d;
  const persistedGains15d = pinIsTombstoned ? null : rolling.gains_15d;

  await sql`
    UPDATE universal_master_pins
    SET
      is_hydrated = CASE WHEN ${latestSaves}::bigint IS NULL THEN FALSE ELSE is_hydrated END,
      save_count = ${latestSaves},
      repin_count = ${latestRepins},
      daily_save_velocity = ${persistedSaveVel},
      daily_repin_velocity = ${persistedRepinVel},
      delta_saves_24h = ${persistedDeltaSaves},
      delta_repins_24h = ${persistedDeltaRepins},
      gains_5d = ${persistedGains5d},
      gains_7d = ${persistedGains7d},
      gains_10d = ${persistedGains10d},
      gains_15d = ${persistedGains15d},
      updated_at = NOW()
    WHERE pin_id = ${pinId};
  `;
}
