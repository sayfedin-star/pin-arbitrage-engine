/**
 * Dedicated Campaign Folders & Crossover Studio UI (src/ui/folders/index.mjs)
 */

import { renderAppSidebar } from '../app-sidebar.mjs';
import { renderCampaignWorkspaceHeader } from '../campaign-workspace-header.mjs';
import { getFoldersCrossoverTableHtml } from './folders-crossover-table.mjs';
import { getFoldersPromotedViewHtml } from './folders-promoted-view.mjs';
import { renderTaxonomyStudioHtml } from '../shared/taxonomy-studio-view.mjs';
import { getFoldersSettingsViewHtml } from './folders-settings-view.mjs';
import { getFoldersModalsHtml } from './folders-modals.mjs';
import { getFoldersHubSortBarHtml, getFoldersHubPaginationHtml } from './folders-hub-controls.mjs';
import { renderClientJsScriptTag, renderPageBootstrapScript } from '../client-assets.mjs';
import { renderSharedDocumentHead, compactHtmlFragment } from '../shared-head.mjs';
import {
  renderStudioMainOpen,
  renderStudioSectionHeader,
  renderEmptyState
} from '../shared/ssr-primitives.mjs';
import { renderIcon } from '../shared/pae-icon.mjs';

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
  const activeRoom = cleanRoom === 'taxonomy'
    ? 'taxonomy'
    : ((cleanRoom === 'promoted' || cleanRoom === 'promoted-ads') ? 'promoted' : 'crossover');

  const pageTitle = activeRoom === 'taxonomy'
    ? 'Campaign Taxonomy & Intelligence | Pin Arbitrage Engine'
    : (activeRoom === 'promoted'
      ? 'Campaign Promoted Ads | Pin Arbitrage Engine'
      : 'Campaigns & Crossover Studio | Pin Arbitrage Engine');

  const initRoomArg = activeRoom !== 'crossover' ? `, '${activeRoom}'` : '';
  const navBtn = 'pae-btn px-3 py-1.5 rounded-lg space-x-1.5';
  const hubHeaderActions = `
          <a href="/keywords" class="${navBtn}">${renderIcon('search', 'w-3.5 h-3.5 text-slate-400')}<span>Keywords</span></a>
          <a href="/discover" class="${navBtn}">${renderIcon('compass', 'w-3.5 h-3.5 text-slate-400')}<span>Discovery</span></a>
          <a href="/radar" class="${navBtn}" title="24h Pulse Radar">${renderIcon('activity', 'w-3.5 h-3.5 text-slate-400')}<span>Pulse Radar</span></a>
          <button type="button" @click="openNewFolderModal = true" class="pae-btn-pri px-3.5 py-1.5 rounded-lg space-x-1.5">${renderIcon('plus', 'w-3.5 h-3.5')}<span>New Campaign</span></button>`;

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

  ${renderAppSidebar({ activeNav: 'folders', refreshHandler: "activeFolderId ? (currentRoom === 'promoted' ? (invalidateBootstrap(), loadPromotedAds(true)) : (currentRoom === 'taxonomy' ? (invalidateBootstrap(), taxStudioLoad(taxStudioSurface || 'all', { refresh: true })) : loadActiveFolder(true))) : loadFolders(true)" })}

  <!-- Main View (Offset for Unified Desktop Sidebar) -->
  ${renderStudioMainOpen()}

    <template x-if="!activeFolderId">
      ${renderStudioSectionHeader({
        icon: 'folder-kanban',
        title: 'Campaigns',
        subtitle: 'Multi-keyword topic clusters, crossover intelligence, and newborn breakouts',
        actionsHtml: hubHeaderActions
      })}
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

