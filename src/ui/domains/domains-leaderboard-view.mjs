/**
 * Domain Radar Leaderboard View — Executive KPI Strip, Free-Form Filter Bar & Pure 5-Column Domain Table
 * (`src/ui/domains/domains-leaderboard-view.mjs`)
 */

import { getDomainsLeaderboardRowHtml } from './domains-leaderboard-row.mjs';
import { renderIcon } from '../shared/pae-icon.mjs';

const KPI_INTERACTIVE = 'pae-card p-4 flex flex-col gap-1 cursor-pointer transition hover:border-slate-400 dark:hover:border-slate-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500';
const ACTIVE_RING = "border-slate-900 dark:border-slate-100 ring-1 ring-slate-900/15 dark:ring-slate-100/20";
const INACTIVE_BORDER = "border-slate-200 dark:border-slate-800";
const FILTER_SEL = 'pae-input w-full bg-slate-50 dark:bg-slate-950 rounded-lg px-2 py-1.5 font-medium cursor-pointer';
const THRESHOLD_INPUT = 'pae-input pae-num w-full bg-slate-50 dark:bg-slate-950 rounded-lg px-2.5 py-1.5 pr-7 font-medium';
const SEG_BTN = 'px-2.5 py-1 rounded-lg font-medium transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500';
const SEG_ON = 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold shadow-2xs';
const SEG_OFF = 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100';
const SORT_TH = 'py-3 px-4 font-semibold cursor-pointer hover:text-slate-900 dark:hover:text-slate-100 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500';
const SORT_TH_ACTIVE = 'text-slate-900 dark:text-slate-100 font-bold';
const LINKLESS_BADGE_ACTIVE = 'border-slate-900 dark:border-slate-100 ring-1 ring-slate-900/15 dark:ring-slate-100/20 bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold';

function renderDomainTypeBtn(key, label, title = '') {
  return `<button type="button" @click="setDomainTypeFilter('${key}')" :aria-pressed="domainTypeFilter === '${key}'" class="${SEG_BTN}" :class="domainTypeFilter === '${key}' ? '${SEG_ON}' : '${SEG_OFF}'"${title ? ` title="${title}"` : ''}>${label}</button>`;
}

function renderFilterSelect(model, ariaLabel, changeExpr, options, activeExpr = '', wrapClass = '') {
  const clsAttr = activeExpr ? ` :class="${activeExpr} ? 'border-slate-900 dark:border-slate-100' : ''"` : '';
  const wrapAttr = wrapClass ? ` class="${wrapClass}"` : '';
  const optsHtml = options.map(([val, text]) => `<option value="${val}">${text}</option>`).join('');
  return `<div${wrapAttr}><select x-model="${model}" aria-label="${ariaLabel}" @change="${changeExpr}" class="${FILTER_SEL}"${clsAttr}>${optsHtml}</select></div>`;
}

function renderSortableTh(col, label) {
  return `<th @click="toggleSortColumn('${col}')" role="button" tabindex="0" @keydown.enter.prevent="toggleSortColumn('${col}')" @keydown.space.prevent="toggleSortColumn('${col}')" :aria-sort="getColumnSortDirection('${col}')" class="${SORT_TH}" :class="isSortColumnActive('${col}') ? '${SORT_TH_ACTIVE}' : ''"><span class="inline-flex items-center gap-1"><span>${label}</span><span x-show="isSortColumnActive('${col}')" class="text-xs font-bold leading-none" aria-hidden="true" x-text="getSortIndicator('${col}')"></span></span></th>`;
}

function renderThresholdInput({ model, ariaLabel, placeholder, inputmode, clearFn, clearAriaLabel, activeExpr }) {
  return `<div class="relative">
          <input type="number" min="0" step="any" inputmode="${inputmode}" x-model="${model}" @input.debounce.400ms="applyThresholdFilters()" @keydown.enter.prevent="applyThresholdFilters()" placeholder="${placeholder}" aria-label="${ariaLabel}" class="${THRESHOLD_INPUT}" :class="${activeExpr} ? 'border-slate-900 dark:border-slate-100' : ''">
          <button x-show="${activeExpr}" type="button" aria-label="${clearAriaLabel}" @click="${clearFn}()" class="absolute right-2 top-1.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 p-0.5 cursor-pointer">${renderIcon('x', 'w-3 h-3')}</button>
        </div>`;
}

