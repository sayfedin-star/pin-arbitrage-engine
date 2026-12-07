/**
 * Dedicated Campaign Folders, Newborn Inbox & Crossover Studio UI (src/ui/folders/index.mjs)
 */

import { renderAppSidebar } from '../app-sidebar.mjs';
import { getFoldersStudioViewHtml } from './folders-studio-view.mjs';
import { getFoldersHubViewHtml } from './folders-hub-view.mjs';
import { getFoldersModalsHtml } from './folders-modals.mjs';
import { renderClientJsScriptTag, renderPageBootstrapScript } from '../client-assets.mjs';
import { renderSharedDocumentHead, compactHtmlFragment } from '../shared-head.mjs';

export function getCampaignFoldersPageHtml(folderId = '', initialRoom = '') {
  const rawId = String(folderId || '').trim();
  const safeFolderId = rawId.replace(/[^a-zA-Z0-9_-]/g, '');
  const cleanRoom = String(initialRoom || '').trim().toLowerCase();
  const activeRoom = cleanRoom === 'settings'
    ? 'settings'
    : (cleanRoom === 'inbox'
      ? 'inbox'
      : ((cleanRoom === 'promoted' || cleanRoom === 'promoted-ads') ? 'promoted' : 'crossover'));

  const pageTitle = activeRoom === 'settings'
    ? 'Campaign Settings & Pruning | Pin Arbitrage Engine'
    : (activeRoom === 'inbox'
      ? 'Campaign Newborn Inbox | Pin Arbitrage Engine'
      : (activeRoom === 'promoted'
        ? 'Campaign Promoted Ads | Pin Arbitrage Engine'
        : 'Campaigns & Crossover Studio | Pin Arbitrage Engine'));

  const initRoomArg = activeRoom !== 'crossover' ? `, '${activeRoom}'` : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
${renderSharedDocumentHead({
  title: pageTitle,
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
<body x-cloak class="bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 min-h-screen antialiased flex flex-col font-sans transition-colors duration-150" x-data="foldersApp('${safeFolderId}'${initRoomArg})">

  ${renderAppSidebar({ activeNav: 'folders', refreshHandler: "activeFolderId ? (currentRoom === 'inbox' ? loadNewbornInbox(false) : (currentRoom === 'promoted' ? loadPromotedAds(true) : loadActiveFolder(true))) : loadFolders()" })}

  <!-- Main View (Offset for Unified Desktop Sidebar) -->
  <main id="main-content" class="flex-1 min-h-screen p-4 sm:p-6 lg:p-8 space-y-6 max-w-full overflow-x-hidden transition-all duration-300 ease-in-out" :class="isSidebarCollapsed ? 'md:!ml-20' : 'md:ml-64 lg:ml-72'">

    <template x-if="!activeFolderId">
      <section class="p-4 sm:p-5 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xs flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div class="flex items-center space-x-3.5">
          <div class="w-10 h-10 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 flex items-center justify-center shrink-0">
            <i data-lucide="folder-kanban" class="w-5 h-5"></i>
          </div>
          <div>
            <h2 class="text-lg sm:text-xl font-bold tracking-tight text-slate-900 dark:text-slate-100">Campaigns</h2>
            <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">Multi-keyword topic clusters, crossover intelligence, and discovery inboxes</p>
          </div>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <a href="/keywords" class="px-3 py-1.5 rounded-lg text-xs font-medium bg-white hover:bg-slate-50 dark:bg-slate-950 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-800 transition inline-flex items-center space-x-1.5">
            <i data-lucide="search" class="w-3.5 h-3.5 text-slate-400"></i>
            <span>Keywords</span>
          </a>
          <a href="/discover" class="px-3 py-1.5 rounded-lg text-xs font-medium bg-white hover:bg-slate-50 dark:bg-slate-950 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-800 transition inline-flex items-center space-x-1.5">
            <i data-lucide="compass" class="w-3.5 h-3.5 text-slate-400"></i>
            <span>Discovery</span>
          </a>
          <a href="/radar" class="px-3 py-1.5 rounded-lg text-xs font-medium bg-white hover:bg-slate-50 dark:bg-slate-950 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-800 transition inline-flex items-center space-x-1.5" title="24h Pulse Radar">
            <i data-lucide="activity" class="w-3.5 h-3.5 text-slate-400"></i>
            <span>Pulse Radar</span>
          </a>
          <button type="button" @click="openNewFolderModal = true" class="px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white transition inline-flex items-center space-x-1.5 cursor-pointer">
            <i data-lucide="plus" class="w-3.5 h-3.5"></i>
            <span>New Campaign</span>
          </button>
        </div>
      </section>
    </template>

    ${compactHtmlFragment(getFoldersStudioViewHtml({ activeRoom, safeFolderId }))}

    ${compactHtmlFragment(getFoldersHubViewHtml())}

  </main>

  ${compactHtmlFragment(getFoldersModalsHtml())}

${renderPageBootstrapScript({ folderId: safeFolderId, initialRoom: activeRoom })}
${renderClientJsScriptTag('folders')}
</body>
</html>`;
}
