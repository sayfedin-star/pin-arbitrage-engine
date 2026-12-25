/**
 * Pin Details UI — Tab 2 (Snapshot Log) composed with Tab 3 (Dual-SERP Rankings)
 * (`src/ui/pin-details/view-ledger-rankings.mjs`, <= 215 LOC)
 */

import { renderPdIcon } from '../shared/svg-icons.mjs';
import { getPinDetailsRankingsHtml } from './view-rankings.mjs';

export function getPinDetailsLedgerAndRankingsHtml() {
  return `
        <!-- TAB 2: SNAPSHOT LOG -->
        <div id="pin-panel-ledger" role="tabpanel" aria-labelledby="pin-tab-ledger" x-show="activeTab === 'ledger'" class="space-y-4">
          <div class="p-3.5 pd-card flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
            <div class="flex items-center gap-2 flex-wrap">
              <span class="pd-m font-medium">Daily Snapshots:</span>
              <span class="pd-n font-semibold pd-i">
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
              <template x-if="serpAheadOfMetricsNotice()">
                <span class="pd-pill pd-hold font-mono" data-testid="serp-ahead-of-metrics-pill" x-text="serpAheadOfMetricsNotice()"></span>
              </template>
              <button type="button" @click="expandAllDays()" class="pd-m hover:underline text-[11px] ml-2 cursor-pointer">Expand All</button>
              <span class="pd-sep" aria-hidden="true">|</span>
              <button type="button" @click="collapseAllDays()" class="pd-m hover:underline text-[11px] cursor-pointer">Collapse All</button>
            </div>
            <div class="flex items-center gap-2">
              <label for="pin-ledger-kw-filter" class="pd-m text-[11px]">Filter Keyword:</label>
              <select id="pin-ledger-kw-filter" x-model="selectedKeywordFilter" class="px-2.5 py-1 pd-in text-xs font-medium pd-f cursor-pointer">
                <option value="ALL">All Keywords</option>
                <template x-for="kw in (dossier?.dual_serp?.ranking_keywords || [])" :key="kw.keyword_id || kw.keyword">
                  <option :value="kw.keyword" x-text="decodeText(kw.keyword) + ' (' + formatKeywordRankBadge(kw) + ')'"></option>
                </template>
              </select>
            </div>
          </div>

          <div class="pd-card overflow-hidden">
            <div class="overflow-x-auto">
              <table class="w-full text-left text-xs border-collapse">
                <thead>
                  <tr class="pd-th">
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
                  <tbody class="pd-tb border-b pd-div">
                    <tr class="pd-tr group">
                      <td class="py-3 px-4 text-center">
                        <button type="button" @click="toggleDayExpanded(getDayRowKey(day))" :aria-expanded="isDayExpanded(getDayRowKey(day)) ? 'true' : 'false'" :aria-label="'Toggle keyword details for ' + day.snapshot_date" class="p-1 rounded pd-m cursor-pointer">
                          ${renderPdIcon('chev-r', 'w-4 h-4 transition-transform duration-200', ':class="isDayExpanded(getDayRowKey(day)) ? \'rotate-90 pd-i\' : \'\'"')}
                        </button>
                      </td>
                      <td class="pd-cell pd-n cursor-pointer" @click="toggleDayExpanded(getDayRowKey(day))">
                        <div class="flex items-center gap-1.5">
                          <span class="font-semibold pd-i" x-text="day.snapshot_date"></span>
                          <template x-if="formatSnapshotTime(day)"><span class="pd-pill font-mono" x-text="formatSnapshotTime(day)"></span></template>
                        </div>
                        <div class="flex items-center gap-1.5 mt-0.5">
                          <template x-if="dIdx === 0"><span class="text-[10px] pd-m font-sans font-medium">Latest</span></template>
                          <template x-if="day.is_baseline"><span class="pd-pill font-sans">Day-1 Anchor</span></template>
                          <template x-if="dIdx > 0 && day.is_intraday_checkpoint"><span class="text-[10px] pd-m font-sans">Intraday</span></template>
                        </div>
                      </td>
                      <td class="pd-cell text-right pd-n">
                        <div class="font-semibold pd-i" x-text="formatNumber(day.save_count)"></div>
                        <div class="mt-0.5">
                          <span class="inline-flex items-center rounded text-[10.5px] font-semibold" :class="getDayDeltaClass(day)" x-text="formatDayDelta(day)"></span>
                        </div>
                      </td>
                      <td class="pd-cell text-right pd-n">
                        <span class="font-semibold rounded" :class="getRowVelocityClass(day)" x-text="formatRowVelocity(day)"></span>
                      </td>
                      <td class="pd-cell text-right pd-n pd-i font-medium">
                        <span x-text="formatNumber(day.repin_count)"></span>
                      </td>
                      <td class="pd-cell text-right pd-n">
                        <span class="font-semibold rounded" :class="getRowRepinVelocityClass(day)" x-text="formatRowRepinVelocity(day)"></span>
                      </td>
                      <td class="py-3 px-4">
                        <div class="pd-fw">
                          <template x-for="kw in (day.ranking_keywords || []).slice(0, 4)" :key="kw.keyword">
                            <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10.5px] pd-n border" :class="isKeywordInGrace(kw) ? 'pd-hold' : (isKeywordDisplacedOrUnranked(kw) ? 'bg-white dark:bg-slate-900 pd-m pd-div' : 'bg-slate-100 dark:bg-slate-800 pd-i pd-div')" :title="getSerpPresenceTooltip(kw)">
                              <span x-text="decodeText(kw.keyword)"></span>
                              <span class="font-semibold" x-text="formatKeywordRankBadge(kw)"></span>
                            </span>
                          </template>
                          <template x-if="(day.ranking_keywords || []).length > 4">
                            <span class="text-[10.5px] pd-m font-mono" x-text="'+' + ((day.ranking_keywords || []).length - 4) + ' more'"></span>
                          </template>
                          <template x-if="(!day.ranking_keywords || day.ranking_keywords.length === 0) && (dossier?.newborn_context || (dossier?.campaigns || []).some((tc) => tc.source_type === 'newborn'))">
                            <span class="pd-pill font-mono">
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
                          <div class="pd-fb text-xs">
                            <span class="font-semibold pd-m">SERP Keywords for <span class="font-mono pd-i" x-text="day.snapshot_date + (formatSnapshotTime(day) ? (' ' + formatSnapshotTime(day)) : '')"></span></span>
                            <span class="pd-m font-mono text-[11px]" x-text="(day.ranking_keywords || []).length > 0 ? ((day.ranking_keywords || []).length + ' SERP rank' + ((day.ranking_keywords || []).length === 1 ? '' : 's')) : 'Metrics snapshot'"></span>
                          </div>
                          <template x-if="filteredKeywordsForDay(day).length > 0">
                            <div class="rounded-xl border pd-div bg-white dark:bg-slate-900 overflow-hidden">
                              <table class="w-full text-left text-xs">
                                <thead>
                                  <tr class="pd-th">
                                    <th class="py-2 px-3">Keyword</th>
                                    <th class="py-2 px-3">Rank</th>
                                    <th class="py-2 px-3">SERP Tier</th>
                                    <th class="py-2 px-3 text-center">24h Movement</th>
                                  </tr>
                                </thead>
                                <tbody class="pd-tb">
                                  <template x-for="kw in filteredKeywordsForDay(day)" :key="kw.keyword">
                                    <tr class="pd-tr">
                                      <td class="py-2 px-3 font-medium pd-i"><a :href="buildKeywordHref(kw.keyword)" class="hover:underline" x-text="decodeText(kw.keyword)"></a></td>
                                      <td class="py-2 px-3 pd-n font-semibold pd-i"><span x-text="formatKeywordRankBadge(kw)"></span></td>
                                      <td class="py-2 px-3"><span class="px-2 py-0.5 rounded-md text-[10px] font-semibold uppercase tracking-wider" :class="getKeywordTierClass(kw)" x-text="getKeywordTierLabel(kw)"></span></td>
                                      <td class="py-2 px-3 text-center pd-n text-[11px]">
                                        <template x-if="keywordRankMovement(getDayRowKey(day), kw).status === 'up'">
                                          <span class="inline-flex items-center px-1.5 py-0.5 rounded pd-pos-pill font-semibold" x-text="formatRankMoveUp(getDayRowKey(day), kw)"></span>
                                        </template>
                                        <template x-if="keywordRankMovement(getDayRowKey(day), kw).status === 'down'">
                                          <span class="inline-flex items-center px-1.5 py-0.5 rounded pd-neg-pill font-semibold" x-text="formatRankMoveDown(getDayRowKey(day), kw)"></span>
                                        </template>
                                        <template x-if="keywordRankMovement(getDayRowKey(day), kw).status === 'steady'"><span class="pd-m">0 (Stable)</span></template>
                                        <template x-if="keywordRankMovement(getDayRowKey(day), kw).status === 'new'"><span class="pd-pill">New</span></template>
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
                    <tr><td colspan="7" class="py-8 px-4 text-center text-xs pd-m">No historical snapshot entries match the current timeframe or keyword filter.</td></tr>
                  </tbody>
                </template>
              </table>
            </div>
          </div>
        </div>
${getPinDetailsRankingsHtml()}
  `;
}
