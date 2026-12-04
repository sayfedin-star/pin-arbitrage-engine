/**
 * src/ui/newborn/newborn-trends-explorer.mjs
 *
 * Tab 1: Trends Explorer (`activeView === 'trends'`)
 * Renders `Rising Trends Feed` FIRST at the top of Tab 1, followed directly below
 * by the `52-Week Trend Curve` inspector card bound to `GET/POST /api/keywords/trends`.
 */

import { getNewbornTrendsFeedCardHtml } from './newborn-trends-feed-card.mjs';

export function getNewbornTrendsExplorerHtml() {
  return `
    <template x-if="activeView === 'trends'">
      <section id="panel-discover-trends" role="tabpanel" aria-labelledby="tab-discover-trends" class="space-y-4">
${getNewbornTrendsFeedCardHtml()}

        <!-- 52-Week Trend Curve Inspector Card (Directly below Rising Trends Feed) -->
        <div class="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 sm:p-5 shadow-2xs space-y-4">
          <form @submit.prevent="loadTrendsExplorer(false)" class="flex flex-col md:flex-row items-stretch md:items-end gap-3">
            <div class="flex-1 space-y-1">
              <label for="trends-term-input" class="block text-[11px] font-mono uppercase text-slate-500 dark:text-slate-400">52-Week Trend Curve Inspector</label>
              <input id="trends-term-input"
                     type="text"
                     x-model="trendsQuery"
                     placeholder="Click any trend above or enter a keyword (e.g. soup recipes, minimalist bedroom)..."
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
                            <button type="button" @click="inspectTrendRow(rt.term)" class="hover:underline text-left cursor-pointer" x-text="decodeText(rt.term)"></button>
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
            <div class="rounded-xl border border-dashed border-slate-300 dark:border-slate-700 p-6 text-center space-y-1.5">
              <p class="text-sm font-semibold text-slate-900 dark:text-slate-100">52-Week Trend Curve Inspector</p>
              <p class="text-xs text-slate-500 dark:text-slate-400 max-w-lg mx-auto">
                Click any keyword or mini sparkline in the Rising Trends Feed above, or type a term here to inspect its full 52-week search interest curve and related trends.
              </p>
            </div>
          </template>
        </div>

      </section>
    </template>
  `;
}
