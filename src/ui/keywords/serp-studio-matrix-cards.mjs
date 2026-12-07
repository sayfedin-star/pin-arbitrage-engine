/**
 * SERP Studio Matrix — Cards Grid View
 */
export function renderSerpStudioMatrixCards() {
  return `        <!-- VIEW MODE 2: CARDS VIEW -->
        <template x-if="!isDetailsLoading && filteredPins && filteredPins.length > 0 && viewMode === 'cards'">
          <div class="p-5 grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-4 gap-4">
            <template x-for="pin in paginatedPins" :key="pin.pin_id">
              <div :data-pin-id="pin.pin_id"
                   tabindex="0" role="button"
                   @click="openPinInspector(pin)"
                   @keydown.enter.prevent="openPinInspector(pin)"
                   @keydown.space.prevent="openPinInspector(pin)"
                   class="p-4 rounded-2xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 hover:border-slate-400 dark:hover:border-slate-600 transition group cursor-pointer flex flex-col justify-between space-y-3">

                <div class="space-y-3">
                  <!-- Thumbnail with Dual-SERP Rank & Format overlays -->
                  <a :href="getPinDossierUrl(pin)" @click.stop :aria-label="'Open Pin ' + pin.pin_id"
                     @mouseenter="openHoverPreview(pin.image_url, pin.title, getPrimaryRankLabel(pin), $event)"
                     @mouseleave="closeHoverPreview()"
                     class="block relative rounded-xl overflow-hidden aspect-[2/3] max-h-56 bg-slate-200 dark:bg-slate-800" title="Open Dedicated Pin Intelligence">
                    <template x-if="pin.image_url">
                      <img :src="safeUrl(pin.image_url)" alt="" class="w-full h-full object-cover group-hover:scale-105 transition duration-300" onerror="window.handlePinImgError&&window.handlePinImgError(this)">
                    </template>
                    <template x-if="!pin.is_displaced">
                      <div class="absolute top-2.5 left-2.5 flex flex-wrap items-center gap-1">
                        <template x-if="pin.rank_position != null">
                          <span class="px-2 py-0.5 rounded-lg bg-slate-950/85 text-white font-mono tabular-nums font-bold text-[10px] backdrop-blur-xs"
                                x-text="'Auth #' + pin.rank_position"></span>
                        </template>
                        <template x-if="pin.guest_rank_position != null">
                          <span class="px-2 py-0.5 rounded-lg bg-sky-900/90 text-sky-100 font-mono tabular-nums font-bold text-[10px] backdrop-blur-xs"
                                x-text="'Guest #' + pin.guest_rank_position"></span>
                        </template>
                      </div>
                    </template>
                    <template x-if="pin.is_displaced">
                      <div class="absolute top-2.5 left-2.5 px-2 py-0.5 rounded-lg bg-slate-950/85 text-slate-100 font-mono tabular-nums font-bold text-[10px] backdrop-blur-xs border border-slate-700 flex items-center gap-1">
                        <span x-text="'#' + (pin.catalog_rank || '—')"></span>
                        <span class="text-slate-300 text-[9px] font-normal" x-text="'(Was #' + (pin.last_known_rank ?? pin.last_known_guest_rank ?? '?') + ')'"></span>
                      </div>
                    </template>
                    <div class="absolute top-2.5 right-2.5 px-2 py-0.5 rounded-md bg-slate-950/75 text-[10px] font-mono tabular-nums text-slate-200 backdrop-blur-xs uppercase"
                         x-text="String(pin.metadata?.format || pin.format || 'Standard Image').replace(/^ORGANIC(?:[_\\s]+PIN)?$/i, 'Standard Image')"></div>
                  </a>

                  <!-- Title & Meta -->
                  <div class="space-y-1">
                    <a :href="getPinDossierUrl(pin)" @click.stop
                       class="text-xs font-semibold text-slate-900 dark:text-slate-100 hover:underline line-clamp-2 leading-snug block"
                       title="Open Dedicated Pin Intelligence"
                       x-text="decodeText(pin.title || 'Untitled Pin')"></a>
                    <div class="flex items-center space-x-1.5 text-[10px] font-mono tabular-nums">
                      <a :href="getPinDossierUrl(pin)" @click.stop
                         class="text-slate-500 dark:text-slate-400 hover:underline truncate"
                         x-text="decodeText(pin.board_name || pin.metadata?.board_name || ('ID: ' + pin.pin_id))"></a>
                      <span class="px-1.5 py-0.2 rounded text-[8px] font-mono tabular-nums font-semibold border shrink-0"
                            :class="getPinMethodBadgeClass(pin)"
                            :title="'Method: ' + formatPinMethodLabel(pin)"
                            x-text="getPinMethod(pin)"></span>
                      <template x-if="formatPinAge(pin)">
                        <span class="inline-flex items-center gap-0.5 text-slate-500 dark:text-slate-400 text-[9px] shrink-0" :title="'Created: ' + formatPinCreated(pin)">
                          <i data-lucide="calendar" class="w-2.5 h-2.5 shrink-0"></i>
                          <span x-text="formatPinAge(pin)"></span>
                        </span>
                      </template>
                    </div>
                    <!-- Visual Tags (1 inline pill + interactive +N overflow) -->
                    <template x-if="pin._hasVisualTags || getPinVisualTags(pin).length > 0">
                      <div class="flex flex-wrap items-center gap-1 mt-1">
                        <template x-for="vtag in (pin._cachedVisualTagsSlice || getPinVisualTags(pin).slice(0, 1))" :key="vtag">
                          <button type="button" @click.stop="filterByVisualTag(vtag)" class="px-1.5 py-0.5 rounded-md text-[9px] font-mono tabular-nums transition cursor-pointer border" :class="serpTagBtnClass(vtag)" :title="'Filter by visual tag: #' + vtag">
                            <span x-text="'#' + decodeText(vtag)"></span>
                          </button>
                        </template>
                        <template x-if="(pin._extraTagsCount !== undefined ? pin._extraTagsCount : Math.max(0, getPinVisualTags(pin).length - 1)) > 0">
                          <button type="button" @click.stop="openAnnotationPopover(pin, $event)"
                                  aria-haspopup="dialog"
                                  class="px-1.5 py-0.5 rounded-md text-[9px] font-mono tabular-nums font-semibold bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 transition cursor-pointer"
                                  x-text="'+' + (pin._extraTagsCount !== undefined ? pin._extraTagsCount : (getPinVisualTags(pin).length - 1))"></button>
                        </template>
                      </div>
                    </template>
                  </div>
                </div>

                <!-- Engagement Bar & Actions -->
                <div class="pt-2.5 border-t border-slate-200 dark:border-slate-800 space-y-2">
                  <div class="flex items-center justify-between text-xs font-mono tabular-nums">
                    <div>
                      <span class="text-slate-500 dark:text-slate-400 text-[10px]">Saves: </span>
                      <strong class="text-slate-900 dark:text-slate-100" x-text="formatNumber(pin.save_count ?? pin.metadata?.raw_saves)"></strong>
                      <template x-if="getPaceDelta(pin, 'saves') && getPaceDelta(pin, 'saves') !== '0'">
                        <span class="text-emerald-700 dark:text-emerald-400 text-[10px] font-semibold ml-1" x-text="getPaceDelta(pin, 'saves')"></span>
                      </template>
                    </div>
                    <span class="px-2 py-0.5 rounded text-[10px] font-semibold font-mono tabular-nums" :class="pinVelocityBadgeClass(pin)" x-text="formatVelocitySafe(pin.daily_save_velocity)"></span>
                  </div>

                  <div class="flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400 pt-1" @click.stop>
                    <span class="truncate max-w-[120px] font-mono tabular-nums text-[10px]" x-text="pin.domain || 'Pinterest'"></span>
                    <div class="flex items-center space-x-1">
                      <a :href="getPinDossierUrl(pin)" aria-label="Open pin intelligence page"
                         class="p-1 rounded-lg hover:bg-slate-200 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 transition" title="Open Pin Intelligence">
                        <i data-lucide="external-link" class="w-3.5 h-3.5"></i>
                      </a>
                      <button type="button" @click="openPinInspector(pin)" aria-label="Inspect pin dossier"
                              class="p-1 rounded-lg hover:bg-slate-200 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 transition cursor-pointer" title="Inspect Dossier">
                        <i data-lucide="eye" class="w-3.5 h-3.5"></i>
                      </button>
                      <button type="button" @click="openVisualLens(pin)" aria-label="Visual similarity lens"
                              class="p-1 rounded-lg hover:bg-slate-200 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 transition cursor-pointer" title="Visual Lens">
                        <i data-lucide="camera" class="w-3.5 h-3.5"></i>
                      </button>
                      <a :href="'https://www.pinterest.com/pin/' + pin.pin_id + '/'" target="_blank" rel="noopener noreferrer" aria-label="Open on Pinterest"
                         class="p-1 rounded-lg hover:bg-slate-200 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 transition" title="Open on Pinterest">
                        <i data-lucide="arrow-up-right" class="w-3.5 h-3.5"></i>
                      </a>
                    </div>
                  </div>
                </div>

              </div>
            </template>
          </div>
        </template>`;
}

