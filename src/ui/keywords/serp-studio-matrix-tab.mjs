/**
 * SERP Studio — Tab 1: SERP & Newborn Matrix (3-Tab Toolbar, 5 Scope Filters, Inline Newborn Controls, Table & Cards)
 */
import { renderPinRowTemplate } from '../pin-row.mjs';
import { renderSvgIcon } from '../shared/svg-icons.mjs';
import { renderSerpStudioMatrixCards, renderSerpStudioMatrixFooter } from './serp-studio-matrix-cards.mjs';
import { renderSerpStudioToolbar } from './serp-studio-matrix-toolbar.mjs';
import { renderIcon } from '../shared/pae-icon.mjs';

const SVG_CAL = renderSvgIcon('calendar', { className: 'w-2.5 h-2.5 shrink-0' });

export function renderSerpStudioMatrixTab() {
  return `${renderSerpStudioToolbar()}

      <div x-show="activeTab === 'serp'" class="space-y-0">

        <!-- Top Bulk Selection Toolbar (Extract Related Pins + Clear) -->
        <div x-show="selectedPinIds.length > 0" x-cloak class="px-4 sm:px-6 py-2.5 bg-slate-100 dark:bg-slate-950 border-b kw-b flex items-center justify-between flex-wrap gap-2 text-xs">
          <span class="kw-n font-semibold kw-i" x-text="selectedPinIds.length + ' pin(s) selected'"></span>
          <div class="flex items-center gap-2">
            <button type="button" @click="extractSelectedPinsRelated()" :disabled="isExtractingRelatedBulk"
                    class="px-3 py-1.5 rounded-xl text-xs font-semibold kw-pri inline-flex items-center gap-1.5 disabled:opacity-50 kw-rf">
              ${renderIcon('git-branch', 'w-3.5 h-3.5', `:class="isExtractingRelatedBulk ? 'animate-spin' : ''"`)}
              <span x-text="isExtractingRelatedBulk ? 'Extracting...' : 'Extract Related Pins'">Extract Related Pins</span>
            </button>
            <button type="button" @click="clearSelectedPins()" class="px-3 py-1.5 rounded-xl text-xs font-medium kw-btn kw-rf">Clear</button>
          </div>
        </div>

        <template x-if="isDetailsLoading || (serpScope === 'newborn' && isNewbornLoading && filteredPins.length === 0) || (serpScope === 'displaced' && isDisplacedLoading && filteredPins.length === 0)">
          <div class="py-16 text-center space-y-2.5">
            <div class="w-10 h-10 rounded-xl kw-p mx-auto flex items-center justify-center">
              ${renderIcon('loader-2', 'w-5 h-5 animate-spin')}
            </div>
            <p class="text-sm font-semibold kw-i" x-text="serpScope === 'newborn' ? 'Loading Newborn Discoveries...' : (serpScope === 'displaced' ? 'Loading Displaced Vault...' : 'Loading SERP Report...')"></p>
            <p class="text-xs kw-m kw-n">Calculating rank movement and 24h velocity baselines</p>
          </div>
        </template>

        <template x-if="!isDetailsLoading && !(serpScope === 'newborn' && isNewbornLoading) && !(serpScope === 'displaced' && isDisplacedLoading) && (!filteredPins || filteredPins.length === 0)">
          <div class="py-16 text-center space-y-3 max-w-md mx-auto p-4">
            <div class="w-10 h-10 rounded-xl kw-p mx-auto flex items-center justify-center">
              ${renderIcon('search', 'w-5 h-5')}
            </div>
            <h3 class="text-sm font-semibold kw-i capitalize" x-text="hasActiveSerpMatrixFilters() ? 'No Pins Match Active Filters' : (serpScope === 'newborn' ? ('No Newborn Pins for &quot;' + decodeText(selectedKeyword?.keyword || activeKeywordQuery) + '&quot;') : (serpScope === 'displaced' ? ('No Displaced Pins for &quot;' + decodeText(selectedKeyword?.keyword || activeKeywordQuery) + '&quot;') : ('No Snapshots for &quot;' + decodeText(selectedKeyword?.keyword || activeKeywordQuery) + '&quot;')))"></h3>
            <p class="text-xs kw-m" x-text="hasActiveSerpMatrixFilters() ? 'Clear or adjust the search, format, tag, domain, or creator filters to view matching pins.' : (serpScope === 'newborn' ? 'Adjust the window or stage filter, or launch a background extraction to surface fresh breakout pins.' : 'Queue a background fleet sync to index organic SERP pins for this keyword.')"></p>
            <template x-if="hasActiveSerpMatrixFilters()">
              <button type="button" @click="resetSerpMatrixFilters()" class="px-4 py-2 rounded-xl text-xs font-semibold kw-btn inline-flex items-center gap-2 mx-auto kw-rf">
                ${renderIcon('x', 'w-3.5 h-3.5')}
                <span>Reset Filters</span>
              </button>
            </template>
            <template x-if="!hasActiveSerpMatrixFilters() && serpScope === 'newborn'">
              <button type="button" @click="triggerKeywordNewbornExtract()" :disabled="isExtractingNewborn || !selectedKeyword?.id" class="px-4 py-2 rounded-xl text-xs font-semibold kw-pri inline-flex items-center gap-2 mx-auto disabled:opacity-50 kw-rf">
                ${renderIcon('sprout', 'w-3.5 h-3.5')}
                <span x-text="isExtractingNewborn ? 'Queueing...' : 'Extract Newborn'">Extract Newborn</span>
              </button>
            </template>
            <template x-if="!hasActiveSerpMatrixFilters() && serpScope !== 'newborn'">
              <button type="button" @click="rescanActiveKeyword(true)" class="px-4 py-2 rounded-xl text-xs font-semibold kw-pri inline-flex items-center gap-2 mx-auto kw-rf">
                ${renderIcon('refresh-cw', 'w-3.5 h-3.5')}
                <span x-text="'Sync Top ' + effectiveSerpTopN + ' Pins'">Sync Pins</span>
              </button>
            </template>
          </div>
        </template>

        <!-- VIEW MODE 1: TABLE VIEW -->
        <template x-if="!isDetailsLoading && filteredPins && filteredPins.length > 0 && viewMode === 'table'">
          <div class="overflow-x-auto">
            <table class="w-full text-left border-collapse">
              <thead>
                <tr class="table-sticky-header kw-w border-b kw-b text-[11px] font-semibold uppercase tracking-wider kw-m kw-n">
                  <th class="py-3 px-3 w-10 text-center">
                    <input type="checkbox" aria-label="Select all pins on page" @click="toggleSelectAllPins()"
                           :disabled="!paginatedPins.some(p => p.pin_id)"
                           :checked="paginatedPins.some(p => p.pin_id) && paginatedPins.filter(p => p.pin_id).every(p => isPinSelected(p.pin_id))"
                           class="w-3.5 h-3.5 rounded disabled:opacity-40">
                  </th>
                  <th class="py-3 px-3 w-14">Preview</th>
                  <th class="py-3 px-4 min-w-[260px]">Pin Title &amp; ID</th>
                  <th x-show="serpVisibleColumns.dual_rank" class="py-3 px-3 w-36">Dual Rank</th>
                  <th x-show="serpVisibleColumns.board" class="py-3 px-3 w-36">Board</th>
                  <th x-show="serpVisibleColumns.saves" class="py-3 px-3 w-28">Saves</th>
                  <th x-show="serpVisibleColumns.repins" class="py-3 px-3 w-28">Repins</th>
                  <th x-show="serpVisibleColumns.comments" class="py-3 px-2 w-20">Comments</th>
                  <th x-show="serpVisibleColumns.shares" class="py-3 px-2 w-20">Shares</th>
                  <th x-show="serpVisibleColumns.velocity" class="py-3 px-3 w-28">Velocity</th>
                  <th x-show="serpVisibleColumns.domain" class="py-3 px-3 w-36">Domain</th>
                </tr>
              </thead>
              <tbody class="divide-y kw-d text-xs">
                <template x-for="(pin, idx) in paginatedPins" :key="pin.pin_id || ('sig-' + (pin.image_signature || idx))">
                  ${renderPinRowTemplate({
                    pinVar: 'pin',
                    indexVar: 'idx',
                    showCheckbox: true,
                    showRank: true,
                    rankPosition: 'afterTitle',
                    showThumb: true,
                    showTitle: true,
                    showBoard: true,
                    boardPosition: 'afterTitle',
                    showDomain: false,
                    showVelocity: true,
                    velocityPosition: 'afterRepins',
                    showSaves: true,
                    showRepins: true,
                    showAge: false,
                    showActions: false,
                    onRowClick: 'if (pin.pin_id) openPinInspector(pin)',
                    rowClass: 'hover:bg-slate-50 dark:hover:bg-slate-800/40 transition group cursor-pointer',
                    checkboxHtml: `
                    <td class="py-3 px-3 text-center" @click.stop>
                      <input type="checkbox" aria-label="Select pin" :disabled="!pin.pin_id" :checked="pin.pin_id && isPinSelected(pin.pin_id)" @click="if (pin.pin_id) togglePinSelection(pin.pin_id)"
                             class="w-3.5 h-3.5 rounded disabled:opacity-40">
                    </td>`,
                    thumbHtml: `
                    <td class="py-3 px-3">
                      <template x-if="pin.pin_id || (pin.destination_url && safeUrl(pin.destination_url) !== '#')">
                        <a :href="pin.pin_id ? getPinDossierUrl(pin) : safeUrl(pin.destination_url)" :target="pin.pin_id ? '_self' : '_blank'" :rel="pin.pin_id ? null : 'noopener noreferrer'" @click.stop :aria-label="pin.pin_id ? ('Open Pin ' + pin.pin_id) : 'Open destination link'"
                           @mouseenter="openHoverPreview(pin.image_url, pin.title, getPrimaryRankLabel(pin), $event)"
                           @mouseleave="closeHoverPreview()"
                           @focus="openHoverPreview(pin.image_url, pin.title, getPrimaryRankLabel(pin), $event)"
                           @blur="closeHoverPreview()"
                           class="relative group/img shrink-0 block kw-rf rounded-lg" :title="pin.pin_id ? 'Open Dedicated Pin Intelligence' : 'Unresolved Guest Pin'">
                          <template x-if="pin.image_url">
                            <img :src="resolvePinImageUrl(pin.image_url, '236x')" alt="" loading="lazy" class="w-10 h-14 rounded-lg object-cover border kw-b group-hover/img:scale-105 transition" onerror="window.handlePinImgError&&window.handlePinImgError(this)">
                          </template>
                          <template x-if="!pin.image_url">
                            <div class="w-10 h-14 rounded-lg kw-p flex items-center justify-center">${renderIcon('image', 'w-3.5 h-3.5')}</div>
                          </template>
                        </a>
                      </template>
                      <template x-if="!pin.pin_id && (!pin.destination_url || safeUrl(pin.destination_url) === '#')">
                        <div class="relative shrink-0 block rounded-lg" title="Unresolved Guest Pin (awaiting Pin ID)">
                          <template x-if="pin.image_url">
                            <img :src="resolvePinImageUrl(pin.image_url, '236x')" alt="" loading="lazy" class="w-10 h-14 rounded-lg object-cover border kw-b" onerror="window.handlePinImgError&&window.handlePinImgError(this)">
                          </template>
                          <template x-if="!pin.image_url">
                            <div class="w-10 h-14 rounded-lg kw-p flex items-center justify-center">${renderIcon('image', 'w-3.5 h-3.5')}</div>
                          </template>
                        </div>
                      </template>
                    </td>`,
                    titleHtml: `
                    <td class="py-3 px-4 min-w-[260px]">
                      <div class="space-y-1">
                        <template x-if="pin.pin_id || (pin.destination_url && safeUrl(pin.destination_url) !== '#')">
                          <a :href="pin.pin_id ? getPinDossierUrl(pin) : safeUrl(pin.destination_url)" :target="pin.pin_id ? '_self' : '_blank'" :rel="pin.pin_id ? null : 'noopener noreferrer'" @click.stop class="font-semibold kw-i hover:underline line-clamp-2 block" x-text="decodeText(pin.title || 'Untitled Pin')"></a>
                        </template>
                        <template x-if="!pin.pin_id && (!pin.destination_url || safeUrl(pin.destination_url) === '#')">
                          <span class="font-semibold kw-i line-clamp-2 block" x-text="decodeText(pin.title || 'Untitled Guest Pin')"></span>
                        </template>
                        <div class="flex items-center flex-wrap gap-1.5 text-[10px] kw-m kw-n">
                          <template x-if="pin.pin_id"><a :href="externalPinterestPinUrl(pin.pin_id)" @click.stop target="_blank" rel="noopener noreferrer" class="hover:underline truncate kw-rf rounded" title="Open on Pinterest" x-text="'#' + pin.pin_id"></a></template>
                          <template x-if="!pin.pin_id"><span class="px-1.5 py-0.2 rounded text-[9px] font-semibold kw-amb shrink-0">Unresolved Guest</span></template>
                          <template x-if="pin.is_newborn"><span class="px-1.5 py-0.2 rounded text-[9px] font-semibold kw-em shrink-0">NEWBORN</span></template><template x-if="pin.is_deleted||pin.metadata?.is_deleted"><span class="px-1.5 rounded text-[9px] font-semibold kw-rose shrink-0">Removed · 404</span></template>
                          <template x-if="pin.is_related || pin.surface === 'related' || pin.source === 'related'">
                            <span class="px-1.5 py-0.2 rounded text-[9px] font-semibold kw-p shrink-0">Related</span>
                          </template>
                          <span class="px-1.5 py-0.2 rounded text-[9px] kw-n border kw-p shrink-0" x-text="formatPinCreationMethod(pin)"></span>
                          <template x-if="getPinCreatedDate(pin) || pin.age_days != null || pin.pin_age_days != null">
                            <span class="inline-flex items-center gap-0.5 text-[9px] shrink-0" :title="'Created: ' + formatPinCreated(pin)">
                              ${SVG_CAL}
                              <span x-text="formatNewbornAge(pin) || formatPinCreated(pin)"></span>
                            </span>
                          </template>
                          <template x-if="pin.is_newborn">
                            <span class="inline-flex items-center gap-1" @click.stop>
                              <button type="button" @click="trackNewbornPin(pin)" :disabled="newbornActionBusyId === String(pin.pin_id)" :aria-label="isNewbornPinTracked(pin) ? 'Untrack newborn pin' : 'Track newborn pin'" class="px-1.5 py-0.2 rounded text-[9px] font-semibold cursor-pointer disabled:opacity-50 kw-rf" :class="isNewbornPinTracked(pin) ? 'kw-sky' : 'kw-em'" x-text="isNewbornPinTracked(pin) ? 'Tracked' : 'Track'"></button>
                              <button type="button" @click="dismissNewbornPin(pin)" :disabled="newbornActionBusyId === String(pin.pin_id)" aria-label="Dismiss newborn pin" title="Dismiss Newborn Pin" class="inline-flex items-center justify-center w-4 h-4 rounded kw-ico disabled:opacity-50 kw-rf">${renderIcon('x', 'w-2.5 h-2.5')}</button>
                            </span>
                          </template>
                        </div>
                        <template x-if="serpVisibleColumns.annotations && (pin._hasVisualTags || getPinVisualTags(pin).length > 0)">
                          <div class="flex flex-wrap items-center gap-1 mt-1">
                            <template x-for="vtag in (pin._cachedVisualTagsSlice || getPinVisualTags(pin).slice(0, 1))" :key="vtag">
                              <button type="button" @click.stop="filterByVisualTag(vtag)" class="px-1.5 py-0.5 rounded-md text-[9px] kw-n transition cursor-pointer inline-flex items-center gap-1 border kw-rf" :class="serpTagBtnClass(vtag)" :title="'Filter by visual tag: #' + vtag">
                                <span x-text="'#' + decodeText(vtag)"></span>
                                <template x-if="getTagFrequency(vtag) > 1"><span class="text-[8px] opacity-75" x-text="getTagFrequency(vtag) + 'x'"></span></template>
                              </button>
                            </template>
                            <template x-if="(pin._extraTagsCount ?? Math.max(0, getPinVisualTags(pin).length - 1)) > 0">
                              <button type="button" @click.stop="openAnnotationPopover(pin, $event)" aria-haspopup="dialog" :aria-expanded="annotationPopover.open && annotationPopover.pinId === getPinRowKey(pin)" class="px-1.5 py-0.5 rounded-md text-[9px] kw-n font-semibold kw-p kw-rf cursor-pointer" :title="'Show ' + (pin._extraTagsCount ?? (getPinVisualTags(pin).length - 1)) + ' more annotations'" x-text="'+' + (pin._extraTagsCount ?? (getPinVisualTags(pin).length - 1))"></button>
                            </template>
                          </div>
                        </template>
                      </div>
                    </td>`,
                    rankHtml: `
                    <td x-show="serpVisibleColumns.dual_rank" class="py-3 px-3 kw-n font-semibold">
                      <template x-if="pin.is_newborn_only">
                        <div class="flex flex-col gap-1">
                          <div class="flex flex-wrap items-center gap-1">
                            <span class="px-1.5 py-0.5 rounded-md text-[10px] kw-em font-semibold">Newborn</span>
                            <span class="px-1.5 py-0.5 rounded-md text-[10px] kw-p" x-text="formatNewbornSurface(pin)"></span>
                          </div>
                          <span class="text-[9px] capitalize px-1.5 py-0.2 rounded border w-fit" :class="newbornStageBadgeClass(pin.newborn_stage || pin.stage)" x-text="isNewbornPinTracked(pin) ? 'tracked' : (pin.newborn_stage || pin.stage || 'discovered')"></span>
                        </div>
                      </template>
                      <template x-if="!pin.is_newborn_only && !pin.is_displaced">
                        <div class="flex flex-col gap-1">
                          <div class="flex flex-wrap items-center gap-1">
                            <template x-if="isPinInGrace(pin)">
                              <span class="px-1.5 py-0.5 rounded-md text-[10px] kw-amb font-semibold" title="Temporarily absent from latest scan; holding in active SERP before vaulting" x-text="getGraceLabel(pin)"></span>
                            </template>
                            <template x-if="!isPinInGrace(pin) && pin.rank_position != null">
                              <span class="px-1.5 py-0.5 rounded-md text-[10px] border" :class="pinAuthRankBadgeClass(pin.rank_position)" x-text="'Auth #' + pin.rank_position"></span>
                            </template>
                            <template x-if="!isPinInGrace(pin) && pin.guest_rank_position != null">
                              <span class="px-1.5 py-0.5 rounded-md text-[10px] kw-sky" :title="pin.guest_seen_count ? ('Guest seen ' + pin.guest_seen_count + 'd') : 'Guest SERP rank'" x-text="'Guest #' + pin.guest_rank_position"></span>
                            </template>
                            <template x-if="!isPinInGrace(pin) && pin.rank_position == null && pin.guest_rank_position == null">
                              <span class="px-1.5 py-0.5 rounded-md text-[10px] kw-p" x-text="getPrimaryRankLabel(pin)"></span>
                            </template>
                          </div>
                          <div class="flex flex-wrap items-center gap-1 text-[9px]">
                            <template x-if="!isPinInGrace(pin) && pin.rank_position == null && pin.guest_rank_position != null"><span class="px-1 py-0.2 rounded kw-sky">Guest Gem</span></template>
                            <template x-if="!isPinInGrace(pin) && pin.prev_rank_position == null && pin.prev_guest_rank_position == null && (pin.rank_position != null || pin.guest_rank_position != null)"><span class="px-1 py-0.2 rounded kw-p">NEW</span></template>
                            <template x-if="!isPinInGrace(pin) && (pin.prev_rank_position != null || pin.prev_guest_rank_position != null) && getPinRankMovement(pin) > 0"><span class="text-emerald-700 dark:text-emerald-400 font-semibold" x-text="'+' + getPinRankMovement(pin)"></span></template>
                            <template x-if="!isPinInGrace(pin) && (pin.prev_rank_position != null || pin.prev_guest_rank_position != null) && getPinRankMovement(pin) < 0"><span class="kw-m" x-text="String(getPinRankMovement(pin))"></span></template>
                            <template x-if="!isPinInGrace(pin) && pin.guest_seen_count > 0 && pin.guest_rank_position != null"><span class="kw-m" x-text="pin.guest_seen_count + 'd'"></span></template>
                            <template x-if="!isPinInGrace(pin) && pin.guest_rank_position == null && pin.last_known_guest_rank != null"><span class="kw-m" x-text="'Prev G#' + pin.last_known_guest_rank"></span></template>
                          </div>
                        </div>
                      </template>
                      <template x-if="!pin.is_newborn_only && pin.is_displaced">
                        <div class="flex flex-col gap-1">
                          <div class="flex items-center gap-1.5 flex-wrap">
                            <span class="px-2 py-0.5 rounded-lg kw-p text-xs" x-text="getVaultLabel(pin,'origin')"></span>
                            <template x-if="getVaultLabel(pin)"><span class="px-1.5 py-0.5 rounded-md kw-p text-[10px]" x-text="getVaultLabel(pin)"></span></template>
                          </div>
                          <template x-if="pin.is_deleted||pin.is_unresolved_guest"><span class="text-[9px] px-1 rounded font-semibold w-fit" :class="pin.is_deleted?'kw-rose':'kw-amb'" x-text="pin.is_deleted?'Removed · 404':'Unresolved Guest'"></span></template>
                        </div>
                      </template>
                    </td>`,
                    boardHtml: `
                    <td x-show="serpVisibleColumns.board" class="py-3 px-3">
                      <span class="text-xs kw-t truncate max-w-[130px] block" :title="decodeText(pin.board_name || pin.metadata?.board_name || 'General Board')" x-text="decodeText(pin.board_name || pin.metadata?.board_name || '—')"></span>
                    </td>`,
                    savesHtml: `
                    <td x-show="serpVisibleColumns.saves" class="py-3 px-3 kw-n">
                      <div class="font-semibold kw-i" x-text="formatNumber(pin.save_count ?? pin.metadata?.raw_saves)"></div>
                    </td>`,
                    repinsHtml: `
                    <td x-show="serpVisibleColumns.repins" class="py-3 px-3 kw-n">
                      <div class="font-semibold kw-t" x-text="formatNumber(pin.repin_count ?? pin.metadata?.repin_count)"></div>
                    </td>`,
                    extraCellsAfterRepins: `
                    <td x-show="serpVisibleColumns.comments" class="py-3 px-2 kw-n kw-m" x-text="pin.comment_count ?? '—'"></td>
                    <td x-show="serpVisibleColumns.shares" class="py-3 px-2 kw-n kw-m" x-text="pin.share_count ?? '—'"></td>`,
                    velocityHtml: `
                    <td x-show="serpVisibleColumns.velocity" class="py-3 px-3 kw-n">
                      <span class="px-2 py-0.5 rounded-lg text-xs font-semibold block w-fit" :class="pinVelocityBadgeClass(pin)" x-text="formatVelocitySafe(pin.daily_save_velocity, pin)"></span>
                    </td>`,
                    extraCellsBeforeActions: `
                    <td x-show="serpVisibleColumns.domain" class="py-3 px-3">
                      <span class="text-xs kw-n kw-m truncate max-w-[130px] block" :title="pin.clean_domain || pin.domain || ''" x-text="pin.clean_domain || pin.domain || '—'"></span>
                    </td>`
                  })}
                </template>
              </tbody>
            </table>
          </div>
        </template>

${renderSerpStudioMatrixCards()}

${renderSerpStudioMatrixFooter()}

      </div>`;
}
