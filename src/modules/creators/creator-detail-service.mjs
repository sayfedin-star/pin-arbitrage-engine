/**
 * src/modules/creators/creator-detail-service.mjs
 *
 * Layer 4 — Comprehensive Creator Profile Dossier & Ecosystem Telemetry.
 * Single-pass `MATERIALIZED direct_pins` telemetry + inline external `domains[]`
 * + `linkless_summary` + honest `metrics_only` vs `full_sweep` workspace isolation.
 */

import { toNullableInt } from '../../lib/validators.mjs';
import { PINTEREST_CEILING_VALUE, sanitizeStoredCeilingDelta } from '../../core/pinterest/index.mjs';
import { isPinterestInternalDomain } from '../domains/domain-constants.mjs';
import { queryDomainsWithDossierSet } from '../domains/enrichment-scope-sql.mjs';
import { decodeHtmlEntities, normalizePinterestUsername, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { sanitizeHttpUrl, sanitizeWireMetadata, decodeWireBoardVase } from '../../domain/wire-sanitizer.mjs';
import { parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import {
  decodeOptionalUrl,
  computeBoardAgeDays,
  healMonotonicSnapshots,
  computeCreatorDetailSummary
} from './creator-detail-helpers.mjs';
import {
  formatCreatorDetailDomains,
  queryCreatorDetailMetricsAndDomains
} from './creator-detail-domains.mjs';

const sanitizeCreatorUrl = (raw, { allowRelative = false } = {}) => sanitizeHttpUrl(toSafePrimitiveString(raw), { allowRelative }) || null;

function sanitizeCreatorWebsiteUrl(raw) {
  const trimmed = toSafePrimitiveString(raw).trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return null;
  return decodeOptionalUrl(trimmed);
}

function sanitizeCreatorMetaObj(raw) {
  const sanitized = sanitizeWireMetadata(raw ?? {}, { fallback: {} });
  return sanitized && typeof sanitized === 'object' && !Array.isArray(sanitized) ? sanitized : {};
}

function normalizeWatchlistMode(rawMode, effectiveFullSweep) {
  const clean = typeof rawMode === 'string' ? rawMode.trim().toLowerCase() : '';
  if (clean === 'full_sweep' || clean === 'metrics_only' || clean === 'not_watched') return clean;
  return effectiveFullSweep ? 'full_sweep' : 'not_watched';
}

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
            COALESCE(wsw.sweep_mode = 'full_sweep', FALSE) AS _ws_has_full_sweep,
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
            COALESCE(wsw.sweep_mode = 'full_sweep', FALSE) AS _ws_has_full_sweep,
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

const toNullableBoardNum = (val) => (val === null || val === undefined || val === '' ? null : (Number.isFinite(Number(val)) ? Number(val) : null));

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
      MAX(ump.created_at_pinterest) AS last_pinned_at, MIN(ump.created_at_pinterest) AS board_created_at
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
    last_pinned_at: b.last_pinned_at, board_created_at: b.board_created_at, created_at: b.board_created_at, metadata: {}
  }));
}

