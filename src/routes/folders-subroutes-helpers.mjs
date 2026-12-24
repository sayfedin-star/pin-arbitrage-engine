/**
 * src/routes/folders-subroutes-helpers.mjs
 *
 * Extracted Campaign Folder subroute input validation, server pagination (`limit`, `offset`,
 * `q`, `sort`, `linked_ids` / `all_ids`), and `< 65 KiB` wire-budget builders for
 * `src/routes/folders-subroutes.mjs`.
 */

import { isFatalPgSqlError } from '../db/retry.mjs';
import { normalizePinterestUsername } from '../domain/normalizers.mjs';
import { assertKeywordsInWorkspace } from '../modules/keywords/displaced-and-tombstones.mjs';
import {
  normalizeCreatorFilter,
  normalizeCreatorRoleFilter,
  normalizeCreatorSurfaceFilter
} from '../modules/keywords/folders-creators-sql.mjs';
import { assertCompetitorInWorkspace, sanitizeStoredCeilingDelta } from '../modules/creators/competitors-crud.mjs';
import { parseStrictPositiveInt, parseStrictPositiveIntList } from '../modules/workspaces/entity-lifecycle.mjs';
import {
  buildCanonicalCacheKey,
  jsonResponse,
  redactSecrets,
  safeWaitUntil
} from '../http/security-and-response.mjs';
import { getSqlInstanceTag } from '../lib/sql-guards.mjs';
import {
  enforceArrayWireBudget,
  parseCampaignRoomPagination
} from '../lib/wire-budget.mjs';
import { handleRouteContractError } from './route-contract.mjs';
import { resolveCreatorTarget } from './creators-route-helpers.mjs';
import { collectAliasValues, resolveExplicitStrictId } from './route-helpers.mjs';

const badReq = (message) => ({ ok: false, response: jsonResponse({ success: false, error: 'BAD_REQUEST', message }, 400) });

function resolveNormalizedOptionalUsername(body, searchParams) {
  const rawVals = collectAliasValues(body, searchParams, ['username', 'account', 'target_account', 'handle']);
  let clean = '';
  for (const raw of rawVals) {
    if (raw === null || typeof raw === 'object' || typeof raw === 'boolean') return { ok: false };
    if (typeof raw === 'string' && raw.trim() === '') return { ok: false };
    const norm = normalizePinterestUsername(String(raw).replace(/^serp_/i, ''));
    if (!norm) return { ok: false };
    if (clean && clean !== norm) return { ok: false };
    clean = norm;
  }
  return { ok: true, username: clean };
}

async function assertOwnedCompetitorMatch(sql, competitorId, expectedUsername, workspaceId) {
  let owned;
  try {
    owned = await assertCompetitorInWorkspace(sql, competitorId, workspaceId);
  } catch (err) {
    if (err?.status === 400 || err?.status === 404) {
      return { ok: false, response: await handleRouteContractError(err, { allowedStatuses: [400, 404, 409] }) };
    }
    throw err;
  }
  if (expectedUsername && normalizePinterestUsername(owned?.username) !== expectedUsername) {
    return badReq('competitor_id does not match username.');
  }
  return { ok: true, competitorId };
}

async function findActiveFolderCreatorByUsername(sql, folderId, workspaceId, username) {
  const [existing] = await sql`
    SELECT cp.id
    FROM folder_competitor_items fci
    JOIN competitor_profiles cp ON cp.id = fci.competitor_id
    WHERE fci.folder_id = ${folderId}
      AND fci.workspace_id = ${workspaceId}
      AND fci.is_active = TRUE
      AND cp.username = ${username}
    LIMIT 1;
  `;
  return existing?.id ? { ok: true, competitorId: Number(existing.id) } : { ok: true, skipped: true };
}

export async function validateOwnedPruneKeywordIds(sql, rawKids, workspaceId) {
  if (rawKids === undefined || rawKids === null) return { ok: true, ids: undefined };
  const parsed = parseStrictPositiveIntList(rawKids);
  if (!parsed.ok) return badReq('Valid positive integer keyword_ids array is required');
  try {
    await assertKeywordsInWorkspace(sql, parsed.ids, workspaceId);
  } catch (err) {
    if (err?.status === 400 || err?.status === 404) {
      return { ok: false, response: await handleRouteContractError(err, { allowedStatuses: [400, 404, 409] }) };
    }
    throw err;
  }
  return { ok: true, ids: parsed.ids };
}

