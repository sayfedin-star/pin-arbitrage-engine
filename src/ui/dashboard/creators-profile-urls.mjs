/**
 * Account Studio — Tab 3: Conditional Website Links (`externalUrlsCount > 0`)
 * Bound to `GET /api/creators/top-urls` and inline pin preview `GET /api/creators/top-urls/pins`.
 */
export function renderCreatorsProfileUrls() {
  return `          <!-- TAB 3: CONDITIONAL WEBSITE LINKS -->
          <div id="creator-panel-top_urls" role="tabpanel" aria-labelledby="creator-tab-top_urls" x-show="activeCreatorTab === 'top_urls' && externalUrlsCount > 0" class="space-y-4">

            <!-- Toolbar -->
            <div class="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
              <div>
                <h2 class="text-sm font-semibold text-slate-900 dark:text-slate-100">Website Links Intelligence</h2>
                <p class="text-xs text-slate-500 dark:text-slate-400">Aggregated external article performance, ranked keywords, and inline driving pins.</p>
              </div>

              <div class="flex flex-wrap items-center gap-2">
                <div class="relative">
                  <i data-lucide="search" class="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" aria-hidden="true"></i>
                  <input type="text" x-model="creatorTopUrlSearch"
                         @keyup.enter="creatorTopUrlsPage = 1; fetchCreatorTopUrls()"
                         aria-label="Search destination URLs"
                         placeholder="Search article slug or domain..."
                         class="h-9 w-52 sm:w-60 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 pl-8 pr-3 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-500" />
                </div>

                <select x-model="creatorTopUrlSort" @change="creatorTopUrlsPage = 1; fetchCreatorTopUrls()" aria-label="Sort website links"
                        class="h-9 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 px-3 text-xs font-semibold text-slate-700 dark:text-slate-300 cursor-pointer">
                  <option value="saves_desc">Highest Saves</option>
                  <option value="pins_desc">Most Pins</option>
                  <option value="repins_desc">Highest Repins</option>
                  <option value="newest">Most Recent Pin</option>
                </select>

                <button type="button" @click="fetchCreatorTopUrls()"
                        class="inline-flex h-9 items-center gap-1.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 px-3 text-xs font-semibold text-slate-700 dark:text-slate-300 transition cursor-pointer">
                  <i data-lucide="refresh-cw" class="w-3.5 h-3.5" :class="isLoadingTopUrls ? 'animate-spin' : ''" aria-hidden="true"></i>
                  <span>Refresh</span>
                </button>
              </div>
            </div>

            <!-- URLs Table -->
            <div class="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
              <div x-show="isLoadingTopUrls" class="py-12 text-center text-xs text-slate-500 dark:text-slate-400 font-mono">Loading website links...</div>

              <div x-show="!isLoadingTopUrls && activeCreatorTopUrls.length > 0" class="overflow-x-auto">
                <table class="w-full text-left text-xs">
                  <thead class="bg-slate-50 dark:bg-slate-950/60 border-b border-slate-200 dark:border-slate-800 text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                    <tr>
                      <th class="py-3 px-4">URL / Article</th>
                      <th class="py-3 px-3 text-right">Pins</th>
                      <th class="py-3 px-3 text-right">Total Saves</th>
                      <th class="py-3 px-3 text-right">Total Repins</th>
                      <th class="py-3 px-3 text-right">24h Velocity</th>
                      <th class="py-3 px-3">Ranked Keywords</th>
                      <th class="py-3 px-3 text-right">Pin Age Span</th>
                      <th class="py-3 px-4 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-slate-100 dark:divide-slate-800/80 font-mono tabular-nums">
                    <template x-for="item in activeCreatorTopUrls" :key="(item.domain || '') + ':' + item.clean_slug">
                      <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition">
                        <!-- URL / Article + Domain Link -->
                        <td class="py-3 px-4 font-sans max-w-sm">
                          <div class="flex items-start gap-2">
                            <button type="button" @click="toggleUrlPinsPreview(item)"
                                    :aria-label="'Preview pins for ' + item.clean_slug"
                                    class="mt-0.5 p-1 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-800 transition cursor-pointer shrink-0">
                              <i data-lucide="chevron-right" class="w-3 h-3 transition-transform" :class="expandedUrlSlug === item.clean_slug ? 'rotate-90' : ''" aria-hidden="true"></i>
                            </button>
                            <div class="min-w-0">
                              <button type="button" @click="toggleUrlPinsPreview(item)"
                                      class="font-semibold text-slate-900 dark:text-slate-100 hover:underline truncate max-w-[260px] block text-left cursor-pointer"
                                      :title="item.sample_url || item.clean_slug"
                                      x-text="item.clean_slug"></button>
                              <div class="flex items-center gap-2 mt-0.5 text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                                <template x-if="item.domain && (item.has_domain_dossier === true || item.is_domain_watchlisted || isDomainWatchlisted(item.domain))">
                                  <a :href="'/domains/' + encodeURIComponent(item.domain)" class="hover:text-slate-900 dark:hover:text-slate-100 hover:underline" x-text="item.domain"></a>
                                </template>
                                <template x-if="item.domain && !(item.has_domain_dossier === true || item.is_domain_watchlisted || isDomainWatchlisted(item.domain))">
                                  <a :href="safeUrl('https://' + item.domain)" target="_blank" rel="noopener noreferrer" class="hover:text-slate-900 dark:hover:text-slate-100 hover:underline" x-text="item.domain"></a>
                                </template>
                                <template x-if="item.sample_url">
                                  <a :href="safeUrl(item.sample_url)" target="_blank" rel="noopener noreferrer" aria-label="Open article URL" class="hover:text-slate-900 dark:hover:text-slate-100 inline-flex items-center">
                                    <i data-lucide="external-link" class="w-3 h-3" aria-hidden="true"></i>
                                  </a>
                                </template>
                              </div>
                            </div>
                          </div>
                        </td>

                        <td class="py-3 px-3 text-right font-semibold text-slate-900 dark:text-slate-100" x-text="formatNumber(item.pin_count)"></td>
                        <td class="py-3 px-3 text-right font-semibold text-slate-900 dark:text-slate-100" x-text="formatNumber(item.total_saves)"></td>
                        <td class="py-3 px-3 text-right text-slate-700 dark:text-slate-300" x-text="formatNumber(item.total_repins)"></td>

                        <td class="py-3 px-3 text-right">
                          <template x-if="Number(item.velocity_24h || 0) > 0">
                            <span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400"
                                  x-text="formatVelocity(item.velocity_24h)"></span>
                          </template>
                          <template x-if="!(Number(item.velocity_24h || 0) > 0)">
                            <span class="text-slate-500 dark:text-slate-400" x-text="formatVelocity(item.velocity_24h)"></span>
                          </template>
                        </td>

                        <!-- Ranked Keywords -->
                        <td class="py-3 px-3 font-sans">
                          <template x-if="Array.isArray(item.ranked_keywords) && item.ranked_keywords.length > 0">
                            <div class="flex flex-wrap gap-1 max-w-[220px]">
                              <template x-for="kw in item.ranked_keywords.slice(0, 3)" :key="kw.keyword">
                                <a :href="getKeywordHref(kw)"
                                   class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-[10px] text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700 hover:underline transition">
                                  <span class="truncate max-w-[110px]" x-text="decodeText(kw.keyword)"></span>
                                  <span class="font-mono tabular-nums text-slate-500 dark:text-slate-400" x-text="'#' + kw.rank_position"></span>
                                </a>
                              </template>
                            </div>
                          </template>
                          <template x-if="!Array.isArray(item.ranked_keywords) || item.ranked_keywords.length === 0">
                            <span class="text-slate-400 font-mono">—</span>
                          </template>
                        </td>

                        <!-- Pin Age Span -->
                        <td class="py-3 px-3 text-right text-slate-600 dark:text-slate-300"
                            x-text="formatAgeDays(item.age_span_days)"></td>

                        <!-- Actions: + Watchlist Domain + /domains/:domain -->
                        <td class="py-3 px-4 text-right font-sans">
                          <div class="inline-flex items-center justify-end gap-1.5">
                            <button type="button" x-show="item.domain" @click="toggleDomainWatchlist(item)"
                                    class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-semibold transition cursor-pointer whitespace-nowrap"
                                    :class="(item.is_domain_watchlisted || isDomainWatchlisted(item.domain))
                                      ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                                      : 'border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'">
                              <span x-show="item.is_domain_watchlisted || isDomainWatchlisted(item.domain)" class="inline-flex items-center gap-1">
                                <i data-lucide="check" class="w-3 h-3" aria-hidden="true"></i>
                                <span>Watchlisted</span>
                              </span>
                              <span x-show="!(item.is_domain_watchlisted || isDomainWatchlisted(item.domain))" class="inline-flex items-center gap-1">
                                <i data-lucide="plus" class="w-3 h-3" aria-hidden="true"></i>
                                <span>Watchlist Domain</span>
                              </span>
                            </button>
                            <template x-if="item.domain && (item.has_domain_dossier === true || item.is_domain_watchlisted || isDomainWatchlisted(item.domain))">
                              <a :href="'/domains/' + encodeURIComponent(item.domain || '')"
                                 class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-[11px] font-semibold text-slate-700 dark:text-slate-300 transition whitespace-nowrap inline-flex items-center gap-1">
                                <span>Domain</span>
                                <i data-lucide="arrow-right" class="w-3 h-3" aria-hidden="true"></i>
                              </a>
                            </template>
                            <template x-if="item.domain && !(item.has_domain_dossier === true || item.is_domain_watchlisted || isDomainWatchlisted(item.domain))">
                              <a :href="safeUrl('https://' + item.domain)"
                                 target="_blank" rel="noopener noreferrer"
                                 class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-[11px] font-semibold text-slate-700 dark:text-slate-300 transition whitespace-nowrap inline-flex items-center gap-1">
                                <span>Visit</span>
                                <i data-lucide="arrow-up-right" class="w-3 h-3" aria-hidden="true"></i>
                              </a>
                            </template>
                          </div>
                        </td>
                      </tr>
                    </template>
                  </tbody>
                </table>
              </div>

              <!-- Inline Pin Preview Drawer Panel (GET /api/creators/top-urls/pins) -->
              <template x-if="expandedUrlSlug">
                <div class="border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/70 p-4 space-y-3">
                  <div class="flex items-center justify-between gap-2">
                    <div class="text-xs font-semibold text-slate-900 dark:text-slate-100 font-mono truncate"
                         x-text="'Driving Pins for ' + expandedUrlSlug + ' (' + expandedUrlPins.length + ')'"></div>
                    <button type="button" @click="expandedUrlSlug = ''; expandedUrlPins = []"
                            class="text-xs font-semibold text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer">
                      Close Preview
                    </button>
                  </div>

                  <div x-show="isLoadingUrlPins" class="py-6 text-center text-xs text-slate-500 font-mono">Loading driving pins...</div>

                  <div x-show="!isLoadingUrlPins && expandedUrlPins.length === 0" class="py-4 text-xs text-slate-500">
                    No pins returned for this destination URL.
                  </div>

                  <div x-show="!isLoadingUrlPins && expandedUrlPins.length > 0" class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                    <template x-for="up in expandedUrlPins" :key="up.pin_id">
                      <a :href="getPinActionHref(up)"
                         :target="hasPinDossier(up) ? null : '_blank'"
                         :rel="hasPinDossier(up) ? null : 'noopener noreferrer'"
                         @click="onPinDossierLinkClick($event, up)"
                         class="flex items-center gap-3 p-2.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:border-slate-400 dark:hover:border-slate-600 transition">
                        <template x-if="safeImg(up.image_url)">
                          <img :src="safeImg(up.image_url)" alt="" loading="lazy" class="w-11 h-14 rounded-lg object-cover border border-slate-200 dark:border-slate-800 shrink-0" onerror="if(window.handlePinImgError){window.handlePinImgError(this)}else{this.onerror=null}" />
                        </template>
                        <div class="min-w-0 flex-1 space-y-1">
                          <div class="text-xs font-semibold text-slate-900 dark:text-slate-100 line-clamp-2" x-text="decodeText(up.title || ('Pin #' + up.pin_id))"></div>
                          <div class="flex items-center gap-2 text-[10px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                            <span x-text="formatNumber(up.save_count) + ' saves'"></span>
                            <span>·</span>
                            <span x-text="formatNumber(up.repin_count) + ' repins'"></span>
                            <template x-if="Number(up.velocity_24h || 0) > 0">
                              <span class="px-1 rounded bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400 font-semibold" x-text="formatVelocity(up.velocity_24h)"></span>
                            </template>
                          </div>
                        </div>
                      </a>
                    </template>
                  </div>
                </div>
              </template>

              <!-- Empty State -->
              <template x-if="!isLoadingTopUrls && activeCreatorTopUrls.length === 0">
                <div class="py-12 text-center text-slate-500 dark:text-slate-400 text-xs">
                  No website links match your current search.
                </div>
              </template>

              <!-- Pagination -->
              <div x-show="creatorTopUrlsTotal > 0"
                   class="flex items-center justify-between p-4 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 text-xs text-slate-500 dark:text-slate-400">
                <span class="font-mono tabular-nums" x-text="'Showing ' + activeCreatorTopUrls.length + ' of ' + formatNumber(creatorTopUrlsTotal) + ' URLs'"></span>
                <div class="flex items-center gap-2">
                  <button type="button" @click="if (creatorTopUrlsPage > 1) { creatorTopUrlsPage--; fetchCreatorTopUrls(); }" :disabled="creatorTopUrlsPage <= 1"
                          class="px-3 py-1 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 font-semibold disabled:opacity-40 cursor-pointer">Previous</button>
                  <span class="font-mono tabular-nums text-slate-700 dark:text-slate-300" x-text="creatorTopUrlsPage + ' / ' + Math.max(1, creatorTopUrlsTotalPages)"></span>
                  <button type="button" @click="if (creatorTopUrlsPage < creatorTopUrlsTotalPages) { creatorTopUrlsPage++; fetchCreatorTopUrls(); }" :disabled="creatorTopUrlsPage >= creatorTopUrlsTotalPages"
                          class="px-3 py-1 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 font-semibold disabled:opacity-40 cursor-pointer">Next</button>
                </div>
              </div>
            </div>
          </div>`;
}
