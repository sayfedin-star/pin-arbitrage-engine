/**
 * Domain Studio Secondary Tabs — Creators (with 1-Click Watchlist) & Visual DNA
 * (`src/ui/domains/domains-studio-tabs.mjs`)
 */

export function getDomainsStudioSecondaryTabsHtml() {
  return `            <!-- TAB 2: ASSOCIATED CREATORS -->
            <div x-show="dossierTab === 'accounts'" class="space-y-3">
              <template x-for="acc in filteredDossierAccounts()" :key="acc.username">
                <div class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 flex flex-col gap-3 shadow-xs">
                  <div class="flex items-center justify-between gap-3 flex-wrap">
                    <div class="flex items-center gap-3.5 min-w-0">
                      <div class="w-10 h-10 rounded-xl flex items-center justify-center font-bold font-mono tabular-nums text-sm shrink-0 border"
                           :class="isDossierAccountVerifiedOwner(acc) ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-400 dark:border-emerald-900' : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700'">
                        <span x-show="isDossierAccountVerifiedOwner(acc)" class="inline-flex"><i data-lucide="crown" class="w-4 h-4" aria-hidden="true"></i></span>
                        <span x-show="!isDossierAccountVerifiedOwner(acc)">@</span>
                      </div>
                      <div class="flex flex-col min-w-0">
                        <div class="flex items-center gap-2 flex-wrap">
                          <a :href="getCreatorNavHref(acc.username, acc, 'account')"
                             :target="isCreatorExternalNav(acc.username, acc, 'account') ? '_blank' : null"
                             :rel="isCreatorExternalNav(acc.username, acc, 'account') ? 'noopener noreferrer' : null"
                             class="text-sm font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 hover:underline truncate"
                             x-text="'@' + acc.username"></a>
                          <span class="inline-flex items-center gap-1 text-[10px] font-mono tabular-nums px-2 py-0.5 rounded-full font-semibold border"
                                :class="isDossierAccountVerifiedOwner(acc) ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-400 dark:border-emerald-900' : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700'">
                            <span x-text="getDossierAccountRoleLabel(acc)"></span>
                          </span>
                          <template x-if="isCreatorPersonal(acc.username, acc, 'account')">
                            <span class="inline-flex items-center text-[10px] font-sans font-semibold px-2 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700">Personal Account</span>
                          </template>
                        </div>
                        <div class="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums mt-1 flex-wrap">
                          <span x-text="formatNumber(acc.pins_count || 0) + ' pins linked'"></span>
                          <span aria-hidden="true">&middot;</span>
                          <span class="text-slate-800 dark:text-slate-200 font-semibold" x-text="formatNumber(acc.top10_count || 0) + ' top-10 slots'"></span>
                          <span aria-hidden="true">&middot;</span>
                          <span class="font-semibold"
                                :class="(normalizeVelocityVal(acc.daily_velocity) != null && normalizeVelocityVal(acc.daily_velocity) > 0) ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400'"
                                x-text="formatVelocity(normalizeVelocityVal(acc.daily_velocity))"></span>
                          <span aria-hidden="true">&middot;</span>
                          <span x-text="'7d: ' + formatSignedDelta(acc.gains_7d)"></span>
                          <template x-if="acc.monthly_reach || acc.total_audience">
                            <span>&middot; Total audience: <span class="font-semibold text-slate-700 dark:text-slate-200" x-text="formatNumber(acc.monthly_reach || acc.total_audience)"></span></span>
                          </template>
                          <template x-if="acc.profile_views || acc.impressions">
                            <span>&middot; Impressions: <span class="font-semibold text-slate-700 dark:text-slate-200" x-text="formatNumber(acc.profile_views || acc.impressions)"></span></span>
                          </template>
                        </div>
                      </div>
                    </div>

                    <div class="flex items-center gap-2.5 shrink-0 flex-wrap">
                      <div class="text-right font-mono tabular-nums text-xs mr-1">
                        <div class="font-bold text-slate-900 dark:text-slate-100 text-sm" x-text="formatNumber(acc.total_saves)"></div>
                        <div class="text-[10px] text-slate-500 dark:text-slate-400">total saves</div>
                      </div>
                      <template x-if="!isCreatorPersonal(acc.username, acc, 'account')">
                        <button type="button"
                                @click="toggleWatchlistCreator(acc.username)"
                                :disabled="Boolean(watchlistBusy['creator:' + normalizeWatchCreator(acc.username)])"
                                :aria-pressed="isCreatorWatchlisted(acc.username)"
                                class="px-3 py-1.5 rounded-xl text-xs font-semibold transition inline-flex items-center gap-1.5 font-mono tabular-nums cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                                :class="isCreatorWatchlisted(acc.username) ? 'bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white' : 'bg-white dark:bg-slate-950 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-800 dark:text-slate-200 border border-slate-300 dark:border-slate-700'">
                          <span x-show="isCreatorWatchlisted(acc.username)" class="inline-flex items-center"><i data-lucide="check" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i></span>
                          <span x-show="!isCreatorWatchlisted(acc.username)" class="inline-flex items-center"><i data-lucide="plus" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i></span>
                          <span x-text="isCreatorWatchlisted(acc.username) ? 'Watchlisted' : 'Watchlist'"></span>
                        </button>
                      </template>
                      <template x-if="canTrackCreatorInline(acc.username, acc, 'account')">
                        <button type="button"
                                @click="handleTrackCreatorClick(acc.username, { domain: dossierDomain })"
                                :disabled="Boolean(trackCreatorBusy[cleanHandle(acc.username).toLowerCase()])"
                                class="px-3 py-1.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold transition inline-flex items-center gap-1 cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
                          <span x-text="trackCreatorBusy[cleanHandle(acc.username).toLowerCase()] ? 'Tracking...' : '+ Track Creator'">+ Track Creator</span>
                        </button>
                      </template>
                      <template x-if="!isCreatorPersonal(acc.username, acc, 'account')">
                        <button type="button"
                                @click="openCreatorVisualFeed(acc.username, { domain: dossierDomain })"
                                :aria-label="'Quick Peek 50 pins for @' + acc.username"
                                class="px-3 py-1.5 rounded-xl bg-slate-50 hover:bg-slate-100 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 border border-slate-200 dark:border-slate-700 text-xs font-semibold transition inline-flex items-center gap-1 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
                          <span>Quick Peek 50</span>
                        </button>
                      </template>
                      <template x-if="!isCreatorExternalNav(acc.username, acc, 'account')">
                        <a :href="getCreatorHref(acc.username)"
                           class="px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 border border-slate-200 dark:border-slate-700 text-xs font-semibold transition font-mono tabular-nums inline-flex items-center gap-1">
                          <span>Profile</span>
                          <i data-lucide="arrow-up-right" class="w-3 h-3" aria-hidden="true"></i>
                        </a>
                      </template>
                      <template x-if="isCreatorExternalNav(acc.username, acc, 'account')">
                        <a :href="externalPinterestProfileUrl(acc.username)" target="_blank" rel="noopener noreferrer"
                           class="px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 border border-slate-200 dark:border-slate-700 text-xs font-semibold transition font-mono tabular-nums inline-flex items-center gap-1">
                          <span>Pinterest</span>
                          <i data-lucide="arrow-up-right" class="w-3 h-3" aria-hidden="true"></i>
                        </a>
                      </template>
                    </div>
                  </div>

                  <template x-if="Array.isArray(acc.sister_domains) && acc.sister_domains.length > 0">
                    <div class="pt-2.5 border-t border-slate-100 dark:border-slate-800 flex items-center gap-1.5 flex-wrap text-xs font-mono tabular-nums">
                      <span class="inline-flex items-center gap-1 text-slate-700 dark:text-slate-300 font-semibold">
                        <i data-lucide="git-fork" class="w-3.5 h-3.5 shrink-0 text-slate-500" aria-hidden="true"></i>
                        <span>Sister Domains:</span>
                      </span>
                      <template x-for="sd in acc.sister_domains" :key="sd.domain">
                        <span class="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700"
                              x-text="sd.domain + ' (' + sd.pins_count + ' pins)'"></span>
                      </template>
                    </div>
                  </template>
                </div>
              </template>
              <template x-if="filteredDossierAccounts().length === 0">
                <div class="py-12 text-center text-slate-500 dark:text-slate-400 font-mono tabular-nums text-xs bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl">
                  No associated creators matched your search or filters.
                </div>
              </template>
            </div>

            <!-- TAB 3: VISUAL DNA -->
            <div x-show="dossierTab === 'visual_dna'" class="space-y-4 font-sans">
              <div class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 sm:p-5 shadow-xs flex flex-col gap-4">
                <div class="flex items-center gap-2.5">
                  <div class="w-8 h-8 rounded-lg bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 flex items-center justify-center text-slate-600 dark:text-slate-300 shrink-0">
                    <i data-lucide="dna" class="w-4 h-4" aria-hidden="true"></i>
                  </div>
                  <div>
                    <h3 class="text-sm font-bold text-slate-900 dark:text-slate-100">Visual DNA</h3>
                    <p class="text-[11px] text-slate-500 dark:text-slate-400">Visual object annotations, dominant color palette, aspect ratios, and recurring title terms</p>
                  </div>
                </div>

                <!-- Visual Tags Cloud -->
                <div class="pt-3 border-t border-slate-100 dark:border-slate-800">
                  <div class="flex items-center justify-between mb-2">
                    <span class="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider font-mono tabular-nums text-slate-700 dark:text-slate-300">
                      <i data-lucide="tag" class="w-3.5 h-3.5 shrink-0 text-slate-500" aria-hidden="true"></i>
                      <span>Top Visual Annotations</span>
                    </span>
                    <span class="text-[10px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">Detected visual concepts</span>
                  </div>
                  <div class="flex items-center gap-2 flex-wrap">
                    <template x-for="t in (dossierData?.visual_dna?.visual_tags_cloud || [])" :key="typeof t.tag === 'object' && t.tag !== null ? (t.tag.name || t.tag.tag || '') : t.tag">
                      <span class="px-2.5 py-1 rounded-lg text-xs font-mono tabular-nums font-medium bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-200 border border-slate-200 dark:border-slate-700 inline-flex items-center gap-1.5">
                        <span x-text="typeof t.tag === 'object' && t.tag !== null ? (t.tag.name || t.tag.tag || '') : t.tag"></span>
                        <span class="px-1.5 py-0.2 rounded-full bg-slate-200 dark:bg-slate-700 text-[9px] font-bold" x-text="t.count + 'x'"></span>
                      </span>
                    </template>
                    <template x-if="!dossierData?.visual_dna?.visual_tags_cloud?.length">
                      <span class="text-xs text-slate-500 dark:text-slate-400 italic">No visual annotations indexed yet for this domain.</span>
                    </template>
                  </div>
                </div>

                <!-- Dominant Color Palette -->
                <div class="pt-3 border-t border-slate-100 dark:border-slate-800">
                  <div class="flex items-center justify-between mb-2">
                    <span class="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider font-mono tabular-nums text-slate-700 dark:text-slate-300">
                      <i data-lucide="palette" class="w-3.5 h-3.5 shrink-0 text-slate-500" aria-hidden="true"></i>
                      <span>Dominant Color Palette</span>
                    </span>
                    <span class="text-[10px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">HEX distribution across pins</span>
                  </div>
                  <div class="grid grid-cols-2 sm:grid-cols-4 gap-2.5 font-mono tabular-nums text-xs">
                    <template x-for="col in (dossierData?.visual_dna?.dominant_colors_palette || [])" :key="col.color">
                      <div class="p-2.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 flex items-center gap-3">
                        <span class="w-7 h-7 rounded-lg border border-slate-300 dark:border-slate-700 shrink-0" :style="'background-color: ' + safeColor(col.color, '#64748b')"></span>
                        <div class="flex flex-col min-w-0">
                          <span class="font-bold text-slate-900 dark:text-slate-100 uppercase truncate" x-text="col.color"></span>
                          <span class="text-[10px] text-slate-500 dark:text-slate-400" x-text="col.count + ' pins (' + col.percentage + '%)'"></span>
                        </div>
                      </div>
                    </template>
                  </div>
                </div>

                <!-- Aspect Ratios Distribution -->
                <template x-if="dossierData?.visual_dna?.aspect_ratios && Object.keys(dossierData.visual_dna.aspect_ratios).length > 0">
                  <div class="pt-3 border-t border-slate-100 dark:border-slate-800">
                    <div class="flex items-center justify-between mb-2">
                      <span class="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider font-mono tabular-nums text-slate-700 dark:text-slate-300">
                        <i data-lucide="ratio" class="w-3.5 h-3.5 shrink-0 text-slate-500" aria-hidden="true"></i>
                        <span>Creative Aspect Ratios</span>
                      </span>
                      <span class="text-[10px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">Canvas proportions across ranked pins</span>
                    </div>
                    <div class="flex items-center gap-2 flex-wrap font-mono tabular-nums text-xs">
                      <template x-for="entry in Object.entries(dossierData.visual_dna.aspect_ratios)" :key="entry[0]">
                        <span class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-slate-800 dark:text-slate-200 font-semibold">
                          <span x-text="entry[0]"></span>
                          <span class="text-slate-500 dark:text-slate-400 ml-1" x-text="'(' + entry[1] + ' pins)'"></span>
                        </span>
                      </template>
                    </div>
                  </div>
                </template>

                <!-- High-Frequency Title Keywords -->
                <div class="pt-3 border-t border-slate-100 dark:border-slate-800">
                  <div class="flex items-center justify-between mb-2">
                    <span class="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider font-mono tabular-nums text-slate-700 dark:text-slate-300">
                      <i data-lucide="pen-line" class="w-3.5 h-3.5 shrink-0 text-slate-500" aria-hidden="true"></i>
                      <span>Top Title Terms</span>
                    </span>
                    <span class="text-[10px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">Most frequent title tokens</span>
                  </div>
                  <div class="flex items-center gap-1.5 flex-wrap">
                    <template x-for="w in (dossierData?.visual_dna?.top_title_keywords || [])" :key="w.word">
                      <span class="px-2 py-0.5 rounded-md text-[11px] font-mono tabular-nums font-semibold bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-200 border border-slate-200 dark:border-slate-700">
                        <span x-text="w.word"></span>
                        <span class="text-[9px] text-slate-500 dark:text-slate-400 font-normal ml-0.5" x-text="'(' + w.count + ')'"></span>
                      </span>
                    </template>
                  </div>
                </div>
              </div>
            </div>`;
}
