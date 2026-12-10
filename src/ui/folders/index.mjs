/**
 * Dedicated Campaign Folders, Newborn Inbox & Crossover Studio UI (src/ui/folders/index.mjs)
 */

import { renderAppSidebar } from '../app-sidebar.mjs';
import { renderCampaignWorkspaceHeader } from '../campaign-workspace-header.mjs';
import { getFoldersCrossoverTableHtml } from './folders-crossover-table.mjs';
import { getFoldersInboxViewHtml } from './folders-inbox-view.mjs';
import { getFoldersPromotedViewHtml } from './folders-promoted-view.mjs';
import { getFoldersTaxonomyViewHtml } from './folders-taxonomy-view.mjs';
import { getFoldersSettingsViewHtml } from './folders-settings-view.mjs';
import { getFoldersModalsHtml } from './folders-modals.mjs';
import { renderClientJsScriptTag, renderPageBootstrapScript } from '../client-assets.mjs';
import { renderSharedDocumentHead, compactHtmlFragment } from '../shared-head.mjs';

const FOLDERS_STUDIO_CSS = [
  '.kw-s{background:#fff;border:1px solid #e2e8f0}.dark .kw-s{background:#0f172a;border-color:#1e293b}',
  '.kw-w{background:#f8fafc;border:1px solid #e2e8f0}.dark .kw-w{background:#020617;border-color:#1e293b}',
  '.kw-b{border-color:#e2e8f0}.dark .kw-b{border-color:#1e293b}',
  '.kw-d>:not([hidden])~:not([hidden]){border-color:#e2e8f0}.dark .kw-d>:not([hidden])~:not([hidden]){border-color:#1e293b}',
  '.kw-i{color:#0f172a}.dark .kw-i{color:#f1f5f9}',
  '.kw-t{color:#334155}.dark .kw-t{color:#cbd5e1}',
  '.kw-m{color:#64748b}.dark .kw-m{color:#94a3b8}',
  '.kw-n{font-family:"JetBrains Mono",ui-monospace,monospace;font-variant-numeric:tabular-nums}',
  '.kw-rf:focus-visible{outline:none;box-shadow:0 0 0 2px rgba(148,163,184,.55)}',
  '.kw-btn{background:#fff;border:1px solid #e2e8f0;color:#334155;cursor:pointer;transition:.15s}.kw-btn:hover{background:#f1f5f9;color:#0f172a}',
  '.dark .kw-btn{background:#0f172a;border-color:#1e293b;color:#cbd5e1}.dark .kw-btn:hover{background:#1e293b;color:#f1f5f9}',
  '.kw-pri{background:#0f172a;color:#fff;cursor:pointer;transition:.15s}.kw-pri:hover{background:#1e293b}',
  '.dark .kw-pri{background:#f1f5f9;color:#0f172a}.dark .kw-pri:hover{background:#fff}',
  '.kw-p{background:#f1f5f9;border:1px solid #e2e8f0;color:#475569}.dark .kw-p{background:#1e293b;border-color:#334155;color:#cbd5e1}'
].join('');

