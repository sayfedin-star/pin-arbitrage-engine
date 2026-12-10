/**
 * src/ui/radar/index.mjs
 *
 * Calm Slate Monochrome Workspace Radar Page (`/radar`, `/`, `/pulse`).
 * Unifies 24h Pulse + Creator Hub + Domain Radar strictly scoped to the active Workspace.
 */

import { renderAppSidebar } from '../app-sidebar.mjs';
import { renderSharedDocumentHead, compactHtmlFragment } from '../shared-head.mjs';
import { renderPageBootstrapScript, renderClientJsScriptTag } from '../client-assets.mjs';
import { getRadarPulsePanelHtml, renderRadarPaginationBar } from './radar-pulse-panel.mjs';

export function getRadarPageHtml(initialTab = 'pulse', folderId = '') {
  const safeTab = ['pulse', 'creators', 'domains'].includes(String(initialTab || '').toLowerCase())
    ? String(initialTab).toLowerCase()
    : 'pulse';
  const rawFolderId = String(folderId || '').trim();
  const safeFolderId = /^\d+$/.test(rawFolderId) ? rawFolderId : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
${renderSharedDocumentHead({
  title: 'Radar — Pin Arbitrage Engine',
  referrerPolicy: 'no-referrer'
})}
</head>
<body
  class="bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-sans antialiased min-h-screen transition-colors duration-150"
  x-data="radarApp()"
  x-cloak>

${renderAppSidebar({
  activeNav: 'radar',
  refreshHandler: 'loadAll()',
  refreshLoadingExpr: 'isLoading'
})}

  <main
    id="main-content"
    class="transition-all duration-300 ease-in-out md:ml-64 lg:ml-72 min-h-[calc(100vh-56px)]"
    :class="isSidebarCollapsed ? 'md:!ml-20' : 'md:ml-64 lg:ml-72'">

    <div class="max-w-[1440px] mx-auto px-4 sm:px-6 lg:px-8 py-6 space-y-6">

      <!-- Header & Segmented Radar Tabs -->
      <div class="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
        <div>
          <h1 class="text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100">Workspace Radar</h1>
          <p class="text-sm text-slate-500 dark:text-slate-400 mt-1">
            Daily algorithmic pulse, tracked creators, and external domain velocity for the active workspace.
          </p>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <div class="inline-flex p-1 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-2xs" role="tablist" aria-label="Radar Views">
            <button
              type="button"
              role="tab"
              :aria-selected="activeTab === 'pulse' ? 'true' : 'false'"
              @click="setActiveTab('pulse')"
              class="px-3.5 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer flex items-center gap-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
              :class="activeTab === 'pulse' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shadow-xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">
              <i data-lucide="activity" class="w-3.5 h-3.5" aria-hidden="true"></i>
              <span>24h Pulse</span>
            </button>
            <button
              type="button"
              role="tab"
              :aria-selected="activeTab === 'creators' ? 'true' : 'false'"
              @click="setActiveTab('creators')"
              class="px-3.5 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer flex items-center gap-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
              :class="activeTab === 'creators' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shadow-xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">
              <i data-lucide="users" class="w-3.5 h-3.5" aria-hidden="true"></i>
              <span>Creator Hub</span>
            </button>
            <button
              type="button"
              role="tab"
              :aria-selected="activeTab === 'domains' ? 'true' : 'false'"
              @click="setActiveTab('domains')"
              class="px-3.5 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer flex items-center gap-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
              :class="activeTab === 'domains' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shadow-xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">
              <i data-lucide="globe" class="w-3.5 h-3.5" aria-hidden="true"></i>
              <span>Domain Radar</span>
            </button>
          </div>

          <a href="/discover" class="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold transition shadow-xs">
            <i data-lucide="sparkles" class="w-3.5 h-3.5" aria-hidden="true"></i>
            <span>Discover Trends</span>
          </a>
        </div>
      </div>

      <!-- Campaign Scope Banner -->
      <template x-if="scopedFolderId">
        <div class="flex flex-wrap items-center justify-between gap-3 px-4 py-3 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-xs">
          <div class="flex items-center gap-2 text-slate-800 dark:text-slate-200 font-medium">
            <i data-lucide="folder-kanban" class="w-4 h-4 text-slate-600 dark:text-slate-400 shrink-0" aria-hidden="true"></i>
            <span>Scoped to <strong class="font-mono" x-text="'Campaign #' + scopedFolderId"></strong></span>
          </div>
          <div class="flex items-center gap-3">
            <a :href="'/campaigns/' + encodeURIComponent(scopedFolderId)" class="font-semibold text-slate-900 dark:text-slate-100 hover:underline">Open Campaign Workspace</a>
            <a href="/radar" class="px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 font-semibold hover:bg-slate-200 dark:hover:bg-slate-700 transition">Clear scope</a>
          </div>
        </div>
      </template>

      <!-- KPI Summary Strip -->
      <div class="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 shadow-2xs">
          <div class="text-[11px] font-mono uppercase tracking-wider text-slate-500 dark:text-slate-400">Pulse Pins</div>
          <div class="mt-1.5 text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100" x-text="fmtNum(pulseSummary.total_pins)">0</div>
          <div class="mt-1 text-xs font-mono tabular-nums" :class="Number(pulseSummary.total_gain || 0) > 0 ? 'text-emerald-700 dark:text-emerald-400 font-semibold' : 'text-slate-500 dark:text-slate-400'" x-text="fmtSigned(pulseSummary.total_gain) + ' (' + timeframe + ')'">0</div>
        </div>
        <div class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 shadow-2xs">
          <div class="text-[11px] font-mono uppercase tracking-wider text-slate-500 dark:text-slate-400">Tracked Creators</div>
          <div class="mt-1.5 text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100" x-text="fmtNum(creatorsSummary.tracked_profiles)">0</div>
          <div class="mt-1 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums" x-text="fmtNum(creatorsSummary.total_pins) + ' catalog pins'">0 catalog pins</div>
        </div>
        <div class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 shadow-2xs">
          <div class="text-[11px] font-mono uppercase tracking-wider text-slate-500 dark:text-slate-400">Active Domains</div>
          <div class="mt-1.5 text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100" x-text="fmtNum(domainsSummary.total_domains)">0</div>
          <div class="mt-1 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums" x-text="domainsSummary.total_pins_is_partial ? (fmtNum(domainsSummary.total_pins) + ' pins (top ' + domainsSummary.sampled_domains_count + ')') : (fmtNum(domainsSummary.total_pins) + ' mapped pins')">0 mapped pins</div>
        </div>
        <div class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 shadow-2xs">
          <div class="text-[11px] font-mono uppercase tracking-wider text-slate-500 dark:text-slate-400">Total audience</div>
          <div class="mt-1.5 text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100" x-text="fmtNum(creatorsSummary.total_audience)">0</div>
          <div class="mt-1 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums" x-text="'Avg ' + fmtNum(creatorsSummary.avg_monthly_views) + ' impressions'">Avg 0 impressions</div>
        </div>
      </div>

      <!-- Filter & Timeframe Toolbar -->
      <div class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div class="relative flex-1 max-w-md">
          <i data-lucide="search" class="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" aria-hidden="true"></i>
          <input
            type="text"
            x-model="searchQuery"
            @input="currentPage = 1"
            placeholder="Filter pins, keywords, campaigns, @creators, or domains..."
            aria-label="Filter Radar Results"
            class="w-full pl-9 pr-3 py-2 text-xs rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-500" />
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <template x-if="activeTab === 'pulse'">
            <div class="inline-flex items-center gap-1 p-1 rounded-xl bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
              <template x-for="tf in ['24h', '5d', '7d', '10d', '15d', '30d']" :key="tf">
                <button
                  type="button"
                  @click="setTimeframe(tf)"
                  class="px-2.5 py-1 rounded-lg text-[11px] font-mono font-semibold transition cursor-pointer"
                  :class="timeframe === tf ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shadow-2xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'"
                  x-text="tf"></button>
              </template>
            </div>
          </template>

          <template x-if="activeTab === 'creators'">
            <a href="/creators" class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition">
              <span>Full Creator Ledger</span>
              <i data-lucide="arrow-up-right" class="w-3.5 h-3.5" aria-hidden="true"></i>
            </a>
          </template>

          <template x-if="activeTab === 'domains'">
            <a href="/domains" class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition">
              <span>Full Domain Studio</span>
              <i data-lucide="arrow-up-right" class="w-3.5 h-3.5" aria-hidden="true"></i>
            </a>
          </template>
        </div>
      </div>

      <!-- Error Banner -->
      <template x-if="errorMessage">
        <div role="alert" class="px-4 py-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 border-l-4 border-l-slate-900 dark:border-l-slate-100 text-xs text-slate-800 dark:text-slate-200" x-text="errorMessage"></div>
      </template>

      <!-- Degraded Telemetry Notice -->
      <template x-if="isPulseDegraded">
        <div role="status" class="flex items-start justify-between gap-3 px-4 py-3 rounded-2xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/70 text-xs text-amber-900 dark:text-amber-200">
          <div class="flex items-start gap-2.5 min-w-0">
            <i data-lucide="alert-triangle" class="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" aria-hidden="true"></i>
            <div>
              <div class="font-semibold">Degraded Pulse Telemetry</div>
              <p class="text-[11px] text-amber-800 dark:text-amber-200 mt-0.5">
                One or more background pulse queries timed out. Showing partial verified metrics; refresh to retry full telemetry.
              </p>
            </div>
          </div>
          <button
            type="button"
            @click="loadPulse()"
            class="px-2.5 py-1 rounded-lg bg-white dark:bg-slate-900 border border-amber-300 dark:border-amber-700 text-[11px] font-semibold text-amber-900 dark:text-amber-200 hover:bg-amber-100 dark:hover:bg-amber-900/40 transition shrink-0 cursor-pointer">
            Retry
          </button>
        </div>
      </template>

${compactHtmlFragment(getRadarPulsePanelHtml())}

      <!-- PANEL 2: Creator Hub -->
      <template x-if="activeTab === 'creators'">
        <div class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl overflow-hidden shadow-2xs">
          <div class="overflow-x-auto">
            <table class="w-full text-left border-collapse">
              <thead>
                <tr class="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 text-[11px] font-mono uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  <th class="px-4 py-3">Creator</th>
                  <th class="px-4 py-3 text-right">Total audience</th>
                  <th class="px-4 py-3 text-right">Impressions</th>
                  <th class="px-4 py-3 text-right">Total Pins</th>
                  <th class="px-4 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                <template x-for="creator in paginatedCreators" :key="creator.id || creator.username">
                  <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/50 transition">
                    <td class="px-4 py-3">
                      <div class="flex items-center gap-3">
                        <template x-if="safeImg(creator.avatar_url)">
                          <img :src="safeImg(creator.avatar_url)" alt="" loading="lazy" referrerpolicy="no-referrer" class="w-9 h-9 rounded-full object-cover border border-slate-200 dark:border-slate-700 shrink-0" />
                        </template>
                        <div class="min-w-0">
                          <a :href="'/creators/@' + encodeURIComponent(cleanHandle(creator.username))" class="font-mono font-semibold text-slate-900 dark:text-slate-100 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 rounded" x-text="'@' + cleanHandle(creator.username)"></a>
                          <div class="text-[11px] text-slate-500 dark:text-slate-400 truncate" x-text="decodeTitle(creator.display_name || creator.full_name || creator.website_url || creator.domain || '')"></div>
                        </div>
                      </div>
                    </td>
                    <td class="px-4 py-3 text-right font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100" x-text="fmtNum(creator.monthly_reach ?? creator.total_audience ?? creator.follower_count ?? creator.followers)"></td>
                    <td class="px-4 py-3 text-right font-mono tabular-nums text-slate-600 dark:text-slate-400" x-text="fmtNum(creator.profile_views ?? creator.monthly_views)"></td>
                    <td class="px-4 py-3 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300" x-text="fmtNum(creator.total_pins)"></td>
                    <td class="px-4 py-3 text-right whitespace-nowrap">
                      <button
                        type="button"
                        @click="toggleWatchlist('creator', cleanHandle(creator.username), decodeTitle(creator.display_name || creator.full_name || '') || ('@' + cleanHandle(creator.username)), 'metrics_only')"
                        class="px-2.5 py-1 rounded-lg border text-[11px] font-semibold transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                        :class="isWatched('creator', cleanHandle(creator.username)) ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100' : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'"
                        x-text="isWatched('creator', cleanHandle(creator.username)) ? 'Watchlisted' : '+ Watchlist'"></button>
                    </td>
                  </tr>
                </template>
              </tbody>
            </table>
          </div>
${compactHtmlFragment(renderRadarPaginationBar('filteredCreators.length', 'Creator hub pagination'))}
          <template x-if="!isLoading && filteredCreators.length === 0">
            <div class="p-10 text-center text-sm text-slate-500 dark:text-slate-400">
              No tracked creators found. Add creators directly in <a href="/watchlist" class="text-slate-900 dark:text-slate-100 font-semibold underline">Watchlist</a>.
            </div>
          </template>
        </div>
      </template>

      <!-- PANEL 3: Domain Radar -->
      <template x-if="activeTab === 'domains'">
        <div class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl overflow-hidden shadow-2xs">
          <div class="overflow-x-auto">
            <table class="w-full text-left border-collapse">
              <thead>
                <tr class="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 text-[11px] font-mono uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  <th class="px-4 py-3">Domain</th>
                  <th class="px-4 py-3 text-right">Pins</th>
                  <th class="px-4 py-3 text-right">Total Saves</th>
                  <th class="px-4 py-3 text-right">24h Gain</th>
                  <th class="px-4 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                <template x-for="dom in paginatedDomains" :key="dom.domain || dom.clean_domain">
                  <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/50 transition">
                    <td class="px-4 py-3">
                      <a :href="'/domains/' + encodeURIComponent(dom.domain || dom.clean_domain || '')" class="font-mono font-semibold text-slate-900 dark:text-slate-100 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 rounded" x-text="dom.domain || dom.clean_domain"></a>
                    </td>
                    <td class="px-4 py-3 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300" x-text="fmtNum(dom.pin_count ?? dom.total_pins)"></td>
                    <td class="px-4 py-3 text-right font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100" x-text="fmtNum(dom.total_saves ?? dom.total_repins)"></td>
                    <td class="px-4 py-3 text-right font-mono tabular-nums font-semibold">
                      <span
                        class="inline-flex items-center px-1.5 py-0.5 rounded-md text-[11px]"
                        :class="domainGain(dom) !== null && domainGain(dom) > 0 ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400'"
                        x-text="fmtSigned(domainGain(dom))"></span>
                    </td>
                    <td class="px-4 py-3 text-right whitespace-nowrap">
                      <button
                        type="button"
                        x-show="!isOrganicDomain(dom.domain || dom.clean_domain)"
                        @click="toggleWatchlist('domain', dom.domain || dom.clean_domain, dom.domain || dom.clean_domain)"
                        class="px-2.5 py-1 rounded-lg border text-[11px] font-semibold transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                        :class="isWatched('domain', dom.domain || dom.clean_domain) ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100' : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'"
                        x-text="isWatched('domain', dom.domain || dom.clean_domain) ? 'Watchlisted' : '+ Watchlist'"></button>
                    </td>
                  </tr>
                </template>
              </tbody>
            </table>
          </div>
${compactHtmlFragment(renderRadarPaginationBar('filteredDomains.length', 'Domain radar pagination'))}
          <template x-if="!isLoading && filteredDomains.length === 0">
            <div class="p-10 text-center text-sm text-slate-500 dark:text-slate-400">
              No domains captured yet in this workspace.
            </div>
          </template>
        </div>
      </template>

    </div>
  </main>

${renderPageBootstrapScript({ initialTab: safeTab, folderId: safeFolderId })}
${renderClientJsScriptTag('radar')}
</body>
</html>`;
}
