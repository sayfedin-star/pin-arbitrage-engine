/**
 * SERP Studio — Tab 1: SERP & Newborn Matrix (3-Tab Toolbar, 5 Scope Filters, Inline Newborn Controls, Table & Cards)
 */
import { renderPinRowTemplate } from '../pin-row.mjs';
import { renderSvgIcon } from '../shared/svg-icons.mjs';
import { renderSerpStudioMatrixCards, renderSerpStudioMatrixFooter, renderUnresolvedGuestGemsPanel } from './serp-studio-matrix-cards.mjs';

const CHIP_X = 'inline-flex items-center justify-center w-5 h-5 rounded kw-ico kw-rf';
const TAB_BTN = 'px-3 py-2 rounded-xl text-xs font-semibold inline-flex items-center gap-2 cursor-pointer kw-rf';
const SCOPE_BTN = 'px-3 py-1.5 rounded-xl text-xs font-semibold cursor-pointer inline-flex items-center gap-1.5 border kw-rf';
const NB_PILL = 'px-2.5 py-1 rounded-lg text-[11px] font-medium border kw-rf kw-n';
const SEL_CLS = 'px-2.5 py-1.5 rounded-xl kw-s kw-t text-xs font-medium cursor-pointer kw-rf';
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
              <i data-lucide="git-branch" class="w-3.5 h-3.5" :class="isExtractingRelatedBulk ? 'animate-spin' : ''" aria-hidden="true"></i>
              <span x-text="isExtractingRelatedBulk ? 'Extracting...' : 'Extract Related Pins'">Extract Related Pins</span>
            </button>
            <button type="button" @click="clearSelectedPins()" class="px-3 py-1.5 rounded-xl text-xs font-medium kw-btn kw-rf">Clear</button>
          </div>
        </div>

        <template x-if="isDetailsLoading || (serpScope === 'newborn' && isNewbornLoading && filteredPins.length === 0) || (serpScope === 'displaced' && isDisplacedLoading && filteredPins.length === 0)">
          <div class="py-16 text-center space-y-2.5">
            <div class="w-10 h-10 rounded-xl kw-p mx-auto flex items-center justify-center">
              <i data-lucide="loader-2" class="w-5 h-5 animate-spin" aria-hidden="true"></i>
            </div>
            <p class="text-sm font-semibold kw-i" x-text="serpScope === 'newborn' ? 'Loading Newborn Discoveries...' : (serpScope === 'displaced' ? 'Loading Displaced Vault...' : 'Loading SERP Report...')"></p>
            <p class="text-xs kw-m kw-n">Calculating rank movement and 24h velocity baselines</p>
          </div>
        </template>

        <template x-if="!isDetailsLoading && !(serpScope === 'newborn' && isNewbornLoading) && !(serpScope === 'displaced' && isDisplacedLoading) && (!filteredPins || filteredPins.length === 0) && !((serpScope === 'guest_only' || serpScope === 'guest_gems') && filteredUnresolvedGuestPins.length > 0)">
          <div class="py-16 text-center space-y-3 max-w-md mx-auto p-4">
            <div class="w-10 h-10 rounded-xl kw-p mx-auto flex items-center justify-center">
              <i data-lucide="search" class="w-5 h-5" aria-hidden="true"></i>
            </div>
            <h3 class="text-sm font-semibold kw-i capitalize" x-text="serpScope === 'newborn' ? ('No Newborn Pins for &quot;' + decodeText(selectedKeyword?.keyword || activeKeywordQuery) + '&quot;') : ('No Snapshots for &quot;' + decodeText(selectedKeyword?.keyword || activeKeywordQuery) + '&quot;')"></h3>
            <p class="text-xs kw-m" x-text="serpScope === 'newborn' ? 'Adjust the window or stage filter, or launch a background extraction to surface fresh breakout pins.' : 'Queue a background fleet sync to index organic SERP pins for this keyword.'"></p>
            <template x-if="serpScope === 'newborn'">
              <button type="button" @click="triggerKeywordNewbornExtract()" :disabled="isExtractingNewborn || !selectedKeyword?.id" class="px-4 py-2 rounded-xl text-xs font-semibold kw-pri inline-flex items-center gap-2 mx-auto disabled:opacity-50 kw-rf">
                <i data-lucide="sprout" class="w-3.5 h-3.5" aria-hidden="true"></i>
                <span x-text="isExtractingNewborn ? 'Queueing...' : 'Extract Newborn'">Extract Newborn</span>
              </button>
            </template>
            <template x-if="serpScope !== 'newborn'">
              <button type="button" @click="rescanActiveKeyword(true)" class="px-4 py-2 rounded-xl text-xs font-semibold kw-pri inline-flex items-center gap-2 mx-auto kw-rf">
                <i data-lucide="refresh-cw" class="w-3.5 h-3.5" aria-hidden="true"></i>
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
                           :checked="paginatedPins.length > 0 && paginatedPins.every(p => isPinSelected(p.pin_id))"
                           class="w-3.5 h-3.5 rounded">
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
                      <a :href="pin.pin_id ? getPinDossierUrl(pin) : (safeUrl(pin.destination_url) || '#')" @click.stop :aria-label="pin.pin_id ? ('Open Pin ' + pin.pin_id) : 'Open destination link'"
                         @mouseenter="openHoverPreview(pin.image_url, pin.title, getPrimaryRankLabel(pin), $event)"
                         @mouseleave="closeHoverPreview()"
                         @focus="openHoverPreview(pin.image_url, pin.title, getPrimaryRankLabel(pin), $event)"
                         @blur="closeHoverPreview()"
                         class="relative group/img shrink-0 block kw-rf rounded-lg" :title="pin.pin_id ? 'Open Dedicated Pin Intelligence' : 'Unresolved Guest Pin'">
                        <template x-if="pin.image_url">
                          <img :src="resolvePinImageUrl(pin.image_url, '236x')" alt="" loading="lazy" class="w-10 h-14 rounded-lg object-cover border kw-b group-hover/img:scale-105 transition" onerror="window.handlePinImgError&&window.handlePinImgError(this)">
                        </template>
                        <template x-if="!pin.image_url">
                          <div class="w-10 h-14 rounded-lg kw-p flex items-center justify-center"><i data-lucide="image" class="w-3.5 h-3.5" aria-hidden="true"></i></div>
                        </template>
                      </a>
                    </td>`,
                    titleHtml: `
                    <td class="py-3 px-4 min-w-[260px]">
                      <div class="space-y-1">
                        <a :href="pin.pin_id ? getPinDossierUrl(pin) : (safeUrl(pin.destination_url) || '#')" @click.stop class="font-semibold kw-i hover:underline line-clamp-2 block" x-text="decodeText(pin.title || 'Untitled Pin')"></a>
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
                              <button type="button" @click="dismissNewbornPin(pin)" :disabled="newbornActionBusyId === String(pin.pin_id)" aria-label="Dismiss newborn pin" title="Dismiss Newborn Pin" class="inline-flex items-center justify-center w-4 h-4 rounded kw-ico disabled:opacity-50 kw-rf"><i data-lucide="x" class="w-2.5 h-2.5" aria-hidden="true"></i></button>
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
                              <button type="button" @click.stop="openAnnotationPopover(pin, $event)" aria-haspopup="dialog" :aria-expanded="annotationPopover.open && annotationPopover.pinId === String(pin.pin_id)" class="px-1.5 py-0.5 rounded-md text-[9px] kw-n font-semibold kw-p kw-rf cursor-pointer" :title="'Show ' + (pin._extraTagsCount ?? (getPinVisualTags(pin).length - 1)) + ' more annotations'" x-text="'+' + (pin._extraTagsCount ?? (getPinVisualTags(pin).length - 1))"></button>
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
                            <template x-if="pin.rank_position != null">
                              <span class="px-1.5 py-0.5 rounded-md text-[10px] border" :class="pinAuthRankBadgeClass(pin.rank_position)" x-text="'Auth #' + pin.rank_position"></span>
                            </template>
                            <template x-if="pin.guest_rank_position != null">
                              <span class="px-1.5 py-0.5 rounded-md text-[10px] kw-sky" :title="pin.guest_seen_count ? ('Guest seen ' + pin.guest_seen_count + 'd') : 'Guest SERP rank'" x-text="'Guest #' + pin.guest_rank_position"></span>
                            </template>
                            <template x-if="pin.rank_position == null && pin.guest_rank_position == null">
                              <span class="px-1.5 py-0.5 rounded-md text-[10px] kw-p" x-text="getPrimaryRankLabel(pin)"></span>
                            </template>
                          </div>
                          <div class="flex flex-wrap items-center gap-1 text-[9px]">
                            <template x-if="pin.rank_position == null && pin.guest_rank_position != null"><span class="px-1 py-0.2 rounded kw-sky">Guest Gem</span></template>
                            <template x-if="pin.prev_rank_position == null && pin.prev_guest_rank_position == null && (pin.rank_position != null || pin.guest_rank_position != null)"><span class="px-1 py-0.2 rounded kw-p">NEW</span></template>
                            <template x-if="(pin.prev_rank_position != null || pin.prev_guest_rank_position != null) && getPinRankMovement(pin) > 0"><span class="text-emerald-700 dark:text-emerald-400 font-semibold" x-text="'+' + getPinRankMovement(pin)"></span></template>
                            <template x-if="(pin.prev_rank_position != null || pin.prev_guest_rank_position != null) && getPinRankMovement(pin) < 0"><span class="kw-m" x-text="String(getPinRankMovement(pin))"></span></template>
                            <template x-if="pin.guest_seen_count > 0 && pin.guest_rank_position != null"><span class="kw-m" x-text="pin.guest_seen_count + 'd'"></span></template>
                            <template x-if="pin.guest_rank_position == null && pin.last_known_guest_rank != null"><span class="kw-m" x-text="'Prev G#' + pin.last_known_guest_rank"></span></template>
                          </div>
                        </div>
                      </template>
                      <template x-if="!pin.is_newborn_only && pin.is_displaced">
                        <div class="flex flex-col gap-1">
                          <div class="flex items-center gap-1.5 flex-wrap">
                            <span class="px-2 py-0.5 rounded-lg kw-p text-xs" x-text="'#' + (pin.catalog_rank || (effectiveSerpTopN + (getPinGlobalIndex(idx) + 1)))"></span>
                            <span class="px-1.5 py-0.5 rounded-md kw-p text-[10px]" x-text="'Was #' + (pin.last_known_rank ?? pin.last_known_guest_rank ?? pin.rank_position ?? '?')"></span>
                          </div>
                          <span class="text-[9px]" :class="pin.is_deleted?'px-1 rounded font-semibold kw-rose w-fit':(pin.is_unresolved_guest?'px-1 rounded font-semibold kw-amb w-fit':'kw-m')" x-text="pin.is_deleted?'Removed · 404':(pin.is_unresolved_guest?'Unresolved Guest':('Vault · '+(pin.status||'displaced')))"></span>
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
                      <span class="text-xs kw-n kw-m truncate max-w-[130px] block" x-text="pin.clean_domain || pin.domain || '—'"></span>
                    </td>`
                  })}
                </template>
              </tbody>
            </table>
          </div>
        </template>

${renderSerpStudioMatrixCards()}

${renderUnresolvedGuestGemsPanel()}

${renderSerpStudioMatrixFooter()}

      </div>`;
}

