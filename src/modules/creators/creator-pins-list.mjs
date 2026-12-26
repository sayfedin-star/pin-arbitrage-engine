/**
 * src/modules/creators/creator-pins-list.mjs
 *
 * Layer 4 — Account Studio Creator Pin Catalog Listing, Facets & Totals:
 * filtering, sorting, pagination, folder scoping, post-LIMIT velocity/SERP/tracked overlay,
 * null-honest `repin_count`, historical `404` visibility (`is_deleted`), and 2-statement execution
 * (rows query + single `MATERIALIZED direct_pins` facets/totals query with `ksp_sub` semi-join).
 */

import { escapeSqlWildcards } from '../../utils.mjs';
import { toNullableNumber } from '../../lib/validators.mjs';
import { isPinterestInternalDomain } from '../../domain/pin-intelligence-domain.mjs';
import { decodeHtmlEntities, normalizePinterestUsername } from '../../domain/normalizers.mjs';
import { toCanonicalKeywordSlug } from '../../domain/keyword-slug.mjs';
import { sanitizeHttpUrl, sanitizeDestinationUrl, sanitizeWireAnnotations } from '../../domain/wire-sanitizer.mjs';
import { creatorHasFullSweepModeSql } from './creator-velocity-anchor-sql.mjs';
import { resolveCreatorVerifiedDomainsFromDb } from './creator-verified-domains-sql.mjs';
import { queryCreatorPinsListRows } from './creator-pins-list-sql.mjs';
import { fetchCreatorPinsFacetsAndTotals } from './creator-pins-list-facets.mjs';

function computePinStage(velocity, deltaSaves = 0, ageDays = null) {
  if (velocity < 0.5) return 'DORMANT';
  if (deltaSaves < 0 && velocity < 2) return 'COOLING';
  if (ageDays !== null && ageDays !== undefined && ageDays <= 14) return 'NEW';
  if (velocity >= 10) return 'GROWING';
  if (velocity >= 2) return 'MATURE';
  return 'COOLING';
}

function sanitizeExternalPinUrl(raw) {
  if (!raw) return '';
  const s = String(raw).trim();
  if (s.startsWith('/') && !s.startsWith('//')) return '';
  return sanitizeDestinationUrl(s);
}

function extractDomainFromSafeWebsiteUrl(raw) {
  const safe = sanitizeExternalPinUrl(raw);
  if (!safe) return '';
  try {
    const host = new URL(safe).hostname.toLowerCase().replace(/^www\./, '');
    return host && !isPinterestInternalDomain(host) ? host : '';
  } catch (_) { return ''; }
}

const parseOptNum = (v, { int = false, min = 0 } = {}) => {
  if (v === null || v === undefined || String(v).trim() === '') return null;
  const n = Number(v);
  return (!Number.isFinite(n) || n < min) ? null : (int ? Math.floor(n) : n);
};

const toFixed1OrNull = (val) => {
  const n = (val !== null && val !== undefined && val !== '') ? Number(val) : NaN;
  return Number.isFinite(n) ? Number(n.toFixed(1)) : null;
};

async function resolveCreatorTargetForPinsList(sql, competitorIdOrUsername, { username, wid, hasFullSweep, prefetchedProfile }) {
  let cleanUsername = username ? normalizePinterestUsername(username) : null;
  const rawCompArg = String(competitorIdOrUsername ?? '').trim().replace(/^serp_/i, '');
  let numericId = /^\d+$/.test(rawCompArg) ? parseInt(rawCompArg, 10) : NaN;
  let resolvedFullSweep = typeof hasFullSweep === 'boolean' ? hasFullSweep : null;

  const extractProfileResult = (c) => {
    const websiteUrl = sanitizeExternalPinUrl(c.website_url) || '';
    const rawDomain = extractDomainFromSafeWebsiteUrl(c.website_url);
    return {
      numericId: Number(c.id),
      cleanUsername: c.username,
      primaryDomain: rawDomain && !isPinterestInternalDomain(rawDomain) ? rawDomain : '',
      websiteUrl,
      metadata: c.metadata || {},
      effectiveFullSweep: Boolean(resolvedFullSweep ?? c.has_full_sweep)
    };
  };

  if (prefetchedProfile && typeof prefetchedProfile === 'object' && prefetchedProfile.id != null) {
    const ownedHandle = normalizePinterestUsername(prefetchedProfile.username);
    if (cleanUsername && ownedHandle && cleanUsername !== ownedHandle) {
      return { numericId: null, cleanUsername: null, primaryDomain: '', websiteUrl: '', metadata: {}, effectiveFullSweep: false };
    }
    return extractProfileResult(prefetchedProfile);
  }

  const byId = !isNaN(numericId) && numericId > 0;
  if (!byId && !cleanUsername) cleanUsername = normalizePinterestUsername(rawCompArg);
  if (byId || cleanUsername) {
    const whereSql = byId ? sql`cp.id = ${numericId}` : sql`cp.username = ${cleanUsername}`;
    const profRows = await sql`
      SELECT cp.id, cp.username, cp.website_url, cp.metadata, ${creatorHasFullSweepModeSql(sql, wid, 'cp')} AS has_full_sweep
      FROM competitor_profiles cp WHERE ${whereSql} LIMIT 1;
    `;
    const c = Array.isArray(profRows) ? profRows[0] : null;
    if (c && (!byId || !cleanUsername || normalizePinterestUsername(c.username) === cleanUsername)) {
      return extractProfileResult(c);
    }
  }
  return { numericId: null, cleanUsername, primaryDomain: '', websiteUrl: '', metadata: {}, effectiveFullSweep: Boolean(resolvedFullSweep) };
}

