/**
 * src/ui/watchlist/index.mjs
 *
 * Calm Slate Monochrome Workspace Watchlist Directory (`/watchlist`).
 * 3 workspace-isolated tabs (`Creators`, `Domains`, `Pins`) with
 * `+ Add Creator` (`Full Sweep` vs `Metrics Only`), `24h Growth`, `Next Sweep`,
 * 1-click `Pause / Resume`, `Sync Now`, and `Remove` (`PAE.confirm`).
 */

import { renderAppSidebar } from '../app-sidebar.mjs';
import { renderSharedDocumentHead, compactHtmlFragment } from '../shared-head.mjs';
import { renderPageBootstrapScript, renderClientJsScriptTag } from '../client-assets.mjs';
import { getWatchlistModalsHtml } from './watchlist-modals.mjs';

const TAB_ALIAS_MAP = {
  creator: 'creator',
  creators: 'creator',
  domain: 'domain',
  domains: 'domain',
  pin: 'pin',
  pins: 'pin'
};

export function getWatchlistPageHtml(initialTab = 'creator') {
  const normalized = String(initialTab || '').trim().toLowerCase();
  const safeTab = TAB_ALIAS_MAP[normalized] || 'creator';

  return `<!DOCTYPE html>
<html lang="en">
<head>
${renderSharedDocumentHead({
  title: 'Watchlist — Pin Arbitrage Engine',
  referrerPolicy: 'no-referrer'
})}
</head>
<body
  class="bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-sans antialiased min-h-screen transition-colors duration-150"
  x-data="watchlistApp()"
  x-cloak>

${renderAppSidebar({
  activeNav: 'watchlist',
  refreshHandler: 'loadWatchlist(true)',
  refreshLoadingExpr: 'isLoading'
})}

  <main
    id="main-content"
    class="transition-all duration-300 ease-in-out md:ml-64 lg:ml-72 min-h-[calc(100vh-56px)]"
    :class="isSidebarCollapsed ? 'md:!ml-20' : 'md:ml-64 lg:ml-72'">

    <div class="max-w-[1440px] mx-auto px-4 sm:px-6 lg:px-8 py-6 space-y-6">

      <!-- Header & Primary Actions -->
      <div class="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
        <div>
          <h1 class="text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100">Workspace Watchlist</h1>
          <p class="text-sm text-slate-500 dark:text-slate-400 mt-1">
            Workspace-isolated Creators, Domains, and Pins. Switch creators between Metrics Only and Full Sweep, pause scheduled sweeps, or dispatch on-demand syncs.
          </p>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <button
            type="button"
            @click="showAddCreatorModal = true"
            class="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold transition shadow-xs cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
            <i data-lucide="user-plus" class="w-3.5 h-3.5" aria-hidden="true"></i>
            <span>+ Add Creator</span>
          </button>
          <button
            type="button"
            @click="showAddDomainModal = true"
            class="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 text-xs font-semibold transition shadow-2xs cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
            <i data-lucide="globe" class="w-3.5 h-3.5" aria-hidden="true"></i>
            <span>+ Add Domain</span>
          </button>
        </div>
      </div>

      <!-- Tab Selector + Search Bar -->
      <div class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-3.5 flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div class="inline-flex p-1 rounded-xl bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800" role="tablist" aria-label="Watchlist Categories">
          <button
            type="button"
            role="tab"
            :aria-selected="activeTab === 'creator' ? 'true' : 'false'"
            @click="activeTab = 'creator'"
            class="px-3.5 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer flex items-center gap-1.5"
            :class="activeTab === 'creator' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shadow-2xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">
            <i data-lucide="users" class="w-3.5 h-3.5" aria-hidden="true"></i>
            <span>Creators</span>
            <span class="font-mono tabular-nums text-[11px] opacity-80" x-text="'(' + (counts.creator || 0) + ')'">(0)</span>
          </button>
          <button
            type="button"
            role="tab"
            :aria-selected="activeTab === 'domain' ? 'true' : 'false'"
            @click="activeTab = 'domain'"
            class="px-3.5 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer flex items-center gap-1.5"
            :class="activeTab === 'domain' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shadow-2xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">
            <i data-lucide="globe" class="w-3.5 h-3.5" aria-hidden="true"></i>
            <span>Domains</span>
            <span class="font-mono tabular-nums text-[11px] opacity-80" x-text="'(' + (counts.domain || 0) + ')'">(0)</span>
          </button>
          <button
            type="button"
            role="tab"
            :aria-selected="activeTab === 'pin' ? 'true' : 'false'"
            @click="activeTab = 'pin'"
            class="px-3.5 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer flex items-center gap-1.5"
            :class="activeTab === 'pin' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shadow-2xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">
            <i data-lucide="bookmark" class="w-3.5 h-3.5" aria-hidden="true"></i>
            <span>Pins</span>
            <span class="font-mono tabular-nums text-[11px] opacity-80" x-text="'(' + (counts.pin || 0) + ')'">(0)</span>
          </button>
        </div>

        <div class="relative flex-1 max-w-md">
          <i data-lucide="search" class="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" aria-hidden="true"></i>
          <input
            type="text"
            x-model="searchQuery"
            placeholder="Filter watched @creators, domains, or pins..."
            aria-label="Filter Watchlist"
            class="w-full pl-9 pr-3 py-2 text-xs rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-500" />
        </div>
      </div>

      <!-- Error Banner -->
      <template x-if="errorMessage">
        <div role="alert" class="px-4 py-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 border-l-4 border-l-slate-900 dark:border-l-slate-100 text-xs text-slate-800 dark:text-slate-200" x-text="errorMessage"></div>
      </template>

      <!-- TAB 1: CREATORS -->
      <template x-if="activeTab === 'creator'">
        <div class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl overflow-hidden shadow-2xs">
          <div class="overflow-x-auto">
            <table class="w-full text-left border-collapse">
              <thead>
                <tr class="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 text-[11px] font-mono uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  <th class="px-4 py-3">Creator</th>
                  <th class="px-4 py-3 text-right">Total audience</th>
                  <th class="px-4 py-3 text-right">24h Growth</th>
                  <th class="px-4 py-3 text-right">Catalog Pins</th>
                  <th class="px-4 py-3">Sweep Mode</th>
                  <th class="px-4 py-3">Next Sweep</th>
                  <th class="px-4 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                <template x-for="item in filteredCreators" :key="item.id">
                  <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/50 transition" :class="item.is_paused ? 'opacity-70' : ''">
                    <td class="px-4 py-3">
                      <div class="flex items-center gap-3">
                        <template x-if="safeImg(item.creator_avatar_url)">
                          <img :src="safeImg(item.creator_avatar_url)" alt="" loading="lazy" referrerpolicy="no-referrer" class="w-9 h-9 rounded-full object-cover border border-slate-200 dark:border-slate-700 shrink-0" />
                        </template>
                        <div class="min-w-0">
                          <div class="flex items-center gap-1.5">
                            <a :href="'/creators/@' + encodeURIComponent(item.entity_key)" class="font-mono font-semibold text-slate-900 dark:text-slate-100 hover:underline" x-text="'@' + item.entity_key"></a>
                            <template x-if="item.is_paused">
                              <span class="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-[10px] font-mono text-slate-500 dark:text-slate-400">Paused</span>
                            </template>
                          </div>
                          <div class="text-[11px] text-slate-500 dark:text-slate-400 truncate" x-text="decodeTitle(item.creator_display_name || item.notes || '')"></div>
                        </div>
                      </div>
                    </td>
                    <td class="px-4 py-3 text-right font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100" x-text="item.creator_monthly_reach == null ? '—' : fmtNum(item.creator_monthly_reach)"></td>
                    <td class="px-4 py-3 text-right font-mono tabular-nums whitespace-nowrap">
                      <span
                        class="inline-flex items-center px-1.5 py-0.5 rounded-md text-[11px] font-semibold"
                        :class="creatorGrowth24h(item) !== null && creatorGrowth24h(item) > 0
                          ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400'
                          : 'text-slate-500 dark:text-slate-400'"
                        x-text="formatSignedGrowth(creatorGrowth24h(item))"></span>
                    </td>
                    <td class="px-4 py-3 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300" x-text="item.creator_total_pins == null ? '—' : fmtNum(item.creator_total_pins)"></td>
                    <td class="px-4 py-3">
                      <button
                        type="button"
                        @click="toggleCreatorMode(item)"
                        :disabled="Boolean(togglingModeIds[item.id])"
                        class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[11px] font-semibold transition cursor-pointer disabled:opacity-50"
                        :class="isFullSweep(item)
                          ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100'
                          : 'bg-slate-50 dark:bg-slate-800 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700'">
                        <span x-text="isFullSweep(item) ? 'Full Sweep' : 'Metrics Only'"></span>
                      </button>
                    </td>
                    <td class="px-4 py-3 font-mono tabular-nums text-slate-600 dark:text-slate-400 whitespace-nowrap" x-text="formatNextSweep(item)"></td>
                    <td class="px-4 py-3 text-right whitespace-nowrap">
                      <div class="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          @click="openCreatorVisualFeed(item.entity_key, item.creator_display_name || item.notes || '')"
                          class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-[11px] font-semibold text-slate-700 dark:text-slate-200 transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                          :aria-label="'Quick Peek 50 latest pins for @' + item.entity_key">
                          <i data-lucide="eye" class="w-3 h-3" aria-hidden="true"></i>
                          <span>Quick Peek 50</span>
                        </button>
                        <button
                          type="button"
                          @click="togglePauseCreator(item)"
                          :disabled="Boolean(togglingPauseIds[item.id])"
                          class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-[11px] font-semibold text-slate-700 dark:text-slate-200 transition cursor-pointer disabled:opacity-50"
                          x-text="item.is_paused ? 'Resume' : 'Pause'"></button>
                        <button
                          type="button"
                          @click="syncCreatorFullCatalog(item)"
                          :disabled="Boolean(syncingCreatorKeys[item.entity_key])"
                          class="px-2.5 py-1 rounded-lg bg-slate-900 hover:bg-slate-800 text-white dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-[11px] font-semibold transition cursor-pointer disabled:opacity-50"
                          x-text="syncingCreatorKeys[item.entity_key] ? 'Syncing...' : 'Sync Now'"></button>
                        <button
                          type="button"
                          @click="removeWatchlistItem(item)"
                          :disabled="Boolean(removingIds[item.id])"
                          class="px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 text-[11px] font-semibold transition cursor-pointer disabled:opacity-50"
                          title="Remove creator from Watchlist"
                          aria-label="Remove creator from Watchlist">Remove</button>
                      </div>
                    </td>
                  </tr>
                </template>
              </tbody>
            </table>
          </div>
          <template x-if="!isLoading && filteredCreators.length === 0 && (counts.creator || 0) > 0 && searchQuery.trim()">
            <div class="p-10 text-center space-y-2">
              <div class="text-sm font-semibold text-slate-900 dark:text-slate-100">No watched creators match your filter</div>
              <button type="button" @click="searchQuery = ''" class="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer">Clear Search</button>
            </div>
          </template>
          <template x-if="!isLoading && filteredCreators.length === 0 && (counts.creator || 0) === 0">
            <div class="p-10 text-center space-y-3">
              <div class="text-sm font-semibold text-slate-900 dark:text-slate-100">No watched creators in this workspace yet</div>
              <p class="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto">
                Workspace Watchlist holds creators you explicitly monitor, separate from campaign-discovered profiles shown in <a href="/radar" class="text-slate-900 dark:text-slate-100 font-semibold underline">Radar</a>.
              </p>
              <div class="flex flex-wrap items-center justify-center gap-2 pt-1">
                <button type="button" @click="showAddCreatorModal = true" class="px-3.5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold cursor-pointer">+ Add Creator</button>
                <button type="button" @click="importTopFromRadar('creator')" :disabled="isImportingFromRadar" class="px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer disabled:opacity-50" x-text="isImportingFromRadar ? 'Importing...' : 'Import Top 10 Creators from Radar'"></button>
              </div>
            </div>
          </template>
        </div>
      </template>

      <!-- TAB 2: DOMAINS -->
      <template x-if="activeTab === 'domain'">
        <div class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl overflow-hidden shadow-2xs">
          <div class="overflow-x-auto">
            <table class="w-full text-left border-collapse">
              <thead>
                <tr class="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 text-[11px] font-mono uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  <th class="px-4 py-3">Domain</th>
                  <th class="px-4 py-3">Notes</th>
                  <th class="px-4 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                <template x-for="item in filteredDomains" :key="item.id">
                  <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/50 transition">
                    <td class="px-4 py-3">
                      <a :href="'/domains/' + encodeURIComponent(item.entity_key)" class="font-mono font-semibold text-slate-900 dark:text-slate-100 hover:underline" x-text="item.entity_key"></a>
                    </td>
                    <td class="px-4 py-3 text-slate-600 dark:text-slate-400" x-text="decodeTitle(item.notes) || '—'"></td>
                    <td class="px-4 py-3 text-right whitespace-nowrap">
                      <div class="inline-flex items-center gap-1.5">
                        <a :href="'/domains/' + encodeURIComponent(item.entity_key)" class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-[11px] font-semibold text-slate-700 dark:text-slate-200 transition">Inspect</a>
                        <button type="button" @click="removeWatchlistItem(item)" :disabled="Boolean(removingIds[item.id])" class="px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 text-[11px] font-semibold transition cursor-pointer disabled:opacity-50" title="Remove domain from Watchlist" aria-label="Remove domain from Watchlist">Remove</button>
                      </div>
                    </td>
                  </tr>
                </template>
              </tbody>
            </table>
          </div>
          <template x-if="!isLoading && filteredDomains.length === 0 && (counts.domain || 0) > 0 && searchQuery.trim()">
            <div class="p-10 text-center space-y-2">
              <div class="text-sm font-semibold text-slate-900 dark:text-slate-100">No watched domains match your filter</div>
              <button type="button" @click="searchQuery = ''" class="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer">Clear Search</button>
            </div>
          </template>
          <template x-if="!isLoading && filteredDomains.length === 0 && (counts.domain || 0) === 0">
            <div class="p-10 text-center space-y-3">
              <div class="text-sm font-semibold text-slate-900 dark:text-slate-100">No watched domains in this workspace yet</div>
              <p class="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto">
                Watchlist tracks domains you intentionally monitor, separate from active domains discovered across campaigns in <a href="/radar" class="text-slate-900 dark:text-slate-100 font-semibold underline">Radar</a>.
              </p>
              <div class="flex flex-wrap items-center justify-center gap-2 pt-1">
                <button type="button" @click="showAddDomainModal = true" class="px-3.5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold cursor-pointer">+ Add Domain</button>
                <button type="button" @click="importTopFromRadar('domain')" :disabled="isImportingFromRadar" class="px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer disabled:opacity-50" x-text="isImportingFromRadar ? 'Importing...' : 'Import Top 10 Domains from Radar'"></button>
              </div>
            </div>
          </template>
        </div>
      </template>

      <!-- TAB 3: PINS -->
      <template x-if="activeTab === 'pin'">
        <div class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl overflow-hidden shadow-2xs">
          <div class="px-4 py-3 border-b border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-950/40 flex flex-wrap items-center justify-between gap-3">
            <div class="flex items-center gap-2.5">
              <button
                type="button"
                role="switch"
                :aria-checked="watchlistPinsAutoRelatedEnabled ? 'true' : 'false'"
                aria-label="Daily Auto-Extract related pins for Watchlist Pins"
                @click="toggleWatchlistPinsAutoRelated()"
                :disabled="isSavingPinsAutoRelated"
                class="relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                :class="watchlistPinsAutoRelatedEnabled ? 'bg-slate-900 border-slate-900 dark:bg-slate-100 dark:border-slate-100' : 'bg-slate-200 border-slate-300 dark:bg-slate-800 dark:border-slate-700'">
                <span class="inline-block h-3.5 w-3.5 rounded-full transition-transform" :class="watchlistPinsAutoRelatedEnabled ? 'translate-x-4 bg-white dark:bg-slate-900' : 'translate-x-0.5 bg-white dark:bg-slate-400'"></span>
              </button>
              <div class="text-xs">
                <span class="font-semibold text-slate-900 dark:text-slate-100">Daily Auto-Extract</span>
                <span class="text-slate-500 dark:text-slate-400 ml-1.5 font-mono tabular-nums text-[11px]" x-text="'(opt-in · up to ' + watchlistPinsRelatedLimit + ' pins/day)'"></span>
              </div>
            </div>
            <button
              type="button"
              @click="extractAllWatchlistPinsRelated()"
              :disabled="isBulkExtractingPins || (counts.pin || 0) === 0"
              class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold transition cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
              <i data-lucide="git-branch" class="w-3.5 h-3.5" aria-hidden="true"></i>
              <span x-text="isBulkExtractingPins ? 'Dispatching...' : 'Extract All Watchlist Pins'"></span>
            </button>
          </div>
          <div class="overflow-x-auto">
            <table class="w-full text-left border-collapse">
              <thead>
                <tr class="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 text-[11px] font-mono uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  <th class="px-4 py-3">Pin</th>
                  <th class="px-4 py-3">Domain</th>
                  <th class="px-4 py-3 text-right">Saves</th>
                  <th class="px-4 py-3 text-right">Re-pins</th>
                  <th class="px-4 py-3 text-right">24h Velocity</th>
                  <th class="px-4 py-3 text-right">Related</th>
                  <th class="px-4 py-3">Campaign</th>
                  <th class="px-4 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                <template x-for="item in filteredPins" :key="item.id">
                  <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/50 transition">
                    <td class="px-4 py-3 max-w-md">
                      <div class="flex items-center gap-3">
                        <a :href="item.has_dossier !== false ? ('/pin/' + encodeURIComponent(item.entity_key)) : ('https://www.pinterest.com/pin/' + encodeURIComponent(item.entity_key) + '/')" :target="item.has_dossier !== false ? null : '_blank'" :rel="item.has_dossier !== false ? null : 'noopener noreferrer'" class="shrink-0 block hover:opacity-90 transition" :aria-label="item.has_dossier !== false ? ('Inspect Pin ' + item.entity_key) : ('Open Pin ' + item.entity_key + ' on Pinterest')">
                          <template x-if="safeImg(item.pin_image_url)">
                            <img :src="safeImg(item.pin_image_url)" alt="" loading="lazy" referrerpolicy="no-referrer" class="w-10 h-12 rounded-lg object-cover border border-slate-200 dark:border-slate-700" />
                          </template>
                          <template x-if="!safeImg(item.pin_image_url)">
                            <div class="w-10 h-12 rounded-lg bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 flex items-center justify-center text-slate-400 text-[10px] font-mono">PIN</div>
                          </template>
                        </a>
                        <div class="min-w-0">
                          <a :href="item.has_dossier !== false ? ('/pin/' + encodeURIComponent(item.entity_key)) : ('https://www.pinterest.com/pin/' + encodeURIComponent(item.entity_key) + '/')" :target="item.has_dossier !== false ? null : '_blank'" :rel="item.has_dossier !== false ? null : 'noopener noreferrer'" class="font-semibold text-slate-900 dark:text-slate-100 hover:underline line-clamp-2" x-text="decodeTitle(item.pin_title) || ('Pin #' + item.entity_key)"></a>
                          <div class="text-[11px] font-mono text-slate-500 dark:text-slate-400" x-text="item.entity_key"></div>
                        </div>
                      </div>
                    </td>
                    <td class="px-4 py-3 font-mono text-slate-600 dark:text-slate-400" x-text="item.pin_domain || 'Uploaded by user'"></td>
                    <td class="px-4 py-3 text-right font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100" x-text="item.pin_save_count == null ? '—' : fmtNum(item.pin_save_count)"></td>
                    <td class="px-4 py-3 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300" x-text="item.pin_repin_count == null ? '—' : fmtNum(item.pin_repin_count)"></td>
                    <td class="px-4 py-3 text-right whitespace-nowrap">
                      <div class="inline-flex flex-col items-end">
                        <span
                          class="inline-flex items-center px-2 py-0.5 rounded-md font-mono tabular-nums text-[11px] font-semibold"
                          :class="savedPinVelocity(item) !== null && savedPinVelocity(item) > 0
                            ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400'
                            : 'text-slate-500 dark:text-slate-400'"
                          x-text="formatVelocityPill(savedPinVelocity(item))"></span>
                        <template x-if="savedPinRepinDelta(item) !== null && savedPinRepinDelta(item) !== 0">
                          <span class="text-[10px] font-mono tabular-nums text-slate-500 dark:text-slate-400 mt-0.5"
                                x-text="(savedPinRepinDelta(item) > 0 ? '+' : '') + fmtNum(savedPinRepinDelta(item)) + ' repins 24h'"></span>
                        </template>
                      </div>
                    </td>
                    <td class="px-4 py-3 text-right font-mono tabular-nums whitespace-nowrap">
                      <template x-if="(item.related_count || 0) > 0">
                        <a :href="item.has_dossier !== false ? ('/pin/' + encodeURIComponent(item.entity_key) + '?tab=related') : ('https://www.pinterest.com/pin/' + encodeURIComponent(item.entity_key) + '/')" :target="item.has_dossier !== false ? null : '_blank'" :rel="item.has_dossier !== false ? null : 'noopener noreferrer'" class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-semibold bg-slate-100 dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-700 hover:bg-slate-200 dark:hover:bg-slate-700 transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500" :aria-label="'Inspect ' + item.related_count + ' related pins for Pin ' + item.entity_key">
                          <span x-text="fmtNum(item.related_count)"></span>
                          <i data-lucide="arrow-up-right" class="w-3 h-3" aria-hidden="true"></i>
                        </a>
                      </template>
                      <template x-if="!(item.related_count > 0)">
                        <span class="text-slate-400 dark:text-slate-500">0</span>
                      </template>
                    </td>
                    <td class="px-4 py-3">
                      <div class="flex flex-wrap items-center gap-1.5">
                        <template x-for="c in (item.campaigns || [])" :key="c.folder_id">
                          <a :href="'/campaigns/' + c.folder_id"
                             class="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-[11px] font-semibold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 hover:bg-slate-200 dark:hover:bg-slate-700 transition">
                            <span class="w-1.5 h-1.5 rounded-full shrink-0" :style="'background-color:' + safeColor(c.folder_color, '#64748b')"></span>
                            <span class="truncate max-w-[120px]" x-text="decodeTitle(c.folder_name) || ('Campaign #' + c.folder_id)"></span>
                          </a>
                        </template>
                        <button
                          type="button"
                          @click="openPinCampaignModal(item)"
                          class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-dashed border-slate-300 dark:border-slate-700 text-[11px] font-semibold text-slate-600 dark:text-slate-400 hover:border-slate-500 hover:text-slate-900 dark:hover:text-slate-100 transition cursor-pointer"
                          :title="(item.campaigns && item.campaigns.length > 0) ? 'Manage campaign folders' : 'Assign this pin to a campaign folder'"
                          x-text="(item.campaigns && item.campaigns.length > 0) ? '+' : '+ Add to Campaign'"></button>
                      </div>
                    </td>
                    <td class="px-4 py-3 text-right whitespace-nowrap">
                      <div class="inline-flex items-center gap-1.5">
                        <button type="button" @click="extractWatchlistPinRelated(item)" :disabled="Boolean(extractingPinKeys[item.entity_key])" class="px-2.5 py-1 rounded-lg bg-slate-900 hover:bg-slate-800 text-white dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-[11px] font-semibold transition cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500" :aria-label="'Extract Related pins for Pin ' + item.entity_key" x-text="extractingPinKeys[item.entity_key] ? 'Extracting...' : 'Extract Related'"></button>
                        <button type="button" @click="removeWatchlistItem(item)" :disabled="Boolean(removingIds[item.id])" class="px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 text-[11px] font-semibold transition cursor-pointer disabled:opacity-50" title="Remove pin from Watchlist" aria-label="Remove pin from Watchlist">Remove</button>
                      </div>
                    </td>
                  </tr>
                </template>
              </tbody>
            </table>
          </div>
          <template x-if="!isLoading && filteredPins.length === 0">
            <div class="p-10 text-center text-sm text-slate-500 dark:text-slate-400">
              No saved pins yet in this workspace. Watchlist breakout pins from <a href="/radar" class="text-slate-900 dark:text-slate-100 font-semibold underline">Radar</a> or <a href="/discover" class="text-slate-900 dark:text-slate-100 font-semibold underline">Discover</a>.
            </div>
          </template>
        </div>
      </template>

    </div>

${compactHtmlFragment(getWatchlistModalsHtml())}
  </main>

${renderPageBootstrapScript({ initialTab: safeTab })}
${renderClientJsScriptTag('watchlist')}
</body>
</html>`;
}
