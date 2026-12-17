/**
 * SERP Studio Matrix — Cards Grid View & Pagination Footer
 */
import { renderSvgIcon } from '../shared/svg-icons.mjs';

const CARD_ACT = 'inline-flex items-center justify-center w-7 h-7 rounded-lg kw-ico kw-rf';
const PAGE_ICON = 'inline-flex items-center justify-center w-8 h-8 rounded-lg kw-btn disabled:opacity-40 kw-rf';
const SVG_CAL = renderSvgIcon('calendar', { className: 'w-2.5 h-2.5 shrink-0' });

export function renderSerpStudioMatrixCards() {
  return `        <!-- VIEW MODE 2: CARDS VIEW -->
        <template x-if="!isDetailsLoading && filteredPins && filteredPins.length > 0 && viewMode === 'cards'">
          <div class="p-5 grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-4 gap-4">
            <template x-for="(pin, idx) in paginatedPins" :key="pin.pin_id || ('sig-' + (pin.image_signature || idx))">
              <div :data-pin-id="pin.pin_id || ('sig-' + (pin.image_signature || idx))" tabindex="0" role="button"
                   @click="if (pin.pin_id) openPinInspector(pin)"
                   @keydown.enter.prevent="if (pin.pin_id) openPinInspector(pin)"
                   @keydown.space.prevent="if (pin.pin_id) openPinInspector(pin)"
                   class="p-4 rounded-2xl kw-w hover:border-slate-400 dark:hover:border-slate-600 transition group cursor-pointer flex flex-col justify-between gap-3 kw-rf">

                <div class="space-y-3">
                  <a :href="pin.pin_id ? getPinDossierUrl(pin) : (safeUrl(pin.destination_url) || '#')" @click.stop :aria-label="pin.pin_id ? ('Open Pin ' + pin.pin_id) : 'Open destination link'"
                     @mouseenter="openHoverPreview(pin.image_url, pin.title, getPrimaryRankLabel(pin), $event)"
                     @mouseleave="closeHoverPreview()"
                     class="block relative rounded-xl overflow-hidden aspect-[2/3] max-h-56 bg-slate-200 dark:bg-slate-800" :title="pin.pin_id ? 'Open Dedicated Pin Intelligence' : 'Unresolved Guest Pin'">
                    <template x-if="pin.image_url">
                      <img :src="resolvePinImageUrl(pin.image_url, '236x')" alt="" loading="lazy" class="w-full h-full object-cover group-hover:scale-105 transition duration-300" onerror="window.handlePinImgError&&window.handlePinImgError(this)">
                    </template>
                    <template x-if="!pin.is_displaced">
                      <div class="absolute top-2.5 left-2.5 flex flex-wrap items-center gap-1">
                        <template x-if="pin.is_newborn">
                          <span class="px-2 py-0.5 rounded-lg kw-em kw-n font-bold text-[10px]">NEWBORN</span>
                        </template>
                        <template x-if="pin.is_related || pin.surface === 'related' || pin.source === 'related'">
                          <span class="px-2 py-0.5 rounded-lg bg-slate-900/90 text-slate-100 kw-n font-bold text-[10px]">RELATED</span>
                        </template>
                        <template x-if="pin.rank_position != null">
                          <span class="px-2 py-0.5 rounded-lg bg-slate-950/85 text-white kw-n font-bold text-[10px]" x-text="'Auth #' + pin.rank_position"></span>
                        </template>
                        <template x-if="pin.guest_rank_position != null">
                          <span class="px-2 py-0.5 rounded-lg bg-sky-900/90 text-sky-100 kw-n font-bold text-[10px]" x-text="'Guest #' + pin.guest_rank_position"></span>
                        </template>
                      </div>
                    </template>
                    <template x-if="pin.is_displaced">
                      <div class="absolute top-2.5 left-2.5 px-2 py-0.5 rounded-lg bg-slate-950/85 text-slate-100 kw-n font-bold text-[10px] border border-slate-700 flex items-center gap-1">
                        <span x-text="'#' + (pin.catalog_rank || '—')"></span>
                        <span class="text-slate-300 text-[9px] font-normal" x-text="'(Was #' + (pin.last_known_rank ?? pin.last_known_guest_rank ?? '?') + ')'"></span>
                      </div>
                    </template>
                  </a>

                  <div class="space-y-1">
                    <a :href="pin.pin_id ? getPinDossierUrl(pin) : (safeUrl(pin.destination_url) || '#')" @click.stop class="text-xs font-semibold kw-i hover:underline line-clamp-2 leading-snug block" :title="pin.pin_id ? 'Open Dedicated Pin Intelligence' : 'Unresolved Guest Pin'" x-text="decodeText(pin.title || 'Untitled Pin')"></a>
                    <div class="flex items-center flex-wrap gap-1.5 text-[10px] kw-n"><template x-if="pin.pin_id"><a :href="externalPinterestPinUrl(pin.pin_id)" @click.stop target="_blank" rel="noopener noreferrer" class="kw-m hover:underline truncate kw-rf rounded" title="Open on Pinterest" x-text="'#' + pin.pin_id"></a></template><template x-if="!pin.pin_id"><span class="px-1.5 py-0.2 rounded text-[9px] font-semibold kw-amb shrink-0">Unresolved Guest</span></template><template x-if="pin.is_deleted||pin.metadata?.is_deleted"><span class="px-1.5 rounded text-[9px] font-semibold kw-rose shrink-0">Removed · 404</span></template>
                      <span class="px-1.5 py-0.2 rounded text-[9px] kw-n border kw-p shrink-0" x-text="formatPinCreationMethod(pin)"></span>
                      <template x-if="formatNewbornAge(pin) || formatPinAge(pin)">
                        <span class="inline-flex items-center gap-0.5 kw-m text-[9px] shrink-0" :title="'Created: ' + formatPinCreated(pin)">
                          ${SVG_CAL}
                          <span x-text="formatNewbornAge(pin) || formatPinAge(pin)"></span>
                        </span>
                      </template>
                    </div>
                    <template x-if="pin._hasVisualTags || getPinVisualTags(pin).length > 0">
                      <div class="flex flex-wrap items-center gap-1 mt-1">
                        <template x-for="vtag in (pin._cachedVisualTagsSlice || getPinVisualTags(pin).slice(0, 1))" :key="vtag">
                          <button type="button" @click.stop="filterByVisualTag(vtag)" class="px-1.5 py-0.5 rounded-md text-[9px] kw-n transition cursor-pointer border kw-rf" :class="serpTagBtnClass(vtag)" :title="'Filter by visual tag: #' + vtag">
                            <span x-text="'#' + decodeText(vtag)"></span>
                          </button>
                        </template>
                        <template x-if="(pin._extraTagsCount !== undefined ? pin._extraTagsCount : Math.max(0, getPinVisualTags(pin).length - 1)) > 0">
                          <button type="button" @click.stop="openAnnotationPopover(pin, $event)" aria-haspopup="dialog" class="px-1.5 py-0.5 rounded-md text-[9px] kw-n font-semibold kw-p kw-rf cursor-pointer" x-text="'+' + (pin._extraTagsCount !== undefined ? pin._extraTagsCount : (getPinVisualTags(pin).length - 1))"></button>
                        </template>
                      </div>
                    </template>
                  </div>
                </div>

                <div class="pt-2.5 border-t kw-b space-y-2">
                  <div class="flex items-center justify-between text-xs kw-n">
                    <div>
                      <span class="kw-m text-[10px]">Saves: </span>
                      <strong class="kw-i" x-text="formatNumber(pin.save_count ?? pin.metadata?.raw_saves)"></strong>
                    </div>
                    <span class="px-2 py-0.5 rounded text-[10px] font-semibold kw-n" :class="pinVelocityBadgeClass(pin)" x-text="formatVelocitySafe(pin.daily_save_velocity, pin)"></span>
                  </div>

                  <div class="flex items-center justify-between text-[11px] kw-m pt-1" @click.stop>
                    <span class="truncate max-w-[110px] kw-n text-[10px]" x-text="pin.clean_domain || pin.domain || 'Linkless'"></span>
                    <div class="flex items-center gap-1">
                      <template x-if="pin.is_newborn">
                        <div class="inline-flex items-center gap-1">
                          <button type="button" @click="trackNewbornPin(pin)" :disabled="newbornActionBusyId === String(pin.pin_id)" class="px-1.5 h-7 rounded-lg text-[10px] font-semibold cursor-pointer disabled:opacity-50 kw-rf" :class="isNewbornPinTracked(pin) ? 'kw-sky' : 'kw-em'" x-text="isNewbornPinTracked(pin) ? 'Tracked' : 'Track'"></button>
                          <button type="button" @click="dismissNewbornPin(pin)" :disabled="newbornActionBusyId === String(pin.pin_id)" aria-label="Dismiss newborn pin" title="Dismiss" class="${CARD_ACT} disabled:opacity-50"><i data-lucide="x" class="w-3.5 h-3.5" aria-hidden="true"></i></button>
                        </div>
                      </template>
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
          <div class="px-5 py-3.5 border-t kw-b kw-w flex flex-col sm:flex-row items-center justify-between gap-3 text-xs">
            <div class="flex items-center gap-3 kw-m kw-n text-[11px] flex-wrap">
              <div>
                <span>Showing </span>
                <span class="font-semibold kw-i" x-text="pinRangeStart"></span>
                <span> - </span>
                <span class="font-semibold kw-i" x-text="pinRangeEnd"></span>
                <span> of </span>
                <span class="font-semibold kw-i" x-text="effectivePinTotalCount"></span>
                <template x-if="serpScope === 'displaced' && !isServerDisplacedPaging && totalDisplacedCount > displacedVaultPins.length">
                  <span class="font-semibold ml-1" x-text="'(' + totalDisplacedCount + ' in vault)'"></span>
                </template>
                <template x-if="serpScope === 'all' && totalCatalogCount > allCombinedPins.length">
                  <span class="font-semibold ml-1" x-text="'(' + totalCatalogCount + ' in catalog)'"></span>
                </template>
                <span> pins</span>
              </div>

              <template x-if="selectedPinIds.length > 0">
                <span class="px-2 py-0.5 rounded-full kw-p font-semibold font-sans" x-text="selectedPinIds.length + ' selected'"></span>
              </template>

              <template x-if="!isServerDisplacedPaging && (serpScope === 'displaced' || serpScope === 'all') && totalDisplacedCount > displacedVaultPins.length">
                <button type="button" @click="loadMoreDisplacedPins()" :disabled="isLoadingMoreDisplaced"
                        class="px-2.5 py-1 rounded-lg kw-n font-semibold text-[11px] kw-btn inline-flex items-center gap-1.5 disabled:opacity-50 kw-rf">
                  <i data-lucide="download" class="w-3 h-3" :class="isLoadingMoreDisplaced ? 'animate-bounce' : ''" aria-hidden="true"></i>
                  <span x-text="isLoadingMoreDisplaced ? 'Loading...' : ('Load More Displaced (' + Math.min(500, totalDisplacedCount - displacedVaultPins.length) + ')')"></span>
                </button>
              </template>
            </div>

            <template x-if="pinTotalPages > 1">
              <div class="flex items-center gap-1">
                <button type="button" @click="setPinPage(1)" :disabled="effectivePinPage <= 1" aria-label="First page" class="${PAGE_ICON}"><i data-lucide="chevrons-left" class="w-4 h-4" aria-hidden="true"></i></button>
                <button type="button" @click="setPinPage(effectivePinPage - 1)" :disabled="effectivePinPage <= 1" aria-label="Previous page" class="${PAGE_ICON}"><i data-lucide="chevron-left" class="w-4 h-4" aria-hidden="true"></i></button>
                <div class="flex items-center gap-1 px-1">
                  <template x-for="(p, pIdx) in pinPageNumbers" :key="'pp-' + pIdx + '-' + p">
                    <div>
                      <template x-if="p === '...'"><span class="px-2 py-1 kw-m kw-n text-xs">...</span></template>
                      <template x-if="p !== '...'">
                        <button type="button" @click="setPinPage(p)" class="min-w-8 h-8 px-2 rounded-lg text-xs kw-n font-semibold transition cursor-pointer kw-rf" :class="pageBtnClass(effectivePinPage === p)" x-text="p"></button>
                      </template>
                    </div>
                  </template>
                </div>
                <button type="button" @click="setPinPage(effectivePinPage + 1)" :disabled="effectivePinPage >= pinTotalPages" aria-label="Next page" class="${PAGE_ICON}"><i data-lucide="chevron-right" class="w-4 h-4" aria-hidden="true"></i></button>
                <button type="button" @click="setPinPage(pinTotalPages)" :disabled="effectivePinPage >= pinTotalPages" aria-label="Last page" class="${PAGE_ICON}"><i data-lucide="chevrons-right" class="w-4 h-4" aria-hidden="true"></i></button>
              </div>
            </template>
          </div>
        </template>`;
}

