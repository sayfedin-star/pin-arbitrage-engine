/**
 * src/ui/newborn/newborn-cluster-table.mjs
 *
 * Sticky Keyword Basket Bar & Sortable Paginated 4-Source Cluster Table (`<= 250 NL`),
 * rendering Search Volume, Taxonomy, 7d/30d/1y, 90d Peak (`predicted_90d_growth` +
 * `predicted_peak_date` UTC), and `Last Enriched (UTC)`.
 */

import { renderStudioTh } from '../shared/ssr-primitives.mjs';
import { renderIcon } from '../shared/pae-icon.mjs';

function renderClusterSortTh(col, label, align = 'left', extraClass = '') {
  return renderStudioTh({
    label,
    align,
    className: `py-3 px-3 ${extraClass}`.trim(),
    clickExpr: `toggleClusterSort('${col}')`,
    sortIconExpr: `getSortIndicator(clusterFilters.sort, clusterFilters.sortDir, '${col}')`,
    extraAttrs: `:aria-sort="getAriaSort(clusterFilters.sort, clusterFilters.sortDir, '${col}')"`
  });
}

function renderClusterDeltaCell(prop) {
  return `<td class="py-2.5 px-3 text-right whitespace-nowrap pae-num text-[11px]">
    <span class="px-1.5 py-0.5 rounded font-semibold"
          :class="kw.${prop} != null && Number(kw.${prop}) > 0 ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'text-slate-600 dark:text-slate-400'"
          x-text="formatTrendDeltaPct(kw.${prop})"></span>
  </td>`;
}

