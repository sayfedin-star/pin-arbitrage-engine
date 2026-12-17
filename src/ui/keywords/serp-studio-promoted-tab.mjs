/**
 * SERP Studio — Tab 2: Promoted Ads (`GET /api/keywords/promoted`) (< 130 LOC)
 * Isolated from organic SERP math; shows Saves, Repins, 24h Velocity & /pin/:id Dossier link ONLY when `ad.has_dossier === true`.
 */
export function renderSerpStudioPromotedTab() {
  return `      <!-- TAB 2: PROMOTED ADS ARCHIVE -->
      <div x-show="activeTab === 'promoted'" class="p-4 sm:p-6 space-y-4">
        <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b kw-b">
          <div>
            <div class="flex items-center gap-2">
              <h3 class="text-sm font-semibold kw-i">Promoted &amp; Sponsored Ads</h3>
              <span class="px-2 py-0.5 rounded-full text-[10px] kw-n font-semibold kw-amb" x-text="promotedActiveCount + ' active / ' + promotedTabCount + ' total'"></span>
            </div>
            <p class="text-xs kw-m mt-0.5">Paid Page-1 creatives isolated from organic SERP rank telemetry.</p>
          </div>

          <div class="flex flex-wrap items-center gap-2">
            <div class="relative">
              <i data-lucide="search" class="w-3.5 h-3.5 kw-m absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" aria-hidden="true"></i>
              <input type="text" x-model="promotedSearch" aria-label="Filter promoted ads" placeholder="Filter advertiser, domain, title..." class="w-44 sm:w-52 pl-8 pr-7 py-1.5 text-xs rounded-xl kw-inp kw-rf">
              <button type="button" x-show="promotedSearch" @click="promotedSearch = ''" aria-label="Clear promoted filter" class="absolute right-2 top-1/2 -translate-y-1/2 inline-flex items-center justify-center w-6 h-6 rounded kw-ico kw-rf"><i data-lucide="x" class="w-3 h-3" aria-hidden="true"></i></button>
            </div>
            <label class="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl kw-w kw-t text-xs cursor-pointer">
              <input type="checkbox" x-model="promotedActiveOnly" @change="fetchPromotedPins(true)" class="w-3.5 h-3.5 rounded text-slate-900 border-slate-300 dark:border-slate-700">
              <span>Active Only</span>
            </label>
            <button type="button" @click="fetchPromotedPins(true)" :disabled="isPromotedLoading" class="px-3 py-1.5 rounded-xl text-xs font-semibold kw-btn inline-flex items-center gap-1.5 disabled:opacity-50 kw-rf">
              <i data-lucide="refresh-cw" class="w-3.5 h-3.5" :class="isPromotedLoading ? 'animate-spin' : ''" aria-hidden="true"></i><span>Refresh</span>
            </button>
          </div>
        </div>

        <template x-if="isPromotedLoading">
          <div class="py-12 text-center space-y-2"><i data-lucide="loader-2" class="w-5 h-5 animate-spin kw-m mx-auto" aria-hidden="true"></i><p class="text-xs font-semibold kw-t">Loading promoted ads...</p></div>
        </template>

        <template x-if="!isPromotedLoading && promotedError">
          <div class="p-6 rounded-xl kw-w text-center space-y-2">
            <i data-lucide="alert-triangle" class="w-5 h-5 kw-m mx-auto" aria-hidden="true"></i>
            <p class="text-xs font-semibold kw-i" x-text="promotedError"></p>
            <button type="button" @click="fetchPromotedPins(true)" class="px-3 py-1.5 rounded-xl kw-pri text-xs font-semibold kw-rf">Retry</button>
          </div>
        </template>

        <template x-if="!isPromotedLoading && !promotedError && filteredPromotedPins.length === 0">
          <div class="py-12 text-center space-y-2 rounded-xl kw-w">
            <i data-lucide="megaphone" class="w-6 h-6 kw-m mx-auto" aria-hidden="true"></i>
            <p class="text-xs font-semibold kw-t">No promoted ads captured for this keyword yet.</p>
            <p class="text-[11px] kw-m">Paid Page-1 creatives are archived automatically during Auth and Guest SERP crawls.</p>
          </div>
        </template>

        <template x-if="!isPromotedLoading && !promotedError && filteredPromotedPins.length > 0">
          <div class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3.5">
            <template x-for="ad in filteredPromotedPins" :key="ad.ad_identity_key || ad.pin_id || ad.image_signature">
              <div class="p-3.5 rounded-xl kw-w flex items-start gap-3">
                <a :href="promotedAdPrimaryHref(ad)" :target="promotedAdHasDossier(ad) ? null : '_blank'" :rel="promotedAdHasDossier(ad) ? null : 'noopener noreferrer'"
                   :aria-label="decodeText(ad.title || ad.advertiser_name || 'Promoted Ad')"
                   class="w-14 h-20 rounded-lg overflow-hidden kw-p shrink-0 block kw-rf"
                   @mouseenter="openHoverPreview(ad.image_url, ad.title || ad.advertiser_name || 'Promoted Ad', ad.best_slot != null ? ('Best Slot #' + ad.best_slot) : 'Promoted', $event)"
                   @mouseleave="closeHoverPreview()">
                  <template x-if="ad.image_url"><img :src="resolvePinImageUrl(ad.image_url, '236x')" alt="" loading="lazy" class="w-full h-full object-cover" onerror="window.handlePinImgError&&window.handlePinImgError(this)"></template>
                  <template x-if="!ad.image_url"><div class="w-full h-full flex items-center justify-center"><i data-lucide="image" class="w-4 h-4" aria-hidden="true"></i></div></template>
                </a>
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
                  <a :href="promotedAdPrimaryHref(ad)" :target="promotedAdHasDossier(ad) ? null : '_blank'" :rel="promotedAdHasDossier(ad) ? null : 'noopener noreferrer'"
                     class="text-xs font-semibold kw-i hover:underline line-clamp-2 leading-snug block" x-text="decodeText(ad.title || ad.advertiser_name || 'Sponsored Pin')"></a>
                  <div class="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] kw-n kw-m">
                    <span class="truncate max-w-[140px] font-semibold kw-t" x-text="decodeText(ad.advertiser_name || (ad.promoter_username ? '@' + ad.promoter_username : 'Advertiser'))"></span>
                    <span class="truncate max-w-[130px]" x-text="ad.clean_domain || ad.domain || '—'"></span>
                  </div>
                  <template x-if="promotedAdHasDossier(ad)">
                    <div class="flex flex-wrap items-center gap-1.5 pt-1 kw-n text-[10px]">
                      <span class="px-1.5 py-0.5 rounded kw-p" x-text="'Saves: ' + formatNumber(ad.save_count)"></span>
                      <span class="px-1.5 py-0.5 rounded kw-p" x-text="'Repins: ' + formatNumber(ad.repin_count)"></span>
                      <span class="px-1.5 py-0.5 rounded font-semibold" :class="pinVelocityBadgeClass(ad)" x-text="formatVelocitySafe(ad.daily_save_velocity)"></span>
                    </div>
                  </template>
                  <div class="flex items-center justify-between gap-2 pt-1 border-t kw-b text-[10px] kw-n kw-m">
                    <span x-text="'Seen ' + (ad.ad_seen_count || 1) + 'd · ' + formatLocaleDate(ad.last_seen_at)"></span>
                    <div class="flex items-center gap-1.5 shrink-0">
                      <template x-if="promotedAdHasDossier(ad)">
                        <a :href="promotedAdInternalHref(ad)" class="inline-flex items-center gap-0.5 kw-i font-semibold hover:underline kw-rf rounded" title="Open Pin Dossier"><span>Dossier</span><i data-lucide="arrow-up-right" class="w-3 h-3" aria-hidden="true"></i></a>
                      </template>
                      <template x-if="!promotedAdHasDossier(ad) && isValidPinId(ad.pin_id)">
                        <a :href="'https://www.pinterest.com/pin/' + encodeURIComponent(ad.pin_id) + '/'" target="_blank" rel="noopener noreferrer" class="inline-flex items-center gap-0.5 kw-t hover:underline kw-rf rounded" title="View Pin on Pinterest"><span>Pinterest</span><i data-lucide="arrow-up-right" class="w-3 h-3" aria-hidden="true"></i></a>
                      </template>
                      <template x-if="promotedAdExternalHref(ad) !== '#' && !promotedAdExternalHref(ad).includes('pinterest.com/pin/')">
                        <a :href="promotedAdExternalHref(ad)" target="_blank" rel="noopener noreferrer" class="inline-flex items-center gap-0.5 kw-t hover:underline kw-rf rounded" title="Open Landing Page"><span>Site</span><i data-lucide="external-link" class="w-3 h-3" aria-hidden="true"></i></a>
                      </template>
                    </div>
                  </div>
                </div>
              </div>
            </template>
          </div>
        </template>
      </div>`;
}
