/**
 * src/modules/creators/creator-detail-service.mjs
 *
 * Layer 4 — Comprehensive Creator Profile Dossier & Ecosystem Telemetry.
 * Single-pass `MATERIALIZED direct_pins` telemetry + inline external `domains[]`
 * + `linkless_summary` + honest `metrics_only` vs `full_sweep` workspace isolation.
 */

import { isPinterestInternalDomain } from '../domains/domain-constants.mjs';
import { queryDomainsWithDossierSet } from '../domains/enrichment-scope-sql.mjs';
import { normalizePinterestUsername, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import {
  formatCreatorDetailDomains,
  queryCreatorDetailMetricsAndDomains
} from './creator-detail-domains.mjs';
import {
  sanitizeCreatorWebsiteUrl,
  normalizeWatchlistMode,
  buildCreatorDetailResponse
} from './creator-detail-formatters.mjs';
import {
  resolveCreatorVerifiedDomainsFromDb,
  fetchActiveWorkspaceCampaignsForCreator
} from './creator-verified-domains-sql.mjs';

/**
 * Derives Pinterest's official domain-preview system handle (e.g. `spiceupbites.com` -> `preview_spiceupbites_com`).
 */
export function deriveBrandPreviewAlias(domain) {
  const clean = toSafePrimitiveString(domain).trim().toLowerCase().replace(/^https?:\/\/(www\.)?/, '').replace(/\/.*$/, '').replace(/^www\./, '');
  if (!clean || !clean.includes('.')) return '';
  return 'preview_' + clean.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

async function fetchProfileRowForDetail(sql, { numericId, cleanUsername, wid, generateIfEmpty }) {
  let profile = null;
  let resolvedId = numericId;
  let resolvedUsername = cleanUsername;

  if (!isNaN(resolvedId)) {
    const [pById] = wid !== null
      ? await sql`
          WITH target AS (SELECT * FROM competitor_profiles WHERE id = ${resolvedId} LIMIT 1),
          ws_watch AS (
            SELECT ww.sweep_mode, ww.is_paused
            FROM workspace_watchlist ww
            WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'creator'
              AND LOWER(ww.entity_key) = (SELECT LOWER(t.username) FROM target t LIMIT 1)
            LIMIT 1
          )
          SELECT
            cp.*,
            EXISTS (
              SELECT 1 FROM folder_competitor_items fci_fs
              WHERE fci_fs.workspace_id = ${wid}
                AND fci_fs.competitor_id = cp.id
                AND fci_fs.tracking_mode = 'full_sweep'
                AND fci_fs.is_active = TRUE
            ) AS _ws_campaign_full_sweep,
            (
              COALESCE(wsw.sweep_mode = 'full_sweep', FALSE)
              OR EXISTS (
                SELECT 1 FROM folder_competitor_items fci_fs
                WHERE fci_fs.workspace_id = ${wid}
                  AND fci_fs.competitor_id = cp.id
                  AND fci_fs.tracking_mode = 'full_sweep'
                  AND fci_fs.is_active = TRUE
              )
            ) AS _ws_has_full_sweep,
            (wsw.sweep_mode IS NOT NULL) AS _ws_is_watchlisted,
            COALESCE(wsw.is_paused, FALSE) AS _ws_is_paused,
            CASE
              WHEN wsw.sweep_mode = 'full_sweep' THEN 'full_sweep'
              WHEN wsw.sweep_mode IS NOT NULL THEN 'metrics_only'
              ELSE 'not_watched'
            END AS _ws_watchlist_mode
          FROM target cp
          LEFT JOIN ws_watch wsw ON TRUE;
        `
      : await sql`SELECT * FROM competitor_profiles WHERE id = ${resolvedId} LIMIT 1;`;
    if (pById) {
      const ownedHandle = normalizePinterestUsername(pById.username);
      if (resolvedUsername && ownedHandle && resolvedUsername !== ownedHandle) {
        throw Object.assign(new Error('Competitor profile not found.'), { status: 404, statusCode: 404, code: 'NOT_FOUND' });
      }
      profile = pById;
      resolvedUsername = ownedHandle;
    }
  } else if (resolvedUsername) {
    const [pByUsername] = wid !== null
      ? await sql`
          WITH target AS (SELECT * FROM competitor_profiles WHERE LOWER(username) = ${resolvedUsername} LIMIT 1),
          ws_watch AS (
            SELECT ww.sweep_mode, ww.is_paused
            FROM workspace_watchlist ww
            WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'creator'
              AND LOWER(ww.entity_key) = ${resolvedUsername}
            LIMIT 1
          )
          SELECT
            cp.*,
            EXISTS (
              SELECT 1 FROM folder_competitor_items fci_fs
              WHERE fci_fs.workspace_id = ${wid}
                AND fci_fs.competitor_id = cp.id
                AND fci_fs.tracking_mode = 'full_sweep'
                AND fci_fs.is_active = TRUE
            ) AS _ws_campaign_full_sweep,
            (
              COALESCE(wsw.sweep_mode = 'full_sweep', FALSE)
              OR EXISTS (
                SELECT 1 FROM folder_competitor_items fci_fs
                WHERE fci_fs.workspace_id = ${wid}
                  AND fci_fs.competitor_id = cp.id
                  AND fci_fs.tracking_mode = 'full_sweep'
                  AND fci_fs.is_active = TRUE
              )
            ) AS _ws_has_full_sweep,
            (wsw.sweep_mode IS NOT NULL) AS _ws_is_watchlisted,
            COALESCE(wsw.is_paused, FALSE) AS _ws_is_paused,
            CASE
              WHEN wsw.sweep_mode = 'full_sweep' THEN 'full_sweep'
              WHEN wsw.sweep_mode IS NOT NULL THEN 'metrics_only'
              ELSE 'not_watched'
            END AS _ws_watchlist_mode
          FROM target cp
          LEFT JOIN ws_watch wsw ON TRUE;
        `
      : await sql`SELECT * FROM competitor_profiles WHERE LOWER(username) = ${resolvedUsername} LIMIT 1;`;
    if (pByUsername) {
      profile = pByUsername;
      resolvedId = profile.id;
    }
  }

  if (!profile && generateIfEmpty && resolvedUsername && isNaN(resolvedId)) {
    [profile] = await sql`
      INSERT INTO competitor_profiles (username, display_name, updated_at)
      VALUES (${resolvedUsername}, ${resolvedUsername}, NOW())
      ON CONFLICT (username) DO UPDATE SET updated_at = NOW()
      RETURNING *;
    `;
  }
  return { profile, cleanUsername: resolvedUsername };
}

async function fetchCreatorBoardsForDetail(sql, { compId, normUser, fallbackUsername, effectiveFullSweep = true }) {
  const rows = await sql`
    SELECT
      cb.id, cb.competitor_id, cb.board_id, cb.name, cb.url,
      cb.pin_count, cb.follower_count, cb.section_count,
      cb.prev_pin_count, cb.pin_count_delta, cb.follower_count_delta, cb.section_count_delta,
      cb.prev_last_pinned_at, cb.first_indexed_at, cb.is_new_board, cb.last_metadata_synced_at,
      cb.total_saves, cb.total_repins,
      cb.saves_gain_last_sweep, cb.repins_gain_last_sweep, cb.pins_gain_last_sweep,
      cb.last_pinned_at, cb.board_created_at, cb.last_swept_at,
      cb.created_at, cb.updated_at, cb.metadata
    FROM competitor_boards cb
    WHERE cb.competitor_id = ${compId}
    ORDER BY cb.pin_count DESC NULLS LAST;
  `;
  if ((rows && rows.length > 0) || !effectiveFullSweep) return Array.isArray(rows) ? rows : [];

  const rawBoards = await sql`
    SELECT COALESCE(NULLIF(TRIM(ump.board_name), ''), 'General') AS name, COUNT(*)::int AS pin_count,
      0::int AS follower_count, COALESCE(SUM(COALESCE(ump.save_count, 0)), 0)::bigint AS total_saves,
      COALESCE(SUM(COALESCE(ump.repin_count, 0)), 0)::bigint AS total_repins,
      MAX(ump.created_at_pinterest) AS last_pinned_at, NULL::timestamptz AS board_created_at
    FROM competitor_board_pins cbp JOIN universal_master_pins ump ON ump.pin_id = cbp.pin_id
    WHERE cbp.competitor_id = ${compId} AND ump.board_name IS NOT NULL AND TRIM(ump.board_name) <> ''
    GROUP BY name ORDER BY pin_count DESC NULLS LAST;
  `;
  return (Array.isArray(rawBoards) ? rawBoards : []).map((b, idx) => ({
    id: idx + 1, competitor_id: compId, board_id: null, name: b.name,
    url: `https://www.pinterest.com/${normUser || fallbackUsername}/${encodeURIComponent(b.name.toLowerCase().replace(/\s+/g, '-'))}/`,
    pin_count: b.pin_count, follower_count: 0, section_count: 0,
    total_saves: Number(b.total_saves || 0), total_repins: Number(b.total_repins || 0),
    saves_gain_last_sweep: 0, repins_gain_last_sweep: 0, pins_gain_last_sweep: 0,
    last_pinned_at: b.last_pinned_at, board_created_at: null, created_at: null, metadata: {}
  }));
}

/**
 * Retrieve comprehensive details for a creator, including profile, historical snapshots,
 * deltas, strategy age, velocity, inline external domains[], linkless_summary,
 * domain ecosystem, and boards.
 */
export async function getCompetitorDetail(sql, competitorIdOrUsername, {
  generateIfEmpty = false,
  username = '',
  workspaceId = null,
  workspace_id = null,
  hasFullSweep = undefined,
  campaignFullSweep = undefined,
  isWatchlisted = undefined,
  isPaused = undefined,
  watchlistMode = undefined,
  includeCurators = false,
  prefetchedProfile = null
} = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId ?? workspace_id);
  let cleanUsername = username ? normalizePinterestUsername(username) : null;
  const isNumeric = typeof competitorIdOrUsername === 'number' || (typeof competitorIdOrUsername === 'string' && /^\d+$/.test(competitorIdOrUsername.trim()));
  const numericId = isNumeric ? parseInt(competitorIdOrUsername, 10) : NaN;
  if (!cleanUsername && !isNumeric) cleanUsername = normalizePinterestUsername(competitorIdOrUsername);

  let profile = null;
  if (prefetchedProfile && typeof prefetchedProfile === 'object' && prefetchedProfile.id != null) {
    const ownedHandle = normalizePinterestUsername(prefetchedProfile.username);
    if (cleanUsername && ownedHandle && cleanUsername !== ownedHandle) {
      throw Object.assign(new Error('Competitor profile not found.'), { status: 404, statusCode: 404, code: 'NOT_FOUND' });
    }
    profile = { ...prefetchedProfile };
    cleanUsername = ownedHandle || cleanUsername;
  } else {
    const fetched = await fetchProfileRowForDetail(sql, { numericId, cleanUsername, wid, generateIfEmpty });
    profile = fetched.profile;
    cleanUsername = fetched.cleanUsername;
  }

  if (!profile) {
    throw Object.assign(new Error('Competitor profile not found.'), { status: 404, statusCode: 404, code: 'NOT_FOUND' });
  }

  const effectiveCampaignFullSweep = typeof campaignFullSweep === 'boolean'
    ? campaignFullSweep
    : Boolean(profile._ws_campaign_full_sweep);
  const effectiveFullSweep = typeof hasFullSweep === 'boolean'
    ? hasFullSweep
    : (wid !== null ? Boolean(profile._ws_has_full_sweep || effectiveCampaignFullSweep) : true);
  const effectiveIsPaused = typeof isPaused === 'boolean'
    ? isPaused
    : Boolean(profile._ws_is_paused);
  const rawIsWatchlisted = typeof isWatchlisted === 'boolean'
    ? isWatchlisted
    : (typeof profile._ws_is_watchlisted === 'boolean' ? profile._ws_is_watchlisted : undefined);
  const effectiveWatchlistMode = normalizeWatchlistMode(
    watchlistMode !== undefined ? watchlistMode : profile._ws_watchlist_mode,
    effectiveFullSweep,
    rawIsWatchlisted
  );
  const effectiveIsWatchlisted = typeof rawIsWatchlisted === 'boolean'
    ? rawIsWatchlisted
    : (effectiveWatchlistMode !== 'not_watched');
  const {
    _ws_has_full_sweep: _dropFullSweep,
    _ws_campaign_full_sweep: _dropCampFullSweep,
    _ws_is_watchlisted: _dropIsWatchlisted,
    _ws_is_paused: _dropPaused,
    _ws_watchlist_mode: _dropMode,
    ...cleanProfileRow
  } = profile;
  profile = cleanProfileRow;

  const compId = profile.id;
  const normUser = cleanUsername || normalizePinterestUsername(profile.username);

  const sanitizedWebsiteUrl = sanitizeCreatorWebsiteUrl(profile.website_url);
  const verifiedInfo = await resolveCreatorVerifiedDomainsFromDb(sql, {
    compId,
    username: normUser,
    websiteUrl: sanitizedWebsiteUrl || '',
    metadata: profile.metadata,
    wid,
    effectiveFullSweep
  });
  let initialPrimaryDomain = verifiedInfo.primaryVerifiedDomain || verifiedInfo.bioDomain || '';
  if (initialPrimaryDomain && isPinterestInternalDomain(initialPrimaryDomain)) initialPrimaryDomain = '';

  const boardsPromise = fetchCreatorBoardsForDetail(sql, {
    compId,
    normUser,
    fallbackUsername: profile.username,
    effectiveFullSweep
  });

  const snapshotsPromise = sql`
    SELECT id, competitor_id, monthly_reach, profile_views, follower_count, total_pins, total_boards, recorded_date, metadata, created_at
    FROM competitor_history_snapshots
    WHERE competitor_id = ${compId}
    ORDER BY recorded_date ASC, id ASC;
  `;

  const metricsPromise = queryCreatorDetailMetricsAndDomains(sql, {
    compId,
    normUser,
    initialPrimaryDomain,
    verifiedDomains: verifiedInfo.verifiedDomains,
    includeCurators: Boolean(includeCurators),
    wid,
    effectiveFullSweep
  });
  const campaignsPromise = fetchActiveWorkspaceCampaignsForCreator(sql, wid, compId);

  const [rawBoards, snapshots, metricsRow, campaigns] = await Promise.all([
    boardsPromise, snapshotsPromise, metricsPromise, campaignsPromise
  ]);
  const aggStats = metricsRow || {};

  const resolvedPrimaryDomain = verifiedInfo.primaryVerifiedDomain || initialPrimaryDomain || '';

  const totalCatalogPins = Number(aggStats.total_catalog_pins || 0);
  const rawList = typeof aggStats.domains_json === 'string'
    ? (() => { try { return JSON.parse(aggStats.domains_json); } catch (_) { return []; } })()
    : (Array.isArray(aggStats.domains_json) ? aggStats.domains_json : []);
  const candidateDossierDomains = Array.from(new Set([
    ...(resolvedPrimaryDomain ? [resolvedPrimaryDomain] : []),
    ...verifiedInfo.verifiedDomains,
    ...rawList.map((d) => d?.domain).filter(Boolean)
  ].map((d) => String(d || '').trim().toLowerCase().replace(/^www\./, '')).filter((d) => d && d.includes('.') && !isPinterestInternalDomain(d))));
  const dossierDomainSet = (wid && candidateDossierDomains.length > 0)
    ? await queryDomainsWithDossierSet(sql, wid, candidateDossierDomains)
    : new Set();
  const { domains, linkless_summary: linklessSummary } = formatCreatorDetailDomains({
    rawDomains: rawList,
    totalCatalogPins: includeCurators ? (totalCatalogPins + Number(aggStats.curator_pins || 0)) : totalCatalogPins,
    linklessPinCount: aggStats.linkless_pin_count,
    primaryDomain: resolvedPrimaryDomain,
    verifiedDomains: verifiedInfo.verifiedDomains,
    dossierDomainSet
  });
  const isOfficialDomainWatchlisted = Boolean(resolvedPrimaryDomain && (aggStats.is_official_domain_watchlisted || domains.some((d) => d.domain === resolvedPrimaryDomain && d.is_watchlisted)));
  const hasOfficialDomainDossier = Boolean(resolvedPrimaryDomain && (isOfficialDomainWatchlisted || dossierDomainSet.has(resolvedPrimaryDomain) || domains.some((d) => d.domain === resolvedPrimaryDomain && d.has_domain_dossier)));

  const hasVerifiedEcosystem = verifiedInfo.verifiedDomains.length > 0;
  const domainEcosystem = {
    primary_domain: verifiedInfo.primaryVerifiedDomain || (verifiedInfo.isBioSharedHost ? null : (resolvedPrimaryDomain || null)),
    verified_domains: verifiedInfo.verifiedDomains,
    official_pins: totalCatalogPins,
    official_saves: Number(aggStats.total_saves || 0),
    official_urls: Number(aggStats.official_urls_count || 0),
    external_pins: Number(aggStats.external_pins_count || 0),
    external_saves: Number(aggStats.external_saves || 0),
    curator_pins: hasVerifiedEcosystem ? Number(aggStats.curator_pins || 0) : 0,
    curator_saves: hasVerifiedEcosystem ? Number(aggStats.curator_saves || 0) : 0,
    ecosystem_total_pins: hasVerifiedEcosystem ? Number(aggStats.ecosystem_total_pins || totalCatalogPins) : totalCatalogPins,
    ecosystem_total_saves: hasVerifiedEcosystem ? Number(aggStats.ecosystem_total_saves || aggStats.total_saves || 0) : Number(aggStats.total_saves || 0),
    ecosystem_unique_urls: hasVerifiedEcosystem ? Number(aggStats.ecosystem_unique_urls || aggStats.official_urls_count || 0) : Number(aggStats.official_urls_count || 0)
  };

  return buildCreatorDetailResponse({
    profile,
    effectiveFullSweep,
    effectiveCampaignFullSweep,
    effectiveIsWatchlisted,
    effectiveIsPaused,
    effectiveWatchlistMode,
    resolvedPrimaryDomain,
    verifiedInfo,
    campaigns,
    includeCurators: Boolean(includeCurators),
    isOfficialDomainWatchlisted,
    hasOfficialDomainDossier,
    domains,
    linklessSummary,
    domainEcosystem,
    rawBoards,
    snapshots,
    aggStats
  });
}
