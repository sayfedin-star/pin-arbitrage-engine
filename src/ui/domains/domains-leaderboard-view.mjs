/**
 * Domain Radar Leaderboard View — Executive KPI Strip, 2-Tier Control Bar & 6-Column Domain Table
 * (`src/ui/domains/domains-leaderboard-view.mjs`)
 */

import { getDomainsLeaderboardRowHtml } from './domains-leaderboard-row.mjs';

const KPI_INTERACTIVE = 'pae-card p-4 flex flex-col gap-1 cursor-pointer transition hover:border-slate-400 dark:hover:border-slate-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500';
const ACTIVE_RING = "border-slate-900 dark:border-slate-100 ring-1 ring-slate-900/15 dark:ring-slate-100/20";
const INACTIVE_BORDER = "border-slate-200 dark:border-slate-800";
const FILTER_SEL = 'pae-input w-full bg-slate-50 dark:bg-slate-950 rounded-lg px-2 py-1.5 font-medium cursor-pointer';
const SEG_BTN = 'px-2.5 py-1 rounded-lg font-medium transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500';
const SEG_ON = 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold shadow-2xs';
const SEG_OFF = 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100';
const ACT_ITEM = 'px-3.5 py-2 text-left hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 disabled:opacity-40 transition flex items-center justify-between cursor-pointer';
const SORT_TH = 'py-3 px-4 font-semibold cursor-pointer hover:text-slate-900 dark:hover:text-slate-100 transition-colors';

function renderDomainTypeBtn(key, label, title = '') {
  return `<button type="button" @click="setDomainTypeFilter('${key}')" :aria-pressed="domainTypeFilter === '${key}'" class="${SEG_BTN}" :class="domainTypeFilter === '${key}' ? '${SEG_ON}' : '${SEG_OFF}'"${title ? ` title="${title}"` : ''}>${label}</button>`;
}

function renderFilterSelect(model, ariaLabel, changeExpr, options, activeExpr = '') {
  const clsAttr = activeExpr ? ` :class="${activeExpr} ? 'border-slate-900 dark:border-slate-100' : ''"` : '';
  const optsHtml = options.map(([val, text]) => `<option value="${val}">${text}</option>`).join('');
  return `<div><select x-model="${model}" aria-label="${ariaLabel}" @change="${changeExpr}" class="${FILTER_SEL}"${clsAttr}>${optsHtml}</select></div>`;
}

