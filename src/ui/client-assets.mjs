/**
 * Content-Hashed Static Client JS Asset Registry (src/ui/client-assets.mjs)
 *
 * Serves pure client studio scripts and the Command Palette runtime out of
 * immutable, SHA-256 ETag-cached `/assets/js/<name>.js?v=<sha12>` in-memory buffers
 * with pre-compressed Brotli & Gzip representations.
 */

import crypto from 'node:crypto';
import { precompressStaticBuffer } from '../http/compression.mjs';
import { getAppSidebarClientScriptCode } from './command-palette-client-app.mjs';
import { getTaxonomyStudioClientMembers } from './shared/taxonomy-studio-client.mjs';
import { getDashboardClientStateMembers } from './dashboard/dashboard-client-state.mjs';
import { getDashboardClientComputedMembers } from './dashboard/dashboard-client-computed.mjs';
import { getDashboardClientRouterMembers } from './dashboard/dashboard-client-router.mjs';
import { getDashboardClientWatchlistMembers } from './dashboard/dashboard-client-watchlist.mjs';
import { getDashboardClientCreatorsMembers } from './dashboard/dashboard-client-creators.mjs';
import { getDashboardClientPinsMembers } from './dashboard/dashboard-client-pins.mjs';
import { getDashboardClientUrlsBoardsMembers } from './dashboard/dashboard-client-boards.mjs';
import { getDashboardClientCrawlMembers } from './dashboard/dashboard-client-crawl.mjs';
import { getKeywordsClientStateMembers } from './keywords/keywords-client-state.mjs';
import { getKeywordsClientDashboardMembers } from './keywords/keywords-client-dashboard.mjs';
import { getKeywordsClientBulkMembers } from './keywords/keywords-client-bulk.mjs';
import { getKeywordsClientIntakeMembers } from './keywords/keywords-client-intake.mjs';
import { getKeywordsClientSerpMembers } from './keywords/keywords-client-serp.mjs';
import { getKeywordsClientIntelMembers } from './keywords/keywords-client-intel.mjs';
import { getKeywordsClientInspectorMembers } from './keywords/keywords-client-serp-filters.mjs';
import { getKeywordsClientStudioV6Members } from './keywords/keywords-client-studio-v6.mjs';
import { getKeywordsClientNewbornMembers } from './keywords/keywords-client-newborn.mjs';
import { getKeywordsClientUiHelpersMembers } from './keywords/keywords-client-ui-helpers.mjs';
import { getFoldersClientCoreMembers } from './folders/folders-client-core.mjs';
import { getFoldersClientHelperMembers } from './folders/folders-client-helpers.mjs';
import { getFoldersClientPinsMembers } from './folders/folders-client-pins.mjs';
import { getFoldersClientDismissMembers, getFoldersClientPromotedMembers } from './folders/folders-client-dismiss.mjs';
import { getFoldersClientSettingsMembers } from './folders/folders-client-settings.mjs';
import { getNewbornClientStateJs } from './newborn/newborn-client-state.mjs';
import { getNewbornClientTrendsJs } from './newborn/newborn-client-trends.mjs';
import { getNewbornClientTableHelpersJs } from './newborn/newborn-client-table-helpers.mjs';
import { getNewbornClientClusterJs } from './newborn/newborn-client-cluster.mjs';
import { getNewbornClientBasketJs } from './newborn/newborn-client-basket.mjs';
import { getNewbornClientHuntsJs } from './newborn/newborn-client-hunts.mjs';
import { getNewbornClientResultsJs } from './newborn/newborn-client-results.mjs';
import { getNewbornClientFormattersJs } from './newborn/newborn-client-formatters.mjs';
import { getDiscoverCatalogsClientJs } from './newborn/catalogs-client.mjs';
import { getDomainsClientStateMembers } from './domains/domains-client-state.mjs';
import { getDomainsClientLeaderboardMembers } from './domains/domains-client-leaderboard.mjs';
import { getDomainsClientEnrichmentMembers } from './domains/domains-client-enrichment.mjs';
import { getDomainsClientDossierMembers } from './domains/domains-client-dossier.mjs';
import { getDomainsClientDossierFilterMembers, getDomainsClientActionsMembers } from './domains/domains-client-dossier-filters.mjs';
import { getDomainsClientCreatorsMembers } from './domains/domains-client-creators.mjs';
import { getPinDetailsClientStateMembers } from './pin-details/client-state.mjs';
import { getPinDetailsClientTelemetryMembers } from './pin-details/client-telemetry.mjs';
import { getPinDetailsClientAttributionMembers } from './pin-details/client-attribution.mjs';
import { getPinDetailsClientLedgerMembers } from './pin-details/client-ledger.mjs';
import { getPinDetailsClientRankingsMembers } from './pin-details/client-rankings.mjs';
import { getPinDetailsClientActionsMembers } from './pin-details/client-actions.mjs';
import { getPinDetailsClientWatchlistDeleteMembers } from './pin-details/client-watchlist-delete.mjs';
import { getPinDetailsClientCampaignsMembers } from './pin-details/client-campaigns.mjs';
import { getPinDetailsClientRelatedMembers } from './pin-details/client-related.mjs';
import { getRadarClientAppScript } from './radar/radar-client-app.mjs';
import { getWatchlistClientAppJs } from './watchlist/watchlist-client-app.mjs';
import { getSettingsClientAppJs } from './settings/settings-client-app.mjs';