function formatCreatorPinsListPayload({
  rows, boardsRows, unfilteredRow, curatorRow, cleanUsername, primaryDomain, verifiedDomains = [], includeCurators = false, activeScope, pNum, pLim
}) {
  const now = Date.now();
  const safeRows = Array.isArray(rows) ? rows : [];
  const dataRows = safeRows.filter((r) => r && r.pin_id != null);
  const total = safeRows.length > 0 ? Number(safeRows[0].full_count ?? dataRows.length) : 0;
  const catalog_total = unfilteredRow ? (unfilteredRow.catalog_total ?? total) : total;
  const curator_pins_total = Number(curatorRow?.curator_pins_total || 0);
  const ecosystem_catalog_total = catalog_total + curator_pins_total;
  const officialQualified = Number(unfilteredRow?.qualified_total || 0);
  const curatorQualified = Number(curatorRow?.curator_qualified_total || 0);
  const officialRanked = Number(unfilteredRow?.ranked_total || 0);
  const curatorRanked = Number(curatorRow?.curator_ranked_total || 0);
  const officialActiveSerp = Number(unfilteredRow?.active_serp_total || 0);
  const curatorActiveSerp = Number(curatorRow?.curator_active_serp_total || 0);
  const officialVaultSerp = Number(unfilteredRow?.vault_serp_total || Math.max(0, officialRanked - officialActiveSerp));
  const curatorVaultSerp = Number(curatorRow?.curator_vault_serp_total || Math.max(0, curatorRanked - curatorActiveSerp));
  const isEcosystemScope = activeScope === 'ecosystem' || activeScope === 'all';
  const isCuratorScope = activeScope === 'curators';
  const pickScope = (off, cur) => (isCuratorScope ? cur : (isEcosystemScope ? (off + cur) : off));

  return {
    pins: dataRows.map((rawRow) => {
      const { _page_ord: _dropOrd, ...r } = rawRow || {};
      const velocityVal = toFixed1OrNull(r.velocity);
      const deltaSaves24hVal = toFixed1OrNull(r.delta_saves_24h);
      const deltaRepins24hVal = toFixed1OrNull(r.delta_repins_24h);
      const rawCreatedDate = r.created_at_pinterest || r.first_seen_at || null;
      const parsedMs = rawCreatedDate ? Date.parse(String(rawCreatedDate)) : NaN;
      const ageDays = Number.isFinite(parsedMs) ? Math.max(1, Math.round((now - parsedMs) / 86_400_000)) : null;
      const savesVal = toNullableNumber(r.save_count);
      const repinsVal = (r.repin_count !== null && r.repin_count !== undefined && r.repin_count !== '' && Number.isFinite(Number(r.repin_count)))
        ? Number(r.repin_count)
        : null;
      return {
        ...r,
        title: decodeHtmlEntities(r.title || ''),
        description: decodeHtmlEntities(r.description || ''),
        alt_text: decodeHtmlEntities(r.alt_text || ''),
        board_name: decodeHtmlEntities(r.board_name || ''),
        image_url: sanitizeHttpUrl(r.image_url, { allowRelative: false }),
        destination_url: sanitizeExternalPinUrl(r.destination_url),
        annotations: sanitizeWireAnnotations(r.annotations),
        active_keyword: r.active_keyword ? decodeHtmlEntities(r.active_keyword) : null,
        active_keyword_slug: r.active_keyword_slug || (r.active_keyword ? toCanonicalKeywordSlug(decodeHtmlEntities(r.active_keyword)) : null),
        attribution_source: r.attribution_source || 'official',
        curator_username: r.curator_username || cleanUsername || '',
        saves: savesVal,
        save_count: savesVal,
        repins: repinsVal,
        repin_count: repinsVal,
        comments: Number(r.comment_count || 0),
        comment_count: toNullableNumber(r.comment_count),
        share_count: Number(r.share_count || 0),
        velocity: velocityVal,
        daily_save_velocity: velocityVal,
        daily_repin_velocity: toFixed1OrNull(r.daily_repin_velocity),
        delta_saves_24h: deltaSaves24hVal,
        delta_repins_24h: deltaRepins24hVal,
        age_days: ageDays,
        stage: computePinStage(velocityVal ?? 0, deltaSaves24hVal ?? 0, ageDays),
        is_linkless: Boolean(r.is_linkless),
        is_product: Boolean(r.is_product),
        is_qualified: Boolean(r.is_qualified),
        is_ranked: Boolean(r.is_ranked),
        is_active_serp: Boolean(r.is_active_serp),
        is_vault_serp: Boolean(r.is_vault_serp),
        is_tracked: Boolean(r.is_tracked),
        is_deleted: Boolean(r.is_deleted),
        is_removed_404: Boolean(r.is_deleted),
        pin_status: r.pin_status || (r.is_deleted ? 'archived_404' : 'live'),
        deleted_at: r.deleted_at || null,
        deleted_status: (r.pin_status && r.pin_status !== 'live') ? r.pin_status : (r.deleted_status || (r.is_deleted ? 'archived_404' : null))
      };
    }),
    total,
    scope_total: isCuratorScope ? curator_pins_total : (isEcosystemScope ? ecosystem_catalog_total : catalog_total),
    catalog_total,
    external_pins_total: Number(unfilteredRow?.external_pins_total || 0),
    curator_pins_total,
    ecosystem_catalog_total,
    primary_domain: primaryDomain || null,
    verified_domains: Array.isArray(verifiedDomains) ? verifiedDomains : [],
    include_curators: Boolean(includeCurators),
    scope: activeScope,
    qualified_total: pickScope(officialQualified, curatorQualified),
    ranked_total: pickScope(officialRanked, curatorRanked),
    active_serp_total: pickScope(officialActiveSerp, curatorActiveSerp),
    vault_serp_total: pickScope(officialVaultSerp, curatorVaultSerp),
    high_velocity_total: unfilteredRow ? (unfilteredRow.high_velocity_total || 0) : 0,
    page: pNum,
    limit: pLim,
    total_pages: Math.ceil(total / pLim),
    boards: (boardsRows || []).map((b) => ({
      ...b,
      board_name: decodeHtmlEntities(b.board_name || ''),
      ...(b.pin_count !== undefined ? { pin_count: toNullableNumber(b.pin_count) } : {})
    }))
  };
}

