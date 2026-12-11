/**
 * src/modules/pins/snapshot-service.mjs
 *
 * Domain service for Pin snapshot / intraday checkpoint deletion (`< 240 LOC`),
 * re-exporting tombstone and velocity reconciliation helpers from `./snapshot-reconcile.mjs`.
 */

import { toNullableNonNegNum } from '../../lib/validators.mjs';
import { runInTx } from '../../db/client.mjs';
import { assertPinSoleOwnerForDestructiveOp } from '../workspaces/pin-admission-sql.mjs';
import {
  recordDeletedSnapshotTombstone,
  reconcilePinMetricsAfterSnapshotDelete
} from './snapshot-reconcile.mjs';

export { recordDeletedSnapshotTombstone, reconcilePinMetricsAfterSnapshotDelete };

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
          ? umpRow.metadata.intraday_snapshots.filter((x) => x && String(x.snapshot_date || '').slice(0, 10) === dateCandidate)
          : [];
        const validSaveIntra = intraArr.filter((x) => toNullableNonNegNum(x.save_count) !== null);

        if (validSaveIntra.length > 0) {
          validSaveIntra.sort((a, b) => String(b.recorded_at || '').localeCompare(String(a.recorded_at || '')));
          const promoted = validSaveIntra[0];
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
              save_count = COALESCE(${promoSaves}, save_count),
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
          if (intraArr.length > 0) {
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
                  WHERE LEFT(COALESCE(elem->>'snapshot_date', ''), 10) <> ${dateCandidate}
                ), '[]'::jsonb)
              ),
              updated_at = NOW()
              WHERE pin_id = ${pinId};
            `;
          }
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
