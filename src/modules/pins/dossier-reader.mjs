/**
 * src/modules/pins/dossier-reader.mjs
 *
 * Pure Read-Only Pin Dossier Public Facade & Fail-Closed SQL Loader:
 * - `synthesizeCanonicalMasterRecord`: Unifies UMP + `workspace_newborn_pins` overlay.
 * - `fetchUniversalPinDossier`: Fail-closed unified dossier executing 5 parallel statements
 *   in RT 2 and returning canonical `#19 §6` payload or `{ success: false, error }`.
 */

import { isFatalPgSqlError } from '../../db/retry.mjs';
import { getSqlInstanceTag } from '../../lib/sql-guards.mjs';
import { normalizeCleanDomain } from '../../domain/pin-intelligence-domain.mjs';
import { sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { pinDossierCache } from '../../lib/cache-registry.mjs';
import { resolvePinWorkspaceAnchorDate } from '../workspaces/ownership-sql.mjs';
import { loadPinMasterAndDomainSummary } from './dossier-domain-summary.mjs';
import { loadPinRelatedPinsContext } from './dossier-related.mjs';
import {
  loadPinCreatorProfileRow,
  loadPinSerpCampaignsAndNewborn
} from './dossier-provenance-queries.mjs';
import { buildUnifiedDossier } from './dossier-builder.mjs';

function synthesizeGraphCandidatePinRow(cgnRow, cleanPinId) {
  if (!cgnRow) return null;
  const destUrl = sanitizeDestinationUrl(cgnRow.destination_url || '') || '';
  const cleanDomain = normalizeCleanDomain(cgnRow.domain || '', {
    strictFqdn: true,
    excludeInternal: true,
    fallbackUrl: destUrl
  }) || null;
  const isLinkless = !destUrl && !cleanDomain;
  const savesNum = cgnRow.saves != null && Number.isFinite(Number(cgnRow.saves)) ? Math.max(0, Number(cgnRow.saves)) : null;
  const repinsNum = cgnRow.repins != null && Number.isFinite(Number(cgnRow.repins)) ? Math.max(0, Number(cgnRow.repins)) : null;
  const toIso = (v) => (v ? (v instanceof Date ? v.toISOString() : String(v)) : null);
  const extractedIso = toIso(cgnRow.extracted_at);
  const createdIso = toIso(cgnRow.pin_created_at);
  return {
    pin_id: String(cgnRow.candidate_pin_id || cleanPinId),
    creator_username: cgnRow.creator_username || '',
    pinner_username: null,
    origin_creator_username: cgnRow.creator_username || null,
    board_id: null,
    board_name: '',
    board_slug: null,
    board_url: null,
    board_order_modified_at: null,
    title: cgnRow.title || '',
    domain: isLinkless ? '' : (cleanDomain || ''),
    clean_domain: isLinkless ? null : cleanDomain,
    destination_url: destUrl,
    is_linkless: isLinkless,
    image_url: sanitizeHttpUrl(cgnRow.image_url || '', { allowRelative: false }) || '',
    description: '',
    alt_text: '',
    dominant_color: cgnRow.dominant_color || '#888888',
    visual_annotations: [],
    created_at_pinterest: createdIso,
    first_discovered_pillar: 'related',
    first_discovered_at: extractedIso,
    last_scraped_at: extractedIso,
    updated_at: extractedIso,
    url_global_saves: null,
    save_count: savesNum,
    repin_count: repinsNum,
    comment_count: 0,
    share_count: 0,
    reaction_count: 0,
    is_hydrated: savesNum !== null,
    daily_save_velocity: null,
    daily_repin_velocity: null,
    delta_saves_24h: null,
    delta_repins_24h: null,
    gains_7d: null,
    is_product: Boolean(cgnRow.is_product),
    is_video: Boolean(cgnRow.is_video),
    is_carousel: false,
    has_ai_disclosure: false,
    creation_method: 'pinterest_platform',
    upload_provenance: 'UNKNOWN',
    image_signature: null,
    seo_noindex_reason: null,
    is_repin: false,
    canonical_pin_id: null,
    root_pin_id: null,
    root_age_verified: false,
    metadata: cgnRow.ocr_text
      ? { ocr_text: String(cgnRow.ocr_text), graph_candidate_fallback: true }
      : { graph_candidate_fallback: true }
  };
}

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
    if (!err) return;
    if (!dbError || (isFatalPgSqlError(err) && !isFatalPgSqlError(dbError))) dbError = err;
  };

  const effectiveWatchlistWid = cleanWid || 1;
  const trajAnchorParam = wsAnchorDateOverride !== undefined ? wsAnchorDateOverride : null;
  const anchorPromise = wsAnchorDateOverride !== undefined
    ? Promise.resolve(wsAnchorDateOverride)
    : (cleanWid !== null
        ? resolvePinWorkspaceAnchorDate(sql, cleanPinId, cleanWid).catch((err) => {
            if (isFatalPgSqlError(err)) throw err;
            captureDbErr(err);
            return null;
          })
        : Promise.resolve(null));

  const [
    wsAnchorDate,
    masterAndDomain,
    rawTrajectoryRows,
    serpCampaignsNewborn,
    creatorProfile,
    relatedPinsContext
  ] = await Promise.all([
    anchorPromise,
    loadPinMasterAndDomainSummary(sql, cleanPinId, effectiveWatchlistWid, captureDbErr),
    sql`
      SELECT
        pin_id, recorded_date::text AS snapshot_date, is_hydrated,
        save_count, repin_count, comment_count, share_count, reaction_count,
        CASE
          WHEN ${trajAnchorParam}::date IS NOT NULL AND recorded_date <= ${trajAnchorParam}::date THEN NULL
          WHEN COALESCE(save_count, 0) >= 10000001 THEN 0
          ELSE daily_save_velocity
        END AS daily_save_velocity,
        CASE
          WHEN ${trajAnchorParam}::date IS NOT NULL AND recorded_date <= ${trajAnchorParam}::date THEN NULL
          WHEN COALESCE(repin_count, 0) >= 10000001 THEN 0
          ELSE daily_repin_velocity
        END AS daily_repin_velocity,
        updated_at
      FROM pins_daily_metrics
      WHERE pin_id = ${cleanPinId}
        AND (${trajAnchorParam}::date IS NULL OR recorded_date >= ${trajAnchorParam}::date)
      ORDER BY recorded_date DESC
      LIMIT ${effectiveSnapLimit};
    `.catch((err) => {
      if (isFatalPgSqlError(err)) throw err;
      captureDbErr(err);
      return [];
    }),
    loadPinSerpCampaignsAndNewborn(sql, cleanPinId, cleanWid, captureDbErr),
    loadPinCreatorProfileRow(sql, cleanPinId, cleanWid, effectiveWatchlistWid, captureDbErr),
    loadPinRelatedPinsContext(sql, cleanPinId, {
      workspaceId: effectiveWatchlistWid,
      limit: 10,
      sort: 'velocity',
      includeCandidateFallback: true,
      captureDbErr
    })
  ]);

  const trajectoryRows = (Array.isArray(rawTrajectoryRows) ? rawTrajectoryRows : [])
    .filter((r) => {
      if (!wsAnchorDate || wsAnchorDateOverride !== undefined) return true;
      const d = String(r?.snapshot_date || r?.recorded_date || '').slice(0, 10);
      return !d || d >= wsAnchorDate;
    })
    .map((r) => {
      if (!wsAnchorDate || wsAnchorDateOverride !== undefined) return r;
      const d = String(r?.snapshot_date || r?.recorded_date || '').slice(0, 10);
      return (d && d <= wsAnchorDate) ? { ...r, daily_save_velocity: null, daily_repin_velocity: null } : r;
    });

  const candidateFallbackRow = relatedPinsContext?.candidateFallbackRow || null;
  if (relatedPinsContext && Object.prototype.hasOwnProperty.call(relatedPinsContext, 'candidateFallbackRow')) {
    delete relatedPinsContext.candidateFallbackRow;
  }

  let resolvedPin = masterAndDomain?.pin || null;
  if (!resolvedPin && !serpCampaignsNewborn?.newbornContextRow && !dbError && candidateFallbackRow) {
    resolvedPin = synthesizeGraphCandidatePinRow(candidateFallbackRow, cleanPinId);
  }

  return {
    pin: resolvedPin,
    watchlistRow: masterAndDomain?.watchlistRow || null,
    trajectoryRows: Array.isArray(trajectoryRows) ? trajectoryRows : [],
    serpRows: Array.isArray(serpCampaignsNewborn?.serpRows) ? serpCampaignsNewborn.serpRows : [],
    dailySerpHistoryRows: Array.isArray(serpCampaignsNewborn?.dailySerpHistoryRows) ? serpCampaignsNewborn.dailySerpHistoryRows : [],
    popularPinsHistoryRows: Array.isArray(serpCampaignsNewborn?.popularPinsHistoryRows) ? serpCampaignsNewborn.popularPinsHistoryRows : [],
    trackedCampaignRows: Array.isArray(serpCampaignsNewborn?.trackedCampaignRows) ? serpCampaignsNewborn.trackedCampaignRows : [],
    newbornContextRow: serpCampaignsNewborn?.newbornContextRow || null,
    creatorProfile,
    relatedPinsContext,
    wsAnchorDate,
    workspaceId: effectiveWatchlistWid,
    dbError
  };
}

export function buildPinDossierCacheKey(workspaceId, pinId, { focusedKeywordId = null, range = 'all', sql = null } = {}) {
  const effectiveWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : 1;
  return `ws:${effectiveWid}:pin:${String(pinId || '').trim()}:kw:${focusedKeywordId || 0}:r:${String(range || 'all').toLowerCase()}:db:${getSqlInstanceTag(sql)}`;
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
  range = 'all',
  bypassCache = false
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

  const cacheKey = buildPinDossierCacheKey(workspaceId, cleanPinId, { focusedKeywordId, range, sql });

  const loadAndBuild = async () => {
    const raw = await loadRawPinDossierRows(sql, cleanPinId, 90, workspaceId, { wsAnchorDateOverride });
    if (raw.dbError) {
      if (isFatalPgSqlError(raw.dbError)) throw raw.dbError;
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
  };

  return await pinDossierCache.getOrFetch(cacheKey, loadAndBuild, {
    forceRefresh: Boolean(bypassCache),
    shouldCache: (val) => Boolean(val && val.success === true && val.pin_id)
  });
}