export async function resolveFolderCreatorLinkInput(sql, body, workspaceId, searchParams = null) {
  const targetRes = resolveCreatorTarget(body, searchParams);
  if (!targetRes.ok) return badReq(targetRes.payload.message);
  if (targetRes.competitorId !== null) {
    const ownedCheck = await assertOwnedCompetitorMatch(sql, targetRes.competitorId, targetRes.username, workspaceId);
    return ownedCheck.ok ? { ok: true, mode: 'id', competitorId: ownedCheck.competitorId } : ownedCheck;
  }
  if (targetRes.username) return { ok: true, mode: 'username', username: targetRes.username };
  return { ok: false, response: jsonResponse({ success: false, error: 'Valid competitor_id or username is required' }, 400) };
}

export async function resolveFolderCreatorUnlinkInput(sql, request, { folderId = null, workspaceId = 1 } = {}) {
  const { searchParams } = request.paeApi;
  const body = await request.json().catch(() => ({}));
  const userRes = resolveNormalizedOptionalUsername(body, searchParams);
  if (!userRes.ok) return badReq('Valid Pinterest creator username is required');
  const idRes = resolveExplicitStrictId(body, searchParams, ['competitor_id', 'cid', 'creator_id', 'id'], 'competitor_id');
  if (!idRes.ok) return badReq(idRes.payload.message);
  if (request.params?.cid !== undefined) {
    const rawCid = String(request.params.cid).trim();
    const cid = parseStrictPositiveInt(rawCid);
    if (cid) {
      if (idRes.present && idRes.id !== cid) return badReq('Conflicting competitor_id values supplied.');
      return await assertOwnedCompetitorMatch(sql, cid, userRes.username, workspaceId);
    }
    if (/^[+-]?\d+(?:\.\d+)?$/.test(rawCid)) {
      return badReq('Valid positive integer competitorId is required');
    }
    const paramUser = normalizePinterestUsername(rawCid.replace(/^serp_/i, ''));
    if (!paramUser) return badReq('Valid positive integer competitorId or Pinterest username is required');
    if (idRes.present) return badReq('Conflicting competitor_id and username values supplied.');
    if (userRes.username && userRes.username !== paramUser) return badReq('Conflicting username values supplied.');
    return await findActiveFolderCreatorByUsername(sql, folderId, workspaceId, paramUser);
  }
  if (idRes.present) return await assertOwnedCompetitorMatch(sql, idRes.id, userRes.username, workspaceId);
  if (userRes.username) return await findActiveFolderCreatorByUsername(sql, folderId, workspaceId, userRes.username);
  return { ok: false, response: jsonResponse({ success: false, error: 'Valid creator ID or username is required' }, 400) };
}

export function resolveFolderListPagination(searchParams, { defaultLimit = 25, maxLimit = 50 } = {}) {
  const pg = parseCampaignRoomPagination(searchParams, { defaultLimit, maxLimit });
  const rawOffset = searchParams?.get ? searchParams.get('offset') : null;
  const hasExplicitOffset = rawOffset !== null && rawOffset !== undefined && String(rawOffset).trim() !== '';
  const hasExplicitPage = Boolean(searchParams?.get && searchParams.get('page') !== null && String(searchParams.get('page')).trim() !== '');
  const offset = hasExplicitOffset ? Math.max(0, pg.offset) : (pg.page - 1) * pg.limit;
  const page = hasExplicitPage ? pg.page : (Math.floor(offset / pg.limit) + 1);
  return {
    page,
    limit: pg.limit,
    offset,
    hasExplicitOffset,
    isPageAligned: offset === (page - 1) * pg.limit
  };
}

export function isFolderCreatorIdsOnlyQuery(searchParams) {
  if (!searchParams || typeof searchParams.get !== 'function') return false;
  const mode = String(searchParams.get('mode') || '').trim().toLowerCase();
  return searchParams.get('linked_ids') === 'true'
    || searchParams.get('linked_ids') === '1'
    || searchParams.get('all_ids') === 'true'
    || searchParams.get('all_ids') === '1'
    || mode === 'linked_ids'
    || mode === 'all_ids';
}

