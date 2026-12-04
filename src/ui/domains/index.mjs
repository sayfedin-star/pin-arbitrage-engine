/**
 * Dedicated Domain Intelligence Studio Page Shell (`src/ui/domains/index.mjs`)
 */

import { renderAppSidebar } from '../app-sidebar.mjs';
import { renderCampaignWorkspaceHeader } from '../campaign-workspace-header.mjs';
import { getDomainsLeaderboardViewHtml } from './domains-leaderboard-view.mjs';
import { getDomainsStudioViewHtml } from './domains-studio-view.mjs';
import { getDomainsModalsHtml } from './domains-modals.mjs';
import { renderClientJsScriptTag, renderPageBootstrapScript } from '../client-assets.mjs';
import { renderSharedDocumentHead, compactHtmlFragment } from '../shared-head.mjs';

export function getDomainsPageHtml(initialDomain = '', folderId = '') {
  const rawDomain = String(initialDomain || '').trim();
  const rawLower = rawDomain.toLowerCase();
  const isOrganicVault = rawLower === 'uploaded by user' || rawLower === 'uploaded-by-user' || rawLower === 'organic';
  const safeInitialDomain = isOrganicVault
    ? 'uploaded by user'
    : rawDomain.replace(/[^a-zA-Z0-9.-]/g, '').toLowerCase();
  const hasInitialDomain = Boolean(safeInitialDomain);
  const rawFolderId = String(folderId || '').trim();
  const safeFolderId = rawFolderId.replace(/[^a-zA-Z0-9_-]/g, '');

  return `<!DOCTYPE html>
<html lang="en">
<head>
${renderSharedDocumentHead({
  title: 'Domains — Pin Arbitrage Engine',
  referrerPolicy: 'same-origin',
  tailwindScriptHtml: `  <script>
    tailwind.config = {
      darkMode: 'class',
      theme: {
        extend: {
          fontFamily: {
            sans: ['Geist', 'system-ui', '-apple-system', 'sans-serif'],
            mono: ['JetBrains Mono', 'monospace']
          }
        }
      }
    };
  </script>`
})}
</head>
<body x-cloak
      class="bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 min-h-screen antialiased flex flex-col font-sans transition-colors duration-150"
      x-data="domainsApp('${safeInitialDomain}'${safeFolderId ? `, '${safeFolderId}'` : ''})"
      @keydown.escape.window="if (isBlueprintModalOpen) closeBlueprintModal(); else if (isDossierOpen) closeDossier();">

  ${renderAppSidebar({ activeNav: safeFolderId ? 'campaigns' : 'domains', refreshHandler: 'refreshDomains()' })}

  <!-- Main Container (Offset for Unified Desktop Sidebar) -->
  <main id="main-content" class="flex-1 min-h-screen p-4 sm:p-6 lg:p-8 space-y-6 max-w-full overflow-x-hidden transition-all duration-300 ease-in-out"
        :class="isSidebarCollapsed ? 'md:!ml-20' : 'md:ml-64 lg:ml-72'">

    ${safeFolderId ? compactHtmlFragment(renderCampaignWorkspaceHeader({ activeRoom: 'domains', folderId: safeFolderId })) : ''}

    <template x-if="!scopedFolderId">
      <section class="p-4 sm:p-5 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xs flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div class="flex items-center gap-3.5">
          <div class="w-10 h-10 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 flex items-center justify-center shrink-0">
            <i data-lucide="globe" class="w-5 h-5" aria-hidden="true"></i>
          </div>
          <div>
            <h1 class="text-lg sm:text-xl font-bold tracking-tight text-slate-900 dark:text-slate-100">Domain Intelligence</h1>
            <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">SERP market share, WHOIS age, ad monetization, and pin-to-URL multipliers</p>
          </div>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <a href="/watchlist" class="px-3 py-1.5 rounded-lg text-xs font-medium bg-slate-50 hover:bg-slate-100 dark:bg-slate-950 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-800 transition inline-flex items-center gap-1.5">
            <i data-lucide="eye" class="w-3.5 h-3.5 text-slate-500 dark:text-slate-400" aria-hidden="true"></i>
            <span>Watchlist</span>
          </a>
          <a href="/discover" class="px-3 py-1.5 rounded-lg text-xs font-medium bg-slate-50 hover:bg-slate-100 dark:bg-slate-950 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-800 transition inline-flex items-center gap-1.5">
            <i data-lucide="compass" class="w-3.5 h-3.5 text-slate-500 dark:text-slate-400" aria-hidden="true"></i>
            <span>Discovery</span>
          </a>
          <a href="/campaigns" class="px-3 py-1.5 rounded-lg text-xs font-medium bg-slate-50 hover:bg-slate-100 dark:bg-slate-950 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-800 transition inline-flex items-center gap-1.5">
            <i data-lucide="folder-kanban" class="w-3.5 h-3.5 text-slate-500 dark:text-slate-400" aria-hidden="true"></i>
            <span>Campaigns</span>
          </a>
          <button type="button" @click="refreshDomains()" :disabled="refreshingRollup || loading"
                  class="px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-slate-900 hover:bg-slate-800 text-white dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white transition inline-flex items-center gap-1.5 disabled:opacity-50 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
            <i data-lucide="refresh-cw" class="w-3.5 h-3.5" :class="(refreshingRollup || loading) ? 'animate-spin' : ''" aria-hidden="true"></i>
            <span x-text="refreshingRollup ? 'Refreshing...' : 'Refresh'">Refresh</span>
          </button>
        </div>
      </section>
    </template>

    ${compactHtmlFragment(getDomainsLeaderboardViewHtml({ hasInitialDomain }))}

    ${compactHtmlFragment(getDomainsStudioViewHtml({ hasInitialDomain }))}

  </main>

  ${compactHtmlFragment(getDomainsModalsHtml())}

${renderPageBootstrapScript({ initialDomain: safeInitialDomain, folderId: safeFolderId })}
${renderClientJsScriptTag('domains')}
</body>
</html>`;
}
