/**
 * Authenticated, Cache-Backed, Byte-Bounded SSR Bootstrap Resolver
 * (`src/routes/ssr-bootstrap.mjs`)
 *
 * Pre-resolves `window.__PAE_SSR_BOOTSTRAP__` asynchronously inside `src/routes/pages.mjs`
 * BEFORE invoking synchronous HTML renderers (`renderSharedDocumentHead` remains 100% sync).
 * Slice projectors & O(N) budget fitters live in `./ssr-bootstrap-slices.mjs`.
 */

import { isFatalPgSqlError } from '../db/retry.mjs';
import { requestContextStorage, redactSecrets } from '../http/security-and-response.mjs';
import { discoverCountsCache } from '../lib/cache-registry.mjs';
import { getSqlInstanceTag } from '../lib/sql-guards.mjs';
import { liveMasterPinPredicateSql } from '../lib/live-pin-sql.mjs';
import { parseStrictPositiveInt } from '../lib/validators.mjs';
import { buildNewbornNotDismissedPinSql } from '../modules/workspaces/campaign-dismissals-sql.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  resolveActiveWorkspaceId,
  listWorkspaces
} from '../modules/workspaces/context.mjs';
import { listFolderSelectors, getFolder } from '../modules/keywords/folders-read.mjs';
import { getCachedWorkspaceSettingsBootstrap } from './workspaces-settings-payload.mjs';
import { isAuthenticatedRequest } from './route-helpers.mjs';
import {
  DEFAULT_INLINE_CAP_BYTES,
  DISCOVER_INLINE_CAP_BYTES,
  measureBootstrapBytes,
  projectCompactWorkspaces,
  projectSettingsSlice,
  projectFoldersSlice,
  pickMinimalFolderSeed,
  fitWorkspacesSliceToBudget,
  fitFoldersSliceToBudget
} from './ssr-bootstrap-slices.mjs';

const ROUTE_SLICE_POLICY = Object.freeze({
  radar: { settings: false, discoverCatalogs: false, discoverCounts: false, includeFullRules: false, folders: false, capBytes: DEFAULT_INLINE_CAP_BYTES },
  discover: { settings: true, discoverCatalogs: true, discoverCounts: true, includeFullRules: true, folders: true, capBytes: DISCOVER_INLINE_CAP_BYTES },
  campaign_discover: { settings: true, discoverCatalogs: true, discoverCounts: true, includeFullRules: true, folders: true, capBytes: DISCOVER_INLINE_CAP_BYTES },
  watchlist: { settings: true, discoverCatalogs: false, discoverCounts: false, includeFullRules: false, folders: false, capBytes: DEFAULT_INLINE_CAP_BYTES },
  settings: { settings: true, discoverCatalogs: false, discoverCounts: false, includeFullRules: true, folders: false, capBytes: DEFAULT_INLINE_CAP_BYTES },
  campaign_settings: { settings: true, discoverCatalogs: false, discoverCounts: false, includeFullRules: true, folders: false, capBytes: DEFAULT_INLINE_CAP_BYTES },
  creators: { settings: false, discoverCatalogs: false, discoverCounts: false, includeFullRules: false, folders: true, capBytes: DEFAULT_INLINE_CAP_BYTES },
  pin_detail: { settings: false, discoverCatalogs: false, discoverCounts: false, includeFullRules: false, folders: true, capBytes: DEFAULT_INLINE_CAP_BYTES },
  campaigns_hub: { settings: false, discoverCatalogs: false, discoverCounts: false, includeFullRules: false, folders: false, capBytes: DEFAULT_INLINE_CAP_BYTES },
  campaign_detail: { settings: true, discoverCatalogs: false, discoverCounts: false, includeFullRules: false, folders: true, capBytes: DEFAULT_INLINE_CAP_BYTES },
  campaign_keywords: { settings: true, discoverCatalogs: false, discoverCounts: false, includeFullRules: false, folders: true, capBytes: DEFAULT_INLINE_CAP_BYTES },
  keywords: { settings: true, discoverCatalogs: false, discoverCounts: false, includeFullRules: false, folders: true, capBytes: DEFAULT_INLINE_CAP_BYTES },
  domains: { settings: false, discoverCatalogs: false, discoverCounts: false, includeFullRules: false, folders: true, capBytes: DEFAULT_INLINE_CAP_BYTES }
});

