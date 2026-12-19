/**
 * src/ui/newborn/newborn-trends-explorer.mjs
 *
 * Tab 1: Trends Explorer (`activeView === 'trends'`)
 * Renders `Rising Trends Feed` FIRST at the top of Tab 1, followed directly below
 * by the `52-Week Trend Curve` inspector card bound to `GET/POST /api/keywords/trends`.
 */

import { renderStudioTh } from '../shared/ssr-primitives.mjs';
import { getNewbornTrendsFeedCardHtml } from './newborn-trends-feed-card.mjs';
import { renderIcon } from '../shared/pae-icon.mjs';

export function getNewbornTrendsExplorerHtml() {
  return `
    <template x-if="activeView === 'trends'">
      <section id="panel-discover-trends" role="tabpanel" aria-labelledby="tab-discover-trends" class="space-y-4">
${getNewbornTrendsFeedCardHtml()}

        <!-- 52-Week Trend Curve Inspector Card (Directly below Rising Trends Feed) -->
        <div class="pae-card p-4 sm:p-5 space-y-4">
          <form @submit.prevent="loadTrendsExplorer(false)" class="flex flex-col md:flex-row items-stretch md:items-end gap-3">
            <div class="flex-1 space-y-1">
              <label for="trends-term-input" class="block text-[11px] font-mono uppercase pae-muted">52-Week Trend Curve Inspector</label>
              <input id="trends-term-input" type="text" x-model="trendsQuery"
                     placeholder="Click any trend above or enter a keyword (e.g. soup recipes, minimalist bedroom)..."
                     class="pae-input w-full px-3 py-2" />
            </div>

            <div class="flex items-center gap-2 shrink-0">
              <button type="submit" :disabled="isLoadingTrends || !trendsQuery.trim()"
                      class="pae-btn-pri px-4 py-2 disabled:opacity-50"
                      x-text="isLoadingTrends ? 'Loading...' : 'Analyze Trend'"></button>
              <button type="button" @click="refreshTrendsExplorer()" :disabled="isLoadingTrends || !trendsQuery.trim()"
                      class="pae-btn px-3.5 py-2 bg-slate-50 dark:bg-slate-800 disabled:opacity-50 font-semibold">
                ${renderIcon('refresh-cw', 'w-3.5 h-3.5', `:class="isLoadingTrends ? 'animate-spin' : ''"`)}
                <span>Live Refresh</span>
              </button>
            </div>
          </form>

          <!-- Primary 52-Week SVG Sparkline Card -->
          <template x-if="trendsResult && trendsResult.success">
            <div class="pae-panel p-4 space-y-4">
              <div class="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                <div class="space-y-1">
                  <div class="flex items-center gap-2 flex-wrap">
                    <h2 class="text-base font-bold pae-text" x-text="decodeText(trendsResult.term)"></h2>
                    <span class="px-2 py-0.5 rounded-md bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300 text-[10px] font-mono uppercase" x-text="trendsResult.country || selectedCountry"></span>
                    <template x-if="trendsResult.cached">
                      <span class="px-2 py-0.5 rounded-md border pae-border text-[10px] font-mono pae-muted">Cached</span>
                    </template>
                  </div>
                  <div class="flex items-center gap-3 flex-wrap text-xs pae-num pae-muted">
                    <span>Index: <strong class="pae-text" x-text="formatNullableCount(trendsResult.current_index)"></strong></span>
                    <span>Peak: <strong class="pae-text" x-text="formatNullableCount(trendsResult.peak_value)"></strong></span>
                    <span>Avg: <strong class="pae-text" x-text="formatNullableCount(trendsResult.average_index)"></strong></span>
                    <span>Exact Vol: <strong class="pae-text" x-text="formatKeywordSearchVolume(trendsResult.exact_volume ?? trendsResult.estimated_volume)"></strong></span>
                    <template x-if="trendsResult.momentum_delta != null">
                      <span class="px-1.5 py-0.5 rounded text-[11px] font-semibold"
                            :class="Number(trendsResult.momentum_delta) > 0 ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300'"
                            x-text="'WoW ' + (Number(trendsResult.momentum_delta) > 0 ? '+' : '') + trendsResult.momentum_delta"></span>
                    </template>
                  </div>
                </div>

                <div class="flex items-center gap-2 shrink-0">
                  <button type="button" @click="toggleBasketKeyword(trendsResult.term)"
                          class="px-3 py-1.5 rounded-lg border text-xs font-semibold transition-colors cursor-pointer"
                          :class="isInBasket(trendsResult.term) ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900' : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200'"
                          x-text="isInBasket(trendsResult.term) ? 'In Basket' : '+ Basket'"></button>
                  <button type="button" @click="clusterForm.seed_keyword = decodeText(trendsResult.term); activeView = 'cluster'; buildClusterNow()"
                          class="pae-btn-pri px-3 py-1.5 rounded-lg">Build Cluster</button>
                </div>
              </div>

              <!-- 52-Week Pure Data-Driven SVG Sparkline -->
              <template x-if="Array.isArray(trendsResult.counts_52_weeks) && trendsResult.counts_52_weeks.length > 1">
                <div class="pae-surface rounded-xl p-3">
                  <div class="flex items-center justify-between text-[10px] font-mono uppercase pae-muted mb-2">
                    <span>52-Week Search Interest Curve</span>
                    <span x-text="trendsResult.counts_52_weeks.length + ' weekly data points'"></span>
                  </div>
                  <svg viewBox="0 0 600 120" class="w-full h-28 overflow-visible" role="img" :aria-label="'52-week trend sparkline for ' + decodeText(trendsResult.term)">
                    <polygon :points="buildSparklineAreaPoints(trendsResult.counts_52_weeks, 600, 110, 6)" class="fill-slate-200/70 dark:fill-slate-800/70"></polygon>
                    <polyline fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"
                              :points="buildSparklinePoints(trendsResult.counts_52_weeks, 600, 110, 6)"
                              class="stroke-slate-900 dark:stroke-slate-100"></polyline>
                  </svg>
                </div>
              </template>

              <!-- Related Trends with Inline 52-Week Sparklines -->
              <template x-if="Array.isArray(trendsResult.related_trends) && trendsResult.related_trends.length > 0">
                <div class="pae-surface rounded-xl overflow-x-auto">
                  <table class="w-full text-left border-collapse">
                    <thead>
                      <tr class="border-b pae-border bg-slate-50 dark:bg-slate-950">
                        ${renderStudioTh({ label: 'Related Trend', className: 'py-2.5 px-3' })}
                        ${renderStudioTh({ label: '52-Week Sparkline', className: 'py-2.5 px-3' })}
                        ${renderStudioTh({ label: 'Latest', align: 'right', className: 'py-2.5 px-3' })}
                        ${renderStudioTh({ label: 'Action', align: 'right', className: 'py-2.5 px-3' })}
                      </tr>
                    </thead>
                    <tbody class="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                      <template x-for="rt in trendsResult.related_trends" :key="rt.term">
                        <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors">
                          <td class="py-2 px-3 font-semibold pae-text">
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
                          <td class="py-2 px-3 text-right pae-num text-slate-700 dark:text-slate-300"
                              x-text="Array.isArray(rt.counts) && rt.counts.length > 0 ? formatNullableCount(rt.counts[rt.counts.length - 1]) : '—'"></td>
                          <td class="py-2 px-3 text-right whitespace-nowrap">
                            <div class="inline-flex items-center gap-1.5">
                              <button type="button" @click="toggleBasketKeyword(rt.term)"
                                      class="px-2 py-1 rounded-lg border text-[11px] font-semibold cursor-pointer"
                                      :class="isInBasket(rt.term) ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900' : 'border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300'"
                                      x-text="isInBasket(rt.term) ? 'Added' : '+ Basket'"></button>
                              <button type="button" @click="huntInput = decodeText(rt.term); runFocusedHunt(decodeText(rt.term))"
                                      class="pae-btn px-2 py-1 rounded-lg bg-slate-50 dark:bg-slate-800 text-[11px] font-semibold">Hunt</button>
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
              <p class="text-sm font-semibold pae-text">52-Week Trend Curve Inspector</p>
              <p class="text-xs pae-muted max-w-lg mx-auto">
                Click any keyword or mini sparkline in the Rising Trends Feed above, or type a term here to inspect its full 52-week search interest curve and related trends.
              </p>
            </div>
          </template>
        </div>

      </section>
    </template>
  `;
}