export function renderClusterTableAndBasketHtml() {
  const basketChip = (extraSpanCls = '') => `
    <span class="pae-badge rounded-md">
      <span${extraSpanCls ? ` class="${extraSpanCls}"` : ''} :title="decodeText(kw)" x-text="decodeText(kw)"></span>
      <button type="button" @click="removeFromBasket(kw)" :aria-label="'Remove ' + decodeText(kw)" class="inline-flex items-center justify-center w-5 h-5 rounded text-slate-600 hover:text-slate-900 hover:bg-slate-200 dark:text-slate-300 dark:hover:text-slate-100 dark:hover:bg-slate-700 transition-colors cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
        ${renderIcon('x', 'w-3 h-3')}
      </button>
    </span>`;

  return `
            <!-- Unified Sticky Keyword Basket & Intake Launch Bar (Directly Above Cluster Table) -->
            <div id="discover-cluster-basket-bar" x-cloak x-show="clusterBasket.length > 0"
                 role="region" aria-label="Keyword Basket and Intake Launch Bar"
                 class="sticky top-3 z-30 rounded-2xl border pae-border bg-white/95 dark:bg-slate-900/95 backdrop-blur-md shadow-lg px-3.5 py-2.5 space-y-2">
              <div class="flex flex-col lg:flex-row lg:items-center justify-between gap-2.5">
                <div class="flex items-center gap-2 flex-wrap min-w-0">
                  <span class="px-2.5 py-1 rounded-lg bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 text-xs pae-num font-semibold shrink-0" x-text="clusterBasket.length + ' in Basket'"></span>
                  <template x-if="clusterBasket.length > 500">
                    <span class="px-2 py-0.5 rounded-md bg-amber-50 dark:bg-amber-950/60 border border-amber-200 dark:border-slate-700 text-[11px] font-mono font-semibold text-amber-700 dark:text-amber-400">Max 500 per batch</span>
                  </template>
                  <template x-if="clusterBasket.length > 0 && clusterBasket.length <= 3">
                    <div class="flex items-center gap-1.5 flex-wrap min-w-0">
                      <template x-for="kw in clusterBasket" :key="'inline-b-' + kw">${basketChip('truncate max-w-[160px]')}</template>
                    </div>
                  </template>
                  <template x-if="clusterBasket.length > 3">
                    <button type="button" @click="basketTrayOpen = !basketTrayOpen" :aria-expanded="basketTrayOpen ? 'true' : 'false'"
                            class="pae-btn gap-1 px-2.5 py-1 rounded-lg bg-slate-50 dark:bg-slate-800 text-[11px] font-semibold">
                      <span x-text="basketTrayOpen ? 'Hide chips' : ('Preview chips (' + clusterBasket.length + ')')"></span>
                      ${renderIcon('chevron-down', 'w-3 h-3 transition-transform', `:class="basketTrayOpen ? 'rotate-180' : ''"`)}
                    </button>
                  </template>
                </div>

                <div class="flex items-center gap-1.5 flex-wrap lg:flex-nowrap shrink-0">
                  <button type="button" @click="clearBasket()" class="pae-btn px-2.5 py-1.5 font-semibold whitespace-nowrap">Clear Basket</button>
                  <button type="button" @click="openBasketCampaignModal()" :disabled="clusterBasket.length > 500"
                          class="pae-btn px-2.5 py-1.5 bg-slate-50 dark:bg-slate-800 font-semibold disabled:opacity-50 whitespace-nowrap"
                          x-text="'+ Campaign (' + clusterBasket.length + ')'"></button>
                  <button type="button" @click="launchUnifiedDockHunt()" :disabled="isSubmittingHunt || isLaunchingClusterHunt || clusterBasket.length > 500"
                          class="pae-btn-pri px-3.5 py-1.5 disabled:opacity-50 whitespace-nowrap">
                    ${renderIcon('play', 'w-3.5 h-3.5')}
                    <span x-text="isLaunchingClusterHunt ? 'Launching...' : ('Hunt Basket (' + clusterBasket.length + ')')">Hunt Basket</span>
                  </button>
                </div>
              </div>

              <template x-if="clusterBasket.length > 3 && basketTrayOpen">
                <div class="flex items-center gap-1.5 flex-wrap pt-2 border-t pae-border max-h-24 overflow-y-auto">
                  <template x-for="kw in getVisibleBasketKeywords()" :key="'tray-b-' + kw">${basketChip()}</template>
                  <template x-if="getRemainingBasketChipsCount() > 0">
                    <button type="button" @click="revealMoreBasketChips(50)" class="pae-btn px-2 py-0.5 rounded-md text-[11px] font-mono font-semibold"
                            x-text="'+' + Math.min(50, getRemainingBasketChipsCount()) + ' more (' + getRemainingBasketChipsCount() + ' left)'"></button>
                  </template>
                  <template x-if="basketVisibleCount > 10">
                    <button type="button" @click="collapseBasketChips()" class="pae-btn px-2 py-0.5 rounded-md text-[11px] font-mono font-semibold">Collapse</button>
                  </template>
                </div>
              </template>
            </div>

            <!-- Cluster Table -->
            <div class="pae-card overflow-x-auto">
              <table class="w-full text-left border-collapse">
                <thead>
                  <tr class="border-b pae-border bg-slate-50 dark:bg-slate-950">
                    <th class="py-3 pl-4 pr-2 w-9">
                      <input type="checkbox" :checked="areAllCurrentPageClusterKeywordsSelected()" @change="toggleSelectCurrentClusterPage()"
                             aria-label="Select current page of cluster keywords" class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-500 cursor-pointer" />
                    </th>
                    ${renderClusterSortTh('keyword', 'Keyword', 'left', 'min-w-[220px]')}
                    ${renderClusterSortTh('volume', 'Search Volume', 'right', 'whitespace-nowrap')}
                    ${renderClusterSortTh('taxonomy', 'Taxonomy', 'center', 'whitespace-nowrap')}
                    ${renderClusterSortTh('weekly', '7d', 'right', 'whitespace-nowrap')}
                    ${renderClusterSortTh('monthly', '30d', 'right', 'whitespace-nowrap')}
                    ${renderClusterSortTh('yearly', '1y', 'right', 'whitespace-nowrap')}
                    ${renderClusterSortTh('predicted_90d', '90d Peak', 'right', 'whitespace-nowrap')}
                    ${renderClusterSortTh('last_enriched', 'Last Enriched (UTC)', 'right', 'whitespace-nowrap')}
                    ${renderStudioTh({ label: 'Sources', className: 'py-3 px-3 whitespace-nowrap' })}
                    ${renderStudioTh({ label: 'Actions', align: 'right', className: 'py-3 pl-3 pr-4 whitespace-nowrap' })}
                  </tr>
                </thead>
                <tbody class="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                  <template x-for="kw in getPaginatedClusterKeywords()" :key="kw.keyword">
                    <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors" :class="isClusterKeywordSelected(kw.keyword) ? 'bg-slate-50 dark:bg-slate-800/60' : ''">
                      <td class="py-2.5 pl-4 pr-2">
                        <input type="checkbox" :checked="isClusterKeywordSelected(kw.keyword)" @change="toggleClusterKeyword(kw.keyword)"
                               :aria-label="'Select keyword ' + decodeText(kw.keyword)" class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-500 cursor-pointer" />
                      </td>
                      <td class="py-2.5 px-3">
                        <div class="flex items-center gap-1.5 min-w-0">
                          <button type="button" @click="inspectIdeaPillTerm(kw.keyword)" :title="decodeText(kw.keyword)" class="font-semibold pae-text hover:underline text-left truncate max-w-[240px] cursor-pointer" x-text="formatCapsuleTerm(kw.keyword)"></button>
                          <a :href="buildKeywordHref(kw.keyword)" :aria-label="'Keyword dossier for ' + decodeText(kw.keyword)" class="px-1.5 py-0.5 rounded text-[10px] font-mono pae-muted hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 shrink-0">SERP</a>
                          <a :href="safeUrl(kw.idea_url || ('https://www.pinterest.com/search/pins/?q=' + encodeURIComponent(kw.keyword)))" target="_blank" rel="noopener noreferrer" :aria-label="'Open Pinterest for ' + decodeText(kw.keyword)"
                             class="p-0.5 rounded text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 shrink-0">${renderIcon('arrow-up-right', 'w-3 h-3')}</a>
                        </div>
                      </td>
                      <td class="py-2.5 px-3 text-right pae-num whitespace-nowrap">
                        <template x-if="kw.volume != null && Number(kw.volume) > 0"><span class="font-semibold pae-text" x-text="formatKeywordSearchVolume(kw.volume)"></span></template>
                        <template x-if="(kw.volume == null || Number(kw.volume) <= 0) && kw.volume_error"><button type="button" @click="retryClusterVolume(kw.keyword)" class="text-[11px] text-slate-600 dark:text-slate-300 underline cursor-pointer">Retry</button></template>
                        <template x-if="(kw.volume == null || Number(kw.volume) <= 0) && !kw.volume_error"><span class="pae-muted" x-text="kw.volume_enriched ? '—' : 'Pending'"></span></template>
                      </td>
                      <td class="py-2.5 px-3 text-center font-mono">
                        <span :class="kw.has_taxonomy ? 'pae-text font-semibold' : 'pae-muted'" x-text="kw.has_taxonomy ? 'Verified' : '—'"></span>
                      </td>
                      ${renderClusterDeltaCell('weekly_change')}
                      ${renderClusterDeltaCell('monthly_change')}
                      ${renderClusterDeltaCell('yearly_change')}
                      <td class="py-2.5 px-3 text-right whitespace-nowrap pae-num text-[11px]">
                        <div class="inline-flex flex-col items-end">
                          <span class="px-1.5 py-0.5 rounded font-semibold"
                                :class="kw.predicted_90d_growth != null && Number(kw.predicted_90d_growth) > 0 ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'text-slate-600 dark:text-slate-400'"
                                x-text="formatTrendDeltaPct(kw.predicted_90d_growth)"></span>
                          <template x-if="kw.predicted_peak_date">
                            <span class="text-[10px] pae-muted" x-text="formatClusterPeakDateUtc(kw.predicted_peak_date)"></span>
                          </template>
                        </div>
                      </td>
                      <td class="py-2.5 px-3 text-right whitespace-nowrap pae-num text-[11px] pae-muted">
                        <span x-text="formatUtcDateTime(kw.last_enriched_at)"></span>
                      </td>
                      <td class="py-2.5 px-3 whitespace-nowrap">
                        <div class="flex items-center gap-1 flex-wrap max-w-[160px]" :title="getClusterRowSourceBadges(kw).join(' · ')">
                          <template x-for="src in getClusterRowSourceBadges(kw).slice(0, 4)" :key="src">
                            <span class="px-1.5 py-0.5 rounded text-[10px] font-medium bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300" :title="'Discovery source: ' + src" x-text="src"></span>
                          </template>
                        </div>
                      </td>
                      <td class="py-2.5 pl-3 pr-4 text-right whitespace-nowrap">
                        <div class="inline-flex items-center gap-1.5">
                          <button type="button" @click="openSingleKeywordCampaignModal(kw.keyword)" aria-label="Add keyword to campaign" class="pae-btn px-2 py-1 rounded-lg bg-slate-50 dark:bg-slate-800 text-[11px] font-semibold">+ Campaign</button>
                          <button type="button" @click="huntSingleClusterKeyword(kw.keyword)" class="pae-btn-pri px-2.5 py-1 rounded-lg text-[11px]">Hunt</button>
                        </div>
                      </td>
                    </tr>
                  </template>
                  <template x-if="getPaginatedClusterKeywords().length === 0">
                    <tr><td colspan="11" class="py-8 px-4 text-center text-xs pae-muted">No cluster keywords match your current filters.</td></tr>
                  </template>
                </tbody>
              </table>

              <div class="border-t pae-border bg-slate-50 dark:bg-slate-950 px-4 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                <div class="flex items-center gap-2 flex-wrap">
                  <span class="pae-num pae-muted" x-text="getClusterPageRangeText()"></span>
                  <template x-if="clusterKeywordsLoading">
                    <span class="text-[11px] pae-muted font-mono">Loading page...</span>
                  </template>
                </div>
                <div class="flex items-center gap-1.5 flex-wrap">
                  <select :value="clusterPageSize" @change="setClusterPageSize($event.target.value)" aria-label="Cluster keywords per page" class="pae-input px-2 py-1 rounded-lg font-mono mr-1">
                    <option value="10">10 / page</option>
                    <option value="25">25 / page</option>
                    <option value="50">50 / page</option>
                  </select>
                  <button type="button" @click="prevClusterPage()" :disabled="getSafeClusterPage() <= 1" class="pae-btn px-2.5 py-1 rounded-lg font-semibold disabled:opacity-40">Prev</button>
                  <template x-for="pg in buildPaginationItems(getSafeClusterPage(), getClusterTotalPages())" :key="'cp-' + pg.key">
                    <div class="inline-flex">
                      <template x-if="pg.isEllipsis"><span class="px-1.5 py-1 font-mono text-slate-400 select-none">...</span></template>
                      <template x-if="!pg.isEllipsis">
                        <button type="button" @click="setClusterPage(pg.page)" :aria-current="getSafeClusterPage() === pg.page ? 'page' : null"
                                class="min-w-[28px] px-2 py-1 rounded-lg border pae-num text-xs font-semibold transition-colors cursor-pointer"
                                :class="getSafeClusterPage() === pg.page ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900' : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'"
                                x-text="pg.label"></button>
                      </template>
                    </div>
                  </template>
                  <button type="button" @click="nextClusterPage()" :disabled="getSafeClusterPage() >= getClusterTotalPages()" class="pae-btn px-2.5 py-1 rounded-lg font-semibold disabled:opacity-40">Next</button>
                </div>
              </div>
            </div>`;
}
