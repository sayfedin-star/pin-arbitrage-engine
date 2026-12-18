/**
 * Authenticated, Cache-Backed, Byte-Bounded SSR Bootstrap Resolver
 * (`src/routes/ssr-bootstrap.mjs`)
 *
 * Pre-resolves `window.__PAE_SSR_BOOTSTRAP__` asynchronously inside `src/routes/pages.mjs`
 * BEFORE invoking synchronous HTML renderers (`renderSharedDocumentHead` remains 100% sync).
 */

import { requestContextStorage } from '../http/security-and-response.mjs';
import { discoverCountsCache } from '../lib/cache-registry.mjs';
import { getSqlInstanceTag } from '../lib/sql-guards.mjs';
import { liveMasterPinPredicateSql } from '../lib/live-pin-sql.mjs';
import { parseStrictPositiveInt } from '../lib/validators.mjs';
import { campaignNotDismissedPinSql } from '../modules/workspaces/campaign-scope-sql.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  parseWorkspaceIdFromRequest,
  resolveActiveWorkspaceId,
  listWorkspaces
} from '../modules/workspaces/context.mjs';
import { listFolderSelectors, getFolder } from '../modules/keywords/folders-read.mjs';
import { getCachedWorkspaceSettingsBootstrap } from './workspaces-settings-payload.mjs';
import { serializeSafeJsonForInlineScript } from '../ui/client-assets.mjs';
import { isAuthenticatedRequest, isPlainObj } from './route-helpers.mjs';

const DEFAULT_INLINE_CAP_BYTES = 3584; // 3.5 KiB strict ceiling for tight-budget pages
const DISCOVER_INLINE_CAP_BYTES = 7168; // 7.0 KiB ceiling for /discover*
const SCRIPT_TAG_OVERHEAD_BYTES = Buffer.byteLength('\n  <script>window.__PAE_SSR_BOOTSTRAP__=;</script>', 'utf8');

const ROUTE_SLICE_POLICY = Object.freeze({
  radar: { settings: false, discoverCatalogs: false, discoverCounts: false, includeFullRules: false, folders: false, capBytes: DEFAULT_INLINE_CAP_BYTES },
  discover: { settings: true, discoverCatalogs: true, discoverCounts: true, includeFullRules: true, folders: true, capBytes: DISCOVER_INLINE_CAP_BYTES },
  campaign_discover: { settings: true, discoverCatalogs: true, discoverCounts: true, includeFullRules: true, folders: true, capBytes: DISCOVER_INLINE_CAP_BYTES },
  watchlist: { settings: true, discoverCatalogs: false, discoverCounts: false, includeFullRules: false, folders: false, capBytes: DEFAULT_INLINE_CAP_BYTES },
  settings: { settings: true, discoverCatalogs: false, discoverCounts: false, includeFullRules: true, folders: false, capBytes: DEFAULT_INLINE_CAP_BYTES },
  creators: { settings: false, discoverCatalogs: false, discoverCounts: false, includeFullRules: false, folders: true, capBytes: DEFAULT_INLINE_CAP_BYTES },
  pin_detail: { settings: false, discoverCatalogs: false, discoverCounts: false, includeFullRules: false, folders: true, capBytes: DEFAULT_INLINE_CAP_BYTES },
  campaigns_hub: { settings: false, discoverCatalogs: false, discoverCounts: false, includeFullRules: false, folders: false, capBytes: DEFAULT_INLINE_CAP_BYTES },
  campaign_detail: { settings: true, discoverCatalogs: false, discoverCounts: false, includeFullRules: false, folders: true, capBytes: DEFAULT_INLINE_CAP_BYTES },
  campaign_keywords: { settings: true, discoverCatalogs: false, discoverCounts: false, includeFullRules: false, folders: true, capBytes: DEFAULT_INLINE_CAP_BYTES },
  keywords: { settings: true, discoverCatalogs: false, discoverCounts: false, includeFullRules: false, folders: true, capBytes: DEFAULT_INLINE_CAP_BYTES },
  domains: { settings: false, discoverCatalogs: false, discoverCounts: false, includeFullRules: false, folders: true, capBytes: DEFAULT_INLINE_CAP_BYTES }
});

