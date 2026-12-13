/**
 * Account Studio — Tab 1: Overview (Calm Slate 70/30 Trajectory Spline + Daily Snapshot Ledger)
 */
import { renderCreatorsProfileDomainsCard } from './creators-profile-domains-card.mjs';

export function renderCreatorsProfileOverview() {
  return `          <!-- TAB 1: OVERVIEW -->
          <div id="creator-panel-overview" role="tabpanel" aria-labelledby="creator-tab-overview" x-show="activeCreatorTab === 'overview'" class="space-y-6">

            <!-- Time Range & Month Comparison Bar -->
            <div class="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-3.5 sm:px-5 flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
              <div class="flex items-center gap-2 flex-wrap">
                <span class="text-xs font-semibold text-slate-500 dark:text-slate-400">Range</span>
                <div class="inline-flex items-center bg-slate-100 dark:bg-slate-950 p-0.5 rounded-xl border border-slate-200 dark:border-slate-800">
                  <template x-for="tr in ['7D', '30D', '90D', 'YTD', 'ALL']" :key="tr">
                    <button type="button" @click="creatorTimeRange = tr"
                            class="rounded-lg px-2.5 py-1 text-xs font-semibold transition cursor-pointer font-mono tabular-nums"
                            :class="creatorTimeRange === tr ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'"
                            x-text="tr"></button>
                  </template>
                </div>
              </div>

              <div class="flex items-center gap-2.5 flex-wrap">
                <div class="flex items-center gap-1.5">
                  <label for="pae-creator-month-select" class="text-xs font-semibold text-slate-500 dark:text-slate-400">Month:</label>
                  <select id="pae-creator-month-select" x-model="creatorSelectedMonth"
                          class="h-8 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 px-2.5 text-xs font-mono tabular-nums text-slate-800 dark:text-slate-200 focus:outline-none cursor-pointer">
                    <option value="all">All Months</option>
                    <template x-for="m in availableCreatorMonths" :key="m">
                      <option :value="m" x-text="m"></option>
                    </template>
                  </select>
                </div>

                <button type="button" @click="creatorMoMMode = !creatorMoMMode"
                        class="inline-flex h-8 items-center gap-1.5 rounded-xl border px-3 text-xs font-semibold transition cursor-pointer"
                        :class="creatorMoMMode
                          ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100'
                          : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'">
                  <i data-lucide="bar-chart-2" class="w-3.5 h-3.5" aria-hidden="true"></i>
                  <span>Compare Months</span>
                </button>
              </div>
            </div>

            <!-- Month-over-Month Comparison Panel -->
            <div x-show="creatorMoMMode" class="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-4">
              <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-200 dark:border-slate-800 pb-3.5">
                <div>
                  <h3 class="text-sm font-semibold text-slate-900 dark:text-slate-100">Month-over-Month Comparison</h3>
                  <p class="text-xs text-slate-500 dark:text-slate-400">Compare two recorded months to measure audience and catalog shifts.</p>
                </div>
                <div class="flex items-center gap-2 flex-wrap">
                  <select x-model="creatorMoMBaseMonth" aria-label="Base month"
                          class="h-8 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 px-2.5 text-xs font-mono tabular-nums text-slate-800 dark:text-slate-200 cursor-pointer">
                    <template x-for="m in availableCreatorMonths" :key="'base-' + m">
                      <option :value="m" x-text="m"></option>
                    </template>
                  </select>
                  <span class="text-xs text-slate-500 dark:text-slate-400">vs</span>
                  <select x-model="creatorMoMTargetMonth" aria-label="Target month"
                          class="h-8 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 px-2.5 text-xs font-mono tabular-nums text-slate-800 dark:text-slate-200 cursor-pointer">
                    <template x-for="m in availableCreatorMonths" :key="'target-' + m">
                      <option :value="m" x-text="m"></option>
                    </template>
                  </select>
                </div>
              </div>
              <div class="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                <div class="bg-slate-50 dark:bg-slate-950 p-3 rounded-xl border border-slate-200 dark:border-slate-800">
                  <div class="text-[10px] text-slate-500 dark:text-slate-400 font-semibold uppercase">Total audience</div>
                  <div class="text-sm font-bold mt-1 font-mono tabular-nums"
                       :class="creatorMoMStats.reach.atCap ? 'text-amber-700 dark:text-amber-300' : (creatorMoMStats.reach.diff > 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-900 dark:text-slate-100')"
                       x-text="creatorMoMStats.reach.atCap ? 'At 10M+ cap' : ((creatorMoMStats.reach.diff > 0 ? '+' : '') + formatNumber(creatorMoMStats.reach.diff) + ' (' + (creatorMoMStats.reach.pct > 0 ? '+' : '') + creatorMoMStats.reach.pct + '%)')"></div>
                </div>
                <div class="bg-slate-50 dark:bg-slate-950 p-3 rounded-xl border border-slate-200 dark:border-slate-800">
                  <div class="text-[10px] text-slate-500 dark:text-slate-400 font-semibold uppercase">Impressions</div>
                  <div class="text-sm font-bold mt-1 font-mono tabular-nums"
                       :class="creatorMoMStats.views.atCap ? 'text-amber-700 dark:text-amber-300' : (creatorMoMStats.views.diff > 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-900 dark:text-slate-100')"
                       x-text="creatorMoMStats.views.atCap ? 'At 10M+ cap' : ((creatorMoMStats.views.diff > 0 ? '+' : '') + formatNumber(creatorMoMStats.views.diff) + ' (' + (creatorMoMStats.views.pct > 0 ? '+' : '') + creatorMoMStats.views.pct + '%)')"></div>
                </div>
                <div class="bg-slate-50 dark:bg-slate-950 p-3 rounded-xl border border-slate-200 dark:border-slate-800">
                  <div class="text-[10px] text-slate-500 dark:text-slate-400 font-semibold uppercase">Followers</div>
                  <div class="text-sm font-bold mt-1 font-mono tabular-nums"
                       :class="creatorMoMStats.followers.diff > 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-900 dark:text-slate-100'"
                       x-text="(creatorMoMStats.followers.diff > 0 ? '+' : '') + formatNumber(creatorMoMStats.followers.diff) + ' (' + (creatorMoMStats.followers.pct > 0 ? '+' : '') + creatorMoMStats.followers.pct + '%)'"></div>
                </div>
                <div class="bg-slate-50 dark:bg-slate-950 p-3 rounded-xl border border-slate-200 dark:border-slate-800">
                  <div class="text-[10px] text-slate-500 dark:text-slate-400 font-semibold uppercase">Total Pins</div>
                  <div class="text-sm font-bold mt-1 font-mono tabular-nums"
                       :class="creatorMoMStats.pins.diff > 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-900 dark:text-slate-100'"
                       x-text="(creatorMoMStats.pins.diff > 0 ? '+' : '') + formatNumber(creatorMoMStats.pins.diff) + ' (' + (creatorMoMStats.pins.pct > 0 ? '+' : '') + creatorMoMStats.pins.pct + '%)'"></div>
                </div>
              </div>
            </div>

            <!-- 70 / 30 Bento Trajectory Spline & Strategy Horizon -->
            <div class="grid grid-cols-1 lg:grid-cols-10 gap-6">
              <!-- 70% Spline Trajectory Card -->
              <div class="lg:col-span-7 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 sm:p-6 flex flex-col justify-between space-y-4">
                <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <h2 class="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Performance Trajectory</h2>
                  <div class="inline-flex items-center gap-0.5 bg-slate-100 dark:bg-slate-950 p-0.5 rounded-xl border border-slate-200 dark:border-slate-800 overflow-x-auto self-start sm:self-auto">
                    <button type="button" @click="creatorChartMode = 'reach'" class="px-2.5 py-1 rounded-lg text-xs font-semibold transition whitespace-nowrap cursor-pointer" :class="creatorChartMode === 'reach' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">Total audience</button>
                    <button type="button" @click="creatorChartMode = 'views'" class="px-2.5 py-1 rounded-lg text-xs font-semibold transition whitespace-nowrap cursor-pointer" :class="creatorChartMode === 'views' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">Impressions</button>
                    <button type="button" @click="creatorChartMode = 'followers'" class="px-2.5 py-1 rounded-lg text-xs font-semibold transition whitespace-nowrap cursor-pointer" :class="creatorChartMode === 'followers' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">Followers</button>
                    <button type="button" @click="creatorChartMode = 'pins'" class="px-2.5 py-1 rounded-lg text-xs font-semibold transition whitespace-nowrap cursor-pointer" :class="creatorChartMode === 'pins' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">Total Pins</button>
                    <button type="button" @click="creatorChartMode = 'dual'" class="px-2.5 py-1 rounded-lg text-xs font-semibold transition whitespace-nowrap cursor-pointer" :class="creatorChartMode === 'dual' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">Dual</button>
                  </div>
                </div>

                <div class="flex items-center justify-between text-xs border-b border-slate-200 dark:border-slate-800 pb-2.5 font-mono tabular-nums text-slate-500 dark:text-slate-400">
                  <div class="flex items-center gap-2">
                    <span>Min: <strong class="text-slate-900 dark:text-slate-100" x-text="formatCeilingMetric(creatorChartData.min)"></strong></span>
                    <span>·</span>
                    <span>Max: <strong class="text-slate-900 dark:text-slate-100" x-text="formatCeilingMetric(creatorChartData.max)"></strong></span>
                  </div>
                  <span class="px-2 py-0.5 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-900 dark:text-slate-100 font-semibold border border-slate-200 dark:border-slate-700"
                        x-text="'Latest: ' + formatCeilingMetric(creatorChartData.latest)"></span>
                </div>

                <!-- Pure Slate Monochrome SVG Spline -->
                <div class="relative w-full h-56 overflow-hidden">
                  <div x-show="!activeCreatorSnapshots || activeCreatorSnapshots.length === 0"
                       class="w-full h-full flex items-center justify-center text-xs text-slate-500 dark:text-slate-400">
                    No historical snapshot data recorded yet.
                  </div>
                  <div x-show="activeCreatorSnapshots && activeCreatorSnapshots.length > 0" class="relative w-full h-full">
                    <svg class="w-full h-full" viewBox="0 0 800 220" preserveAspectRatio="none" role="img" aria-label="Creator trajectory chart">
                      <defs>
                        <linearGradient id="paeSlateSplineFill" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="0%" stop-color="#475569" stop-opacity="0.22" />
                          <stop offset="100%" stop-color="#475569" stop-opacity="0.0" />
                        </linearGradient>
                      </defs>

                      <g x-show="creatorChartData.dual">
                        <path :d="creatorChartData.areaPathA" fill="url(#paeSlateSplineFill)" />
                        <path :d="creatorChartData.strokePathA" fill="none" stroke="#0f172a" class="dark:stroke-slate-100" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" />
                        <path :d="creatorChartData.strokePathB" fill="none" stroke="#64748b" stroke-width="2" stroke-dasharray="5 4" stroke-linecap="round" stroke-linejoin="round" />
                      </g>

                      <g x-show="!creatorChartData.dual">
                        <path :d="creatorChartData.areaPath" fill="url(#paeSlateSplineFill)" />
                        <path :d="creatorChartData.strokePath" fill="none" :stroke="creatorChartData.strokeColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" />
                      </g>
                    </svg>

                    <div class="pointer-events-none absolute inset-0" aria-hidden="true">
                      <div x-show="creatorChartData.dual" class="relative w-full h-full">
                        <template x-for="(p, idx) in (creatorChartData.pointsA || [])" :key="'dual-a-' + idx">
                          <div>
                            <span class="absolute w-2 h-2 rounded-full bg-white dark:bg-slate-900 border-2 border-slate-900 dark:border-slate-100 -translate-x-1/2 -translate-y-1/2"
                                  :style="'left:' + ((Number(p.x) / 800) * 100) + '%;top:' + ((Number(p.y) / 220) * 100) + '%;'"></span>
                            <span class="absolute bottom-0.5 -translate-x-1/2 text-[10px] text-slate-500 dark:text-slate-400 font-mono whitespace-nowrap"
                                  :style="'left:' + ((Number(p.x) / 800) * 100) + '%;'"
                                  x-text="p.label"></span>
                          </div>
                        </template>
                        <template x-for="(p, idx) in (creatorChartData.pointsB || [])" :key="'dual-b-' + idx">
                          <span class="absolute w-1.5 h-1.5 rounded-full bg-white dark:bg-slate-900 border-2 border-slate-500 dark:border-slate-400 -translate-x-1/2 -translate-y-1/2"
                                :style="'left:' + ((Number(p.x) / 800) * 100) + '%;top:' + ((Number(p.y) / 220) * 100) + '%;'"></span>
                        </template>
                      </div>
                      <div x-show="!creatorChartData.dual" class="relative w-full h-full">
                        <template x-for="(p, idx) in (creatorChartData.points || [])" :key="'single-' + idx">
                          <div>
                            <span class="absolute w-2 h-2 rounded-full bg-white dark:bg-slate-900 border-2 -translate-x-1/2 -translate-y-1/2"
                                  :style="'left:' + ((Number(p.x) / 800) * 100) + '%;top:' + ((Number(p.y) / 220) * 100) + '%;border-color:' + creatorChartData.strokeColor + ';'"></span>
                            <span class="absolute bottom-0.5 -translate-x-1/2 text-[10px] text-slate-500 dark:text-slate-400 font-mono whitespace-nowrap"
                                  :style="'left:' + ((Number(p.x) / 800) * 100) + '%;'"
                                  x-text="p.label"></span>
                          </div>
                        </template>
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              <!-- 30% Strategy Horizon Card -->
              <div class="lg:col-span-3 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 sm:p-6 flex flex-col justify-between space-y-4">
                <div>
                  <div class="flex items-center justify-between mb-4">
                    <h2 class="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Account Horizon</h2>
                    <span class="rounded-md bg-slate-100 dark:bg-slate-800 px-2 py-0.5 text-[10px] font-mono tabular-nums font-semibold text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700"
                          x-text="(activeCreatorBoards.length || activeCreator.total_boards || 0) + ' boards'"></span>
                  </div>
                  <div class="space-y-3 text-xs">
                    <div class="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-2.5">
                      <span class="text-slate-500 dark:text-slate-400">Last Pin</span>
                      <span class="font-semibold font-mono tabular-nums text-slate-900 dark:text-slate-100"
                            x-text="formatLocaleDate(activeCreatorMeta.last_pin_at)"></span>
                    </div>
                    <template x-if="activeCreatorMeta.oldest_board_at">
                      <div class="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-2.5">
                        <span class="text-slate-500 dark:text-slate-400">Oldest Board</span>
                        <span class="font-semibold font-mono tabular-nums text-slate-900 dark:text-slate-100"
                              x-text="formatLocaleDate(activeCreatorMeta.oldest_board_at)"></span>
                      </div>
                    </template>
                    <template x-if="!activeCreatorMeta.oldest_board_at">
                      <div class="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-2.5">
                        <span class="text-slate-500 dark:text-slate-400">Oldest Indexed Pin</span>
                        <span class="font-semibold font-mono tabular-nums text-slate-900 dark:text-slate-100"
                              x-text="activeCreatorMeta.oldest_indexed_pin_at ? formatLocaleDate(activeCreatorMeta.oldest_indexed_pin_at) : '—'"></span>
                      </div>
                    </template>
                    <div class="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-2.5">
                      <span class="text-slate-500 dark:text-slate-400">Pinning Cadence</span>
                      <span class="font-semibold font-mono tabular-nums text-slate-900 dark:text-slate-100"
                            x-text="activeCreatorDetail?.pinning_velocity?.pins_per_day != null ? (activeCreatorDetail.pinning_velocity.pins_per_day + '/d') : '—'"></span>
                    </div>
                    <div class="flex items-center justify-between">
                      <span class="text-slate-500 dark:text-slate-400">Pins Added (Span)</span>
                      <span class="font-semibold font-mono tabular-nums"
                            :class="Number(activeCreatorDetail?.pinning_velocity?.pins_added || 0) > 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-700 dark:text-slate-300'"
                            x-text="formatDelta(activeCreatorDetail?.pinning_velocity?.pins_added)"></span>
                    </div>
                  </div>
                </div>

                <div class="border-t border-slate-100 dark:border-slate-800 pt-3 flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                  <span>First Seen</span>
                  <span x-text="formatLocaleDate(activeCreatorDetail?.oldest_board_at || activeCreatorDetail?.oldest_indexed_pin_at || activeCreatorDetail?.account_age?.created_at || activeCreatorDetail?.strategy_age?.oldest_board_date)"></span>
                </div>
              </div>
            </div>

${renderCreatorsProfileDomainsCard()}

            <!-- Daily Snapshot Ledger -->
            <div class="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
              <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 border-b border-slate-200 dark:border-slate-800 px-5 py-3.5 bg-slate-50 dark:bg-slate-950/60">
                <div>
                  <h2 class="text-sm font-semibold text-slate-900 dark:text-slate-100">Daily Snapshot Ledger</h2>
                  <p class="text-xs text-slate-500 dark:text-slate-400">Recorded audience, impressions, and pin count deltas over time.</p>
                </div>

                <div class="flex items-center gap-2 flex-wrap self-start sm:self-auto">
                  <!-- Density Segmented Control: Comfortable / Compact -->
                  <div class="inline-flex items-center rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-0.5 text-xs">
                    <button type="button" @click="creatorSnapDensity = 'comfortable'"
                            class="px-2.5 py-1 rounded-lg font-semibold transition cursor-pointer"
                            :class="creatorSnapDensity === 'comfortable' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">
                      Comfortable
                    </button>
                    <button type="button" @click="creatorSnapDensity = 'compact'"
                            class="px-2.5 py-1 rounded-lg font-semibold transition cursor-pointer"
                            :class="creatorSnapDensity === 'compact' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">
                      Compact
                    </button>
                  </div>

                  <select x-model="creatorSnapTimeframe" @change="creatorSnapPage = 1" aria-label="Snapshot rows per page"
                          class="h-8 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-2.5 text-xs font-semibold text-slate-700 dark:text-slate-300 cursor-pointer">
                    <option value="10">10 rows</option>
                    <option value="25">25 rows</option>
                    <option value="50">50 rows</option>
                    <option value="100">100 rows</option>
                  </select>

                  <span class="px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 text-xs font-mono tabular-nums font-semibold text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700"
                        x-text="activeCreatorSnapshots.length + ' snapshots'"></span>
                </div>
              </div>

              <div class="overflow-x-auto">
                <table class="w-full text-left text-xs border-collapse">
                  <thead class="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 text-[11px] uppercase tracking-wider text-slate-500 dark:text-slate-400 font-semibold">
                    <tr>
                      <th class="py-3 px-5">Recorded Date</th>
                      <th class="py-3 px-4 text-right">Total audience</th>
                      <th class="py-3 px-4 text-right">Impressions</th>
                      <th class="py-3 px-4 text-right">Total Pins</th>
                      <th class="py-3 px-5 text-right">Action</th>
                    </tr>
                    <tr class="bg-slate-100/70 dark:bg-slate-800/40 font-semibold border-t border-slate-200 dark:border-slate-800 normal-case">
                      <td class="py-2 px-5 text-slate-900 dark:text-slate-100 font-mono tabular-nums">Net Change (Page)</td>
                      <td class="py-2 px-4 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300" x-text="creatorSnapshotsNetChange.reach"></td>
                      <td class="py-2 px-4 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300" x-text="creatorSnapshotsNetChange.views"></td>
                      <td class="py-2 px-4 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300" x-text="creatorSnapshotsNetChange.pins"></td>
                      <td class="py-2 px-5"></td>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-slate-100 dark:divide-slate-800/80 font-mono tabular-nums">
                    <template x-for="(s, idx) in paginatedCreatorSnapshots" :key="s.id || idx">
                      <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition group">
                        <td class="px-5 font-sans text-slate-700 dark:text-slate-300 font-medium"
                            :class="creatorSnapDensity === 'comfortable' ? 'py-3.5' : 'py-2'"
                            x-text="formatSnapshotDate(s.recorded_date || s.created_at)"></td>
                        <td class="px-4 text-right" :class="creatorSnapDensity === 'comfortable' ? 'py-3.5' : 'py-2'">
                          <span class="font-semibold text-slate-900 dark:text-slate-100" x-text="formatCeilingMetric(s.monthly_reach)"></span>
                          <template x-if="s.reach_at_cap">
                            <span class="ml-1.5 inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-sans font-semibold bg-amber-50 text-amber-800 border border-amber-200 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800/60">At 10M+ cap</span>
                          </template>
                          <template x-if="!s.reach_at_cap && s.delta_reach != null">
                            <span class="ml-1.5 text-[11px]"
                                  :class="Number(s.delta_reach || 0) > 0 ? 'text-emerald-700 dark:text-emerald-400 font-semibold' : 'text-slate-500 dark:text-slate-400'"
                                  x-text="'(' + formatDelta(s.delta_reach) + ')'"></span>
                          </template>
                        </td>
                        <td class="px-4 text-right" :class="creatorSnapDensity === 'comfortable' ? 'py-3.5' : 'py-2'">
                          <span class="font-semibold text-slate-900 dark:text-slate-100" x-text="formatCeilingMetric(s.profile_views)"></span>
                          <template x-if="s.views_at_cap">
                            <span class="ml-1.5 inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-sans font-semibold bg-amber-50 text-amber-800 border border-amber-200 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800/60">At 10M+ cap</span>
                          </template>
                          <template x-if="!s.views_at_cap && s.delta_views != null">
                            <span class="ml-1.5 text-[11px]"
                                  :class="Number(s.delta_views || 0) > 0 ? 'text-emerald-700 dark:text-emerald-400 font-semibold' : 'text-slate-500 dark:text-slate-400'"
                                  x-text="'(' + formatDelta(s.delta_views) + ')'"></span>
                          </template>
                        </td>
                        <td class="px-4 text-right" :class="creatorSnapDensity === 'comfortable' ? 'py-3.5' : 'py-2'">
                          <span class="font-semibold text-slate-900 dark:text-slate-100" x-text="formatNumber(s.total_pins)"></span>
                          <span class="ml-1.5 text-[11px]"
                                :class="Number(s.delta_pins || 0) > 0 ? 'text-emerald-700 dark:text-emerald-400 font-semibold' : 'text-slate-500 dark:text-slate-400'"
                                x-text="s.delta_pins != null ? ('(' + formatDelta(s.delta_pins) + ')') : ''"></span>
                        </td>
                        <td class="px-5 text-right" :class="creatorSnapDensity === 'comfortable' ? 'py-3.5' : 'py-2'">
                          <button type="button" @click="deleteSnapshotAction(s.id)" aria-label="Delete snapshot"
                                  class="p-1 rounded-lg text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 transition cursor-pointer">
                            <i data-lucide="trash-2" class="w-3.5 h-3.5" aria-hidden="true"></i>
                          </button>
                        </td>
                      </tr>
                    </template>
                  </tbody>
                </table>
              </div>

              <div x-show="filteredCreatorSnapshotRows.length > 0"
                   class="flex items-center justify-between border-t border-slate-200 dark:border-slate-800 px-5 py-3 bg-slate-50 dark:bg-slate-950/60 text-xs text-slate-500 dark:text-slate-400">
                <span class="font-mono tabular-nums" x-text="paginatedCreatorSnapshots.length + ' of ' + filteredCreatorSnapshotRows.length + ' snapshots'"></span>
                <div class="flex items-center gap-2">
                  <button type="button" @click="creatorSnapPage = Math.max(1, creatorSnapPage - 1)" :disabled="creatorSnapPage <= 1"
                          class="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-1 text-xs font-semibold text-slate-700 dark:text-slate-300 disabled:opacity-40 cursor-pointer">Previous</button>
                  <span class="font-mono tabular-nums text-slate-700 dark:text-slate-300"
                        x-text="'Page ' + creatorSnapPage + ' / ' + creatorSnapshotsTotalPages"></span>
                  <button type="button" @click="creatorSnapPage = Math.min(creatorSnapshotsTotalPages, creatorSnapPage + 1)"
                          :disabled="creatorSnapPage >= creatorSnapshotsTotalPages"
                          class="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-1 text-xs font-semibold text-slate-700 dark:text-slate-300 disabled:opacity-40 cursor-pointer">Next</button>
                </div>
              </div>
            </div>
          </div>`;
}