export function getCampaignSettingsPageHtml(folderId = '') {
  const safeFolderId = String(folderId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
  return `<!DOCTYPE html>
<html lang="en">
<head>
${renderSharedDocumentHead({
  title: 'Campaign Settings & Pruning | Pin Arbitrage Engine',
  referrerPolicy: 'same-origin',
  extraStyleCss: FOLDERS_STUDIO_CSS
})}
</head>
<body x-cloak class="bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 min-h-screen antialiased flex flex-col font-sans transition-colors duration-150" x-data="foldersApp('${safeFolderId}', 'settings')">

  ${renderAppSidebar({ activeNav: 'folders', refreshHandler: 'loadActiveFolder(true)' })}

  ${renderStudioMainOpen()}
    <div class="flex flex-col gap-6">
      ${renderCampaignWorkspaceHeader({ activeRoom: 'settings', folderId: safeFolderId, mode: 'ssr' })}
${compactHtmlFragment(getFoldersSettingsViewHtml())}
    </div>
  </main>

  ${compactHtmlFragment(getFoldersModalsHtml())}

${renderPageBootstrapScript({ folderId: safeFolderId, initialRoom: 'settings' })}
${renderClientJsScriptTag('folders')}
</body>
</html>`;
}

function getFoldersStudioViewHtml({ activeRoom = 'crossover', safeFolderId = '' } = {}) {
  return `    <!-- VIEW A: STUDIO VIEW (/campaigns/:id) -->
    <div x-show="activeFolderId" class="flex flex-col gap-6" x-cloak>

      <!-- Shared Campaign Workspace Header -->
      ${renderCampaignWorkspaceHeader({ activeRoom, folderId: safeFolderId, mode: 'spa' })}

      <!-- Overview Crossover, Promoted Ads & Taxonomy Studio -->
      <div class="flex flex-col gap-6">
        <div x-show="currentRoom !== 'promoted' && currentRoom !== 'taxonomy'" class="flex flex-col gap-6">
${getFoldersCrossoverTableHtml()}
        </div>

${getFoldersPromotedViewHtml()}

        <div x-show="currentRoom === 'taxonomy'" class="space-y-6" x-cloak>
${renderTaxonomyStudioHtml({ context: 'campaign' })}
        </div>
      </div>

    </div>`;
}

function getFoldersHubViewHtml() {
  const cardIconLink = 'pae-icon-btn w-7 h-7 rounded-lg border-transparent bg-transparent';
  return `    <!-- VIEW B: HUB VIEW (/campaigns) -->
    <div x-show="!activeFolderId" class="flex flex-col gap-6" x-cloak>

      <!-- Hub Header & Filter Bar -->
      <div class="pae-card p-5 flex items-center justify-between flex-wrap gap-4">
        <div>
          <div class="flex items-center gap-2.5 flex-wrap">
            <h1 class="text-base font-bold pae-text tracking-tight">Campaign Directory</h1>
            <span class="pae-badge pae-num px-2 text-[11px]" x-text="formatNumber(folderHubTotal || foldersList.length) + ' campaigns'"></span>
            <span x-show="folderHubStatsRefreshing" class="pae-badge pae-num px-2 text-[10px]" x-cloak>Syncing stats…</span>
          </div>
          <p class="text-xs pae-muted mt-1">Organize tracked keywords into niche topic clusters, review newborn discoveries, and inspect cross-SERP pin overlap.</p>
        </div>

        <div class="flex items-center gap-3 flex-wrap">
          <div class="relative w-64 sm:w-72">
            <input type="search" x-model="folderHubSearch" @input="onFolderHubSearchInput()" @keydown.escape="clearFolderHubSearch()" placeholder="Filter campaigns or keywords..." aria-label="Filter campaigns" class="pae-input w-full pl-8 pr-3 py-2 bg-slate-50 dark:bg-slate-950" />
            <span class="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400">${renderIcon('search', 'w-3.5 h-3.5')}</span>
          </div>
${getFoldersHubSortBarHtml()}
          <button type="button" @click="openNewFolderModal = true" class="pae-btn-pri px-3.5 py-2">
            ${renderIcon('plus', 'w-3.5 h-3.5')}
            <span>Create Campaign</span>
          </button>
        </div>
      </div>

      <!-- Summary KPI Strip -->
      <div class="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div class="pae-card rounded-xl p-4 flex flex-col gap-1">
          <span class="text-[11px] pae-num uppercase tracking-wider pae-muted">Total Campaigns</span>
          <span class="text-2xl font-bold pae-num pae-text" x-text="formatNumber(folderHubTotal || foldersList.length)">0</span>
        </div>
        <div class="pae-card rounded-xl p-4 flex flex-col gap-1">
          <span class="text-[11px] pae-num uppercase tracking-wider pae-muted">Tracked Keywords</span>
          <span class="text-2xl font-bold pae-num pae-text" x-text="formatNumber(totalKeywordsCount)">0</span>
        </div>
        <div class="pae-card rounded-xl p-4 flex flex-col gap-1">
          <span class="text-[11px] pae-num uppercase tracking-wider pae-muted">Workspace Status</span>
          <span class="text-sm font-semibold pae-num pae-text pt-1" x-text="folderHubStatsRefreshing ? 'Syncing Stats' : 'Active'">Active</span>
        </div>
      </div>

      <!-- Campaigns Grid -->
      <div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
        <template x-for="f in filteredFoldersList" :key="f.id">
          <div class="pae-card p-5 hover:border-slate-400 dark:hover:border-slate-600 transition-colors flex flex-col justify-between gap-4 group">
            <div class="flex items-center justify-between">
              <div class="w-9 h-9 rounded-xl flex items-center justify-center bg-slate-100 dark:bg-slate-800 border pae-border text-slate-700 dark:text-slate-300">
                ${renderIcon('folder', 'w-4 h-4')}
              </div>
              <span class="pae-badge pae-num px-2 text-[10px]" x-text="'#' + f.id"></span>
            </div>

            <div>
              <h3 class="text-sm font-bold pae-text tracking-tight" x-text="decodeText(f.name)"></h3>
              <p class="text-xs pae-muted mt-1 line-clamp-2" x-text="decodeText(f.description || 'Campaign topic cluster')"></p>
            </div>

            <div class="flex items-center gap-1.5 flex-wrap pt-0.5">
              <template x-for="kw in (f.keywords_preview || []).slice(0, 3)" :key="kw.id || kw.keyword">
                <span class="text-[10px] pae-num px-2 py-0.5 rounded bg-slate-50 dark:bg-slate-950 text-slate-700 dark:text-slate-300 border pae-border truncate max-w-[120px]" x-text="decodeText(kw.keyword)"></span>
              </template>
              <template x-if="Math.max(Number(f.keyword_count || 0), (f.keywords_preview || []).length) > 3">
                <span class="text-[10px] pae-num pae-muted" x-text="'+' + (Math.max(Number(f.keyword_count || 0), (f.keywords_preview || []).length) - 3) + ' more'"></span>
              </template>
            </div>

            <div class="grid grid-cols-2 lg:grid-cols-4 gap-2 py-2 px-3 pae-panel pae-num text-center">
              <div class="flex flex-col"><span class="text-[9px] uppercase tracking-wider pae-muted">Pins</span><span class="text-sm font-bold pae-text" x-text="formatNumber(f.unique_pins_count || 0)">0</span></div>
              <div class="flex flex-col"><span class="text-[9px] uppercase tracking-wider pae-muted">Keywords</span><span class="text-sm font-bold pae-text" x-text="formatNumber(f.keyword_count || 0)">0</span></div>
              <div class="flex flex-col"><span class="text-[9px] uppercase tracking-wider pae-muted">Domains</span><span class="text-sm font-bold pae-text" x-text="formatNumber(f.domain_count || 0)">0</span></div>
              <div class="flex flex-col"><span class="text-[9px] uppercase tracking-wider pae-muted">Taxonomy</span><span class="text-sm font-bold pae-text" x-text="formatNumber(f.taxonomy_terms_count || 0)">0</span></div>
            </div>

            <div class="pt-3 border-t pae-border flex items-center justify-between">
              <a :href="'/campaigns/' + f.id" class="pae-btn-pri px-3 py-1.5 rounded-lg gap-1">
                <span>Open Workspace</span>
                ${renderIcon('arrow-right', 'w-3 h-3')}
              </a>
              <div class="flex items-center gap-1">
                <a :href="'/campaigns/' + f.id + '/keywords'" aria-label="Open Campaign Keywords" class="${cardIconLink}" title="Keywords">${renderIcon('search', 'w-3.5 h-3.5')}</a>
                <a :href="'/campaigns/' + f.id + '/creators'" aria-label="Open Campaign Creators" class="${cardIconLink}" title="Creators">${renderIcon('users', 'w-3.5 h-3.5')}</a>
                <a :href="'/campaigns/' + f.id + '/domains'" aria-label="Open Campaign Domains" class="${cardIconLink}" title="Domains">${renderIcon('globe', 'w-3.5 h-3.5')}</a>
                <button type="button" @click="confirmDeleteFolder(f.id)" aria-label="Delete campaign" class="${cardIconLink}" title="Delete Campaign">${renderIcon('trash-2', 'w-3.5 h-3.5')}</button>
              </div>
            </div>
          </div>
        </template>
      </div>

${getFoldersHubPaginationHtml()}

      <!-- Empty State -->
      <div x-show="!foldersList.length && !String(folderHubSearch || '').trim() && !foldersLoading" class="pae-card" x-cloak>
        ${renderEmptyState({
          icon: 'folder',
          title: 'No Campaigns Yet',
          subtitle: 'Group tracked keywords into campaign clusters to uncover cross-SERP pins, shared visual tags, and newborn discoveries.',
          actionHtml: '<button type="button" @click="openNewFolderModal = true" class="pae-btn-pri px-4 py-2">Create First Campaign</button>'
        })}
      </div>

      <!-- Filtered Empty State -->
      <div x-show="!filteredFoldersList.length && String(folderHubSearch || '').trim() && !foldersLoading" class="pae-card p-10 text-center flex flex-col items-center justify-center gap-3" x-cloak>
        <h3 class="text-sm font-bold pae-text">No campaigns match "<span x-text="folderHubSearch"></span>"</h3>
        <button type="button" @click="clearFolderHubSearch()" class="pae-btn px-3.5 py-1.5 rounded-lg font-semibold">Clear Filter</button>
      </div>

    </div>`;
}
