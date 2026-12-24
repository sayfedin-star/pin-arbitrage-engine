/**
 * src/modules/keywords/folders-creators-format.mjs
 *
 * Pure SQL sort builder, discovered-creator row formatter, and fallback totals
 * aggregator extracted from `folders-creators-discovery.mjs` (0 SCCs, <= 170 NL).
 */

import { decodeHtmlEntities, isValidCreatorHandle } from '../../domain/normalizers.mjs';
import { normalizeExternalDomain } from '../../domain/pin-intelligence-domain.mjs';
import { sanitizeHttpUrl, sanitizeDestinationUrl } from '../../domain/wire-sanitizer.mjs';
import { makeRawSqlFragment as makeRawFrag } from '../../lib/sql-guards.mjs';
import { sanitizeStoredCeilingDelta } from '../creators/competitors-crud.mjs';

export const EMPTY_CREATOR_TOTALS = Object.freeze({
  total_linked: 0,
  total_discovered: 0,
  total_creators: 0,
  combined_audience: 0,
  combined_impressions: 0,
  combined_pins: 0,
  avg_pinning_cadence: 0
});

function resolveCreatorRole(isOrigin, isSaved, isDomainOwner = false) {
  if (isOrigin && isSaved) return 'both';
  if (isOrigin) return 'origin';
  if (isSaved) return 'saved_by';
  if (isDomainOwner) return 'domain_owner';
  return 'linked';
}

const SAFE_REACH_DELTA_CC_SQL = `CASE
    WHEN cc.monthly_reach IN (10000000, 10000001) OR (COALESCE(cc.monthly_reach, 0) - COALESCE(cc.delta_reach_24h, 0)) IN (10000000, 10000001) THEN 0
    ELSE COALESCE(cc.delta_reach_24h, 0)
  END`;

export function buildFolderCreatorsFilterWhereSql(sql, filter = 'all') {
  const f = String(filter || 'all').trim().toLowerCase();
  if (f === 'surges') {
    return makeRawFrag(sql, `AND (${SAFE_REACH_DELTA_CC_SQL}) > 0`);
  }
  if (f === 'watchlisted') {
    return makeRawFrag(sql, 'AND cc.is_watchlisted = TRUE');
  }
  return sql``;
}

export function buildFolderCreatorsOrderBySql(sql, sort = '') {
  const s = String(sort || '').trim().toLowerCase();
  const safeReachDelta = SAFE_REACH_DELTA_CC_SQL;
  const safeViewsDelta = `CASE
    WHEN cc.profile_views IN (10000000, 10000001) OR (COALESCE(cc.profile_views, 0) - COALESCE(cc.delta_views_24h, 0)) IN (10000000, 10000001) THEN 0
    ELSE COALESCE(cc.delta_views_24h, 0)
  END`;
  const tieBreak = `COALESCE(cc.monthly_reach, 0) DESC, COALESCE(cc.total_pins, 0) DESC, LOWER(cc.username) ASC`;
  if (s === 'gain_24h_desc') {
    return makeRawFrag(sql, `${safeReachDelta} DESC, ${tieBreak}`);
  }
  if (s === 'impressions_24h_desc') {
    return makeRawFrag(sql, `${safeViewsDelta} DESC, COALESCE(cc.profile_views, 0) DESC, LOWER(cc.username) ASC`);
  }
  if (s === 'impressions_desc') {
    return makeRawFrag(sql, `COALESCE(cc.profile_views, 0) DESC, ${tieBreak}`);
  }
  if (s === 'pins_desc') {
    return makeRawFrag(sql, `COALESCE(cc.total_pins, 0) DESC, ${tieBreak}`);
  }
  if (s === 'boards_desc') {
    return makeRawFrag(sql, `COALESCE(cc.total_boards, 0) DESC, ${tieBreak}`);
  }
  if (s === 'last_pin_desc') {
    return makeRawFrag(sql, `cc.last_pin_at DESC NULLS LAST, ${tieBreak}`);
  }
  if (s === 'audience_desc' || s === 'reach_desc') {
    return makeRawFrag(sql, `COALESCE(cc.monthly_reach, 0) DESC, COALESCE(cc.total_pins, 0) DESC, LOWER(cc.username) ASC`);
  }
  return makeRawFrag(sql, `cc._row_src ASC, cc.is_linked DESC, cc.pin_count DESC, COALESCE(cc.monthly_reach, 0) DESC, LOWER(cc.username) ASC`);
}