/**
 * Safely serializes arbitrary JSON for embedding inside an inline `<script>` block
 * without allowing `</script>`, HTML comments, or JS line-separator breakout.
 */
export function serializeSafeJsonForInlineScript(value) {
  return JSON.stringify(value ?? {})
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Emits a minimal inline JSON bootstrap script setting `window.__PAE_PAGE_DATA__`.
 */
export function renderPageBootstrapScript(data = {}) {
  const safeJson = serializeSafeJsonForInlineScript(data);
  return `  <script>window.__PAE_PAGE_DATA__ = ${safeJson};</script>`;
}

function buildDashboardClientAppScript() {
  return `    function dashboardApp(initialFolderId) {
      const _initFolderId = String(
        initialFolderId !== undefined && initialFolderId !== null && initialFolderId !== ''
          ? initialFolderId
          : ((typeof window !== 'undefined' && window.__PAE_PAGE_DATA__ && window.__PAE_PAGE_DATA__.folderId) || '')
      ).replace(/[^a-zA-Z0-9_-]/g, '').trim();

      const _safeDecode = (raw) => {
        try { return decodeURIComponent(String(raw || '')); } catch (_) { return String(raw || ''); }
      };

      return {
${getDashboardClientStateMembers()},

${getDashboardClientComputedMembers()},

${getDashboardClientRouterMembers()},

${getDashboardClientWatchlistMembers()},

${getDashboardClientCreatorsMembers()},

${getDashboardClientPinsMembers()},

${getDashboardClientUrlsBoardsMembers()},

${getDashboardClientCrawlMembers()}
      };
    }

    if (typeof window !== 'undefined') {
      window.dashboardApp = dashboardApp;
    }
`;
}

function buildKeywordsClientAppScript() {
  return `    function keywordStudio() {
      return {
${getKeywordsClientStateMembers()},

${getKeywordsClientDashboardMembers()},

${getKeywordsClientBulkMembers()},

${getKeywordsClientIntakeMembers()},

${getKeywordsClientSerpMembers()},

${getKeywordsClientIntelMembers()},

${getKeywordsClientInspectorMembers()},

${getKeywordsClientStudioV6Members()},

${getKeywordsClientNewbornMembers()},

${getTaxonomyStudioClientMembers({ context: 'keyword' })},

${getKeywordsClientUiHelpersMembers()}
      };
    }

    if (typeof window !== 'undefined') {
      window.keywordStudio = keywordStudio;
    }
`;
}

function buildFoldersClientAppScript() {
  return `    function foldersApp(activeFolderId, initialRoom = 'crossover') {
      const rawRoom = String(initialRoom || '').trim().toLowerCase();
      const normalizedRoom = rawRoom === 'settings'
        ? 'settings'
        : (rawRoom === 'taxonomy'
          ? 'taxonomy'
          : ((rawRoom === 'promoted' || rawRoom === 'promoted-ads') ? 'promoted' : 'crossover'));
      return {
${getFoldersClientCoreMembers()},

${getFoldersClientHelperMembers()},

${getFoldersClientPinsMembers()},

${getFoldersClientDismissMembers()},

${getTaxonomyStudioClientMembers({ context: 'campaign' })},

${getFoldersClientPromotedMembers()},

${getFoldersClientSettingsMembers()}
      };
    }

    if (typeof window !== 'undefined') {
      window.foldersApp = foldersApp;
    }
`;
}

function buildNewbornClientAppScript() {
  return `
    function newbornStudioApp(scopedFolderId = '', initialMode = 'trends') {
      const resolveTab = (raw, isScoped) => {
        const clean = String(raw || '').trim().toLowerCase();
        if (clean === 'trends') return 'trends';
        if (clean === 'cluster' || clean === 'clusters') return 'cluster';
        if (clean === 'results' || clean === 'candidates' || clean === 'hunt') return 'results';
        if (clean === 'history' || clean === 'runs') return 'history';
        return isScoped ? 'results' : 'trends';
      };

      return {
${getNewbornClientStateJs()}
${getNewbornClientTrendsJs()}
${getNewbornClientTableHelpersJs()}
${getNewbornClientClusterJs()}
${getNewbornClientBasketJs()}
${getNewbornClientHuntsJs()}
${getNewbornClientResultsJs()}
${getNewbornClientFormattersJs()}
      };
    }
`;
}

function buildDomainsClientAppScript() {
  return `    function domainsApp(initialDomain = '', scopedFolderId = '') {
      const _pageData = (typeof window !== 'undefined' && window.__PAE_PAGE_DATA__ && typeof window.__PAE_PAGE_DATA__ === 'object') ? window.__PAE_PAGE_DATA__ : {};
      const _initDomain = String(initialDomain || _pageData.initialDomain || '').trim();
      const _scopedFolderId = String(
        (scopedFolderId !== undefined && scopedFolderId !== null && scopedFolderId !== '')
          ? scopedFolderId
          : (_pageData.folderId ?? _pageData.scopedFolderId ?? '')
      ).trim();
      const _vfMixin = window.PAE.createVisualFeedMixin({ toastMethodName: 'showToast' });
      return {
${getDomainsClientStateMembers()},

${getDomainsClientLeaderboardMembers()},

${getDomainsClientEnrichmentMembers()},

${getDomainsClientDossierMembers()},

${getDomainsClientDossierFilterMembers()},

${getDomainsClientCreatorsMembers()},

${getDomainsClientActionsMembers()}
      };
    }

    if (typeof window !== 'undefined') {
      window.domainsApp = domainsApp;
    }
`;
}

function buildPinDetailsClientAppScript() {
  return `    function pinDetailApp(pinId) {
      const app = {
${getPinDetailsClientStateMembers()},

${getPinDetailsClientTelemetryMembers()},

${getPinDetailsClientAttributionMembers()},

${getPinDetailsClientLedgerMembers()},

${getPinDetailsClientRankingsMembers()},

${getPinDetailsClientActionsMembers()},

${getPinDetailsClientWatchlistDeleteMembers()},

${getPinDetailsClientCampaignsMembers()},

${getPinDetailsClientRelatedMembers()}
      };
      const origOpenFeed = app.openCreatorVisualFeed;
      if (typeof origOpenFeed === 'function') {
        app.openCreatorVisualFeed = async function(username, contextOrOpts) {
          const clean = typeof this.cleanHandle === 'function' ? this.cleanHandle(username || '') : String(username || '').replace(/^@+/, '').trim();
          if (clean && typeof this.isHandlePersonalAccount === 'function' && this.isHandlePersonalAccount(clean)) {
            if (typeof this.showToast === 'function') {
              this.showToast('@' + clean + ' is a Personal Account and is excluded from 50-pin preview.', 'warning');
            }
            return false;
          }
          return origOpenFeed.call(this, username, contextOrOpts);
        };
      }
      return app;
    }

    if (typeof window !== 'undefined') {
      window.pinDetailApp = pinDetailApp;
    }
`;
}

const ASSET_PROVIDERS = new Map([
  ['command-palette', () => getAppSidebarClientScriptCode()],
  ['dashboard', buildDashboardClientAppScript],
  ['keywords', buildKeywordsClientAppScript],
  ['folders', buildFoldersClientAppScript],
  ['catalogs', () => getDiscoverCatalogsClientJs()],
  ['newborn', buildNewbornClientAppScript],
  ['domains', buildDomainsClientAppScript],
  ['pin-details', buildPinDetailsClientAppScript],
  ['radar', () => getRadarClientAppScript()],
  ['watchlist', () => getWatchlistClientAppJs()],
  ['settings', () => getSettingsClientAppJs()]
]);

const assetCache = new Map();

const CLIENT_JS_ASSET_NAMES = Array.from(ASSET_PROVIDERS.keys());

/**
 * Lazily builds, validates (pure JS without `<script>` wrappers), hashes (SHA-256),
 * pre-compresses (br + gzip), and caches a named client JS asset.
 */
export function getClientJsAsset(name) {
  const cleanName = String(name || '').trim().toLowerCase();
  if (!ASSET_PROVIDERS.has(cleanName)) return null;

  if (assetCache.has(cleanName)) {
    return assetCache.get(cleanName);
  }

  const provider = ASSET_PROVIDERS.get(cleanName);
  const raw = String(provider() || '').trim();
  if (/<script\b/i.test(raw) || /<\/script>/i.test(raw)) {
    throw new Error(`[client-assets] Client JS asset "${cleanName}" must return pure JS without <script> HTML wrappers.`);
  }
  const code = `${raw}\n`;
  const buf = Buffer.from(code, 'utf8');
  const hash = crypto.createHash('sha256').update(buf).digest('hex');
  const etag = `W/"${hash}"`;
  const version = hash.slice(0, 12);
  const url = `/assets/js/${cleanName}.js?v=${version}`;

  precompressStaticBuffer(buf);

  const descriptor = {
    name: cleanName,
    code,
    buf,
    byteLength: buf.length,
    hash,
    etag,
    version,
    url
  };
  assetCache.set(cleanName, descriptor);
  return descriptor;
}

/**
 * Returns all registered client JS asset descriptors (materializing any unbuilt entries).
 */
export function listClientJsAssets() {
  return CLIENT_JS_ASSET_NAMES.map((name) => getClientJsAsset(name));
}

/**
 * Renders the external `<script src="/assets/js/<name>.js?v=<sha12>"></script>` tag.
 * Intentionally synchronous (non-deferred) so Alpine store factories are defined before
 * `<script defer src="...alpinejs...">` initializes.
 */
export function renderClientJsScriptTag(name) {
  const asset = getClientJsAsset(name);
  if (!asset) {
    throw new Error(`[client-assets] Unknown client JS asset: "${name}"`);
  }
  return `  <script src="${asset.url}"></script>`;
}

// Pre-warm all 11 client JS bundles + Brotli/Gzip buffers once at startup (zero cold-request stall)
listClientJsAssets();