const measureBootstrapBytes = (payload) => SCRIPT_TAG_OVERHEAD_BYTES + Buffer.byteLength(serializeSafeJsonForInlineScript(payload), 'utf8');
const safeResolve = async (fn) => { try { return await fn(); } catch (_) { return null; } };
const toIsoOrNull = (val) => (val instanceof Date ? val.toISOString() : (val ? String(val) : null));

function resolveActiveFolderId(request, searchParams) {
  const fromParams = parseStrictPositiveInt(request?.params?.folderId);
  if (fromParams) return fromParams;
  const rawUrl = String(request?.url || '/');
  const qIdx = rawUrl.indexOf('?');
  const pathOnly = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
  const pathMatch = pathOnly.match(/^\/campaigns\/([1-9]\d*)(?:\/|$)/i);
  if (pathMatch) {
    const fromPath = parseStrictPositiveInt(pathMatch[1]);
    if (fromPath) return fromPath;
  }
  return parseStrictPositiveInt(searchParams?.get?.('folder_id'));
}

function projectCompactWorkspaces(rawList, activeWid) {
  if (!Array.isArray(rawList) || rawList.length === 0) return null;
  const workspaces = [];
  for (const w of rawList) {
    const id = Number(w?.id);
    if (!Number.isInteger(id) || id <= 0) continue;
    workspaces.push({
      id,
      name: String(w.name || (id === DEFAULT_WORKSPACE_ID ? 'Default Workspace' : `Workspace ${id}`)),
      slug: String(w.slug || (id === DEFAULT_WORKSPACE_ID ? 'default' : `ws-${id}`)),
      icon: String(w.icon || 'briefcase'),
      is_default: Boolean(w.is_default),
      campaign_count: Number(w.campaign_count || 0),
      created_at: toIsoOrNull(w.created_at)
    });
  }
  if (workspaces.length === 0) return null;
  const effectiveActiveId = workspaces.some((w) => w.id === activeWid) ? activeWid : workspaces[0].id;
  return { success: true, active_workspace_id: effectiveActiveId, workspaces };
}

function projectSettingsSlice(enriched, { includeDiscoverCatalogs = false, includeFullRules = false } = {}) {
  if (!enriched || typeof enriched !== 'object') return null;
  const src = isPlainObj(enriched.settings) ? enriched.settings : {};
  const scalarSettings = {
    workspace_id: Number(src.workspace_id || enriched.workspace_id || DEFAULT_WORKSPACE_ID),
    max_pin_age_days: Number(src.max_pin_age_days ?? 30),
    min_repin_count: Number(src.min_repin_count ?? 1500),
    min_save_count: Number(src.min_save_count ?? 0),
    default_serp_top_n: Number(src.default_serp_top_n ?? 25),
    auto_track_serp_creators: src.auto_track_serp_creators !== false,
    guest_only_discovery: Boolean(src.guest_only_discovery ?? enriched.guest_only_discovery),
    default_newborn_cadence_days: Number(src.default_newborn_cadence_days ?? 10),
    default_taxonomy_refresh_days: Number(src.default_taxonomy_refresh_days ?? enriched.default_taxonomy_refresh_days ?? 7),
    taxonomy_scope_include_related: src.taxonomy_scope_include_related !== false,
    execution_mode: String(src.execution_mode || 'fleet'),
    default_capsule_mode: String(src.default_capsule_mode || enriched.default_capsule_mode || 'smart_compound'),
    watchlist_daily_metrics_enabled: src.watchlist_daily_metrics_enabled !== false,
    watchlist_full_sweep_enabled: src.watchlist_full_sweep_enabled !== false,
    watchlist_sweep_interval_days: Number(src.watchlist_sweep_interval_days ?? 7),
    watchlist_pins_auto_related_enabled: Boolean(src.watchlist_pins_auto_related_enabled ?? enriched.watchlist_pins_auto_related_enabled),
    watchlist_pins_related_limit: Number(src.watchlist_pins_related_limit ?? enriched.watchlist_pins_related_limit ?? 30),
    cookie_health: String(src.cookie_health || enriched.cookie_status?.cookie_health || 'missing')
  };
  if (includeDiscoverCatalogs || includeFullRules) {
    if (isPlainObj(src.extraction_targets)) scalarSettings.extraction_targets = src.extraction_targets;
    if (isPlainObj(src.pin_graph_rules)) scalarSettings.pin_graph_rules = src.pin_graph_rules;
  }

  const slice = {
    success: true,
    workspace_id: Number(enriched.workspace_id || DEFAULT_WORKSPACE_ID),
    guest_only_discovery: Boolean(enriched.guest_only_discovery),
    default_capsule_mode: enriched.default_capsule_mode,
    watchlist_pins_auto_related_enabled: Boolean(enriched.watchlist_pins_auto_related_enabled),
    watchlist_pins_related_limit: enriched.watchlist_pins_related_limit,
    settings: scalarSettings
  };
  if (includeDiscoverCatalogs) {
    if (enriched.cookie_status) slice.cookie_status = enriched.cookie_status;
    if (Array.isArray(enriched.l1_interests_catalog)) slice.l1_interests_catalog = enriched.l1_interests_catalog;
    if (Array.isArray(enriched.supported_countries)) slice.supported_countries = enriched.supported_countries;
  }
  return slice;
}

