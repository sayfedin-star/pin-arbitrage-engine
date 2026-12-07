/**
 * src/ui/newborn/newborn-trends-feed-card.mjs
 *
 * Rising Trends Feed Card (Tab 1 top card):
 * - Max 100 terms, defaults to `Table` view with `10 / page` numbered pagination
 * - Clickable column sorting (`Keyword`, `Search Volume`, `7d`, `30d`, `1y`) synced with `Sort:` dropdown
 * - `52w Trend` mini SVG sparkline + `Search Volume` progress bar + `Enrich Page Vol`
 * - `Select Page` header checkbox + `+ Top 10 to Basket` + `Include`/`Exclude` chips
 */

export function getNewbornTrendsFeedCardHtml() {
  return `
        <!-- Rising Trends Feed Browser (Primary Top Card, 100 max, 10 / page default) -->
        <div class="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 sm:p-5 shadow-2xs space-y-3.5">
          <div class="flex flex-col xl:flex-row xl:items-center justify-between gap-3">
            <div>
              <div class="flex items-center gap-2 flex-wrap">
                <h2 class="text-sm font-semibold text-slate-900 dark:text-slate-100">Rising Trends Feed</h2>
                <span class="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-[11px] font-mono tabular-nums text-slate-600 dark:text-slate-300"
                      x-text="getSortedTrendsFeedItems().length + ' terms'"></span>
              </div>
              <p class="text-xs text-slate-500 dark:text-slate-400">Browse up to 100 rising Pinterest trends, inspect 52-week curves, sort by growth or volume, and add winners to your basket.</p>
            </div>
            <div class="flex items-center gap-2 flex-wrap">
              <select x-model="trendsFeedType" @change="trendsPage = 1" aria-label="Trend feed type" class="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-xs text-slate-700 dark:text-slate-200">
                <option value="growing">Growing</option>
                <option value="seasonal">Seasonal</option>
                <option value="monthly">Monthly</option>
                <option value="yearly">Yearly</option>
              </select>
              <select x-model="trendsFeedInterest" @change="trendsPage = 1" aria-label="Interest category" class="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-xs text-slate-700 dark:text-slate-200">
                <option value="all">All Interests</option>
                <template x-for="cat in l1InterestsCatalog" :key="cat.slug">
                  <option :value="cat.slug" x-text="cat.label"></option>
                </template>
              </select>

              <!-- Sort Dropdown (synced with clickable headers for Table & Pills views) -->
              <select :value="trendsSortBy" @change="setTrendsSortBy($event.target.value)" aria-label="Sort trends feed" class="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-xs text-slate-700 dark:text-slate-200">
                <option value="default">Sort: Feed Rank</option>
                <option value="keyword">Sort: Keyword</option>
                <option value="volume">Sort: Search Volume</option>
                <option value="weekly">Sort: 7d Growth</option>
                <option value="monthly">Sort: 30d Growth</option>
                <option value="yearly">Sort: 1y Growth</option>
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

              <button type="button"
                      @click="hydrateVisibleTrendSparklines()"
                      :disabled="isHydratingSparklines || getPaginatedTrendsFeedItems().length === 0"
                      class="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 disabled:opacity-50 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer"
                      x-text="isHydratingSparklines ? 'Loading...' : 'Load Sparklines'"></button>

              <button type="button"
                      @click="enrichCurrentTrendsPageVolumes()"
                      :disabled="isEnrichingTrendsPage || getPaginatedTrendsFeedItems().length === 0"
                      class="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 disabled:opacity-50 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer"
                      x-text="isEnrichingTrendsPage ? 'Enriching...' : 'Enrich Page Vol'"></button>

              <!-- Table / Pills View Switch (Table default) -->
              <div class="inline-flex p-0.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-950" role="group" aria-label="Trends feed view">
                <button type="button"
                        @click="trendsFeedViewMode = 'table'"
                        class="px-2 py-1 rounded-md text-[11px] font-semibold transition-colors cursor-pointer"
                        :class="trendsFeedViewMode === 'table' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400'">
                  Table
                </button>
                <button type="button"
                        @click="trendsFeedViewMode = 'pills'"
                        class="px-2 py-1 rounded-md text-[11px] font-semibold transition-colors cursor-pointer"
                        :class="trendsFeedViewMode === 'pills' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400'">
                  Pills
                </button>
              </div>

              <button type="button"
                      @click="loadTrendsFeed()"
                      :disabled="isLoadingTrendsFeed || isRefreshingTrendsFeed"
                      class="px-3 py-1.5 rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white disabled:opacity-50 text-xs font-semibold cursor-pointer"
                      x-text="isLoadingTrendsFeed ? 'Fetching...' : 'Fetch Feed'"></button>

              <button type="button"
                      @click="refreshTrendsFeed()"
                      :disabled="isRefreshingTrendsFeed || isLoadingTrendsFeed"
                      class="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer"
                      x-text="isRefreshingTrendsFeed ? 'Refreshing...' : 'Refresh Live Trends'"></button>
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

          <template x-if="trendsFeedLoaded && trendsFeedCacheInsufficient && getSortedTrendsFeedItems().length > 0">
            <div class="px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 flex items-center justify-between gap-2 flex-wrap text-xs text-slate-600 dark:text-slate-300">
              <span>Cached feed is partial for the selected filter.</span>
              <button type="button" @click="refreshTrendsFeed()" :disabled="isRefreshingTrendsFeed" class="px-2.5 py-1 rounded-lg bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 text-[11px] font-semibold cursor-pointer disabled:opacity-50">Refresh Live Trends</button>
            </div>
          </template>

          <template x-if="getSortedTrendsFeedItems().length === 0">
            <div class="p-6 rounded-xl border border-dashed border-slate-200 dark:border-slate-800 text-center space-y-2.5">
              <p class="text-xs text-slate-600 dark:text-slate-300"
                 x-text="trendsFeedLoaded ? 'No cached Pinterest trends match these filters yet. Pull a live refresh on demand.' : 'Rising Trends Feed loads strictly on demand. Select your filters and click Fetch Feed.'"></p>
              <div class="inline-flex items-center gap-2 flex-wrap justify-center">
                <button type="button" @click="loadTrendsFeed()" :disabled="isLoadingTrendsFeed || isRefreshingTrendsFeed"
                        class="px-3.5 py-1.5 rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white disabled:opacity-50 text-xs font-semibold cursor-pointer"
                        x-text="isLoadingTrendsFeed ? 'Fetching...' : 'Fetch Feed'"></button>
                <button type="button" @click="refreshTrendsFeed()" :disabled="isRefreshingTrendsFeed || isLoadingTrendsFeed"
                        class="px-3.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer"
                        x-text="isRefreshingTrendsFeed ? 'Refreshing...' : 'Refresh Live Trends'"></button>
              </div>
            </div>
          </template>

          <!-- Pills View (Paginated) -->
          <template x-if="getSortedTrendsFeedItems().length > 0 && trendsFeedViewMode === 'pills'">
            <div class="flex flex-wrap gap-2">
              <template x-for="tr in getPaginatedTrendsFeedItems()" :key="'pill-' + tr.term">
                <div class="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border text-xs transition-colors"
                     :class="isInBasket(tr.term) ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900 font-semibold' : 'bg-slate-50 dark:bg-slate-950 border-slate-200 dark:border-slate-800 text-slate-800 dark:text-slate-200'">
                  <button type="button" @click="toggleBasketKeyword(tr.term)" class="cursor-pointer" x-text="decodeText(tr.term)"></button>
                  <template x-if="getTrendGrowthPct(tr, 'weekly') != null">
                    <span class="text-[10px] font-mono tabular-nums font-semibold px-1 rounded"
                          :class="Number(getTrendGrowthPct(tr, 'weekly')) > 0 ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400'"
                          x-text="formatTrendDeltaPct(getTrendGrowthPct(tr, 'weekly'))"></span>
                  </template>
                  <button type="button" @click="inspectTrendRow(tr.term)" aria-label="Inspect trend sparkline" class="opacity-65 hover:opacity-100 cursor-pointer">
                    <i data-lucide="line-chart" class="w-3 h-3" aria-hidden="true"></i>
                  </button>
                  <a :href="safeUrl('https://www.pinterest.com/search/pins/?q=' + encodeURIComponent(tr.term))" target="_blank" rel="noopener noreferrer" :aria-label="'Open Pinterest search for ' + decodeText(tr.term)" class="opacity-65 hover:opacity-100">
                    <i data-lucide="arrow-up-right" class="w-3 h-3" aria-hidden="true"></i>
                  </a>
                </div>
              </template>
            </div>
          </template>

          <!-- Table View (Paginated, Sortable Columns, 52w Sparkline, Search Volume Bar) -->
          <template x-if="getSortedTrendsFeedItems().length > 0 && trendsFeedViewMode === 'table'">
            <div class="rounded-xl border border-slate-200 dark:border-slate-800 overflow-x-auto">
              <table class="w-full text-left border-collapse">
                <thead>
                  <tr class="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-[11px] uppercase tracking-wider text-slate-500 dark:text-slate-400">
                    <th class="py-2.5 pl-3 pr-2 w-8">
                      <input type="checkbox"
                             :checked="areAllCurrentPageTrendsSelected()"
                             @change="toggleSelectCurrentTrendsPage()"
                             aria-label="Select current page of trends"
                             class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-500 cursor-pointer" />
                    </th>
                    <th class="py-2.5 px-3 font-semibold min-w-[200px]" :aria-sort="getAriaSort(trendsSortBy, trendsSortDir, 'keyword')">
                      <button type="button" @click="toggleTrendsSort('keyword')" class="inline-flex items-center gap-1 uppercase hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer">
                        <span>Keyword</span>
                        <span class="font-mono text-[10px]" x-text="getSortIndicator(trendsSortBy, trendsSortDir, 'keyword')"></span>
                      </button>
                    </th>
                    <th class="py-2.5 px-3 font-semibold whitespace-nowrap">52w Trend</th>
                    <th class="py-2.5 px-3 font-semibold whitespace-nowrap" :aria-sort="getAriaSort(trendsSortBy, trendsSortDir, 'volume')">
                      <button type="button" @click="toggleTrendsSort('volume')" class="inline-flex items-center gap-1 uppercase hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer">
                        <span>Search Volume</span>
                        <span class="font-mono text-[10px]" x-text="getSortIndicator(trendsSortBy, trendsSortDir, 'volume')"></span>
                      </button>
                    </th>
                    <th class="py-2.5 px-3 font-semibold text-right whitespace-nowrap" :aria-sort="getAriaSort(trendsSortBy, trendsSortDir, 'weekly')">
                      <button type="button" @click="toggleTrendsSort('weekly')" class="inline-flex items-center gap-1 uppercase hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer">
                        <span>7d</span>
                        <span class="font-mono text-[10px]" x-text="getSortIndicator(trendsSortBy, trendsSortDir, 'weekly')"></span>
                      </button>
                    </th>
                    <th class="py-2.5 px-3 font-semibold text-right whitespace-nowrap" :aria-sort="getAriaSort(trendsSortBy, trendsSortDir, 'monthly')">
                      <button type="button" @click="toggleTrendsSort('monthly')" class="inline-flex items-center gap-1 uppercase hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer">
                        <span>30d</span>
                        <span class="font-mono text-[10px]" x-text="getSortIndicator(trendsSortBy, trendsSortDir, 'monthly')"></span>
                      </button>
                    </th>
                    <th class="py-2.5 px-3 font-semibold text-right whitespace-nowrap" :aria-sort="getAriaSort(trendsSortBy, trendsSortDir, 'yearly')">
                      <button type="button" @click="toggleTrendsSort('yearly')" class="inline-flex items-center gap-1 uppercase hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer">
                        <span>1y</span>
                        <span class="font-mono text-[10px]" x-text="getSortIndicator(trendsSortBy, trendsSortDir, 'yearly')"></span>
                      </button>
                    </th>
                    <th class="py-2.5 pl-3 pr-4 font-semibold text-right whitespace-nowrap">Actions</th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                  <template x-for="tr in getPaginatedTrendsFeedItems()" :key="'tbl-' + tr.term">
                    <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors" :class="isInBasket(tr.term) ? 'bg-slate-50 dark:bg-slate-800/60' : ''">
                      <td class="py-2 pl-3 pr-2 w-8">
                        <input type="checkbox"
                               :checked="isInBasket(tr.term)"
                               @change="toggleBasketKeyword(tr.term)"
                               :aria-label="'Select trend ' + decodeText(tr.term)"
                               class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-500 cursor-pointer" />
                      </td>
                      <td class="py-2 px-3">
                        <div class="flex items-center gap-1.5 min-w-0">
                          <button type="button" @click="inspectTrendRow(tr.term)" class="font-semibold text-slate-900 dark:text-slate-100 hover:underline text-left truncate max-w-[220px] cursor-pointer" x-text="decodeText(tr.term)"></button>
                          <a :href="safeUrl('https://www.pinterest.com/search/pins/?q=' + encodeURIComponent(tr.term))"
                             target="_blank"
                             rel="noopener noreferrer"
                             :aria-label="'Search Pinterest for ' + decodeText(tr.term)"
                             class="p-0.5 rounded text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 shrink-0">
                            <i data-lucide="arrow-up-right" class="w-3 h-3" aria-hidden="true"></i>
                          </a>
                          <template x-if="tr.is_predicted_peak_rising || tr.has_prediction">
                            <span class="px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400 text-[10px] font-mono font-semibold shrink-0">Peak ↑</span>
                          </template>
                        </div>
                      </td>
                      <td class="py-2 px-3 w-32">
                        <button type="button" @click="inspectTrendRow(tr.term)" :aria-label="'Load 52-week trend curve for ' + decodeText(tr.term)" class="block cursor-pointer">
                          <template x-if="getTrendRowCounts(tr).length > 1">
                            <svg viewBox="0 0 108 24" class="w-[108px] h-6" role="img" :aria-label="'52-week sparkline for ' + decodeText(tr.term)">
                              <polyline fill="none" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"
                                        :points="buildSparklinePoints(getTrendRowCounts(tr), 108, 24, 2)"
                                        class="stroke-slate-700 dark:stroke-slate-300"></polyline>
                            </svg>
                          </template>
                          <template x-if="getTrendRowCounts(tr).length <= 1">
                            <span class="font-mono text-[11px] text-slate-400" x-text="getTrendRowHydration(tr.term)?.loading ? '...' : '—'"></span>
                          </template>
                        </button>
                      </td>
                      <td class="py-2 px-3 whitespace-nowrap">
                        <div class="flex items-center gap-2">
                          <div class="w-14 h-1.5 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden shrink-0">
                            <div class="h-full rounded-full bg-slate-700 dark:bg-slate-300 transition-all" :style="'width: ' + getTrendRowVolBarWidth(tr) + '%'"></div>
                          </div>
                          <template x-if="getTrendRowExactVolume(tr) != null">
                            <span class="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100" x-text="formatNullableCount(getTrendRowExactVolume(tr))"></span>
                          </template>
                          <template x-if="getTrendRowExactVolume(tr) == null">
                            <button type="button"
                                    @click="enrichSingleTrendVolume(tr.term)"
                                    :disabled="Boolean(getTrendRowHydration(tr.term)?.vol_loading)"
                                    class="font-mono tabular-nums text-[11px] text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-slate-100 underline decoration-dotted cursor-pointer disabled:opacity-50"
                                    x-text="getTrendRowHydration(tr.term)?.vol_loading ? '...' : (getTrendRowVolIndex(tr) != null ? ('Idx ' + getTrendRowVolIndex(tr)) : 'Lookup')"></button>
                          </template>
                        </div>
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
                      <td class="py-2 pl-3 pr-4 text-right whitespace-nowrap">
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

          <!-- Numbered Pagination Footer (shared across Table & Pills views) -->
          <template x-if="getSortedTrendsFeedItems().length > 0">
            <div class="pt-2.5 border-t border-slate-100 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 text-xs">
              <div class="flex items-center gap-2.5 flex-wrap">
                <span class="font-mono tabular-nums text-slate-600 dark:text-slate-400" x-text="getTrendsPageRangeText()"></span>
                <button type="button"
                        @click="addTopTrendsToBasket(10)"
                        class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-[11px] font-semibold text-slate-700 dark:text-slate-200 cursor-pointer">
                  + Top 10 to Basket
                </button>
              </div>
              <div class="flex items-center gap-1.5 flex-wrap">
                <select :value="trendsPageSize" @change="setTrendsPageSize($event.target.value)" aria-label="Trends per page"
                        class="px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-mono text-slate-700 dark:text-slate-200 mr-1">
                  <option value="10">10 / page</option>
                  <option value="25">25 / page</option>
                  <option value="50">50 / page</option>
                  <option value="100">100 / page</option>
                </select>
                <button type="button" @click="prevTrendsPage()" :disabled="getSafeTrendsPage() <= 1"
                        class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer">
                  Prev
                </button>
                <template x-for="pg in buildPaginationItems(getSafeTrendsPage(), getTrendsTotalPages())" :key="'tp-' + pg.key">
                  <div class="inline-flex">
                    <template x-if="pg.isEllipsis">
                      <span class="px-1.5 py-1 font-mono text-slate-400 select-none">...</span>
                    </template>
                    <template x-if="!pg.isEllipsis">
                      <button type="button"
                              @click="setTrendsPage(pg.page)"
                              :aria-current="getSafeTrendsPage() === pg.page ? 'page' : null"
                              class="min-w-[28px] px-2 py-1 rounded-lg border font-mono tabular-nums text-xs font-semibold transition-colors cursor-pointer"
                              :class="getSafeTrendsPage() === pg.page ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900' : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'"
                              x-text="pg.label"></button>
                    </template>
                  </div>
                </template>
                <button type="button" @click="nextTrendsPage()" :disabled="getSafeTrendsPage() >= getTrendsTotalPages()"
                        class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer">
                  Next
                </button>
              </div>
            </div>
          </template>
        </div>
  `;
}
