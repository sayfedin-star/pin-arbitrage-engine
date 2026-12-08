/**
 * Domain Studio Hub — Top Keywords Strip, Hub Controls & By-Article Table
 * (`src/ui/domains/domains-studio-hub-articles.mjs`)
 */

export function getDomainsStudioHubArticlesHtml() {
  return `              <!-- Top Keywords Strip -->
              <template x-if="(dossierData?.keyword_monopoly || []).length > 0">
                <div class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-3.5 shadow-xs flex flex-col gap-2.5">
                  <div class="flex items-center justify-between flex-wrap gap-2">
                    <div class="flex items-center gap-2">
                      <span class="inline-flex items-center gap-1.5 text-[11px] font-mono tabular-nums font-bold uppercase tracking-wider text-slate-700 dark:text-slate-300">
                        <i data-lucide="git-fork" class="w-3.5 h-3.5 text-slate-500 dark:text-slate-400 shrink-0" aria-hidden="true"></i>
                        <span>Top Keywords</span>
                      </span>
                      <span class="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400" x-text="'(' + (dossierData?.keyword_monopoly?.length || 0) + ' total)'"></span>
                    </div>
                    <div class="flex items-center gap-2">
                      <template x-if="dossierSelectedKeyword">
                        <button type="button" @click="dossierSelectedKeyword = ''"
                                class="px-2 py-0.5 rounded-md text-[11px] font-mono tabular-nums font-semibold bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white transition inline-flex items-center gap-1 cursor-pointer">
                          <span x-text="'Filtered: ' + dossierSelectedKeyword"></span>
                          <i data-lucide="x" class="w-3 h-3" aria-hidden="true"></i>
                        </button>
                      </template>
                      <template x-if="(dossierData?.keyword_monopoly?.length || 0) > 12">
                        <button type="button" @click="dossierShowAllKeywordsStrip = !dossierShowAllKeywordsStrip"
                                class="px-2.5 py-0.5 rounded-md text-[11px] font-mono tabular-nums font-semibold border border-slate-200 dark:border-slate-800 bg-slate-50 hover:bg-slate-100 dark:bg-slate-950 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 transition cursor-pointer">
                          <span x-text="dossierShowAllKeywordsStrip ? 'Show top 12' : 'Show all (' + (dossierData?.keyword_monopoly?.length || 0) + ')'"></span>
                        </button>
                      </template>
                    </div>
                  </div>
                  <div class="flex items-center gap-1.5 flex-wrap">
                    <template x-for="kw in topKeywordsStripList()" :key="kw.keyword_id">
                      <button type="button"
                              @click="toggleKeywordFilter(kw.keyword_name)"
                              :aria-pressed="dossierSelectedKeyword && dossierSelectedKeyword.toLowerCase() === kw.keyword_name.toLowerCase()"
                              class="px-2 py-1 rounded-lg text-[11px] font-mono tabular-nums border transition inline-flex items-center gap-1.5 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                              :class="(dossierSelectedKeyword && dossierSelectedKeyword.toLowerCase() === kw.keyword_name.toLowerCase()) ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100 font-bold' : 'bg-slate-50 hover:bg-slate-100 dark:bg-slate-950 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800'"
                              :title="'Filter Hub to keyword: ' + kw.keyword_name + ' (' + formatNumber(kw.total_saves) + ' saves, ' + formatVelocity(kw.daily_velocity) + ')'">
                        <span class="font-bold" x-text="kw.best_rank ? '#' + kw.best_rank : (kw.best_vault_rank ? 'V#' + kw.best_vault_rank : 'Vault')"></span>
                        <span class="truncate max-w-[190px]" x-text="kw.keyword_name"></span>
                        <span class="text-[10px] opacity-75" x-text="'(' + (kw.active_slots + kw.displaced_slots) + ')'"></span>
                      </button>
                    </template>
                  </div>
                </div>
              </template>

              <!-- Hub Group-By Switcher, Status Filter, Sort & Expand All -->
              <div class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-3 shadow-xs flex items-center justify-between flex-wrap gap-2.5">
                <div class="flex items-center gap-2 flex-wrap">
                  <span class="text-[10px] font-mono uppercase tracking-wider text-slate-500 dark:text-slate-400 font-bold px-1">Group by:</span>
                  <div class="inline-flex rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-0.5 text-xs font-mono tabular-nums">
                    <button type="button" @click="dossierHubMode = 'articles'; dossierArticlesPage = 1; if (dossierStatusFilter === 'catalog') dossierStatusFilter = 'all'"
                            class="px-3 py-1.5 rounded-lg transition font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                            :class="dossierHubMode === 'articles' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shadow-2xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">
                      <i data-lucide="link" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i>
                      <span x-text="(dossierData?.summary?.is_organic_vault ? 'By Board' : 'By Article') + ' (' + filteredDossierArticles().length + ')'"></span>
                    </button>
                    <button type="button" @click="dossierHubMode = 'pins'; dossierPinsPage = 1"
                            class="px-3 py-1.5 rounded-lg transition font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                            :class="dossierHubMode === 'pins' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shadow-2xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">
                      <i data-lucide="target" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i>
                      <span x-text="'By Pin (' + filteredDossierPins().length + ')'"></span>
                    </button>
                    <button type="button" @click="dossierHubMode = 'keywords'; if (dossierStatusFilter === 'catalog') dossierStatusFilter = 'all'"
                            class="px-3 py-1.5 rounded-lg transition font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                            :class="dossierHubMode === 'keywords' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shadow-2xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">
                      <i data-lucide="git-fork" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i>
                      <span x-text="'By Keyword (' + filteredDossierKeywords().length + ')'"></span>
                    </button>
                  </div>
                </div>

                <div class="flex items-center gap-2 flex-wrap">
                  <div class="inline-flex rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-0.5 text-xs font-mono tabular-nums">
                    <button type="button" @click="dossierStatusFilter = 'all'; dossierPinsPage = 1; dossierArticlesPage = 1"
                            class="px-2.5 py-1 rounded-md transition font-medium cursor-pointer"
                            :class="dossierStatusFilter === 'all' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-bold' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">
                      All
                    </button>
                    <button type="button" @click="dossierStatusFilter = 'active'; dossierPinsPage = 1; dossierArticlesPage = 1"
                            class="px-2.5 py-1 rounded-md transition font-medium cursor-pointer"
                            :class="dossierStatusFilter === 'active' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-bold' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">
                      Active SERP
                    </button>
                    <button type="button" @click="dossierStatusFilter = 'displaced'; dossierPinsPage = 1; dossierArticlesPage = 1"
                            class="px-2.5 py-1 rounded-md transition font-medium cursor-pointer"
                            :class="dossierStatusFilter === 'displaced' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-bold' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">
                      Displaced
                    </button>
                    <template x-if="(dossierData?.summary?.catalog_only_pins_count || 0) > 0 || (dossierData?.catalog_pins?.length || 0) > 0">
                      <button type="button" @click="dossierHubMode = 'pins'; dossierStatusFilter = 'catalog'; dossierPinsPage = 1"
                              class="px-2.5 py-1 rounded-md transition font-medium cursor-pointer"
                              :class="dossierStatusFilter === 'catalog' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-bold' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'"
                              title="Unranked catalog pins not yet in SERP or Vault">
                        <span x-text="'Catalog Only (' + formatNumber(dossierData?.summary?.catalog_only_pins_count ?? dossierData?.catalog_pins?.length ?? 0) + ')'"></span>
                      </button>
                    </template>
                  </div>

                  <select x-model="dossierSort"
                          aria-label="Sort dossier items by"
                          class="text-xs font-mono tabular-nums rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 px-2.5 py-1.5 text-slate-700 dark:text-slate-300 focus:outline-none focus:ring-2 focus:ring-slate-500 cursor-pointer">
                    <option value="saves">Sort: Highest Saves</option>
                    <option value="velocity">Sort: Highest Velocity</option>
                    <option value="gains_7d">Sort: Highest 7d Gains</option>
                    <option value="age_asc">Sort: Newest Pin</option>
                    <option value="age_desc">Sort: Oldest Pin</option>
                    <option value="multiplier">Sort: Highest Multiplier</option>
                    <option value="rank">Sort: Best SERP Rank</option>
                  </select>

                  <template x-if="dossierHubMode === 'articles' && paginatedDossierArticles().length > 0">
                    <button type="button" @click="toggleAllArticlesExpand()"
                            class="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 hover:bg-slate-100 dark:bg-slate-950 dark:hover:bg-slate-800 text-xs font-mono tabular-nums font-semibold text-slate-700 dark:text-slate-200 transition inline-flex items-center gap-1 cursor-pointer">
                      <i data-lucide="chevrons-up-down" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i>
                      <span x-text="areAllArticlesExpanded() ? 'Collapse All' : 'Expand All'"></span>
                    </button>
                  </template>
                  <template x-if="dossierHubMode === 'keywords' && filteredDossierKeywords().length > 0">
                    <button type="button" @click="toggleAllKeywordsExpand()"
                            class="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 hover:bg-slate-100 dark:bg-slate-950 dark:hover:bg-slate-800 text-xs font-mono tabular-nums font-semibold text-slate-700 dark:text-slate-200 transition inline-flex items-center gap-1 cursor-pointer">
                      <i data-lucide="chevrons-up-down" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i>
                      <span x-text="areAllKeywordsExpanded() ? 'Collapse All' : 'Expand All'"></span>
                    </button>
                  </template>
                </div>
              </div>

              <!-- MODE 1: BY ARTICLE -->
              <div x-show="dossierHubMode === 'articles'" class="space-y-3">
                <div class="overflow-x-auto bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-xs">
                  <div class="min-w-[980px] text-left text-xs">
                    <div class="grid grid-cols-[40px_minmax(280px,1fr)_78px_124px_165px_94px_92px_106px] items-center bg-slate-50 dark:bg-slate-950/60 border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400 font-mono tabular-nums text-[10.5px] font-bold uppercase tracking-wider">
                      <div class="py-3 px-2.5 text-center" aria-label="Expand article pins"></div>
                      <div class="py-3 px-3">Article Slug, Intents &amp; Keywords</div>
                      <div class="py-3 px-3 text-right">Pins</div>
                      <div class="py-3 px-3 text-right">Daily Velocity</div>
                      <div class="py-3 px-3 text-right">Saves &amp; Engagement</div>
                      <div class="py-3 px-3 text-right">Best Rank</div>
                      <div class="py-3 px-3 text-right">Pin Age</div>
                      <div class="py-3 px-3 text-right">Action</div>
                    </div>
                    <div class="divide-y divide-slate-100 dark:divide-slate-800/60">
                      <template x-for="art in paginatedDossierArticles()" :key="art.clean_slug">
                        <div class="group">
                          <div>
                            <div class="grid grid-cols-[40px_minmax(280px,1fr)_78px_124px_165px_94px_92px_106px] items-center hover:bg-slate-50/80 dark:hover:bg-slate-800/40 transition">
                              <div class="py-3 px-2 text-center">
                                <button type="button"
                                        @click="toggleArticleExpand(art.clean_slug)"
                                        :aria-expanded="Boolean(dossierExpandedArticles[art.clean_slug])"
                                        :aria-label="'Toggle pins for ' + art.clean_slug"
                                        class="w-7 h-7 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-slate-100 inline-flex items-center justify-center transition-colors cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
                                  <i data-lucide="chevron-down" class="w-3.5 h-3.5 transition-transform" :class="{ 'rotate-180': dossierExpandedArticles[art.clean_slug] }" aria-hidden="true"></i>
                                </button>
                              </div>

                              <div class="py-3 px-3 min-w-0">
                                <div class="flex items-center gap-2 flex-wrap">
                                  <button type="button" @click="toggleArticleExpand(art.clean_slug)"
                                          class="text-sm font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 hover:underline truncate max-w-md text-left cursor-pointer"
                                          x-text="art.clean_slug === '/' ? 'Root Domain (/)' : art.clean_slug"></button>
                                  <template x-if="art.is_vulnerable">
                                    <span class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[9px] font-bold font-mono tabular-nums bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900">
                                      <span>Vulnerable</span>
                                    </span>
                                  </template>
                                </div>
                                <div class="flex items-center gap-1.5 flex-wrap mt-1.5">
                                  <template x-for="ang in (art.angles_targeted || [])" :key="ang">
                                    <span class="inline-flex items-center gap-1 text-[10px] font-mono tabular-nums px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700">
                                      <span x-text="ang"></span>
                                    </span>
                                  </template>
                                  <template x-for="kw in (dossierExpandedArtKws[art.clean_slug] ? (art.keywords || art.target_keywords || []) : (art.keywords || art.target_keywords || []).slice(0, 5))" :key="kw">
                                    <button type="button" @click="toggleKeywordFilter(kw)"
                                            class="text-[10px] font-mono tabular-nums px-2 py-0.5 rounded-md border transition inline-flex items-center gap-1 cursor-pointer"
                                            :class="(dossierSelectedKeyword && dossierSelectedKeyword.toLowerCase() === kw.toLowerCase()) ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100 font-bold' : 'bg-slate-50 hover:bg-slate-100 dark:bg-slate-950 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800'"
                                            :title="'Filter Hub by keyword: ' + kw">
                                      <span x-text="kw"></span>
                                    </button>
                                  </template>
                                  <template x-if="(art.keywords || art.target_keywords || []).length > 5">
                                    <button type="button" @click="toggleArticleKeywordsExpand(art.clean_slug)"
                                            class="text-[10px] font-mono tabular-nums font-bold px-2 py-0.5 rounded-md bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 transition cursor-pointer"
                                            x-text="dossierExpandedArtKws[art.clean_slug] ? 'Show less' : '+' + ((art.keywords || art.target_keywords || []).length - 5) + ' more'"></button>
                                  </template>
                                </div>
                              </div>

                              <div class="py-3 px-3 text-right font-mono tabular-nums">
                                <div class="text-sm font-bold text-slate-900 dark:text-slate-100" x-text="art.pins_count"></div>
                                <div class="text-[10px] text-slate-500 dark:text-slate-400" x-text="(art.active_pins_count || 0) + 'A / ' + (art.vault_pins_count || 0) + 'V'"></div>
                              </div>

                              <div class="py-3 px-3 text-right font-mono tabular-nums"
                                   :title="'24h: ' + formatSignedDelta(art.delta_saves_24h) + ' | 5d: ' + formatSignedDelta(art.gains_5d) + ' | 7d: ' + formatSignedDelta(art.gains_7d) + ' | 10d: ' + formatSignedDelta(art.gains_10d) + ' | 15d: ' + formatSignedDelta(art.gains_15d)">
                                <div class="inline-flex items-center justify-end px-2 py-0.5 rounded-md text-xs font-bold"
                                     :class="(art.daily_velocity != null && Number(art.daily_velocity) > 0) ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400'"
                                     x-text="formatVelocity(art.daily_velocity)"></div>
                                <div class="text-[10px] text-slate-500 dark:text-slate-400 mt-0.5"
                                     x-text="'7d: ' + formatSignedDelta(art.gains_7d)"></div>
                              </div>

                              <div class="py-3 px-3 text-right font-mono tabular-nums">
                                <div class="text-xs font-bold text-slate-900 dark:text-slate-100" x-text="formatNumber(art.total_saves) + ' saves'"></div>
                                <div class="text-[10px] text-slate-500 dark:text-slate-400" x-text="(art.total_repins != null ? formatNumber(art.total_repins) : '—') + ' repins · ' + formatNumber(art.total_shares || 0) + ' sh'"></div>
                                <template x-if="art.url_global_saves != null && Number(art.url_global_saves) > 0">
                                  <div class="text-[10px] text-slate-600 dark:text-slate-300 font-semibold mt-0.5"
                                       x-text="formatNumber(art.url_global_saves) + ' global' + ((Number(art.url_global_saves) / Math.max(1, Number(art.total_saves || 1))) >= 5.0 ? ' [' + (Number(art.url_global_saves) / Math.max(1, Number(art.total_saves || 1))).toFixed(1) + 'x]' : '')"></div>
                                </template>
                              </div>

                              <div class="py-3 px-3 text-right font-mono tabular-nums">
                                <template x-if="art.best_rank">
                                  <span class="px-2 py-0.5 rounded-md text-xs font-bold bg-slate-100 dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-700" x-text="'#' + art.best_rank"></span>
                                </template>
                                <template x-if="!art.best_rank && art.best_vault_rank">
                                  <span class="px-2 py-0.5 rounded-md text-xs font-semibold bg-slate-50 dark:bg-slate-950 text-slate-600 dark:text-slate-400 border border-slate-200 dark:border-slate-800" x-text="'Vault #' + art.best_vault_rank"></span>
                                </template>
                                <template x-if="!art.best_rank && !art.best_vault_rank">
                                  <span class="text-slate-400">&mdash;</span>
                                </template>
                              </div>

                              <div class="py-3 px-3 text-right font-mono tabular-nums"
                                   :title="'Newest: ' + (art.newest_pin_date ? art.newest_pin_date.slice(0, 10) : '—') + ' | Oldest: ' + (art.oldest_pin_date ? art.oldest_pin_date.slice(0, 10) : '—')">
                                <span class="px-2 py-0.5 rounded-md text-[11px] font-semibold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700"
                                      x-text="formatAgeRange(art.min_pin_age_days, art.max_pin_age_days, art.newest_pin_date || art.created_at_pinterest, art.oldest_pin_date)"></span>
                              </div>

                              <div class="py-3 px-3 text-right flex items-center justify-end gap-1.5">
                                <button type="button" @click="copyToClipboard(art.sample_url || art.clean_slug, 'Copied article URL')"
                                        class="inline-flex items-center justify-center w-7 h-7 rounded-lg border border-slate-200 dark:border-slate-800 text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                                        title="Copy URL"
                                        aria-label="Copy article URL">
                                  <i data-lucide="clipboard-list" class="w-3.5 h-3.5" aria-hidden="true"></i>
                                </button>
                                <a :href="safeUrl(art.sample_url)"
                                   target="_blank"
                                   rel="noopener noreferrer"
                                   class="px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 text-[11px] font-semibold font-mono transition inline-flex items-center gap-0.5"
                                   title="Open article URL">
                                  <span>Open</span>
                                  <i data-lucide="arrow-up-right" class="w-3 h-3" aria-hidden="true"></i>
                                </a>
                              </div>
                            </div>

                            <!-- Expanded Article Sub-Table -->
                            <template x-if="dossierExpandedArticles[art.clean_slug]">
                              <div class="bg-slate-50 dark:bg-slate-950/60 border-t border-slate-200 dark:border-slate-800 px-4 py-3">
                                <div class="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
                                  <table class="w-full text-left text-xs border-collapse">
                                    <thead class="bg-slate-50 dark:bg-slate-950 text-[10px] font-mono tabular-nums uppercase text-slate-500 border-b border-slate-200 dark:border-slate-800">
                                      <tr>
                                        <th class="py-2 px-3 w-14">Pin</th>
                                        <th class="py-2 px-3 min-w-[230px]">Title, Intent &amp; Keywords</th>
                                        <th class="py-2 px-3">Creator</th>
                                        <th class="py-2 px-3 text-right">Daily Velocity &amp; Gains</th>
                                        <th class="py-2 px-3 text-right">Saves &amp; Engagement</th>
                                        <th class="py-2 px-3 text-right">Rank</th>
                                        <th class="py-2 px-3 text-right">Pin Age</th>
                                      </tr>
                                    </thead>
                                    <tbody class="divide-y divide-slate-100 dark:divide-slate-800/60">
                                      <template x-for="p in (art.pins || [])" :key="p.pin_id">
                                        <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/50 transition">
                                          <td class="py-2.5 px-3">
                                            <a :href="getPinInspectUrl(p.pin_id)" class="block w-10 h-14 rounded-lg overflow-hidden shrink-0 hover:opacity-90 transition" :aria-label="'Inspect Pin #' + p.pin_id">
                                              <template x-if="safeImg(p.image_url)">
                                                <img :src="safeImg(p.image_url)" alt="Pin preview" referrerpolicy="no-referrer" class="w-10 h-14 rounded-lg object-cover bg-slate-200 dark:bg-slate-700" loading="lazy" onerror="if(window.handlePinImgError){window.handlePinImgError(this)}else{this.onerror=null}">
                                              </template>
                                              <template x-if="!safeImg(p.image_url)">
                                                <div class="w-10 h-14 rounded-lg bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 flex items-center justify-center text-slate-400">
                                                  <i data-lucide="image" class="w-4 h-4" aria-hidden="true"></i>
                                                </div>
                                              </template>
                                            </a>
                                          </td>
                                          <td class="py-2.5 px-3 min-w-[230px]">
                                            <div class="flex items-center gap-1.5 flex-wrap">
                                              <a :href="getPinInspectUrl(p.pin_id)" class="font-bold text-slate-900 dark:text-slate-100 hover:underline truncate max-w-[260px]" x-text="p.title || ('Pin #' + p.pin_id)"></a>
                                              <template x-if="p.intent_tag">
                                                <span class="px-1.5 py-0.2 rounded text-[9px] font-mono font-semibold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700" x-text="p.intent_tag"></span>
                                              </template>
                                              <template x-if="p.is_vulnerable">
                                                <span class="px-1.5 py-0.2 rounded text-[9px] font-mono font-semibold bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900">Vulnerable</span>
                                              </template>
                                            </div>
                                            <div class="flex items-center gap-2 text-[10px] font-mono tabular-nums text-slate-500 dark:text-slate-400 mt-0.5 flex-wrap">
                                              <span x-text="'#' + p.pin_id"></span>
                                              <template x-if="p.dominant_color && p.dominant_color.toLowerCase() !== '#888888'">
                                                <span class="inline-flex items-center gap-1">
                                                  <span class="w-2 h-2 rounded-full border border-slate-400/40" :style="'background-color: ' + safeColor(p.dominant_color, '#64748b')"></span>
                                                  <span x-text="p.dominant_color"></span>
                                                </span>
                                              </template>
                                              <template x-if="p.creation_method">
                                                <span x-text="'· ' + p.creation_method"></span>
                                              </template>
                                              <template x-if="p.first_seen_at">
                                                <span x-text="'· Seen ' + String(p.first_seen_at).slice(0, 10)"></span>
                                              </template>
                                            </div>
                                            <div class="flex items-center gap-1 flex-wrap mt-1.5">
                                              <template x-for="sa in (dossierExpandedPinKws[art.clean_slug + ':' + p.pin_id] ? (p.serp_appearances || []) : (p.serp_appearances || []).slice(0, 4))" :key="sa.keyword_id">
                                                <button type="button" @click="toggleKeywordFilter(sa.keyword_name)"
                                                        class="text-[10px] font-mono tabular-nums px-1.5 py-0.5 rounded bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 inline-flex items-center gap-1 cursor-pointer">
                                                  <span class="font-bold" x-text="sa.rank_position ? '#' + sa.rank_position : (sa.last_known_rank ? 'V#' + sa.last_known_rank : 'Vault')"></span>
                                                  <span class="truncate max-w-[140px]" x-text="sa.keyword_name"></span>
                                                </button>
                                              </template>
                                              <template x-if="(p.serp_appearances || []).length > 4">
                                                <button type="button" @click="togglePinKeywordsExpand(art.clean_slug + ':' + p.pin_id)"
                                                        class="text-[10px] font-mono tabular-nums font-bold px-1.5 py-0.5 rounded bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 transition cursor-pointer"
                                                        x-text="dossierExpandedPinKws[art.clean_slug + ':' + p.pin_id] ? 'Show less' : '+' + ((p.serp_appearances || []).length - 4) + ' more'"></button>
                                              </template>
                                            </div>
                                          </td>
                                          <td class="py-2.5 px-3 font-mono tabular-nums text-[11px]">
                                            <template x-if="p.creator_username">
                                              <a :href="safeUrl('/creators?creator=' + encodeURIComponent(p.creator_username.replace(/^@+/, '')))" target="_blank" rel="noopener noreferrer" class="text-slate-800 dark:text-slate-200 hover:underline truncate max-w-[120px] block" x-text="'@' + p.creator_username"></a>
                                            </template>
                                            <template x-if="!p.creator_username"><span class="text-slate-400">&mdash;</span></template>
                                          </td>
                                          <td class="py-2.5 px-3 text-right font-mono tabular-nums">
                                            <div class="font-bold text-xs"
                                                 :class="(p.velocity != null && Number(p.velocity) > 0) ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400'"
                                                 x-text="formatVelocity(p.velocity)"></div>
                                            <div class="text-[10px] text-slate-500 dark:text-slate-400" x-text="'24h:' + formatSignedDelta(p.delta_saves_24h) + ' · 7d:' + formatSignedDelta(p.gains_7d)"></div>
                                            <div class="text-[9.5px] text-slate-400" x-text="'5d:' + formatSignedDelta(p.gains_5d) + ' · 15d:' + formatSignedDelta(p.gains_15d)"></div>
                                          </td>
                                          <td class="py-2.5 px-3 text-right font-mono tabular-nums">
                                            <div class="font-bold text-slate-900 dark:text-slate-100" x-text="formatNumber(p.saves) + ' saves'"></div>
                                            <div class="text-[10px] text-slate-500 dark:text-slate-400" x-text="(p.repins != null ? formatNumber(p.repins) : '—') + ' rep' + (p.delta_repins_24h != null && Number(p.delta_repins_24h) !== 0 ? ' (' + formatSignedDelta(p.delta_repins_24h) + ')' : '')"></div>
                                            <div class="text-[9.5px] text-slate-400" x-text="formatNumber(p.shares || 0) + ' sh · ' + formatNumber(p.comments || 0) + ' cm · ' + formatNumber(p.reactions || 0) + ' rx'"></div>
                                          </td>
                                          <td class="py-2.5 px-3 text-right font-mono tabular-nums">
                                            <span class="font-bold text-slate-900 dark:text-slate-100"
                                                  x-text="p.best_rank ? '#' + p.best_rank : (p.best_vault_rank ? 'V#' + p.best_vault_rank : (p.last_known_rank ? 'V#' + p.last_known_rank : 'Vault'))"></span>
                                          </td>
                                          <td class="py-2.5 px-3 text-right font-mono tabular-nums">
                                            <template x-if="getPinAgeBadgeFromDays(p.pin_age_days, p.created_at_pinterest)">
                                              <span class="px-1.5 py-0.5 rounded text-[10px] font-semibold inline-block"
                                                    :class="getPinAgeBadgeFromDays(p.pin_age_days, p.created_at_pinterest).class"
                                                    :title="getPinAgeBadgeFromDays(p.pin_age_days, p.created_at_pinterest).title"
                                                    x-text="getPinAgeBadgeFromDays(p.pin_age_days, p.created_at_pinterest).label"></span>
                                            </template>
                                            <template x-if="!getPinAgeBadgeFromDays(p.pin_age_days, p.created_at_pinterest)"><span class="text-slate-400">&mdash;</span></template>
                                          </td>
                                        </tr>
                                      </template>
                                    </tbody>
                                  </table>
                                </div>
                              </div>
                            </template>
                          </div>
                        </div>
                      </template>
                    </div>
                  </div>
                </div>

                <template x-if="filteredDossierArticles().length === 0">
                  <div class="py-12 text-center text-slate-500 dark:text-slate-400 font-mono tabular-nums text-xs bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl">
                    <span>No articles matched your search or filters.</span>
                    <button type="button" @click="clearDossierFilters()" class="ml-2 text-slate-900 dark:text-slate-100 underline font-bold cursor-pointer">Reset filters</button>
                  </div>
                </template>

                <template x-if="totalDossierArticlesPages() > 1">
                  <div class="flex items-center justify-between border-t border-slate-200 dark:border-slate-800 pt-3 px-1 text-xs font-mono tabular-nums">
                    <span class="text-slate-500 dark:text-slate-400">
                      Showing <span class="font-bold text-slate-800 dark:text-slate-200" x-text="((dossierArticlesPage - 1) * dossierArticlesPerPage) + 1"></span> - <span class="font-bold text-slate-800 dark:text-slate-200" x-text="Math.min(dossierArticlesPage * dossierArticlesPerPage, filteredDossierArticles().length)"></span> of <span class="font-bold text-slate-800 dark:text-slate-200" x-text="filteredDossierArticles().length"></span> articles
                    </span>
                    <div class="flex items-center gap-1.5">
                      <button type="button" @click="prevDossierArticlesPage()" :disabled="dossierArticlesPage <= 1"
                              class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 disabled:opacity-40 disabled:cursor-not-allowed hover:bg-slate-50 dark:hover:bg-slate-800 transition cursor-pointer">
                        Prev
                      </button>
                      <span class="px-2 py-1 text-slate-600 dark:text-slate-400">
                        Page <span class="font-bold text-slate-900 dark:text-slate-100" x-text="dossierArticlesPage"></span> / <span x-text="totalDossierArticlesPages()"></span>
                      </span>
                      <button type="button" @click="nextDossierArticlesPage()" :disabled="dossierArticlesPage >= totalDossierArticlesPages()"
                              class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 disabled:opacity-40 disabled:cursor-not-allowed hover:bg-slate-50 dark:hover:bg-slate-800 transition cursor-pointer">
                        Next
                      </button>
                    </div>
                  </div>
                </template>
              </div>`;
}
