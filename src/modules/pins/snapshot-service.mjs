/**
 * src/modules/pins/snapshot-service.mjs
 *
 * Domain service for Pin snapshot / intraday checkpoint deletion,
 * deleted_snapshot_dates tombstones, and bridged velocity reconciliation.
 */

import { toNullableNonNegNum } from '../../lib/validators.mjs';
import {
  detectHydrationJump,
  isRepinHydrationJump,
  calculateDailyVelocity,
  calculateRollingGainsFromSnapshots
} from '../../lib/math.mjs';
import { jsonbParam, runInTx } from '../../db/client.mjs';
import { assertPinSoleOwnerForDestructiveOp } from '../workspaces/pin-admission-sql.mjs';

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
        if (curSavesNum === 10000001 || (prevSavesNum === 10000001 && curSavesNum > 10000001)) {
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
          curRepinsNum === 10000001 ||
          (prevRepinsNum === 10000001 && curRepinsNum > 10000001) ||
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

  await sql`
    UPDATE universal_master_pins
    SET
      is_hydrated = CASE WHEN ${latestSaves}::bigint IS NULL THEN FALSE ELSE is_hydrated END,
      save_count = ${latestSaves},
      repin_count = ${latestRepins},
      daily_save_velocity = ${latestSaveVel},
      daily_repin_velocity = ${latestRepinVel},
      delta_saves_24h = ${latestDeltaSaves},
      delta_repins_24h = ${latestDeltaRepins},
      gains_5d = ${rolling.gains_5d},
      gains_7d = ${rolling.gains_7d},
      gains_10d = ${rolling.gains_10d},
      gains_15d = ${rolling.gains_15d},
      updated_at = NOW()
    WHERE pin_id = ${pinId};
  `;
}

/**
 * Unified snapshot/checkpoint deletion helper across /api/pins/* and /api/creators/pin-snapshot.
 * Handles both intraday checkpoints (intra_ / intraday_ IDs) and YYYY-MM-DD daily snapshots
 * with intraday promotion, deleted_snapshot_dates tombstones, and metric reconciliation.
 */
