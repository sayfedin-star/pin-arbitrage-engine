/**
 * src/ui/newborn/newborn-trends-explorer.mjs
 *
 * Tab 1: Trends Explorer (`activeView === 'trends'`)
 * Bound to `GET/POST /api/keywords/trends` and `POST /api/keywords/trends/refresh`
 * with crisp data-driven inline SVG 52-week sparklines (pure SVG attribute bindings).
 */

export function getNewbornTrendsExplorerHtml() {
  return `
    <template x-if="activeView === 'trends'">
      <section id="panel-discover-trends" role="tabpanel" aria-labelledby="tab-discover-trends" class="space-y-4">

        <!-- Trends Search & Refresh Bar -->
        <div class="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 sm:p-5 shadow-2xs space-y-4">
          <form @submit.prevent="loadTrendsExplorer(false)" class="flex flex-col md:flex-row items-stretch md:items-end gap-3">
            <div class="flex-1 space-y-1">
              <label for="trends-term-input" class="block text-[11px] font-mono uppercase text-slate-500 dark:text-slate-400">Inspect 52-Week Trend Curve</label>
              <input id="trends-term-input"
                     type="text"
                     x-model="trendsQuery"
                     placeholder="Enter any Pinterest keyword (e.g. soup recipes, minimalist bedroom)..."
                     class="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-500" />
            </div>

            <div class="flex items-center gap-2 shrink-0">
              <button type="submit"
                      :disabled="isLoadingTrends || !trendsQuery.trim()"
                      class="px-4 py-2 rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white disabled:opacity-50 text-xs font-semibold transition-colors cursor-pointer"
                      x-text="isLoadingTrends ? 'Loading...' : 'Analyze Trend'"></button>
              <button type="button"
                      @click="refreshTrendsExplorer()"
                      :disabled="isLoadingTrends || !trendsQuery.trim()"
                      class="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 disabled:opacity-50 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer">
                <i data-lucide="refresh-cw" class="w-3.5 h-3.5" :class="isLoadingTrends ? 'animate-spin' : ''" aria-hidden="true"></i>
                <span>Live Refresh</span>
              </button>
            </div>
          </form>

          <!-- Primary 52-Week SVG Sparkline Card -->
          <template x-if="trendsResult && trendsResult.success">
            <div class="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-4 space-y-4">
              <div class="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                <div class="space-y-1">
                  <div class="flex items-center gap-2 flex-wrap">
                    <h2 class="text-base font-bold text-slate-900 dark:text-slate-100" x-text="decodeText(trendsResult.term)"></h2>
                    <span class="px-2 py-0.5 rounded-md bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300 text-[10px] font-mono uppercase" x-text="trendsResult.country || selectedCountry"></span>
                    <template x-if="trendsResult.cached">
                      <span class="px-2 py-0.5 rounded-md border border-slate-200 dark:border-slate-700 text-[10px] font-mono text-slate-500 dark:text-slate-400">Cached</span>
                    </template>
                  </div>
                  <div class="flex items-center gap-3 flex-wrap text-xs font-mono tabular-nums text-slate-600 dark:text-slate-400">
                    <span>Index: <strong class="text-slate-900 dark:text-slate-100" x-text="formatNullableCount(trendsResult.current_index)"></strong></span>
                    <span>Peak: <strong class="text-slate-900 dark:text-slate-100" x-text="formatNullableCount(trendsResult.peak_value)"></strong></span>
                    <span>Avg: <strong class="text-slate-900 dark:text-slate-100" x-text="formatNullableCount(trendsResult.average_index)"></strong></span>
                    <span>Exact Vol: <strong class="text-slate-900 dark:text-slate-100" x-text="formatNullableCount(trendsResult.exact_volume ?? trendsResult.estimated_volume)"></strong></span>
                    <template x-if="trendsResult.momentum_delta != null">
                      <span class="px-1.5 py-0.5 rounded text-[11px] font-semibold"
                            :class="Number(trendsResult.momentum_delta) > 0 ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300'"
                            x-text="'WoW ' + (Number(trendsResult.momentum_delta) > 0 ? '+' : '') + trendsResult.momentum_delta"></span>
                    </template>
                  </div>
                </div>

                <div class="flex items-center gap-2 shrink-0">
                  <button type="button"
                          @click="toggleBasketKeyword(trendsResult.term)"
                          class="px-3 py-1.5 rounded-lg border text-xs font-semibold transition-colors cursor-pointer"
                          :class="isInBasket(trendsResult.term) ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900' : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200'"
                          x-text="isInBasket(trendsResult.term) ? 'In Basket' : '+ Basket'"></button>
                  <button type="button"
                          @click="clusterForm.seed_keyword = decodeText(trendsResult.term); activeView = 'cluster'; buildClusterNow()"
                          class="px-3 py-1.5 rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold cursor-pointer">
                    Build Cluster
                  </button>
                </div>
              </div>

              <!-- 52-Week Pure Data-Driven SVG Sparkline -->
              <template x-if="Array.isArray(trendsResult.counts_52_weeks) && trendsResult.counts_52_weeks.length > 1">
                <div class="rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-3">
                  <div class="flex items-center justify-between text-[10px] font-mono uppercase text-slate-500 dark:text-slate-400 mb-2">
                    <span>52-Week Search Interest Curve</span>
                    <span x-text="trendsResult.counts_52_weeks.length + ' weekly data points'"></span>
                  </div>
                  <svg viewBox="0 0 600 120" class="w-full h-28 overflow-visible" role="img" :aria-label="'52-week trend sparkline for ' + decodeText(trendsResult.term)">
                    <polygon :points="buildSparklineAreaPoints(trendsResult.counts_52_weeks, 600, 110, 6)"
                             class="fill-slate-200/70 dark:fill-slate-800/70"></polygon>
                    <polyline fill="none"
                              stroke-width="2"
                              stroke-linecap="round"
                              stroke-linejoin="round"
                              :points="buildSparklinePoints(trendsResult.counts_52_weeks, 600, 110, 6)"
                              class="stroke-slate-900 dark:stroke-slate-100"></polyline>
                  </svg>
                </div>
              </template>

              <!-- Related Trends with Inline 52-Week Sparklines -->
              <template x-if="Array.isArray(trendsResult.related_trends) && trendsResult.related_trends.length > 0">
                <div class="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 overflow-x-auto">
                  <table class="w-full text-left border-collapse">
                    <thead>
                      <tr class="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-[11px] uppercase tracking-wider text-slate-500 dark:text-slate-400">
                        <th class="py-2.5 px-3 font-semibold">Related Trend</th>
                        <th class="py-2.5 px-3 font-semibold">52-Week Sparkline</th>
                        <th class="py-2.5 px-3 font-semibold text-right">Latest</th>
                        <th class="py-2.5 px-3 font-semibold text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody class="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                      <template x-for="rt in trendsResult.related_trends" :key="rt.term">
                        <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors">
                          <td class="py-2 px-3 font-semibold text-slate-900 dark:text-slate-100">
                            <button type="button" @click="trendsQuery = decodeText(rt.term); loadTrendsExplorer(false)" class="hover:underline text-left cursor-pointer" x-text="decodeText(rt.term)"></button>
                          </td>
                          <td class="py-2 px-3 w-44">
                            <template x-if="Array.isArray(rt.counts) && rt.counts.length > 1">
                              <svg viewBox="0 0 140 28" class="w-36 h-7" role="img" :aria-label="'Sparkline for ' + decodeText(rt.term)">
                                <polyline fill="none" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"
                                          :points="buildSparklinePoints(rt.counts, 140, 24, 2)"
                                          class="stroke-slate-700 dark:stroke-slate-300"></polyline>
                              </svg>
                            </template>
                            <template x-if="!Array.isArray(rt.counts) || rt.counts.length <= 1">
                              <span class="font-mono text-slate-400">—</span>
                            </template>
                          </td>
                          <td class="py-2 px-3 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300"
                              x-text="Array.isArray(rt.counts) && rt.counts.length > 0 ? formatNullableCount(rt.counts[rt.counts.length - 1]) : '—'"></td>
                          <td class="py-2 px-3 text-right whitespace-nowrap">
                            <div class="inline-flex items-center gap-1.5">
                              <button type="button"
                                      @click="toggleBasketKeyword(rt.term)"
                                      class="px-2 py-1 rounded-lg border text-[11px] font-semibold cursor-pointer"
                                      :class="isInBasket(rt.term) ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900' : 'border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300'"
                                      x-text="isInBasket(rt.term) ? 'Added' : '+ Basket'"></button>
                              <button type="button"
                                      @click="huntInput = decodeText(rt.term); runFocusedHunt(decodeText(rt.term))"
                                      class="px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-[11px] font-semibold text-slate-700 dark:text-slate-200 cursor-pointer">
                                Hunt
                              </button>
                            </div>
                          </td>
                        </tr>
                      </template>
                    </tbody>
                  </table>
                </div>
              </template>
            </div>
          </template>

          <template x-if="!trendsResult && !isLoadingTrends">
            <div class="rounded-xl border border-dashed border-slate-300 dark:border-slate-700 p-8 text-center space-y-2">
              <p class="text-sm font-semibold text-slate-900 dark:text-slate-100">Analyze any Pinterest keyword trend curve</p>
              <p class="text-xs text-slate-500 dark:text-slate-400 max-w-lg mx-auto">
                Enter a keyword above to load its 52-week search interest curve, exact search volume, and related trend sparklines, or browse rising trends below.
              </p>
            </div>
          </template>
        </div>

        <!-- Rising Trends Feed Browser (Cached + Live Refresh, up to 100 max) -->
        <div class="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 sm:p-5 shadow-2xs space-y-3.5">
          <div class="flex flex-col xl:flex-row xl:items-center justify-between gap-3">
            <div>
              <div class="flex items-center gap-2 flex-wrap">
                <h2 class="text-sm font-semibold text-slate-900 dark:text-slate-100">Rising Trends Feed</h2>
                <span class="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-[11px] font-mono tabular-nums text-slate-600 dark:text-slate-300"
                      x-text="getFilteredTrendsFeedItems().length + ' terms'"></span>
              </div>
              <p class="text-xs text-slate-500 dark:text-slate-400">Browse up to 100 growing, seasonal, monthly, or yearly Pinterest trends and filter by include or exclude keywords.</p>
            </div>
            <div class="flex items-center gap-2 flex-wrap">
              <select x-model="trendsFeedType" @change="loadTrendsFeed({ fromFilterChange: true })" aria-label="Trend feed type" class="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-xs text-slate-700 dark:text-slate-200">
                <option value="growing">Growing</option>
                <option value="seasonal">Seasonal</option>
                <option value="monthly">Monthly</option>
                <option value="yearly">Yearly</option>
              </select>
              <select x-model="trendsFeedInterest" @change="loadTrendsFeed({ fromFilterChange: true })" aria-label="Interest category" class="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-xs text-slate-700 dark:text-slate-200">
                <option value="all">All Interests</option>
                <template x-for="cat in l1InterestsCatalog" :key="cat.slug">
                  <option :value="cat.slug" x-text="cat.label"></option>
                </template>
              </select>

              <!-- Include keyword popover -->
              <div class="relative" @click.outside="if (trendsFilterPopover === 'include') trendsFilterPopover = ''">
                <button type="button"
                        @click="toggleTrendsFilterPopover('include')"
                        aria-haspopup="true"
                        :aria-expanded="trendsFilterPopover === 'include'"
                        class="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-semibold transition-colors cursor-pointer"
                        :class="trendsFeedIncludeTerms.length > 0 ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900' : 'bg-slate-50 dark:bg-slate-950 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'">
                  <span x-text="trendsFeedIncludeTerms.length > 0 ? ('Include keyword (' + trendsFeedIncludeTerms.length + ')') : 'Include keyword'">Include keyword</span>
                  <i data-lucide="chevron-down" class="w-3 h-3" aria-hidden="true"></i>
                </button>
                <template x-if="trendsFilterPopover === 'include'">
                  <div class="absolute right-0 mt-1.5 w-72 z-30 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-lg p-3 space-y-2">
                    <form @submit.prevent="addTrendsIncludeTerms()" class="space-y-2">
                      <label for="trends-include-input" class="block text-[11px] font-mono uppercase text-slate-500 dark:text-slate-400">Include Keyword</label>
                      <div class="flex items-center gap-1.5">
                        <input id="trends-include-input"
                               type="text"
                               x-model="trendsIncludeDraft"
                               placeholder="e.g. soup, chicken"
                               class="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-500" />
                        <button type="submit"
                                :disabled="!trendsIncludeDraft.trim()"
                                class="px-2.5 py-1.5 rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white disabled:opacity-50 text-xs font-semibold cursor-pointer">
                          Add
                        </button>
                      </div>
                      <p class="text-[11px] text-slate-500 dark:text-slate-400">Comma-separated terms. Press Enter to apply.</p>
                    </form>
                  </div>
                </template>
              </div>

              <!-- Exclude keyword popover -->
              <div class="relative" @click.outside="if (trendsFilterPopover === 'exclude') trendsFilterPopover = ''">
                <button type="button"
                        @click="toggleTrendsFilterPopover('exclude')"
                        aria-haspopup="true"
                        :aria-expanded="trendsFilterPopover === 'exclude'"
                        class="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-semibold transition-colors cursor-pointer"
                        :class="trendsFeedExcludeTerms.length > 0 ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900' : 'bg-slate-50 dark:bg-slate-950 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'">
                  <span x-text="trendsFeedExcludeTerms.length > 0 ? ('Exclude keyword (' + trendsFeedExcludeTerms.length + ')') : 'Exclude keyword'">Exclude keyword</span>
                  <i data-lucide="chevron-down" class="w-3 h-3" aria-hidden="true"></i>
                </button>
                <template x-if="trendsFilterPopover === 'exclude'">
                  <div class="absolute right-0 mt-1.5 w-72 z-30 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-lg p-3 space-y-2">
                    <form @submit.prevent="addTrendsExcludeTerms()" class="space-y-2">
                      <label for="trends-exclude-input" class="block text-[11px] font-mono uppercase text-slate-500 dark:text-slate-400">Exclude Keyword</label>
                      <div class="flex items-center gap-1.5">
                        <input id="trends-exclude-input"
                               type="text"
                               x-model="trendsExcludeDraft"
                               placeholder="e.g. vegan, keto"
                               class="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-500" />
                        <button type="submit"
                                :disabled="!trendsExcludeDraft.trim()"
                                class="px-2.5 py-1.5 rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white disabled:opacity-50 text-xs font-semibold cursor-pointer">
                          Add
                        </button>
                      </div>
                      <p class="text-[11px] text-slate-500 dark:text-slate-400">Comma-separated terms to omit from results.</p>
                    </form>
                  </div>
                </template>
              </div>

              <template x-if="hasActiveTrendsFeedFilters()">
                <button type="button"
                        @click="resetTrendsFeedFilters()"
                        class="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-medium text-slate-600 dark:text-slate-300 cursor-pointer">
                  Reset filters
                </button>
              </template>

              <!-- Pills / Table View Switch -->
              <div class="inline-flex p-0.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-950" role="group" aria-label="Trends feed view">
                <button type="button"
                        @click="trendsFeedViewMode = 'pills'"
                        class="px-2 py-1 rounded-md text-[11px] font-semibold transition-colors cursor-pointer"
                        :class="trendsFeedViewMode === 'pills' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400'">
                  Pills
                </button>
                <button type="button"
                        @click="trendsFeedViewMode = 'table'"
                        class="px-2 py-1 rounded-md text-[11px] font-semibold transition-colors cursor-pointer"
                        :class="trendsFeedViewMode === 'table' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400'">
                  Table
                </button>
              </div>

              <button type="button"
                      @click="refreshTrendsFeed()"
                      :disabled="isRefreshingTrendsFeed"
                      class="px-3 py-1.5 rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white disabled:opacity-50 text-xs font-semibold cursor-pointer"
                      x-text="isRefreshingTrendsFeed ? 'Fetching...' : 'Fetch Feed'"></button>
            </div>
          </div>

          <!-- Active Include / Exclude Filter Chips -->
          <template x-if="trendsFeedIncludeTerms.length > 0 || trendsFeedExcludeTerms.length > 0">
            <div class="flex items-center gap-1.5 flex-wrap pt-2 border-t border-slate-100 dark:border-slate-800">
              <template x-for="inc in trendsFeedIncludeTerms" :key="'t-inc-' + inc">
                <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 text-[11px] font-medium">
                  <span x-text="'Include: ' + inc"></span>
                  <button type="button" @click="removeTrendsIncludeTerm(inc)" :aria-label="'Remove include keyword ' + inc" class="opacity-75 hover:opacity-100 cursor-pointer">
                    <i data-lucide="x" class="w-3 h-3" aria-hidden="true"></i>
                  </button>
                </span>
              </template>
              <template x-for="exc in trendsFeedExcludeTerms" :key="'t-exc-' + exc">
                <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 border border-slate-300 dark:border-slate-600 text-slate-800 dark:text-slate-200 text-[11px] font-medium">
                  <span x-text="'Exclude: ' + exc"></span>
                  <button type="button" @click="removeTrendsExcludeTerm(exc)" :aria-label="'Remove exclude keyword ' + exc" class="opacity-75 hover:opacity-100 cursor-pointer">
                    <i data-lucide="x" class="w-3 h-3" aria-hidden="true"></i>
                  </button>
                </span>
              </template>
            </div>
          </template>

          <template x-if="getFilteredTrendsFeedItems().length === 0">
            <div class="p-6 rounded-xl border border-dashed border-slate-200 dark:border-slate-800 text-center text-xs text-slate-500 dark:text-slate-400">
              No matching trends for this filter yet. Click Fetch Feed to pull live Pinterest trends or adjust filters.
            </div>
          </template>

          <!-- Pills View -->
          <template x-if="getFilteredTrendsFeedItems().length > 0 && trendsFeedViewMode === 'pills'">
            <div class="flex flex-wrap gap-2">
              <template x-for="tr in getFilteredTrendsFeedItems()" :key="tr.term">
                <div class="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border text-xs transition-colors"
                     :class="isInBasket(tr.term) ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900 font-semibold' : 'bg-slate-50 dark:bg-slate-950 border-slate-200 dark:border-slate-800 text-slate-800 dark:text-slate-200'">
                  <button type="button" @click="toggleBasketKeyword(tr.term)" class="cursor-pointer" x-text="decodeText(tr.term)"></button>
                  <template x-if="getTrendGrowthPct(tr, 'weekly') != null">
                    <span class="text-[10px] font-mono tabular-nums font-semibold px-1 rounded"
                          :class="Number(getTrendGrowthPct(tr, 'weekly')) > 0 ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400'"
                          x-text="formatTrendDeltaPct(getTrendGrowthPct(tr, 'weekly'))"></span>
                  </template>
                  <button type="button" @click="trendsQuery = decodeText(tr.term); loadTrendsExplorer(false)" aria-label="Inspect trend sparkline" class="opacity-65 hover:opacity-100 cursor-pointer">
                    <i data-lucide="line-chart" class="w-3 h-3" aria-hidden="true"></i>
                  </button>
                </div>
              </template>
            </div>
          </template>

          <!-- Table View -->
          <template x-if="getFilteredTrendsFeedItems().length > 0 && trendsFeedViewMode === 'table'">
            <div class="rounded-xl border border-slate-200 dark:border-slate-800 overflow-x-auto">
              <table class="w-full text-left border-collapse">
                <thead>
                  <tr class="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-[11px] uppercase tracking-wider text-slate-500 dark:text-slate-400">
                    <th class="py-2.5 px-3 font-semibold">Keyword</th>
                    <th class="py-2.5 px-3 font-semibold text-right whitespace-nowrap">7d</th>
                    <th class="py-2.5 px-3 font-semibold text-right whitespace-nowrap">30d</th>
                    <th class="py-2.5 px-3 font-semibold text-right whitespace-nowrap">1y</th>
                    <th class="py-2.5 px-3 font-semibold text-right whitespace-nowrap">Actions</th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                  <template x-for="tr in getFilteredTrendsFeedItems()" :key="'tbl-' + tr.term">
                    <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors">
                      <td class="py-2 px-3 font-semibold text-slate-900 dark:text-slate-100">
                        <button type="button" @click="trendsQuery = decodeText(tr.term); loadTrendsExplorer(false)" class="hover:underline text-left cursor-pointer" x-text="decodeText(tr.term)"></button>
                      </td>
                      <td class="py-2 px-3 text-right font-mono tabular-nums whitespace-nowrap">
                        <span class="px-1.5 py-0.5 rounded text-[11px] font-semibold"
                              :class="Number(getTrendGrowthPct(tr, 'weekly')) > 0 ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'text-slate-600 dark:text-slate-400'"
                              x-text="formatTrendDeltaPct(getTrendGrowthPct(tr, 'weekly'))"></span>
                      </td>
                      <td class="py-2 px-3 text-right font-mono tabular-nums whitespace-nowrap">
                        <span class="px-1.5 py-0.5 rounded text-[11px] font-semibold"
                              :class="Number(getTrendGrowthPct(tr, 'monthly')) > 0 ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'text-slate-600 dark:text-slate-400'"
                              x-text="formatTrendDeltaPct(getTrendGrowthPct(tr, 'monthly'))"></span>
                      </td>
                      <td class="py-2 px-3 text-right font-mono tabular-nums whitespace-nowrap">
                        <span class="px-1.5 py-0.5 rounded text-[11px] font-semibold"
                              :class="Number(getTrendGrowthPct(tr, 'yearly')) > 0 ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'text-slate-600 dark:text-slate-400'"
                              x-text="formatTrendDeltaPct(getTrendGrowthPct(tr, 'yearly'))"></span>
                      </td>
                      <td class="py-2 px-3 text-right whitespace-nowrap">
                        <div class="inline-flex items-center gap-1.5">
                          <button type="button"
                                  @click="toggleBasketKeyword(tr.term)"
                                  class="px-2 py-1 rounded-lg border text-[11px] font-semibold cursor-pointer"
                                  :class="isInBasket(tr.term) ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900' : 'border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300'"
                                  x-text="isInBasket(tr.term) ? 'In Basket' : '+ Basket'"></button>
                          <button type="button"
                                  @click="clusterForm.seed_keyword = decodeText(tr.term); activeView = 'cluster'; buildClusterNow()"
                                  class="px-2.5 py-1 rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-[11px] font-semibold cursor-pointer">
                            Build Cluster
                          </button>
                        </div>
                      </td>
                    </tr>
                  </template>
                </tbody>
              </table>
            </div>
          </template>
        </div>

      </section>
    </template>
  `;
}
