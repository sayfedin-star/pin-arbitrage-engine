/**
 * Domain Radar Leaderboard View (KPI Strip, Control Bar & 6-Column Domain Table)
 * (`src/ui/domains/domains-leaderboard-view.mjs`)
 */

import { getDomainsLeaderboardControlsHtml } from './domains-leaderboard-controls.mjs';
import { getDomainsLeaderboardRowHtml } from './domains-leaderboard-row.mjs';

export function getDomainsLeaderboardViewHtml({ hasInitialDomain = false } = {}) {
  return `    <!-- DOMAIN RADAR LEADERBOARD VIEW -->
    <div x-show="!isDossierOpen" class="flex flex-col gap-6" ${hasInitialDomain ? 'style="display:none;"' : ''}>

${getDomainsLeaderboardControlsHtml()}

    <!-- DOMAINS LEADERBOARD TABLE (6 COLUMNS) -->
    <div class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl overflow-hidden shadow-xs flex flex-col">
      <!-- Table Header Bar -->
      <div class="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between flex-wrap gap-2">
        <div class="flex items-center gap-2">
          <i data-lucide="trophy" class="w-4 h-4 text-slate-500 dark:text-slate-400 shrink-0" aria-hidden="true"></i>
          <h2 class="text-sm font-bold text-slate-900 dark:text-slate-100 tracking-tight">Domain Leaderboard</h2>
          <span class="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums" x-text="'(' + formatNumber(totalDomains) + ' matching)'"></span>
        </div>
        <div class="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums" x-text="'Page ' + currentPage + ' of ' + totalPages"></div>
      </div>

      <!-- Global Age Verification Active Banner -->
      <template x-if="globalEnriching">
        <div class="px-5 py-3 bg-slate-50 dark:bg-slate-950 border-b border-slate-200 dark:border-slate-800 flex flex-col gap-2">
          <div class="flex items-center justify-between text-xs font-mono tabular-nums flex-wrap gap-2">
            <div class="flex items-center gap-2">
              <i data-lucide="loader-2" class="w-3.5 h-3.5 animate-spin text-slate-600 dark:text-slate-300 shrink-0" aria-hidden="true"></i>
              <span class="font-bold text-slate-900 dark:text-slate-100">WHOIS Verification In Progress:</span>
              <span class="text-slate-600 dark:text-slate-300" x-text="formatNumber(globalStats.checked_domains) + ' / ' + formatNumber(globalStats.total_domains) + ' (' + (globalStats.percent_complete || 0) + '%)'"></span>
            </div>
            <div class="flex items-center gap-3">
              <span class="text-slate-700 dark:text-slate-300 font-semibold" x-text="formatNumber(globalStats.resolved_domains) + ' resolved'"></span>
              <span class="text-slate-500 dark:text-slate-400" x-text="formatNumber(globalStats.failed_domains) + ' shielded'"></span>
              <span class="text-slate-500 dark:text-slate-400" x-text="formatNumber(globalStats.unchecked_domains) + ' remaining'"></span>
              <button type="button" @click="stopGlobalEnrichment()"
                      class="px-2.5 py-1 rounded-lg bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 text-[11px] font-semibold transition inline-flex items-center gap-1 cursor-pointer">
                <i data-lucide="pause" class="w-3 h-3 shrink-0" aria-hidden="true"></i>
                <span>Pause</span>
              </button>
            </div>
          </div>
          <div class="w-full bg-slate-200 dark:bg-slate-800 h-1.5 rounded-full overflow-hidden">
            <div class="bg-slate-900 dark:bg-slate-100 h-full transition-all duration-500"
                 :style="'width: ' + (globalStats.percent_complete || 0) + '%'"></div>
          </div>
        </div>
      </template>

      <!-- Global Ads Verification Active Banner -->
      <template x-if="globalAdsEnriching">
        <div class="px-5 py-3 bg-slate-50 dark:bg-slate-950 border-b border-slate-200 dark:border-slate-800 flex flex-col gap-2">
          <div class="flex items-center justify-between text-xs font-mono tabular-nums flex-wrap gap-2">
            <div class="flex items-center gap-2">
              <i data-lucide="loader-2" class="w-3.5 h-3.5 animate-spin text-slate-600 dark:text-slate-300 shrink-0" aria-hidden="true"></i>
              <span class="font-bold text-slate-900 dark:text-slate-100">Ads.txt Verification In Progress:</span>
              <span class="text-slate-600 dark:text-slate-300" x-text="formatNumber(globalAdsStats.checked_domains) + ' / ' + formatNumber(globalAdsStats.total_domains) + ' (' + (globalAdsStats.percent_complete || 0) + '%)'"></span>
            </div>
            <div class="flex items-center gap-2.5 flex-wrap text-slate-600 dark:text-slate-300">
              <span x-text="formatNumber(globalAdsStats.raptive_count) + ' Raptive'"></span>
              <span x-text="formatNumber(globalAdsStats.mediavine_count) + ' Mediavine'"></span>
              <span x-text="formatNumber(globalAdsStats.journey_count) + ' Journey'"></span>
              <span x-text="formatNumber(globalAdsStats.adsense_count) + ' AdSense'"></span>
              <span class="text-slate-500 dark:text-slate-400" x-text="formatNumber(globalAdsStats.unchecked_domains) + ' remaining'"></span>
              <button type="button" @click="stopGlobalAdsEnrichment()"
                      class="px-2.5 py-1 rounded-lg bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 text-[11px] font-semibold transition inline-flex items-center gap-1 cursor-pointer">
                <i data-lucide="pause" class="w-3 h-3 shrink-0" aria-hidden="true"></i>
                <span>Pause</span>
              </button>
            </div>
          </div>
          <div class="w-full bg-slate-200 dark:bg-slate-800 h-1.5 rounded-full overflow-hidden">
            <div class="bg-slate-900 dark:bg-slate-100 h-full transition-all duration-500"
                 :style="'width: ' + (globalAdsStats.percent_complete || 0) + '%'"></div>
          </div>
        </div>
      </template>

      <!-- Table Element (Strictly 6 Columns) -->
      <div class="overflow-x-auto">
        <table class="w-full text-left text-xs border-collapse min-w-[980px]">
          <thead>
            <tr class="bg-slate-50 dark:bg-slate-950/60 text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800 font-mono tabular-nums text-[11px] uppercase select-none">
              <th @click="toggleSortColumn('domain')" role="button" tabindex="0"
                  @keydown.enter.prevent="toggleSortColumn('domain')" @keydown.space.prevent="toggleSortColumn('domain')"
                  class="py-3 px-4 font-semibold cursor-pointer hover:text-slate-900 dark:hover:text-slate-100 transition-colors">
                <span># &amp; Domain</span>
                <span x-show="sortBy === 'domain_asc' || sortBy === 'domain_desc'" class="ml-1" x-text="sortBy === 'domain_asc' ? 'ASC' : 'DESC'"></span>
              </th>
              <th class="py-3 px-4 font-semibold">Ad Network</th>
              <th @click="toggleSortColumn('pins_count')" role="button" tabindex="0"
                  @keydown.enter.prevent="toggleSortColumn('pins_count')" @keydown.space.prevent="toggleSortColumn('pins_count')"
                  class="py-3 px-4 font-semibold cursor-pointer hover:text-slate-900 dark:hover:text-slate-100 transition-colors">
                Pins &amp; Multiplier
              </th>
              <th @click="toggleSortColumn('visibility')" role="button" tabindex="0"
                  @keydown.enter.prevent="toggleSortColumn('visibility')" @keydown.space.prevent="toggleSortColumn('visibility')"
                  class="py-3 px-4 font-semibold cursor-pointer hover:text-slate-900 dark:hover:text-slate-100 transition-colors">
                SERP Distribution
              </th>
              <th @click="toggleSortColumn('saves')" role="button" tabindex="0"
                  @keydown.enter.prevent="toggleSortColumn('saves')" @keydown.space.prevent="toggleSortColumn('saves')"
                  class="py-3 px-4 font-semibold cursor-pointer hover:text-slate-900 dark:hover:text-slate-100 transition-colors">
                Saves &amp; Total Daily Velocity
              </th>
              <th class="py-3 px-4 font-semibold">Creators &amp; Actions</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-100 dark:divide-slate-800/80 text-slate-700 dark:text-slate-200">
            <!-- Loading Row -->
            <template x-if="loading">
              <tr>
                <td colspan="6" class="py-12 text-center text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                  <div class="inline-flex items-center gap-2">
                    <i data-lucide="loader-2" class="w-4 h-4 animate-spin shrink-0" aria-hidden="true"></i>
                    <span>Loading domain leaderboard...</span>
                  </div>
                </td>
              </tr>
            </template>

            <!-- Error Row -->
            <template x-if="!loading && loadError">
              <tr>
                <td colspan="6" class="py-12 text-center font-mono tabular-nums">
                  <div class="flex flex-col items-center gap-2">
                    <i data-lucide="alert-triangle" class="w-6 h-6 text-slate-500 dark:text-slate-400" aria-hidden="true"></i>
                    <span class="font-semibold text-slate-800 dark:text-slate-200" x-text="loadError"></span>
                    <button type="button" @click="loadDomains(false)"
                            class="px-3.5 py-1.5 rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold font-sans transition mt-1 inline-flex items-center gap-1.5 cursor-pointer">
                      <i data-lucide="refresh-cw" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i>
                      <span>Retry Loading</span>
                    </button>
                  </div>
                </td>
              </tr>
            </template>

            <!-- Empty Row -->
            <template x-if="!loading && !loadError && visibleDomains().length === 0">
              <tr>
                <td colspan="6" class="py-12 text-center text-slate-500 dark:text-slate-400">
                  <div class="flex flex-col items-center gap-2">
                    <i data-lucide="search" class="w-6 h-6 text-slate-400" aria-hidden="true"></i>
                    <span class="font-semibold text-slate-700 dark:text-slate-300">No domains match the selected filters</span>
                    <button type="button" @click="resetFilters()" class="text-xs font-semibold text-slate-900 dark:text-slate-100 underline cursor-pointer">Reset all filters</button>
                  </div>
                </td>
              </tr>
            </template>

${getDomainsLeaderboardRowHtml()}
          </tbody>
        </table>
      </div>

      <!-- Pagination Footer -->
      <div class="px-5 py-3.5 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between flex-wrap gap-2 text-xs text-slate-500 dark:text-slate-400">
        <div class="flex items-center gap-2 font-mono tabular-nums">
          <span>Showing</span>
          <span class="font-bold text-slate-900 dark:text-slate-100" x-text="(totalDomains > 0 ? Math.min(totalDomains, ((currentPage - 1) * limit) + 1) : 0) + ' - ' + Math.min(totalDomains, currentPage * limit)"></span>
          <span>of</span>
          <span class="font-bold text-slate-900 dark:text-slate-100" x-text="formatNumber(totalDomains)"></span>
        </div>

        <div class="flex items-center gap-2">
          <button type="button" @click="changePage(currentPage - 1)"
                  :disabled="currentPage <= 1 || loading"
                  class="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 text-xs font-semibold disabled:opacity-40 disabled:cursor-not-allowed transition inline-flex items-center gap-1 cursor-pointer">
            <i data-lucide="arrow-left" class="w-3 h-3" aria-hidden="true"></i>
            <span>Previous</span>
          </button>
          <span class="font-mono tabular-nums text-xs text-slate-700 dark:text-slate-300 font-bold px-2" x-text="currentPage + ' / ' + totalPages"></span>
          <button type="button" @click="changePage(currentPage + 1)"
                  :disabled="currentPage >= totalPages || loading"
                  class="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 text-xs font-semibold disabled:opacity-40 disabled:cursor-not-allowed transition inline-flex items-center gap-1 cursor-pointer">
            <span>Next</span>
            <i data-lucide="arrow-right" class="w-3 h-3" aria-hidden="true"></i>
          </button>
        </div>
      </div>
    </div>
    </div>
    <!-- END DOMAIN RADAR LEADERBOARD VIEW -->
`;
}
