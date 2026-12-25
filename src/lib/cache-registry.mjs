/**
 * Unified Process-Local Workspace-Scoped Cache Registry
 * (`src/lib/cache-registry.mjs`)
 *
 * Pure Layer-1 leaf (imports ONLY `./ttl-cache.mjs`, `./cache-epochs.mjs`, `./cache-invalidation.mjs`, `./cache-invalidation-helpers.mjs`; 0 cycles).
 * Centrally registers and exports ALL process-local caches with strict workspace prefix
 * isolation (`ws:${wid}:`), monotonic per-(workspace, scope) epochs, and zero cross-workspace bleed.
 */

import { TtlSingleflightCache } from './ttl-cache.mjs';
import {
  CANONICAL_CACHE_SCOPES,
  bumpWorkspaceScopeEpoch,
  getCacheEpochSnapshot
} from './cache-epochs.mjs';
import { extractDomainCacheFolderId } from './cache-invalidation-helpers.mjs';
import {
  registerWorkspaceCache,
  getWorkspaceCacheRegistryStats,
  invalidateWorkspaceCaches,
  buildFolderCacheKey,
  invalidateWorkspaceSettingsBootstrapCache,
  invalidateFolderCache,
  invalidateGlobalPulseCache
} from './cache-invalidation.mjs';

export {
  CANONICAL_CACHE_SCOPES,
  bumpWorkspaceScopeEpoch,
  getCacheEpochSnapshot,
  registerWorkspaceCache,
  getWorkspaceCacheRegistryStats,
  invalidateWorkspaceCaches,
  buildFolderCacheKey,
  invalidateWorkspaceSettingsBootstrapCache,
  invalidateFolderCache,
  invalidateGlobalPulseCache
};

export const CROSSOVER_TTL_MS = 10 * 60 * 1000;
export const PULSE_MAX_PAYLOAD_BYTES = 900 * 1024; // 900 KB hard wire payload ceiling

const SCOPED_TAXONOMY_TTL_MS = 10 * 60 * 1000;
const SCOPED_TAXONOMY_STALE_MS = 30 * 60 * 1000;
const FOLDER_DETAIL_TTL_MS = 5 * 60 * 1000;
const FOLDER_DETAIL_STALE_MS = 15 * 60 * 1000;
const FOLDER_CREATORS_TTL_MS = 3 * 60 * 1000;
const FOLDER_CREATORS_STALE_MS = 9 * 60 * 1000;
const FOLDER_PROMOTED_ADS_TTL_MS = 5 * 60 * 1000;
const FOLDER_PROMOTED_ADS_STALE_MS = 15 * 60 * 1000;
const DOMAIN_INTELLIGENCE_TTL_MS = 5 * 60 * 1000;
const DOMAIN_INTELLIGENCE_STALE_MS = 15 * 60 * 1000;
const FOLDER_FORCE_REFRESH_COOLDOWN_MS = 15 * 1000;
const PULSE_MEMORY_TTL_MS = 120_000;
const PULSE_FORCE_REFRESH_COOLDOWN_MS = 15_000;
const MB = 1024 * 1024;

function makeFolderKeyScopeResolver(baseScopes, unnarrowedExtra = []) {
  return (key) => {
    const m = /^ws:\d+:folder:(\d+)(?::|$)/.exec(String(key || ''));
    if (m) return ['folders_ws', 'newborn_ws', `folder_f_${m[1]}`, ...baseScopes];
    return ['folders', 'folders_ws', 'newborn', 'newborn_ws', ...baseScopes, ...unnarrowedExtra];
  };
}

function resolveDomainIntelligenceKeyEpochScopes(key) {
  const fid = extractDomainCacheFolderId(key);
  if (fid) return ['domains_ws', `folder_f_${fid}`];
  return ['domains', 'domains_ws'];
}

function resolveScopedTaxonomyKeyEpochScopes(key) {
  const raw = String(key || '');
  const fm = /^ws:\d+:folder:(\d+)(?::|$)/.exec(raw);
  if (fm) return ['folders_ws', 'newborn_ws', `folder_f_${fm[1]}`, 'taxonomy_ws'];
  const km = /^ws:\d+:k(?:w|eyword):(\d+)(?::|$)/.exec(raw);
  if (km) return ['keywords_ws', `kw_k_${km[1]}`, 'taxonomy_ws'];
  return ['folders', 'folders_ws', 'newborn', 'newborn_ws', 'keywords', 'keywords_ws', 'taxonomy', 'taxonomy_ws'];
}

function resolveDiscoverCountsKeyEpochScopes(key) {
  const m = /^ws:\d+:discover-counts:(\d+)(?::|$)/.exec(String(key || ''));
  if (m && m[1] !== '0') {
    return ['newborn_ws', 'folders_ws', 'pins_ws', `folder_f_${m[1]}`];
  }
  return ['newborn', 'newborn_ws', 'folders', 'folders_ws', 'pins', 'pins_ws'];
}

