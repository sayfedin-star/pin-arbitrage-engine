/**
 * src/modules/pins/dossier-queries.mjs
 *
 * Pure read-only SQL loaders for Pin Dossiers and Workspace-Anchored Historical Trajectories (`< 180 LOC`).
 * Delegates provenance sub-queries to `dossier-provenance-queries.mjs` and Pillar 3 Related Pins
 * to `dossier-related.mjs`.
 */

import { resolvePinWorkspaceAnchorDate } from '../workspaces/ownership-sql.mjs';
import { loadPinRelatedPinsContext } from './dossier-related.mjs';
import {
  loadPinCreatorProfileRow,
  loadPinCampaignProvenanceRows,
  loadPinNewbornContextRow,
  loadPinCreatorTrackedRows
} from './dossier-provenance-queries.mjs';

export async function loadRawPinDossierRows(sql, cleanPinId, snapshotLimit = 30, workspaceId = null, { wsAnchorDateOverride = undefined } = {}) {
  const effectiveSnapLimit = Math.max(1, Math.min(Number(snapshotLimit) || 30, 365));
  const cleanWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;
  let dbError = null;
  const captureDbErr = (err) => {
    if (!dbError && err) dbError = err;
  };

  const effectiveWatchlistWid = cleanWid || 1;
  const wsAnchorDate = wsAnchorDateOverride !== undefined
    ? wsAnchorDateOverride
    : (cleanWid !== null
      ? await resolvePinWorkspaceAnchorDate(sql, cleanPinId, cleanWid)
      : null);

  const [
    pinRows, trajectoryRows, serpRows, creatorProfile,
    trackedCampaignRows, newbornContextRow, watchlistRows, creatorTrackedRows, relatedPinsContext
  ] = await Promise.all([
    sql`
      SELECT
        pin_id, creator_username, pinner_username, origin_creator_username,
        board_id, board_name, board_slug, board_url, board_order_modified_at,
        title, domain, clean_domain, destination_url, is_linkless,
        image_url, description, alt_text, dominant_color, visual_annotations, created_at_pinterest,
        first_discovered_pillar, first_discovered_at, first_discovered_at AS first_saved_at,
        last_scraped_at, last_scraped_at AS last_resaved_at, updated_at,
        save_count, repin_count, comment_count, share_count, reaction_count, is_hydrated,
        daily_save_velocity, daily_repin_velocity, delta_saves_24h, delta_repins_24h,
        gains_5d, gains_7d, gains_10d, gains_15d,
        is_product, is_video, is_carousel, has_ai_disclosure, creation_method, upload_provenance,
        image_signature, seo_noindex_reason, is_repin, canonical_pin_id, root_pin_id, root_age_verified,
        COALESCE(metadata, '{}'::jsonb) AS metadata
      FROM universal_master_pins
      WHERE pin_id = ${cleanPinId}
      LIMIT 1;
    `.catch((err) => { captureDbErr(err); return []; }),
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
    `.catch((err) => { captureDbErr(err); return []; }),
    sql`
      SELECT
        ksp.keyword_id,
        tk.keyword AS keyword_name,
        ksp.rank_position,
        ksp.prev_rank_position,
        ksp.guest_rank_position,
        ksp.prev_guest_rank_position,
        ksp.last_known_guest_rank,
        ksp.serp_presence,
        ksp.guest_seen_count,
        ksp.is_displaced,
        ksp.last_known_rank,
        ksp.displaced_date,
        ksp.vacuum_opportunity_score,
        '{}'::jsonb AS metadata,
        COALESCE(ksp.crawled_at, ksp.updated_at) AS crawled_at,
        ksp.updated_at
      FROM keyword_serp_positions ksp
      LEFT JOIN tracked_keywords tk ON tk.id = ksp.keyword_id
      WHERE ksp.pin_id = ${cleanPinId}
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
        )
        AND (${cleanWid}::int IS NULL OR ksp.workspace_id = ${cleanWid})
        AND (${cleanWid}::int IS NULL OR EXISTS (
          SELECT 1 FROM keyword_folder_items kfi
          JOIN keyword_folders kf ON kf.id = kfi.folder_id
          WHERE kfi.keyword_id = ksp.keyword_id AND kfi.workspace_id = ${cleanWid} AND kf.workspace_id = ${cleanWid}
        ) OR EXISTS (
          SELECT 1 FROM workspace_keywords wk_ws
          WHERE wk_ws.workspace_id = ${cleanWid} AND wk_ws.keyword_id = ksp.keyword_id
        ))
      ORDER BY ksp.is_displaced ASC, COALESCE(ksp.rank_position, ksp.guest_rank_position) ASC NULLS LAST;
    `.catch((err) => { captureDbErr(err); return []; }),
    loadPinCreatorProfileRow(sql, cleanPinId, cleanWid, effectiveWatchlistWid),
    loadPinCampaignProvenanceRows(sql, cleanPinId, cleanWid),
    loadPinNewbornContextRow(sql, cleanPinId, cleanWid, captureDbErr),
    sql`
      SELECT id, workspace_id, entity_type, entity_key, sweep_mode, is_paused, notes, created_at
      FROM workspace_watchlist
      WHERE workspace_id = ${effectiveWatchlistWid}
        AND entity_type = 'pin'
        AND LOWER(entity_key) = LOWER(${cleanPinId})
      LIMIT 1;
    `.catch((err) => {
      captureDbErr(err);
      console.warn(`[dossier-reader] Watchlist lookup warning for pin ${cleanPinId}:`, err?.message || err);
      return [];
    }),
    loadPinCreatorTrackedRows(sql, cleanPinId, cleanWid),
    loadPinRelatedPinsContext(sql, cleanPinId, { workspaceId: effectiveWatchlistWid, limit: 25 })
  ]);

  return {
    pin: pinRows?.[0] || null,
    trajectoryRows: Array.isArray(trajectoryRows) ? trajectoryRows : [],
    serpRows: Array.isArray(serpRows) ? serpRows : [],
    creatorProfile,
    trackedCampaignRows,
    newbornContextRow,
    watchlistRow: watchlistRows?.[0] || null,
    creatorTrackedRows,
    relatedPinsContext,
    wsAnchorDate,
    workspaceId: effectiveWatchlistWid,
    dbError
  };
}

export async function queryPinTrajectoryRows(dbSql, cleanId, parsedDays = null, { workspaceId = null, wsAnchorDateOverride = undefined } = {}) {
  const cleanWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;
  const wsAnchorDate = wsAnchorDateOverride !== undefined
    ? wsAnchorDateOverride
    : (cleanWid !== null ? await resolvePinWorkspaceAnchorDate(dbSql, cleanId, cleanWid) : null);

  if (parsedDays !== null) {
    return await dbSql`
      SELECT
        recorded_date::text AS snapshot_date,
        is_hydrated,
        save_count,
        CASE WHEN ${wsAnchorDate}::date IS NOT NULL AND recorded_date <= ${wsAnchorDate}::date THEN NULL ELSE daily_save_velocity END AS daily_save_velocity,
        CASE WHEN ${wsAnchorDate}::date IS NOT NULL AND recorded_date <= ${wsAnchorDate}::date THEN NULL ELSE daily_repin_velocity END AS daily_repin_velocity,
        reaction_count,
        repin_count,
        comment_count,
        share_count,
        updated_at,
        updated_at AS crawled_at,
        (SELECT ump.created_at_pinterest FROM universal_master_pins ump WHERE ump.pin_id = pins_daily_metrics.pin_id) AS created_at_pinterest
      FROM pins_daily_metrics
      WHERE pin_id = ${cleanId}
        AND recorded_date >= ((NOW() AT TIME ZONE 'UTC')::date - MAKE_INTERVAL(days => ${parsedDays}))::date
        AND (${wsAnchorDate}::date IS NULL OR recorded_date >= ${wsAnchorDate}::date)
      ORDER BY recorded_date ASC;
    `;
  }

  return await dbSql`
    SELECT
      recorded_date::text AS snapshot_date,
      is_hydrated,
      save_count,
      CASE WHEN ${wsAnchorDate}::date IS NOT NULL AND recorded_date <= ${wsAnchorDate}::date THEN NULL ELSE daily_save_velocity END AS daily_save_velocity,
      CASE WHEN ${wsAnchorDate}::date IS NOT NULL AND recorded_date <= ${wsAnchorDate}::date THEN NULL ELSE daily_repin_velocity END AS daily_repin_velocity,
      reaction_count,
      repin_count,
      comment_count,
      share_count,
      updated_at,
      updated_at AS crawled_at,
      (SELECT ump.created_at_pinterest FROM universal_master_pins ump WHERE ump.pin_id = pins_daily_metrics.pin_id) AS created_at_pinterest
    FROM pins_daily_metrics
    WHERE pin_id = ${cleanId}
      AND (${wsAnchorDate}::date IS NULL OR recorded_date >= ${wsAnchorDate}::date)
    ORDER BY recorded_date ASC;
  `;
}
