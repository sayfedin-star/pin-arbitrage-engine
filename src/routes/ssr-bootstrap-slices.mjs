/**
 * SSR Bootstrap Slice Projectors & O(N) Byte-Budget Fitters
 * (`src/routes/ssr-bootstrap-slices.mjs`)
 *
 * Extracted from `src/routes/ssr-bootstrap.mjs` (`< 240 NL`, 0 SCCs) so both files remain
 * compact, strictly byte-bounded (`<= 3,584 B` standard / `<= 7,168 B` discover), and free
 * of `O(N^2)` JSON re-serialization on 15-35+ campaign / multi-workspace accounts.
 */

import { DEFAULT_WORKSPACE_ID, normalizeWorkspacePinGraphRules } from '../modules/workspaces/context.mjs';
import { serializeSafeJsonForInlineScript } from '../ui/client-assets.mjs';
import { isPlainObj } from './route-helpers.mjs';

export const DEFAULT_INLINE_CAP_BYTES = 3584; // 3.5 KiB strict ceiling for tight-budget pages
export const DISCOVER_INLINE_CAP_BYTES = 7168; // 7.0 KiB ceiling for /discover*
const SCRIPT_TAG_OVERHEAD_BYTES = Buffer.byteLength('\n  <script>window.__PAE_SSR_BOOTSTRAP__=;</script>', 'utf8');

const toIsoOrNull = (val) => (val instanceof Date ? val.toISOString() : (val ? String(val) : null));
const measureSerializedBytes = (val) => Buffer.byteLength(serializeSafeJsonForInlineScript(val), 'utf8');

export const measureBootstrapBytes = (payload) => SCRIPT_TAG_OVERHEAD_BYTES + measureSerializedBytes(payload);

