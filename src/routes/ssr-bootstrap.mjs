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
import { campaignNotDismissedPinSql } from '../modules/workspaces/campaign-scope-sql.mjs';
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