function renderDomainsLeaderboardControlsHtml() {
  return `    <!-- TOP 4 EXECUTIVE KPI CARDS -->
    <div class="grid grid-cols-2 lg:grid-cols-4 gap-3.5">
      <div @click="resetFilters()" role="button" tabindex="0" @keydown.enter.prevent="resetFilters()" @keydown.space.prevent="resetFilters()" class="${KPI_INTERACTIVE}" :class="!hasActiveFilters() ? '${ACTIVE_RING}' : '${INACTIVE_BORDER}'" title="Reset filters and view all domains">
        <div class="flex items-center justify-between pae-muted"><span class="text-[10px] pae-num uppercase tracking-wider font-semibold">Ranked Domains</span><i data-lucide="globe" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i></div>
        <span class="text-2xl font-bold pae-num pae-text" x-text="formatNumber(overview.total_domains)">0</span>
        <span class="text-[11px] pae-muted">Indexed domains (click to reset)</span>
      </div>

      <div class="pae-card p-4 flex flex-col gap-1">
        <div class="flex items-center justify-between pae-muted"><span class="text-[10px] pae-num uppercase tracking-wider font-semibold">Top-5 Share</span><i data-lucide="trophy" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i></div>
        <span class="text-2xl font-bold pae-num pae-text" x-text="(overview.top5_monopoly_pct || 0) + '%'">0%</span>
        <div class="w-full bg-slate-100 dark:bg-slate-800 rounded-full h-1.5 mt-1 overflow-hidden"><div class="bg-slate-900 dark:bg-slate-100 h-1.5 rounded-full transition-all duration-500" :style="'width: ' + Math.min(100, overview.top5_monopoly_pct || 0) + '%'"></div></div>
      </div>

      <div @click="ageFilter = (ageFilter === 'le_2' ? 'all' : 'le_2'); applyModularFilter()" role="button" tabindex="0" @keydown.enter.prevent="ageFilter = (ageFilter === 'le_2' ? 'all' : 'le_2'); applyModularFilter()" @keydown.space.prevent="ageFilter = (ageFilter === 'le_2' ? 'all' : 'le_2'); applyModularFilter()" class="${KPI_INTERACTIVE}" :class="ageFilter === 'le_2' ? '${ACTIVE_RING}' : '${INACTIVE_BORDER}'">
        <div class="flex items-center justify-between pae-muted"><span class="text-[10px] pae-num uppercase tracking-wider font-semibold">Young Domains (&lt; 2y)</span><i data-lucide="sprout" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i></div>
        <span class="text-2xl font-bold pae-num pae-text" x-text="formatNumber(overview.baby_giants_count)">0</span>
        <span class="text-[11px] pae-muted">&lt; 2y with Top 10 or 1k+ saves</span>
      </div>

      <div @click="sizeFilter = (sizeFilter === 'mult_ge_3' ? 'all' : 'mult_ge_3'); applyModularFilter()" role="button" tabindex="0" @keydown.enter.prevent="sizeFilter = (sizeFilter === 'mult_ge_3' ? 'all' : 'mult_ge_3'); applyModularFilter()" @keydown.space.prevent="sizeFilter = (sizeFilter === 'mult_ge_3' ? 'all' : 'mult_ge_3'); applyModularFilter()" class="${KPI_INTERACTIVE}" :class="sizeFilter === 'mult_ge_3' ? '${ACTIVE_RING}' : '${INACTIVE_BORDER}'" title="Filter by high multipliers (3.0x+ pins per URL)">
        <div class="flex items-center justify-between pae-muted"><span class="text-[10px] pae-num uppercase tracking-wider font-semibold">Avg Pins / URL</span><i data-lucide="repeat" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i></div>
        <span class="text-2xl font-bold pae-num pae-text" x-text="formatPinsPerUrl(overview.avg_pins_per_url, 'x')">&mdash;</span>
        <span class="text-[11px] pae-muted">Click for 3x+ multipliers</span>
      </div>
    </div>

    <!-- 2-TIER CALM SLATE CONTROL BAR -->
    <div class="pae-card p-3 flex flex-col gap-2.5">
      <div class="flex items-center justify-between flex-wrap gap-2">
        <div class="flex items-center gap-2 flex-wrap">
          <div class="relative w-48 sm:w-56">
            <input type="text" x-model="searchQuery" @input.debounce.400ms="applySearch()" placeholder="Search domain..." aria-label="Search domains" class="pae-input pae-num w-full bg-slate-50 dark:bg-slate-950 pl-8 pr-7 py-1.5">
            <i data-lucide="search" class="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2 pointer-events-none" aria-hidden="true"></i>
            <button x-show="searchQuery" type="button" aria-label="Clear domain search" @click="searchQuery = ''; applySearch()" class="absolute right-2 top-1.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 p-0.5 cursor-pointer"><i data-lucide="x" class="w-3 h-3" aria-hidden="true"></i></button>
          </div>
          <div role="group" aria-label="Domain source filter" class="inline-flex items-center pae-panel p-0.5 text-xs">
            ${renderDomainTypeBtn('all', 'All')}
            ${renderDomainTypeBtn('external', 'External Domains', 'Show all external websites and platforms (excludes organic linkless pins)')}
            ${renderDomainTypeBtn('linkless', 'Linkless', 'Show organic direct uploads with no outbound domain link')}
          </div>
        </div>

        <div class="flex items-center gap-2" x-data="{ actionsOpen: false }" @click.away="actionsOpen = false">
          <div class="relative">
            <button type="button" @click="actionsOpen = !actionsOpen" :aria-expanded="actionsOpen" class="pae-btn px-3 py-1.5 font-semibold shadow-2xs">
              <span>Actions</span>
              <i data-lucide="chevron-down" class="w-3.5 h-3.5 transition-transform duration-150" :class="actionsOpen ? 'rotate-180' : ''" aria-hidden="true"></i>
              <template x-if="globalEnriching || globalAdsEnriching || batchEnriching || batchAdsEnriching || exportingCsv">
                <span class="w-2 h-2 rounded-full bg-slate-900 dark:bg-slate-100 animate-pulse" aria-hidden="true"></span>
              </template>
            </button>

            <div x-show="actionsOpen" x-cloak x-transition:enter="transition ease-out duration-100" x-transition:enter-start="transform opacity-0 scale-95" x-transition:enter-end="transform opacity-100 scale-100" x-transition:leave="transition ease-in duration-75" x-transition:leave-start="transform opacity-100 scale-100" x-transition:leave-end="transform opacity-0 scale-95" class="absolute right-0 mt-1.5 w-56 pae-card shadow-xl py-1.5 z-40 text-xs flex flex-col font-medium">
              <button type="button" @click="batchEnrichVisible(); actionsOpen = false" :disabled="batchEnriching || globalEnriching" class="${ACT_ITEM}"><span>Verify Page WHOIS</span><span x-show="batchEnriching" class="inline-flex"><i data-lucide="loader-2" class="w-3 h-3 animate-spin" aria-hidden="true"></i></span></button>
              <button type="button" @click="batchEnrichAdsVisible(); actionsOpen = false" :disabled="batchAdsEnriching || globalAdsEnriching" class="${ACT_ITEM}"><span>Scan Page Ads.txt</span><span x-show="batchAdsEnriching" class="inline-flex"><i data-lucide="loader-2" class="w-3 h-3 animate-spin" aria-hidden="true"></i></span></button>
              <div class="h-px bg-slate-100 dark:bg-slate-800 my-1"></div>
              <button type="button" @click="toggleGlobalEnrichment(); actionsOpen = false" class="${ACT_ITEM}"><span x-text="globalEnriching ? 'Pause Auto-Age' : 'Auto-Verify All Ages'">Auto-Verify All Ages</span><span x-show="globalEnriching" class="text-[10px] pae-muted pae-num font-bold" x-text="(globalStats.percent_complete || 0) + '%'"></span></button>
              <button type="button" @click="toggleGlobalAdsEnrichment(); actionsOpen = false" class="${ACT_ITEM}"><span x-text="globalAdsEnriching ? 'Pause Auto-Ads' : 'Auto-Verify All Ads'">Auto-Verify All Ads</span><span x-show="globalAdsEnriching" class="text-[10px] pae-muted pae-num font-bold" x-text="(globalAdsStats.percent_complete || 0) + '%'"></span></button>
              <div class="h-px bg-slate-100 dark:bg-slate-800 my-1"></div>
              <button type="button" @click="downloadDomainsCsv(); actionsOpen = false" :disabled="exportingCsv" class="${ACT_ITEM}"><span x-text="exportingCsv ? 'Exporting CSV...' : 'Export CSV'">Export CSV</span><span x-show="exportingCsv" class="inline-flex"><i data-lucide="loader-2" class="w-3 h-3 animate-spin" aria-hidden="true"></i></span><span x-show="!exportingCsv" class="text-[10px] text-slate-400 pae-num">.csv</span></button>
            </div>
          </div>
        </div>
      </div>

      <div class="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-2 border-t border-slate-100 dark:border-slate-800 items-center" :class="scopedFolderId ? 'lg:grid-cols-7' : 'lg:grid-cols-4'">
        ${renderFilterSelect('selectedAdNetwork', 'Filter by ad network', 'loadDomains(true)', [
          ['all', 'All Ad Networks'], ['raptive', 'Raptive'], ['mediavine', 'Mediavine'], ['journey', 'Journey'],
          ['ezoic', 'Ezoic'], ['hbagency', 'HBAgency'], ['adsense', 'AdSense'], ['affiliate_only', 'Affiliate Only'],
          ['switched', 'Switched Network'], ['unchecked', 'Unchecked']
        ], "selectedAdNetwork !== 'all'")}
        <template x-if="!scopedFolderId">
          <div>
            <select x-model="selectedFolderId" aria-label="Filter by campaign folder" @change="loadDomains(true)" class="${FILTER_SEL}" :class="selectedFolderId ? 'border-slate-900 dark:border-slate-100' : ''">
              <option value="">All Folders</option>
              <template x-for="f in folders" :key="f.id"><option :value="String(f.id)" :selected="String(f.id) === String(selectedFolderId)" x-text="f.name + ' (' + (f.item_count || f.keyword_count || 0) + ')'"></option></template>
            </select>
          </div>
        </template>
        ${renderFilterSelect('ageFilter', 'Filter by domain age', 'applyModularFilter()', [
          ['all', 'Any Age'], ['le_0_5', '6m or less'], ['le_1', '1y or less'], ['le_2', '2y or less (Young)'],
          ['le_3', '3y or less'], ['le_5', '5y or less'], ['gt_5', 'Over 5y'], ['verified', 'Verified Only'], ['unchecked', 'Unchecked']
        ], "ageFilter !== 'all'")}
        ${renderFilterSelect('rankFilter', 'Filter by SERP rank', 'applyModularFilter()', [
          ['all', 'Any Rank'], ['top3', 'Top 3'], ['top5', 'Top 5'], ['top10', 'Top 10'], ['top20', 'Top 20'],
          ['displaced', 'Displaced'], ['bleeding', 'Decaying (30%+)']
        ], "rankFilter !== 'all'")}
        ${renderFilterSelect('savesFilter', 'Filter by cumulative saves', 'applyModularFilter()', [
          ['all', 'Any Saves'], ['ge_500', '500+ saves'], ['ge_1k', '1k+ saves'], ['ge_5k', '5k+ saves'], ['ge_10k', '10k+ saves'], ['ge_50k', '50k+ saves']
        ], "savesFilter !== 'all'")}
        ${renderFilterSelect('velocityFilter', 'Filter by daily velocity', 'applyModularFilter()', [
          ['all', 'Any Daily Velocity'], ['vel_5', '+5/d+'], ['vel_20', '+20/d+'], ['vel_50', '+50/d+'], ['vel_100', '+100/d+']
        ], "velocityFilter !== 'all'")}
        ${renderFilterSelect('sortBy', 'Sort domains by', 'loadDomains(true)', [
          ['visibility', 'Sort: Visibility'], ['age_asc', 'Sort: Youngest'], ['pins_count', 'Sort: Pins'], ['saves', 'Sort: Saves'],
          ['velocity', 'Sort: Total Daily Velocity'], ['avg_rank', 'Sort: Best Rank'], ['multiplier', 'Sort: Multiplier'],
          ['domain_asc', 'Sort: Domain (A-Z)'], ['domain_desc', 'Sort: Domain (Z-A)']
        ])}
        <div class="flex items-center justify-between gap-1.5">
          <button @click="setLogicMode(logicMode === 'and' ? 'or' : 'and')" type="button" class="px-2.5 py-1.5 rounded-lg text-[10px] pae-num font-bold transition border cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500" :class="logicMode === 'and' ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100' : 'bg-slate-100 text-slate-700 border-slate-300 dark:bg-slate-800 dark:text-slate-200 dark:border-slate-700'" :title="'Filter match logic: ' + logicMode.toUpperCase() + '. Click to switch.'"><span x-text="logicMode.toUpperCase()">AND</span></button>
          <template x-if="hasActiveFilters()">
            <button type="button" @click="resetFilters()" class="text-xs font-semibold text-slate-700 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white underline pae-num cursor-pointer">Reset</button>
          </template>
        </div>
      </div>
    </div>`;
}