function resolvePulseKeyEpochScopes(key) {
  const m = /^ws:\d+:pulse:([^:]+):/.exec(String(key || ''));
  if (m && m[1] !== 'all') {
    return ['pulse_ws', 'newborn_ws', 'domains_ws', `pulse_f_${m[1]}`];
  }
  return ['pulse', 'pulse_ws', 'newborn', 'domains', 'domains_ws', 'pulse_f_all'];
}

function resolvePinDossierKeyEpochScopes(key) {
  const m = /^ws:\d+:pin:([^:]+)(?::|$)/.exec(String(key || ''));
  if (m) return ['pins_ws', 'taxonomy_ws', 'watchlist_ws', 'domains_ws', 'creators'];
  return ['pins', 'pins_ws', 'taxonomy', 'taxonomy_ws', 'watchlist', 'watchlist_ws', 'domains', 'domains_ws', 'creators'];
}

const reg = (name, cfg, opts) => registerWorkspaceCache(name, new TtlSingleflightCache(cfg), opts);

export const crossoverCache = reg(
  'crossoverCache',
  { maxEntries: 50, maxBytes: 32 * MB, defaultTtlMs: CROSSOVER_TTL_MS },
  { scope: 'folders', epochScopes: ['folders', 'newborn', 'domains'], scopeResolver: makeFolderKeyScopeResolver(['domains_ws'], ['domains']), workspaceScoped: true, folderScoped: true }
);
export const crossoverSummaryCache = reg(
  'crossoverSummaryCache',
  { maxEntries: 150, maxBytes: 8 * MB, defaultTtlMs: CROSSOVER_TTL_MS },
  { scope: 'folders', epochScopes: ['folders', 'newborn', 'domains'], scopeResolver: makeFolderKeyScopeResolver(['domains_ws'], ['domains']), workspaceScoped: true, folderScoped: true }
);
export const scopedTaxonomyCache = reg(
  'scopedTaxonomyCache',
  { maxEntries: 120, maxBytes: 32 * MB, defaultTtlMs: SCOPED_TAXONOMY_TTL_MS, defaultStaleMs: SCOPED_TAXONOMY_STALE_MS },
  { scope: 'taxonomy', epochScopes: ['taxonomy', 'folders', 'keywords', 'newborn'], scopeResolver: resolveScopedTaxonomyKeyEpochScopes, workspaceScoped: true, folderScoped: true, keywordScoped: true }
);
export const scopedTaxonomyPinsCache = reg(
  'scopedTaxonomyPinsCache',
  { maxEntries: 240, maxBytes: 24 * MB, defaultTtlMs: SCOPED_TAXONOMY_TTL_MS, defaultStaleMs: SCOPED_TAXONOMY_STALE_MS },
  { scope: 'taxonomy', epochScopes: ['taxonomy', 'folders', 'keywords', 'newborn'], scopeResolver: resolveScopedTaxonomyKeyEpochScopes, workspaceScoped: true, folderScoped: true, keywordScoped: true }
);
export const leanTaxonomyDictCache = reg(
  'leanTaxonomyDictCache',
  { maxEntries: 80000, maxBytes: 48 * MB, defaultTtlMs: SCOPED_TAXONOMY_TTL_MS, defaultStaleMs: 20 * 60 * 1000 },
  { scope: 'taxonomy_dict', epochScopes: ['taxonomy_dict'], workspaceScoped: false }
);
export const discoverCountsCache = reg(
  'discoverCountsCache',
  { maxEntries: 150, maxBytes: 4 * MB, defaultTtlMs: 60 * 1000, defaultStaleMs: 180 * 1000 },
  { scope: 'newborn', epochScopes: ['newborn', 'folders', 'pins'], scopeResolver: resolveDiscoverCountsKeyEpochScopes, workspaceScoped: true, folderScoped: true }
);
export const folderForceRefreshCooldown = reg(
  'folderForceRefreshCooldown',
  { maxEntries: 200, maxBytes: 512 * 1024, defaultTtlMs: FOLDER_FORCE_REFRESH_COOLDOWN_MS },
  { scope: 'folders', scopeResolver: makeFolderKeyScopeResolver([]), workspaceScoped: true, folderScoped: true }
);
export const trendsCache = reg('trendsCache', { maxEntries: 300, maxBytes: 8 * MB, defaultTtlMs: 60 * 60 * 1000 }, { scope: 'trends', workspaceScoped: false });
export const relatedInterestsCache = reg('relatedInterestsCache', { maxEntries: 200, maxBytes: 6 * MB, defaultTtlMs: 2 * 60 * 60 * 1000 }, { scope: 'trends', workspaceScoped: false });
export const typeaheadCache = reg('typeaheadCache', { maxEntries: 500, maxBytes: 4 * MB, defaultTtlMs: 15 * 60 * 1000 }, { scope: 'typeahead', workspaceScoped: false });
export const pulseMemoryCache = reg(
  'pulseMemoryCache',
  { maxEntries: 25, maxBytes: 24 * MB, defaultTtlMs: PULSE_MEMORY_TTL_MS },
  { scope: 'pulse', epochScopes: ['pulse', 'newborn', 'domains'], scopeResolver: resolvePulseKeyEpochScopes, workspaceScoped: true, folderScoped: true }
);
export const pulseForceRefreshCooldown = reg(
  'pulseForceRefreshCooldown',
  { maxEntries: 200, maxBytes: 512 * 1024, defaultTtlMs: PULSE_FORCE_REFRESH_COOLDOWN_MS },
  { scope: 'pulse', epochScopes: ['pulse', 'newborn', 'domains'], scopeResolver: resolvePulseKeyEpochScopes, workspaceScoped: true, folderScoped: true }
);
export const pinDossierCache = reg(
  'pinDossierCache',
  { maxEntries: 250, maxBytes: 16 * MB, defaultTtlMs: 60 * 1000 },
  { scope: 'pins', epochScopes: ['pins', 'taxonomy', 'watchlist', 'domains', 'creators'], scopeResolver: resolvePinDossierKeyEpochScopes, workspaceScoped: true, pinScoped: true }
);
export const domainIntelligenceCache = reg(
  'domainIntelligenceCache',
  { maxEntries: 300, maxBytes: 24 * MB, defaultTtlMs: DOMAIN_INTELLIGENCE_TTL_MS, defaultStaleMs: DOMAIN_INTELLIGENCE_STALE_MS },
  { scope: 'domains', scopeResolver: resolveDomainIntelligenceKeyEpochScopes, workspaceScoped: true, folderScoped: true }
);
export const creatorIntelligenceCache = reg('creatorIntelligenceCache', { maxEntries: 200, maxBytes: 16 * MB, defaultTtlMs: 60 * 1000 }, { scope: 'creators', workspaceScoped: true, folderScoped: true });
export const folderCreatorsCache = reg(
  'folderCreatorsCache',
  { maxEntries: 250, maxBytes: 24 * MB, defaultTtlMs: FOLDER_CREATORS_TTL_MS, defaultStaleMs: FOLDER_CREATORS_STALE_MS },
  { scope: 'creators', epochScopes: ['creators', 'folders', 'watchlist', 'newborn', 'pins'], scopeResolver: makeFolderKeyScopeResolver(['creators_ws', 'watchlist_ws', 'pins_ws'], ['creators', 'watchlist', 'pins']), workspaceScoped: true, folderScoped: true }
);
export const folderPromotedAdsCache = reg(
  'folderPromotedAdsCache',
  { maxEntries: 250, maxBytes: 16 * MB, defaultTtlMs: FOLDER_PROMOTED_ADS_TTL_MS, defaultStaleMs: FOLDER_PROMOTED_ADS_STALE_MS },
  { scope: 'keywords', epochScopes: ['folders', 'keywords', 'domains', 'creators', 'pins'], scopeResolver: makeFolderKeyScopeResolver(['keywords_ws', 'domains_ws', 'creators_ws', 'pins_ws'], ['keywords', 'domains', 'creators', 'pins']), workspaceScoped: true, folderScoped: true }
);
export const searchAutocompleteCache = reg(
  'searchAutocompleteCache',
  { maxEntries: 250, maxBytes: 8 * MB, defaultTtlMs: 15 * 1000, defaultStaleMs: 45 * 1000 },
  { scope: 'search', epochScopes: ['search', 'creators', 'domains', 'keywords', 'folders', 'pins'], workspaceScoped: true }
);
export const workspacesListCache = reg('workspacesListCache', { maxEntries: 50, maxBytes: 2 * MB, defaultTtlMs: 30 * 1000 }, { scope: 'workspaces', workspaceScoped: false });
export const workspaceSettingsBootstrapCache = reg(
  'workspaceSettingsBootstrapCache',
  { maxEntries: 100, maxBytes: 8 * MB, defaultTtlMs: 15 * 1000 },
  { scope: 'workspace_settings', epochScopes: ['workspace_settings'], workspaceScoped: true }
);
export const foldersListCache = reg(
  'foldersListCache',
  { maxEntries: 200, maxBytes: 16 * MB, defaultTtlMs: 30 * 1000 },
  { scope: 'folders', epochScopes: ['folders', 'newborn', 'domains', 'keywords', 'creators', 'watchlist', 'pins', 'taxonomy'], workspaceScoped: true, folderScoped: false }
);
export const folderDetailCache = reg(
  'folderDetailCache',
  { maxEntries: 250, maxBytes: 24 * MB, defaultTtlMs: FOLDER_DETAIL_TTL_MS, defaultStaleMs: FOLDER_DETAIL_STALE_MS },
  { scope: 'folders', epochScopes: ['folders', 'newborn', 'domains', 'keywords', 'creators', 'watchlist', 'pins', 'taxonomy'], scopeResolver: makeFolderKeyScopeResolver(['domains_ws', 'keywords_ws', 'creators_ws', 'watchlist_ws', 'pins_ws', 'taxonomy_ws'], ['domains', 'creators', 'watchlist']), workspaceScoped: true, folderScoped: true }
);
export const keywordsScopeKpisCache = reg(
  'keywordsScopeKpisCache',
  { maxEntries: 300, maxBytes: 4 * MB, defaultTtlMs: 60 * 1000 },
  { scope: 'keywords', epochScopes: ['keywords', 'folders', 'pins'], workspaceScoped: true, folderScoped: true }
);
