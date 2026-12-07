/**
 * Keywords Dashboard — Calm Slate Cards Grid View & Pagination (< 150 LOC)
 */
export function getKeywordsDashboardGridHtml() {
  return `      <section id="keywords-dashboard-grid" x-show="dashboardViewMode === 'grid'" class="space-y-4">
        <template x-if="isKeywordsLoading">
          <div class="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-4 gap-4">
            <template x-for="i in [1, 2, 3, 4]" :key="i">
              <div class="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-3.5 space-y-3 animate-pulse">
                <div class="w-full h-44 bg-slate-200 dark:bg-slate-800 rounded-xl"></div>
                <div class="h-4 w-32 bg-slate-200 dark:bg-slate-800 rounded"></div>
              </div>
            </template>
          </div>
        </template>

        <template x-if="!isKeywordsLoading">
          <div class="space-y-4">
            <template x-if="!filteredDashboardKeywords || filteredDashboardKeywords.length === 0">
              <div class="p-12 text-center rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xs">
                <h3 class="text-sm font-semibold text-slate-900 dark:text-slate-100">No Tracked Keywords Found</h3>
                <p class="text-xs text-slate-500 dark:text-slate-400 mt-1">Adjust your filters or open Keyword Intake to add seeds.</p>
              </div>
            </template>

            <div x-show="filteredDashboardKeywords && filteredDashboardKeywords.length > 0"
                 class="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-4 gap-4">
              <template x-for="kw in paginatedDashboardKeywords" :key="kw.id">
                <div class="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-3.5 shadow-xs hover:border-slate-400 dark:hover:border-slate-600 transition group flex flex-col justify-between cursor-pointer space-y-3"
                     tabindex="0" role="button"
                     @click="switchToSerpStudio(kw)"
                     @keydown.enter.prevent="switchToSerpStudio(kw)"
                     @keydown.space.prevent="switchToSerpStudio(kw)">
                  <div class="w-full h-44 rounded-xl overflow-hidden bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 relative">
                    <template x-if="kw.top_pin_image">
                      <img :src="safeUrl(kw.top_pin_image)" alt="" class="w-full h-full object-cover" onerror="window.handlePinImgError&&window.handlePinImgError(this)">
                    </template>
                    <template x-if="!kw.top_pin_image">
                      <div class="w-full h-full flex items-center justify-center"><i data-lucide="image" class="w-6 h-6 text-slate-400"></i></div>
                    </template>

                    <div class="absolute top-2 left-2 right-2 flex items-center justify-between font-mono tabular-nums text-[10px]">
                      <span class="px-2 py-0.5 rounded-full bg-slate-950/80 text-slate-100 border border-slate-700" x-text="kw.is_active !== false ? 'Active' : 'Paused'"></span>
                      <span class="px-2 py-0.5 rounded-full bg-slate-950/80 text-slate-100 border border-slate-700" x-text="getKeywordTotalPins(kw) + ' pins'"></span>
                    </div>
                  </div>

                  <div class="space-y-2 flex-1">
                    <h3 class="font-semibold text-slate-900 dark:text-slate-100 text-sm capitalize truncate" x-text="decodeText(kw.keyword)"></h3>
                    <div class="flex flex-wrap items-center gap-1">
                      <span class="px-1.5 py-0.5 rounded text-[10px] font-mono tabular-nums bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 border border-slate-200 dark:border-slate-700" x-text="decodeText(kw.category || 'General')"></span>
                      <span class="px-1.5 py-0.5 rounded text-[10px] font-mono tabular-nums bg-slate-50 dark:bg-slate-950 text-slate-600 dark:text-slate-400 border border-slate-200 dark:border-slate-800" x-text="'Vol: ' + formatKeywordSearchVolume(kw)"></span>
                      <template x-for="f in getKeywordFolders(kw)" :key="f.id">
                        <span class="px-1.5 py-0.5 rounded text-[10px] font-mono tabular-nums bg-slate-50 dark:bg-slate-950 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-800 truncate max-w-[110px]" x-text="decodeText(f.name)"></span>
                      </template>
                    </div>
                    <div class="space-y-1 pt-1 font-mono tabular-nums text-[11px]">
                      <div class="flex items-center justify-between text-slate-500">
                        <span x-text="(kw.active_pins_count ?? 0) + ' Act · ' + (kw.displaced_pins_count || 0) + ' Vault'"></span>
                      </div>
                      <div class="w-full h-1.5 bg-slate-200 dark:bg-slate-800 rounded-full overflow-hidden">
                        <div class="bg-slate-900 dark:bg-slate-100 h-full" :style="'width: ' + getActiveSerpPercentage(kw) + '%'"></div>
                      </div>
                    </div>
                  </div>

                  <div class="pt-2 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between text-xs">
                    <span class="text-[10px] font-mono tabular-nums text-slate-500 truncate" x-text="'Crawled: ' + (kw._relativeCrawledAt || formatRelativeTime(kw.last_crawled_at))"></span>
                    <div class="flex items-center space-x-1.5 shrink-0">
                      <button type="button" @click.stop="switchToSerpStudio(kw)" class="px-2.5 py-1 rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white font-semibold text-xs cursor-pointer">Studio</button>
                      <button type="button" @click.stop="activeFolderId ? removeKeywordFromActiveFolder(kw) : deleteKeyword(kw.id)" :aria-label="activeFolderId ? 'Remove keyword from campaign' : 'Delete keyword'" class="p-1 rounded-lg text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer">
                        <span x-show="activeFolderId" class="inline-flex"><i data-lucide="folder-minus" class="w-3.5 h-3.5"></i></span>
                        <span x-show="!activeFolderId" class="inline-flex"><i data-lucide="trash-2" class="w-3.5 h-3.5"></i></span>
                      </button>
                    </div>
                  </div>
                </div>
              </template>
            </div>

            <template x-if="filteredDashboardKeywords && filteredDashboardKeywords.length > 0 && dashboardPageSize !== 'all' && dashboardTotalPages > 1">
              <div class="px-4 py-3 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex items-center justify-between text-xs font-mono tabular-nums">
                <span class="text-slate-500" x-text="'Showing ' + dashboardRangeStart + '–' + dashboardRangeEnd + ' of ' + filteredDashboardKeywords.length"></span>
                <div class="flex items-center space-x-1">
                  <button type="button" @click="setDashboardPage(effectiveDashboardPage - 1)" :disabled="effectiveDashboardPage <= 1" class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 disabled:opacity-40 cursor-pointer">Prev</button>
                  <span class="px-2 text-slate-600 dark:text-slate-400" x-text="effectiveDashboardPage + ' / ' + dashboardTotalPages"></span>
                  <button type="button" @click="setDashboardPage(effectiveDashboardPage + 1)" :disabled="effectiveDashboardPage >= dashboardTotalPages" class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 disabled:opacity-40 cursor-pointer">Next</button>
                </div>
              </div>
            </template>
          </div>
        </template>
      </section>`;
}