export function getCampaignFoldersPageHtml(folderId = '', initialRoom = '') {
  const rawId = String(folderId || '').trim();
  const safeFolderId = rawId.replace(/[^a-zA-Z0-9_-]/g, '');
  const cleanRoom = String(initialRoom || '').trim().toLowerCase();
  const activeRoom = cleanRoom === 'settings'
    ? 'settings'
    : (cleanRoom === 'inbox'
      ? 'inbox'
      : (cleanRoom === 'taxonomy'
        ? 'taxonomy'
        : ((cleanRoom === 'promoted' || cleanRoom === 'promoted-ads') ? 'promoted' : 'crossover')));

  const pageTitle = activeRoom === 'settings'
    ? 'Campaign Settings & Pruning | Pin Arbitrage Engine'
    : (activeRoom === 'inbox'
      ? 'Campaign Newborn Inbox | Pin Arbitrage Engine'
      : (activeRoom === 'taxonomy'
        ? 'Campaign Taxonomy & Intelligence | Pin Arbitrage Engine'
        : (activeRoom === 'promoted'
          ? 'Campaign Promoted Ads | Pin Arbitrage Engine'
          : 'Campaigns & Crossover Studio | Pin Arbitrage Engine')));

  const initRoomArg = activeRoom !== 'crossover' ? `, '${activeRoom}'` : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
${renderSharedDocumentHead({
  title: pageTitle,
  referrerPolicy: 'same-origin',
  extraStyleCss: FOLDERS_STUDIO_CSS
})}
</head>
<body x-cloak class="bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 min-h-screen antialiased flex flex-col font-sans transition-colors duration-150" x-data="foldersApp('${safeFolderId}'${initRoomArg})">

  ${renderAppSidebar({ activeNav: 'folders', refreshHandler: "activeFolderId ? (currentRoom === 'inbox' ? loadNewbornInbox(false) : (currentRoom === 'promoted' ? loadPromotedAds(true) : (currentRoom === 'taxonomy' ? fetchCampaignTaxonomy({ resetPage: false }) : loadActiveFolder(true)))) : loadFolders()" })}

  <!-- Main View (Offset for Unified Desktop Sidebar) -->
  <main id="main-content" class="flex-1 min-h-screen p-4 sm:p-6 lg:p-8 space-y-6 max-w-full overflow-x-hidden transition-all duration-300 ease-in-out" :class="isSidebarCollapsed ? 'md:!ml-20' : 'md:ml-64 lg:ml-72'">

    <template x-if="!activeFolderId">
      <section class="p-4 sm:p-5 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xs flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div class="flex items-center space-x-3.5">
          <div class="w-10 h-10 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 flex items-center justify-center shrink-0">
            <i data-lucide="folder-kanban" class="w-5 h-5" aria-hidden="true"></i>
          </div>
          <div>
            <h2 class="text-lg sm:text-xl font-bold tracking-tight text-slate-900 dark:text-slate-100">Campaigns</h2>
            <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">Multi-keyword topic clusters, crossover intelligence, and discovery inboxes</p>
          </div>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <a href="/keywords" class="px-3 py-1.5 rounded-lg text-xs font-medium bg-white hover:bg-slate-50 dark:bg-slate-950 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-800 transition inline-flex items-center space-x-1.5">
            <i data-lucide="search" class="w-3.5 h-3.5 text-slate-400" aria-hidden="true"></i>
            <span>Keywords</span>
          </a>
          <a href="/discover" class="px-3 py-1.5 rounded-lg text-xs font-medium bg-white hover:bg-slate-50 dark:bg-slate-950 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-800 transition inline-flex items-center space-x-1.5">
            <i data-lucide="compass" class="w-3.5 h-3.5 text-slate-400" aria-hidden="true"></i>
            <span>Discovery</span>
          </a>
          <a href="/radar" class="px-3 py-1.5 rounded-lg text-xs font-medium bg-white hover:bg-slate-50 dark:bg-slate-950 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-800 transition inline-flex items-center space-x-1.5" title="24h Pulse Radar">
            <i data-lucide="activity" class="w-3.5 h-3.5 text-slate-400" aria-hidden="true"></i>
            <span>Pulse Radar</span>
          </a>
          <button type="button" @click="openNewFolderModal = true" class="px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white transition inline-flex items-center space-x-1.5 cursor-pointer">
            <i data-lucide="plus" class="w-3.5 h-3.5" aria-hidden="true"></i>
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

function getFoldersStudioViewHtml({ activeRoom = 'crossover', safeFolderId = '' } = {}) {
  return `    <!-- VIEW A: STUDIO VIEW (/campaigns/:id) -->
    <div x-show="activeFolderId" class="flex flex-col gap-6" x-cloak>

      <!-- Shared Campaign Workspace Header -->
      ${renderCampaignWorkspaceHeader({ activeRoom, folderId: safeFolderId, mode: 'spa' })}

      <!-- Room 1 Content (Overview Crossover, Newborn Inbox, Promoted Ads & Taxonomy Studio) -->
      <div x-show="currentRoom !== 'settings'" class="flex flex-col gap-6">
        <div x-show="currentRoom !== 'inbox' && currentRoom !== 'promoted' && currentRoom !== 'taxonomy'" class="flex flex-col gap-6">
${getFoldersCrossoverTableHtml()}
        </div>

${getFoldersInboxViewHtml()}

${getFoldersPromotedViewHtml()}

${getFoldersTaxonomyViewHtml()}
      </div>

${getFoldersSettingsViewHtml()}

    </div>`;
}

function getFoldersHubViewHtml() {
  return `    <!-- VIEW B: HUB VIEW (/campaigns) -->
    <div x-show="!activeFolderId" class="flex flex-col gap-6" x-cloak>

      <!-- Hub Header & Filter Bar -->
      <div class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 shadow-xs flex items-center justify-between flex-wrap gap-4">
        <div>
          <div class="flex items-center gap-2.5">
            <h1 class="text-base font-bold text-slate-900 dark:text-slate-100 tracking-tight">Campaign Directory</h1>
            <span class="text-[11px] font-mono tabular-nums px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 font-semibold" x-text="foldersList.length + ' campaigns'"></span>
          </div>
          <p class="text-xs text-slate-500 dark:text-slate-400 mt-1">Organize tracked keywords into niche topic clusters, review newborn discoveries, and inspect cross-SERP pin overlap.</p>
        </div>

        <div class="flex items-center gap-3 flex-wrap">
          <div class="relative w-64 sm:w-72">
            <input type="search" x-model="folderHubSearch" placeholder="Filter campaigns or keywords..." aria-label="Filter campaigns" class="w-full pl-8 pr-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs text-slate-900 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:border-slate-400 dark:focus:border-slate-600 transition-colors" />
            <span class="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400">
              <i data-lucide="search" class="w-3.5 h-3.5" aria-hidden="true"></i>
            </span>
          </div>
          <button type="button" @click="openNewFolderModal = true" class="px-3.5 py-2 rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold transition-colors flex items-center gap-1.5 cursor-pointer">
            <i data-lucide="plus" class="w-3.5 h-3.5" aria-hidden="true"></i>
            <span>Create Campaign</span>
          </button>
        </div>
      </div>

      <!-- Summary KPI Strip -->
      <div class="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 flex flex-col gap-1 shadow-xs">
          <span class="text-[11px] font-mono tabular-nums uppercase tracking-wider text-slate-500 dark:text-slate-400">Total Campaigns</span>
          <span class="text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100" x-text="foldersList.length">0</span>
        </div>
        <div class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 flex flex-col gap-1 shadow-xs">
          <span class="text-[11px] font-mono tabular-nums uppercase tracking-wider text-slate-500 dark:text-slate-400">Tracked Keywords</span>
          <span class="text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100" x-text="totalKeywordsCount">0</span>
        </div>
        <div class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 flex flex-col gap-1 shadow-xs">
          <span class="text-[11px] font-mono tabular-nums uppercase tracking-wider text-slate-500 dark:text-slate-400">Workspace Status</span>
          <span class="text-sm font-semibold font-mono tabular-nums text-slate-900 dark:text-slate-100 pt-1">Active</span>
        </div>
      </div>

      <!-- Campaigns Grid -->
      <div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
        <template x-for="f in filteredFoldersList" :key="f.id">
          <div class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 shadow-xs hover:border-slate-400 dark:hover:border-slate-600 transition-colors flex flex-col justify-between gap-4 group">
            <!-- Card Header -->
            <div class="flex items-center justify-between">
              <div class="w-9 h-9 rounded-xl flex items-center justify-center bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300">
                <i data-lucide="folder" class="w-4 h-4" aria-hidden="true"></i>
              </div>
              <span class="text-[10px] font-mono tabular-nums px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700 font-semibold"
                    x-text="'#' + f.id"></span>
            </div>

            <!-- Card Titles -->
            <div>
              <h3 class="text-sm font-bold text-slate-900 dark:text-slate-100 tracking-tight" x-text="decodeText(f.name)"></h3>
              <p class="text-xs text-slate-500 dark:text-slate-400 mt-1 line-clamp-2" x-text="decodeText(f.description || 'Campaign topic cluster')"></p>
            </div>

            <!-- Keyword Preview Chips -->
            <div class="flex items-center gap-1.5 flex-wrap pt-0.5">
              <template x-for="kw in (f.keywords_preview || []).slice(0, 3)" :key="kw.id || kw.keyword">
                <span class="text-[10px] font-mono tabular-nums px-2 py-0.5 rounded bg-slate-50 dark:bg-slate-950 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-800 truncate max-w-[120px]" x-text="decodeText(kw.keyword)"></span>
              </template>
              <template x-if="(f.keywords_preview || []).length > 3">
                <span class="text-[10px] font-mono tabular-nums text-slate-500 dark:text-slate-400" x-text="'+' + ((f.keywords_preview || []).length - 3) + ' more'"></span>
              </template>
            </div>

            <!-- Live Telemetry Counters -->
            <div class="grid grid-cols-3 gap-2 py-2 px-3 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 font-mono tabular-nums text-center">
              <div class="flex flex-col">
                <span class="text-[9px] uppercase tracking-wider text-slate-500 dark:text-slate-400">Keywords</span>
                <span class="text-sm font-bold text-slate-900 dark:text-slate-100" x-text="f.keyword_count || 0">0</span>
              </div>
              <div class="flex flex-col border-x border-slate-200 dark:border-slate-800">
                <span class="text-[9px] uppercase tracking-wider text-slate-500 dark:text-slate-400">Creators</span>
                <span class="text-sm font-bold text-slate-900 dark:text-slate-100" x-text="f.creator_count || 0">0</span>
              </div>
              <div class="flex flex-col">
                <span class="text-[9px] uppercase tracking-wider text-slate-500 dark:text-slate-400">Domains</span>
                <span class="text-sm font-bold text-slate-900 dark:text-slate-100"
                      x-text="(f.domain_count || 0) + (f.pinned_domain_count ? ' (' + f.pinned_domain_count + ')' : '')">0</span>
              </div>
            </div>

            <!-- Action Footer -->
            <div class="pt-3 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between">
              <a :href="'/campaigns/' + f.id" class="px-3 py-1.5 rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold transition-colors inline-flex items-center gap-1">
                <span>Open Workspace</span>
                <i data-lucide="arrow-right" class="w-3 h-3" aria-hidden="true"></i>
              </a>
              <div class="flex items-center gap-1">
                <a :href="'/campaigns/' + f.id + '/inbox'" aria-label="Open Newborn Inbox" class="inline-flex items-center justify-center w-7 h-7 rounded-lg text-slate-600 hover:text-slate-900 hover:bg-slate-100 dark:text-slate-300 dark:hover:text-slate-100 dark:hover:bg-slate-800 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500" title="Newborn Inbox">
                  <i data-lucide="inbox" class="w-3.5 h-3.5" aria-hidden="true"></i>
                </a>
                <a :href="'/campaigns/' + f.id + '/keywords'" aria-label="Open Campaign Keywords" class="inline-flex items-center justify-center w-7 h-7 rounded-lg text-slate-600 hover:text-slate-900 hover:bg-slate-100 dark:text-slate-300 dark:hover:text-slate-100 dark:hover:bg-slate-800 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500" title="Keywords">
                  <i data-lucide="search" class="w-3.5 h-3.5" aria-hidden="true"></i>
                </a>
                <a :href="'/campaigns/' + f.id + '/creators'" aria-label="Open Campaign Creators" class="inline-flex items-center justify-center w-7 h-7 rounded-lg text-slate-600 hover:text-slate-900 hover:bg-slate-100 dark:text-slate-300 dark:hover:text-slate-100 dark:hover:bg-slate-800 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500" title="Creators">
                  <i data-lucide="users" class="w-3.5 h-3.5" aria-hidden="true"></i>
                </a>
                <a :href="'/campaigns/' + f.id + '/domains'" aria-label="Open Campaign Domains" class="inline-flex items-center justify-center w-7 h-7 rounded-lg text-slate-600 hover:text-slate-900 hover:bg-slate-100 dark:text-slate-300 dark:hover:text-slate-100 dark:hover:bg-slate-800 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500" title="Domains">
                  <i data-lucide="globe" class="w-3.5 h-3.5" aria-hidden="true"></i>
                </a>
                <button type="button" @click="confirmDeleteFolder(f.id)" aria-label="Delete campaign" class="inline-flex items-center justify-center w-7 h-7 rounded-lg text-slate-600 hover:text-slate-900 hover:bg-slate-100 dark:text-slate-300 dark:hover:text-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500" title="Delete Campaign">
                  <i data-lucide="trash-2" class="w-3.5 h-3.5" aria-hidden="true"></i>
                </button>
              </div>
            </div>
          </div>
        </template>
      </div>

      <!-- Empty State -->
      <div x-show="!foldersList.length && !foldersLoading" class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-12 text-center flex flex-col items-center justify-center gap-4 shadow-xs" x-cloak>
        <div class="w-12 h-12 rounded-xl bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 flex items-center justify-center text-slate-500">
          <i data-lucide="folder" class="w-6 h-6" aria-hidden="true"></i>
        </div>
        <div class="max-w-md">
          <h3 class="text-sm font-bold text-slate-900 dark:text-slate-100 tracking-tight">No Campaigns Yet</h3>
          <p class="text-xs text-slate-500 dark:text-slate-400 mt-1">
            Group tracked keywords into campaign clusters to uncover cross-SERP pins, shared visual tags, and newborn discoveries.
          </p>
        </div>
        <button type="button" @click="openNewFolderModal = true" class="px-4 py-2 rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold transition-colors cursor-pointer">
          Create First Campaign
        </button>
      </div>

      <!-- Filtered Empty State -->
      <div x-show="foldersList.length > 0 && !filteredFoldersList.length && !foldersLoading" class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-10 text-center flex flex-col items-center justify-center gap-3 shadow-xs" x-cloak>
        <h3 class="text-sm font-bold text-slate-900 dark:text-slate-100">No campaigns match "<span x-text="folderHubSearch"></span>"</h3>
        <button type="button" @click="folderHubSearch = ''" class="px-3.5 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 text-xs font-semibold transition-colors cursor-pointer">
          Clear Filter
        </button>
      </div>

    </div>`;
}