const safeResolve = async (label, fn) => {
  try {
    return await fn();
  } catch (err) {
    const tag = isFatalPgSqlError(err) ? 'fatal_pg' : 'degraded';
    console.warn(`[ssr-bootstrap] ${label} failed (${tag}):`, redactSecrets(err?.message || String(err)));
    return null;
  }
};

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

const VALID_PRELOAD_API_URL_RE = /^\/api\/[a-z0-9/_?&=%+.-]+$/i;
const VALID_HUB_SORTS = new Set(['updated_at', 'unique_pins_count', 'domain_count', 'taxonomy_terms_count', 'keyword_count', 'name']);
const CROSSOVER_SCOPE_MAP = Object.freeze({
  all: 'all', newborn: 'newborn_only', newborn_only: 'newborn_only',
  related: 'related_only', related_only: 'related_only',
  active: 'active_only', active_only: 'active_only',
  vault: 'vault_only', vault_only: 'vault_only'
});
const LEGACY_SAVES_MAP = Object.freeze({
  ge_500: '500', ge_1k: '1000', ge_5k: '5000', ge_10k: '10000',
  ge_50k: '50000', ge_100k: '100000', ge_500k: '500000'
});
const LEGACY_VEL_MAP = Object.freeze({
  vel_5: '5', ge_5: '5', vel_20: '20', ge_20: '20',
  vel_50: '50', ge_50: '50', vel_100: '100', ge_100: '100'
});

