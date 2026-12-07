/**
 * src/modules/pins/dossier-reader.mjs
 *
 * Pure Read-Only Pin Dossier & Historical Trajectory Public Facade:
 * - synthesizeCanonicalMasterRecord: Unifies UMP + workspace_newborn_pins overlay.
 * - getPinDossier: Single-roundtrip pure read returning unified dossier (or null if missing).
 * - fetchUniversalPinDossier: Unified 4-Pillar Pin Dossier combining master pin creative,
 *   daily trajectory snapshots, SERP keyword positions, competitor profile context,
 *   creator tracked-pin membership, and intraday checkpoints.
 * - fetchPinTrajectory: Chronological daily snapshot metrics from pins_daily_metrics.
 */

import { isMultiStageHydrationJump } from '../../lib/math.mjs';
import { resolvePinWorkspaceAnchorDate } from '../workspaces/ownership-sql.mjs';
import { synthesizeCanonicalMasterRecord } from './dossier-normalizers.mjs';
import { loadRawPinDossierRows, queryPinTrajectoryRows } from './dossier-queries.mjs';
import { buildUnifiedDossier } from './dossier-builder.mjs';

export { synthesizeCanonicalMasterRecord };

/**
 * Pure Read-Only Pin Dossier (`getPinDossier`).
 * Returns unified dossier or `null` if pin not found in master / newborn overlay.
 */
export async function getPinDossier(sql, pinId, { snapshotLimit = 30, workspaceId = null, wsAnchorDateOverride = undefined } = {}) {
  const cleanPinId = String(pinId || '').trim();
  if (!cleanPinId || !sql) return null;

  const raw = await loadRawPinDossierRows(sql, cleanPinId, snapshotLimit, workspaceId, { wsAnchorDateOverride });
  if (raw.dbError) throw raw.dbError;
  if (!raw.pin && !raw.newbornContextRow) return null;

  const built = buildUnifiedDossier({ ...raw, cleanPinId });
  return built?.notFound ? null : built;
}

/**
 * Unified Universal 4-Pillar Pin Dossier (`fetchUniversalPinDossier`).
 * Single-DB pure read-only dossier retrieval returning unified dossier or structured error envelope.
 */
export async function fetchUniversalPinDossier({ sql = null, hubSql = null, pinId, workspaceId = null, wsAnchorDateOverride = undefined } = {}) {
  const dbSql = sql || hubSql;
  const cleanPinId = String(pinId || '').trim();
  if (!cleanPinId) throw new Error('Pin ID is required');
  if (!dbSql) {
    return {
      success: false,
      error: 'DB_UNAVAILABLE',
      reason: 'MISSING_SQL_CLIENT',
      message: 'Database connection is not configured.'
    };
  }

  const raw = await loadRawPinDossierRows(dbSql, cleanPinId, 90, workspaceId, { wsAnchorDateOverride });
  const built = buildUnifiedDossier({ ...raw, cleanPinId });

  if (built?.notFound) {
    if (built.dbError) {
      return {
        success: false,
        error: 'DB_UNAVAILABLE',
        reason: built.dbError.code || 'DB_ERROR',
        message: `Database query failed for pin ${cleanPinId}.`
      };
    }
    return {
      success: false,
      error: 'NOT_FOUND',
      message: `Pin ${cleanPinId} not found in any intelligence pillar.`
    };
  }

  return built;
}

/**
 * Unified Historical Pin Trajectory Retrieval (`fetchPinTrajectory`).
 * Retrieves chronological daily snapshot metrics from pins_daily_metrics.
 */
export async function fetchPinTrajectory({ sql = null, hubSql = null, pinId, timeframe = 'all', workspaceId = null, wsAnchorDateOverride = undefined } = {}) {
  const dbSql = sql || hubSql;
  const cleanId = String(pinId || '').trim();
  if (!cleanId || !dbSql) return { success: false, trajectory: [], snapshots: [] };

  const parsedDays = (() => {
    if (timeframe === 'all' || timeframe === null || timeframe === undefined || timeframe === '') return null;
    const m = String(timeframe).trim().toLowerCase().match(/^(\d+)d?$/);
    if (!m) return null;
    const d = parseInt(m[1], 10);
    return Number.isFinite(d) && d > 0 ? Math.min(3650, d) : null;
  })();

  try {
    const cleanWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;
    const wsAnchorDate = wsAnchorDateOverride !== undefined
      ? wsAnchorDateOverride
      : (cleanWid !== null
        ? await resolvePinWorkspaceAnchorDate(dbSql, cleanId, cleanWid)
        : null);
    const snapshots = await queryPinTrajectoryRows(dbSql, cleanId, parsedDays, { workspaceId, wsAnchorDateOverride: wsAnchorDate });
    const processedSnapshots = (snapshots || []).map((s) => ({ ...s }));
    const sharedCreatedAt =
      processedSnapshots.find((s) => s?.created_at_pinterest || s?.created_at)?.created_at_pinterest ??
      processedSnapshots.find((s) => s?.created_at)?.created_at ??
      null;
    const anchorIso = wsAnchorDate ? String(wsAnchorDate).slice(0, 10) : null;
    for (let i = 0; i < processedSnapshots.length; i++) {
      const row = processedSnapshots[i];
      const rowDayIso = String(row.snapshot_date || row.recorded_date || '').slice(0, 10);
      const isWorkspaceAnchorDay = Boolean(anchorIso && rowDayIso && rowDayIso <= anchorIso);
      const isGlobalFirstBaselineDay = i === 0 && (parsedDays === null || processedSnapshots.length === 1);
      if (isWorkspaceAnchorDay || isGlobalFirstBaselineDay) {
        row.is_baseline = true;
        row.is_hydration_jump = false;
        row.daily_save_velocity = null;
        row.daily_repin_velocity = null;
      }
    }
    for (let i = 1; i < processedSnapshots.length; i++) {
      const prev = processedSnapshots[i - 1];
      const curr = processedSnapshots[i];
      if (curr.is_baseline === true) continue;
      const currDayMs = Date.parse(String(curr.snapshot_date || '').slice(0, 10));
      const prevDayMs = Date.parse(String(prev.snapshot_date || '').slice(0, 10));
      const daysDiff = (Number.isFinite(currDayMs) && Number.isFinite(prevDayMs) && currDayMs >= prevDayMs)
        ? Math.max(1, Math.round((currDayMs - prevDayMs) / 86400000))
        : 1;
      const isJump = isMultiStageHydrationJump(prev, curr, {
        prevIsHydrated: Boolean(prev.is_hydrated),
        elapsedDays: daysDiff,
        pinCreatedAt: curr.created_at_pinterest || prev.created_at_pinterest || sharedCreatedAt
      });
      if (isJump) {
        curr.is_hydration_jump = true;
        curr.velocity_mode = 'hydration_amortized';
        curr.daily_save_velocity = 0;
      } else {
        curr.is_hydration_jump = false;
        curr.velocity_mode = 'normal';
      }
    }

    return {
      success: true,
      timeframe,
      trajectory: processedSnapshots,
      snapshots: processedSnapshots
    };
  } catch (err) {
    console.error(`[PinRepository.fetchPinTrajectory] Error for Pin ${cleanId}:`, err?.message || err);
    return { success: false, trajectory: [], snapshots: [], error: err.message };
  }
}