export function renderUnresolvedGuestGemsPanel() {
  return `        <!-- UNRESOLVED GUEST GEMS (e1_* SIGNATURES) -->
        <template x-if="!isDetailsLoading && (serpScope === 'guest_only' || serpScope === 'guest_gems') && filteredUnresolvedGuestPins.length > 0">
          <div class="p-4 sm:p-5 border-t kw-b bg-slate-50/70 dark:bg-slate-950/70 space-y-3">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div class="flex items-center gap-2">
                <span class="text-xs font-semibold uppercase tracking-wider kw-t font-mono">Unresolved Guest Signatures</span>
                <span class="px-2 py-0.5 rounded-full text-[10px] kw-n font-semibold kw-sky" x-text="filteredUnresolvedGuestPins.length + ' pending ID'"></span>
              </div>
              <span class="text-[11px] kw-m">Guest-mode pins awaiting numeric Pin ID resolution</span>
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              <template x-for="u in filteredUnresolvedGuestPins" :key="u.image_signature">
                <div class="p-3 rounded-xl kw-s flex items-start gap-3">
                  <div class="w-12 h-16 rounded-lg overflow-hidden kw-p shrink-0"
                       @mouseenter="openHoverPreview(u.image_url, u.title || 'Guest Gem', u.guest_rank_position != null ? ('Guest #' + u.guest_rank_position) : 'Guest', $event)"
                       @mouseleave="closeHoverPreview()">
                    <template x-if="safeImg(u.image_url)"><img :src="safeImg(u.image_url)" alt="" class="w-full h-full object-cover" onerror="window.handlePinImgError&&window.handlePinImgError(this)"></template>
                    <template x-if="!safeImg(u.image_url)"><div class="w-full h-full flex items-center justify-center"><i data-lucide="image" class="w-3.5 h-3.5 text-slate-400" aria-hidden="true"></i></div></template>
                  </div>
                  <div class="min-w-0 flex-1 space-y-1">
                    <div class="flex flex-wrap items-center gap-1 kw-n text-[10px]">
                      <span class="px-1.5 py-0.5 rounded kw-sky font-semibold" x-text="u.guest_rank_position != null ? ('Guest #' + u.guest_rank_position) : 'Guest'"></span>
                      <span class="px-1.5 py-0.5 rounded kw-p" x-text="'Seen ' + (u.guest_seen_count || 1) + 'd'"></span>
                      <span class="px-1.5 py-0.5 rounded kw-amb">Unresolved</span>
                    </div>
                    <p class="text-xs font-semibold kw-i line-clamp-2" x-text="decodeText(u.title || 'Untitled Guest Pin')"></p>
                    <div class="flex items-center justify-between gap-2 text-[10px] kw-n kw-m">
                      <span class="truncate" x-text="u.clean_domain || u.domain || (u.creator_username ? '@' + u.creator_username : 'Pinterest')"></span>
                      <template x-if="u.destination_url && safeUrl(u.destination_url) !== '#'">
                        <a :href="safeUrl(u.destination_url)" target="_blank" rel="noopener noreferrer" aria-label="Open destination link" class="inline-flex items-center gap-0.5 kw-t hover:underline shrink-0 kw-rf rounded">
                          <span>Link</span><i data-lucide="external-link" class="w-3 h-3" aria-hidden="true"></i>
                        </a>
                      </template>
                    </div>
                  </div>
                </div>
              </template>
            </div>
          </div>
        </template>`;
}