function attachActiveFolderCounts(entry, detail) {
  if (!detail || typeof detail !== 'object') return entry;
  const hc = detail.header_counts && typeof detail.header_counts === 'object' ? detail.header_counts : null;
  const uniquePins = Number(hc?.unique_pins_count ?? detail.unique_pins_count ?? detail.pin_count ?? detail.total_unique_pins ?? 0);
  const promotedAds = Number(hc?.promoted_ads_count ?? detail.promoted_ads_count ?? 0);
  const keywordCount = Number(hc?.keyword_count ?? detail.keyword_count ?? entry.keyword_count ?? 0);
  const rawTaxTerms = hc?.taxonomy_terms_count ?? detail.taxonomy_terms_count;
  const taxonomyTermsCount = rawTaxTerms != null && Number.isFinite(Number(rawTaxTerms)) ? Number(rawTaxTerms) : 0;
  const discoveredCreators = Number(hc?.discovered_creator_count ?? detail.discovered_creator_count ?? detail.creator_count ?? entry.creator_count ?? 0);
  const domainCount = Number(hc?.domain_count ?? detail.domain_count ?? 0);
  const pinnedDomainCount = Number(hc?.pinned_domain_count ?? detail.pinned_domain_count ?? 0);
  const newbornInboxCount = Number(hc?.newborn_inbox_count ?? detail.newborn_inbox_count ?? 0);
  const pinGraphSeedsCount = Number(hc?.pin_graph_seeds_count ?? detail.pin_graph_seeds_count ?? entry.pin_graph_seeds_count ?? 0);
  return {
    ...entry,
    keyword_count: keywordCount,
    creator_count: discoveredCreators,
    pin_graph_seeds_count: pinGraphSeedsCount,
    header_counts: {
      unique_pins_count: uniquePins,
      promoted_ads_count: promotedAds,
      keyword_count: keywordCount,
      taxonomy_terms_count: taxonomyTermsCount,
      discovered_creator_count: discoveredCreators,
      domain_count: domainCount,
      pinned_domain_count: pinnedDomainCount,
      newborn_inbox_count: newbornInboxCount,
      pin_graph_seeds_count: pinGraphSeedsCount
    },
    ...(detail.created_at ? { created_at: toIsoOrNull(detail.created_at) } : {})
  };
}

