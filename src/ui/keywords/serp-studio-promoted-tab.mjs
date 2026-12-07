/**
 * SERP Studio — Tab 4: Promoted Ads (`GET /api/keywords/promoted`) (< 170 LOC)
 */
export function renderSerpStudioPromotedTab() {
  return `      <!-- TAB 4: PROMOTED ADS ARCHIVE -->
      <div x-show="activeTab === 'promoted'" class="p-4 sm:p-6 space-y-4">

        <!-- Toolbar -->
        <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-slate-200 dark:border-slate-800">
          <div>
            <div class="flex items-center space-x-2">
              <h3 class="text-sm font-semibold text-slate-900 dark:text-slate-100">Promoted &amp; Sponsored Ads</h3>
              <span class="px-2 py-0.5 rounded-full text-[10px] font-mono tabular-nums font-semibold bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800"
                    x-text="promotedActiveCount + ' active / ' + promotedTabCount + ' total'"></span>
            </div>
            <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">Paid Page-1 creatives isolated from organic SERP rank telemetry.</p>
          </div>

          <div class="flex flex-wrap items-center gap-2">
            <div class="relative">
              <i data-lucide="search" class="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2"></i>
              <input type="text" x-model="promotedSearch" aria-label="Filter promoted ads" placeholder="Filter advertiser, domain, title..."
                     class="w-44 sm:w-52 pl-8 pr-7 py-1.5 text-xs rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-400/40">
              <button type="button" x-show="promotedSearch" @click="promotedSearch = ''" aria-label="Clear promoted filter"
                      class="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 p-0.5 cursor-pointer">
                <i data-lucide="x" class="w-3 h-3"></i>
              </button>
            </div>

            <label class="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
              <input type="checkbox" x-model="promotedActiveOnly" @change="fetchPromotedPins(true)"
                     class="w-3.5 h-3.5 rounded text-slate-900 border-slate-300 dark:border-slate-700">
              <span>Active Only</span>
            </label>

            <button type="button" @click="fetchPromotedPins(true)" :disabled="isPromotedLoading"
                    class="px-3 py-1.5 rounded-xl text-xs font-semibold bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 transition inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50">
              <i data-lucide="refresh-cw" class="w-3.5 h-3.5" :class="isPromotedLoading ? 'animate-spin' : ''"></i>
              <span>Refresh</span>
            </button>
          </div>
        </div>

        <template x-if="isPromotedLoading">
          <div class="py-12 text-center space-y-2">
            <i data-lucide="loader-2" class="w-5 h-5 animate-spin text-slate-500 mx-auto"></i>
            <p class="text-xs font-semibold text-slate-700 dark:text-slate-300">Loading promoted ads...</p>
          </div>
        </template>

        <template x-if="!isPromotedLoading && promotedError">
          <div class="p-6 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-center space-y-2">
            <i data-lucide="alert-triangle" class="w-5 h-5 text-slate-500 mx-auto"></i>
            <p class="text-xs font-semibold text-slate-800 dark:text-slate-200" x-text="promotedError"></p>
            <button type="button" @click="fetchPromotedPins(true)"
                    class="px-3 py-1.5 rounded-xl bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 text-xs font-semibold cursor-pointer">Retry</button>
          </div>
        </template>

        <template x-if="!isPromotedLoading && !promotedError && filteredPromotedPins.length === 0">
          <div class="py-12 text-center space-y-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
            <i data-lucide="megaphone" class="w-6 h-6 text-slate-400 mx-auto"></i>
            <p class="text-xs font-semibold text-slate-700 dark:text-slate-300">No promoted ads captured for this keyword yet.</p>
            <p class="text-[11px] text-slate-500 dark:text-slate-400">Paid Page-1 creatives are archived automatically during Auth and Guest SERP crawls.</p>
          </div>
        </template>

        <template x-if="!isPromotedLoading && !promotedError && filteredPromotedPins.length > 0">
          <div class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3.5">
            <template x-for="ad in filteredPromotedPins" :key="ad.ad_identity_key || ad.pin_id || ad.image_signature">
              <div class="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 flex items-start space-x-3">
                <div class="w-14 h-20 rounded-lg overflow-hidden bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 shrink-0"
                     @mouseenter="openHoverPreview(ad.image_url, ad.title || ad.advertiser_name || 'Promoted Ad', ad.best_slot != null ? ('Best Slot #' + ad.best_slot) : 'Promoted', $event)"
                     @mouseleave="closeHoverPreview()">
                  <template x-if="ad.image_url">
                    <img :src="safeUrl(ad.image_url)" alt="" class="w-full h-full object-cover" onerror="window.handlePinImgError&&window.handlePinImgError(this)">
                  </template>
                  <template x-if="!ad.image_url">
                    <div class="w-full h-full flex items-center justify-center"><i data-lucide="image" class="w-4 h-4 text-slate-400"></i></div>
                  </template>
                </div>

                <div class="min-w-0 flex-1 space-y-1.5">
                  <div class="flex flex-wrap items-center gap-1 font-mono tabular-nums text-[10px]">
                    <span class="px-1.5 py-0.5 rounded font-semibold border" :class="promotedStatusBadgeClass(ad)" x-text="ad.is_active_latest ? 'Active Ad' : 'Archived'"></span>
                    <template x-if="ad.best_slot != null">
                      <span class="px-1.5 py-0.5 rounded bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold" x-text="'Best #' + ad.best_slot"></span>
                    </template>
                    <template x-if="ad.last_auth_slot != null">
                      <span class="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300" x-text="'Auth #' + ad.last_auth_slot"></span>
                    </template>
                    <template x-if="ad.last_guest_slot != null">
                      <span class="px-1.5 py-0.5 rounded bg-sky-50 dark:bg-sky-950/60 text-sky-700 dark:text-sky-300" x-text="'Guest #' + ad.last_guest_slot"></span>
                    </template>
                  </div>

                  <h4 class="text-xs font-semibold text-slate-900 dark:text-slate-100 line-clamp-2 leading-snug"
                      x-text="decodeText(ad.title || ad.advertiser_name || 'Sponsored Pin')"></h4>

                  <div class="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                    <span class="truncate max-w-[140px] font-semibold text-slate-700 dark:text-slate-300"
                          x-text="decodeText(ad.advertiser_name || (ad.promoter_username ? '@' + ad.promoter_username : 'Advertiser'))"></span>
                    <span class="truncate max-w-[130px]" x-text="ad.clean_domain || ad.domain || '—'"></span>
                  </div>

                  <div class="flex items-center justify-between gap-2 pt-1 border-t border-slate-200 dark:border-slate-800 text-[10px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                    <span x-text="'Seen ' + (ad.ad_seen_count || 1) + 'd · ' + formatDate(ad.last_seen_at)"></span>
                    <div class="flex items-center gap-1.5 shrink-0">
                      <template x-if="ad.pin_id">
                        <a :href="'https://www.pinterest.com/pin/' + encodeURIComponent(ad.pin_id) + '/'" target="_blank" rel="noopener noreferrer"
                           class="inline-flex items-center gap-0.5 text-slate-700 dark:text-slate-300 hover:underline" title="View Pin on Pinterest">
                          <span>Pin</span>
                          <i data-lucide="arrow-up-right" class="w-3 h-3"></i>
                        </a>
                      </template>
                      <template x-if="ad.destination_url && safeUrl(ad.destination_url) !== '#'">
                        <a :href="safeUrl(ad.destination_url)" target="_blank" rel="noopener noreferrer"
                           class="inline-flex items-center gap-0.5 text-slate-700 dark:text-slate-300 hover:underline" title="Open Landing Page">
                          <span>Site</span>
                          <i data-lucide="external-link" class="w-3 h-3"></i>
                        </a>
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
