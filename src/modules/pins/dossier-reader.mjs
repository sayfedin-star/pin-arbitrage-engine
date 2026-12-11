/**
 * src/modules/pins/dossier-reader.mjs
 *
 * Pure Read-Only Pin Dossier Public Facade & Fail-Closed SQL Loader:
 * - `synthesizeCanonicalMasterRecord`: Unifies UMP + `workspace_newborn_pins` overlay.
 * - `fetchUniversalPinDossier`: Fail-closed unified dossier executing 5 parallel statements
 *   in RT 2 and returning canonical `#19 §6` payload or `{ success: false, error }`.
 */

import { normalizeCleanDomain } from '../../domain/pin-intelligence.mjs';
import { sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { pinDossierCache } from '../../lib/cache-registry.mjs';
import { resolvePinWorkspaceAnchorDate } from '../workspaces/ownership-sql.mjs';
import { workspaceOwnsCrawledGraphSeedSql } from '../workspaces/seed-ownership-sql.mjs';
import { synthesizeCanonicalMasterRecord } from './dossier-normalizers.mjs';
import { loadPinMasterAndDomainSummary } from './dossier-domain-summary.mjs';
import { loadPinRelatedPinsContext } from './dossier-related.mjs';
import {
  loadPinCreatorProfileRow,
  loadPinSerpCampaignsAndNewborn
} from './dossier-provenance-queries.mjs';
import { buildUnifiedDossier } from './dossier-builder.mjs';

export { synthesizeCanonicalMasterRecord };

const sqlInstanceTags = new WeakMap();
let nextSqlInstanceTag = 1;

function getSqlInstanceTag(sql) {
  if (!sql || (typeof sql !== 'function' && typeof sql !== 'object')) return 0;
  let tag = sqlInstanceTags.get(sql);
  if (!tag) {
    tag = nextSqlInstanceTag++;
    sqlInstanceTags.set(sql, tag);
  }
  return tag;
}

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
    gains_5d: null,
    gains_7d: null,
    gains_10d: null,
    gains_15d: null,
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

async function loadCandidateGraphMasterFallback(sql, cleanPinId, wid, captureDbErr) {
  const rows = await sql`
    SELECT
      cgn.candidate_pin_id,
      cgn.seed_pin_id,
      cgn.title,
      cgn.image_url,
      cgn.dominant_color,
      cgn.saves,
      cgn.repins,
      cgn.daily_velocity,
      cgn.domain,
      cgn.destination_url,
      cgn.is_product,
      cgn.is_video,
      cgn.creator_username,
      cgn.creator_name,
      cgn.pin_created_at,
      cgn.ocr_text,
      cgn.extracted_at
    FROM candidate_graph_nodes cgn
    WHERE cgn.candidate_pin_id = ${cleanPinId}
      AND ${workspaceOwnsCrawledGraphSeedSql(sql, wid, 'cgn.seed_pin_id')}
    ORDER BY cgn.saves DESC NULLS LAST, cgn.extracted_at DESC NULLS LAST
    LIMIT 1;
  `.catch((err) => {
    if (typeof captureDbErr === 'function') captureDbErr(err);
    return [];
  });
  return synthesizeGraphCandidatePinRow(Array.isArray(rows) ? rows[0] : null, cleanPinId);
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

  let resolvedPin = masterAndDomain?.pin || null;
  if (!resolvedPin && !serpCampaignsNewborn?.newbornContextRow && !dbError) {
    resolvedPin = await loadCandidateGraphMasterFallback(sql, cleanPinId, effectiveWatchlistWid, captureDbErr);
  }

  return {
    pin: resolvedPin,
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

  const effectiveWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : 1;
  const cacheKey = `ws:${effectiveWid}:pin:${cleanPinId}:kw:${focusedKeywordId || 0}:r:${String(range || 'all').toLowerCase()}:db:${getSqlInstanceTag(sql)}`;

  const loadAndBuild = async () => {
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
  };

  return await pinDossierCache.getOrFetch(cacheKey, loadAndBuild, {
    forceRefresh: Boolean(bypassCache),
    shouldCache: (val) => Boolean(val && val.success === true && val.pin_id)
  });
}