export function filterAndSortFolderCreators(items, { q = '', sort = '', filter = 'all' } = {}) {
  let list = Array.isArray(items) ? items : [];
  const effFilter = String(filter || 'all').trim().toLowerCase();
  if (effFilter === 'surges') {
    list = list.filter((c) => {
      if (!c || typeof c !== 'object') return false;
      const safeDelta = sanitizeStoredCeilingDelta(Number(c.monthly_reach || 0), c.delta_reach_24h ?? c.delta_24h ?? 0);
      return safeDelta > 0;
    });
  } else if (effFilter === 'watchlisted') {
    list = list.filter((c) => Boolean(c && typeof c === 'object' && c.is_watchlisted));
  }
  const cleanQ = String(q || '').trim().toLowerCase().replace(/^@+/, '');
  if (cleanQ) {
    list = list.filter((c) => {
      if (!c || typeof c !== 'object') return false;
      const u = String(c.username || '').toLowerCase();
      const d = String(c.display_name || '').toLowerCase();
      const w = String(c.website_url || '').toLowerCase();
      return u.includes(cleanQ) || d.includes(cleanQ) || w.includes(cleanQ);
    });
  }
  const sortMode = String(sort || '').trim().toLowerCase();
  if (!sortMode) return list;
  const tieBreak = (a, b) => ((Number(b.monthly_reach) || 0) - (Number(a.monthly_reach) || 0)) || ((Number(b.total_pins) || 0) - (Number(a.total_pins) || 0));
  return [...list].sort((a, b) => {
    if (sortMode === 'gain_24h_desc') {
      const d = Number(b.delta_reach_24h ?? b.delta_24h ?? 0) - Number(a.delta_reach_24h ?? a.delta_24h ?? 0);
      return d !== 0 ? d : tieBreak(a, b);
    }
    if (sortMode === 'impressions_24h_desc') {
      const d = Number(b.delta_views_24h ?? 0) - Number(a.delta_views_24h ?? 0);
      return d !== 0 ? d : ((Number(b.profile_views) || 0) - (Number(a.profile_views) || 0));
    }
    if (sortMode === 'impressions_desc') return ((Number(b.profile_views) || 0) - (Number(a.profile_views) || 0)) || tieBreak(a, b);
    if (sortMode === 'pins_desc') return ((Number(b.total_pins) || 0) - (Number(a.total_pins) || 0)) || tieBreak(a, b);
    if (sortMode === 'boards_desc') return ((Number(b.total_boards) || 0) - (Number(a.total_boards) || 0)) || tieBreak(a, b);
    if (sortMode === 'last_pin_desc') {
      const tA = a.last_pin_at ? Date.parse(a.last_pin_at) : NaN;
      const tB = b.last_pin_at ? Date.parse(b.last_pin_at) : NaN;
      const vA = Number.isFinite(tA) ? tA : -Infinity;
      const vB = Number.isFinite(tB) ? tB : -Infinity;
      return vB !== vA ? vB - vA : tieBreak(a, b);
    }
    return tieBreak(a, b);
  });
}

export function sliceCollectionWithOffset(items, { page = 1, limit = 25, offset = 0, hasExplicitOffset = false } = {}) {
  const list = Array.isArray(items) ? items : [];
  const total = list.length;
  const safeLimit = Math.max(1, Math.min(50, Math.trunc(Number(limit) || 25)));
  const totalPages = Math.max(1, Math.ceil(total / safeLimit));
  let safeOffset;
  let safePage;
  if (hasExplicitOffset) {
    safeOffset = Math.max(0, Math.trunc(Number(offset) || 0));
    safePage = Math.min(totalPages, Math.floor(safeOffset / safeLimit) + 1);
  } else {
    safePage = Math.min(Math.max(1, Math.trunc(Number(page) || 1)), totalPages);
    safeOffset = (safePage - 1) * safeLimit;
  }
  const sliced = list.slice(safeOffset, safeOffset + safeLimit);
  return {
    items: sliced,
    total,
    limit: safeLimit,
    offset: safeOffset,
    page: safePage,
    total_pages: totalPages,
    has_more: (safeOffset + sliced.length) < total
  };
}

export function buildFolderCreatorsIdsPayload(folderId, linkedCreators) {
  const list = Array.isArray(linkedCreators) ? linkedCreators : [];
  const linkedIds = [];
  const linkedUsernames = [];
  const seenIds = new Set();
  for (const c of list) {
    const id = Number(c?.competitor_id ?? c?.id);
    if (Number.isInteger(id) && id > 0 && !seenIds.has(id)) {
      seenIds.add(id);
      linkedIds.push(id);
    }
    const u = String(c?.username || '').trim().toLowerCase();
    if (u) linkedUsernames.push(u);
  }
  return enforceArrayWireBudget({
    success: true,
    folder_id: folderId,
    mode: 'linked_ids',
    total: linkedIds.length,
    limit: linkedIds.length,
    offset: 0,
    has_more: false,
    linked_ids: linkedIds,
    linked_usernames: linkedUsernames
  }, { listPaths: ['linked_ids', 'linked_usernames'] });
}

export function applyFolderCreatorsWireBudget(payload) {
  const budgeted = enforceArrayWireBudget(payload, {
    listPaths: ['creators'],
    compactSteps: [(p, { truncateText }) => {
      if (Array.isArray(p?.creators)) {
        p.creators = p.creators.map((c) => (c && typeof c === 'object'
          ? { ...c, display_name: truncateText(c.display_name, 80), custom_label: truncateText(c.custom_label, 60), creator_attribution: undefined }
          : c));
      }
    }]
  });
  if (budgeted && typeof budgeted === 'object' && Array.isArray(budgeted.creators)) {
    const total = Number(budgeted.total ?? budgeted.pagination?.total ?? budgeted.creators.length);
    const offset = Number(budgeted.offset ?? budgeted.pagination?.offset ?? 0);
    const hasMore = (offset + budgeted.creators.length) < total;
    budgeted.has_more = hasMore;
    if (budgeted.pagination && typeof budgeted.pagination === 'object') {
      budgeted.pagination.has_more = hasMore;
    }
  }
  return budgeted;
}

