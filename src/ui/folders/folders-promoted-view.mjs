/**
 * Campaign Promoted Ads View (/campaigns/:folderId/promoted-ads)
 * High-density Calm Slate Bento archive for Page-1 Promoted / Sponsored ads
 * bound to `GET /api/folders/:id/promoted-ads`.
 */
export function getFoldersPromotedViewHtml() {
  return `      <!-- CAMPAIGN PROMOTED ADS ARCHIVE (/campaigns/:folderId/promoted-ads) -->
      <div x-show="currentRoom === 'promoted'" class="flex flex-col gap-5" x-cloak>

        <!-- Promoted Ads Header & Filters -->
        <section class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 shadow-xs space-y-4">
          <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <div class="flex items-center gap-2.5 flex-wrap">
                <h2 class="text-base font-bold text-slate-900 dark:text-slate-100 tracking-tight">Promoted Ads Archive</h2>
                <span class="px-2 py-0.5 rounded-md text-[11px] font-mono tabular-nums font-semibold bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900"
                      x-text="formatNumber(promotedAdsTotal ?? activeFolder?.promoted_ads_count ?? 0) + ' captured'"></span>
                <span class="px-2 py-0.5 rounded-md text-[11px] font-mono tabular-nums bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800"
                      x-text="formatNumber(promotedAdsActiveCount ?? 0) + ' active latest'"></span>
                <span class="px-2 py-0.5 rounded-md text-[11px] font-mono tabular-nums bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700"
                      x-text="formatNumber(promotedAdsUniqueAdvertisers) + ' advertisers'"></span>
                <span class="px-2 py-0.5 rounded-md text-[11px] font-mono tabular-nums bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700"
                      x-text="formatNumber(promotedAdsKeywordsWithAds) + ' keywords'"></span>
              </div>
              <p class="text-xs text-slate-500 dark:text-slate-400 mt-1">Sponsored creatives captured on Page-1 Auth and Guest SERP passes, isolated from organic rank math.</p>
            </div>

            <div class="flex items-center gap-2 shrink-0">
              <label for="promoted-filter-active" class="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-xs font-medium text-slate-700 dark:text-slate-300 cursor-pointer">
                <input id="promoted-filter-active" type="checkbox" x-model="promotedAdsFilter.activeOnly" @change="loadPromotedAds(true)" class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-400 cursor-pointer">
                <span>Active Latest Only</span>
              </label>
              <button type="button" @click="loadPromotedAds(true)" :disabled="promotedAdsLoading" class="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-white hover:bg-slate-50 dark:bg-slate-950 dark:hover:bg-slate-800 text-xs font-medium text-slate-700 dark:text-slate-300 inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400">
                <i data-lucide="refresh-cw" class="w-3.5 h-3.5" :class="promotedAdsLoading ? 'animate-spin' : ''"></i>
                <span x-text="promotedAdsLoading ? 'Loading...' : 'Refresh'"></span>
              </button>
            </div>
          </div>

          <!-- Filter Bar -->
          <div class="pt-3 border-t border-slate-200 dark:border-slate-800 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
            <div>
              <label for="promoted-filter-search" class="text-[10px] font-mono uppercase text-slate-500 dark:text-slate-400 block mb-1">Search</label>
              <input id="promoted-filter-search" type="search" x-model="promotedAdsFilter.q" placeholder="Ad title, advertiser, domain, keyword..." class="w-full px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:border-slate-400">
            </div>

            <div>
              <label for="promoted-filter-domain" class="text-[10px] font-mono uppercase text-slate-500 dark:text-slate-400 block mb-1">Advertiser Domain</label>
              <select id="promoted-filter-domain" x-model="promotedAdsFilter.domain" class="w-full px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs font-mono text-slate-800 dark:text-slate-200 cursor-pointer">
                <option value="all">All Domains</option>
                <template x-for="dom in getPromotedDomainOptions()" :key="dom">
                  <option :value="dom" x-text="dom"></option>
                </template>
              </select>
            </div>

            <div>
              <label for="promoted-filter-keyword" class="text-[10px] font-mono uppercase text-slate-500 dark:text-slate-400 block mb-1">Matched Keyword</label>
              <select id="promoted-filter-keyword" x-model="promotedAdsFilter.keyword" class="w-full px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs text-slate-800 dark:text-slate-200 cursor-pointer">
                <option value="all">All Keywords</option>
                <template x-for="kw in getPromotedKeywordOptions()" :key="kw">
                  <option :value="String(kw || '').toLowerCase()" x-text="decodeText(kw)"></option>
                </template>
              </select>
            </div>

            <div>
              <label for="promoted-filter-sort" class="text-[10px] font-mono uppercase text-slate-500 dark:text-slate-400 block mb-1">Sort</label>
              <select id="promoted-filter-sort" x-model="promotedAdsFilter.sort" class="w-full px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs font-mono text-slate-800 dark:text-slate-200 cursor-pointer">
                <option value="seen_desc">Most Seen Days</option>
                <option value="slot_asc">Best SERP Slot</option>
                <option value="recent_desc">Most Recently Seen</option>
              </select>
            </div>
          </div>
        </section>

        <!-- Promoted Ads Table -->
        <section class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl overflow-hidden shadow-xs">
          <div class="overflow-x-auto">
            <table class="w-full text-left text-xs font-mono tabular-nums">
              <thead class="bg-slate-50 dark:bg-slate-950 border-b border-slate-200 dark:border-slate-800 text-[10px] uppercase tracking-wider text-slate-500 dark:text-slate-400">
                <tr>
                  <th class="p-3">Creative &amp; Ad</th>
                  <th class="p-3">Matched Keyword</th>
                  <th class="p-3">Advertiser &amp; Domain</th>
                  <th class="p-3">SERP Slots</th>
                  <th class="p-3 text-right">Dossier Telemetry</th>
                  <th class="p-3 text-right">Days Seen</th>
                  <th class="p-3 text-right">First / Last Seen</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-200 dark:divide-slate-800 text-slate-700 dark:text-slate-300">
                <template x-for="ad in getFilteredPromotedAds()" :key="ad.keyword_id + ':' + ad.ad_identity_key">
                  <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors">
                    <td class="p-3 font-sans">
                      <div class="flex items-center gap-3">
                        <a :href="getPromotedHref(ad)"
                           :target="isPromotedDossier(ad) ? null : '_blank'"
                           :rel="isPromotedDossier(ad) ? null : 'noopener noreferrer'"
                           :aria-label="decodeText(ad.title || ad.advertiser_name || 'Sponsored creative')"
                           class="w-10 h-14 rounded-lg overflow-hidden bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 shrink-0 block">
                          <template x-if="safeImg(ad.image_url)">
                            <img :src="safeImg(ad.image_url)" alt="" class="w-full h-full object-cover" loading="lazy" onerror="if(window.handlePinImgError){window.handlePinImgError(this)}else{this.onerror=null}">
                          </template>
                        </a>
                        <div class="min-w-0 max-w-xs space-y-1">
                          <template x-if="isPromotedDossier(ad)">
                            <a :href="getPromotedHref(ad)" class="font-semibold text-slate-900 dark:text-slate-100 hover:underline truncate block" x-text="decodeText(ad.title || ad.advertiser_name || ('Sponsored Ad #' + ad.pin_id))"></a>
                          </template>
                          <template x-if="!isPromotedDossier(ad)">
                            <div class="font-semibold text-slate-900 dark:text-slate-100 truncate" x-text="decodeText(ad.title || ad.advertiser_name || ('Sponsored Ad ' + ad.ad_identity_key))"></div>
                          </template>
                          <div class="flex items-center gap-1.5 flex-wrap font-mono tabular-nums text-[10px] text-slate-500 dark:text-slate-400">
                            <span x-text="ad.pin_id ? ('#' + ad.pin_id) : ad.ad_identity_key"></span>
                            <span class="px-1.5 py-0.25 rounded bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400" x-text="ad.ad_match_reason || 'promoted'"></span>
                            <template x-if="isPromotedDossier(ad)">
                              <a :href="getPromotedHref(ad)" class="px-1.5 py-0.25 rounded bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold hover:opacity-80 inline-flex items-center gap-0.5">
                                <span>Dossier</span>
                                <i data-lucide="arrow-up-right" class="w-2.5 h-2.5" aria-hidden="true"></i>
                              </a>
                            </template>
                            <template x-if="!isPromotedDossier(ad) && getPromotedHref(ad) !== '#'">
                              <a :href="getPromotedHref(ad)" target="_blank" rel="noopener noreferrer" class="text-sky-700 dark:text-sky-400 hover:underline inline-flex items-center gap-0.5">
                                <span>External</span>
                                <i data-lucide="external-link" class="w-2.5 h-2.5" aria-hidden="true"></i>
                              </a>
                            </template>
                          </div>
                        </div>
                      </div>
                    </td>
                    <td class="p-3 font-sans">
                      <a :href="ad.keyword ? ('/keywords/' + encodeURIComponent(ad.keyword)) : '/keywords'" class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200 hover:underline text-[11px] font-medium max-w-[180px] truncate" x-text="decodeText(ad.keyword || ('Keyword #' + ad.keyword_id))"></a>
                    </td>
                    <td class="p-3 font-sans">
                      <div class="flex flex-col gap-0.5 max-w-[190px]">
                        <span class="font-medium text-slate-900 dark:text-slate-100 truncate" x-text="decodeText(ad.advertiser_name || (ad.promoter_username ? '@' + ad.promoter_username : 'Unknown Advertiser'))"></span>
                        <div class="flex items-center gap-1.5 font-mono text-[11px] text-slate-500 dark:text-slate-400 truncate">
                          <span class="truncate" x-text="ad.clean_domain || ad.domain || '—'"></span>
                          <template x-if="ad.destination_url && safeUrl(ad.destination_url) !== '#'">
                            <a :href="safeUrl(ad.destination_url)" target="_blank" rel="noopener noreferrer" aria-label="Open advertiser destination URL" class="text-sky-700 dark:text-sky-400 hover:underline shrink-0 inline-flex items-center">
                              <i data-lucide="external-link" class="w-3 h-3" aria-hidden="true"></i>
                            </a>
                          </template>
                        </div>
                      </div>
                    </td>
                    <td class="p-3">
                      <div class="flex items-center gap-1 flex-wrap">
                        <span class="px-1.5 py-0.5 rounded text-[10px] font-semibold border"
                              :class="ad.is_active_latest ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-400 dark:border-emerald-800' : 'bg-slate-100 text-slate-600 border-slate-200 dark:bg-slate-800 dark:text-slate-400 dark:border-slate-700'"
                              x-text="ad.is_active_latest ? 'Active' : 'Past'"></span>
                        <template x-if="ad.last_auth_slot != null">
                          <span class="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-[10px] text-slate-700 dark:text-slate-300" x-text="'Auth #' + ad.last_auth_slot"></span>
                        </template>
                        <template x-if="ad.last_guest_slot != null">
                          <span class="px-1.5 py-0.5 rounded bg-sky-50 dark:bg-sky-950/60 border border-sky-200 dark:border-sky-800 text-[10px] text-sky-700 dark:text-sky-400" x-text="'Guest #' + ad.last_guest_slot"></span>
                        </template>
                      </div>
                    </td>
                    <td class="p-3 text-right whitespace-nowrap">
                      <template x-if="isPromotedDossier(ad)">
                        <div class="flex flex-col items-end gap-0.5">
                          <span class="inline-flex px-1.5 py-0.25 rounded text-[10px] font-semibold"
                                :class="campTaxVelCls(ad.daily_save_velocity)"
                                x-text="formatVelocityPill(ad.daily_save_velocity)"></span>
                          <div class="text-[10px] text-slate-500 dark:text-slate-400">
                            <span class="text-slate-900 dark:text-slate-100 font-semibold" x-text="(ad.save_count == null ? '—' : formatNumber(ad.save_count)) + 's'"></span>
                            <span>&middot;</span>
                            <span x-text="(ad.repin_count == null ? '—' : formatNumber(ad.repin_count)) + 'r'"></span>
                          </div>
                        </div>
                      </template>
                      <template x-if="!isPromotedDossier(ad)">
                        <span class="text-[11px] text-slate-400 dark:text-slate-500">&mdash;</span>
                      </template>
                    </td>
                    <td class="p-3 text-right font-semibold text-slate-900 dark:text-slate-100" x-text="formatNumber(ad.ad_seen_count || 1) + 'd'"></td>
                    <td class="p-3 text-right text-[11px] text-slate-500 dark:text-slate-400">
                      <span x-text="formatPromotedDate(ad.first_seen_at) + ' / ' + formatPromotedDate(ad.last_seen_at)"></span>
                    </td>
                  </tr>
                </template>

                <tr x-show="promotedAdsLoading">
                  <td colspan="7" class="p-10 text-center text-slate-500 dark:text-slate-400 font-sans">
                    <div class="flex items-center justify-center gap-2">
                      <i data-lucide="loader-2" class="w-4 h-4 animate-spin text-slate-500 dark:text-slate-400"></i>
                      <span>Loading promoted ads...</span>
                    </div>
                  </td>
                </tr>

                <tr x-show="!promotedAdsLoading && getFilteredPromotedAds().length === 0">
                  <td colspan="7" class="p-10 text-center text-slate-500 dark:text-slate-400 font-sans">
                    <div class="space-y-2">
                      <p class="font-medium text-slate-700 dark:text-slate-300" x-text="promotedAds.length ? 'No promoted ads match the current filters' : 'No promoted ads captured for this campaign yet'"></p>
                      <button type="button" x-show="promotedAds.length > 0 || promotedAdsFilter.activeOnly" @click="resetPromotedFilters()" class="px-3 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 text-xs font-medium cursor-pointer">
                        Reset Filters
                      </button>
                    </div>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

      </div>`;
}
