/**
 * src/ui/newborn/newborn-cluster-table.mjs
 *
 * Tab 2 Cluster Table + Numbered Pagination Footer (`10 / page` default):
 * - Clickable column sorting (`Keyword`, `Search Volume`, `Taxonomy`, `7d`, `30d`, `1y`)
 * - Explicit `arrow-up-right` Pinterest / Idea Page link beside every keyword
 * - Numbered pagination buttons (`Prev`, `1`, `2`, `...`, `TotalPages`, `Next`)
 */

export function getNewbornClusterTableHtml() {
  return `
            <!-- Cluster Table -->
            <div class="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-2xs overflow-x-auto">
              <table class="w-full text-left border-collapse">
                <thead>
                  <tr class="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-[11px] uppercase tracking-wider text-slate-500 dark:text-slate-400">
                    <th class="py-3 pl-4 pr-2 w-9">
                      <input type="checkbox"
                             :checked="areAllCurrentPageClusterKeywordsSelected()"
                             @change="toggleSelectCurrentClusterPage()"
                             aria-label="Select current page of cluster keywords"
                             class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-500 cursor-pointer" />
                    </th>
                    <th class="py-3 px-3 font-semibold min-w-[220px]" :aria-sort="getAriaSort(clusterFilters.sort, clusterFilters.sortDir, 'keyword')">
                      <button type="button" @click="toggleClusterSort('keyword')" class="inline-flex items-center gap-1 uppercase hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer">
                        <span>Keyword</span>
                        <span class="font-mono text-[10px]" x-text="getSortIndicator(clusterFilters.sort, clusterFilters.sortDir, 'keyword')"></span>
                      </button>
                    </th>
                    <th class="py-3 px-3 font-semibold text-right whitespace-nowrap" :aria-sort="getAriaSort(clusterFilters.sort, clusterFilters.sortDir, 'volume')">
                      <button type="button" @click="toggleClusterSort('volume')" class="inline-flex items-center gap-1 uppercase hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer">
                        <span>Search Volume</span>
                        <span class="font-mono text-[10px]" x-text="getSortIndicator(clusterFilters.sort, clusterFilters.sortDir, 'volume')"></span>
                      </button>
                    </th>
                    <th class="py-3 px-3 font-semibold text-center whitespace-nowrap" :aria-sort="getAriaSort(clusterFilters.sort, clusterFilters.sortDir, 'taxonomy')">
                      <button type="button" @click="toggleClusterSort('taxonomy')" class="inline-flex items-center gap-1 uppercase hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer">
                        <span>Taxonomy</span>
                        <span class="font-mono text-[10px]" x-text="getSortIndicator(clusterFilters.sort, clusterFilters.sortDir, 'taxonomy')"></span>
                      </button>
                    </th>
                    <th class="py-3 px-3 font-semibold text-right whitespace-nowrap" :aria-sort="getAriaSort(clusterFilters.sort, clusterFilters.sortDir, 'weekly')">
                      <button type="button" @click="toggleClusterSort('weekly')" class="inline-flex items-center gap-1 uppercase hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer">
                        <span>7d</span>
                        <span class="font-mono text-[10px]" x-text="getSortIndicator(clusterFilters.sort, clusterFilters.sortDir, 'weekly')"></span>
                      </button>
                    </th>
                    <th class="py-3 px-3 font-semibold text-right whitespace-nowrap" :aria-sort="getAriaSort(clusterFilters.sort, clusterFilters.sortDir, 'monthly')">
                      <button type="button" @click="toggleClusterSort('monthly')" class="inline-flex items-center gap-1 uppercase hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer">
                        <span>30d</span>
                        <span class="font-mono text-[10px]" x-text="getSortIndicator(clusterFilters.sort, clusterFilters.sortDir, 'monthly')"></span>
                      </button>
                    </th>
                    <th class="py-3 px-3 font-semibold text-right whitespace-nowrap" :aria-sort="getAriaSort(clusterFilters.sort, clusterFilters.sortDir, 'yearly')">
                      <button type="button" @click="toggleClusterSort('yearly')" class="inline-flex items-center gap-1 uppercase hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer">
                        <span>1y</span>
                        <span class="font-mono text-[10px]" x-text="getSortIndicator(clusterFilters.sort, clusterFilters.sortDir, 'yearly')"></span>
                      </button>
                    </th>
                    <th class="py-3 px-3 font-semibold whitespace-nowrap">Sources</th>
                    <th class="py-3 pl-3 pr-4 font-semibold text-right whitespace-nowrap">Actions</th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                  <template x-for="kw in getPaginatedClusterKeywords()" :key="kw.keyword">
                    <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors"
                        :class="selectedClusterKeywords.includes(kw.keyword) ? 'bg-slate-50 dark:bg-slate-800/60' : ''">
                      <td class="py-2.5 pl-4 pr-2">
                        <input type="checkbox"
                               :checked="selectedClusterKeywords.includes(kw.keyword)"
                               @change="toggleClusterKeyword(kw.keyword)"
                               :aria-label="'Select keyword ' + decodeText(kw.keyword)"
                               class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-500 cursor-pointer" />
                      </td>
                      <td class="py-2.5 px-3">
                        <div class="flex items-center gap-1.5 min-w-0">
                          <button type="button"
                                  @click="inspectIdeaPillTerm(kw.keyword)"
                                  class="font-semibold text-slate-900 dark:text-slate-100 hover:underline text-left truncate max-w-[240px] cursor-pointer"
                                  x-text="formatCapsuleTerm(kw.keyword)"></button>
                          <a :href="safeUrl(kw.idea_url || ('https://www.pinterest.com/search/pins/?q=' + encodeURIComponent(kw.keyword)))"
                             target="_blank"
                             rel="noopener noreferrer"
                             :aria-label="'Open Pinterest for ' + decodeText(kw.keyword)"
                             class="p-0.5 rounded text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 shrink-0">
                            <i data-lucide="arrow-up-right" class="w-3 h-3" aria-hidden="true"></i>
                          </a>
                        </div>
                      </td>
                      <td class="py-2.5 px-3 text-right font-mono tabular-nums whitespace-nowrap">
                        <template x-if="kw.volume != null && Number(kw.volume) > 0">
                          <span class="font-semibold text-slate-900 dark:text-slate-100" x-text="formatNullableCount(kw.volume)"></span>
                        </template>
                        <template x-if="(kw.volume == null || Number(kw.volume) <= 0) && kw.volume_error">
                          <button type="button" @click="retryClusterVolume(kw.keyword)" class="text-[11px] text-slate-600 dark:text-slate-300 underline cursor-pointer">Retry</button>
                        </template>
                        <template x-if="(kw.volume == null || Number(kw.volume) <= 0) && !kw.volume_error">
                          <span class="text-slate-500 dark:text-slate-400" x-text="kw.volume_enriched ? '—' : 'Pending'"></span>
                        </template>
                      </td>
                      <td class="py-2.5 px-3 text-center font-mono">
                        <span :class="kw.has_taxonomy ? 'text-slate-900 dark:text-slate-100 font-semibold' : 'text-slate-500 dark:text-slate-400'"
                              x-text="kw.has_taxonomy ? 'Verified' : '—'"></span>
                      </td>
                      <td class="py-2.5 px-3 text-right whitespace-nowrap font-mono tabular-nums text-[11px]">
                        <span class="px-1.5 py-0.5 rounded font-semibold"
                              :class="kw.weekly_change != null && Number(kw.weekly_change) > 0 ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'text-slate-600 dark:text-slate-400'"
                              x-text="formatTrendDeltaPct(kw.weekly_change)"></span>
                      </td>
                      <td class="py-2.5 px-3 text-right whitespace-nowrap font-mono tabular-nums text-[11px]">
                        <span class="px-1.5 py-0.5 rounded font-semibold"
                              :class="kw.monthly_change != null && Number(kw.monthly_change) > 0 ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'text-slate-600 dark:text-slate-400'"
                              x-text="formatTrendDeltaPct(kw.monthly_change)"></span>
                      </td>
                      <td class="py-2.5 px-3 text-right whitespace-nowrap font-mono tabular-nums text-[11px]">
                        <span class="px-1.5 py-0.5 rounded font-semibold"
                              :class="kw.yearly_change != null && Number(kw.yearly_change) > 0 ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'text-slate-600 dark:text-slate-400'"
                              x-text="formatTrendDeltaPct(kw.yearly_change)"></span>
                      </td>
                      <td class="py-2.5 px-3 whitespace-nowrap">
                        <div class="flex items-center gap-1 flex-wrap max-w-[160px]">
                          <template x-for="src in getClusterRowSourceBadges(kw).slice(0, 4)" :key="src">
                            <span class="px-1.5 py-0.5 rounded text-[10px] font-medium bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300" x-text="src"></span>
                          </template>
                        </div>
                      </td>
                      <td class="py-2.5 pl-3 pr-4 text-right whitespace-nowrap">
                        <div class="inline-flex items-center gap-1.5">
                          <button type="button" @click="openSingleKeywordCampaignModal(kw.keyword)" aria-label="Add keyword to campaign"
                                  class="px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-[11px] font-semibold text-slate-700 dark:text-slate-200 cursor-pointer">
                            + Campaign
                          </button>
                          <button type="button" @click="huntSingleClusterKeyword(kw.keyword)"
                                  class="px-2.5 py-1 rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-[11px] font-semibold cursor-pointer">
                            Hunt
                          </button>
                        </div>
                      </td>
                    </tr>
                  </template>
                  <template x-if="getPaginatedClusterKeywords().length === 0">
                    <tr>
                      <td colspan="9" class="py-8 px-4 text-center text-xs text-slate-500 dark:text-slate-400">
                        No cluster keywords match your current filters.
                      </td>
                    </tr>
                  </template>
                </tbody>
              </table>

              <!-- Cluster Numbered Pagination Footer -->
              <div class="border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 px-4 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                <span class="font-mono tabular-nums text-slate-600 dark:text-slate-400" x-text="getClusterPageRangeText()"></span>
                <div class="flex items-center gap-1.5 flex-wrap">
                  <select :value="clusterPageSize" @change="setClusterPageSize($event.target.value)" aria-label="Cluster keywords per page"
                          class="px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-mono text-slate-700 dark:text-slate-200 mr-1">
                    <option value="10">10 / page</option>
                    <option value="25">25 / page</option>
                    <option value="50">50 / page</option>
                    <option value="100">100 / page</option>
                  </select>
                  <button type="button" @click="prevClusterPage()" :disabled="getSafeClusterPage() <= 1"
                          class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer">
                    Prev
                  </button>
                  <template x-for="pg in buildPaginationItems(getSafeClusterPage(), getClusterTotalPages())" :key="'cp-' + pg.key">
                    <div class="inline-flex">
                      <template x-if="pg.isEllipsis">
                        <span class="px-1.5 py-1 font-mono text-slate-400 select-none">...</span>
                      </template>
                      <template x-if="!pg.isEllipsis">
                        <button type="button"
                                @click="setClusterPage(pg.page)"
                                :aria-current="getSafeClusterPage() === pg.page ? 'page' : null"
                                class="min-w-[28px] px-2 py-1 rounded-lg border font-mono tabular-nums text-xs font-semibold transition-colors cursor-pointer"
                                :class="getSafeClusterPage() === pg.page ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900' : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'"
                                x-text="pg.label"></button>
                      </template>
                    </div>
                  </template>
                  <button type="button" @click="nextClusterPage()" :disabled="getSafeClusterPage() >= getClusterTotalPages()"
                          class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer">
                    Next
                  </button>
                </div>
              </div>
            </div>
  `;
}
