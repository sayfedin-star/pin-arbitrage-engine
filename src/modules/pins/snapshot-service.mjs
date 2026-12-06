/**
 * src/modules/pins/snapshot-service.mjs
 *
 * Domain service for Pin snapshot / intraday checkpoint deletion,
 * deleted_snapshot_dates tombstones, and bridged velocity reconciliation.
 */

import {
  detectHydrationJump,
  isRepinHydrationJump,
  calculateDailyVelocity,
  calculateRollingGainsFromSnapshots
} from '../../lib/math.mjs';
import { jsonbParam } from '../../db/client.mjs';

/**
 * Verifies whether a pin belongs to the caller's workspace across all workspace-scoped
 * pin membership tables (campaign_tracked_pins, workspace_watchlist, workspace_newborn_pins,
 * workspace_creator_tracked_pins, SERP keyword_folders, competitor_board_pins folders,
 * campaign_pin_graph_seeds, competitor_seed_pins).
 * Returns `{ owned: true, otherWorkspaceCount }` or throws HTTP 404 when foreign/unowned.
 */
export async function assertPinInWorkspace(sql, pinId, workspaceId) {
  const cleanPinId = String(pinId || '').trim();
  const wid = Number(workspaceId);
  if (!cleanPinId || !Number.isInteger(wid) || wid <= 0) {
    const err = new Error('Valid pin_id and workspace_id are required.');
    err.status = 400;
    throw err;
  }
  if (!sql || typeof sql !== 'function') {
    return { owned: true, otherWorkspaceCount: 0 };
  }

  const rows = await sql`
    WITH pin_workspaces AS (
      SELECT DISTINCT ctp.workspace_id AS wid
      FROM campaign_tracked_pins ctp
      WHERE ctp.pin_id = ${cleanPinId}
      UNION
      SELECT DISTINCT ww.workspace_id AS wid
      FROM workspace_watchlist ww
      WHERE ww.entity_type = 'pin' AND ww.entity_key = ${cleanPinId}
      UNION
      SELECT DISTINCT wnp.workspace_id AS wid
      FROM workspace_newborn_pins wnp
      WHERE wnp.pin_id = ${cleanPinId}
      UNION
      SELECT DISTINCT wctp.workspace_id AS wid
      FROM workspace_creator_tracked_pins wctp
      WHERE wctp.pin_id = ${cleanPinId}
        AND wctp.is_active = TRUE
      UNION
      SELECT DISTINCT ksp.workspace_id AS wid
      FROM keyword_serp_positions ksp
      WHERE ksp.pin_id = ${cleanPinId}
        AND (
          EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = ksp.workspace_id AND wk.keyword_id = ksp.keyword_id)
          OR EXISTS (
            SELECT 1 FROM keyword_folder_items kfi
            JOIN keyword_folders kf ON kf.id = kfi.folder_id
            WHERE kfi.keyword_id = ksp.keyword_id AND kf.workspace_id = ksp.workspace_id
          )
        )
      UNION
      SELECT DISTINCT kf.workspace_id AS wid
      FROM competitor_board_pins cbp
      JOIN folder_competitor_items fci ON fci.competitor_id = cbp.competitor_id
      JOIN keyword_folders kf ON kf.id = fci.folder_id
      WHERE cbp.pin_id = ${cleanPinId}
      UNION
      SELECT DISTINCT wctp_c.workspace_id AS wid
      FROM competitor_board_pins cbp_t
      JOIN workspace_creator_tracked_pins wctp_c ON wctp_c.competitor_id = cbp_t.competitor_id
      WHERE cbp_t.pin_id = ${cleanPinId}
      UNION
      SELECT DISTINCT ww_c.workspace_id AS wid
      FROM competitor_board_pins cbp_w JOIN competitor_profiles cp_w ON cp_w.id = cbp_w.competitor_id
      JOIN workspace_watchlist ww_c ON ww_c.entity_type = 'creator' AND LOWER(ww_c.entity_key) = LOWER(cp_w.username)
      WHERE cbp_w.pin_id = ${cleanPinId}
      UNION
      SELECT DISTINCT cpgs.workspace_id AS wid
      FROM campaign_pin_graph_seeds cpgs
      WHERE cpgs.seed_pin_id = ${cleanPinId}
      UNION
      SELECT DISTINCT cpgs.workspace_id AS wid
      FROM candidate_graph_nodes cgn
      JOIN campaign_pin_graph_seeds cpgs ON cpgs.seed_pin_id = cgn.seed_pin_id
      WHERE cgn.candidate_pin_id = ${cleanPinId}
      UNION
      SELECT DISTINCT csp.workspace_id AS wid
      FROM competitor_seed_pins csp
      WHERE csp.pin_id = ${cleanPinId}
    )
    SELECT
      BOOL_OR(wid = ${wid}) AS owned,
      COUNT(*) FILTER (WHERE wid <> ${wid})::int AS other_workspace_count
    FROM pin_workspaces;
  `;

  const row = Array.isArray(rows) ? rows[0] : null;
  const owned = Boolean(row?.owned);
  const otherWorkspaceCount = Number(row?.other_workspace_count || 0);
  if (!owned) {
    const err = new Error(`Pin ${cleanPinId} not found in current workspace`);
    err.status = 404;
    throw err;
  }
  return { owned: true, otherWorkspaceCount };
}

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
      let prev = null;
      for (let j = i - 1; j >= 0; j--) {
        if (chrono[j].save_count !== null) {
          prev = chrono[j];
          break;
        }
      }
      if (prev) {
        const prevDateStr = toDateKey(prev.recorded_date);
        const daysDiff = Math.max(1, Math.round((new Date(currDateStr) - new Date(prevDateStr)) / 86400000));
        const jumpOpts = {
          prevIsHydrated: Boolean(prev.is_hydrated),
          elapsedDays: daysDiff,
          pinCreatedAt: curr.created_at_pinterest || prev.created_at_pinterest || sharedCreatedAt
        };
        const isSaveJump = curr.save_count !== null && detectHydrationJump(prev, curr, jumpOpts);
        if (curr.save_count !== null) {
          newSaveVel = isSaveJump
            ? 0
            : calculateDailyVelocity({
                currentSaves: Number(curr.save_count),
                baselineSaves: Number(prev.save_count),
                currentRepins: Number(curr.repin_count ?? 0),
                baselineRepins: Number(prev.repin_count ?? 0),
                prevIsHydrated: jumpOpts.prevIsHydrated,
                pinCreatedAt: jumpOpts.pinCreatedAt,
                currentDate: currDateStr,
                baselineDate: prevDateStr,
                maxCap: 25000
              });
        }
        if (curr.repin_count !== null && prev.repin_count !== null) {
          if (isSaveJump || isRepinHydrationJump(prev, curr, jumpOpts)) {
            newRepinVel = 0;
          } else {
            const repinsDiff = Math.max(0, Number(curr.repin_count) - Number(prev.repin_count));
            newRepinVel = Math.min(25000, Math.round((repinsDiff / daysDiff) * 100) / 100);
          }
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

  const runInTx = async (fn) => (typeof sql?.begin === 'function' ? sql.begin(fn) : fn(sql));
  const isIntradayTarget = target.startsWith('intra_') || target.startsWith('intraday_');
  if (isIntradayTarget) {
    if (sql) {
      try {
        await runInTx(async (tx) => {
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
      await runInTx(async (tx) => {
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
          const parseNullablePromoMetric = (val) => {
            if (val === null || val === undefined || val === '') return null;
            const n = Number(val);
            return Number.isFinite(n) ? Math.max(0, n) : null;
          };
          const promoSaves = parseNullablePromoMetric(promoted.save_count);
          const promoRepins = parseNullablePromoMetric(promoted.repin_count);
          const promoComments = parseNullablePromoMetric(promoted.comment_count);
          const promoShares = parseNullablePromoMetric(promoted.share_count);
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