function renderDomainsLeaderboardControlsHtml() {
  return `    <!-- TOP 4 EXECUTIVE KPI CARDS -->
    <div class="grid grid-cols-2 lg:grid-cols-4 gap-3.5">
      <div @click="resetFilters()" role="button" tabindex="0" @keydown.enter.prevent="resetFilters()" @keydown.space.prevent="resetFilters()" class="${KPI_INTERACTIVE}" :class="!hasActiveFilters() ? '${ACTIVE_RING}' : '${INACTIVE_BORDER}'" title="Reset filters and view all domains">
        <div class="flex items-center justify-between pae-muted"><span class="text-[10px] pae-num uppercase tracking-wider font-semibold">Ranked Domains</span>${renderIcon('globe', 'w-3.5 h-3.5 shrink-0')}</div>
        <span class="text-2xl font-bold pae-num pae-text" x-text="formatNumber(overview.total_domains)">0</span>
        <span class="text-[11px] pae-muted" x-text="getRankedDomainsKpiSubtitle()">External domains (click to reset)</span>
      </div>

      <div class="pae-card p-4 flex flex-col gap-1">
        <div class="flex items-center justify-between pae-muted"><span class="text-[10px] pae-num uppercase tracking-wider font-semibold">Top-5 Share</span>${renderIcon('trophy', 'w-3.5 h-3.5 shrink-0')}</div>
        <span class="text-2xl font-bold pae-num pae-text" x-text="formatNon100Pct(overview.top5_monopoly_pct)">0%</span>
        <div class="w-full bg-slate-100 dark:bg-slate-800 rounded-full h-1.5 mt-1 overflow-hidden"><div class="bg-slate-900 dark:bg-slate-100 h-1.5 rounded-full transition-all duration-500" :style="'width: ' + Math.min(100, overview.top5_monopoly_pct || 0) + '%'"></div></div>
      </div>

      <div @click="ageFilter = (ageFilter === 'le_2' ? 'all' : 'le_2'); applyModularFilter()" role="button" tabindex="0" @keydown.enter.prevent="ageFilter = (ageFilter === 'le_2' ? 'all' : 'le_2'); applyModularFilter()" @keydown.space.prevent="ageFilter = (ageFilter === 'le_2' ? 'all' : 'le_2'); applyModularFilter()" class="${KPI_INTERACTIVE}" :class="ageFilter === 'le_2' ? '${ACTIVE_RING}' : '${INACTIVE_BORDER}'">
        <div class="flex items-center justify-between pae-muted"><span class="text-[10px] pae-num uppercase tracking-wider font-semibold">Young Domains (&lt; 2y)</span>${renderIcon('sprout', 'w-3.5 h-3.5 shrink-0')}</div>
        <span class="text-2xl font-bold pae-num pae-text" x-text="formatNumber(overview.baby_giants_count)">0</span>
        <span class="text-[11px] pae-muted">&lt; 2y with Top 10 or 1k+ saves</span>
      </div>

      <div @click="sizeFilter = (sizeFilter === 'mult_ge_3' ? 'all' : 'mult_ge_3'); applyModularFilter()" role="button" tabindex="0" @keydown.enter.prevent="sizeFilter = (sizeFilter === 'mult_ge_3' ? 'all' : 'mult_ge_3'); applyModularFilter()" @keydown.space.prevent="sizeFilter = (sizeFilter === 'mult_ge_3' ? 'all' : 'mult_ge_3'); applyModularFilter()" class="${KPI_INTERACTIVE}" :class="sizeFilter === 'mult_ge_3' ? '${ACTIVE_RING}' : '${INACTIVE_BORDER}'" title="Filter by high multipliers (3.0x+ pins per URL)">
        <div class="flex items-center justify-between pae-muted"><span class="text-[10px] pae-num uppercase tracking-wider font-semibold">Avg Pins / URL</span>${renderIcon('repeat', 'w-3.5 h-3.5 shrink-0')}</div>
        <span class="text-2xl font-bold pae-num pae-text" x-text="formatPinsPerUrl(overview.avg_pins_per_url, 'x')">&mdash;</span>
        <span class="text-[11px] pae-muted">Click for 3x+ multipliers</span>
      </div>
    </div>

    <!-- CALM SLATE CONTROL BAR -->
    <div class="pae-card p-3 flex flex-col gap-2.5">
      <div class="flex items-center justify-between flex-wrap gap-2">
        <div class="flex items-center gap-2 flex-wrap">
          <div class="relative w-48 sm:w-56">
            <input type="text" x-model="searchQuery" @input.debounce.400ms="applySearch()" placeholder="Search domain..." aria-label="Search domains" class="pae-input pae-num w-full bg-slate-50 dark:bg-slate-950 pl-8 pr-7 py-1.5">
            ${renderIcon('search', 'w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2 pointer-events-none')}
            <button x-show="searchQuery" type="button" aria-label="Clear domain search" @click="searchQuery = ''; applySearch()" class="absolute right-2 top-1.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 p-0.5 cursor-pointer">${renderIcon('x', 'w-3 h-3')}</button>
          </div>
          <div role="group" aria-label="Domain source filter" class="inline-flex items-center pae-panel p-0.5 text-xs">
            ${renderDomainTypeBtn('all', 'All')}
            ${renderDomainTypeBtn('external', 'External Domains', 'Show all external websites and platforms (excludes organic linkless pins)')}
            ${renderDomainTypeBtn('linkless', 'Linkless', 'Show organic direct uploads with no outbound domain link')}
          </div>
        </div>

        <div class="flex items-center gap-2">
          <button type="button" @click="downloadDomainsCsv()" :disabled="exportingCsv || loading" class="pae-btn px-3 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-950 font-semibold disabled:opacity-50" title="Export up to 2,000 matching domains to CSV">
            ${renderIcon('download', 'w-3.5 h-3.5 pae-muted')}
            <span x-text="exportingCsv ? 'Exporting...' : 'Export CSV'">Export CSV</span>
          </button>
          <button x-show="!scopedFolderId" type="button" @click="refreshDomains()" :disabled="refreshingRollup || loading" class="pae-btn-pri px-3 py-1.5 rounded-lg disabled:opacity-50">
            ${renderIcon('refresh-cw', 'w-3.5 h-3.5', `:class="(refreshingRollup || loading) ? 'animate-spin' : ''"`)}
            <span x-text="refreshingRollup ? 'Refreshing...' : 'Refresh'">Refresh</span>
          </button>
        </div>
      </div>

      <!-- Row 1: Metadata Filters -->
      <div class="grid gap-2 pt-2 border-t border-slate-100 dark:border-slate-800 items-center" :class="scopedFolderId ? 'grid-cols-1 sm:grid-cols-3' : 'grid-cols-2 sm:grid-cols-4'">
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
      </div>

      <!-- Row 2: Threshold Group + Sort + Clear Filters -->
      <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pt-2 border-t border-slate-100 dark:border-slate-800">
        <div role="group" aria-label="Saves and daily velocity threshold filters" class="flex items-center gap-1.5 flex-1 min-w-0 max-w-xl">
          <div class="flex-1 min-w-0">
            ${renderThresholdInput({
              model: 'minSaves',
              ariaLabel: 'Minimum saves',
              placeholder: 'Min Saves',
              inputmode: 'numeric',
              clearFn: 'clearMinSaves',
              clearAriaLabel: 'Clear minimum saves',
              activeExpr: 'hasMinSavesFilter()'
            })}
          </div>
          <button @click="setLogicMode(logicMode === 'and' ? 'or' : 'and')" type="button" :aria-pressed="logicMode === 'or'" aria-label="Toggle filter match logic between AND and OR" class="shrink-0 inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-[10px] pae-num font-bold transition border cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500" :class="logicMode === 'and' ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100' : 'bg-slate-100 text-slate-700 border-slate-300 dark:bg-slate-800 dark:text-slate-200 dark:border-slate-700'" :title="'Filter match logic: ' + logicMode.toUpperCase() + '. Click to switch between matching ALL filters (AND) or ANY filter (OR).'"><span class="font-medium opacity-75">Match:</span><span x-text="logicMode.toUpperCase()">AND</span></button>
          <div class="flex-1 min-w-0">
            ${renderThresholdInput({
              model: 'minVelocity',
              ariaLabel: 'Minimum daily velocity',
              placeholder: 'Min +/d',
              inputmode: 'decimal',
              clearFn: 'clearMinVelocity',
              clearAriaLabel: 'Clear minimum daily velocity',
              activeExpr: 'hasMinVelocityFilter()'
            })}
          </div>
        </div>

        <div class="flex items-center gap-2 shrink-0">
          ${renderFilterSelect('sortBy', 'Sort domains by', 'loadDomains(true)', [
            ['visibility', 'Sort: Visibility'], ['age_asc', 'Sort: Youngest'], ['pins_count', 'Sort: Pins'], ['saves', 'Sort: Saves'],
            ['velocity', 'Sort: Total Daily Velocity'], ['avg_rank', 'Sort: Best Rank'], ['multiplier', 'Sort: Multiplier'],
            ['domain_asc', 'Sort: Domain (A-Z)'], ['domain_desc', 'Sort: Domain (Z-A)']
          ], '', 'w-full sm:w-52')}
          <template x-if="hasActiveFilters()">
            <button type="button" @click="resetFilters()" class="pae-btn px-2.5 py-1.5 rounded-lg text-xs font-semibold shrink-0 cursor-pointer" title="Clear all active filters">
              ${renderIcon('x', 'w-3 h-3 pae-muted')}
              <span>Clear filters</span>
            </button>
          </template>
        </div>
      </div>
    </div>`;
}

