/**
 * src/modules/creators/creator-pins-list.mjs
 *
 * Layer 4 — Account Studio Creator Pin Catalog Listing (`< 180 LOC`):
 * filtering, sorting, pagination, folder scoping, post-LIMIT velocity/SERP/tracked overlay,
 * null-honest `repin_count`, historical `404` visibility (`is_deleted`), and 2-statement execution.
 */

import { escapeSqlWildcards } from '../../utils.mjs';
import { isPinterestInternalDomain } from '../domains/domain-constants.mjs';
import { normalizePinterestUsername } from '../../domain/normalizers.mjs';
import {
  computePinStage,
  sanitizeExternalPinUrl,
  fetchCreatorPinsFacetsAndTotals,
  formatCreatorPinsListPayload
} from './creator-pins-totals.mjs';
import { creatorHasFullSweepModeSql } from './creator-velocity-anchor-sql.mjs';
import { resolveCreatorVerifiedDomainsFromDb } from './creator-verified-domains-sql.mjs';
import { queryCreatorPinsListRows } from './creator-pins-list-sql.mjs';

export { computePinStage };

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

async function resolveCreatorTargetForPinsList(sql, competitorIdOrUsername, { username, wid, hasFullSweep, prefetchedProfile }) {
  let cleanUsername = username ? normalizePinterestUsername(username) : null;
  const rawCompArg = String(competitorIdOrUsername ?? '').trim().replace(/^serp_/i, '');
  let numericId = /^\d+$/.test(rawCompArg) ? parseInt(rawCompArg, 10) : NaN;
  let primaryDomain = '';
  let websiteUrl = '';
  let metadata = {};
  let resolvedFullSweep = typeof hasFullSweep === 'boolean' ? hasFullSweep : null;

  if (prefetchedProfile && typeof prefetchedProfile === 'object' && prefetchedProfile.id != null) {
    const ownedHandle = normalizePinterestUsername(prefetchedProfile.username);
    if (cleanUsername && ownedHandle && cleanUsername !== ownedHandle) {
      return { numericId: null, cleanUsername: null, primaryDomain: '', websiteUrl: '', metadata: {}, effectiveFullSweep: false };
    }
    numericId = Number(prefetchedProfile.id);
    cleanUsername = prefetchedProfile.username;
    websiteUrl = sanitizeExternalPinUrl(prefetchedProfile.website_url) || '';
    primaryDomain = extractDomainFromSafeWebsiteUrl(prefetchedProfile.website_url);
    metadata = prefetchedProfile.metadata || {};
    if (resolvedFullSweep === null) resolvedFullSweep = Boolean(prefetchedProfile.has_full_sweep);
  } else if (!isNaN(numericId) && numericId > 0) {
    const profRows = await sql`SELECT cp.id, cp.username, cp.website_url, cp.metadata, ${creatorHasFullSweepModeSql(sql, wid, 'cp')} AS has_full_sweep FROM competitor_profiles cp WHERE cp.id = ${numericId} LIMIT 1;`;
    const c = Array.isArray(profRows) ? profRows[0] : null;
    if (c && (!cleanUsername || normalizePinterestUsername(c.username) === cleanUsername)) {
      cleanUsername = c.username;
      websiteUrl = sanitizeExternalPinUrl(c.website_url) || '';
      primaryDomain = extractDomainFromSafeWebsiteUrl(c.website_url);
      metadata = c.metadata || {};
      if (resolvedFullSweep === null) resolvedFullSweep = Boolean(c.has_full_sweep);
    } else { numericId = null; }
  } else {
    if (!cleanUsername) cleanUsername = normalizePinterestUsername(rawCompArg);
    numericId = null;
    if (cleanUsername) {
      const profRows = await sql`SELECT cp.id, cp.username, cp.website_url, cp.metadata, ${creatorHasFullSweepModeSql(sql, wid, 'cp')} AS has_full_sweep FROM competitor_profiles cp WHERE LOWER(cp.username) = ${cleanUsername} LIMIT 1;`;
      const c = Array.isArray(profRows) ? profRows[0] : null;
      if (c) {
        numericId = c.id;
        cleanUsername = c.username;
        websiteUrl = sanitizeExternalPinUrl(c.website_url) || '';
        primaryDomain = extractDomainFromSafeWebsiteUrl(c.website_url);
        metadata = c.metadata || {};
        if (resolvedFullSweep === null) resolvedFullSweep = Boolean(c.has_full_sweep);
      }
    }
  }
  if (primaryDomain && isPinterestInternalDomain(primaryDomain)) primaryDomain = '';
  return { numericId, cleanUsername, primaryDomain, websiteUrl, metadata, effectiveFullSweep: Boolean(resolvedFullSweep) };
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
    compId: numericId,
    username: normCreatorUser,
    websiteUrl,
    metadata,
    wid,
    effectiveFullSweep
  });
  const verifiedDomains = verifiedInfo.verifiedDomains;
  const brandPreviewAliases = verifiedInfo.brandPreviewAliases;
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
  const isHighVelocity = Boolean(high_velocity);
  const isChangedOnly = Boolean(changed_only);
  const hasVerifiedDomains = verifiedDomains.length > 0;
  let activeScope = 'official';
  if (scope === 'curators') {
    activeScope = 'curators';
  } else if (wantCurators && hasVerifiedDomains && (!scope || scope === 'official' || scope === 'ecosystem' || scope === 'all')) {
    activeScope = 'all';
  } else if ((scope === 'ecosystem' || scope === 'external' || scope === 'domain_only') && hasVerifiedDomains) {
    activeScope = scope;
  } else if (scope === 'all') {
    activeScope = 'all';
  }
  const restrictToPrimaryDomain = activeScope === 'domain_only' && hasVerifiedDomains;

  const rowsPromise = queryCreatorPinsListRows(sql, {
    wid, numericId, effectiveFullSweep, normCreatorUser, primaryDomain, verifiedDomains, brandPreviewAliases,
    activeScope, cleanUsername, safeFolderId, ranked_only, minSavesNum, maxSavesNum,
    minRepinsNum, maxRepinsNum, minAgeDaysNum, maxAgeDaysNum, activeLinkState,
    searchPattern, cleanBoardId, boardPattern, cleanBoardSlug, product_only, articles_only,
    sort, pLim, offset, minVelNum, qualified_only, isHighVelocity, isChangedOnly, stageFilter
  });

  const [rows, { boardsRows, unfilteredRow, curatorRow }] = await Promise.all([
    rowsPromise,
    fetchCreatorPinsFacetsAndTotals(sql, {
      numericId, normCreatorUser, primaryDomain, verifiedDomains, brandPreviewAliases,
      restrictToPrimaryDomain, wid, hasFullSweep: effectiveFullSweep, folderId: safeFolderId
    })
  ]);

  const payload = formatCreatorPinsListPayload({
    rows, boardsRows, unfilteredRow, curatorRow, cleanUsername,
    primaryDomain, verifiedDomains, includeCurators: Boolean(wantCurators && hasVerifiedDomains),
    activeScope, pNum, pLim
  });
  payload.pins = payload.pins.map((p) => {
    const rawRvel = p.daily_repin_velocity;
    const rvelNum = (rawRvel !== null && rawRvel !== undefined && rawRvel !== '') ? Number(rawRvel) : NaN;
    return {
      ...p,
      daily_repin_velocity: Number.isFinite(rvelNum) ? Number(rvelNum.toFixed(1)) : null,
      is_deleted: Boolean(p.is_deleted),
      deleted_status: p.deleted_status || null
    };
  });
  return payload;
}
