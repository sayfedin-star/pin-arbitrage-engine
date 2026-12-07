/**
 * src/modules/pins/dossier-queries.mjs
 *
 * Pure fail-closed SQL loader for Unified Pin Dossiers (`< 100 LOC`).
 * Executes exactly 5 parallel statements in RT 2 (6 total statements across 2 sequential RTs
 * when paired with RT 1 `assertPinVisibleWithAnchor`):
 *   1. `loadPinMasterAndDomainSummary` (UMP + pin/domain watchlist + rollup + domain_facts)
 *   2. `pins_daily_metrics` (workspace-anchored trajectory with `daily_repin_velocity`)
 *   3. `loadPinSerpCampaignsAndNewborn` (Dual-SERP + campaigns + newborn overlay)
 *   4. `loadPinCreatorProfileRow` (creator summary + 2-row follower delta + ws-owned pin stats)
 *   5. `loadPinRelatedPinsContext` (1-CTE outgoing nodes + reverse edges + arbitrage summary)
 */

import { resolvePinWorkspaceAnchorDate } from '../workspaces/ownership-sql.mjs';
import { loadPinMasterAndDomainSummary } from './dossier-domain-summary.mjs';
import { loadPinRelatedPinsContext } from './dossier-related.mjs';
import {
  loadPinCreatorProfileRow,
  loadPinSerpCampaignsAndNewborn
} from './dossier-provenance-queries.mjs';

export async function loadRawPinDossierRows(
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
      limit: 25,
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