export function getDomainsLeaderboardViewHtml({ hasInitialDomain = false } = {}) {
  return `    <!-- DOMAIN RADAR LEADERBOARD VIEW -->
    <div x-show="!isDossierOpen" class="flex flex-col gap-6" ${hasInitialDomain ? 'style="display:none;"' : ''}>

${renderDomainsLeaderboardControlsHtml()}

    <!-- DOMAINS LEADERBOARD TABLE (5 COLUMNS) -->
    <div class="pae-card overflow-hidden flex flex-col">
      <div class="px-5 py-4 border-b pae-border flex items-center justify-between flex-wrap gap-2">
        <div class="flex items-center gap-2">
          ${renderIcon('trophy', 'w-4 h-4 pae-muted shrink-0')}
          <h2 class="text-sm font-bold pae-text tracking-tight">Domain Leaderboard</h2>
          <span class="text-xs pae-muted pae-num" x-text="getLeaderboardHeaderCountLabel()"></span>
        </div>
        <div class="flex items-center gap-2 flex-wrap">
          <template x-if="linklessSummary && Number(linklessSummary.total_pins ?? linklessSummary.pin_count ?? 0) > 0">
            <button type="button" @click="setDomainTypeFilter(domainTypeFilter === 'linkless' ? 'all' : 'linkless')" :aria-pressed="domainTypeFilter === 'linkless'" class="pae-badge px-2.5 py-1 rounded-lg text-[11px] pae-num transition cursor-pointer inline-flex items-center gap-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500" :class="domainTypeFilter === 'linkless' ? '${LINKLESS_BADGE_ACTIVE}' : 'hover:bg-slate-200 dark:hover:bg-slate-700'" :title="domainTypeFilter === 'linkless' ? 'Showing organic linkless uploads (click to show all domains)' : 'Filter to organic linkless uploads (Uploaded by user)'">
              ${renderIcon('layers', 'w-3 h-3 shrink-0')}
              <span x-text="'Uploaded by user · ' + formatNumber(linklessSummary.total_pins ?? linklessSummary.pin_count) + ' linkless pins'"></span>
            </button>
          </template>
          <div class="text-xs pae-muted pae-num" x-text="'Page ' + currentPage + ' of ' + totalPages"></div>
        </div>
      </div>

      <div class="overflow-x-auto">
        <table class="w-full text-left text-xs border-collapse min-w-[980px]">
          <thead>
            <tr class="bg-slate-50 dark:bg-slate-950/60 pae-muted border-b pae-border pae-num text-[11px] uppercase select-none">
              ${renderSortableTh('domain', '# &amp; Domain')}
              <th class="py-3 px-4 font-semibold">Ad Network</th>
              ${renderSortableTh('pins_count', 'Pins &amp; Multiplier')}
              ${renderSortableTh('visibility', 'SERP Distribution')}
              ${renderSortableTh('saves', 'Saves &amp; Total Daily Velocity')}
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-100 dark:divide-slate-800/80 text-slate-700 dark:text-slate-200">
            <template x-if="loading">
              <tr><td colspan="5" class="py-12 text-center pae-muted pae-num"><div class="inline-flex items-center gap-2">${renderIcon('loader-2', 'w-4 h-4 animate-spin shrink-0')}<span>Loading domain leaderboard...</span></div></td></tr>
            </template>
            <template x-if="!loading && loadError">
              <tr>
                <td colspan="5" class="py-12 text-center pae-num">
                  <div class="flex flex-col items-center gap-2">
                    ${renderIcon('alert-triangle', 'w-6 h-6 pae-muted')}
                    <span class="font-semibold text-slate-800 dark:text-slate-200" x-text="loadError"></span>
                    <button type="button" @click="loadDomains(false)" class="pae-btn-pri px-3.5 py-1.5 font-sans mt-1">${renderIcon('refresh-cw', 'w-3.5 h-3.5 shrink-0')}<span>Retry Loading</span></button>
                  </div>
                </td>
              </tr>
            </template>
            <template x-if="!loading && !loadError && visibleDomains().length === 0">
              <tr>
                <td colspan="5" class="py-12 text-center pae-muted">
                  <div class="flex flex-col items-center gap-2">
                    ${renderIcon('search', 'w-6 h-6 text-slate-400')}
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
        <div class="flex items-center gap-3 pae-num">
          <span class="font-medium text-slate-700 dark:text-slate-300" x-text="getLeaderboardFooterSummary()">Showing 0 - 0 of 0</span>
          <select x-model.number="limit" @change="setDomainsPageSize($event.target.value)" aria-label="Rows per page" class="pae-input py-1 px-2 rounded-lg text-[11px] bg-slate-50 dark:bg-slate-950 cursor-pointer">
            <option :value="10">10 / page</option>
            <option :value="25">25 / page</option>
            <option :value="50">50 / page</option>
          </select>
        </div>
        <div class="flex items-center gap-2">
          <button type="button" @click="changePage(currentPage - 1)" :disabled="currentPage <= 1 || loading" class="pae-btn px-3 py-1.5 rounded-lg font-semibold disabled:opacity-40 disabled:cursor-not-allowed gap-1">${renderIcon('arrow-left', 'w-3 h-3')}<span>Previous</span></button>
          <span class="pae-num text-xs text-slate-700 dark:text-slate-300 font-bold px-2" x-text="currentPage + ' / ' + totalPages"></span>
          <button type="button" @click="changePage(currentPage + 1)" :disabled="currentPage >= totalPages || loading" class="pae-btn px-3 py-1.5 rounded-lg font-semibold disabled:opacity-40 disabled:cursor-not-allowed gap-1"><span>Next</span>${renderIcon('arrow-right', 'w-3 h-3')}</button>
        </div>
      </div>
    </div>
    </div>`;
}
