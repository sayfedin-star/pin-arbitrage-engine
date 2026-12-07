/**
 * Pin Details UI — Tab 2 (Snapshot Log) & Tab 3 (Dual-SERP Rankings)
 * (`src/ui/pin-details/view-ledger-rankings.mjs`, <= 345 LOC)
 */

export function getPinDetailsLedgerAndRankingsHtml() {
  return `
        <!-- TAB 2: SNAPSHOT LOG -->
        <div
          id="pin-panel-ledger"
          role="tabpanel"
          aria-labelledby="pin-tab-ledger"
          x-show="activeTab === 'ledger'"
          class="space-y-4"
        >
          <!-- Ledger Controls Ribbon -->
          <div class="p-3.5 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs shadow-xs">
            <div class="flex items-center gap-2 flex-wrap">
              <span class="text-slate-500 dark:text-slate-400 font-medium">Daily Snapshots:</span>
              <span class="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100">
                <template x-if="totalUnfilteredDaysCount() > filteredDays().length">
                  <span>Showing <span x-text="filteredDays().length"></span> of <span x-text="totalUnfilteredDaysCount()"></span> entries</span>
                </template>
                <template x-if="totalUnfilteredDaysCount() <= filteredDays().length">
                  <span x-text="formatAuditLogSummaryCount()"></span>
                </template>
              </span>
              <template x-if="dossier?.trajectory?.anchor_date">
                <span class="px-2 py-0.5 rounded-md text-[10px] font-mono bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300" x-text="'Anchor: ' + dossier.trajectory.anchor_date"></span>
              </template>
              <button type="button" @click="expandAllDays()" class="text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white underline text-[11px] ml-2 cursor-pointer">Expand All</button>
              <span class="text-slate-300 dark:text-slate-700" aria-hidden="true">|</span>
              <button type="button" @click="collapseAllDays()" class="text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white underline text-[11px] cursor-pointer">Collapse All</button>
            </div>

            <div class="flex items-center gap-2">
              <label for="pin-ledger-kw-filter" class="text-slate-500 dark:text-slate-400 text-[11px]">Filter Keyword:</label>
              <select
                id="pin-ledger-kw-filter"
                x-model="selectedKeywordFilter"
                class="px-2.5 py-1 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-medium text-slate-800 dark:text-slate-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 cursor-pointer"
              >
                <option value="ALL">All Keywords</option>
                <template x-for="kw in (dossier?.dual_serp?.ranking_keywords || [])" :key="kw.keyword_id || kw.keyword">
                  <option :value="kw.keyword" x-text="decodeText(kw.keyword) + ' (' + formatKeywordRankBadge(kw, true) + ')'"></option>
                </template>
              </select>
            </div>
          </div>

          <!-- Chronological Daily Table -->
          <div class="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden shadow-xs">
            <div class="overflow-x-auto">
              <table class="w-full text-left text-xs border-collapse">
                <thead>
                  <tr class="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 text-slate-500 dark:text-slate-400 font-mono text-[10.5px] uppercase tracking-wider">
                    <th class="py-3 px-4 w-10"></th>
                    <th class="py-3 px-4">Snapshot Date</th>
                    <th class="py-3 px-4 text-right">Total Saves</th>
                    <th class="py-3 px-4 text-right">Save Vel</th>
                    <th class="py-3 px-4 text-right">Repins</th>
                    <th class="py-3 px-4 text-right">Repin Vel</th>
                    <th class="py-3 px-4">SERP Rankings</th>
                    <th class="py-3 px-4 text-right">Actions</th>
                  </tr>
                </thead>
                <template x-for="(day, dIdx) in filteredDays()" :key="getDayRowKey(day)">
                  <tbody class="divide-y divide-slate-100 dark:divide-slate-800 border-b border-slate-200 dark:border-slate-800">
                    <tr class="hover:bg-slate-50/80 dark:hover:bg-slate-800/50 transition group">
                      <td class="py-3 px-4 text-center">
                        <button
                          type="button"
                          @click="toggleDayExpanded(getDayRowKey(day))"
                          :aria-expanded="isDayExpanded(getDayRowKey(day)) ? 'true' : 'false'"
                          :aria-label="'Toggle keyword details for ' + day.snapshot_date"
                          class="p-1 rounded text-slate-500 hover:text-slate-900 dark:hover:text-white cursor-pointer"
                        >
                          <svg class="w-4 h-4 transition-transform duration-200" :class="isDayExpanded(getDayRowKey(day)) ? 'rotate-90 text-slate-900 dark:text-slate-100' : ''" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>
                        </button>
                      </td>

                      <td class="py-3 px-4 font-mono tabular-nums whitespace-nowrap cursor-pointer" @click="toggleDayExpanded(getDayRowKey(day))">
                        <div class="flex items-center gap-1.5">
                          <span class="font-semibold text-slate-900 dark:text-slate-100" x-text="day.snapshot_date"></span>
                          <template x-if="formatSnapshotTime(day)">
                            <span class="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 font-mono" x-text="formatSnapshotTime(day)"></span>
                          </template>
                        </div>
                        <div class="flex items-center gap-1.5 mt-0.5">
                          <template x-if="dIdx === 0">
                            <span class="text-[10px] text-slate-500 dark:text-slate-400 font-sans font-medium">Latest</span>
                          </template>
                          <template x-if="day.is_baseline">
                            <span class="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 font-sans font-medium">Day-1 Anchor</span>
                          </template>
                          <template x-if="dIdx > 0 && day.is_intraday_checkpoint">
                            <span class="text-[10px] text-slate-500 dark:text-slate-400 font-sans">Intraday</span>
                          </template>
                        </div>
                      </td>

                      <td class="py-3 px-4 text-right font-mono tabular-nums whitespace-nowrap">
                        <div class="font-semibold text-slate-900 dark:text-slate-100" x-text="formatNumber(day.save_count)"></div>
                        <div class="mt-0.5">
                          <span
                            class="inline-flex items-center rounded text-[10.5px] font-semibold"
                            :class="isPositiveDayDelta(day) ? 'px-1.5 py-0.5 bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400'"
                            x-text="formatDayDelta(day)"
                          ></span>
                        </div>
                      </td>

                      <td class="py-3 px-4 text-right font-mono tabular-nums whitespace-nowrap">
                        <span
                          class="font-semibold rounded"
                          :class="isPositiveRowVelocity(day) ? 'px-1.5 py-0.5 bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'text-slate-600 dark:text-slate-400'"
                          x-text="formatRowVelocity(day)"
                        ></span>
                      </td>

                      <td class="py-3 px-4 text-right font-mono tabular-nums whitespace-nowrap text-slate-700 dark:text-slate-300 font-medium">
                        <span x-text="formatNumber(day.repin_count)"></span>
                      </td>

                      <td class="py-3 px-4 text-right font-mono tabular-nums whitespace-nowrap">
                        <span
                          class="font-semibold rounded"
                          :class="isPositiveRowRepinVelocity(day) ? 'px-1.5 py-0.5 bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'text-slate-600 dark:text-slate-400'"
                          x-text="formatRowRepinVelocity(day)"
                        ></span>
                      </td>

                      <td class="py-3 px-4">
                        <div class="flex items-center gap-1.5 flex-wrap">
                          <template x-for="kw in (day.ranking_keywords || []).slice(0, 4)" :key="kw.keyword">
                            <span
                              class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10.5px] font-mono tabular-nums border"
                              :class="isKeywordDisplacedOrUnranked(kw) ? 'bg-white dark:bg-slate-900 text-slate-500 dark:text-slate-400 border-slate-200 dark:border-slate-700' : 'bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-200 border-slate-200 dark:border-slate-700'"
                            >
                              <span x-text="decodeText(kw.keyword)"></span>
                              <span class="font-semibold" x-text="formatKeywordRankBadge(kw)"></span>
                            </span>
                          </template>
                          <template x-if="(day.ranking_keywords || []).length > 4">
                            <span class="text-[10.5px] text-slate-500 dark:text-slate-400 font-mono" x-text="'+' + ((day.ranking_keywords || []).length - 4) + ' more'"></span>
                          </template>
                          <template x-if="(!day.ranking_keywords || day.ranking_keywords.length === 0) && (dossier?.newborn_context || (dossier?.campaigns || []).some((tc) => tc.source_type === 'newborn'))">
                            <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10.5px] font-mono bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700">
                              <span>Discovery Anchor</span>
                              <span x-show="dossier?.newborn_context?.seed_query" x-text="'· ' + decodeText(dossier?.newborn_context?.seed_query || '')"></span>
                            </span>
                          </template>
                        </div>
                      </td>

                      <td class="py-3 px-4 text-right whitespace-nowrap">
                        <button
                          type="button"
                          @click="day.is_intraday_checkpoint && day.snapshot_id ? requestDeleteSnapshot(day.snapshot_id, day.snapshot_date) : requestDeleteDay(day.snapshot_date)"
                          class="p-1.5 rounded-md hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500 hover:text-slate-900 dark:hover:text-white transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                          aria-label="Remove snapshot row"
                          title="Remove this snapshot row"
                        >
                          <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg>
                        </button>
                      </td>
                    </tr>

                    <!-- Accordion Sub-Drawer: Keywords for this Day -->
                    <tr x-show="isDayExpanded(getDayRowKey(day))" class="bg-slate-50/80 dark:bg-slate-950/50">
                      <td colspan="8" class="p-4 border-t border-slate-200 dark:border-slate-800">
                        <div class="space-y-3">
                          <div class="flex items-center justify-between text-xs">
                            <span class="font-semibold text-slate-700 dark:text-slate-300">SERP Keywords for <span class="font-mono text-slate-900 dark:text-slate-100" x-text="day.snapshot_date + (formatSnapshotTime(day) ? (' ' + formatSnapshotTime(day)) : '')"></span></span>
                            <span class="text-slate-500 dark:text-slate-400 font-mono text-[11px]" x-text="(day.ranking_keywords || []).length + ' keywords indexed'"></span>
                          </div>

                          <div class="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
                            <table class="w-full text-left text-xs">
                              <thead>
                                <tr class="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 text-slate-500 dark:text-slate-400 font-mono text-[10px] uppercase tracking-wider">
                                  <th class="py-2 px-3">Keyword</th>
                                  <th class="py-2 px-3">Rank</th>
                                  <th class="py-2 px-3">SERP Tier</th>
                                  <th class="py-2 px-3 text-center">24h Movement</th>
                                  <th class="py-2 px-3 text-right">Remove</th>
                                </tr>
                              </thead>
                              <tbody class="divide-y divide-slate-100 dark:divide-slate-800">
                                <template x-for="kw in filteredKeywordsForDay(day)" :key="kw.keyword">
                                  <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/60 transition">
                                    <td class="py-2 px-3 font-medium text-slate-900 dark:text-slate-100">
                                      <a :href="'/keywords?q=' + encodeURIComponent(kw.keyword)" class="hover:underline" x-text="decodeText(kw.keyword)"></a>
                                    </td>
                                    <td class="py-2 px-3 font-mono tabular-nums font-semibold text-slate-800 dark:text-slate-200">
                                      <span x-text="formatKeywordRankBadge(kw, true)"></span>
                                    </td>
                                    <td class="py-2 px-3">
                                      <span class="px-2 py-0.5 rounded-md text-[10px] font-semibold uppercase tracking-wider" :class="getKeywordTierClass(kw)" x-text="getKeywordTierLabel(kw)"></span>
                                    </td>
                                    <td class="py-2 px-3 text-center font-mono tabular-nums text-[11px]">
                                      <template x-if="keywordRankMovement(getDayRowKey(day), kw).status === 'up'">
                                        <span class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400 font-semibold" x-text="'+' + keywordRankMovement(getDayRowKey(day), kw).delta + ' spots'"></span>
                                      </template>
                                      <template x-if="keywordRankMovement(getDayRowKey(day), kw).status === 'down'">
                                        <span class="inline-flex items-center gap-1 text-slate-600 dark:text-slate-400 font-semibold" x-text="'-' + keywordRankMovement(getDayRowKey(day), kw).delta + ' spots'"></span>
                                      </template>
                                      <template x-if="keywordRankMovement(getDayRowKey(day), kw).status === 'steady'">
                                        <span class="text-slate-500 dark:text-slate-400">0 (Stable)</span>
                                      </template>
                                      <template x-if="keywordRankMovement(getDayRowKey(day), kw).status === 'new'">
                                        <span class="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 text-[10px] font-semibold">New</span>
                                      </template>
                                    </td>
                                    <td class="py-2 px-3 text-right">
                                      <button
                                        type="button"
                                        @click="requestDeleteSerpBadge(kw, day.snapshot_date)"
                                        class="p-1 rounded text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white transition cursor-pointer"
                                        aria-label="Remove keyword ranking"
                                        title="Remove keyword ranking"
                                      >
                                        <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>
                                      </button>
                                    </td>
                                  </tr>
                                </template>
                              </tbody>
                            </table>
                          </div>
                        </div>
                      </td>
                    </tr>
                  </tbody>
                </template>
                <template x-if="filteredDays().length === 0">
                  <tbody>
                    <tr>
                      <td colspan="8" class="py-8 px-4 text-center text-xs text-slate-500 dark:text-slate-400">
                        No historical snapshot entries match the current timeframe or keyword filter.
                      </td>
                    </tr>
                  </tbody>
                </template>
              </table>
            </div>
          </div>
        </div>

        <!-- TAB 3: DUAL-SERP RANKINGS -->
        <div
          id="pin-panel-rankings"
          role="tabpanel"
          aria-labelledby="pin-tab-rankings"
          x-show="activeTab === 'rankings'"
          class="space-y-4"
        >
          <div class="p-4 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs shadow-xs">
            <div class="flex items-center gap-2.5 flex-wrap">
              <span class="text-slate-500 dark:text-slate-400 font-medium">Ranked Keywords:</span>
              <span class="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100" x-text="dossier?.dual_serp?.ranking_keywords?.length || 0"></span>
              <span class="text-slate-500 dark:text-slate-400 font-mono text-[11px]" x-text="'· ' + getSerpFootprintSummary()"></span>
            </div>

            <div class="flex items-center gap-2">
              <input
                type="text"
                x-model="searchKeywordInput"
                aria-label="Filter ranked keywords"
                placeholder="Filter keywords..."
                class="px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs text-slate-900 dark:text-slate-100 placeholder-slate-500 dark:placeholder-slate-400 focus:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 w-48 sm:w-64"
              />
            </div>
          </div>

          <div class="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden shadow-xs">
            <div class="overflow-x-auto">
              <table class="w-full text-left text-xs">
                <thead>
                  <tr class="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 text-slate-500 dark:text-slate-400 font-mono text-[10.5px] uppercase tracking-wider">
                    <th class="py-3 px-4">Keyword</th>
                    <th class="py-3 px-4">Presence</th>
                    <th class="py-3 px-4 text-right">Auth Rank</th>
                    <th class="py-3 px-4 text-right">Guest Rank</th>
                    <th class="py-3 px-4 text-right">Guest Seen</th>
                    <th class="py-3 px-4 text-right">Vacuum</th>
                    <th class="py-3 px-4">First Seen</th>
                    <th class="py-3 px-4 text-right">Radar</th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-slate-100 dark:divide-slate-800">
                  <template x-for="kw in getFilteredKeywordsPortfolio()" :key="kw.keyword_id || kw.keyword">
                    <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/60 transition" :class="kw.is_focused ? 'bg-slate-50/90 dark:bg-slate-800/40' : ''">
                      <td class="py-3 px-4 font-semibold text-slate-900 dark:text-slate-100">
                        <div class="flex items-center gap-1.5">
                          <a :href="'/keywords?q=' + encodeURIComponent(kw.keyword)" class="hover:underline" x-text="decodeText(kw.keyword)"></a>
                          <template x-if="kw.is_focused">
                            <span class="px-1.5 py-0.5 rounded text-[9.5px] font-mono uppercase bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900">Focus</span>
                          </template>
                        </div>
                      </td>
                      <td class="py-3 px-4 whitespace-nowrap">
                        <span class="px-2 py-0.5 rounded-md text-[10px] font-mono uppercase tracking-wider border" :class="getSerpPresenceClass(kw)" x-text="formatSerpPresenceLabel(kw)"></span>
                      </td>
                      <td class="py-3 px-4 text-right font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100 whitespace-nowrap" x-text="kw.rank_position != null ? ('#' + kw.rank_position) : (kw.last_known_rank != null ? ('Vault #' + kw.last_known_rank) : '—')"></td>
                      <td class="py-3 px-4 text-right font-mono tabular-nums font-semibold text-slate-700 dark:text-slate-300 whitespace-nowrap" x-text="kw.guest_rank_position != null ? ('#' + kw.guest_rank_position) : (kw.last_known_guest_rank != null ? ('Vault #' + kw.last_known_guest_rank) : '—')"></td>
                      <td class="py-3 px-4 text-right font-mono tabular-nums text-slate-600 dark:text-slate-300 whitespace-nowrap" x-text="kw.guest_seen_count > 0 ? (kw.guest_seen_count + 'x') : '—'"></td>
                      <td class="py-3 px-4 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300 whitespace-nowrap" x-text="kw.vacuum_opportunity_score != null ? Number(kw.vacuum_opportunity_score).toFixed(0) : '—'"></td>
                      <td class="py-3 px-4 font-mono tabular-nums text-[11px] text-slate-500 dark:text-slate-400 whitespace-nowrap" x-text="formatShortDate(kw.first_seen_at)"></td>
                      <td class="py-3 px-4 text-right whitespace-nowrap">
                        <a
                          :href="'/keywords?q=' + encodeURIComponent(kw.keyword)"
                          class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 transition text-xs font-medium"
                        >
                          <span>Open</span>
                          <svg class="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14"/><path d="m12 5 7 7-7 7"/></svg>
                        </a>
                      </td>
                    </tr>
                  </template>
                  <template x-if="getFilteredKeywordsPortfolio().length === 0">
                    <tr>
                      <td colspan="8" class="py-8 px-4 text-center text-xs text-slate-500 dark:text-slate-400">
                        No keyword SERP rankings match your search filter.
                      </td>
                    </tr>
                  </template>
                </tbody>
              </table>
            </div>
          </div>
        </div>
  `;
}