function formatDetailBoards(rawBoards, effectiveFullSweep = true) {
  const uniqueDetailBoardMap = new Map();
  for (const b of (rawBoards || [])) {
    const decodedName = decodeHtmlEntities(toSafePrimitiveString(b.name)).trim();
    const norm = decodedName.toLowerCase();
    if (!norm) continue;
    const existing = uniqueDetailBoardMap.get(norm);
    if (!existing || (!toSafePrimitiveString(b.board_id).startsWith('cb-') && toSafePrimitiveString(existing.board_id).startsWith('cb-'))) {
      uniqueDetailBoardMap.set(norm, { ...b, name: decodedName });
    }
  }
  return Array.from(uniqueDetailBoardMap.values())
    .sort((a, b) => (b.pin_count || 0) - (a.pin_count || 0))
    .map((b) => {
      const meta = (typeof b.metadata === 'object' && b.metadata !== null) ? b.metadata : {};
      const boardCreatedAt = b.board_created_at || null;
      const rawVase = Array.isArray(b.board_vase) && b.board_vase.length > 0
        ? b.board_vase
        : (Array.isArray(meta.board_vase) ? meta.board_vase : []);
      const safeVase = decodeWireBoardVase(rawVase);
      const rawSaves = toNullableBoardNum(b.total_saves);
      const rawRepins = toNullableBoardNum(b.total_repins);
      const hasBoardSweepData = effectiveFullSweep && Boolean(b.last_swept_at || (rawSaves !== null && rawSaves > 0) || (rawRepins !== null && rawRepins > 0));
      return {
        ...b,
        name: b.name || '',
        url: sanitizeCreatorUrl(b.url, { allowRelative: true }),
        board_created_at: boardCreatedAt,
        board_age_days: computeBoardAgeDays(boardCreatedAt),
        section_count: Number(b.section_count ?? meta.section_count ?? 0),
        prev_pin_count: toNullableBoardNum(b.prev_pin_count),
        pin_count_delta: toNullableBoardNum(b.pin_count_delta),
        follower_count_delta: toNullableBoardNum(b.follower_count_delta),
        section_count_delta: toNullableBoardNum(b.section_count_delta),
        prev_last_pinned_at: b.prev_last_pinned_at || null,
        first_indexed_at: b.first_indexed_at || null,
        is_new_board: Boolean(b.is_new_board),
        last_metadata_synced_at: b.last_metadata_synced_at || null,
        total_saves: hasBoardSweepData ? rawSaves : null,
        total_repins: hasBoardSweepData ? rawRepins : null,
        saves_gain_last_sweep: hasBoardSweepData ? toNullableBoardNum(b.saves_gain_last_sweep) : null,
        repins_gain_last_sweep: hasBoardSweepData ? toNullableBoardNum(b.repins_gain_last_sweep) : null,
        pins_gain_last_sweep: hasBoardSweepData ? toNullableBoardNum(b.pins_gain_last_sweep) : null,
        last_swept_at: effectiveFullSweep ? (b.last_swept_at || null) : null,
        image_cover_url: sanitizeCreatorUrl(b.image_cover_url) || sanitizeCreatorUrl(meta.image_cover_url) || sanitizeCreatorUrl(meta.cover_url),
        board_vase: safeVase,
        description: decodeHtmlEntities(toSafePrimitiveString(b.description) || toSafePrimitiveString(meta.description))
      };
    });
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
  isPaused = undefined,
  watchlistMode = undefined,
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

  const effectiveFullSweep = typeof hasFullSweep === 'boolean'
    ? hasFullSweep
    : (wid !== null ? Boolean(profile._ws_has_full_sweep) : true);
  const effectiveIsPaused = typeof isPaused === 'boolean'
    ? isPaused
    : Boolean(profile._ws_is_paused);
  const effectiveWatchlistMode = normalizeWatchlistMode(
    watchlistMode !== undefined ? watchlistMode : profile._ws_watchlist_mode,
    effectiveFullSweep
  );
  const { _ws_has_full_sweep: _dropFullSweep, _ws_is_paused: _dropPaused, _ws_watchlist_mode: _dropMode, ...cleanProfileRow } = profile;
  profile = cleanProfileRow;

  const compId = profile.id;
  const normUser = cleanUsername || normalizePinterestUsername(profile.username);

  const sanitizedWebsiteUrl = sanitizeCreatorWebsiteUrl(profile.website_url);
  let initialPrimaryDomain = '';
  if (sanitizedWebsiteUrl) {
    try {
      initialPrimaryDomain = new URL(sanitizedWebsiteUrl).hostname.toLowerCase().replace(/^www\./, '');
    } catch (_) {
      initialPrimaryDomain = '';
    }
  }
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
    wid,
    effectiveFullSweep
  });

  const [rawBoards, snapshots, metricsRow] = await Promise.all([boardsPromise, snapshotsPromise, metricsPromise]);
  const aggStats = metricsRow || {};

  let resolvedPrimaryDomain = initialPrimaryDomain;
  if (!resolvedPrimaryDomain && typeof aggStats.resolved_primary_domain === 'string') {
    const inferred = aggStats.resolved_primary_domain.trim().toLowerCase().replace(/^www\./, '');
    if (inferred && !isPinterestInternalDomain(inferred)) {
      resolvedPrimaryDomain = inferred;
      profile.website_url = resolvedPrimaryDomain;
    }
  }

  const totalCatalogPins = Number(aggStats.total_catalog_pins || 0);
  const rawList = typeof aggStats.domains_json === 'string'
    ? (() => { try { return JSON.parse(aggStats.domains_json); } catch (_) { return []; } })()
    : (Array.isArray(aggStats.domains_json) ? aggStats.domains_json : []);
  const candidateDossierDomains = [
    ...(resolvedPrimaryDomain ? [resolvedPrimaryDomain] : []),
    ...rawList.map((d) => d?.domain).filter(Boolean)
  ];
  const dossierDomainSet = (wid && candidateDossierDomains.length > 0)
    ? await queryDomainsWithDossierSet(sql, wid, candidateDossierDomains)
    : new Set();
  const { domains, linkless_summary: linklessSummary } = formatCreatorDetailDomains({
    rawDomains: rawList,
    totalCatalogPins,
    linklessPinCount: aggStats.linkless_pin_count,
    primaryDomain: resolvedPrimaryDomain,
    dossierDomainSet
  });
  const isOfficialDomainWatchlisted = Boolean(resolvedPrimaryDomain && (aggStats.is_official_domain_watchlisted || domains.some((d) => d.domain === resolvedPrimaryDomain && d.is_watchlisted)));
  const hasOfficialDomainDossier = Boolean(resolvedPrimaryDomain && (isOfficialDomainWatchlisted || dossierDomainSet.has(resolvedPrimaryDomain) || domains.some((d) => d.domain === resolvedPrimaryDomain && d.has_domain_dossier)));

  const hasEcosystem = Boolean(resolvedPrimaryDomain);
  const domainEcosystem = {
    primary_domain: resolvedPrimaryDomain || null,
    official_pins: totalCatalogPins,
    official_saves: Number(aggStats.total_saves || 0),
    official_urls: Number(aggStats.official_urls_count || 0),
    external_pins: Number(aggStats.external_pins_count || 0),
    external_saves: Number(aggStats.external_saves || 0),
    curator_pins: hasEcosystem ? Number(aggStats.curator_pins || 0) : 0,
    curator_saves: hasEcosystem ? Number(aggStats.curator_saves || 0) : 0,
    ecosystem_total_pins: hasEcosystem ? Number(aggStats.ecosystem_total_pins || totalCatalogPins) : totalCatalogPins,
    ecosystem_total_saves: hasEcosystem ? Number(aggStats.ecosystem_total_saves || aggStats.total_saves || 0) : Number(aggStats.total_saves || 0),
    ecosystem_unique_urls: hasEcosystem ? Number(aggStats.ecosystem_unique_urls || aggStats.official_urls_count || 0) : Number(aggStats.official_urls_count || 0)
  };

  const { runningMaxReach, runningMaxViews } = healMonotonicSnapshots(snapshots, profile);
  if (Number(profile.monthly_reach || 0) === PINTEREST_CEILING_VALUE && runningMaxReach > PINTEREST_CEILING_VALUE) profile.monthly_reach = runningMaxReach;
  if (Number(profile.profile_views || 0) === PINTEREST_CEILING_VALUE && runningMaxViews > PINTEREST_CEILING_VALUE) profile.profile_views = runningMaxViews;

  const boards = formatDetailBoards(rawBoards, effectiveFullSweep);

  let profileMeta = profile.metadata;
  if (typeof profileMeta === 'string') { try { profileMeta = JSON.parse(profileMeta); } catch (_) { profileMeta = {}; } }
  const safeProfileMeta = sanitizeCreatorMetaObj(profileMeta);
  const summary = computeCreatorDetailSummary({ profile, profileMeta: safeProfileMeta, boards, snapshots, aggStats });
  const decodedWebsiteUrl = sanitizeCreatorWebsiteUrl(profile.website_url);

  return {
    has_full_sweep: effectiveFullSweep,
    is_paused: effectiveIsPaused,
    watchlist_mode: effectiveWatchlistMode,
    profile: {
      ...profile,
      id: toNullableInt(profile.id),
      metadata: safeProfileMeta,
      display_name: profile.display_name ? decodeHtmlEntities(profile.display_name) : profile.username,
      ...(profile.custom_label !== undefined ? { custom_label: profile.custom_label != null ? decodeHtmlEntities(profile.custom_label) : profile.custom_label } : {}),
      avatar_url: sanitizeCreatorUrl(profile.avatar_url),
      bio: profile.bio ? decodeHtmlEntities(profile.bio) : profile.bio,
      website_url: decodedWebsiteUrl || null,
      handle: `@${profile.username}`,
      monthly_reach: summary.resolvedMonthlyReach,
      delta_reach_24h: sanitizeStoredCeilingDelta(summary.resolvedMonthlyReach, profile.delta_reach_24h),
      reach_delta_7d: sanitizeStoredCeilingDelta(summary.resolvedMonthlyReach, profile.reach_delta_7d),
      profile_views: summary.resolvedProfileViews,
      delta_views_24h: sanitizeStoredCeilingDelta(summary.resolvedProfileViews, profile.delta_views_24h),
      views_delta_7d: sanitizeStoredCeilingDelta(summary.resolvedProfileViews, profile.views_delta_7d),
      follower_count: Number(profile.follower_count || 0),
      following_count: Number(profile.following_count || 0),
      total_pins: Number(profile.total_pins || (effectiveFullSweep ? summary.totalCatalog : 0) || 0),
      total_boards: Math.max(Number(profile.total_boards || 0), boards.length),
      boards_baseline_indexed_at: profile.boards_baseline_indexed_at || null,
      boards_last_synced_at: profile.boards_last_synced_at || null,
      website_domain: resolvedPrimaryDomain || (decodedWebsiteUrl ? decodedWebsiteUrl.replace(/^https?:\/\//, '').replace(/\/.*$/, '') : ''),
      verified_domain: Boolean(resolvedPrimaryDomain || decodedWebsiteUrl),
      is_official_domain_watchlisted: isOfficialDomainWatchlisted,
      has_official_domain_dossier: hasOfficialDomainDossier,
      notes: profile.bio ? decodeHtmlEntities(profile.bio) : (safeProfileMeta?.notes || 'No internal notes set for this competitor.'),
      last_pin_date: summary.latestPinDateStr
    },
    domains,
    linkless_summary: linklessSummary,
    domain_ecosystem: domainEcosystem,
    top_urls_count: Math.max(Number(domainEcosystem.ecosystem_unique_urls || 0), Number(domainEcosystem.official_urls || 0)),
    account_age: { days: summary.accountAgeDays, created_at: summary.accountCreatedDateStr },
    strategy_age: { days: summary.strategyAgeDays, oldest_board_date: summary.oldestBoardDateStr },
    engagement: {
      total_saves: effectiveFullSweep ? Number(aggStats.total_saves || 0) : null,
      total_repins: effectiveFullSweep ? Number(aggStats.total_repins || 0) : null,
      total_catalog_saves: effectiveFullSweep ? Number(aggStats.total_saves || 0) : null,
      total_catalog_repins: effectiveFullSweep ? Number(aggStats.total_repins || 0) : null,
      total_shares: effectiveFullSweep ? Number(aggStats.total_shares || 0) : null,
      delta_saves_24h: effectiveFullSweep ? summary.deltaSaves24h : null,
      delta_repins_24h: effectiveFullSweep ? summary.deltaRepins24h : null
    },
    pinning_velocity: {
      pins_per_day: summary.pinningVelocity,
      pins_added: summary.pinsAdded,
      days_span: summary.daysSpan,
      pacing_estimate: summary.pacingEstimate,
      winning_pins_count: summary.winningPinsCount,
      winning_hit_rate_pct: summary.winningHitRatePct,
      pins_per_winner: summary.pinsPerWinner
    },
    deltas: summary.deltas,
    snapshots: (snapshots || []).map((s) => ({
      id: toNullableInt(s.id),
      competitor_id: toNullableInt(s.competitor_id),
      monthly_reach: Number(s.monthly_reach || 0),
      profile_views: Number(s.profile_views || 0),
      follower_count: Number(s.follower_count || 0),
      total_pins: Number(s.total_pins || 0),
      total_boards: Number(s.total_boards || 0),
      recorded_date: s.recorded_date,
      metadata: sanitizeCreatorMetaObj(s.metadata),
      created_at: s.created_at
    })),
    boards: boards.map((b) => ({
      id: toNullableInt(b.id), board_id: b.board_id, name: b.name, url: b.url,
      image_cover_url: b.image_cover_url, board_vase: b.board_vase,
      pin_count: Number(b.pin_count || 0), follower_count: Number(b.follower_count || 0), section_count: Number(b.section_count || 0),
      prev_pin_count: b.prev_pin_count, pin_count_delta: b.pin_count_delta,
      follower_count_delta: b.follower_count_delta, section_count_delta: b.section_count_delta,
      prev_last_pinned_at: b.prev_last_pinned_at, first_indexed_at: b.first_indexed_at,
      is_new_board: Boolean(b.is_new_board), last_metadata_synced_at: b.last_metadata_synced_at,
      total_saves: b.total_saves, total_repins: b.total_repins,
      saves_gain_last_sweep: b.saves_gain_last_sweep, repins_gain_last_sweep: b.repins_gain_last_sweep,
      pins_gain_last_sweep: b.pins_gain_last_sweep, last_swept_at: b.last_swept_at,
      last_pinned_at: b.last_pinned_at, board_created_at: b.board_created_at,
      board_age_days: b.board_age_days, created_at: b.board_created_at || b.created_at || null
    }))
  };
}
