/**
 * Authenticated, Cache-Backed, Byte-Bounded SSR Bootstrap Resolver
 * (`src/routes/ssr-bootstrap.mjs`)
 *
 * Pre-resolves `window.__PAE_SSR_BOOTSTRAP__` asynchronously inside `src/routes/pages.mjs`
 * BEFORE invoking synchronous HTML renderers (`renderSharedDocumentHead` remains 100% sync).
 */

import { requestContextStorage } from '../http/security-and-response.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  parseWorkspaceIdFromRequest,
  resolveActiveWorkspaceId,
  listWorkspaces
} from '../modules/workspaces/context.mjs';
import { listFolderSelectors } from '../modules/keywords/folders-read.mjs';
import { getCachedWorkspaceSettingsBootstrap } from './workspaces-settings-payload.mjs';
import { serializeSafeJsonForInlineScript } from '../ui/client-assets.mjs';
import { isAuthenticatedRequest, isPlainObj } from './route-helpers.mjs';

const DEFAULT_INLINE_CAP_BYTES = 3584; // 3.5 KiB strict ceiling for tight-budget pages
const DISCOVER_INLINE_CAP_BYTES = 7168; // 7.0 KiB ceiling for /discover* (26-43 KiB headroom)
const SCRIPT_TAG_OVERHEAD_BYTES = Buffer.byteLength('\n  <script>window.__PAE_SSR_BOOTSTRAP__=;</script>', 'utf8');

const ROUTE_SLICE_POLICY = Object.freeze({
  radar: { settings: false, discoverCatalogs: false, folders: false, capBytes: DEFAULT_INLINE_CAP_BYTES },
  discover: { settings: true, discoverCatalogs: true, folders: true, capBytes: DISCOVER_INLINE_CAP_BYTES },
  campaign_discover: { settings: true, discoverCatalogs: true, folders: true, capBytes: DISCOVER_INLINE_CAP_BYTES },
  watchlist: { settings: true, discoverCatalogs: false, folders: false, capBytes: DEFAULT_INLINE_CAP_BYTES },
  settings: { settings: true, discoverCatalogs: false, folders: false, capBytes: DEFAULT_INLINE_CAP_BYTES },
  creators: { settings: false, discoverCatalogs: false, folders: true, capBytes: DEFAULT_INLINE_CAP_BYTES },
  pin_detail: { settings: false, discoverCatalogs: false, folders: true, capBytes: DEFAULT_INLINE_CAP_BYTES },
  campaigns_hub: { settings: false, discoverCatalogs: false, folders: false, capBytes: DEFAULT_INLINE_CAP_BYTES },
  campaign_detail: { settings: true, discoverCatalogs: false, folders: true, capBytes: DEFAULT_INLINE_CAP_BYTES },
  campaign_keywords: { settings: true, discoverCatalogs: false, folders: true, capBytes: DEFAULT_INLINE_CAP_BYTES },
  keywords: { settings: true, discoverCatalogs: false, folders: true, capBytes: DEFAULT_INLINE_CAP_BYTES },
  domains: { settings: false, discoverCatalogs: false, folders: true, capBytes: DEFAULT_INLINE_CAP_BYTES }
});

const measureBootstrapBytes = (payload) => SCRIPT_TAG_OVERHEAD_BYTES + Buffer.byteLength(serializeSafeJsonForInlineScript(payload), 'utf8');
const safeResolve = async (fn) => { try { return await fn(); } catch (_) { return null; } };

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
      campaign_count: Number(w.campaign_count || 0)
    });
  }
  if (workspaces.length === 0) return null;
  const effectiveActiveId = workspaces.some((w) => w.id === activeWid) ? activeWid : workspaces[0].id;
  return { success: true, active_workspace_id: effectiveActiveId, workspaces };
}

function projectSettingsSlice(enriched, { includeDiscoverCatalogs = false } = {}) {
  if (!enriched || typeof enriched !== 'object') return null;
  const rawSettings = isPlainObj(enriched.settings) ? { ...enriched.settings } : {};
  delete rawSettings.pinterest_cookie_enc;
  delete rawSettings.rawCookie;
  delete rawSettings.cookie;
  delete rawSettings.newborn_settings;
  delete rawSettings.related_pins_status;

  const slice = {
    success: true,
    workspace_id: Number(enriched.workspace_id || DEFAULT_WORKSPACE_ID),
    guest_only_discovery: Boolean(enriched.guest_only_discovery),
    default_capsule_mode: enriched.default_capsule_mode,
    watchlist_pins_auto_related_enabled: Boolean(enriched.watchlist_pins_auto_related_enabled),
    watchlist_pins_related_limit: enriched.watchlist_pins_related_limit,
    settings: rawSettings
  };
  if (includeDiscoverCatalogs) {
    if (enriched.cookie_status) slice.cookie_status = enriched.cookie_status;
    if (Array.isArray(enriched.l1_interests_catalog)) slice.l1_interests_catalog = enriched.l1_interests_catalog;
    if (Array.isArray(enriched.supported_countries)) slice.supported_countries = enriched.supported_countries;
  }
  return slice;
}

function projectFoldersSlice(rawSelectors) {
  if (!Array.isArray(rawSelectors)) return null;
  const folders = [];
  for (const f of rawSelectors) {
    const id = Number(f?.id);
    if (!Number.isInteger(id) || id <= 0) continue;
    const rawSeedsCount = Number(f.pin_graph_seeds_count);
    folders.push({
      id,
      name: String(f.name || ''),
      color: String(f.color || '#ec4899'),
      icon: String(f.icon || 'folder'),
      keyword_count: Number(f.keyword_count || 0),
      creator_count: Number(f.creator_count || 0),
      pin_graph_seeds_count: Number.isFinite(rawSeedsCount) && rawSeedsCount > 0 ? Math.floor(rawSeedsCount) : 0,
      effective_serp_top_n: Number(f.effective_serp_top_n ?? 25),
      newborn_crawl_enabled: f.newborn_crawl_enabled !== false
    });
  }
  return { success: true, folders };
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
  listFolderSelectorsFn = listFolderSelectors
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

  const [workspacesRaw, settingsRaw, foldersRaw] = await Promise.all([
    safeResolve(() => listWorkspaces(hasSql ? sql : null)),
    policy.settings ? safeResolve(() => getCachedWorkspaceSettingsBootstrap(hasSql ? sql : null, activeWid, { env })) : Promise.resolve(null),
    policy.folders && hasSql ? safeResolve(() => listFolderSelectorsFn(sql, { workspaceId: activeWid })) : Promise.resolve(null)
  ]);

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

  tryAddSlice('workspaces', projectCompactWorkspaces(workspacesRaw, activeWid));
  if (policy.settings && settingsRaw) {
    tryAddSlice('workspace_settings', projectSettingsSlice(settingsRaw, { includeDiscoverCatalogs: policy.discoverCatalogs }));
  }
  if (policy.folders && foldersRaw) tryAddSlice('folders', projectFoldersSlice(foldersRaw));

  if (Object.keys(payload.slices).length === 0) return null;
  if (store) store.ssrBootstrap = payload;
  return payload;
}
