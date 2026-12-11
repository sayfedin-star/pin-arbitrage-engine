/**
 * src/ui/radar/radar-pulse-panel.mjs
 *
 * Calm Slate Monochrome Rising Pins Panel (Breakout Pins, Fresh Rockets,
 * Vault Surges, and Creator Breakouts) + Shared 10-Row Pagination Bar
 * for Workspace Radar (`/radar`, `/pulse`).
 */

function renderRadarPaginationBar(totalExpr, navLabel = 'Pagination') {
  return `              <template x-if="${totalExpr} > 0">
                <nav aria-label="${navLabel}" class="px-4 py-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/50 flex flex-wrap items-center justify-between gap-3 text-xs font-mono tabular-nums">
                  <div class="flex items-center gap-3">
                    <span class="text-slate-600 dark:text-slate-400" x-text="paginationRangeText(${totalExpr})"></span>
                    <select
                      x-model.number="pageSize"
                      @change="setPageSize($event.target.value)"
                      aria-label="Rows per page"
                      class="py-1 px-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-[11px] text-slate-900 dark:text-slate-100 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
                      <option :value="10">10 / page</option>
                      <option :value="25">25 / page</option>
                      <option :value="50">50 / page</option>
                    </select>
                  </div>
                  <div class="flex items-center gap-2 ml-auto sm:ml-0">
                    <button
                      type="button"
                      @click="prevPage()"
                      :disabled="clampedPageFor(${totalExpr}) <= 1"
                      class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 font-semibold transition cursor-pointer hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
                      Prev
                    </button>
                    <span class="text-slate-600 dark:text-slate-400 px-1" x-text="'Page ' + clampedPageFor(${totalExpr}) + ' of ' + totalPagesFor(${totalExpr})"></span>
                    <button
                      type="button"
                      @click="nextPage(${totalExpr})"
                      :disabled="clampedPageFor(${totalExpr}) >= totalPagesFor(${totalExpr})"
                      class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 font-semibold transition cursor-pointer hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
                      Next
                    </button>
                  </div>
                </nav>
              </template>`;
}