export function projectCompactWorkspaces(rawList, activeWid) {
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

/**
 * Projects `workspace_settings` for inline SSR bootstrap.
 * `pin_graph_rules`, `cookie_status`, and `zone_a_guard` are strictly gated behind
 * `includeDiscoverCatalogs || includeFullRules` so tight campaign routes
 * (`campaign_detail`, `campaign_keywords`) remain comfortably within `3,584 B`.
 */
export function projectSettingsSlice(enriched, { includeDiscoverCatalogs = false, includeFullRules = false } = {}) {
  if (!enriched || typeof enriched !== 'object') return null;
  const src = isPlainObj(enriched.settings) ? enriched.settings : {};
  const scalarSettings = {
    workspace_id: Number(src.workspace_id || enriched.workspace_id || DEFAULT_WORKSPACE_ID),
    max_pin_age_days: Number(src.max_pin_age_days ?? 30),
    min_repin_count: Number(src.min_repin_count ?? 1500),
    default_serp_top_n: Number(src.default_serp_top_n ?? 25),
    auto_track_serp_creators: src.auto_track_serp_creators !== false,
    guest_only_discovery: Boolean(src.guest_only_discovery),
    default_newborn_cadence_days: Number(src.default_newborn_cadence_days ?? 10),
    taxonomy_refresh_days: Number(src.taxonomy_refresh_days ?? 7),
    taxonomy_scope_include_related: src.taxonomy_scope_include_related !== false,
    watchlist_daily_metrics_enabled: src.watchlist_daily_metrics_enabled !== false,
    watchlist_full_sweep_enabled: src.watchlist_full_sweep_enabled !== false,
    watchlist_sweep_interval_days: Number(src.watchlist_sweep_interval_days ?? 7),
    watchlist_pins_auto_related_enabled: Boolean(src.watchlist_pins_auto_related_enabled),
    auth_max_concurrent_shards_per_cookie: Number(src.auth_max_concurrent_shards_per_cookie ?? 4),
    retention_enabled: Boolean(src.retention_enabled === true),
    retention_days: Number(src.retention_days ?? 95),
    capture_promoted_ads: Boolean(src.capture_promoted_ads === true)
  };
  if (includeDiscoverCatalogs || includeFullRules) {
    if (isPlainObj(src.pin_graph_rules)) {
      scalarSettings.pin_graph_rules = normalizeWorkspacePinGraphRules(src.pin_graph_rules);
    }
  }

  const slice = {
    success: true,
    workspace_id: Number(enriched.workspace_id || DEFAULT_WORKSPACE_ID),
    settings: scalarSettings
  };
  if (includeDiscoverCatalogs || includeFullRules) {
    if (enriched.cookie_status) {
      const cs = enriched.cookie_status;
      slice.cookie_status = {
        has_cookie: Boolean(cs.has_cookie),
        is_configured: Boolean(cs.is_configured ?? cs.has_cookie),
        guest_only_discovery: Boolean(cs.guest_only_discovery),
        ...(cs.misconfigured ? { misconfigured: true, status: 'misconfigured', error_code: String(cs.error_code || 'SECRET_DECRYPT_FAILED') } : {}),
        preview: cs.has_cookie && !cs.misconfigured ? '[CONFIGURED]' : '',
        zone_routing_mode: String(cs.zone_routing_mode || 'guest_zero_cookie_fallback'),
        cookie_health: String(cs.cookie_health || 'missing'),
        cookie_checked_at: cs.cookie_checked_at || null,
        cookie_last_error: cs.cookie_last_error || null,
        pool_size: Number(cs.pool_size ?? 0),
        enabled_count: Number(cs.enabled_count ?? 0),
        healthy_count: Number(cs.healthy_count ?? 0),
        cooling_count: Number(cs.cooling_count ?? 0),
        expired_count: Number(cs.expired_count ?? 0)
      };
    }
    if (isPlainObj(enriched.zone_a_guard)) {
      const zg = enriched.zone_a_guard;
      slice.zone_a_guard = {
        daily_requests: Number(zg.daily_requests || 0),
        daily_date: zg.daily_date || null,
        cooldown_until: zg.cooldown_until || null,
        is_cooling_down: Boolean(zg.is_cooling_down),
        parallel_mode: Boolean(zg.parallel_mode),
        pool_size: Number(zg.pool_size || 0),
        healthy_count: Number(zg.healthy_count || 0),
        cooling_count: Number(zg.cooling_count || 0),
        expired_count: Number(zg.expired_count || 0)
      };
    }
  }
  return slice;
}

function attachActiveFolderCounts(entry, detail, { includeTaxonomySeed = false } = {}) {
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
  const rawMaxAge = detail.max_pin_age_days ?? detail.pin_graph_rules?.max_pin_age_days;
  const parsedMaxAge = rawMaxAge != null && rawMaxAge !== '' ? Number(rawMaxAge) : NaN;
  const maxPinAgeDays = Number.isFinite(parsedMaxAge) && parsedMaxAge > 0 ? Math.round(parsedMaxAge) : null;
  return {
    ...entry,
    keyword_count: keywordCount,
    creator_count: discoveredCreators,
    pin_graph_seeds_count: pinGraphSeedsCount,
    ...(maxPinAgeDays !== null ? { max_pin_age_days: maxPinAgeDays } : {}),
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
    ...(detail.created_at ? { created_at: toIsoOrNull(detail.created_at) } : {}),
    ...(includeTaxonomySeed ? buildActiveFolderTaxonomySeed(detail) : {})
  };
}

/**
 * Route-scoped sparse `taxonomy_seed` (ONLY on `/campaigns/:id/taxonomy`) so the Taxonomy Studio header paints
 * instantly; `header_counts` stays strictly its canonical 9 keys. Returns `{}` when no valid seed key exists.
 */
function buildActiveFolderTaxonomySeed(detail) {
  const seed = {};
  const activePins = detail.active_pins_count != null ? Number(detail.active_pins_count) : NaN;
  const vaultPins = detail.vault_pins_count != null ? Number(detail.vault_pins_count) : NaN;
  const rawMapped = detail.metadata?.taxonomy_sync_summary?.mapped;
  const mapped = rawMapped !== null && rawMapped !== undefined && rawMapped !== '' ? Number(rawMapped) : NaN;
  const lastSynced = typeof detail.taxonomy_last_synced_at === 'string' ? detail.taxonomy_last_synced_at.trim() : '';
  // Explicit per-campaign cadence only (null = inherits workspace default -> omitted), matching ui-studio `campTaxCadenceMode`.
  const refreshDays = detail.taxonomy_refresh_days ?? null;
  const includeRelated = detail.effective_taxonomy_scope_include_related ?? detail.taxonomy_scope_include_related;
  if (Number.isFinite(activePins)) seed.active_pins = activePins;
  if (Number.isFinite(vaultPins)) seed.vault_pins = vaultPins;
  if (Number.isInteger(mapped) && mapped >= 0) seed.mapped = mapped;
  if (lastSynced) seed.last_synced_at = lastSynced;
  if (refreshDays !== null && refreshDays !== undefined) seed.refresh_days = refreshDays;
  if (typeof includeRelated === 'boolean') seed.include_related = includeRelated;
  return Object.keys(seed).length > 0 ? { taxonomy_seed: seed } : {};
}

export function projectFoldersSlice(rawSelectors, activeFolderDetail = null, activeFolderId = null, { includeTaxonomySeed = false } = {}) {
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
      entry = attachActiveFolderCounts(entry, activeFolderDetail, { includeTaxonomySeed });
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
    }, activeFolderDetail, { includeTaxonomySeed }));
  }
  return { success: true, folders };
}

