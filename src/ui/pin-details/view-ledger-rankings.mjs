/**
 * Pin Details UI — Tab 2 (Snapshot Log) & Tab 3 (Dual-SERP Rankings)
 * (`src/ui/pin-details/view-ledger-rankings.mjs`, <= 345 LOC)
 */

import { renderPdIcon } from '../shared/svg-icons.mjs';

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
          <div class="p-3.5 pd-card flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
            <div class="flex items-center gap-2 flex-wrap">
              <span class="pd-m font-medium">Daily Snapshots:</span>
              <span class="font-mono tabular-nums font-semibold pd-i">
                <template x-if="totalUnfilteredDaysCount() > filteredDays().length">
                  <span>Showing <span x-text="filteredDays().length"></span> of <span x-text="totalUnfilteredDaysCount()"></span> entries</span>
                </template>
                <template x-if="totalUnfilteredDaysCount() <= filteredDays().length">
                  <span x-text="formatAuditLogSummaryCount()"></span>
                </template>
              </span>
              <template x-if="dossier?.trajectory?.anchor_date">
                <span class="pd-pill font-mono" x-text="'Anchor: ' + dossier.trajectory.anchor_date"></span>
              </template>
              <button type="button" @click="expandAllDays()" class="pd-m hover:underline text-[11px] ml-2 cursor-pointer">Expand All</button>
              <span class="text-slate-300 dark:text-slate-700" aria-hidden="true">|</span>
              <button type="button" @click="collapseAllDays()" class="pd-m hover:underline text-[11px] cursor-pointer">Collapse All</button>
            </div>

            <div class="flex items-center gap-2">
              <label for="pin-ledger-kw-filter" class="pd-m text-[11px]">Filter Keyword:</label>
              <select
                id="pin-ledger-kw-filter"
                x-model="selectedKeywordFilter"
                class="px-2.5 py-1 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-medium pd-i focus:outline-none pd-f cursor-pointer"
              >
                <option value="ALL">All Keywords</option>
                <template x-for="kw in (dossier?.dual_serp?.ranking_keywords || [])" :key="kw.keyword_id || kw.keyword">
                  <option :value="kw.keyword" x-text="decodeText(kw.keyword) + ' (' + formatKeywordRankBadge(kw, true) + ')'"></option>
                </template>
              </select>
            </div>
          </div>

          <!-- Chronological Daily Table -->
          <div class="pd-card overflow-hidden">
            <div class="overflow-x-auto">
              <table class="w-full text-left text-xs border-collapse">
                <thead>
                  <tr class="border-b pd-div bg-slate-50 dark:bg-slate-950/60 pd-m font-mono text-[10.5px] uppercase tracking-wider">
                    <th class="py-3 px-4 w-10"></th>
                    <th class="py-3 px-4">Snapshot Date</th>
                    <th class="py-3 px-4 text-right">Total Saves</th>
                    <th class="py-3 px-4 text-right">Save Vel</th>
                    <th class="py-3 px-4 text-right">Repins</th>
                    <th class="py-3 px-4 text-right">Repin Vel</th>
                    <th class="py-3 px-4">SERP Rankings</th>
                  </tr>
                </thead>
                <template x-for="(day, dIdx) in filteredDays()" :key="getDayRowKey(day)">
                  <tbody class="divide-y divide-slate-100 dark:divide-slate-800 border-b pd-div">
                    <tr class="hover:bg-slate-50/80 dark:hover:bg-slate-800/50 transition group">
                      <td class="py-3 px-4 text-center">
                        <button
                          type="button"
                          @click="toggleDayExpanded(getDayRowKey(day))"
                          :aria-expanded="isDayExpanded(getDayRowKey(day)) ? 'true' : 'false'"
                          :aria-label="'Toggle keyword details for ' + day.snapshot_date"
                          class="p-1 rounded pd-m cursor-pointer"
                        >
                          ${renderPdIcon('chev-r', 'w-4 h-4 transition-transform duration-200', ':class="isDayExpanded(getDayRowKey(day)) ? \'rotate-90 pd-i\' : \'\'"')}
                        </button>
                      </td>

                      <td class="py-3 px-4 font-mono tabular-nums whitespace-nowrap cursor-pointer" @click="toggleDayExpanded(getDayRowKey(day))">
                        <div class="flex items-center gap-1.5">
                          <span class="font-semibold pd-i" x-text="day.snapshot_date"></span>
                          <template x-if="formatSnapshotTime(day)">
                            <span class="pd-pill font-mono" x-text="formatSnapshotTime(day)"></span>
                          </template>
                        </div>
                        <div class="flex items-center gap-1.5 mt-0.5">
                          <template x-if="dIdx === 0">
                            <span class="text-[10px] pd-m font-sans font-medium">Latest</span>
                          </template>
                          <template x-if="day.is_baseline">
                            <span class="pd-pill font-sans">Day-1 Anchor</span>
                          </template>
                          <template x-if="dIdx > 0 && day.is_intraday_checkpoint">
                            <span class="text-[10px] pd-m font-sans">Intraday</span>
                          </template>
                        </div>
                      </td>

                      <td class="py-3 px-4 text-right font-mono tabular-nums whitespace-nowrap">
                        <div class="font-semibold pd-i" x-text="formatNumber(day.save_count)"></div>
                        <div class="mt-0.5">
                          <span
                            class="inline-flex items-center rounded text-[10.5px] font-semibold"
                            :class="isPositiveDayDelta(day) ? 'px-1.5 py-0.5 bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'pd-m'"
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
                    </tr>

                    <!-- Accordion Sub-Drawer: Read-Only Keywords for this Day -->
                    <tr x-show="isDayExpanded(getDayRowKey(day))" class="bg-slate-50/80 dark:bg-slate-950/50">
                      <td colspan="7" class="p-4 border-t pd-div">
                        <div class="space-y-3">
                          <div class="flex items-center justify-between text-xs">
                            <span class="font-semibold pd-m">SERP Keywords for <span class="font-mono pd-i" x-text="day.snapshot_date + (formatSnapshotTime(day) ? (' ' + formatSnapshotTime(day)) : '')"></span></span>
                            <span class="pd-m font-mono text-[11px]" x-text="(day.ranking_keywords || []).length > 0 ? ((day.ranking_keywords || []).length + ' SERP rank' + ((day.ranking_keywords || []).length === 1 ? '' : 's')) : 'Metrics snapshot'"></span>
                          </div>

                          <template x-if="filteredKeywordsForDay(day).length > 0">
                            <div class="rounded-xl border pd-div bg-white dark:bg-slate-900 overflow-hidden">
                              <table class="w-full text-left text-xs">
                                <thead>
                                  <tr class="border-b pd-div bg-slate-50 dark:bg-slate-950/60 pd-m font-mono text-[10px] uppercase tracking-wider">
                                    <th class="py-2 px-3">Keyword</th>
                                    <th class="py-2 px-3">Rank</th>
                                    <th class="py-2 px-3">SERP Tier</th>
                                    <th class="py-2 px-3 text-center">24h Movement</th>
                                  </tr>
                                </thead>
                                <tbody class="divide-y divide-slate-100 dark:divide-slate-800">
                                  <template x-for="kw in filteredKeywordsForDay(day)" :key="kw.keyword">
                                    <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/60 transition">
                                      <td class="py-2 px-3 font-medium pd-i">
                                        <a :href="buildKeywordHref(kw.keyword)" class="hover:underline" x-text="decodeText(kw.keyword)"></a>
                                      </td>
                                      <td class="py-2 px-3 font-mono tabular-nums font-semibold pd-i">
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
                                          <span class="inline-flex items-center gap-1 pd-m font-semibold" x-text="'-' + keywordRankMovement(getDayRowKey(day), kw).delta + ' spots'"></span>
                                        </template>
                                        <template x-if="keywordRankMovement(getDayRowKey(day), kw).status === 'steady'">
                                          <span class="pd-m">0 (Stable)</span>
                                        </template>
                                        <template x-if="keywordRankMovement(getDayRowKey(day), kw).status === 'new'">
                                          <span class="pd-pill">New</span>
                                        </template>
                                      </td>
                                    </tr>
                                  </template>
                                </tbody>
                              </table>
                            </div>
                          </template>
                          <template x-if="filteredKeywordsForDay(day).length === 0">
                            <div data-testid="ledger-day-zero-keywords" class="rounded-xl border border-dashed pd-div bg-white dark:bg-slate-900 px-3 py-2 text-[11px] pd-m">No SERP rank delta recorded on this snapshot date.</div>
                          </template>
                        </div>
                      </td>
                    </tr>
                  </tbody>
                </template>
                <template x-if="filteredDays().length === 0">
                  <tbody>
                    <tr>
                      <td colspan="7" class="py-8 px-4 text-center text-xs pd-m">
                        No historical snapshot entries match the current timeframe or keyword filter.
                      </td>
                    </tr>
                  </tbody>
                </template>
              </table>
            </div>
          </div>
        </div>

        <!-- TAB 3: SERP & TREND RANKINGS -->
        <div
          id="pin-panel-rankings"
          role="tabpanel"
          aria-labelledby="pin-tab-rankings"
          x-show="activeTab === 'rankings'"
          class="space-y-4"
        >
          <div class="p-4 pd-card flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
            <div class="flex items-center gap-2.5 flex-wrap">
              <span class="pd-m font-medium">Ranked Keywords:</span>
              <span class="font-mono tabular-nums font-semibold pd-i" x-text="dossier?.dual_serp?.ranking_keywords?.length || 0"></span>
              <span class="pd-m font-mono text-[11px]" x-text="'· ' + getSerpFootprintSummary()"></span>
              <template x-if="dossier?.dual_serp?.best_auth_rank != null">
                <span class="pd-pill pd-ok font-mono tabular-nums" x-text="'Best Auth #' + dossier.dual_serp.best_auth_rank"></span>
              </template>
              <template x-if="dossier?.dual_serp?.best_guest_rank != null">
                <span class="pd-pill font-mono tabular-nums" x-text="'Best Guest #' + dossier.dual_serp.best_guest_rank"></span>
              </template>
            </div>

            <div class="flex items-center gap-2">
              <input
                type="text"
                x-model="searchKeywordInput"
                aria-label="Filter ranked keywords"
                placeholder="Filter keywords..."
                class="px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs pd-i placeholder-slate-500 dark:placeholder-slate-400 focus:outline-none pd-f w-48 sm:w-64"
              />
            </div>
          </div>

          <div class="pd-card overflow-hidden">
            <div class="overflow-x-auto">
              <table class="w-full text-left text-xs">
                <thead>
                  <tr class="border-b pd-div bg-slate-50 dark:bg-slate-950/60 pd-m font-mono text-[10.5px] uppercase tracking-wider">
                    <th class="py-3 px-4">Keyword</th>
                    <th class="py-3 px-4">Presence</th>
                    <th class="py-3 px-4 text-right">Auth Rank</th>
                    <th class="py-3 px-4 text-right">Guest Rank</th>
                    <th class="py-3 px-4 text-right">Guest Seen</th>
                    <th class="py-3 px-4 text-right">Vacuum</th>
                    <th class="py-3 px-4">First Seen</th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-slate-100 dark:divide-slate-800">
                  <template x-for="kw in getFilteredKeywordsPortfolio()" :key="kw.keyword_id || kw.keyword">
                    <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/60 transition" :class="kw.is_focused ? 'bg-slate-50/90 dark:bg-slate-800/40' : ''">
                      <td class="py-3 px-4 font-semibold pd-i">
                        <div class="flex items-center gap-1.5">
                          <a :href="buildKeywordHref(kw.keyword)" class="hover:underline" x-text="decodeText(kw.keyword)"></a>
                          <template x-if="kw.is_focused">
                            <span class="px-1.5 py-0.5 rounded text-[9.5px] font-mono uppercase bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900">Focus</span>
                          </template>
                        </div>
                      </td>
                      <td class="py-3 px-4 whitespace-nowrap">
                        <span class="px-2 py-0.5 rounded-md text-[10px] font-mono uppercase tracking-wider border" :class="getSerpPresenceClass(kw)" x-text="formatSerpPresenceLabel(kw)"></span>
                      </td>
                      <td class="py-3 px-4 text-right font-mono tabular-nums font-semibold pd-i whitespace-nowrap">
                        <span x-text="kw.rank_position != null ? ('#' + kw.rank_position) : (kw.last_known_rank != null ? ('Vault #' + kw.last_known_rank) : '—')"></span>
                        <template x-if="kw.best_auth_rank != null">
                          <span class="ml-1 text-[10px] pd-m" x-text="'(best #' + kw.best_auth_rank + ')'"></span>
                        </template>
                      </td>
                      <td class="py-3 px-4 text-right font-mono tabular-nums font-semibold pd-m whitespace-nowrap">
                        <span x-text="kw.guest_rank_position != null ? ('#' + kw.guest_rank_position) : (kw.last_known_guest_rank != null ? ('Vault #' + kw.last_known_guest_rank) : '—')"></span>
                        <template x-if="kw.best_guest_rank != null">
                          <span class="ml-1 text-[10px] pd-m" x-text="'(best #' + kw.best_guest_rank + ')'"></span>
                        </template>
                      </td>
                      <td class="py-3 px-4 text-right font-mono tabular-nums pd-m whitespace-nowrap" x-text="kw.guest_seen_count > 0 ? (kw.guest_seen_count + 'x') : '—'"></td>
                      <td class="py-3 px-4 text-right font-mono tabular-nums pd-m whitespace-nowrap" x-text="kw.vacuum_opportunity_score != null ? Number(kw.vacuum_opportunity_score).toFixed(0) : '—'"></td>
                      <td class="py-3 px-4 font-mono tabular-nums text-[11px] pd-m whitespace-nowrap" x-text="formatShortDate(kw.first_seen_at)"></td>
                    </tr>
                  </template>
                  <template x-if="getFilteredKeywordsPortfolio().length === 0">
                    <tr>
                      <td colspan="7" class="py-8 px-4 text-center text-xs pd-m">
                        No keyword SERP rankings match your search filter.
                      </td>
                    </tr>
                  </template>
                </tbody>
              </table>
            </div>
          </div>

          <!-- Dual-SERP Daily History (keyword_serp_daily_history) -->
          <div class="pd-card overflow-hidden">
            <div class="px-4 py-3 border-b pd-div flex items-center justify-between text-xs">
              <span class="pd-lbl">Daily Dual-SERP Rank History</span>
              <span class="font-mono tabular-nums text-[11px] pd-m" x-text="(dossier?.dual_serp?.daily_serp_history || []).length + ' entries'"></span>
            </div>
            <div class="overflow-x-auto">
              <table class="w-full text-left text-xs">
                <thead>
                  <tr class="border-b pd-div bg-slate-50 dark:bg-slate-950/60 pd-m font-mono text-[10.5px] uppercase tracking-wider">
                    <th class="py-2.5 px-4">Date</th>
                    <th class="py-2.5 px-4">Keyword</th>
                    <th class="py-2.5 px-4 text-right">Auth Rank</th>
                    <th class="py-2.5 px-4 text-right">Guest Rank</th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-slate-100 dark:divide-slate-800">
                  <template x-for="(dsh, idx) in (dossier?.dual_serp?.daily_serp_history || [])" :key="(dsh.recorded_date || '') + '_' + (dsh.keyword_id || idx)">
                    <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/60 transition">
                      <td class="py-2.5 px-4 font-mono tabular-nums pd-i whitespace-nowrap" x-text="dsh.recorded_date || '—'"></td>
                      <td class="py-2.5 px-4 font-medium pd-i">
                        <template x-if="dsh.keyword"><a :href="buildKeywordHref(dsh.keyword)" class="hover:underline" x-text="decodeText(dsh.keyword)"></a></template>
                        <template x-if="!dsh.keyword"><span class="pd-m" x-text="'Keyword #' + (dsh.keyword_id || '')"></span></template>
                      </td>
                      <td class="py-2.5 px-4 text-right font-mono tabular-nums font-semibold pd-i whitespace-nowrap" x-text="dsh.auth_rank != null ? ('#' + dsh.auth_rank) : '—'"></td>
                      <td class="py-2.5 px-4 text-right font-mono tabular-nums pd-m whitespace-nowrap" x-text="dsh.guest_rank != null ? ('#' + dsh.guest_rank) : '—'"></td>
                    </tr>
                  </template>
                  <template x-if="(dossier?.dual_serp?.daily_serp_history || []).length === 0">
                    <tr><td colspan="4" class="py-6 px-4 text-center text-xs pd-m">No daily Dual-SERP rank history recorded yet.</td></tr>
                  </template>
                </tbody>
              </table>
            </div>
          </div>

          <!-- Popular Pins Trend History (keyword_popular_pins_history) -->
          <div class="pd-card overflow-hidden">
            <div class="px-4 py-3 border-b pd-div flex items-center justify-between text-xs">
              <span class="pd-lbl">Popular Pins Trend History</span>
              <span class="font-mono tabular-nums text-[11px] pd-m" x-text="(dossier?.dual_serp?.popular_pins_history || []).length + ' entries'"></span>
            </div>
            <template x-if="(dossier?.dual_serp?.popular_pins_keywords || []).length > 0">
              <div class="px-4 py-2.5 border-b pd-div bg-slate-50/50 dark:bg-slate-950/30 flex items-center gap-1.5 flex-wrap text-[11px]" data-testid="popular-pins-keywords-summary">
                <span class="pd-lbl mr-1">Trend Keywords</span>
                <template x-for="pk in (dossier?.dual_serp?.popular_pins_keywords || [])" :key="pk.keyword_id || pk.keyword">
                  <a :href="buildKeywordHref(pk.keyword)" class="pd-btn pd-btn-m pd-f text-[10.5px] font-normal">
                    <span class="font-medium pd-i" x-text="decodeText(pk.keyword || ('Keyword #' + (pk.keyword_id || '')))"></span>
                    <span class="font-mono tabular-nums font-semibold pd-pos" x-text="pk.best_slot_rank != null ? ('Slot #' + pk.best_slot_rank) : 'Slot —'"></span>
                    <span class="font-mono tabular-nums pd-m" x-text="(pk.appearances_count || 1) + 'x'"></span>
                  </a>
                </template>
              </div>
            </template>
            <div class="overflow-x-auto">
              <table class="w-full text-left text-xs">
                <thead>
                  <tr class="border-b pd-div bg-slate-50 dark:bg-slate-950/60 pd-m font-mono text-[10.5px] uppercase tracking-wider">
                    <th class="py-2.5 px-4">Date</th>
                    <th class="py-2.5 px-4">Keyword</th>
                    <th class="py-2.5 px-4">Country</th>
                    <th class="py-2.5 px-4 text-right">Trend Slot</th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-slate-100 dark:divide-slate-800">
                  <template x-for="(pph, idx) in (dossier?.dual_serp?.popular_pins_history || [])" :key="(pph.recorded_date || '') + '_' + (pph.keyword_id || idx) + '_' + (pph.slot_rank || idx)">
                    <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/60 transition">
                      <td class="py-2.5 px-4 font-mono tabular-nums pd-i whitespace-nowrap" x-text="pph.recorded_date || '—'"></td>
                      <td class="py-2.5 px-4 font-medium pd-i">
                        <template x-if="pph.keyword"><a :href="buildKeywordHref(pph.keyword)" class="hover:underline" x-text="decodeText(pph.keyword)"></a></template>
                        <template x-if="!pph.keyword"><span class="pd-m" x-text="'Keyword #' + (pph.keyword_id || '')"></span></template>
                      </td>
                      <td class="py-2.5 px-4 font-mono pd-m whitespace-nowrap" x-text="pph.country || 'US'"></td>
                      <td class="py-2.5 px-4 text-right font-mono tabular-nums font-semibold pd-i whitespace-nowrap" x-text="pph.slot_rank != null ? ('Slot #' + pph.slot_rank) : '—'"></td>
                    </tr>
                  </template>
                  <template x-if="(dossier?.dual_serp?.popular_pins_history || []).length === 0">
                    <tr><td colspan="4" class="py-6 px-4 text-center text-xs pd-m">No Popular Pins trend appearances recorded yet for this pin.</td></tr>
                  </template>
                </tbody>
              </table>
            </div>
          </div>
        </div>
  `;
}