export function getRadarPulsePanelHtml() {
  return `      <!-- Rising Pins Studio Feed -->
      <div class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl overflow-hidden shadow-2xs">
        <!-- Multi-Section Pulse Feed Switcher -->
        <div class="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2 bg-slate-50/70 dark:bg-slate-950/40">
          <div class="inline-flex flex-wrap items-center gap-1 p-1 rounded-xl bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800" role="tablist" aria-label="Pulse feed sections">
            <button
              type="button"
              role="tab"
              :aria-selected="pulseFeedView === 'breakouts' ? 'true' : 'false'"
              @click="setPulseFeedView('breakouts')"
              class="px-2.5 py-1 rounded-lg text-[11px] font-semibold transition cursor-pointer inline-flex items-center gap-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
              :class="pulseFeedView === 'breakouts' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shadow-2xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">
              <span>Breakout Pins</span>
              <span class="font-mono tabular-nums text-[10px] opacity-80" x-text="pulsePins.length">0</span>
            </button>
            <button
              type="button"
              role="tab"
              :aria-selected="pulseFeedView === 'fresh_rockets' ? 'true' : 'false'"
              @click="setPulseFeedView('fresh_rockets')"
              class="px-2.5 py-1 rounded-lg text-[11px] font-semibold transition cursor-pointer inline-flex items-center gap-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
              :class="pulseFeedView === 'fresh_rockets' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shadow-2xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">
              <span>Fresh Rockets</span>
              <span class="font-mono tabular-nums text-[10px] opacity-80" x-text="freshRocketPins.length">0</span>
            </button>
            <button
              type="button"
              role="tab"
              :aria-selected="pulseFeedView === 'vault_surges' ? 'true' : 'false'"
              @click="setPulseFeedView('vault_surges')"
              class="px-2.5 py-1 rounded-lg text-[11px] font-semibold transition cursor-pointer inline-flex items-center gap-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
              :class="pulseFeedView === 'vault_surges' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shadow-2xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">
              <span>Vault Surges</span>
              <span class="font-mono tabular-nums text-[10px] opacity-80" x-text="vaultSurgePins.length">0</span>
            </button>
            <button
              type="button"
              role="tab"
              :aria-selected="pulseFeedView === 'creator_breakouts' ? 'true' : 'false'"
              @click="setPulseFeedView('creator_breakouts')"
              class="px-2.5 py-1 rounded-lg text-[11px] font-semibold transition cursor-pointer inline-flex items-center gap-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
              :class="pulseFeedView === 'creator_breakouts' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shadow-2xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">
              <span>Creator Breakouts</span>
              <span class="font-mono tabular-nums text-[10px] opacity-80" x-text="creatorBreakouts.length">0</span>
            </button>
          </div>
          <span class="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400" x-text="pulseFeedView === 'creator_breakouts' ? (filteredCreatorBreakouts.length + ' creators') : (filteredActivePulsePins.length + ' pins')">0 pins</span>
        </div>

        <!-- Pin Pulse Table (Breakout Pins / Fresh Rockets / Vault Surges) -->
        <template x-if="pulseFeedView !== 'creator_breakouts'">
          <div>
            <div class="overflow-x-auto">
              <table class="w-full text-left border-collapse">
                <thead>
                  <tr class="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 text-[11px] font-mono uppercase tracking-wider text-slate-500 dark:text-slate-400">
                    <th class="px-4 py-3">Pin Intelligence</th>
                    <th class="px-4 py-3">Domain &amp; Method</th>
                    <th class="px-4 py-3 text-right">Age</th>
                    <th class="px-4 py-3 text-right">Saves</th>
                    <th class="px-4 py-3 text-right" x-text="'Save Gain (' + timeframe + ')'">Save Gain</th>
                    <th class="px-4 py-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                  <template x-for="p in paginatedActivePulsePins" :key="pulseFeedView + ':' + p.pin_id">
                    <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/50 transition">
                      <td class="px-4 py-3 max-w-lg">
                        <div class="flex items-start gap-3">
                          <template x-if="safeImg(p.image_url)">
                            <a :href="'/pin/' + encodeURIComponent(p.pin_id)" class="shrink-0 block rounded-lg overflow-hidden border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
                              <img :src="safeImg(p.image_url)" alt="" loading="lazy" referrerpolicy="no-referrer" class="w-10 h-12 object-cover" />
                            </a>
                          </template>
                          <div class="min-w-0 space-y-1">
                            <a :href="'/pin/' + encodeURIComponent(p.pin_id)" class="font-semibold text-slate-900 dark:text-slate-100 hover:underline line-clamp-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 rounded" x-text="decodeTitle(p.title) || ('Pin #' + p.pin_id)"></a>
                            <!-- Keyword, Distinct Auth/Guest Dual-SERP Badges, Rank Climb & Overlap -->
                            <div class="flex items-center gap-1.5 flex-wrap text-[11px] font-mono tabular-nums">
                              <template x-if="pinKeywordSlug(p)">
                                <a :href="pinKeywordHref(p)" class="font-medium text-slate-700 dark:text-slate-300 hover:text-slate-900 dark:hover:text-slate-100 hover:underline truncate max-w-[220px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 rounded" x-text="pinKeywordLabel(p)"></a>
                              </template>
                              <template x-if="!pinKeywordSlug(p) && pinKeywordLabel(p)">
                                <span class="inline-flex items-center px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-[10px] font-medium text-slate-600 dark:text-slate-300 truncate max-w-[220px]" title="Historical seed query (not actively tracked in this workspace)" x-text="pinKeywordLabel(p)"></span>
                              </template>
                              <template x-if="!pinKeywordSlug(p) && !pinKeywordLabel(p)">
                                <span class="text-slate-500 dark:text-slate-400" x-text="'Pin #' + p.pin_id"></span>
                              </template>
                              <template x-if="pinAuthRank(p) !== null">
                                <span class="px-1.5 py-0.5 rounded bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 text-[10px] font-semibold" title="Authenticated SERP rank" x-text="'Auth #' + pinAuthRank(p)"></span>
                              </template>
                              <template x-if="pinGuestRank(p) !== null">
                                <span class="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-[10px] font-semibold text-slate-700 dark:text-slate-200" title="Guest SERP rank" x-text="'Guest #' + pinGuestRank(p)"></span>
                              </template>
                              <template x-if="pinAuthRank(p) === null && pinGuestRank(p) === null && pinVaultRankLabel(p)">
                                <span class="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-[10px] font-semibold text-slate-600 dark:text-slate-300" x-text="pinVaultRankLabel(p)"></span>
                              </template>
                              <template x-if="pinRankClimbLabel(p)">
                                <span
                                  class="px-1.5 py-0.5 rounded text-[10px] font-semibold"
                                  :class="pinRankClimb(p) > 0 ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400'"
                                  x-text="pinRankClimbLabel(p)"></span>
                              </template>
                              <template x-if="pinOverlapExtraCount(p) > 0">
                                <span
                                  class="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-[10px] text-slate-600 dark:text-slate-300"
                                  :title="p.overlap_count + ' tracked keywords'"
                                  x-text="'+' + pinOverlapExtraCount(p)"></span>
                              </template>
                            </div>
                            <!-- Campaigns, Discovery Surface & Primary Visual Annotation -->
                            <div class="flex items-center gap-1.5 flex-wrap text-[10px]">
                              <template x-if="pinCampaigns(p).length > 0">
                                <span class="inline-flex items-center gap-1">
                                  <a
                                    :href="pinPrimaryCampaignHref(p)"
                                    class="px-1.5 py-0.5 rounded bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 font-medium truncate max-w-[160px] transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                                    x-text="pinPrimaryCampaignName(p)"></a>
                                  <template x-if="pinExtraCampaignsCount(p) > 0">
                                    <button
                                      type="button"
                                      @click="toggleCampaigns(p.pin_id)"
                                      :title="pinExtraCampaignsTooltip(p)"
                                      :aria-expanded="isCampaignsExpanded(p.pin_id) ? 'true' : 'false'"
                                      :aria-label="isCampaignsExpanded(p.pin_id) ? 'Hide extra campaigns' : ('Show ' + pinExtraCampaignsCount(p) + ' more campaigns')"
                                      class="px-1.5 py-0.5 rounded bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 font-mono tabular-nums text-slate-600 dark:text-slate-300 cursor-pointer transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                                      x-text="isCampaignsExpanded(p.pin_id) ? 'Less' : ('+' + pinExtraCampaignsCount(p))"></button>
                                  </template>
                                </span>
                              </template>
                              <template x-if="pinSurfaceLabel(p)">
                                <span class="px-1.5 py-0.5 rounded bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 font-mono text-slate-700 dark:text-slate-300" x-text="pinSurfaceLabel(p)"></span>
                              </template>
                              <template x-if="pinPrimaryAnnotation(p)">
                                <span class="inline-flex items-center gap-1">
                                  <span class="px-1.5 py-0.5 rounded bg-slate-50 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 truncate max-w-[140px]" x-text="pinPrimaryAnnotation(p)"></span>
                                  <template x-if="pinExtraAnnotationsCount(p) > 0">
                                    <button
                                      type="button"
                                      @click="toggleAnnotations(p.pin_id)"
                                      :aria-expanded="isAnnotationsExpanded(p.pin_id) ? 'true' : 'false'"
                                      :aria-label="isAnnotationsExpanded(p.pin_id) ? 'Hide extra visual annotations' : ('Show ' + pinExtraAnnotationsCount(p) + ' more visual annotations')"
                                      class="px-1.5 py-0.5 rounded bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 font-mono tabular-nums text-slate-600 dark:text-slate-300 cursor-pointer transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                                      x-text="isAnnotationsExpanded(p.pin_id) ? 'Less' : ('+' + pinExtraAnnotationsCount(p))"></button>
                                  </template>
                                </span>
                              </template>
                            </div>
                            <!-- Expanded Extra Campaigns -->
                            <template x-if="isCampaignsExpanded(p.pin_id) && pinExtraCampaigns(p).length > 0">
                              <div class="flex items-center gap-1 flex-wrap pt-0.5">
                                <template x-for="camp in pinExtraCampaigns(p)" :key="p.pin_id + ':camp:' + camp.id">
                                  <a
                                    :href="'/campaigns/' + encodeURIComponent(camp.id)"
                                    class="px-1.5 py-0.5 rounded bg-slate-50 hover:bg-slate-100 dark:bg-slate-950 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 text-[10px] text-slate-700 dark:text-slate-300 truncate max-w-[160px] transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                                    x-text="camp.name"></a>
                                </template>
                              </div>
                            </template>
                            <!-- Expanded Extra Visual Annotations -->
                            <template x-if="isAnnotationsExpanded(p.pin_id) && pinExtraAnnotations(p).length > 0">
                              <div class="flex items-center gap-1 flex-wrap pt-0.5">
                                <template x-for="ann in pinExtraAnnotations(p)" :key="p.pin_id + ':ann:' + ann">
                                  <span class="px-1.5 py-0.5 rounded bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-[10px] text-slate-600 dark:text-slate-400 truncate max-w-[150px]" x-text="ann"></span>
                                </template>
                                <template x-if="pinUnloadedAnnotationsCount(p) > 0">
                                  <a :href="'/pin/' + encodeURIComponent(p.pin_id)" class="text-[10px] font-mono text-slate-500 dark:text-slate-400 hover:underline" x-text="'+' + pinUnloadedAnnotationsCount(p) + ' more in dossier'"></a>
                                </template>
                              </div>
                            </template>
                          </div>
                        </div>
                      </td>
                      <td class="px-4 py-3 align-top">
                        <div class="flex flex-col gap-1 items-start">
                          <template x-if="pinExternalDomain(p)">
                            <a :href="'/domains/' + encodeURIComponent(pinExternalDomain(p))" class="font-mono font-medium text-slate-900 dark:text-slate-100 hover:underline truncate max-w-[180px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 rounded" x-text="pinExternalDomain(p)"></a>
                          </template>
                          <template x-if="!pinExternalDomain(p)">
                            <a href="/domains/uploaded%20by%20user" class="font-mono text-slate-500 dark:text-slate-400 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 rounded">uploaded by user</a>
                          </template>
                          <span class="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 font-mono text-[10px] text-slate-700 dark:text-slate-300" title="Creation method" x-text="formatCreationMethodLabel(p)"></span>
                        </div>
                      </td>
                      <td class="px-4 py-3 text-right align-top whitespace-nowrap font-mono tabular-nums">
                        <span class="inline-flex items-center px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-[11px] text-slate-700 dark:text-slate-300" x-text="formatPinAgeLabel(p)"></span>
                      </td>
                      <td class="px-4 py-3 text-right align-top font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100" x-text="fmtNum(p.save_count ?? p.repin_count ?? p.saves)"></td>
                      <td class="px-4 py-3 text-right align-top font-mono tabular-nums font-semibold">
                        <span
                          class="inline-flex items-center px-1.5 py-0.5 rounded-md text-[11px]"
                          :class="pinGain(p) !== null && pinGain(p) > 0 ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400'"
                          :title="pinGain(p) === null ? 'Day 1 baseline — velocity appears after 2 daily snapshots' : 'Save-only delta'"
                          x-text="pinGainLabel(p)"></span>
                      </td>
                      <td class="px-4 py-3 text-right align-top whitespace-nowrap">
                        <button
                          type="button"
                          @click="toggleWatchlist('pin', p.pin_id, decodeTitle(p.title) || ('Pin #' + p.pin_id))"
                          class="px-2.5 py-1 rounded-lg border text-[11px] font-semibold transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                          :class="isWatched('pin', p.pin_id) ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100' : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'"
                          x-text="isWatched('pin', p.pin_id) ? 'Watchlisted' : '+ Watchlist'"></button>
                      </td>
                    </tr>
                  </template>
                </tbody>
              </table>
            </div>
${renderRadarPaginationBar('filteredActivePulsePins.length', 'Pulse pins pagination')}
            <template x-if="!isLoading && filteredActivePulsePins.length === 0">
              <div class="p-10 text-center text-sm text-slate-500 dark:text-slate-400">
                No pulse signals yet in this feed section. Add keywords to a Campaign or start a hunt in <a href="/discover" class="text-slate-900 dark:text-slate-100 font-semibold underline">Discover</a>.
              </div>
            </template>
          </div>
        </template>

        <!-- Creator Breakouts Table -->
        <template x-if="pulseFeedView === 'creator_breakouts'">
          <div>
            <div class="overflow-x-auto">
              <table class="w-full text-left border-collapse">
                <thead>
                  <tr class="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 text-[11px] font-mono uppercase tracking-wider text-slate-500 dark:text-slate-400">
                    <th class="px-4 py-3">Creator</th>
                    <th class="px-4 py-3 text-right">Total audience</th>
                    <th class="px-4 py-3 text-right">24h Audience</th>
                    <th class="px-4 py-3 text-right">Impressions</th>
                    <th class="px-4 py-3 text-right">Top Pin</th>
                    <th class="px-4 py-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                  <template x-for="cb in paginatedCreatorBreakouts" :key="cb.id || cb.username">
                    <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/50 transition">
                      <td class="px-4 py-3">
                        <div class="flex items-center gap-3">
                          <template x-if="safeImg(cb.avatar_url)">
                            <img :src="safeImg(cb.avatar_url)" alt="" loading="lazy" referrerpolicy="no-referrer" class="w-9 h-9 rounded-full object-cover border border-slate-200 dark:border-slate-700 shrink-0" />
                          </template>
                          <div class="min-w-0">
                            <a :href="'/creators/@' + encodeURIComponent(cleanHandle(cb.username))" class="font-mono font-semibold text-slate-900 dark:text-slate-100 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 rounded" x-text="'@' + cleanHandle(cb.username)"></a>
                            <div class="text-[11px] text-slate-500 dark:text-slate-400 truncate" x-text="decodeTitle(cb.display_name || '') + (cb.milestone_tier ? (' · ' + cb.milestone_tier) : '')"></div>
                          </div>
                        </div>
                      </td>
                      <td class="px-4 py-3 text-right font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100" x-text="fmtNum(cb.monthly_reach)"></td>
                      <td class="px-4 py-3 text-right font-mono tabular-nums font-semibold">
                        <span
                          class="inline-flex items-center px-1.5 py-0.5 rounded-md text-[11px]"
                          :class="Number(cb.effective_delta_reach_24h || 0) > 0 ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400'"
                          x-text="fmtSigned(cb.effective_delta_reach_24h)"></span>
                      </td>
                      <td class="px-4 py-3 text-right font-mono tabular-nums text-slate-600 dark:text-slate-400" x-text="fmtNum(cb.profile_views)"></td>
                      <td class="px-4 py-3 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300" x-text="fmtSigned(cb.max_pin_velocity)"></td>
                      <td class="px-4 py-3 text-right whitespace-nowrap">
                        <button
                          type="button"
                          @click="toggleWatchlist('creator', cleanHandle(cb.username), decodeTitle(cb.display_name || '') || ('@' + cleanHandle(cb.username)), 'metrics_only')"
                          class="px-2.5 py-1 rounded-lg border text-[11px] font-semibold transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                          :class="isWatched('creator', cleanHandle(cb.username)) ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100' : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'"
                          x-text="isWatched('creator', cleanHandle(cb.username)) ? 'Watchlisted' : '+ Watchlist'"></button>
                      </td>
                    </tr>
                  </template>
                </tbody>
              </table>
            </div>
${renderRadarPaginationBar('filteredCreatorBreakouts.length', 'Creator breakouts pagination')}
            <template x-if="!isLoading && filteredCreatorBreakouts.length === 0">
              <div class="p-10 text-center text-sm text-slate-500 dark:text-slate-400">
                No creator breakouts detected in this window yet.
              </div>
            </template>
          </div>
        </template>
      </div>`;
}