export function renderSerpStudioMatrixFooter() {
  return `        <!-- PAGINATION & STATUS FOOTER -->
        <template x-if="!isDetailsLoading && filteredPins && filteredPins.length > 0">
          <div class="px-5 py-3.5 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 flex flex-col sm:flex-row items-center justify-between gap-3 text-xs">
            <div class="flex items-center space-x-3 text-slate-500 dark:text-slate-400 font-mono tabular-nums text-[11px] flex-wrap gap-y-1">
              <div>
                <span>Showing </span>
                <span class="font-semibold text-slate-900 dark:text-slate-100"
                      x-text="filteredPins.length > 0 ? (((pinPage - 1) * (pinPageSize === 'all' ? 0 : Number(pinPageSize))) + 1) : 0"></span>
                <span> - </span>
                <span class="font-semibold text-slate-900 dark:text-slate-100"
                      x-text="pinPageSize === 'all' ? filteredPins.length : Math.min(pinPage * Number(pinPageSize), filteredPins.length)"></span>
                <span> of </span>
                <span class="font-semibold text-slate-900 dark:text-slate-100" x-text="filteredPins.length"></span>
                <template x-if="serpScope === 'displaced' && totalDisplacedCount > displacedVaultPins.length">
                  <span class="font-semibold ml-1" x-text="'(' + totalDisplacedCount + ' in vault)'"></span>
                </template>
                <template x-if="serpScope === 'all' && totalCatalogCount > allCombinedPins.length">
                  <span class="font-semibold ml-1" x-text="'(' + totalCatalogCount + ' in catalog)'"></span>
                </template>
                <span> pins</span>
              </div>

              <template x-if="selectedPinIds.length > 0">
                <span class="px-2 py-0.5 rounded-full bg-slate-200 dark:bg-slate-800 text-slate-800 dark:text-slate-200 font-semibold font-sans"
                      x-text="selectedPinIds.length + ' selected'"></span>
              </template>

              <template x-if="(serpScope === 'displaced' || serpScope === 'all') && totalDisplacedCount > displacedVaultPins.length">
                <button type="button" @click="loadMoreDisplacedPins()" :disabled="isLoadingMoreDisplaced"
                        class="px-2.5 py-1 rounded-lg font-mono tabular-nums font-semibold text-[11px] bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 transition flex items-center space-x-1.5 cursor-pointer disabled:opacity-50 ml-1">
                  <i data-lucide="download" class="w-3 h-3" :class="isLoadingMoreDisplaced ? 'animate-bounce' : ''"></i>
                  <span x-text="isLoadingMoreDisplaced ? 'Loading...' : ('Load More Displaced (' + Math.min(500, totalDisplacedCount - displacedVaultPins.length) + ')')"></span>
                </button>
              </template>
            </div>

            <template x-if="pinPageSize !== 'all' && pinTotalPages > 1">
              <div class="flex items-center space-x-1">
                <button type="button" @click="setPinPage(1)" :disabled="pinPage <= 1" aria-label="First page"
                        class="p-1.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 cursor-pointer text-slate-600 dark:text-slate-400">
                  <i data-lucide="chevrons-left" class="w-4 h-4"></i>
                </button>
                <button type="button" @click="setPinPage(pinPage - 1)" :disabled="pinPage <= 1" aria-label="Previous page"
                        class="p-1.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 cursor-pointer text-slate-600 dark:text-slate-400">
                  <i data-lucide="chevron-left" class="w-4 h-4"></i>
                </button>
                <div class="flex items-center space-x-1 px-1">
                  <template x-for="(p, pIdx) in pinPageNumbers" :key="'pp-' + pIdx + '-' + p">
                    <div>
                      <template x-if="p === '...'">
                        <span class="px-2 py-1 text-slate-400 font-mono tabular-nums text-xs">...</span>
                      </template>
                      <template x-if="p !== '...'">
                        <button type="button" @click="setPinPage(p)"
                                class="min-w-8 h-8 px-2 rounded-lg text-xs font-mono tabular-nums font-semibold transition cursor-pointer"
                                :class="pinPage === p ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'"
                                x-text="p"></button>
                      </template>
                    </div>
                  </template>
                </div>
                <button type="button" @click="setPinPage(pinPage + 1)" :disabled="pinPage >= pinTotalPages" aria-label="Next page"
                        class="p-1.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 cursor-pointer text-slate-600 dark:text-slate-400">
                  <i data-lucide="chevron-right" class="w-4 h-4"></i>
                </button>
                <button type="button" @click="setPinPage(pinTotalPages)" :disabled="pinPage >= pinTotalPages" aria-label="Last page"
                        class="p-1.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 cursor-pointer text-slate-600 dark:text-slate-400">
                  <i data-lucide="chevrons-right" class="w-4 h-4"></i>
                </button>
              </div>
            </template>
          </div>
        </template>`;
}