function resolveSsrPreloadUrl({ routeKind, pathOnly, searchParams, activeFolderId, activeFolderRaw, settingsSlice, foldersSlice }) {
  const qs = (base, params) => {
    const s = params.toString();
    const out = s ? `${base}?${s}` : base;
    return VALID_PRELOAD_API_URL_RE.test(out) ? out : null;
  };
  if (routeKind === 'campaigns_hub') {
    const rawSort = String(searchParams.get('sort') || '').trim().toLowerCase();
    const sort = VALID_HUB_SORTS.has(rawSort) ? rawSort : 'updated_at';
    const rawDir = String(searchParams.get('sort_dir') || searchParams.get('dir') || '').trim().toLowerCase();
    const sortDir = (rawDir === 'asc' || rawDir === 'desc') ? rawDir : 'desc';
    const limN = Number.parseInt(String(searchParams.get('limit') || ''), 10);
    const limit = [10, 25, 50].includes(limN) ? limN : 50;
    const pgN = Number.parseInt(String(searchParams.get('page') || ''), 10);
    const page = Number.isInteger(pgN) && pgN >= 1 ? pgN : 1;
    const parts = [
      `sort=${encodeURIComponent(sort)}`,
      `sort_dir=${encodeURIComponent(sortDir)}`,
      `limit=${encodeURIComponent(String(limit))}`,
      `page=${encodeURIComponent(String(page))}`
    ];
    const qVal = (searchParams.get('search') || searchParams.get('q') || '').trim();
    if (qVal) parts.push(`q=${encodeURIComponent(qVal)}`);
    const out = `/api/folders?${parts.join('&')}`;
    return VALID_PRELOAD_API_URL_RE.test(out) ? out : null;
  }
  if (routeKind === 'campaign_detail' && activeFolderId) {
    const segs = pathOnly.split('/').filter(Boolean);
    const sub = (segs[2] || '').toLowerCase();
    const fidEnc = encodeURIComponent(String(activeFolderId));
    if (sub === 'promoted-ads' || sub === 'promoted') {
      return qs(`/api/folders/${fidEnc}/promoted-ads`, new URLSearchParams({ page: '1', page_size: '10', sort: 'seen' }));
    }
    if (sub === 'taxonomy') {
      const tRaw = String(searchParams.get('tab') || '').trim().toLowerCase();
      const tab = (tRaw === 'tree' || tRaw === 'top') ? tRaw : 'pairs';
      const pMode = tRaw === 'triplets' ? 'triplets' : 'pairs';
      const sp = new URLSearchParams({ surface: 'all', tab, pairs_mode: pMode, tab_page: '1', tab_limit: '25' });
      if (tab === 'pairs') sp.set('tab_sort', 'velocity');
      return qs(`/api/folders/${fidEnc}/taxonomy`, sp);
    }
    const scopeKey = String(searchParams.get('scope') || '').trim().toLowerCase();
    const scope = CROSSOVER_SCOPE_MAP[scopeKey] || 'all';
    return qs(`/api/folders/${fidEnc}/crossover`, new URLSearchParams({
      page: '1', page_size: '10', window: '24h', scope, sort: 'velocity_desc'
    }));
  }
  if (routeKind === 'domains') {
    const domMatch = pathOnly.match(/^(?:\/(?:folders|campaigns)\/[^/]+)?\/(?:keywords\/)?domains\/([^/?#]+)/i);
    if (domMatch && domMatch[1]) {
      let decoded = domMatch[1];
      try { decoded = decodeURIComponent(domMatch[1]); } catch (_) {}
      const cleanDom = decoded.trim().toLowerCase().replace(/^www\./, '').replace(/\.+$/, '');
      if (!cleanDom || cleanDom === 'uploaded by user' || cleanDom === 'uploaded-by-user' || cleanDom === 'organic') return null;
      const folderPart = activeFolderId ? `&folder_id=${encodeURIComponent(String(activeFolderId))}` : '';
      const raw = `/api/domains/dossier?domain=${encodeURIComponent(cleanDom)}${folderPart}`;
      return VALID_PRELOAD_API_URL_RE.test(raw) ? raw : null;
    }
    const sp = new URLSearchParams({ page: '1', limit: '10', sort: 'visibility', pillar: 'all' });
    const qParam = (searchParams.get('search') || searchParams.get('q') || searchParams.get('domain') || '').trim();
    if (qParam) sp.set('search', qParam);
    const typeParam = (searchParams.get('type') || searchParams.get('domain_type') || '').trim().toLowerCase();
    if (typeParam === 'external' || typeParam === 'linkless') sp.set('domain_type', typeParam);
    if (activeFolderId) sp.set('folder_id', String(activeFolderId));
    const rawMinSaves = (searchParams.get('min_saves') || '').trim();
    const rawSaves = (searchParams.get('saves_filter') || '').trim().toLowerCase();
    const minSaves = /^\d+(?:\.\d+)?$/.test(rawMinSaves) ? rawMinSaves : (LEGACY_SAVES_MAP[rawSaves] || '');
    if (minSaves) sp.set('min_saves', String(Number(minSaves)));
    const rawMinVel = (searchParams.get('min_velocity') || searchParams.get('min_daily_velocity') || '').trim();
    const rawVel = (searchParams.get('velocity_filter') || searchParams.get('daily_velocity') || searchParams.get('daily_velocity_filter') || '').trim().toLowerCase();
    const minVel = /^\d+(?:\.\d+)?$/.test(rawMinVel) ? rawMinVel : (LEGACY_VEL_MAP[rawVel] || LEGACY_VEL_MAP[rawSaves] || '');
    if (minVel) sp.set('min_velocity', String(Number(minVel)));
    sp.set('logic_mode', 'and');
    return qs('/api/domains', sp);
  }
  if (routeKind === 'keywords' || routeKind === 'campaign_keywords') {
    if (routeKind === 'keywords' && /^\/keywords\/[^/?#]+/i.test(pathOnly)) return null;
    const sp = new URLSearchParams({ limit: '10', offset: '0', fields: 'slim' });
    const hasCompleteFolders = Boolean(foldersSlice && !foldersSlice.partial && Array.isArray(foldersSlice.folders) && foldersSlice.folders.length > 0);
    const folderAllowed = routeKind === 'campaign_keywords'
      || !hasCompleteFolders
      || foldersSlice.folders.some((f) => Number(f?.id) === Number(activeFolderId));
    if (activeFolderId && folderAllowed) sp.set('folder_id', String(activeFolderId));
    const qSearch = (searchParams.get('search') || '').trim();
    if (qSearch) sp.set('q', qSearch);
    sp.set('sort', 'total_pins');
    return qs('/api/keywords', sp);
  }
  if (routeKind === 'campaign_discover' || routeKind === 'discover') {
    const segs = pathOnly.split('/').filter(Boolean);
    const sub = routeKind === 'discover' ? (segs[1] || '').toLowerCase() : '';
    const qSearch = (searchParams.get('search') || '').trim();
    const isResultsView = routeKind === 'campaign_discover'
      || sub === 'results' || sub === 'candidates' || sub === 'hunt'
      || (!sub && Boolean(qSearch));
    if (!isResultsView) return null;
    const rawAge = activeFolderRaw?.max_pin_age_days ?? activeFolderRaw?.pin_graph_rules?.max_pin_age_days ?? settingsSlice?.settings?.max_pin_age_days ?? 30;
    const maxAgeDays = Number.isFinite(Number(rawAge)) && Number(rawAge) > 0 ? Math.round(Number(rawAge)) : 30;
    const sp = new URLSearchParams({ limit: '10', offset: '0', sort: 'repins' });
    if (activeFolderId) sp.set('folder_id', String(activeFolderId));
    sp.set('max_age_days', String(maxAgeDays));
    if (qSearch) sp.set('search', qSearch);
    return qs('/api/newborn/candidates', sp);
  }
  return null;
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
            AND ${buildNewbornNotDismissedPinSql(sql, { workspaceId: wid, folderId: activeFolderId, wnpAlias: 'wnp' })};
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
  }, { ttlMs: 60_000, staleMs: 180_000 });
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
  if (store) {
    store.ssrBootstrap = null;
    store.ssrPreloadUrl = null;
  }
  if (!isAuthenticatedRequest(request)) return null;

  const rawUrl = String(request?.url || '/');
  const qIdx = rawUrl.indexOf('?');
  const pathOnly = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
  if (pathOnly.toLowerCase() === '/login') return null;

  const policy = ROUTE_SLICE_POLICY[routeKind] || ROUTE_SLICE_POLICY.radar;
  const searchParams = new URLSearchParams(qIdx === -1 ? '' : rawUrl.slice(qIdx + 1));
  const activeFolderId = resolveActiveFolderId(request, searchParams);
  const hasSql = Boolean(sql && typeof sql === 'function');

  let activeWid = DEFAULT_WORKSPACE_ID;
  if (hasSql) {
    try {
      activeWid = await resolveActiveWorkspaceId(sql, request, searchParams);
    } catch (err) {
      const tag = isFatalPgSqlError(err) ? 'fatal_pg' : 'degraded';
      console.warn(`[ssr-bootstrap] resolveActiveWorkspaceId failed (${tag}):`, redactSecrets(err?.message || String(err)));
      activeWid = DEFAULT_WORKSPACE_ID;
    }
  }
  if (!Number.isInteger(activeWid) || activeWid <= 0) activeWid = DEFAULT_WORKSPACE_ID;
  if (store) store.workspaceId = activeWid;

  const [workspacesRaw, settingsRaw, foldersRaw, activeFolderRaw, discoverCountsRaw] = await Promise.all([
    safeResolve('listWorkspaces', () => listWorkspaces(hasSql ? sql : null)),
    policy.settings ? safeResolve('workspaceSettings', () => getCachedWorkspaceSettingsBootstrap(hasSql ? sql : null, activeWid, { env })) : Promise.resolve(null),
    policy.folders && hasSql ? safeResolve('listFolderSelectors', () => listFolderSelectorsFn(sql, { workspaceId: activeWid })) : Promise.resolve(null),
    policy.folders && hasSql && activeFolderId ? safeResolve('getFolder', async () => {
      const detail = await getFolderFn(sql, activeFolderId, { workspaceId: activeWid });
      if (!detail || typeof detail !== 'object') return detail;
      const { items: _dropItems, ...leanDetail } = detail;
      return leanDetail;
    }) : Promise.resolve(null),
    policy.discoverCounts && hasSql ? safeResolve('queryDiscoverCounts', () => queryDiscoverCounts(sql, activeWid, activeFolderId)) : Promise.resolve(null)
  ]);

  const wsSlice = projectCompactWorkspaces(workspacesRaw, activeWid);
  const discoverSlice = policy.discoverCounts && discoverCountsRaw ? discoverCountsRaw : null;
  const settingsSlice = policy.settings && settingsRaw
    ? projectSettingsSlice(settingsRaw, {
        includeDiscoverCatalogs: policy.discoverCatalogs,
        includeFullRules: Boolean(policy.includeFullRules)
      })
    : null;
  const includeTaxonomySeed = Boolean(routeKind === 'campaign_detail' && /^\/campaigns\/\d+\/taxonomy(?:\/|$)/i.test(pathOnly));
  const foldersSlice = policy.folders && (foldersRaw || activeFolderRaw)
    ? projectFoldersSlice(Array.isArray(foldersRaw) ? foldersRaw : [], activeFolderRaw, activeFolderId, { includeTaxonomySeed })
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

  if (store) {
    store.ssrPreloadUrl = resolveSsrPreloadUrl({
      routeKind,
      pathOnly,
      searchParams,
      activeFolderId,
      activeFolderRaw,
      settingsSlice,
      foldersSlice: payload.slices.folders || foldersSlice
    });
  }
  if (Object.keys(payload.slices).length === 0) return null;
  if (store) store.ssrBootstrap = payload;
  return payload;
}
