/**
 * Keywords Dashboard — High-Density Calm Slate Table View & Pagination (< 220 LOC)
 */
export function getKeywordsDashboardTableHtml() {
  return `      <section id="keywords-dashboard-table" x-show="dashboardViewMode === 'table'" class="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xs overflow-hidden">
        <div class="overflow-x-auto">
          <table class="w-full text-left border-collapse">
            <thead>
              <tr class="table-sticky-header bg-slate-50 dark:bg-slate-950 border-b border-slate-200 dark:border-slate-800 text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                <th class="py-3 px-3.5 w-10 text-center">
                  <input type="checkbox" aria-label="Select all visible keywords" @click="toggleSelectAllDashboardKeywords()"
                         :checked="paginatedDashboardKeywords.length > 0 && paginatedDashboardKeywords.every(k => isDashboardKeywordSelected(k.id))"
                         class="w-3.5 h-3.5 rounded text-slate-900 focus:ring-slate-400 border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 cursor-pointer">
                </th>
                <th x-show="visibleColumns.preview" class="py-3 px-3 w-14">Preview</th>
                <th x-show="visibleColumns.keyword" class="py-3 px-4 min-w-[240px]">Keyword &amp; Campaigns</th>
                <th x-show="visibleColumns.total_pins" class="py-3 px-3 w-36">SERP Breakdown</th>
                <th x-show="visibleColumns.status" class="py-3 px-3 w-24 text-center">Status</th>
                <th x-show="visibleColumns.created_at" class="py-3 px-3 w-32">Date Added</th>
                <th x-show="visibleColumns.last_crawled" class="py-3 px-3 w-32">Last Crawled</th>
                <th x-show="visibleColumns.actions" class="py-3 px-4 w-32 text-right">Actions</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-slate-200 dark:divide-slate-800 text-xs">
              <template x-if="isKeywordsLoading">
                <template x-for="i in [1, 2, 3, 4, 5]" :key="i">
                  <tr class="animate-pulse">
                    <td class="py-3.5 px-3.5 text-center"><div class="w-3.5 h-3.5 bg-slate-200 dark:bg-slate-800 rounded mx-auto"></div></td>
                    <td x-show="visibleColumns.preview" class="py-3.5 px-3"><div class="w-10 h-14 bg-slate-200 dark:bg-slate-800 rounded-lg"></div></td>
                    <td x-show="visibleColumns.keyword" class="py-3.5 px-4"><div class="h-3.5 w-36 bg-slate-200 dark:bg-slate-800 rounded"></div></td>
                    <td x-show="visibleColumns.total_pins" class="py-3.5 px-3"><div class="h-4 w-24 bg-slate-200 dark:bg-slate-800 rounded"></div></td>
                    <td x-show="visibleColumns.status" class="py-3.5 px-3 text-center"><div class="h-5 w-14 bg-slate-200 dark:bg-slate-800 rounded-full mx-auto"></div></td>
                    <td x-show="visibleColumns.created_at" class="py-3.5 px-3"><div class="h-3 w-16 bg-slate-200 dark:bg-slate-800 rounded"></div></td>
                    <td x-show="visibleColumns.last_crawled" class="py-3.5 px-3"><div class="h-3 w-16 bg-slate-200 dark:bg-slate-800 rounded"></div></td>
                    <td x-show="visibleColumns.actions" class="py-3.5 px-4 text-right"><div class="h-6 w-20 bg-slate-200 dark:bg-slate-800 rounded-lg ml-auto"></div></td>
                  </tr>
                </template>
              </template>

              <template x-if="!isKeywordsLoading">
                <template x-for="kw in paginatedDashboardKeywords" :key="kw.id">
                  <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors group cursor-pointer"
                      tabindex="0"
                      :class="isDashboardKeywordSelected(kw.id) ? 'bg-slate-100/80 dark:bg-slate-800/60' : ''"
                      @click="switchToSerpStudio(kw)"
                      @keydown.enter.prevent="switchToSerpStudio(kw)">
                    <td class="py-3 px-3.5 text-center" @click.stop>
                      <input type="checkbox" :aria-label="'Select keyword ' + kw.keyword" :checked="isDashboardKeywordSelected(kw.id)" @click="toggleDashboardKeywordSelection(kw.id)"
                             class="w-3.5 h-3.5 rounded text-slate-900 focus:ring-slate-400 border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 cursor-pointer">
                    </td>

                    <td x-show="visibleColumns.preview" class="py-3 px-3">
                      <div class="w-10 h-14 rounded-lg overflow-hidden bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 relative"
                           @mouseenter="openHoverPreview(kw.top_pin_image, kw.top_pin_title || kw.keyword, decodeText(kw.keyword), $event)"
                           @mouseleave="closeHoverPreview()">
                        <template x-if="kw.top_pin_image">
                          <img :src="safeUrl(kw.top_pin_image)" alt="" class="w-full h-full object-cover" onerror="window.handlePinImgError&&window.handlePinImgError(this)">
                        </template>
                        <template x-if="!kw.top_pin_image">
                          <div class="w-full h-full flex items-center justify-center"><i data-lucide="image" class="w-3.5 h-3.5 text-slate-400"></i></div>
                        </template>
                      </div>
                    </td>

                    <td x-show="visibleColumns.keyword" class="py-3 px-4 min-w-[240px]">
                      <div class="space-y-1">
                        <span class="font-semibold text-slate-900 dark:text-slate-100 group-hover:underline text-sm capitalize block leading-snug" x-text="decodeText(kw.keyword)"></span>
                        <div class="flex flex-wrap items-center gap-1.5">
                          <span class="px-1.5 py-0.5 rounded text-[10px] font-mono tabular-nums font-medium bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 border border-slate-200 dark:border-slate-700" x-text="decodeText(kw.category || 'General')"></span>
                          <span class="px-1.5 py-0.5 rounded text-[10px] font-mono tabular-nums font-medium bg-slate-50 dark:bg-slate-950 text-slate-600 dark:text-slate-400 border border-slate-200 dark:border-slate-800" x-text="'Vol: ' + formatKeywordSearchVolume(kw)"></span>
                          <template x-for="f in getKeywordFolders(kw)" :key="f.id">
                            <button type="button" @click.stop="activeFolderId ? (String(f.id) !== String(activeFolderId) ? (window.location.href = '/campaigns/' + encodeURIComponent(f.id) + '/keywords') : null) : filterByFolder(f.id)"
                                    class="px-1.5 py-0.5 rounded text-[10px] font-medium font-mono tabular-nums bg-slate-50 dark:bg-slate-950 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800 inline-flex items-center gap-1 cursor-pointer">
                              <i data-lucide="folder" class="w-2.5 h-2.5 text-slate-400 shrink-0"></i>
                              <span class="max-w-[110px] truncate" x-text="decodeText(f.name)"></span>
                            </button>
                          </template>
                          <template x-if="getKeywordFolders(kw).length === 0">
                            <button type="button" @click.stop="openQuickFolderModal(kw)" class="px-1.5 py-0.5 rounded text-[10px] font-mono tabular-nums text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 border border-dashed border-slate-300 dark:border-slate-700 inline-flex items-center gap-1 cursor-pointer">
                              <i data-lucide="folder-plus" class="w-2.5 h-2.5"></i>
                              <span>Assign</span>
                            </button>
                          </template>
                        </div>
                      </div>
                    </td>

                    <td x-show="visibleColumns.total_pins" class="py-3 px-3 font-mono tabular-nums">
                      <div class="space-y-1.5 min-w-[120px]">
                        <div class="flex items-center justify-between text-[11px]">
                          <div class="flex items-center gap-1">
                            <span class="font-semibold text-slate-900 dark:text-slate-100" x-text="(kw.active_pins_count ?? 0) + ' Act'"></span>
                            <span class="text-slate-400">&middot;</span>
                            <span class="text-slate-500 dark:text-slate-400" x-text="(kw.displaced_pins_count || 0) + ' Vault'"></span>
                          </div>
                          <span class="text-[10px] text-slate-500" x-text="formatNumber(getKeywordTotalPins(kw))"></span>
                        </div>
                        <div class="w-full h-1.5 bg-slate-200 dark:bg-slate-800 rounded-full overflow-hidden flex">
                          <div class="bg-slate-900 dark:bg-slate-100 h-full" :style="'width: ' + getActiveSerpPercentage(kw) + '%'"></div>
                        </div>
                      </div>
                    </td>

                    <td x-show="visibleColumns.status" class="py-3 px-3 text-center" @click.stop>
                      <button type="button" @click="toggleKeywordStatus(kw)"
                              class="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-mono tabular-nums font-medium border cursor-pointer"
                              :class="kw.is_active !== false ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 border-slate-200 dark:border-slate-700'">
                        <span x-text="kw.is_active !== false ? 'Active' : 'Paused'"></span>
                      </button>
                    </td>

                    <td x-show="visibleColumns.created_at" class="py-3 px-3 font-mono tabular-nums text-xs">
                      <span class="font-medium text-slate-700 dark:text-slate-300 block" x-text="kw._relativeCreatedAt || formatRelativeTime(kw.created_at)"></span>
                      <span class="text-[10px] text-slate-500 block truncate" x-text="kw._formattedCreatedAt || formatDate(kw.created_at)"></span>
                    </td>

                    <td x-show="visibleColumns.last_crawled" class="py-3 px-3 font-mono tabular-nums text-xs">
                      <span class="font-medium text-slate-700 dark:text-slate-300 block" x-text="kw._relativeCrawledAt || formatRelativeTime(kw.last_crawled_at)"></span>
                      <span class="text-[10px] text-slate-500 block truncate" x-text="kw._formattedCrawledAt || formatDate(kw.last_crawled_at)"></span>
                    </td>

                    <td x-show="visibleColumns.actions" class="py-3 px-4 text-right" @click.stop>
                      <div class="flex items-center justify-end gap-1.5">
                        <button type="button" @click="switchToSerpStudio(kw)" class="px-2.5 py-1 rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold inline-flex items-center gap-1 cursor-pointer">
                          <span>Studio</span>
                          <i data-lucide="arrow-right" class="w-3 h-3"></i>
                        </button>
                        <button type="button" @click="rescanKeyword(kw.id, true)" :disabled="syncingKeywordId === kw.id" aria-label="Sync keyword SERP" class="p-1 rounded-lg text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer" :title="'Dispatch SERP sync (Top ' + (kw.target_pin_count || appSettings.default_serp_top_n || 25) + ')'">
                          <i data-lucide="refresh-cw" class="w-3.5 h-3.5" :class="syncingKeywordId === kw.id ? 'animate-spin' : ''"></i>
                        </button>
                        <button type="button" @click="activeFolderId ? removeKeywordFromActiveFolder(kw) : deleteKeyword(kw.id)" :aria-label="activeFolderId ? 'Remove keyword from campaign' : 'Delete keyword'" class="p-1 rounded-lg text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer">
                          <span x-show="activeFolderId" class="inline-flex"><i data-lucide="folder-minus" class="w-3.5 h-3.5"></i></span>
                          <span x-show="!activeFolderId" class="inline-flex"><i data-lucide="trash-2" class="w-3.5 h-3.5"></i></span>
                        </button>
                      </div>
                    </td>
                  </tr>
                </template>
              </template>

              <template x-if="!isKeywordsLoading && (!filteredDashboardKeywords || filteredDashboardKeywords.length === 0)">
                <tr>
                  <td :colspan="activeVisibleColumnCount" class="py-14 text-center">
                    <div class="max-w-md mx-auto space-y-3 p-4">
                      <h3 class="text-sm font-semibold text-slate-900 dark:text-slate-100">No Tracked Keywords Found</h3>
                      <p class="text-xs text-slate-500 dark:text-slate-400">Launch Keyword Intake to expand seeds across 4 sources and track SERP rankings or newborn discoveries.</p>
                      <button type="button" @click="openIntakeModal()" class="px-4 py-2 rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold cursor-pointer">
                        Open Keyword Intake
                      </button>
                    </div>
                  </td>
                </tr>
              </template>
            </tbody>
          </table>
        </div>

        <!-- Pagination Footer -->
        <template x-if="!isKeywordsLoading && filteredDashboardKeywords && filteredDashboardKeywords.length > 0">
          <div class="px-4 py-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 flex flex-col sm:flex-row items-center justify-between gap-3 text-xs font-mono tabular-nums">
            <div class="flex flex-wrap items-center gap-3 text-slate-500 text-[11px]">
              <span x-text="'Showing ' + dashboardRangeStart + '–' + dashboardRangeEnd + ' of ' + filteredDashboardKeywords.length + ' keywords'"></span>
              <select x-model="dashboardPageSize" aria-label="Keywords per page" class="px-2 py-0.5 rounded-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-[11px] text-slate-700 dark:text-slate-300 cursor-pointer">
                <option :value="10">10 / page</option>
                <option :value="25">25 / page</option>
                <option :value="50">50 / page</option>
                <option value="all">All</option>
              </select>
            </div>

            <template x-if="dashboardPageSize !== 'all' && dashboardTotalPages > 1">
              <div class="flex items-center space-x-1">
                <button type="button" @click="setDashboardPage(dashboardPage - 1)" :disabled="dashboardPage <= 1" aria-label="Previous page" class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 disabled:opacity-40 cursor-pointer text-slate-700 dark:text-slate-300">Prev</button>
                <template x-for="(p, pIdx) in dashboardPageNumbers" :key="'p-' + pIdx + '-' + p">
                  <div>
                    <span x-show="p === '...'" class="px-1.5 text-slate-400">...</span>
                    <button x-show="p !== '...'" type="button" @click="setDashboardPage(p)"
                            class="min-w-7 h-7 px-1.5 rounded-md text-xs font-medium cursor-pointer"
                            :class="dashboardPage === p ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300'"
                            x-text="p"></button>
                  </div>
                </template>
                <button type="button" @click="setDashboardPage(dashboardPage + 1)" :disabled="dashboardPage >= dashboardTotalPages" aria-label="Next page" class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 disabled:opacity-40 cursor-pointer text-slate-700 dark:text-slate-300">Next</button>
              </div>
            </template>
          </div>
        </template>
      </section>`;
}