export function formatDiscoveredCreatorRow(r, dossierDomainSet) {
  const {
    _sql_paged: _dropPaged,
    _page_ord: _dropOrd,
    _sql_totals: _dropTotals,
    _row_src: _dropSrc,
    ...rest
  } = (r && typeof r === 'object') ? r : {};
  const monthlyReach = Number(rest.monthly_reach || 0);
  const profileViews = Number(rest.profile_views || 0);
  const pinsDelta7d = Number(rest.pins_delta_7d || 0);
  const deltaPins24h = Number(rest.delta_pins_24h || 0);
  const safeWebsite = sanitizeDestinationUrl(rest.website_url) || null;
  const normDom = normalizeExternalDomain(safeWebsite || '');
  const attr = (rest.creator_attribution && typeof rest.creator_attribution === 'object') ? rest.creator_attribution : null;
  const profStatus = String(attr?.profile_status || rest.profile_status || 'active').toLowerCase();
  const isHydratedProfile = Boolean(rest.competitor_id != null && rest.last_synced_at != null);
  const totalPins = (isHydratedProfile && rest.total_pins !== null && rest.total_pins !== undefined) ? Number(rest.total_pins) : null;
  const totalBoards = (isHydratedProfile && rest.total_boards !== null && rest.total_boards !== undefined) ? Number(rest.total_boards) : null;
  const isOriginCreator = Boolean(rest.is_origin_creator);
  const isSavedByPinner = Boolean(rest.is_saved_by_pinner);
  const isDomainOwner = Boolean(rest.is_domain_owner);
  const campaignPinsCount = Number(rest.campaign_pins_count ?? rest.pin_count ?? 0);
  return {
    ...rest,
    website_url: safeWebsite,
    has_domain_dossier: Boolean(normDom && dossierDomainSet.has(normDom)),
    profile_status: profStatus,
    is_personal_account: profStatus === 'personal',
    is_removed_404: profStatus === 'removed_404' || rest.deleted_at != null,
    removed_at: rest.deleted_at || null,
    last_pin_at: rest.last_pin_at ? new Date(rest.last_pin_at).toISOString() : null,
    avatar_url: sanitizeHttpUrl(rest.avatar_url) || null,
    display_name: rest.display_name ? decodeHtmlEntities(String(rest.display_name)) : rest.username,
    is_watchlisted: Boolean(rest.is_watchlisted),
    watchlist_id: rest.watchlist_id != null ? Number(rest.watchlist_id) : null,
    watchlist_sweep_mode: rest.watchlist_sweep_mode || null,
    watchlist_is_paused: Boolean(rest.watchlist_is_paused),
    pin_count: Number(rest.pin_count ?? campaignPinsCount),
    campaign_pins_count: campaignPinsCount,
    is_origin_creator: isOriginCreator,
    is_saved_by_pinner: isSavedByPinner,
    is_domain_owner: isDomainOwner,
    creator_role: resolveCreatorRole(isOriginCreator, isSavedByPinner, isDomainOwner),
    active_pin_count: Number(rest.active_pin_count || 0),
    vault_pin_count: Number(rest.vault_pin_count || 0),
    has_active_pins: Boolean(rest.has_active_pins),
    has_vault_pins: Boolean(rest.has_vault_pins),
    top_pin_saves: Number(rest.top_pin_saves || 0),
    follower_count: Number(rest.follower_count || 0),
    monthly_reach: monthlyReach,
    profile_views: profileViews,
    total_pins: totalPins,
    total_boards: totalBoards,
    delta_reach_24h: sanitizeStoredCeilingDelta(monthlyReach, rest.delta_reach_24h),
    reach_delta_7d: sanitizeStoredCeilingDelta(monthlyReach, rest.reach_delta_7d),
    delta_views_24h: sanitizeStoredCeilingDelta(profileViews, rest.delta_views_24h),
    views_delta_7d: sanitizeStoredCeilingDelta(profileViews, rest.views_delta_7d),
    delta_pins_24h: deltaPins24h,
    pins_delta_7d: pinsDelta7d,
    delta_boards_24h: Number(rest.delta_boards_24h || 0),
    boards_delta_7d: Number(rest.boards_delta_7d || 0),
    pins_per_day: pinsDelta7d > 0 ? Number((pinsDelta7d / 7).toFixed(1)) : (deltaPins24h > 0 ? Number(deltaPins24h.toFixed(1)) : null)
  };
}

export function computeFolderCreatorsTotalsFromRows(allRows) {
  const list = Array.isArray(allRows) ? allRows : [];
  const linkedCount = list.filter((r) => r.is_linked).length;
  const discoveredCount = list.length - linkedCount;
  const nonAgg = list.filter((r) => Number(r.total_pins || 0) < 1_000_000);
  const cadenceRows = nonAgg.filter((r) => r.pins_per_day !== null && r.pins_per_day > 0);
  const sum = (arr, k) => arr.reduce((s, r) => s + Number(r[k] || 0), 0);
  const deltaReach = sum(list, 'delta_reach_24h');
  return {
    total_linked: linkedCount,
    total_discovered: discoveredCount,
    total_creators: list.length,
    combined_audience: sum(list, 'monthly_reach'),
    combined_impressions: sum(list, 'profile_views'),
    combined_pins: sum(list, 'total_pins'),
    combined_pins_ex_aggregators: sum(nonAgg, 'total_pins'),
    mega_aggregator_count: list.length - nonAgg.length,
    avg_pinning_cadence: cadenceRows.length > 0 ? Number((sum(cadenceRows, 'pins_per_day') / cadenceRows.length).toFixed(1)) : 0,
    delta_24h: deltaReach,
    delta_reach_24h: deltaReach,
    delta_impressions_24h: sum(list, 'delta_views_24h'),
    delta_pins_24h: sum(list, 'delta_pins_24h')
  };
}

