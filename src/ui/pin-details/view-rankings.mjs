/**
 * Pin Details UI — Tab 3: SERP & Trend Rankings
 * (`src/ui/pin-details/view-rankings.mjs`, <= 190 LOC)
 */

import { renderPdIcon } from '../shared/svg-icons.mjs';

export function getPinDetailsRankingsHtml() {
  return `
        <!-- TAB 3: SERP & TREND RANKINGS -->
        <div id="pin-panel-rankings" role="tabpanel" aria-labelledby="pin-tab-rankings" x-show="activeTab === 'rankings'" class="space-y-4">

          <!-- Elevated Popular Pins Trend History (shown above Ranked Keywords when populated) -->
          <template x-if="(dossier?.dual_serp?.popular_pins_history || []).length > 0">
            <div class="pd-card overflow-hidden" data-testid="popular-pins-trend-card">
              <div class="px-4 py-3 border-b pd-div pd-fb text-xs">
                <span class="pd-lbl">Popular Pins Trend History</span>
                <span class="pd-n text-[11px] pd-m" x-text="(dossier?.dual_serp?.popular_pins_history || []).length + ' entries'"></span>
              </div>
              <template x-if="(dossier?.dual_serp?.popular_pins_keywords || []).length > 0">
                <div class="px-4 py-2.5 border-b pd-div pd-fw text-[11px]" data-testid="popular-pins-keywords-summary">
                  <span class="pd-lbl mr-1">Trend Keywords</span>
                  <template x-for="pk in (dossier?.dual_serp?.popular_pins_keywords || [])" :key="pk.keyword_id || pk.keyword">
                    <a :href="buildKeywordHref(pk.keyword)" class="pd-btn pd-btn-m pd-f text-[10.5px] font-normal">
                      <span class="font-medium pd-i" x-text="decodeText(pk.keyword || ('Keyword #' + (pk.keyword_id || '')))"></span>
                      <span class="pd-n pd-pos" x-text="pk.best_slot_rank != null ? ('Slot #' + pk.best_slot_rank) : 'Slot —'"></span>
                      <span class="pd-n pd-m" x-text="(pk.appearances_count || 1) + 'x'"></span>
                    </a>
                  </template>
                </div>
              </template>
              <div class="overflow-x-auto">
                <table class="w-full text-left text-xs">
                  <thead>
                    <tr class="pd-th">
                      <th class="py-2.5 px-4">Date</th>
                      <th class="py-2.5 px-4">Keyword</th>
                      <th class="py-2.5 px-4">Country</th>
                      <th class="py-2.5 px-4 text-right">Trend Slot</th>
                    </tr>
                  </thead>
                  <tbody class="pd-tb">
                    <template x-for="(pph, idx) in (dossier?.dual_serp?.popular_pins_history || [])" :key="(pph.recorded_date || '') + '_' + (pph.keyword_id || idx) + '_' + (pph.slot_rank || idx)">
                      <tr class="pd-tr">
                        <td class="pd-cell pd-n pd-i" x-text="pph.recorded_date || '—'"></td>
                        <td class="py-2.5 px-4 font-medium pd-i">
                          <template x-if="pph.keyword"><a :href="buildKeywordHref(pph.keyword)" class="hover:underline" x-text="decodeText(pph.keyword)"></a></template>
                          <template x-if="!pph.keyword"><span class="pd-m" x-text="'Keyword #' + (pph.keyword_id || '')"></span></template>
                        </td>
                        <td class="pd-cell font-mono pd-m" x-text="pph.country || 'US'"></td>
                        <td class="pd-cell text-right pd-n font-semibold pd-i" x-text="pph.slot_rank != null ? ('Slot #' + pph.slot_rank) : '—'"></td>
                      </tr>
                    </template>
                  </tbody>
                </table>
              </div>
            </div>
          </template>

          <!-- Ranked Keywords Controls: Footprint Summary, Presence Filter Chips & Search -->
          <div class="p-4 pd-card space-y-3 text-xs">
            <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div class="flex items-center gap-2.5 flex-wrap">
                <span class="pd-m font-medium">Ranked Keywords:</span>
                <span class="pd-n font-semibold pd-i" x-text="dossier?.dual_serp?.ranking_keywords?.length || 0"></span>
                <span class="pd-m font-mono text-[11px]" x-text="'· ' + getSerpFootprintSummary()"></span>
                <template x-if="dossier?.dual_serp?.best_auth_rank != null">
                  <span class="pd-pill pd-ok pd-n" x-text="'Best Auth #' + dossier.dual_serp.best_auth_rank"></span>
                </template>
                <template x-if="dossier?.dual_serp?.best_guest_rank != null">
                  <span class="pd-pill pd-n" x-text="'Best Guest #' + dossier.dual_serp.best_guest_rank"></span>
                </template>
              </div>
              <input type="text" x-model="searchKeywordInput" @input="onSerpSearchInput()" aria-label="Filter ranked keywords" placeholder="Filter keywords..." class="px-3 py-1.5 pd-in text-xs pd-f w-full sm:w-56" />
            </div>

            <div class="pd-fw" role="group" aria-label="Filter keywords by SERP presence" data-testid="serp-presence-filter-chips">
              <template x-for="ch in serpPresenceChips" :key="ch[0]">
                <button type="button" @click="setSerpPresenceFilter(ch[0])" :aria-pressed="serpPresenceFilter === ch[0] ? 'true' : 'false'" :class="serpPresenceFilter === ch[0] ? 'pd-chip pd-chip-on pd-f' : 'pd-chip pd-f'" class="inline-flex items-center gap-1.5">
                  <span x-text="ch[1]"></span>
                  <span class="opacity-80" x-text="getSerpPresenceChipCount(ch[0])"></span>
                </button>
              </template>
            </div>
          </div>

          <!-- Ranked Keywords Paginated Table -->
          <div class="pd-card overflow-hidden">
            <div class="overflow-x-auto">
              <table class="w-full text-left text-xs">
                <thead>
                  <tr class="pd-th">
                    <th class="py-3 px-4">Keyword</th>
                    <th class="py-3 px-4">Presence</th>
                    <th class="py-3 px-4 text-right">Auth Rank</th>
                    <th class="py-3 px-4 text-right">Guest Rank</th>
                    <th class="py-3 px-4 text-right">Guest Seen</th>
                    <th class="py-3 px-4 text-right">Vacuum</th>
                    <th class="py-3 px-4">First Ranked</th>
                  </tr>
                </thead>
                <tbody class="pd-tb">
                  <template x-for="kw in getPaginatedKeywordsPortfolio()" :key="kw.keyword_id || kw.keyword">
                    <tr class="pd-tr" :class="kw.is_focused ? 'bg-slate-50/90 dark:bg-slate-800/40' : ''">
                      <td class="py-3 px-4 font-semibold pd-i">
                        <div class="flex items-center gap-1.5">
                          <a :href="buildKeywordHref(kw.keyword)" class="hover:underline" x-text="decodeText(kw.keyword)"></a>
                          <template x-if="kw.is_focused"><span class="px-1.5 py-0.5 rounded text-[9.5px] font-mono uppercase pd-pri">Focus</span></template>
                        </div>
                      </td>
                      <td class="pd-cell">
                        <span class="px-2 py-0.5 rounded-md text-[10px] font-mono uppercase tracking-wider border" :class="getSerpPresenceClass(kw)" :title="getSerpPresenceTooltip(kw)" x-text="formatSerpPresenceLabel(kw)"></span>
                      </td>
                      <td class="pd-cell text-right pd-n font-semibold pd-i">
                        <span x-text="formatAuthRankCell(kw)"></span>
                        <template x-if="kw.best_auth_rank != null"><span class="ml-1 text-[10px] pd-m" x-text="'(best #' + kw.best_auth_rank + ')'"></span></template>
                      </td>
                      <td class="pd-cell text-right pd-n font-semibold pd-m">
                        <span x-text="formatGuestRankCell(kw)"></span>
                        <template x-if="kw.best_guest_rank != null"><span class="ml-1 text-[10px] pd-m" x-text="'(best #' + kw.best_guest_rank + ')'"></span></template>
                      </td>
                      <td class="pd-cell text-right pd-n pd-m" x-text="kw.guest_seen_count > 0 ? (kw.guest_seen_count + 'x') : '—'"></td>
                      <td class="pd-cell text-right pd-n pd-m" x-text="kw.vacuum_opportunity_score != null ? Number(kw.vacuum_opportunity_score).toFixed(0) : '—'"></td>
                      <td class="pd-cell pd-n text-[11px] pd-m" x-text="formatShortDate(kw.first_seen_at)"></td>
                    </tr>
                  </template>
                  <template x-if="getPaginatedKeywordsPortfolio().length === 0">
                    <tr><td colspan="7" class="py-8 px-4 text-center text-xs pd-m">No keyword SERP rankings match your active filter.</td></tr>
                  </template>
                </tbody>
              </table>
            </div>
            <div x-show="getFilteredKeywordsPortfolio().length > 0" class="pd-row">
              <span class="pd-n" x-text="getSerpKeywordsPageSummary()"></span>
              <div class="flex items-center gap-2">
                <select x-model="serpKeywordsPageSize" @change="onSerpPageSizeChange()" aria-label="Keywords per page" class="pd-in h-7 px-2 text-xs font-semibold cursor-pointer pd-f">
                  <option value="25">25 / page</option>
                  <option value="50">50 / page</option>
                  <option value="all">All</option>
                </select>
                <button type="button" @click="prevSerpKeywordsPage()" :disabled="getSerpKeywordsSafePage() <= 1" class="pd-btn pd-f disabled:opacity-40">Prev</button>
                <span class="pd-n pd-i" x-text="'Page ' + getSerpKeywordsSafePage() + ' / ' + getSerpKeywordsTotalPages()"></span>
                <button type="button" @click="nextSerpKeywordsPage()" :disabled="getSerpKeywordsSafePage() >= getSerpKeywordsTotalPages()" class="pd-btn pd-f disabled:opacity-40">Next</button>
              </div>
            </div>
          </div>

          <!-- Collapsible Daily Dual-SERP Rank History (collapsed by default, date-filtered & paginated) -->
          <div class="pd-card overflow-hidden" data-testid="daily-serp-history-card">
            <button type="button" @click="dailySerpHistoryOpen = !dailySerpHistoryOpen" :aria-expanded="dailySerpHistoryOpen ? 'true' : 'false'" aria-controls="daily-serp-history-body" class="w-full px-4 py-3 pd-fb text-xs text-left cursor-pointer pd-tr pd-f">
              <span class="pd-lbl">Daily Dual-SERP Rank History</span>
              <div class="flex items-center gap-2 shrink-0">
                <span class="pd-n text-[11px] pd-m" x-text="formatDailySerpSummary()"></span>
                ${renderPdIcon('chev-d', 'w-3.5 h-3.5 pd-m transition-transform duration-150', ':class="dailySerpHistoryOpen ? \'rotate-180\' : \'\'"')}
              </div>
            </button>
            <div id="daily-serp-history-body" x-show="dailySerpHistoryOpen" x-cloak class="border-t pd-div">
              <template x-if="(dossier?.dual_serp?.daily_serp_history || []).length > 0">
                <div class="px-4 py-2.5 border-b pd-div pd-fb flex-wrap text-xs">
                  <div class="flex items-center gap-2">
                    <label for="pin-daily-serp-date-filter" class="pd-m text-[11px]">Date:</label>
                    <select id="pin-daily-serp-date-filter" x-model="dailySerpDateFilter" @change="onDailySerpDateFilterChange()" class="pd-in h-7 px-2 text-xs font-mono cursor-pointer pd-f">
                      <option value="ALL" x-text="'All dates (' + getDailySerpDateOptions().length + ')'"></option>
                      <template x-for="opt in getDailySerpDateOptions()" :key="opt.date">
                        <option :value="opt.date" x-text="opt.date + ' (' + opt.count + ')'"></option>
                      </template>
                    </select>
                  </div>
                  <span class="pd-n text-[11px] pd-m" x-text="getDailySerpPageSummary()"></span>
                </div>
              </template>
              <div class="overflow-x-auto">
                <table class="w-full text-left text-xs">
                  <thead>
                    <tr class="pd-th">
                      <th class="py-2.5 px-4">Date</th>
                      <th class="py-2.5 px-4">Keyword</th>
                      <th class="py-2.5 px-4 text-right">Auth Rank</th>
                      <th class="py-2.5 px-4 text-right">Guest Rank</th>
                    </tr>
                  </thead>
                  <tbody class="pd-tb">
                    <template x-for="(dsh, idx) in getPaginatedDailySerpHistory()" :key="(dsh.recorded_date || '') + '_' + (dsh.keyword_id || idx)">
                      <tr class="pd-tr">
                        <td class="pd-cell pd-n pd-i" x-text="dsh.recorded_date || '—'"></td>
                        <td class="py-2.5 px-4 font-medium pd-i">
                          <template x-if="dsh.keyword"><a :href="buildKeywordHref(dsh.keyword)" class="hover:underline" x-text="decodeText(dsh.keyword)"></a></template>
                          <template x-if="!dsh.keyword"><span class="pd-m" x-text="'Keyword #' + (dsh.keyword_id || '')"></span></template>
                        </td>
                        <td class="pd-cell text-right pd-n font-semibold pd-i" x-text="dsh.auth_rank != null ? ('#' + dsh.auth_rank) : '—'"></td>
                        <td class="pd-cell text-right pd-n pd-m" x-text="dsh.guest_rank != null ? ('#' + dsh.guest_rank) : '—'"></td>
                      </tr>
                    </template>
                    <template x-if="getPaginatedDailySerpHistory().length === 0">
                      <tr><td colspan="4" class="py-6 px-4 text-center text-xs pd-m">No daily Dual-SERP rank history recorded yet.</td></tr>
                    </template>
                  </tbody>
                </table>
              </div>
              <div x-show="getDailySerpTotalPages() > 1" class="pd-row">
                <span class="pd-n" x-text="getDailySerpPageSummary()"></span>
                <div class="flex items-center gap-2">
                  <button type="button" @click="prevDailySerpPage()" :disabled="getDailySerpSafePage() <= 1" class="pd-btn pd-f disabled:opacity-40">Prev</button>
                  <span class="pd-n pd-i" x-text="'Page ' + getDailySerpSafePage() + ' / ' + getDailySerpTotalPages()"></span>
                  <button type="button" @click="nextDailySerpPage()" :disabled="getDailySerpSafePage() >= getDailySerpTotalPages()" class="pd-btn pd-f disabled:opacity-40">Next</button>
                </div>
              </div>
            </div>
          </div>

          <!-- Compact Bottom Notice When 0 Popular Pins Trend Entries Exist -->
          <template x-if="(dossier?.dual_serp?.popular_pins_history || []).length === 0">
            <div class="px-4 py-3 pd-card pd-fb flex-wrap text-xs" data-testid="popular-pins-empty-notice">
              <span class="pd-lbl">Popular Pins Trend History</span>
              <span class="text-[11px] pd-m">No Popular Pins trend appearances recorded yet for this pin.</span>
            </div>
          </template>
        </div>
  `;
}