const VALID_FOLDER_CREATOR_SORTS = new Set([
  'gain_24h_desc',
  'impressions_24h_desc',
  'impressions_desc',
  'pins_desc',
  'boards_desc',
  'last_pin_desc',
  'audience_desc',
  'reach_desc'
]);

export function buildFolderCreatorsCacheKey(sql, {
  workspaceId,
  folderId,
  withDiscovery = true,
  vaultScope = 'high_signal',
  surface = 'all',
  role = 'all',
  filter = 'all',
  q = '',
  sort = '',
  page = 1,
  limit = 25,
  offset = null
} = {}) {
  const sqlTag = getSqlInstanceTag(sql);
  const rawSort = String(sort || '').trim().toLowerCase();
  const canonicalSort = rawSort === 'reach_desc' ? 'audience_desc' : (VALID_FOLDER_CREATOR_SORTS.has(rawSort) ? rawSort : '');
  const effLimit = Math.max(1, Math.min(50, Math.trunc(Number(limit) || 25)));
  const hasExplicitOffset = offset !== undefined && offset !== null && String(offset).trim() !== '' && Number.isFinite(Number(offset));
  const rawPage = Math.max(1, Math.trunc(Number(page) || 1));
  const effOffset = hasExplicitOffset ? Math.max(0, Math.trunc(Number(offset))) : (rawPage - 1) * effLimit;
  const effPage = Math.floor(effOffset / effLimit) + 1;
  return buildCanonicalCacheKey(`ws:${workspaceId}:folder:${folderId}:creators:sql:${sqlTag}`, {
    discovery: withDiscovery ? 1 : 0,
    vault_scope: String(vaultScope || 'high_signal').trim().toLowerCase() === 'all' ? 'all' : 'high_signal',
    surface: normalizeCreatorSurfaceFilter(surface),
    role: normalizeCreatorRoleFilter(role),
    filter: normalizeCreatorFilter(filter),
    q: String(q || '').trim().toLowerCase().replace(/^@+/, ''),
    sort: canonicalSort,
    page: effPage,
    limit: effLimit,
    offset: effOffset
  });
}

export function buildFolderCreatorsSwrCacheOptions({ wid, folderId, ctx = null, forceRefresh = false } = {}) {
  const storeCtx = ctx || globalThis.__requestContextStorage?.getStore?.()?.ctx || null;
  return {
    forceRefresh: Boolean(forceRefresh),
    shouldCache: (val) => Boolean(val && val.success === true && Array.isArray(val.creators)),
    onBackgroundPromise: (p) => safeWaitUntil(storeCtx, () => p, `folderCreatorsSwr:ws${wid}:f${folderId}`),
    onSwrError: (err) => {
      if (isFatalPgSqlError(err)) throw err;
      console.warn(`[folders-subroutes] Creators SWR refresh warning (ws=${wid}, fid=${folderId}):`, redactSecrets(err?.message || String(err)));
    }
  };
}

export function buildFolderPinnedDomainsPayload(folderId, allDomains, pg) {
  const sliced = sliceCollectionWithOffset(allDomains, pg);
  const budgeted = enforceArrayWireBudget({
    success: true,
    folder_id: folderId,
    total: sliced.total,
    limit: sliced.limit,
    offset: sliced.offset,
    has_more: sliced.has_more,
    pinned_domain_count: sliced.total,
    pagination: {
      page: sliced.page,
      limit: sliced.limit,
      offset: sliced.offset,
      total: sliced.total,
      total_pages: sliced.total_pages,
      has_more: sliced.has_more
    },
    domains: sliced.items,
    pinned_domains: sliced.items
  }, {
    listPaths: ['domains', 'pinned_domains'],
    compactSteps: [(p, { truncateText }) => {
      if (Array.isArray(p?.domains)) {
        p.domains = p.domains.map((d) => (d && typeof d === 'object' ? { ...d, notes: truncateText(d.notes, 80) } : d));
        p.pinned_domains = p.domains;
      }
    }]
  });
  if (budgeted && typeof budgeted === 'object' && Array.isArray(budgeted.domains)) {
    const hasMore = (Number(budgeted.offset || 0) + budgeted.domains.length) < Number(budgeted.total || 0);
    budgeted.has_more = hasMore;
    if (budgeted.pagination && typeof budgeted.pagination === 'object') {
      budgeted.pagination.has_more = hasMore;
    }
  }
  return budgeted;
}