export function normalizeSqlCreatorsTotals(raw) {
  const totalCreators = Number(raw?.total_creators || 0);
  const totalLinked = Number(raw?.total_linked || 0);
  const deltaReach = Number(raw?.delta_reach_24h || 0);
  return {
    total_linked: totalLinked,
    total_discovered: Math.max(0, totalCreators - totalLinked),
    total_creators: totalCreators,
    combined_audience: Number(raw?.combined_audience || 0),
    combined_impressions: Number(raw?.combined_impressions || 0),
    combined_pins: Number(raw?.combined_pins || 0),
    combined_pins_ex_aggregators: Number(raw?.combined_pins_ex_aggregators || 0),
    mega_aggregator_count: Number(raw?.mega_aggregator_count || 0),
    avg_pinning_cadence: Number(raw?.avg_pinning_cadence || 0),
    delta_24h: deltaReach,
    delta_reach_24h: deltaReach,
    delta_impressions_24h: Number(raw?.delta_impressions_24h || 0),
    delta_pins_24h: Number(raw?.delta_pins_24h || 0)
  };
}

export function buildFolderCreatorsTotalsAggCteSql(sql) {
  return sql`totals_agg AS MATERIALIZED (
      SELECT
        COUNT(*)::int AS total_creators,
        COUNT(*) FILTER (WHERE fc.is_linked)::int AS total_linked,
        COALESCE(SUM(COALESCE(fc.monthly_reach, 0)), 0)::bigint AS combined_audience,
        COALESCE(SUM(COALESCE(fc.profile_views, 0)), 0)::bigint AS combined_impressions,
        COALESCE(SUM(CASE WHEN fc.competitor_id IS NOT NULL AND fc.last_synced_at IS NOT NULL THEN COALESCE(fc.total_pins, 0) ELSE 0 END), 0)::bigint AS combined_pins,
        COALESCE(SUM(CASE WHEN fc.competitor_id IS NOT NULL AND fc.last_synced_at IS NOT NULL AND COALESCE(fc.total_pins, 0) < 1000000 THEN COALESCE(fc.total_pins, 0) ELSE 0 END), 0)::bigint AS combined_pins_ex_aggregators,
        COUNT(*) FILTER (WHERE fc.competitor_id IS NOT NULL AND fc.last_synced_at IS NOT NULL AND COALESCE(fc.total_pins, 0) >= 1000000)::int AS mega_aggregator_count,
        COALESCE(ROUND(AVG(CASE WHEN COALESCE(fc.total_pins, 0) < 1000000 AND (COALESCE(fc.pins_delta_7d, 0) > 0 OR COALESCE(fc.delta_pins_24h, 0) > 0) THEN CASE WHEN COALESCE(fc.pins_delta_7d, 0) > 0 THEN fc.pins_delta_7d::numeric / 7.0 ELSE fc.delta_pins_24h::numeric END ELSE NULL END), 1), 0)::double precision AS avg_pinning_cadence,
        COALESCE(SUM(CASE WHEN fc.monthly_reach IN (10000000, 10000001) OR (COALESCE(fc.monthly_reach, 0) - COALESCE(fc.delta_reach_24h, 0)) IN (10000000, 10000001) THEN 0 ELSE COALESCE(fc.delta_reach_24h, 0) END), 0)::bigint AS delta_reach_24h,
        COALESCE(SUM(CASE WHEN fc.profile_views IN (10000000, 10000001) OR (COALESCE(fc.profile_views, 0) - COALESCE(fc.delta_views_24h, 0)) IN (10000000, 10000001) THEN 0 ELSE COALESCE(fc.delta_views_24h, 0) END), 0)::bigint AS delta_impressions_24h,
        COALESCE(SUM(COALESCE(fc.delta_pins_24h, 0)), 0)::bigint AS delta_pins_24h
      FROM filtered_creators fc
    )`;
}

export function filterRawDiscoveredCreatorRows(rawList, { effSurface, effRole, effFilter = 'all' }) {
  const seenUsernames = new Set();
  return rawList.filter((r) => {
    const uname = String(r?.username || '').trim().toLowerCase();
    if (!uname || !isValidCreatorHandle(uname) || seenUsernames.has(uname)) return false;
    seenUsernames.add(uname);
    const pStatus = String(r?.creator_attribution?.profile_status || r?.profile_status || '').toLowerCase();
    if (pStatus === 'personal') return false;
    if (effSurface !== 'all' && Number(r.campaign_pins_count ?? r.pin_count ?? 0) === 0) return false;
    if (effRole === 'origin' && !r.is_origin_creator) return false;
    if (effRole === 'saved_by' && !r.is_saved_by_pinner) return false;
    if (effFilter === 'surges') {
      const safeDelta = sanitizeStoredCeilingDelta(Number(r.monthly_reach || 0), r.delta_reach_24h ?? r.delta_24h ?? 0);
      if (!(safeDelta > 0)) return false;
    }
    if (effFilter === 'watchlisted' && !r.is_watchlisted) return false;
    return true;
  });
}