export function getDomainsLeaderboardViewHtml({ hasInitialDomain = false } = {}) {
  return `    <!-- DOMAIN RADAR LEADERBOARD VIEW -->
    <div x-show="!isDossierOpen" class="flex flex-col gap-6" ${hasInitialDomain ? 'style="display:none;"' : ''}>

${renderDomainsLeaderboardControlsHtml()}

    <!-- DOMAINS LEADERBOARD TABLE (6 COLUMNS) -->
    <div class="pae-card overflow-hidden flex flex-col">
      <div class="px-5 py-4 border-b pae-border flex items-center justify-between flex-wrap gap-2">
        <div class="flex items-center gap-2">
          <i data-lucide="trophy" class="w-4 h-4 pae-muted shrink-0" aria-hidden="true"></i>
          <h2 class="text-sm font-bold pae-text tracking-tight">Domain Leaderboard</h2>
          <span class="text-xs pae-muted pae-num" x-text="'(' + formatNumber(totalDomains) + ' matching)'"></span>
        </div>
        <div class="text-xs pae-muted pae-num" x-text="'Page ' + currentPage + ' of ' + totalPages"></div>
      </div>

      <template x-if="globalEnriching">
        <div class="px-5 py-3 bg-slate-50 dark:bg-slate-950 border-b pae-border flex flex-col gap-2">
          <div class="flex items-center justify-between text-xs pae-num flex-wrap gap-2">
            <div class="flex items-center gap-2">
              <i data-lucide="loader-2" class="w-3.5 h-3.5 animate-spin text-slate-600 dark:text-slate-300 shrink-0" aria-hidden="true"></i>
              <span class="font-bold pae-text">WHOIS Verification In Progress:</span>
              <span class="text-slate-600 dark:text-slate-300" x-text="formatNumber(globalStats.checked_domains) + ' / ' + formatNumber(globalStats.total_domains) + ' (' + (globalStats.percent_complete || 0) + '%)'"></span>
            </div>
            <div class="flex items-center gap-3">
              <span class="text-slate-700 dark:text-slate-300 font-semibold" x-text="formatNumber(globalStats.resolved_domains) + ' resolved'"></span>
              <span class="pae-muted" x-text="formatNumber(globalStats.failed_domains) + ' shielded'"></span>
              <span class="pae-muted" x-text="formatNumber(globalStats.unchecked_domains) + ' remaining'"></span>
              <button type="button" @click="stopGlobalEnrichment()" class="pae-btn px-2.5 py-1 rounded-lg text-[11px] font-semibold gap-1"><i data-lucide="pause" class="w-3 h-3 shrink-0" aria-hidden="true"></i><span>Pause</span></button>
            </div>
          </div>
          <div class="w-full bg-slate-200 dark:bg-slate-800 h-1.5 rounded-full overflow-hidden"><div class="bg-slate-900 dark:bg-slate-100 h-full transition-all duration-500" :style="'width: ' + (globalStats.percent_complete || 0) + '%'"></div></div>
        </div>
      </template>

      <template x-if="globalAdsEnriching">
        <div class="px-5 py-3 bg-slate-50 dark:bg-slate-950 border-b pae-border flex flex-col gap-2">
          <div class="flex items-center justify-between text-xs pae-num flex-wrap gap-2">
            <div class="flex items-center gap-2">
              <i data-lucide="loader-2" class="w-3.5 h-3.5 animate-spin text-slate-600 dark:text-slate-300 shrink-0" aria-hidden="true"></i>
              <span class="font-bold pae-text">Ads.txt Verification In Progress:</span>
              <span class="text-slate-600 dark:text-slate-300" x-text="formatNumber(globalAdsStats.checked_domains) + ' / ' + formatNumber(globalAdsStats.total_domains) + ' (' + (globalAdsStats.percent_complete || 0) + '%)'"></span>
            </div>
            <div class="flex items-center gap-2.5 flex-wrap text-slate-600 dark:text-slate-300">
              <span x-text="formatNumber(globalAdsStats.raptive_count) + ' Raptive'"></span>
              <span x-text="formatNumber(globalAdsStats.mediavine_count) + ' Mediavine'"></span>
              <span x-text="formatNumber(globalAdsStats.journey_count) + ' Journey'"></span>
              <span x-text="formatNumber(globalAdsStats.adsense_count) + ' AdSense'"></span>
              <span class="pae-muted" x-text="formatNumber(globalAdsStats.unchecked_domains) + ' remaining'"></span>
              <button type="button" @click="stopGlobalAdsEnrichment()" class="pae-btn px-2.5 py-1 rounded-lg text-[11px] font-semibold gap-1"><i data-lucide="pause" class="w-3 h-3 shrink-0" aria-hidden="true"></i><span>Pause</span></button>
            </div>
          </div>
          <div class="w-full bg-slate-200 dark:bg-slate-800 h-1.5 rounded-full overflow-hidden"><div class="bg-slate-900 dark:bg-slate-100 h-full transition-all duration-500" :style="'width: ' + (globalAdsStats.percent_complete || 0) + '%'"></div></div>
        </div>
      </template>

      <div class="overflow-x-auto">
        <table class="w-full text-left text-xs border-collapse min-w-[980px]">
          <thead>
            <tr class="bg-slate-50 dark:bg-slate-950/60 pae-muted border-b pae-border pae-num text-[11px] uppercase select-none">
              <th @click="toggleSortColumn('domain')" role="button" tabindex="0" @keydown.enter.prevent="toggleSortColumn('domain')" @keydown.space.prevent="toggleSortColumn('domain')" class="${SORT_TH}"><span># &amp; Domain</span><span x-show="sortBy === 'domain_asc' || sortBy === 'domain_desc'" class="ml-1" x-text="sortBy === 'domain_asc' ? 'ASC' : 'DESC'"></span></th>
              <th class="py-3 px-4 font-semibold">Ad Network</th>
              <th @click="toggleSortColumn('pins_count')" role="button" tabindex="0" @keydown.enter.prevent="toggleSortColumn('pins_count')" @keydown.space.prevent="toggleSortColumn('pins_count')" class="${SORT_TH}">Pins &amp; Multiplier</th>
              <th @click="toggleSortColumn('visibility')" role="button" tabindex="0" @keydown.enter.prevent="toggleSortColumn('visibility')" @keydown.space.prevent="toggleSortColumn('visibility')" class="${SORT_TH}">SERP Distribution</th>
              <th @click="toggleSortColumn('saves')" role="button" tabindex="0" @keydown.enter.prevent="toggleSortColumn('saves')" @keydown.space.prevent="toggleSortColumn('saves')" class="${SORT_TH}">Saves &amp; Total Daily Velocity</th>
              <th class="py-3 px-4 font-semibold">Creators &amp; Actions</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-100 dark:divide-slate-800/80 text-slate-700 dark:text-slate-200">
            <template x-if="loading">
              <tr><td colspan="6" class="py-12 text-center pae-muted pae-num"><div class="inline-flex items-center gap-2"><i data-lucide="loader-2" class="w-4 h-4 animate-spin shrink-0" aria-hidden="true"></i><span>Loading domain leaderboard...</span></div></td></tr>
            </template>
            <template x-if="!loading && loadError">
              <tr>
                <td colspan="6" class="py-12 text-center pae-num">
                  <div class="flex flex-col items-center gap-2">
                    <i data-lucide="alert-triangle" class="w-6 h-6 pae-muted" aria-hidden="true"></i>
                    <span class="font-semibold text-slate-800 dark:text-slate-200" x-text="loadError"></span>
                    <button type="button" @click="loadDomains(false)" class="pae-btn-pri px-3.5 py-1.5 font-sans mt-1"><i data-lucide="refresh-cw" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i><span>Retry Loading</span></button>
                  </div>
                </td>
              </tr>
            </template>
            <template x-if="!loading && !loadError && visibleDomains().length === 0">
              <tr>
                <td colspan="6" class="py-12 text-center pae-muted">
                  <div class="flex flex-col items-center gap-2">
                    <i data-lucide="search" class="w-6 h-6 text-slate-400" aria-hidden="true"></i>
                    <span class="font-semibold text-slate-700 dark:text-slate-300">No domains match the selected filters</span>
                    <button type="button" @click="resetFilters()" class="text-xs font-semibold pae-text underline cursor-pointer">Reset all filters</button>
                  </div>
                </td>
              </tr>
            </template>
${getDomainsLeaderboardRowHtml()}
          </tbody>
        </table>
      </div>

      <div class="px-5 py-3.5 border-t pae-border flex items-center justify-between flex-wrap gap-2 text-xs pae-muted">
        <div class="flex items-center gap-2 pae-num">
          <span>Showing</span>
          <span class="font-bold pae-text" x-text="(totalDomains > 0 ? Math.min(totalDomains, ((currentPage - 1) * limit) + 1) : 0) + ' - ' + Math.min(totalDomains, currentPage * limit)"></span>
          <span>of</span>
          <span class="font-bold pae-text" x-text="formatNumber(totalDomains)"></span>
        </div>
        <div class="flex items-center gap-2">
          <button type="button" @click="changePage(currentPage - 1)" :disabled="currentPage <= 1 || loading" class="pae-btn px-3 py-1.5 rounded-lg font-semibold disabled:opacity-40 disabled:cursor-not-allowed gap-1"><i data-lucide="arrow-left" class="w-3 h-3" aria-hidden="true"></i><span>Previous</span></button>
          <span class="pae-num text-xs text-slate-700 dark:text-slate-300 font-bold px-2" x-text="currentPage + ' / ' + totalPages"></span>
          <button type="button" @click="changePage(currentPage + 1)" :disabled="currentPage >= totalPages || loading" class="pae-btn px-3 py-1.5 rounded-lg font-semibold disabled:opacity-40 disabled:cursor-not-allowed gap-1"><span>Next</span><i data-lucide="arrow-right" class="w-3 h-3" aria-hidden="true"></i></button>
        </div>
      </div>
    </div>
    </div>`;
}