function projectFoldersSlice(rawSelectors, activeFolderDetail = null, activeFolderId = null) {
  if (!Array.isArray(rawSelectors)) return null;
  const folders = [];
  let matchedActive = false;
  for (const f of rawSelectors) {
    const id = Number(f?.id);
    if (!Number.isInteger(id) || id <= 0) continue;
    const rawSeedsCount = Number(f.pin_graph_seeds_count);
    let entry = {
      id,
      name: String(f.name || ''),
      color: String(f.color || '#ec4899'),
      icon: String(f.icon || 'folder'),
      keyword_count: Number(f.keyword_count || 0),
      creator_count: Number(f.creator_count || 0),
      pin_graph_seeds_count: Number.isFinite(rawSeedsCount) && rawSeedsCount > 0 ? Math.floor(rawSeedsCount) : 0,
      effective_serp_top_n: Number(f.effective_serp_top_n ?? 25),
      newborn_crawl_enabled: f.newborn_crawl_enabled !== false
    };
    if (activeFolderId && id === activeFolderId && activeFolderDetail && Number(activeFolderDetail.id) === activeFolderId) {
      entry = attachActiveFolderCounts(entry, activeFolderDetail);
      matchedActive = true;
    }
    folders.push(entry);
  }
  if (!matchedActive && activeFolderId && activeFolderDetail && Number(activeFolderDetail.id) === activeFolderId) {
    const rawSeedsCount = Number(activeFolderDetail.pin_graph_seeds_count);
    folders.unshift(attachActiveFolderCounts({
      id: activeFolderId,
      name: String(activeFolderDetail.name || ''),
      color: String(activeFolderDetail.color || '#ec4899'),
      icon: String(activeFolderDetail.icon || 'folder'),
      keyword_count: Number(activeFolderDetail.keyword_count || 0),
      creator_count: Number(activeFolderDetail.creator_count || 0),
      pin_graph_seeds_count: Number.isFinite(rawSeedsCount) && rawSeedsCount > 0 ? Math.floor(rawSeedsCount) : 0,
      effective_serp_top_n: Number(activeFolderDetail.effective_serp_top_n ?? 25),
      newborn_crawl_enabled: activeFolderDetail.newborn_crawl_enabled !== false
    }, activeFolderDetail));
  }
  return { success: true, folders };
}

async function queryDiscoverCounts(sql, wid, activeFolderId = null) {
  if (!sql || typeof sql !== 'function') return null;
  const cacheKey = `ws:${wid}:discover-counts:${activeFolderId || 0}:sql:${getSqlInstanceTag(sql)}`;
  return await discoverCountsCache.getOrFetch(cacheKey, async () => {
    const livePinSql = liveMasterPinPredicateSql(sql, 'ump');
    const rows = activeFolderId
      ? await sql`
          SELECT
            COUNT(*) FILTER (WHERE wnp.is_golden_pin = TRUE AND wnp.stage <> 'discarded')::int AS golden_pins_count,
            COUNT(*) FILTER (WHERE ump.is_linkless = TRUE AND wnp.stage <> 'discarded')::int AS linkless_vacuum_count
          FROM workspace_newborn_pins wnp
          JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
          WHERE wnp.workspace_id = ${wid}
            AND wnp.folder_id = ${activeFolderId}
            AND ${livePinSql}
            AND ${campaignNotDismissedPinSql(sql, wid, activeFolderId, 'wnp.pin_id')};
        `
      : await sql`
          SELECT
            COUNT(*) FILTER (WHERE wnp.is_golden_pin = TRUE AND wnp.stage <> 'discarded')::int AS golden_pins_count,
            COUNT(*) FILTER (WHERE ump.is_linkless = TRUE AND wnp.stage <> 'discarded')::int AS linkless_vacuum_count
          FROM workspace_newborn_pins wnp
          JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
          WHERE wnp.workspace_id = ${wid}
            AND ${livePinSql};
        `;
    const row = Array.isArray(rows) ? rows[0] : null;
    return {
      golden_pins_count: Number(row?.golden_pins_count || 0),
      linkless_vacuum_count: Number(row?.linkless_vacuum_count || 0)
    };
  }, { ttlMs: 30_000 });
}

function pickMinimalFolderSeed(foldersSlice, activeFolderId) {
  const list = Array.isArray(foldersSlice?.folders) ? foldersSlice.folders : [];
  if (list.length === 0) return null;
  const active = activeFolderId ? list.find((f) => Number(f?.id) === Number(activeFolderId)) : null;
  const primary = active || list[0];
  return list.length > 1
    ? { success: true, partial: true, total_folders: list.length, folders: [primary] }
    : { success: true, folders: [primary] };
}