export async function listCompetitorAccountPins(sql, competitorIdOrUsername, opts = {}) {
  const {
    username = '', search = '', q = '', board = '', board_id = '',
    min_saves = '', max_saves = '', min_repins = '', max_repins = '',
    min_age_days = '', max_age_days = '', min_velocity = '', min_velocity_24h = '',
    link_filter = 'all', link_state = '', sort = 'saves_desc', page = 1, limit = 10,
    qualified_only = false, product_only = false, articles_only = false, ranked_only = false,
    stage = '', high_velocity = false, changed_only = false, scope = 'official',
    include_curators = false,
    workspaceId = null, workspace_id = null, folderId = null, folder_id = null,
    hasFullSweep = undefined, prefetchedProfile = null
  } = opts;
  const rawWid = workspaceId ?? workspace_id;
  const wid = Number.isInteger(Number(rawWid)) && Number(rawWid) > 0 ? Number(rawWid) : 1;
  const rawFid = folderId ?? folder_id;
  const safeFolderId = (rawFid != null && String(rawFid).trim() !== '' && Number.isInteger(Number(rawFid)) && Number(rawFid) > 0) ? Number(rawFid) : null;

  const target = await resolveCreatorTargetForPinsList(sql, competitorIdOrUsername, { username, wid, hasFullSweep, prefetchedProfile });
  const { numericId, cleanUsername, websiteUrl, metadata, effectiveFullSweep } = target;
  if (!numericId) return { pins: [], total: 0, qualified_total: 0, page: 1, limit: Math.max(1, Math.min(parseInt(limit, 10) || 10, 100)), total_pages: 0, boards: [] };

  const normCreatorUser = normalizePinterestUsername(cleanUsername || '');
  const verifiedInfo = await resolveCreatorVerifiedDomainsFromDb(sql, {
    compId: numericId, username: normCreatorUser, websiteUrl, metadata, wid, effectiveFullSweep
  });
  const { verifiedDomains, brandPreviewAliases } = verifiedInfo;
  const primaryDomain = verifiedInfo.primaryVerifiedDomain || '';
  const wantCurators = include_curators === true || include_curators === 'true';

  const pNum = Math.max(1, parseInt(page, 10) || 1);
  const pLim = Math.max(1, Math.min(parseInt(limit, 10) || 10, 100));
  const offset = (pNum - 1) * pLim;
  const minSavesNum = parseOptNum(min_saves, { int: true, min: 0 });
  const maxSavesNum = parseOptNum(max_saves, { int: true, min: 0 });
  const minRepinsNum = parseOptNum(min_repins, { int: true, min: 0 });
  const maxRepinsNum = parseOptNum(max_repins, { int: true, min: 0 });
  const minAgeDaysNum = parseOptNum(min_age_days, { int: true, min: 0 });
  const maxAgeDaysNum = parseOptNum(max_age_days, { int: true, min: 0 });
  const minVelNum = parseOptNum(min_velocity !== '' && min_velocity != null ? min_velocity : min_velocity_24h, { min: 0 });
  const rawLinkState = String(link_state || link_filter || 'all').trim().toLowerCase();
  const activeLinkState = (rawLinkState === 'linked' || rawLinkState === 'has_link') ? 'linked' : (rawLinkState === 'linkless' ? 'linkless' : 'all');
  const rawSearchStr = String(search || q || '').trim();
  const searchPattern = rawSearchStr ? `%${escapeSqlWildcards(rawSearchStr.toLowerCase())}%` : null;
  const cleanBoardId = (board_id && String(board_id).trim()) ? String(board_id).trim() : null;
  const boardPattern = (board && String(board).trim()) ? String(board).trim().toLowerCase() : null;
  const rawSlug = boardPattern ? boardPattern.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '') : null;
  const cleanBoardSlug = (rawSlug && rawSlug.length > 0) ? rawSlug : null;
  const stageFilter = (stage && typeof stage === 'string' && stage.trim()) ? stage.trim().toUpperCase() : null;
  const hasVerifiedDomains = verifiedDomains.length > 0;
  let activeScope = 'official';
  if (scope === 'curators') activeScope = 'curators';
  else if (wantCurators && hasVerifiedDomains && (!scope || scope === 'official' || scope === 'ecosystem' || scope === 'all')) activeScope = 'all';
  else if ((scope === 'ecosystem' || scope === 'external' || scope === 'domain_only') && hasVerifiedDomains) activeScope = scope;
  else if (scope === 'all') activeScope = 'all';
  const restrictToPrimaryDomain = activeScope === 'domain_only' && hasVerifiedDomains;

  const [rows, { boardsRows, unfilteredRow, curatorRow }] = await Promise.all([
    queryCreatorPinsListRows(sql, {
      wid, numericId, effectiveFullSweep, normCreatorUser, primaryDomain, verifiedDomains, brandPreviewAliases,
      activeScope, cleanUsername, safeFolderId, ranked_only, minSavesNum, maxSavesNum,
      minRepinsNum, maxRepinsNum, minAgeDaysNum, maxAgeDaysNum, activeLinkState,
      searchPattern, cleanBoardId, boardPattern, cleanBoardSlug, product_only, articles_only,
      sort, pLim, offset, minVelNum, qualified_only, isHighVelocity: Boolean(high_velocity), isChangedOnly: Boolean(changed_only), stageFilter
    }),
    fetchCreatorPinsFacetsAndTotals(sql, {
      numericId, normCreatorUser, primaryDomain, verifiedDomains, brandPreviewAliases,
      restrictToPrimaryDomain, wid, hasFullSweep: effectiveFullSweep, folderId: safeFolderId
    })
  ]);

  return formatCreatorPinsListPayload({
    rows, boardsRows, unfilteredRow, curatorRow, cleanUsername,
    primaryDomain, verifiedDomains, includeCurators: Boolean(wantCurators && hasVerifiedDomains),
    activeScope, pNum, pLim
  });
}
