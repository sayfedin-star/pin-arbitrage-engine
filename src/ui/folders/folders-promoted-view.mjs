/**
 * Campaign Room: Promoted Ads Archive View (`src/ui/folders/folders-promoted-view.mjs`)
 * Consumes server-paginated `GROUP BY creative_key` payload (`GET /api/folders/:id/promoted-ads`).
 */
import { renderStudioTh } from '../shared/ssr-primitives.mjs';
import { renderIcon } from '../shared/pae-icon.mjs';

export function getFoldersPromotedViewHtml() {
  const flbl = 'text-[10px] font-mono uppercase pae-muted block mb-1';
  const finp = 'pae-input w-full px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-950';
  return `      <!-- CAMPAIGN PROMOTED ADS ARCHIVE (/campaigns/:folderId/promoted-ads) -->
      <div x-show="currentRoom === 'promoted'" class="flex flex-col gap-5" x-cloak>

        <!-- Promoted Ads Header & Filters -->
        <section class="pae-card p-5 space-y-4">
          <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <div class="flex items-center gap-2.5 flex-wrap">
                <h2 class="text-base font-bold pae-text tracking-tight">Promoted Ads Archive</h2>
                <span class="px-2 py-0.5 rounded-md text-[11px] pae-num font-semibold bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900" x-text="formatNumber(promotedAdsTotal ?? activeFolder?.header_counts?.promoted_ads_count ?? activeFolder?.promoted_ads_count ?? 0) + ' captured'"></span>
                <span class="px-2 py-0.5 rounded-md text-[11px] pae-num bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800" x-text="formatNumber(promotedAdsActiveCount ?? 0) + ' active latest'"></span>
                <span class="pae-badge px-2 text-[11px] pae-num" x-text="formatNumber(promotedAdsUniqueAdvertisers) + ' advertisers'"></span>
                <span class="pae-badge px-2 text-[11px] pae-num" x-text="formatNumber(promotedAdsKeywordsWithAds) + ' keywords'"></span>
              </div>
              <p class="text-xs pae-muted mt-1">Sponsored creatives deduplicated by creative key across Page-1 Auth and Guest SERP passes, isolated from organic rank math.</p>
            </div>
            <div class="flex items-center gap-2 shrink-0">
              <label for="promoted-filter-active" class="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg border pae-border bg-slate-50 dark:bg-slate-950 text-xs font-medium text-slate-700 dark:text-slate-300 cursor-pointer">
                <input id="promoted-filter-active" type="checkbox" x-model="promotedAdsFilter.activeOnly" @change="onPromotedFilterChange()" class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-400 cursor-pointer">
                <span>Active Latest Only</span>
              </label>
              <button type="button" @click="loadPromotedAds(true)" :disabled="promotedAdsLoading" class="pae-btn px-3 py-1.5 rounded-lg disabled:opacity-50">
                ${renderIcon('refresh-cw', 'w-3.5 h-3.5', `:class="promotedAdsLoading ? 'animate-spin' : ''"`)}
                <span x-text="promotedAdsLoading ? 'Loading...' : 'Refresh'"></span>
              </button>
            </div>
          </div>

          <div class="pt-3 border-t pae-border grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
            <div>
              <label for="promoted-filter-search" class="${flbl}">Search</label>
              <input id="promoted-filter-search" type="search" x-model="promotedAdsFilter.q" @input.debounce.250ms="onPromotedFilterChange()" placeholder="Ad title, advertiser, domain, keyword..." class="${finp}">
            </div>
            <div>
              <label for="promoted-filter-domain" class="${flbl}">Advertiser Domain</label>
              <select id="promoted-filter-domain" x-model="promotedAdsFilter.domain" @change="onPromotedFilterChange()" class="${finp} font-mono cursor-pointer">
                <option value="all">All Domains</option>
                <template x-for="dom in getPromotedDomainOptions()" :key="dom"><option :value="dom" x-text="dom"></option></template>
              </select>
            </div>
            <div>
              <label for="promoted-filter-keyword" class="${flbl}">Matched Keyword</label>
              <select id="promoted-filter-keyword" x-model="promotedAdsFilter.keyword" @change="onPromotedFilterChange()" class="${finp} cursor-pointer">
                <option value="all">All Keywords</option>
                <template x-for="kw in getPromotedKeywordOptions()" :key="kw"><option :value="String(kw || '').toLowerCase()" x-text="decodeText(kw)"></option></template>
              </select>
            </div>
            <div>
              <label for="promoted-filter-sort" class="${flbl}">Sort</label>
              <select id="promoted-filter-sort" x-model="promotedAdsFilter.sort" @change="onPromotedFilterChange()" class="${finp} font-mono cursor-pointer">
                <option value="seen_desc">Most Seen Days</option>
                <option value="slot_asc">Best SERP Slot</option>
                <option value="recent_desc">Most Recently Seen</option>
              </select>
            </div>
          </div>
        </section>

        <!-- Promoted Ads Table -->
        <section class="pae-card overflow-hidden">
          <div class="overflow-x-auto">
            <table class="w-full text-left text-xs pae-num">
              <thead class="bg-slate-50 dark:bg-slate-950 border-b pae-border">
                <tr>
                  ${renderStudioTh({ label: 'Creative &amp; Ad', className: 'p-3' })}
                  ${renderStudioTh({ label: 'Matched Keywords', className: 'p-3' })}
                  ${renderStudioTh({ label: 'Advertiser &amp; Domain', className: 'p-3' })}
                  ${renderStudioTh({ label: 'SERP Slots', className: 'p-3' })}
                  ${renderStudioTh({ label: 'Dossier Telemetry', align: 'right', className: 'p-3' })}
                  ${renderStudioTh({ label: 'Days Seen', align: 'right', className: 'p-3' })}
                  ${renderStudioTh({ label: 'First / Last Seen', align: 'right', className: 'p-3' })}
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-200 dark:divide-slate-800 text-slate-700 dark:text-slate-300">
                <template x-for="ad in getFilteredPromotedAds()" :key="ad.creative_key || ad.ad_identity_key">
                  <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors">
                    <td class="p-3 font-sans">
                      <div class="flex items-center gap-3">
                        <template x-if="getPromotedHref(ad) !== '#'">
                          <a :href="getPromotedHref(ad)" :target="isPromotedDossier(ad) ? null : '_blank'" :rel="isPromotedDossier(ad) ? null : 'noopener noreferrer'" :aria-label="decodeText(ad.title || ad.advertiser_name || 'Sponsored creative')" class="w-10 h-14 rounded-lg overflow-hidden bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 shrink-0 block">
                            <template x-if="safeImg(ad.image_url)">
                              <img :src="safeImg(ad.image_url)" alt="" class="w-full h-full object-cover" loading="lazy" onerror="if(window.handlePinImgError){window.handlePinImgError(this)}else{this.onerror=null}">
                            </template>
                          </a>
                        </template>
                        <template x-if="getPromotedHref(ad) === '#'">
                          <div class="w-10 h-14 rounded-lg overflow-hidden bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 shrink-0">
                            <template x-if="safeImg(ad.image_url)">
                              <img :src="safeImg(ad.image_url)" alt="" class="w-full h-full object-cover" loading="lazy" onerror="if(window.handlePinImgError){window.handlePinImgError(this)}else{this.onerror=null}">
                            </template>
                          </div>
                        </template>
                        <div class="min-w-0 max-w-xs space-y-1">
                          <template x-if="isPromotedDossier(ad)">
                            <a :href="getPromotedHref(ad)" class="font-semibold pae-text hover:underline truncate block" x-text="decodeText(ad.title || ad.advertiser_name || ('Sponsored Ad #' + ad.pin_id))"></a>
                          </template>
                          <template x-if="!isPromotedDossier(ad)">
                            <div class="font-semibold pae-text truncate" x-text="decodeText(ad.title || ad.advertiser_name || ('Sponsored Ad ' + (ad.creative_key || ad.ad_identity_key)))"></div>
                          </template>
                          <div class="flex items-center gap-1.5 flex-wrap pae-num text-[10px] pae-muted">
                            <span x-text="isValidPinId(ad.pin_id) ? ('#' + ad.pin_id) : (ad.image_signature ? ('sig:' + ad.image_signature.slice(0, 8)) : (ad.creative_key || ad.ad_identity_key))"></span>
                            <span class="pae-badge py-0.25 text-[10px]" x-text="ad.ad_match_reason || 'Promoted Ad'"></span>
                            <template x-if="isPromotedDossier(ad)">
                              <a :href="getPromotedHref(ad)" class="px-1.5 py-0.25 rounded bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold hover:opacity-80 inline-flex items-center gap-0.5">
                                <span>Dossier</span>${renderIcon('arrow-up-right', 'w-2.5 h-2.5')}
                              </a>
                            </template>
                            <template x-if="!isPromotedDossier(ad) && getPromotedHref(ad) !== '#'">
                              <a :href="getPromotedHref(ad)" target="_blank" rel="noopener noreferrer" class="text-sky-700 dark:text-sky-400 hover:underline inline-flex items-center gap-0.5">
                                <span>Pinterest</span>${renderIcon('external-link', 'w-2.5 h-2.5')}
                              </a>
                            </template>
                          </div>
                        </div>
                      </div>
                    </td>
                    <td class="p-3 font-sans">
                      <div x-data="{ expanded: false }" class="flex items-center gap-1 flex-wrap max-w-[240px]">
                        <template x-for="kw in (expanded ? getPromotedMatchedKeywords(ad) : getPromotedMatchedKeywords(ad).slice(0, 4))" :key="kw">
                          <a :href="keywordHref(kw)" class="pae-badge px-2 text-[11px] font-medium hover:underline max-w-[180px] truncate" x-text="decodeText(kw)"></a>
                        </template>
                        <template x-if="!expanded && Math.max(getPromotedMatchedKeywords(ad).length, Number(ad.matched_keywords_count || 0)) > 4">
                          <button type="button" @click="expanded = true" class="pae-badge px-2 text-[11px] font-semibold cursor-pointer hover:underline" :title="getPromotedMatchedKeywords(ad).join(', ')" x-text="'+' + (Math.max(getPromotedMatchedKeywords(ad).length, Number(ad.matched_keywords_count || 0)) - 4) + ' more'"></button>
                        </template>
                        <template x-if="expanded && Math.max(getPromotedMatchedKeywords(ad).length, Number(ad.matched_keywords_count || 0)) > getPromotedMatchedKeywords(ad).length">
                          <span class="pae-badge px-2 text-[11px] pae-muted" x-text="'+' + (Math.max(getPromotedMatchedKeywords(ad).length, Number(ad.matched_keywords_count || 0)) - getPromotedMatchedKeywords(ad).length) + ' more'"></span>
                        </template>
                        <template x-if="expanded && Math.max(getPromotedMatchedKeywords(ad).length, Number(ad.matched_keywords_count || 0)) > 4">
                          <button type="button" @click="expanded = false" class="pae-badge px-2 text-[11px] font-semibold cursor-pointer hover:underline">Less</button>
                        </template>
                        <template x-if="getPromotedMatchedKeywords(ad).length === 0">
                          <span class="pae-muted text-[11px]">&mdash;</span>
                        </template>
                      </div>
                    </td>
                    <td class="p-3 font-sans">
                      <div class="flex flex-col gap-0.5 max-w-[190px]">
                        <template x-if="promotedAdAdvertiserHref(ad)">
                          <a :href="promotedAdAdvertiserHref(ad)" :target="isExternalHref(promotedAdAdvertiserHref(ad)) ? '_blank' : null" :rel="isExternalHref(promotedAdAdvertiserHref(ad)) ? 'noopener noreferrer' : null" class="font-medium pae-text hover:underline truncate" x-text="decodeText(ad.advertiser_name || ('@' + cleanHandle(ad.promoter_username)))"></a>
                        </template>
                        <template x-if="!promotedAdAdvertiserHref(ad)">
                          <span class="font-medium pae-text truncate" x-text="decodeText(ad.advertiser_name || 'Unknown Advertiser')"></span>
                        </template>
                        <div class="flex items-center gap-1.5 font-mono text-[11px] pae-muted truncate">
                          <template x-if="promotedAdDomainHref(ad)">
                            <a :href="promotedAdDomainHref(ad)" class="truncate hover:underline" x-text="ad.clean_domain || ad.domain"></a>
                          </template>
                          <template x-if="!promotedAdDomainHref(ad) && (ad.clean_domain || ad.domain) && !isLinklessVacuumDomain(ad.clean_domain || ad.domain)">
                            <span class="truncate" x-text="ad.clean_domain || ad.domain"></span>
                          </template>
                          <template x-if="(ad.clean_domain || ad.domain) && isLinklessVacuumDomain(ad.clean_domain || ad.domain)">
                            <span class="truncate pae-muted">Uploaded by user</span>
                          </template>
                          <template x-if="!(ad.clean_domain || ad.domain)">
                            <span>&mdash;</span>
                          </template>
                          <template x-if="ad.destination_url && safeUrl(ad.destination_url) !== '#'">
                            <a :href="safeUrl(ad.destination_url)" target="_blank" rel="noopener noreferrer" aria-label="Open advertiser destination URL" class="text-sky-700 dark:text-sky-400 hover:underline shrink-0 inline-flex items-center">${renderIcon('external-link', 'w-3 h-3')}</a>
                          </template>
                        </div>
                      </div>
                    </td>
                    <td class="p-3">
                      <div class="flex items-center gap-1 flex-wrap">
                        <span class="px-1.5 py-0.5 rounded text-[10px] font-semibold border" :class="ad.is_active_latest ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-400 dark:border-emerald-800' : 'bg-slate-100 text-slate-600 border-slate-200 dark:bg-slate-800 dark:text-slate-400 dark:border-slate-700'" x-text="ad.is_active_latest ? 'Active' : 'Past'"></span>
                        <template x-if="ad.last_auth_slot != null"><span class="pae-badge text-[10px]" x-text="'Auth #' + ad.last_auth_slot"></span></template>
                        <template x-if="ad.last_guest_slot != null"><span class="px-1.5 py-0.5 rounded bg-sky-50 dark:bg-sky-950/60 border border-sky-200 dark:border-sky-800 text-[10px] text-sky-700 dark:text-sky-400" x-text="'Guest #' + ad.last_guest_slot"></span></template>
                      </div>
                    </td>
                    <td class="p-3 text-right whitespace-nowrap">
                      <template x-if="isPromotedDossier(ad)">
                        <div class="flex flex-col items-end gap-0.5">
                          <span class="inline-flex px-1.5 py-0.25 rounded text-[10px] font-semibold" :class="campTaxVelCls(ad.daily_save_velocity)" x-text="formatVelocityPill(ad.daily_save_velocity)"></span>
                          <div class="text-[10px] pae-muted">
                            <span class="pae-text font-semibold" x-text="(ad.save_count == null ? '—' : formatNumber(ad.save_count)) + 's'"></span>
                            <span>&middot;</span>
                            <span x-text="(ad.repin_count == null ? '—' : formatNumber(ad.repin_count)) + 'r'"></span>
                          </div>
                        </div>
                      </template>
                      <template x-if="!isPromotedDossier(ad)"><span class="text-[11px] text-slate-400 dark:text-slate-500">&mdash;</span></template>
                    </td>
                    <td class="p-3 text-right font-semibold pae-text" x-text="formatNumber(ad.ad_seen_count || 1) + 'd'"></td>
                    <td class="p-3 text-right text-[11px] pae-muted"><span x-text="formatPromotedDate(ad.first_seen_at) + ' / ' + formatPromotedDate(ad.last_seen_at)"></span></td>
                  </tr>
                </template>
                <tr x-show="promotedAdsLoading">
                  <td colspan="7" class="p-10 text-center pae-muted font-sans"><div class="flex items-center justify-center gap-2">${renderIcon('loader-2', 'w-4 h-4 animate-spin pae-muted')}<span>Loading promoted ads...</span></div></td>
                </tr>
                <tr x-show="!promotedAdsLoading && getFilteredPromotedAds().length === 0">
                  <td colspan="7" class="p-10 text-center pae-muted font-sans">
                    <div class="space-y-2">
                      <p class="font-medium text-slate-700 dark:text-slate-300" x-text="(promotedAds.length || hasActivePromotedFilters()) ? 'No promoted ads match the current filters' : 'No promoted ads captured for this campaign yet'"></p>
                      <button type="button" x-show="promotedAds.length > 0 || hasActivePromotedFilters()" @click="resetPromotedFilters()" class="pae-btn px-3 py-1 rounded-lg">Reset Filters</button>
                    </div>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <div class="flex items-center justify-between p-3 border-t pae-border bg-slate-50 dark:bg-slate-950 text-xs pae-num" x-show="(promotedAdsPagination?.total_items || getFilteredPromotedAds().length) > 0">
            <div class="flex items-center gap-2.5">
              <span class="pae-muted hidden sm:inline" x-text="'Showing ' + ((promotedAdsPagination?.total_items || getFilteredPromotedAds().length) ? ((promotedAdsPage - 1) * promotedAdsPageSize + 1) : 0) + '–' + Math.min(promotedAdsPage * promotedAdsPageSize, promotedAdsPagination?.total_items || getFilteredPromotedAds().length) + ' of ' + formatNumber(promotedAdsPagination?.total_items || getFilteredPromotedAds().length)"></span>
              <select x-model.number="promotedAdsPageSize" @change="setPromotedPageSize(promotedAdsPageSize)" aria-label="Promoted ads per page" class="pae-input py-0.5 px-1.5 rounded text-[11px] cursor-pointer">
                <option :value="10">10 / page</option><option :value="25">25 / page</option><option :value="50">50 / page</option>
              </select>
            </div>
            <div class="flex items-center gap-1.5 ml-auto sm:ml-0">
              <button type="button" :disabled="promotedAdsPage <= 1 || promotedAdsLoading" @click="goToPromotedPage(promotedAdsPage - 1)" class="pae-btn px-2.5 py-1 rounded-lg disabled:opacity-40">Prev</button>
              <span class="pae-muted px-1" x-text="promotedAdsPage + ' / ' + promotedAdsTotalPages()"></span>
              <button type="button" :disabled="promotedAdsPage >= promotedAdsTotalPages() || promotedAdsLoading" @click="goToPromotedPage(promotedAdsPage + 1)" class="pae-btn px-2.5 py-1 rounded-lg disabled:opacity-40">Next</button>
            </div>
          </div>
        </section>

      </div>`;
}