export function pickMinimalFolderSeed(foldersSlice, activeFolderId) {
  const list = Array.isArray(foldersSlice?.folders) ? foldersSlice.folders : [];
  if (list.length === 0) return null;
  const active = activeFolderId ? list.find((f) => Number(f?.id) === Number(activeFolderId)) : null;
  const primary = active || list[0];
  return list.length > 1
    ? { success: true, partial: true, total_folders: list.length, folders: [primary] }
    : { success: true, folders: [primary] };
}

function fitOrderedItemsToBudget(ordered, baseBytes, capBytes) {
  const fitted = [];
  let usedBytes = baseBytes;
  for (const item of ordered) {
    const itemBytes = measureSerializedBytes(item) + (fitted.length > 0 ? 1 : 0);
    if (usedBytes + itemBytes <= capBytes) {
      fitted.push(item);
      usedBytes += itemBytes;
    } else {
      break;
    }
  }
  return fitted;
}

export function fitWorkspacesSliceToBudget(payload, wsSlice, capBytes, reserveSlices) {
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
  const emptyPartial = {
    success: true,
    active_workspace_id: wsSlice.active_workspace_id,
    partial: true,
    total_workspaces: all.length,
    workspaces: []
  };
  const fitted = fitOrderedItemsToBudget(ordered, measureBootstrapBytes(withReserved(emptyPartial)), capBytes);
  if (fitted.length === 0) {
    const bareCandidate = {
      v: 1,
      workspace_id: payload.workspace_id,
      slices: { ...payload.slices, workspaces: { ...emptyPartial, workspaces: [ordered[0]] } }
    };
    if (measureBootstrapBytes(bareCandidate) <= capBytes) fitted.push(ordered[0]);
  }
  if (fitted.length === 0) return false;
  payload.slices.workspaces = fitted.length < all.length
    ? { ...emptyPartial, workspaces: fitted }
    : wsSlice;
  return true;
}

export function fitFoldersSliceToBudget(payload, foldersSlice, activeFolderId, capBytes) {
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
  const emptyPartial = { success: true, partial: true, total_folders: all.length, folders: [] };
  const fitted = fitOrderedItemsToBudget(ordered, measureBootstrapBytes(makeCandidate(emptyPartial)), capBytes);
  if (fitted.length === 0) return false;
  payload.slices.folders = fitted.length < all.length
    ? { ...emptyPartial, folders: fitted }
    : { success: true, folders: fitted };
  return true;
}
