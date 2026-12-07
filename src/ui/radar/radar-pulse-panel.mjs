/**
 * src/ui/radar/radar-pulse-panel.mjs
 *
 * Calm Slate Monochrome Pulse Feed Panel (Breakout Pins, Fresh Rockets,
 * Vault Surges, and Creator Breakouts) for Workspace Radar (`/radar`, `/pulse`).
 */

export function getRadarPulsePanelHtml() {
  return `      <!-- PANEL 1: 24h Pulse -->
      <template x-if="activeTab === 'pulse'">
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
                      <th class="px-4 py-3">Pin</th>
                      <th class="px-4 py-3">Domain / Source</th>
                      <th class="px-4 py-3 text-right">Saves</th>
                      <th class="px-4 py-3 text-right" x-text="'Gain (' + timeframe + ')'">Gain</th>
                      <th class="px-4 py-3 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                    <template x-for="pin in filteredActivePulsePins" :key="pulseFeedView + ':' + pin.pin_id">
                      <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/50 transition">
                        <td class="px-4 py-3 max-w-md">
                          <div class="flex items-center gap-3">
                            <template x-if="safeImg(pin.image_url)">
                              <img :src="safeImg(pin.image_url)" alt="" loading="lazy" referrerpolicy="no-referrer" class="w-10 h-12 rounded-lg object-cover border border-slate-200 dark:border-slate-700 shrink-0 bg-slate-100 dark:bg-slate-800" />
                            </template>
                            <div class="min-w-0">
                              <a :href="'/pin/' + encodeURIComponent(pin.pin_id)" class="font-semibold text-slate-900 dark:text-slate-100 hover:underline line-clamp-2" x-text="decodeTitle(pin.title) || ('Pin #' + pin.pin_id)"></a>
                              <div class="flex items-center gap-1.5 flex-wrap text-[11px] font-mono text-slate-500 dark:text-slate-400 mt-0.5">
                                <span class="truncate max-w-[240px]" x-text="decodeTitle(pin.keyword_text || pin.keyword || '') || pin.pin_id"></span>
                                <template x-if="pin.pin_age_days != null && pulseFeedView === 'fresh_rockets'">
                                  <span class="px-1.5 py-0.2 rounded bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-[10px] text-slate-700 dark:text-slate-300" x-text="Math.max(0, Math.round(Number(pin.pin_age_days))) + 'd'"></span>
                                </template>
                                <template x-if="pin.is_vault_surge || pulseFeedView === 'vault_surges'">
                                  <span class="px-1.5 py-0.2 rounded bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-[10px] text-slate-700 dark:text-slate-300">Vault</span>
                                </template>
                              </div>
                            </div>
                          </div>
                        </td>
                        <td class="px-4 py-3 font-mono text-slate-600 dark:text-slate-400" x-text="pin.domain || pin.clean_domain || 'Uploaded by user'"></td>
                        <td class="px-4 py-3 text-right font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100" x-text="fmtNum(pin.save_count ?? pin.repin_count ?? pin.saves)"></td>
                        <td class="px-4 py-3 text-right font-mono tabular-nums font-semibold">
                          <span
                            class="inline-flex items-center px-1.5 py-0.5 rounded-md text-[11px]"
                            :class="pinGain(pin) !== null && pinGain(pin) > 0 ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400'"
                            x-text="fmtSigned(pinGain(pin))"></span>
                        </td>
                        <td class="px-4 py-3 text-right whitespace-nowrap">
                          <button
                            type="button"
                            @click="toggleWatchlist('pin', pin.pin_id, decodeTitle(pin.title) || ('Pin #' + pin.pin_id))"
                            class="px-2.5 py-1 rounded-lg border text-[11px] font-semibold transition cursor-pointer"
                            :class="isWatched('pin', pin.pin_id) ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100' : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'"
                            x-text="isWatched('pin', pin.pin_id) ? 'Watchlisted' : '+ Watchlist'"></button>
                        </td>
                      </tr>
                    </template>
                  </tbody>
                </table>
              </div>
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
                    <template x-for="cb in filteredCreatorBreakouts" :key="cb.id || cb.username">
                      <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/50 transition">
                        <td class="px-4 py-3">
                          <div class="flex items-center gap-3">
                            <template x-if="safeImg(cb.avatar_url)">
                              <img :src="safeImg(cb.avatar_url)" alt="" loading="lazy" referrerpolicy="no-referrer" class="w-9 h-9 rounded-full object-cover border border-slate-200 dark:border-slate-700 shrink-0" />
                            </template>
                            <div class="min-w-0">
                              <a :href="'/creators/@' + encodeURIComponent(cb.username)" class="font-mono font-semibold text-slate-900 dark:text-slate-100 hover:underline" x-text="'@' + cb.username"></a>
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
                            @click="toggleWatchlist('creator', cb.username, decodeTitle(cb.display_name || '') || ('@' + cb.username), 'metrics_only')"
                            class="px-2.5 py-1 rounded-lg border text-[11px] font-semibold transition cursor-pointer"
                            :class="isWatched('creator', cb.username) ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100' : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'"
                            x-text="isWatched('creator', cb.username) ? 'Watchlisted' : '+ Watchlist'"></button>
                        </td>
                      </tr>
                    </template>
                  </tbody>
                </table>
              </div>
              <template x-if="!isLoading && filteredCreatorBreakouts.length === 0">
                <div class="p-10 text-center text-sm text-slate-500 dark:text-slate-400">
                  No creator breakouts detected in this window yet.
                </div>
              </template>
            </div>
          </template>
        </div>
      </template>`;
}
