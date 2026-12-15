/**
 * Account Studio — Tab 1: Overview (Calm Slate 70/30 Trajectory Spline + Daily Snapshot Ledger)
 */
import { renderStudioTh, renderPaginationBar } from '../shared/ssr-primitives.mjs';
import { renderCreatorsProfileDomainsCard } from './creators-profile-domains-card.mjs';

function renderMoMStatCard(label, key, hasCap = false) {
  const clsExpr = hasCap
    ? `creatorMoMStats.${key}.atCap || Number(creatorMoMStats.${key}.diff || 0) === 0 ? 'pae-muted' : (creatorMoMStats.${key}.diff > 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400')`
    : `Number(creatorMoMStats.${key}.diff || 0) === 0 ? 'pae-muted' : (creatorMoMStats.${key}.diff > 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400')`;
  const valExpr = `(Number(creatorMoMStats.${key}.diff || 0) === 0 ? '—' : ((creatorMoMStats.${key}.diff > 0 ? '+' : '') + formatNumber(creatorMoMStats.${key}.diff) + ' (' + (creatorMoMStats.${key}.pct > 0 ? '+' : '') + creatorMoMStats.${key}.pct + '%)'))`;
  const textExpr = hasCap ? `creatorMoMStats.${key}.atCap ? '—' : ${valExpr}` : valExpr;
  return `<div class="pae-panel p-3">
    <div class="text-[10px] pae-muted font-semibold uppercase">${label}</div>
    <div class="text-sm font-bold mt-1 pae-num" :class="${clsExpr}" x-text="${textExpr}"></div>
  </div>`;
}

function renderSnapshotCapTd(metricProp, capProp, deltaProp) {
  return `<td class="px-4 text-right" :class="creatorSnapDensity === 'comfortable' ? 'py-3.5' : 'py-2'">
    <span class="font-semibold pae-text" x-text="formatCeilingMetric(s.${metricProp})"></span>
    <template x-if="s.${capProp}">
      <span class="ml-1.5 text-[11px] pae-muted">—</span>
    </template>
    <template x-if="!s.${capProp} && s.${deltaProp} != null">
      <span class="ml-1.5 text-[11px]"
            :class="Number(s.${deltaProp} || 0) > 0 ? 'text-emerald-700 dark:text-emerald-400 font-semibold' : (Number(s.${deltaProp} || 0) < 0 ? 'text-rose-600 dark:text-rose-400 font-semibold' : 'pae-muted')"
            x-text="Number(s.${deltaProp} || 0) === 0 ? '—' : formatDelta(s.${deltaProp})"></span>
    </template>
  </td>`;
}

