/**
 * src/modules/pins/dossier-reader.mjs
 *
 * Pure Read-Only Pin Dossier Public Facade & Fail-Closed SQL Loader:
 * - `synthesizeCanonicalMasterRecord`: Unifies UMP + `workspace_newborn_pins` overlay.
 * - `fetchUniversalPinDossier`: Fail-closed unified dossier executing 5 parallel statements
 *   in RT 2 and returning canonical `#19 §6` payload or `{ success: false, error }`.
 */

import { resolvePinWorkspaceAnchorDate } from '../workspaces/ownership-sql.mjs';
import { synthesizeCanonicalMasterRecord } from './dossier-normalizers.mjs';
import { loadPinMasterAndDomainSummary } from './dossier-domain-summary.mjs';
import { loadPinRelatedPinsContext } from './dossier-related.mjs';
import {
  loadPinCreatorProfileRow,
  loadPinSerpCampaignsAndNewborn
} from './dossier-provenance-queries.mjs';
import { buildUnifiedDossier } from './dossier-builder.mjs';

export { synthesizeCanonicalMasterRecord };

async function loadRawPinDossierRows(
  sql,
  cleanPinId,
  snapshotLimit = 90,
  workspaceId = null,
  { wsAnchorDateOverride = undefined } = {}
) {
  const effectiveSnapLimit = Math.max(1, Math.min(Number(snapshotLimit) || 90, 365));
  const cleanWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;
  let dbError = null;
  const captureDbErr = (err) => {
    if (!dbError && err) dbError = err;
  };

  const effectiveWatchlistWid = cleanWid || 1;
  let wsAnchorDate = wsAnchorDateOverride;
  if (wsAnchorDate === undefined) {
    try {
      wsAnchorDate = cleanWid !== null
        ? await resolvePinWorkspaceAnchorDate(sql, cleanPinId, cleanWid)
        : null;
    } catch (err) {
      captureDbErr(err);
      wsAnchorDate = null;
    }
  }

  const [
    masterAndDomain,
    trajectoryRows,
    serpCampaignsNewborn,
    creatorProfile,
    relatedPinsContext
  ] = await Promise.all([
    loadPinMasterAndDomainSummary(sql, cleanPinId, effectiveWatchlistWid, captureDbErr),
    sql`
      SELECT
        pin_id, recorded_date::text AS snapshot_date, is_hydrated,
        save_count, repin_count, comment_count, share_count, reaction_count,
        CASE WHEN ${wsAnchorDate}::date IS NOT NULL AND recorded_date <= ${wsAnchorDate}::date THEN NULL ELSE daily_save_velocity END AS daily_save_velocity,
        CASE WHEN ${wsAnchorDate}::date IS NOT NULL AND recorded_date <= ${wsAnchorDate}::date THEN NULL ELSE daily_repin_velocity END AS daily_repin_velocity,
        updated_at
      FROM pins_daily_metrics
      WHERE pin_id = ${cleanPinId}
        AND (${wsAnchorDate}::date IS NULL OR recorded_date >= ${wsAnchorDate}::date)
      ORDER BY recorded_date DESC
      LIMIT ${effectiveSnapLimit};
    `.catch((err) => {
      captureDbErr(err);
      return [];
    }),
    loadPinSerpCampaignsAndNewborn(sql, cleanPinId, cleanWid, captureDbErr),
    loadPinCreatorProfileRow(sql, cleanPinId, cleanWid, effectiveWatchlistWid, captureDbErr),
    loadPinRelatedPinsContext(sql, cleanPinId, {
      workspaceId: effectiveWatchlistWid,
      limit: 250,
      captureDbErr
    })
  ]);

  return {
    pin: masterAndDomain?.pin || null,
    watchlistRow: masterAndDomain?.watchlistRow || null,
    trajectoryRows: Array.isArray(trajectoryRows) ? trajectoryRows : [],
    serpRows: Array.isArray(serpCampaignsNewborn?.serpRows) ? serpCampaignsNewborn.serpRows : [],
    trackedCampaignRows: Array.isArray(serpCampaignsNewborn?.trackedCampaignRows) ? serpCampaignsNewborn.trackedCampaignRows : [],
    newbornContextRow: serpCampaignsNewborn?.newbornContextRow || null,
    creatorProfile,
    relatedPinsContext,
    wsAnchorDate,
    workspaceId: effectiveWatchlistWid,
    dbError
  };
}

/**
 * Unified Universal Pin Dossier (`fetchUniversalPinDossier`).
 * Fail-closed: returns `{ success: false, error: 'DB_UNAVAILABLE' }` if ANY sub-loader fails.
 */
export async function fetchUniversalPinDossier({
  sql = null,
  pinId,
  workspaceId = null,
  wsAnchorDateOverride = undefined,
  focusedKeywordId = null,
  range = 'all'
} = {}) {
  const cleanPinId = String(pinId || '').trim();
  if (!cleanPinId) throw new Error('Pin ID is required');
  if (!sql) {
    return {
      success: false,
      error: 'DB_UNAVAILABLE',
      reason: 'MISSING_SQL_CLIENT',
      message: 'Database connection is not configured.'
    };
  }

  const raw = await loadRawPinDossierRows(sql, cleanPinId, 90, workspaceId, { wsAnchorDateOverride });
  if (raw.dbError) {
    return {
      success: false,
      error: 'DB_UNAVAILABLE',
      reason: raw.dbError.code || 'DB_ERROR',
      message: `Database query failed for pin ${cleanPinId}.`
    };
  }

  const built = buildUnifiedDossier({ ...raw, cleanPinId, focusedKeywordId, range });
  if (built?.notFound) {
    return {
      success: false,
      error: 'NOT_FOUND',
      message: `Pin ${cleanPinId} not found in any intelligence pillar.`
    };
  }

  return built;
}