export async function deletePinSnapshotByTarget({
  sql,
  pinId,
  workspaceId = null,
  rawTarget,
  fallbackDate = null,
  throwOnError = false,
  deleteDailyMetricsRow = null
}) {
  let target = '';
  try {
    target = decodeURIComponent(String(rawTarget || '').trim());
  } catch (_) {
    return {
      ok: false,
      status: 400,
      error: 'BAD_REQUEST',
      message: 'Malformed URL-encoded snapshot target'
    };
  }
  if (!target) {
    return {
      ok: false,
      status: 400,
      error: 'BAD_REQUEST',
      message: 'Valid YYYY-MM-DD snapshot date or intraday checkpoint ID is required'
    };
  }

  const hasWorkspaceGuard = workspaceId !== null && workspaceId !== undefined;
  const assertSoleOwnerInTx = async (tx) => {
    if (!hasWorkspaceGuard) return;
    const sole = await assertPinSoleOwnerForDestructiveOp(tx, pinId, workspaceId);
    if (!sole.isSoleOwner) {
      const sharedErr = new Error('Pin is shared across multiple workspaces; historical snapshots cannot be deleted globally.');
      sharedErr.status = 409;
      sharedErr.statusCode = 409;
      sharedErr.code = 'PIN_SNAPSHOT_SHARED';
      throw sharedErr;
    }
  };

  const isIntradayTarget = target.startsWith('intra_') || target.startsWith('intraday_');
  if (isIntradayTarget) {
    if (sql) {
      try {
        await runInTx(sql, async (tx) => {
          await assertSoleOwnerInTx(tx);
          await tx`
            UPDATE universal_master_pins
            SET metadata = jsonb_set(
              COALESCE(metadata, '{}'::jsonb),
              '{intraday_snapshots}',
              COALESCE((
                SELECT jsonb_agg(elem)
                FROM jsonb_array_elements(
                  CASE WHEN jsonb_typeof(metadata->'intraday_snapshots') = 'array' THEN metadata->'intraday_snapshots' ELSE '[]'::jsonb END
                ) AS elem
                WHERE COALESCE(elem->>'id', '') <> ${target}
              ), '[]'::jsonb)
            ),
            updated_at = NOW()
            WHERE pin_id = ${pinId};
          `;
          await recordDeletedSnapshotTombstone({ sql: tx, pinId, targetDate: target });
          await reconcilePinMetricsAfterSnapshotDelete({ sql: tx, pinId });
        });
      } catch (err) {
        if (err?.status === 400 || err?.status === 404 || err?.status === 409) {
          if (throwOnError) throw err;
          return {
            ok: false,
            status: err.status,
            error: err.code || (err.status === 409 ? 'PIN_SNAPSHOT_SHARED' : (err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST')),
            message: err.message,
            mode: 'intraday',
            deletedTarget: target,
            deletedDate: null
          };
        }
        console.error(`[PinsRoute.deleteSnapshot] Intraday delete failed for pin ${pinId}:`, err?.message || err);
        if (throwOnError) throw err;
        return {
          ok: false,
          status: 500,
          error: err?.message || 'SNAPSHOT_DELETE_FAILED',
          mode: 'intraday',
          deletedTarget: target,
          deletedDate: null
        };
      }
    }
    return { ok: true, mode: 'intraday', deletedTarget: target, deletedDate: null };
  }

  const dateCandidate = /^\d{4}-\d{2}-\d{2}$/.test(target)
    ? target
    : (fallbackDate && /^\d{4}-\d{2}-\d{2}$/.test(String(fallbackDate).trim()) ? String(fallbackDate).trim() : null);

  if (!dateCandidate) {
    return {
      ok: false,
      status: 400,
      error: 'BAD_REQUEST',
      message: 'Valid YYYY-MM-DD snapshot_date or intraday checkpoint ID is required'
    };
  }

  const parsedDate = new Date(`${dateCandidate}T00:00:00.000Z`);
  if (Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== dateCandidate) {
    return {
      ok: false,
      status: 400,
      error: 'BAD_REQUEST',
      message: 'Valid YYYY-MM-DD snapshot date is required'
    };
  }

  if (sql) {
    try {
      await runInTx(sql, async (tx) => {
        await assertSoleOwnerInTx(tx);
        const [umpRow] = await tx`
          SELECT metadata FROM universal_master_pins WHERE pin_id = ${pinId} LIMIT 1;
        `;
        const intraArr = Array.isArray(umpRow?.metadata?.intraday_snapshots)
          ? umpRow.metadata.intraday_snapshots.filter(x => x && String(x.snapshot_date || '').slice(0, 10) === dateCandidate)
          : [];

        if (intraArr.length > 0) {
          intraArr.sort((a, b) => String(b.recorded_at || '').localeCompare(String(a.recorded_at || '')));
          const promoted = intraArr[0];
          const promotedId = String(promoted.id || '').trim();
          const promoSaves = toNullableNonNegNum(promoted.save_count);
          const promoRepins = toNullableNonNegNum(promoted.repin_count);
          const promoComments = toNullableNonNegNum(promoted.comment_count);
          const promoShares = toNullableNonNegNum(promoted.share_count);
          const rawPromoTs = String(promoted.recorded_at || '').trim();
          const validPromoTs = rawPromoTs && !Number.isNaN(Date.parse(rawPromoTs)) ? new Date(rawPromoTs).toISOString() : null;
          await tx`
            UPDATE pins_daily_metrics
            SET
              save_count = ${promoSaves},
              repin_count = ${promoRepins},
              comment_count = ${promoComments},
              share_count = ${promoShares},
              updated_at = COALESCE(${validPromoTs}::timestamptz, NOW())
            WHERE pin_id = ${pinId} AND recorded_date = ${dateCandidate}::date;
          `;
          if (promotedId) {
            await tx`
              UPDATE universal_master_pins
              SET metadata = jsonb_set(
                COALESCE(metadata, '{}'::jsonb),
                '{intraday_snapshots}',
                COALESCE((
                  SELECT jsonb_agg(elem)
                  FROM jsonb_array_elements(
                    CASE WHEN jsonb_typeof(metadata->'intraday_snapshots') = 'array' THEN metadata->'intraday_snapshots' ELSE '[]'::jsonb END
                  ) AS elem
                  WHERE COALESCE(elem->>'id', '') <> ${promotedId}
                ), '[]'::jsonb)
              ),
              updated_at = NOW()
              WHERE pin_id = ${pinId};
            `;
          }
          await reconcilePinMetricsAfterSnapshotDelete({ sql: tx, pinId });
        } else {
          if (typeof deleteDailyMetricsRow === 'function') {
            await deleteDailyMetricsRow(tx);
          } else {
            await tx`
              DELETE FROM pins_daily_metrics
              WHERE pin_id = ${pinId} AND recorded_date = ${dateCandidate}::date;
            `;
          }
          await recordDeletedSnapshotTombstone({ sql: tx, pinId, targetDate: dateCandidate });
          await reconcilePinMetricsAfterSnapshotDelete({ sql: tx, pinId });
        }
      });
    } catch (err) {
      if (err?.status === 400 || err?.status === 404 || err?.status === 409) {
        if (throwOnError) throw err;
        return {
          ok: false,
          status: err.status,
          error: err.code || (err.status === 409 ? 'PIN_SNAPSHOT_SHARED' : (err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST')),
          message: err.message,
          mode: 'daily',
          deletedTarget: target,
          deletedDate: dateCandidate
        };
      }
      console.error(`[PinsRoute.deleteSnapshot] Daily delete failed for pin ${pinId}:`, err?.message || err);
      if (throwOnError) throw err;
      return {
        ok: false,
        status: 500,
        error: err?.message || 'SNAPSHOT_DELETE_FAILED',
        mode: 'daily',
        deletedTarget: target,
        deletedDate: dateCandidate
      };
    }
  }

  return { ok: true, mode: 'daily', deletedTarget: target, deletedDate: dateCandidate };
}