export function renderCreatorsProfileOverview() {
  const chartTab = (mode, label) =>
    `<button type="button" @click="creatorChartMode = '${mode}'" class="px-2.5 py-1 rounded-lg text-xs font-semibold transition whitespace-nowrap cursor-pointer" :class="creatorChartMode === '${mode}' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">${label}</button>`;
  const densityBtn = (mode, label) =>
    `<button type="button" @click="creatorSnapDensity = '${mode}'" class="px-2.5 py-1 rounded-lg font-semibold transition cursor-pointer" :class="creatorSnapDensity === '${mode}' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">${label}</button>`;

  return `          <!-- TAB 1: OVERVIEW -->
          <div id="creator-panel-overview" role="tabpanel" aria-labelledby="creator-tab-overview" x-show="activeCreatorTab === 'overview'" class="space-y-6">

            <!-- Time Range & Month Comparison Bar -->
            <div class="pae-card p-3.5 sm:px-5 flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
              <div class="flex items-center gap-2 flex-wrap">
                <span class="text-xs font-semibold pae-muted">Range</span>
                <div class="inline-flex items-center bg-slate-100 dark:bg-slate-950 p-0.5 rounded-xl border pae-border">
                  <template x-for="tr in ['7D', '30D', '90D', 'YTD', 'ALL']" :key="tr">
                    <button type="button" @click="creatorTimeRange = tr" class="rounded-lg px-2.5 py-1 text-xs font-semibold transition cursor-pointer pae-num"
                            :class="creatorTimeRange === tr ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'" x-text="tr"></button>
                  </template>
                </div>
              </div>

              <div class="flex items-center gap-2.5 flex-wrap">
                <div class="flex items-center gap-1.5">
                  <label for="pae-creator-month-select" class="text-xs font-semibold pae-muted">Month:</label>
                  <select id="pae-creator-month-select" x-model="creatorSelectedMonth" class="pae-input h-8 px-2.5 pae-num cursor-pointer">
                    <option value="all">All Months</option>
                    <template x-for="m in availableCreatorMonths" :key="m"><option :value="m" x-text="m"></option></template>
                  </select>
                </div>

                <button type="button" @click="creatorMoMMode = !creatorMoMMode"
                        class="inline-flex h-8 items-center gap-1.5 rounded-xl border px-3 text-xs font-semibold transition cursor-pointer"
                        :class="creatorMoMMode ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100' : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'">
                  <i data-lucide="bar-chart-2" class="w-3.5 h-3.5" aria-hidden="true"></i>
                  <span>Compare Months</span>
                </button>
              </div>
            </div>

            <!-- Month-over-Month Comparison Panel -->
            <div x-show="creatorMoMMode" class="pae-card p-5 space-y-4">
              <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b pae-border pb-3.5">
                <div>
                  <h3 class="text-sm font-semibold pae-text">Month-over-Month Comparison</h3>
                  <p class="text-xs pae-muted">Compare two recorded months to measure audience and catalog shifts.</p>
                </div>
                <div class="flex items-center gap-2 flex-wrap">
                  <select x-model="creatorMoMBaseMonth" aria-label="Base month" class="pae-input h-8 px-2.5 pae-num cursor-pointer">
                    <template x-for="m in availableCreatorMonths" :key="'base-' + m"><option :value="m" x-text="m"></option></template>
                  </select>
                  <span class="text-xs pae-muted">vs</span>
                  <select x-model="creatorMoMTargetMonth" aria-label="Target month" class="pae-input h-8 px-2.5 pae-num cursor-pointer">
                    <template x-for="m in availableCreatorMonths" :key="'target-' + m"><option :value="m" x-text="m"></option></template>
                  </select>
                </div>
              </div>
              <div class="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                ${renderMoMStatCard('Total audience', 'reach', true)}
                ${renderMoMStatCard('Impressions', 'views', true)}
                ${renderMoMStatCard('Followers', 'followers', false)}
                ${renderMoMStatCard('Total Pins', 'pins', false)}
              </div>
            </div>

            <!-- 70 / 30 Bento Trajectory Spline & Strategy Horizon -->
            <div class="grid grid-cols-1 lg:grid-cols-10 gap-6">
              <div class="lg:col-span-7 pae-card p-5 sm:p-6 flex flex-col justify-between space-y-4">
                <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <h2 class="pae-th">Performance Trajectory</h2>
                  <div class="inline-flex items-center gap-0.5 bg-slate-100 dark:bg-slate-950 p-0.5 rounded-xl border pae-border overflow-x-auto self-start sm:self-auto">
                    ${chartTab('reach', 'Total audience')}
                    ${chartTab('views', 'Impressions')}
                    ${chartTab('followers', 'Followers')}
                    ${chartTab('pins', 'Total Pins')}
                    ${chartTab('dual', 'Dual')}
                  </div>
                </div>

                <div class="flex items-center justify-between text-xs border-b pae-border pb-2.5 pae-num pae-muted">
                  <div class="flex items-center gap-2">
                    <span>Min: <strong class="pae-text" x-text="formatCeilingMetric(creatorChartData.min)"></strong></span>
                    <span>·</span>
                    <span>Max: <strong class="pae-text" x-text="formatCeilingMetric(creatorChartData.max)"></strong></span>
                  </div>
                  <span class="pae-badge rounded-lg pae-text font-semibold" x-text="'Latest: ' + formatCeilingMetric(creatorChartData.latest)"></span>
                </div>

                <!-- Pure Slate Monochrome SVG Spline (preserved HTML overlays & dark-mode dot tokens) -->
                <div class="relative w-full h-56 overflow-hidden">
                  <div x-show="!activeCreatorSnapshots || activeCreatorSnapshots.length === 0" class="w-full h-full flex items-center justify-center text-xs pae-muted">No historical snapshot data recorded yet.</div>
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
                                  :style="'left:' + ((Number(p.x) / 800) * 100) + '%;'" x-text="p.label"></span>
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
                                  :style="'left:' + ((Number(p.x) / 800) * 100) + '%;'" x-text="p.label"></span>
                          </div>
                        </template>
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              <!-- 30% Strategy Horizon Card -->
              <div class="lg:col-span-3 pae-card p-5 sm:p-6 flex flex-col justify-between space-y-4">
                <div>
                  <div class="flex items-center justify-between mb-4">
                    <h2 class="pae-th">Account Horizon</h2>
                    <span class="pae-badge pae-num rounded-md text-[10px] font-semibold" x-text="(activeCreatorBoards.length || activeCreator.total_boards || 0) + ' boards'"></span>
                  </div>
                  <div class="space-y-3 text-xs">
                    <div class="flex items-center justify-between border-b pae-border pb-2.5">
                      <span class="pae-muted">Last Pin</span>
                      <span class="font-semibold pae-num pae-text" x-text="formatLocaleDate(activeCreatorMeta.last_pin_at)"></span>
                    </div>
                    <template x-if="activeCreatorMeta.oldest_board_at">
                      <div class="flex items-center justify-between border-b pae-border pb-2.5">
                        <span class="pae-muted">Oldest Board</span>
                        <span class="font-semibold pae-num pae-text" x-text="formatLocaleDate(activeCreatorMeta.oldest_board_at)"></span>
                      </div>
                    </template>
                    <template x-if="!activeCreatorMeta.oldest_board_at">
                      <div class="flex items-center justify-between border-b pae-border pb-2.5">
                        <span class="pae-muted">Oldest Indexed Pin</span>
                        <span class="font-semibold pae-num pae-text" x-text="activeCreatorMeta.oldest_indexed_pin_at ? formatLocaleDate(activeCreatorMeta.oldest_indexed_pin_at) : '—'"></span>
                      </div>
                    </template>
                    <div class="flex items-center justify-between border-b pae-border pb-2.5">
                      <span class="pae-muted">Pinning Cadence</span>
                      <span class="font-semibold pae-num pae-text" x-text="activeCreatorDetail?.pinning_velocity?.pins_per_day != null ? (activeCreatorDetail.pinning_velocity.pins_per_day + '/d') : '—'"></span>
                    </div>
                    <div class="flex items-center justify-between">
                      <span class="pae-muted">Pins Added (Span)</span>
                      <span class="font-semibold pae-num" :class="Number(activeCreatorDetail?.pinning_velocity?.pins_added || 0) > 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-700 dark:text-slate-300'" x-text="formatDelta(activeCreatorDetail?.pinning_velocity?.pins_added)"></span>
                    </div>
                  </div>
                </div>
                <div class="border-t pae-border pt-3 flex items-center justify-between text-[11px] pae-muted pae-num">
                  <span>First Seen</span>
                  <span x-text="formatLocaleDate(activeCreatorDetail?.oldest_board_at || activeCreatorDetail?.oldest_indexed_pin_at || activeCreatorDetail?.account_age?.created_at || activeCreatorDetail?.strategy_age?.oldest_board_date)"></span>
                </div>
              </div>
            </div>

${renderCreatorsProfileDomainsCard()}

            <!-- Daily Snapshot Ledger -->
            <div class="pae-card overflow-hidden">
              <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 border-b pae-border px-5 py-3.5 bg-slate-50 dark:bg-slate-950/60">
                <div>
                  <h2 class="text-sm font-semibold pae-text">Daily Snapshot Ledger</h2>
                  <p class="text-xs pae-muted">Recorded audience, impressions, and pin count deltas over time.</p>
                </div>
                <div class="flex items-center gap-2 flex-wrap self-start sm:self-auto">
                  <div class="pae-surface inline-flex items-center rounded-xl p-0.5 text-xs">
                    ${densityBtn('comfortable', 'Comfortable')}
                    ${densityBtn('compact', 'Compact')}
                  </div>
                  <select x-model="creatorSnapTimeframe" @change="creatorSnapPage = 1" aria-label="Snapshot rows per page" class="pae-input h-8 px-2.5 font-semibold cursor-pointer">
                    <option value="10">10 rows</option>
                    <option value="25">25 rows</option>
                    <option value="50">50 rows</option>
                    <option value="100">100 rows</option>
                  </select>
                  <span class="pae-badge pae-num px-2.5 py-1 rounded-lg text-xs font-semibold" x-text="activeCreatorSnapshots.length + ' snapshots'"></span>
                </div>
              </div>

              <div class="overflow-x-auto">
                <table class="w-full text-left text-xs border-collapse">
                  <thead class="border-b pae-border bg-slate-50 dark:bg-slate-950/60">
                    <tr>
                      ${renderStudioTh({ label: 'Recorded Date', className: 'py-3 px-5' })}
                      ${renderStudioTh({ label: 'Total audience', align: 'right', className: 'py-3 px-4' })}
                      ${renderStudioTh({ label: 'Impressions', align: 'right', className: 'py-3 px-4' })}
                      ${renderStudioTh({ label: 'Total Pins', align: 'right', className: 'py-3 px-4' })}
                      ${renderStudioTh({ label: 'Action', align: 'right', className: 'py-3 px-5' })}
                    </tr>
                    <tr class="bg-slate-100/70 dark:bg-slate-800/40 font-semibold border-t pae-border normal-case">
                      <td class="py-2 px-5 pae-text pae-num">Net Change (Page)</td>
                      <td class="py-2 px-4 text-right pae-num" :class="String(creatorSnapshotsNetChange.reach).startsWith('+') ? 'text-emerald-700 dark:text-emerald-400' : (String(creatorSnapshotsNetChange.reach).startsWith('-') ? 'text-rose-600 dark:text-rose-400' : 'pae-muted')" x-text="creatorSnapshotsNetChange.reach"></td>
                      <td class="py-2 px-4 text-right pae-num" :class="String(creatorSnapshotsNetChange.views).startsWith('+') ? 'text-emerald-700 dark:text-emerald-400' : (String(creatorSnapshotsNetChange.views).startsWith('-') ? 'text-rose-600 dark:text-rose-400' : 'pae-muted')" x-text="creatorSnapshotsNetChange.views"></td>
                      <td class="py-2 px-4 text-right pae-num" :class="String(creatorSnapshotsNetChange.pins).startsWith('+') ? 'text-emerald-700 dark:text-emerald-400' : (String(creatorSnapshotsNetChange.pins).startsWith('-') ? 'text-rose-600 dark:text-rose-400' : 'pae-muted')" x-text="creatorSnapshotsNetChange.pins"></td>
                      <td class="py-2 px-5"></td>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-slate-100 dark:divide-slate-800/80 pae-num">
                    <template x-for="(s, idx) in paginatedCreatorSnapshots" :key="s.id || idx">
                      <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition group">
                        <td class="px-5 font-sans text-slate-700 dark:text-slate-300 font-medium" :class="creatorSnapDensity === 'comfortable' ? 'py-3.5' : 'py-2'" x-text="formatSnapshotDate(s.recorded_date || s.created_at)"></td>
                        ${renderSnapshotCapTd('monthly_reach', 'reach_at_cap', 'delta_reach')}
                        ${renderSnapshotCapTd('profile_views', 'views_at_cap', 'delta_views')}
                        <td class="px-4 text-right" :class="creatorSnapDensity === 'comfortable' ? 'py-3.5' : 'py-2'">
                          <span class="font-semibold pae-text" x-text="formatNumber(s.total_pins)"></span>
                          <span class="ml-1.5 text-[11px]" :class="Number(s.delta_pins || 0) > 0 ? 'text-emerald-700 dark:text-emerald-400 font-semibold' : 'pae-muted'" x-text="s.delta_pins != null ? ('(' + formatDelta(s.delta_pins) + ')') : ''"></span>
                        </td>
                        <td class="px-5 text-right" :class="creatorSnapDensity === 'comfortable' ? 'py-3.5' : 'py-2'">
                          <button type="button" @click="deleteSnapshotAction(s.id)" aria-label="Delete snapshot" class="pae-icon-btn border-0 bg-transparent p-1 rounded-lg">
                            <i data-lucide="trash-2" class="w-3.5 h-3.5" aria-hidden="true"></i>
                          </button>
                        </td>
                      </tr>
                    </template>
                  </tbody>
                </table>
              </div>

              ${renderPaginationBar({
                showExpr: 'filteredCreatorSnapshotRows.length > 0',
                summaryExpr: "paginatedCreatorSnapshots.length + ' of ' + filteredCreatorSnapshotRows.length + ' snapshots'",
                pageExpr: 'creatorSnapPage',
                totalPagesExpr: 'creatorSnapshotsTotalPages',
                pagePrefix: 'Page ',
                prevClick: 'creatorSnapPage = Math.max(1, creatorSnapPage - 1)',
                nextClick: 'creatorSnapPage = Math.min(creatorSnapshotsTotalPages, creatorSnapPage + 1)'
              })}
            </div>
          </div>`;
}