function renderSerpStudioToolbar() {
  return `      <div class="px-4 sm:px-6 py-3.5 border-b kw-b flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div class="flex flex-wrap items-center gap-1.5" role="tablist" aria-label="SERP Studio sections">
          <button type="button" role="tab" :aria-selected="activeTab === 'serp'" @click="setStudioTab('serp')" class="${TAB_BTN}" :class="serpTabBtnClass('serp')">
            <i data-lucide="list-ordered" class="w-4 h-4" aria-hidden="true"></i><span>SERP &amp; Newborn Matrix</span>
            <span class="px-1.5 py-0.2 rounded-full text-[10px] kw-n font-semibold" :class="serpTabBadgeClass('serp')" x-text="filteredPins.length || 0"></span>
          </button>
          <button type="button" role="tab" :aria-selected="activeTab === 'promoted'" @click="setStudioTab('promoted')" class="${TAB_BTN}" :class="serpTabBtnClass('promoted')">
            <i data-lucide="megaphone" class="w-4 h-4" aria-hidden="true"></i><span>Promoted Ads</span>
            <span class="px-1.5 py-0.2 rounded-full text-[10px] kw-n font-semibold" :class="serpTabBadgeClass('promoted', 'amber')" x-text="promotedTabCount"></span>
          </button>
          <button type="button" role="tab" :aria-selected="activeTab === 'intelligence'" @click="setStudioTab('intelligence')" class="${TAB_BTN}" :class="serpTabBtnClass('intelligence')">
            <i data-lucide="sparkles" class="w-4 h-4" aria-hidden="true"></i><span>Taxonomy &amp; Trend Intelligence</span>
            <span class="px-1.5 py-0.2 rounded-full text-[10px] kw-n font-semibold" :class="serpTabBadgeClass('intelligence')" x-text="trendsData?.current_index != null ? trendsData.current_index + '/100' : '52w'"></span>
          </button>
        </div>

        <div class="flex flex-wrap items-center gap-2 self-start md:self-auto shrink-0" x-show="activeTab === 'serp'">
          <div x-show="viewMode === 'table'" class="relative" @click.outside="isSerpColumnsOpen = false" @keydown.escape.window="isSerpColumnsOpen = false">
            <button type="button" @click="isSerpColumnsOpen = !isSerpColumnsOpen" aria-haspopup="menu" :aria-expanded="isSerpColumnsOpen" aria-label="Toggle SERP table columns" class="px-2.5 py-1.5 rounded-xl kw-btn text-xs font-semibold inline-flex items-center gap-1.5 kw-rf">
              <i data-lucide="columns-3" class="w-3.5 h-3.5 kw-m" aria-hidden="true"></i><span>Columns</span>
              <template x-if="hiddenSerpColumnCount > 0"><span class="px-1.5 py-0.2 rounded-full text-[10px] kw-n kw-p" x-text="'-' + hiddenSerpColumnCount"></span></template>
            </button>
            <div x-show="isSerpColumnsOpen" x-cloak role="menu" aria-label="SERP Matrix columns" class="absolute right-0 mt-2 w-56 rounded-xl kw-s shadow-xl p-2 space-y-0.5 z-40 text-xs">
              <div class="px-2 py-1.5 text-[10px] kw-n uppercase kw-m border-b kw-b flex items-center justify-between">
                <span>SERP Columns</span>
                <button type="button" @click="resetSerpColumns()" class="kw-i underline cursor-pointer kw-rf">Reset</button>
              </div>
              <template x-for="col in serpColumnDefinitions" :key="col.key">
                <label class="flex items-center justify-between px-2 py-1.5 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer">
                  <span class="flex items-center gap-2">
                    <input type="checkbox" :checked="Boolean(serpVisibleColumns[col.key])" :disabled="col.required" @change="toggleSerpColumn(col.key)" class="w-3.5 h-3.5 rounded">
                    <span class="text-xs kw-t" x-text="col.label"></span>
                  </span>
                  <span x-show="!serpVisibleColumns[col.key]" class="text-[10px] kw-n kw-m">Hidden</span>
                </label>
              </template>
            </div>
          </div>

          <div class="flex items-center p-1 rounded-xl kw-w">
            <button type="button" @click="viewMode = 'table'" aria-label="Table view" class="px-2.5 py-1 rounded-lg text-xs font-semibold inline-flex items-center gap-1 cursor-pointer kw-rf" :class="viewMode === 'table' ? 'kw-pri' : 'kw-m'" title="Table View">
              <i data-lucide="table" class="w-3.5 h-3.5" aria-hidden="true"></i><span class="hidden sm:inline">Table</span>
            </button>
            <button type="button" @click="viewMode = 'cards'" aria-label="Cards view" class="px-2.5 py-1 rounded-lg text-xs font-semibold inline-flex items-center gap-1 cursor-pointer kw-rf" :class="viewMode === 'cards' ? 'kw-pri' : 'kw-m'" title="Cards Grid View">
              <i data-lucide="layout-grid" class="w-3.5 h-3.5" aria-hidden="true"></i><span class="hidden sm:inline">Cards</span>
            </button>
          </div>
        </div>
      </div>

      <div x-show="activeTab === 'serp'" class="px-4 sm:px-6 py-3 border-b kw-b kw-w flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div class="flex flex-wrap items-center gap-1.5">
          <button type="button" @click="setSerpScope('all')" class="${SCOPE_BTN}" :class="serpScopeBtnClass('all')" :title="'Showing ' + allCombinedPins.length + ' of ' + totalCatalogCount + ' total pins'">
            <span>All Pins</span>
            <span class="px-1.5 py-0.2 rounded-full text-[10px] kw-n" :class="serpScopeBadgeClass('all')" x-text="totalCatalogCount > allCombinedPins.length ? (allCombinedPins.length + ' / ' + totalCatalogCount) : totalCatalogCount"></span>
          </button>
          <button type="button" @click="setSerpScope('active')" class="${SCOPE_BTN}" :class="serpScopeBtnClass('active')">
            <span>Active SERP</span>
            <span class="px-1.5 py-0.2 rounded-full text-[10px] kw-n" :class="serpScopeBadgeClass('active')" x-text="(selectedKeywordDetails?.current_pins || []).length"></span>
          </button>
          <button type="button" @click="setSerpScope('guest_only')" class="${SCOPE_BTN}" :class="serpScopeBtnClass('guest_only', 'sky')" title="Guest-only SERP pins and unresolved Guest image signatures">
            <span>Guest Gems</span>
            <span class="px-1.5 py-0.2 rounded-full text-[10px] kw-n" :class="serpScopeBadgeClass('guest_only', 'sky')" x-text="guestGemPinsCount"></span>
          </button>
          <button type="button" @click="setSerpScope('newborn')" class="${SCOPE_BTN}" :class="serpScopeBtnClass('newborn', 'emerald')" title="Freshly discovered Newborn breakout pins linked to this keyword">
            <span>Newborn</span>
            <span class="px-1.5 py-0.2 rounded-full text-[10px] kw-n" :class="serpScopeBadgeClass('newborn', 'emerald')" x-text="newbornScopedCount"></span>
          </button>
          <button type="button" @click="setSerpScope('displaced')" class="${SCOPE_BTN}" :class="serpScopeBtnClass('displaced')">
            <span>Displaced Vault</span>
            <span class="px-1.5 py-0.2 rounded-full text-[10px] kw-n" :class="serpScopeBadgeClass('displaced')" x-text="totalDisplacedCount > displacedVaultPins.length ? (displacedVaultPins.length + ' / ' + totalDisplacedCount) : totalDisplacedCount"></span>
          </button>

          <template x-if="activeVisualTagFilter">
            <div class="inline-flex items-center gap-1 px-2.5 py-1 rounded-xl kw-p text-xs">
              <span class="font-semibold kw-n" x-text="'Tag: #' + decodeText(activeVisualTagFilter)"></span>
              <button type="button" @click="activeVisualTagFilter = ''; pinPage = 1" aria-label="Clear visual tag filter" class="${CHIP_X}"><i data-lucide="x" class="w-3 h-3" aria-hidden="true"></i></button>
            </div>
          </template>
          <template x-if="activeVisualTagPair">
            <div class="inline-flex items-center gap-1 px-2.5 py-1 rounded-xl kw-p text-xs">
              <span class="font-semibold kw-n" x-text="'Pattern: #' + decodeText(activeVisualTagPair.tagA) + ' + #' + decodeText(activeVisualTagPair.tagB) + (activeVisualTagPair.extraTags?.length ? (' + #' + decodeText(activeVisualTagPair.extraTags[0])) : '')"></span>
              <button type="button" @click="activeVisualTagPair = null; pinPage = 1" aria-label="Clear visual tag pattern filter" class="${CHIP_X}"><i data-lucide="x" class="w-3 h-3" aria-hidden="true"></i></button>
            </div>
          </template>
          <template x-if="activeDomainFilter">
            <div class="inline-flex items-center gap-1 px-2.5 py-1 rounded-xl kw-p text-xs">
              <span class="font-semibold kw-n" x-text="'Domain: ' + activeDomainFilter"></span>
              <button type="button" @click="activeDomainFilter = ''; pinPage = 1" aria-label="Clear domain filter" class="${CHIP_X}"><i data-lucide="x" class="w-3 h-3" aria-hidden="true"></i></button>
            </div>
          </template>
          <template x-if="activeCreatorFilter">
            <div class="inline-flex items-center gap-1 px-2.5 py-1 rounded-xl kw-p text-xs">
              <span class="font-semibold kw-n" x-text="'Creator: @' + activeCreatorFilter"></span>
              <button type="button" @click="activeCreatorFilter = ''; pinPage = 1" aria-label="Clear creator filter" class="${CHIP_X}"><i data-lucide="x" class="w-3 h-3" aria-hidden="true"></i></button>
            </div>
          </template>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <div class="relative">
            <i data-lucide="search" class="w-3.5 h-3.5 kw-m absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" aria-hidden="true"></i>
            <input type="text" x-model="pinSearch" @input="pinPage = 1" aria-label="Filter SERP pins by title, creator, or domain" placeholder="Filter title, creator, domain..." class="w-44 sm:w-52 pl-8 pr-7 py-1.5 text-xs rounded-xl kw-s kw-i kw-rf">
            <button type="button" x-show="pinSearch" @click="pinSearch = ''; pinPage = 1" aria-label="Clear pin filter" class="absolute right-2 top-1/2 -translate-y-1/2 inline-flex items-center justify-center w-6 h-6 rounded kw-ico kw-rf"><i data-lucide="x" class="w-3 h-3" aria-hidden="true"></i></button>
          </div>
          <select x-model="formatFilter" @change="pinPage = 1" aria-label="Filter pin format" class="${SEL_CLS}">
            <option value="ALL">All Formats</option>
            <option value="STANDARD IMAGE">Standard Image</option>
            <option value="VIDEO PIN">Video Pin</option>
            <option value="IDEA PIN">Idea Pin</option>
            <option value="PRODUCT PIN">Product Pin</option>
            <option value="CAROUSEL">Carousel</option>
          </select>
          <select x-model="pinSort" @change="pinPage = 1" aria-label="Sort SERP pins" class="${SEL_CLS}">
            <option value="rank" x-text="'Sort: SERP Rank #1-' + effectiveSerpTopN">Sort: SERP Rank</option>
            <option value="velocity">Sort: 24h Velocity</option>
            <option value="saves">Sort: Saves</option>
            <option value="age">Sort: Newest First</option>
          </select>
          <select x-model.number="pinPageSize" @change="onPinPageSizeChange()" aria-label="Pins per page" class="${SEL_CLS} kw-n">
            <option :value="10">10 / page</option>
            <option :value="25">25 / page</option>
            <option :value="50">50 / page</option>
          </select>
        </div>
      </div>

      <!-- Inline Displaced Vault Filter Pills (Visible when serpScope === 'displaced') -->
      <div x-show="activeTab === 'serp' && serpScope === 'displaced'" x-cloak class="px-4 sm:px-6 py-2.5 border-b kw-b kw-s flex flex-wrap items-center justify-between gap-2.5">
        <div class="flex flex-wrap items-center gap-1.5" role="group" aria-label="Displaced Vault filter">
          <button type="button" @click="setDisplacedFilter('all')" class="${NB_PILL} inline-flex items-center gap-1.5 cursor-pointer" :class="displacedFilter === 'all' ? 'kw-pri font-semibold' : 'kw-btn'">
            <span>All Displaced</span>
            <span class="px-1.5 py-0.2 rounded-full text-[10px]" x-text="displacedAllTotal || totalDisplacedCount">0</span>
          </button>
          <button type="button" @click="setDisplacedFilter('resolved')" class="${NB_PILL} inline-flex items-center gap-1.5 cursor-pointer" :class="displacedFilter === 'resolved' ? 'kw-pri font-semibold' : 'kw-btn'">
            <span>Resolved Pins</span>
            <span class="px-1.5 py-0.2 rounded-full text-[10px]" x-text="displacedResolvedTotal">0</span>
          </button>
          <button type="button" @click="setDisplacedFilter('unresolved')" class="${NB_PILL} inline-flex items-center gap-1.5 cursor-pointer" :class="displacedFilter === 'unresolved' ? 'kw-pri font-semibold' : 'kw-btn'">
            <span>Unresolved Guest</span>
            <span class="px-1.5 py-0.2 rounded-full text-[10px]" x-text="displacedUnresolvedTotal">0</span>
          </button>
        </div>
        <button type="button" @click="fetchDisplacedPins(selectedKeyword?.id, { page: effectivePinPage })" :disabled="isDisplacedLoading || !selectedKeyword?.id" class="px-2.5 py-1.5 rounded-xl text-xs font-semibold kw-btn inline-flex items-center gap-1.5 disabled:opacity-50 kw-rf">
          <i data-lucide="refresh-cw" class="w-3.5 h-3.5" :class="isDisplacedLoading ? 'animate-spin' : ''" aria-hidden="true"></i><span>Refresh Vault</span>
        </button>
      </div>

      <!-- Inline Newborn Controls (Visible when serpScope === 'newborn') -->
      <div x-show="activeTab === 'serp' && serpScope === 'newborn'" x-cloak class="px-4 sm:px-6 py-2.5 border-b kw-b kw-s flex flex-col lg:flex-row lg:items-center justify-between gap-2.5">
        <div class="flex flex-wrap items-center gap-1.5">
          <span class="text-[10px] font-semibold uppercase tracking-wider kw-m kw-n mr-1">Window</span>
          <template x-for="w in [{k:'all',l:'All'},{k:'7d',l:'<=7d'},{k:'14d',l:'<=14d'},{k:'30d',l:'<=30d'},{k:'60d',l:'<=60d'},{k:'90d',l:'<=90d'}]" :key="w.k">
            <button type="button" @click="setNewbornAgeWindow(w.k)" class="${NB_PILL}" :class="newbornAgeWindow === w.k ? 'kw-pri font-semibold' : 'kw-btn'" x-text="w.l"></button>
          </template>
          <span class="h-4 w-px bg-slate-200 dark:bg-slate-800 mx-1 hidden sm:inline-block"></span>
          <span class="text-[10px] font-semibold uppercase tracking-wider kw-m kw-n mr-1">Stage</span>
          <template x-for="st in [{k:'all',l:'All'},{k:'discovered',l:'Discovered'},{k:'tracked',l:'Tracked'}]" :key="st.k">
            <button type="button" @click="setNewbornStageFilter(st.k)" class="${NB_PILL}" :class="newbornStageFilter === st.k ? 'kw-pri font-semibold' : 'kw-btn'" x-text="st.l"></button>
          </template>
        </div>
        <div class="flex flex-wrap items-center gap-2 shrink-0">
          <button type="button" @click="fetchKeywordNewborn({ resetOffset: true, force: true })" :disabled="isNewbornLoading || !selectedKeyword?.id" class="px-2.5 py-1.5 rounded-xl text-xs font-semibold kw-btn inline-flex items-center gap-1.5 disabled:opacity-50 kw-rf">
            <i data-lucide="refresh-cw" class="w-3.5 h-3.5" :class="isNewbornLoading ? 'animate-spin' : ''" aria-hidden="true"></i><span>Refresh</span>
          </button>
          <button type="button" @click="triggerKeywordNewbornExtract()" :disabled="isExtractingNewborn || !selectedKeyword?.id" class="px-3.5 py-1.5 rounded-xl text-xs font-semibold kw-pri inline-flex items-center gap-1.5 disabled:opacity-50 shadow-xs kw-rf">
            <i data-lucide="sprout" class="w-3.5 h-3.5" :class="isExtractingNewborn ? 'animate-spin' : ''" aria-hidden="true"></i>
            <span x-text="isExtractingNewborn ? 'Queueing...' : 'Extract Newborn'">Extract Newborn</span>
          </button>
        </div>
      </div>`;
}
