/**
 * SERP Studio — Tab 2: Promoted Ads (`GET /api/keywords/promoted`) ([E1..E4])
 * Isolated from organic SERP math; GROUP BY creative_key, conditional matched_keywords, Zero-404 links & [10, 25, 50] pagination.
 */
import { renderIcon } from '../shared/pae-icon.mjs';

const PAGE_BTN = 'inline-flex items-center justify-center w-8 h-8 rounded-lg kw-btn disabled:opacity-40 kw-rf';
const SEL_CLS = 'px-2.5 py-1.5 rounded-xl kw-s kw-t text-xs font-medium cursor-pointer kw-rf';

export function renderSerpStudioPromotedTab() {
  return `      <!-- TAB 2: PROMOTED ADS ARCHIVE -->
      <div x-show="activeTab === 'promoted'" class="p-4 sm:p-6 space-y-4">
        <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b kw-b">
          <div>
            <div class="flex items-center gap-2">
              <h3 class="text-sm font-semibold kw-i">Promoted &amp; Sponsored Ads</h3>
              <span class="px-2 py-0.5 rounded-full text-[10px] kw-n font-semibold kw-amb" x-text="promotedActiveCount + ' active / ' + promotedTabCount + ' total'"></span>
            </div>
            <p class="text-xs kw-m mt-0.5">Paid Page-1 creatives grouped by creative key and isolated from organic SERP telemetry.</p>
          </div>

          <div class="flex flex-wrap items-center gap-2">
            <div class="relative">
              ${renderIcon('search', 'w-3.5 h-3.5 kw-m absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none')}
              <input type="text" x-model="promotedSearch" @input="promotedPage = 1" aria-label="Filter promoted ads" placeholder="Filter advertiser, domain, title..." class="w-44 sm:w-52 pl-8 pr-7 py-1.5 text-xs rounded-xl kw-inp kw-rf">
              <button type="button" x-show="promotedSearch" @click="promotedSearch = ''; promotedPage = 1" aria-label="Clear promoted filter" class="absolute right-2 top-1/2 -translate-y-1/2 inline-flex items-center justify-center w-6 h-6 rounded kw-ico kw-rf">${renderIcon('x', 'w-3 h-3')}</button>
            </div>
            <template x-if="promotedKeywordOptions.length > 0">
              <select x-model="promotedKeywordFilter" @change="promotedPage = 1" aria-label="Filter promoted ads by matched keyword" class="${SEL_CLS}">
                <option value="">All Keywords</option>
                <template x-for="kwOpt in promotedKeywordOptions" :key="kwOpt">
                  <option :value="kwOpt" x-text="kwOpt"></option>
                </template>
              </select>
            </template>
            <label class="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl kw-w kw-t text-xs cursor-pointer">
              <input type="checkbox" x-model="promotedActiveOnly" @change="promotedPage = 1; fetchPromotedPins(true)" class="w-3.5 h-3.5 rounded text-slate-900 border-slate-300 dark:border-slate-700">
              <span>Active Only</span>
            </label>
            <select x-model.number="promotedPageSize" @change="promotedPage = 1" aria-label="Promoted ads per page" class="${SEL_CLS} kw-n">
              <option :value="10">10 / page</option>
              <option :value="25">25 / page</option>
              <option :value="50">50 / page</option>
            </select>
            <button type="button" @click="fetchPromotedPins(true)" :disabled="isPromotedLoading" class="px-3 py-1.5 rounded-xl text-xs font-semibold kw-btn inline-flex items-center gap-1.5 disabled:opacity-50 kw-rf">
              ${renderIcon('refresh-cw', 'w-3.5 h-3.5', `:class="isPromotedLoading ? 'animate-spin' : ''"`)}<span>Refresh</span>
            </button>
          </div>
        </div>

        <template x-if="isPromotedLoading">
          <div class="py-12 text-center space-y-2">${renderIcon('loader-2', 'w-5 h-5 animate-spin kw-m mx-auto')}<p class="text-xs font-semibold kw-t">Loading promoted ads...</p></div>
        </template>

        <template x-if="!isPromotedLoading && promotedError">
          <div class="p-6 rounded-xl kw-w text-center space-y-2">
            ${renderIcon('alert-triangle', 'w-5 h-5 kw-m mx-auto')}
            <p class="text-xs font-semibold kw-i" x-text="promotedError"></p>
            <button type="button" @click="fetchPromotedPins(true)" class="px-3 py-1.5 rounded-xl kw-pri text-xs font-semibold kw-rf">Retry</button>
          </div>
        </template>

        <template x-if="!isPromotedLoading && !promotedError && filteredPromotedPins.length === 0">
          <div class="py-12 text-center space-y-2 rounded-xl kw-w">
            ${renderIcon('megaphone', 'w-6 h-6 kw-m mx-auto')}
            <p class="text-xs font-semibold kw-t">No promoted ads captured for this keyword yet.</p>
            <p class="text-[11px] kw-m">Opt-in capture is off by default. Enable <a href="/settings" class="kw-i underline">Capture Promoted Ads</a> in Settings.</p>
          </div>
        </template>

        <template x-if="!isPromotedLoading && !promotedError && filteredPromotedPins.length > 0">
          <div class="space-y-4">
            <div class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3.5">
              <template x-for="(ad, adIdx) in paginatedPromotedPins" :key="ad.creative_key || ad.ad_identity_key || ad.pin_id || ad.image_signature || ('ad-' + adIdx)">
                <div class="p-3.5 rounded-xl kw-w flex items-start gap-3">
                  <template x-if="promotedAdPrimaryHref(ad) !== '#'">
                    <a :href="promotedAdPrimaryHref(ad)" :target="promotedAdHasDossier(ad) ? null : '_blank'" :rel="promotedAdHasDossier(ad) ? null : 'noopener noreferrer'"
                       :aria-label="decodeText(ad.title || ad.advertiser_name || 'Promoted Ad')"
                       class="w-14 h-20 rounded-lg overflow-hidden kw-p shrink-0 block kw-rf"
                       @mouseenter="openHoverPreview(ad.image_url, ad.title || ad.advertiser_name || 'Promoted Ad', ad.best_slot != null ? ('Best Slot #' + ad.best_slot) : 'Promoted', $event)"
                       @mouseleave="closeHoverPreview()">
                      <template x-if="ad.image_url"><img :src="resolvePinImageUrl(ad.image_url, '236x')" alt="" loading="lazy" class="w-full h-full object-cover" onerror="window.handlePinImgError&&window.handlePinImgError(this)"></template>
                      <template x-if="!ad.image_url"><div class="w-full h-full flex items-center justify-center">${renderIcon('image', 'w-4 h-4')}</div></template>
                    </a>
                  </template>
                  <template x-if="promotedAdPrimaryHref(ad) === '#'">
                    <div class="w-14 h-20 rounded-lg overflow-hidden kw-p shrink-0 block">
                      <template x-if="ad.image_url"><img :src="resolvePinImageUrl(ad.image_url, '236x')" alt="" loading="lazy" class="w-full h-full object-cover" onerror="window.handlePinImgError&&window.handlePinImgError(this)"></template>
                      <template x-if="!ad.image_url"><div class="w-full h-full flex items-center justify-center">${renderIcon('image', 'w-4 h-4')}</div></template>
                    </div>
                  </template>
                  <div class="min-w-0 flex-1 space-y-1.5">
                    <div class="flex flex-wrap items-center gap-1 kw-n text-[10px]">
                      <span class="px-1.5 py-0.5 rounded font-semibold border" :class="promotedStatusBadgeClass(ad)" x-text="ad.is_active_latest ? 'Active Ad' : 'Archived'"></span>
                      <template x-if="ad.best_slot != null"><span class="px-1.5 py-0.5 rounded kw-pri font-semibold" x-text="'Best #' + ad.best_slot"></span></template>
                      <template x-if="ad.last_auth_slot != null"><span class="px-1.5 py-0.5 rounded kw-p" x-text="'Auth #' + ad.last_auth_slot"></span></template>
                      <template x-if="ad.last_guest_slot != null"><span class="px-1.5 py-0.5 rounded kw-sky" x-text="'Guest #' + ad.last_guest_slot"></span></template>
                      <template x-if="ad.ad_match_reason"><span class="px-1.5 py-0.5 rounded kw-p" x-text="ad.ad_match_reason"></span></template>
                      <template x-if="promotedAdHasDossier(ad)">
                        <a :href="promotedAdInternalHref(ad)" class="px-1.5 py-0.5 rounded kw-em font-semibold hover:underline kw-rf" title="Open workspace Pin Dossier">Dossier</a>
                      </template>
                    </div>
                    <template x-if="promotedAdPrimaryHref(ad) !== '#'">
                      <a :href="promotedAdPrimaryHref(ad)" :target="promotedAdHasDossier(ad) ? null : '_blank'" :rel="promotedAdHasDossier(ad) ? null : 'noopener noreferrer'"
                         class="text-xs font-semibold kw-i hover:underline line-clamp-2 leading-snug block" x-text="decodeText(ad.title || ad.advertiser_name || 'Sponsored Pin')"></a>
                    </template>
                    <template x-if="promotedAdPrimaryHref(ad) === '#'">
                      <span class="text-xs font-semibold kw-i line-clamp-2 leading-snug block" x-text="decodeText(ad.title || ad.advertiser_name || 'Sponsored Pin')"></span>
                    </template>
                    <div class="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] kw-n kw-m">
                      <template x-if="promotedAdAdvertiserHref(ad)">
                        <a :href="promotedAdAdvertiserHref(ad)" :target="promotedAdAdvertiserIsExternal(ad) ? '_blank' : null" :rel="promotedAdAdvertiserIsExternal(ad) ? 'noopener noreferrer' : null" :title="decodeText(ad.advertiser_name || ('@' + String(ad.promoter_username || '').replace(/^@+/, '')))" class="truncate max-w-[140px] font-semibold kw-t hover:underline kw-rf" x-text="decodeText(ad.advertiser_name || ('@' + String(ad.promoter_username || '').replace(/^@+/, '')))"></a>
                      </template>
                      <template x-if="!promotedAdAdvertiserHref(ad)">
                        <span class="truncate max-w-[140px] font-semibold kw-t" :title="decodeText(ad.advertiser_name || 'Advertiser')" x-text="decodeText(ad.advertiser_name || 'Advertiser')"></span>
                      </template>
                      <template x-if="promotedAdDomainHref(ad)">
                        <a :href="promotedAdDomainHref(ad)" :title="promotedAdDomainLabel(ad)" class="truncate max-w-[130px] kw-t hover:underline kw-rf" x-text="promotedAdDomainLabel(ad)"></a>
                      </template>
                      <template x-if="!promotedAdDomainHref(ad)">
                        <span class="truncate max-w-[130px]" :title="promotedAdDomainLabel(ad) || ''" x-text="promotedAdDomainLabel(ad) || '—'"></span>
                      </template>
                    </div>
                    <template x-if="Array.isArray(ad.matched_keywords) && ad.matched_keywords.length > 0">
                      <div class="flex flex-wrap items-center gap-1 kw-n text-[9px]">
                        <template x-for="mk in ad.matched_keywords.slice(0, 4)" :key="mk">
                          <span class="px-1.5 py-0.5 rounded kw-p truncate max-w-[110px]" :title="mk" x-text="mk"></span>
                        </template>
                        <template x-if="ad.matched_keywords.length > 4">
                          <span class="px-1.5 py-0.5 rounded kw-p font-semibold" :title="ad.matched_keywords.join(', ')" x-text="'+' + (ad.matched_keywords.length - 4)"></span>
                        </template>
                      </div>
                    </template>
                    <template x-if="promotedAdHasDossier(ad)">
                      <div class="flex flex-wrap items-center gap-1.5 pt-1 kw-n text-[10px]">
                        <span class="px-1.5 py-0.5 rounded kw-p" x-text="'Saves: ' + formatNumber(ad.save_count)"></span>
                        <span class="px-1.5 py-0.5 rounded kw-p" x-text="'Repins: ' + formatNumber(ad.repin_count)"></span>
                        <span class="px-1.5 py-0.5 rounded font-semibold" :class="pinVelocityBadgeClass(ad)" x-text="formatVelocitySafe(ad.daily_save_velocity)"></span>
                      </div>
                    </template>
                    <div class="flex items-center justify-between gap-2 pt-1 border-t kw-b text-[10px] kw-n kw-m">
                      <span class="truncate" x-text="'Seen ' + (ad.ad_seen_count || 1) + 'd · ' + (ad.first_seen_at ? (formatLocaleDate(ad.first_seen_at) + ' – ') : '') + formatLocaleDate(ad.last_seen_at)"></span>
                      <div class="flex items-center gap-1.5 shrink-0">
                        <template x-if="promotedAdHasDossier(ad)">
                          <a :href="promotedAdInternalHref(ad)" class="inline-flex items-center gap-0.5 kw-i font-semibold hover:underline kw-rf rounded" title="Open Pin Dossier"><span>Dossier</span>${renderIcon('arrow-up-right', 'w-3 h-3')}</a>
                        </template>
                        <template x-if="!promotedAdHasDossier(ad) && isValidPinId(ad.pin_id)">
                          <a :href="'https://www.pinterest.com/pin/' + encodeURIComponent(ad.pin_id) + '/'" target="_blank" rel="noopener noreferrer" class="inline-flex items-center gap-0.5 kw-t hover:underline kw-rf rounded" title="View Pin on Pinterest"><span>Pinterest</span>${renderIcon('arrow-up-right', 'w-3 h-3')}</a>
                        </template>
                        <template x-if="promotedAdSiteHref(ad) !== '#'">
                          <a :href="promotedAdSiteHref(ad)" target="_blank" rel="noopener noreferrer" class="inline-flex items-center gap-0.5 kw-t hover:underline kw-rf rounded" title="Open Landing Page"><span>Site</span>${renderIcon('external-link', 'w-3 h-3')}</a>
                        </template>
                      </div>
                    </div>
                  </div>
                </div>
              </template>
            </div>
            <div class="px-4 py-3 rounded-xl kw-s flex flex-col sm:flex-row items-center justify-between gap-3 text-xs">
              <div class="kw-m kw-n text-[11px]">
                <span>Showing </span>
                <span class="font-semibold kw-i" x-text="promotedRangeStart"></span>
                <span> - </span>
                <span class="font-semibold kw-i" x-text="promotedRangeEnd"></span>
                <span> of </span>
                <span class="font-semibold kw-i" x-text="filteredPromotedPins.length"></span>
                <span> ads</span>
              </div>
              <template x-if="promotedTotalPages > 1">
                <div class="flex items-center gap-1">
                  <button type="button" @click="setPromotedPage(1)" :disabled="effectivePromotedPage <= 1" aria-label="First promoted page" class="${PAGE_BTN}">${renderIcon('chevrons-left', 'w-4 h-4')}</button>
                  <button type="button" @click="setPromotedPage(effectivePromotedPage - 1)" :disabled="effectivePromotedPage <= 1" aria-label="Previous promoted page" class="${PAGE_BTN}">${renderIcon('chevron-left', 'w-4 h-4')}</button>
                  <div class="flex items-center gap-1 px-1">
                    <template x-for="(pp, ppIdx) in promotedPageNumbers" :key="'pr-' + ppIdx + '-' + pp">
                      <div>
                        <template x-if="pp === '...'"><span class="px-2 py-1 kw-m kw-n text-xs">...</span></template>
                        <template x-if="pp !== '...'"><button type="button" @click="setPromotedPage(pp)" class="min-w-8 h-8 px-2 rounded-lg text-xs kw-n font-semibold transition cursor-pointer kw-rf" :class="pageBtnClass(effectivePromotedPage === pp)" x-text="pp"></button></template>
                      </div>
                    </template>
                  </div>
                  <button type="button" @click="setPromotedPage(effectivePromotedPage + 1)" :disabled="effectivePromotedPage >= promotedTotalPages" aria-label="Next promoted page" class="${PAGE_BTN}">${renderIcon('chevron-right', 'w-4 h-4')}</button>
                  <button type="button" @click="setPromotedPage(promotedTotalPages)" :disabled="effectivePromotedPage >= promotedTotalPages" aria-label="Last promoted page" class="${PAGE_BTN}">${renderIcon('chevrons-right', 'w-4 h-4')}</button>
                </div>
              </template>
            </div>
          </div>
        </template>
      </div>`;
}