function fitWorkspacesSliceToBudget(payload, wsSlice, capBytes, reserveSlices) {
  if (!wsSlice || !Array.isArray(wsSlice.workspaces) || wsSlice.workspaces.length === 0) return false;
  const withReserved = (candidateWs) => ({
    v: 1,
    workspace_id: payload.workspace_id,
    slices: { ...payload.slices, ...reserveSlices, workspaces: candidateWs }
  });
  if (measureBootstrapBytes(withReserved(wsSlice)) <= capBytes) {
    payload.slices.workspaces = wsSlice;
    return true;
  }
  const all = wsSlice.workspaces;
  const activeIdx = all.findIndex((w) => Number(w?.id) === Number(wsSlice.active_workspace_id));
  const ordered = activeIdx > 0 ? [all[activeIdx], ...all.slice(0, activeIdx), ...all.slice(activeIdx + 1)] : all;
  const fitted = [];
  for (const w of ordered) {
    const next = [...fitted, w];
    const candidate = {
      success: true,
      active_workspace_id: wsSlice.active_workspace_id,
      partial: true,
      total_workspaces: all.length,
      workspaces: next
    };
    if (measureBootstrapBytes(withReserved(candidate)) <= capBytes) {
      fitted.push(w);
    } else if (fitted.length === 0) {
      const bareCandidate = { v: 1, workspace_id: payload.workspace_id, slices: { ...payload.slices, workspaces: candidate } };
      if (measureBootstrapBytes(bareCandidate) <= capBytes) fitted.push(w);
      break;
    } else {
      break;
    }
  }
  if (fitted.length === 0) return false;
  payload.slices.workspaces = fitted.length < all.length
    ? { success: true, active_workspace_id: wsSlice.active_workspace_id, partial: true, total_workspaces: all.length, workspaces: fitted }
    : wsSlice;
  return true;
}

function fitFoldersSliceToBudget(payload, foldersSlice, activeFolderId, capBytes) {
  if (!foldersSlice || !Array.isArray(foldersSlice.folders)) return false;
  const makeCandidate = (sliceVal) => ({
    v: 1,
    workspace_id: payload.workspace_id,
    slices: { ...payload.slices, folders: sliceVal }
  });
  if (measureBootstrapBytes(makeCandidate(foldersSlice)) <= capBytes) {
    payload.slices.folders = foldersSlice;
    return true;
  }
  const all = foldersSlice.folders;
  if (all.length === 0) return false;
  const activeIdx = activeFolderId ? all.findIndex((f) => Number(f?.id) === Number(activeFolderId)) : -1;
  const ordered = activeIdx > 0 ? [all[activeIdx], ...all.slice(0, activeIdx), ...all.slice(activeIdx + 1)] : all;
  const fitted = [];
  for (const f of ordered) {
    const next = [...fitted, f];
    const candidate = { success: true, partial: true, total_folders: all.length, folders: next };
    if (measureBootstrapBytes(makeCandidate(candidate)) <= capBytes) {
      fitted.push(f);
    } else {
      break;
    }
  }
  if (fitted.length === 0) return false;
  payload.slices.folders = fitted.length < all.length
    ? { success: true, partial: true, total_folders: all.length, folders: fitted }
    : { success: true, folders: fitted };
  return true;
}

/**
 * Resolves and byte-bounds `window.__PAE_SSR_BOOTSTRAP__` for an authenticated SSR studio page,
 * synchronizes `store.workspaceId` and `store.ssrBootstrap` in ALS before synchronous rendering,
 * and never throws on DB outage or partial test mocks.
 */
