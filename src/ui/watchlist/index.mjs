/**
 * src/ui/watchlist/index.mjs
 *
 * V6 Calm Slate High-Density 3-Tab Workspace Watchlist Studio (`/watchlist`).
 * Strictly 3 entity tabs (`Creators`, `Domains`, `Pins`), explicit dark/light canvas,
 * zero-DDL `#tags`, watched-domain bridge, and `< 120 KiB` 35-campaign SSR budget.
 */

import { renderAppSidebar } from '../app-sidebar.mjs';
import { renderSharedDocumentHead, compactHtmlFragment } from '../shared-head.mjs';
import { renderPageBootstrapScript, renderClientJsScriptTag } from '../client-assets.mjs';
import { renderSvgIcon } from '../shared/svg-icons.mjs';
import { renderWatchlistCreatorsTabHtml } from './watchlist-creators-tab.mjs';
import { renderWatchlistDomainsTabHtml, renderWatchlistPinsTabHtml } from './watchlist-domains-pins-tabs.mjs';
import { renderWatchlistModalsHtml } from './watchlist-modals.mjs';

const TAB_ALIAS_MAP = {
  creator: 'creator',
  creators: 'creator',
  domain: 'domain',
  domains: 'domain',
  pin: 'pin',
  pins: 'pin'
};

function renderWatchlistTabBtn(tabKey, svgName, label) {
  return `<button type="button" role="tab" :aria-selected="activeTab === '${tabKey}' ? 'true' : 'false'" @click="setActiveTab('${tabKey}')"
    class="px-3.5 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer flex items-center gap-1.5"
    :class="activeTab === '${tabKey}' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shadow-2xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">
    ${renderSvgIcon(svgName, { className: 'w-3.5 h-3.5' })}
    <span>${label}</span>
    <span class="pae-num text-[11px] opacity-80" x-text="'(' + (counts.${tabKey} || 0) + ')'">(0)</span>
  </button>`;
}

export function getWatchlistPageHtml(initialTab = 'creator') {
  const normalized = String(initialTab || '').trim().toLowerCase();
  const safeTab = TAB_ALIAS_MAP[normalized] || 'creator';
  const userPlusSvg = renderSvgIcon('user-plus', { className: 'w-3.5 h-3.5' });
  const globeSvg = renderSvgIcon('globe', { className: 'w-3.5 h-3.5' });

  return `<!DOCTYPE html>
<html lang="en">
<head>
${renderSharedDocumentHead({
  title: 'Watchlist — Pin Arbitrage Engine',
  referrerPolicy: 'no-referrer'
})}
</head>
<body class="bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-sans antialiased min-h-screen transition-colors duration-150" x-data="watchlistApp()" x-cloak>

${renderAppSidebar({
  activeNav: 'watchlist',
  refreshHandler: 'loadWatchlist(true)',
  refreshLoadingExpr: 'isLoading'
})}

  <main id="main-content" class="transition-all duration-300 ease-in-out md:ml-64 lg:ml-72 min-h-[calc(100vh-56px)]" :class="isSidebarCollapsed ? 'md:!ml-20' : 'md:ml-64 lg:ml-72'">

    <div class="max-w-[1440px] mx-auto px-4 sm:px-6 lg:px-8 py-6 space-y-5">

      <!-- Header & Primary Actions -->
      <div class="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
        <div>
          <h1 class="text-2xl font-bold tracking-tight pae-text">Workspace Watchlist</h1>
          <p class="text-sm pae-muted mt-1">
            Monitor workspace-isolated Creators, Domains, and Pins with instant zero-cookie metrics, domain bridging, and bulk actions.
          </p>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <button type="button" @click="showAddCreatorModal = true" class="pae-btn-pri px-3.5 py-2 shadow-xs">
            ${userPlusSvg}
            <span>+ Add Creator</span>
          </button>
          <button type="button" @click="showAddDomainModal = true" class="pae-btn px-3.5 py-2 font-semibold shadow-2xs">
            ${globeSvg}
            <span>+ Add Domain</span>
          </button>
        </div>
      </div>

      <!-- 3-Tab Entity Selector -->
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div class="inline-flex p-1 rounded-xl bg-white dark:bg-slate-900 border pae-border shadow-2xs" role="tablist" aria-label="Watchlist Categories">
          ${renderWatchlistTabBtn('creator', 'users', 'Creators')}
          ${renderWatchlistTabBtn('domain', 'globe', 'Domains')}
          ${renderWatchlistTabBtn('pin', 'bookmark', 'Pins')}
        </div>
      </div>

      <!-- Error Banner -->
      <template x-if="errorMessage">
        <div role="alert" class="px-4 py-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 border-l-4 border-l-slate-900 dark:border-l-slate-100 text-xs text-slate-800 dark:text-slate-200" x-text="errorMessage"></div>
      </template>

${compactHtmlFragment(renderWatchlistCreatorsTabHtml())}
${compactHtmlFragment(renderWatchlistDomainsTabHtml())}
${compactHtmlFragment(renderWatchlistPinsTabHtml())}

    </div>

${compactHtmlFragment(renderWatchlistModalsHtml())}
  </main>

${renderPageBootstrapScript({ initialTab: safeTab })}
${renderClientJsScriptTag('watchlist')}
</body>
</html>`;
}