export async function resolveAndAttachSsrBootstrap({
  sql = null,
  request = null,
  env = process.env,
  routeKind = 'radar',
  listFolderSelectorsFn = listFolderSelectors,
  getFolderFn = getFolder
} = {}) {
  const store = requestContextStorage?.getStore?.();
  if (store) store.ssrBootstrap = null;
  if (!isAuthenticatedRequest(request)) return null;

  const rawUrl = String(request?.url || '/');
  const qIdx = rawUrl.indexOf('?');
  if ((qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx)).toLowerCase() === '/login') return null;

  const policy = ROUTE_SLICE_POLICY[routeKind] || ROUTE_SLICE_POLICY.radar;
  const searchParams = new URLSearchParams(qIdx === -1 ? '' : rawUrl.slice(qIdx + 1));
  const fallbackWid = parseWorkspaceIdFromRequest(request, searchParams);
  const activeFolderId = resolveActiveFolderId(request, searchParams);
  const hasSql = Boolean(sql && typeof sql === 'function');

  let activeWid = fallbackWid;
  if (hasSql) {
    try {
      activeWid = await resolveActiveWorkspaceId(sql, request, searchParams);
    } catch (_) {
      activeWid = fallbackWid;
    }
  }
  if (!Number.isInteger(activeWid) || activeWid <= 0) activeWid = DEFAULT_WORKSPACE_ID;
  if (store) store.workspaceId = activeWid;

  const [workspacesRaw, settingsRaw, foldersRaw, activeFolderRaw, discoverCountsRaw] = await Promise.all([
    safeResolve(() => listWorkspaces(hasSql ? sql : null)),
    policy.settings ? safeResolve(() => getCachedWorkspaceSettingsBootstrap(hasSql ? sql : null, activeWid, { env })) : Promise.resolve(null),
    policy.folders && hasSql ? safeResolve(() => listFolderSelectorsFn(sql, { workspaceId: activeWid })) : Promise.resolve(null),
    policy.folders && hasSql && activeFolderId ? safeResolve(() => getFolderFn(sql, activeFolderId, { workspaceId: activeWid })) : Promise.resolve(null),
    policy.discoverCounts && hasSql ? safeResolve(() => queryDiscoverCounts(sql, activeWid, activeFolderId)) : Promise.resolve(null)
  ]);

  const wsSlice = projectCompactWorkspaces(workspacesRaw, activeWid);
  const discoverSlice = policy.discoverCounts && discoverCountsRaw ? discoverCountsRaw : null;
  const settingsSlice = policy.settings && settingsRaw
    ? projectSettingsSlice(settingsRaw, {
        includeDiscoverCatalogs: policy.discoverCatalogs,
        includeFullRules: Boolean(policy.includeFullRules)
      })
    : null;
  const foldersSlice = policy.folders && (foldersRaw || activeFolderRaw)
    ? projectFoldersSlice(Array.isArray(foldersRaw) ? foldersRaw : [], activeFolderRaw, activeFolderId)
    : null;

  const payload = { v: 1, workspace_id: activeWid, slices: {} };
  const tryAddSlice = (sliceName, sliceVal) => {
    if (!sliceVal) return false;
    const candidate = { v: 1, workspace_id: activeWid, slices: { ...payload.slices, [sliceName]: sliceVal } };
    if (measureBootstrapBytes(candidate) <= policy.capBytes) {
      payload.slices[sliceName] = sliceVal;
      return true;
    }
    return false;
  };

  const reserveSlices = {};
  if (discoverSlice) reserveSlices.discover_counts = discoverSlice;
  if (settingsSlice) reserveSlices.workspace_settings = settingsSlice;
  const minFolderSeed = pickMinimalFolderSeed(foldersSlice, activeFolderId);
  if (minFolderSeed) reserveSlices.folders = minFolderSeed;

  fitWorkspacesSliceToBudget(payload, wsSlice, policy.capBytes, reserveSlices);
  if (discoverSlice) tryAddSlice('discover_counts', discoverSlice);
  if (settingsSlice) tryAddSlice('workspace_settings', settingsSlice);
  if (foldersSlice) fitFoldersSliceToBudget(payload, foldersSlice, activeFolderId, policy.capBytes);

  if (Object.keys(payload.slices).length === 0) return null;
  if (store) store.ssrBootstrap = payload;
  return payload;
}
