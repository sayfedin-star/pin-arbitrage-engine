/**
 * SERP Studio — Tab 1: SERP Matrix (Dual-SERP Badges, Columns Picker Wiring, Table, Cards & Pagination)
 */
import { renderPinRowTemplate } from '../pin-row.mjs';
import { renderUnresolvedGuestGemsPanel } from './serp-studio-overlays.mjs';
import { renderSerpStudioMatrixCards, renderSerpStudioMatrixFooter } from './serp-studio-matrix-cards.mjs';

export function renderSerpStudioMatrixTab() {
  return `${renderSerpStudioToolbar()}

      <!-- TAB 1: SERP MATRIX -->
      <div x-show="activeTab === 'serp'" class="space-y-0">

        <template x-if="isDetailsLoading">
          <div class="py-16 text-center space-y-2.5">
            <div class="w-10 h-10 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 mx-auto flex items-center justify-center">
              <i data-lucide="loader-2" class="w-5 h-5 animate-spin"></i>
            </div>
            <p class="text-sm font-semibold text-slate-800 dark:text-slate-200">Loading SERP Report...</p>
            <p class="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">Calculating rank movement and 24h velocity baselines</p>
          </div>
        </template>

        <template x-if="!isDetailsLoading && (!filteredPins || filteredPins.length === 0) && !(serpScope === 'guest_gems' && filteredUnresolvedGuestPins.length > 0)">
          <div class="py-16 text-center space-y-3 max-w-md mx-auto p-4">
            <div class="w-10 h-10 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 mx-auto flex items-center justify-center">
              <i data-lucide="search" class="w-5 h-5"></i>
            </div>
            <h3 class="text-sm font-semibold text-slate-900 dark:text-slate-100 capitalize" x-text="'No Snapshots for &quot;' + decodeText(selectedKeyword?.keyword || activeKeywordQuery) + '&quot;'"></h3>
            <p class="text-xs text-slate-500 dark:text-slate-400">Queue a background fleet sync to index organic SERP pins for this keyword.</p>
            <button type="button" @click="rescanActiveKeyword(true)"
                    class="px-4 py-2 rounded-xl text-xs font-semibold bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white transition flex items-center justify-center space-x-2 mx-auto cursor-pointer">
              <i data-lucide="refresh-cw" class="w-3.5 h-3.5"></i>
              <span x-text="'Sync Top ' + effectiveSerpTopN + ' Pins'">Sync Pins</span>
            </button>
          </div>
        </template>

        <!-- VIEW MODE 1: TABLE VIEW -->
        <template x-if="!isDetailsLoading && filteredPins && filteredPins.length > 0 && viewMode === 'table'">
          <div class="overflow-x-auto">
            <table class="w-full text-left border-collapse">
              <thead>
                <tr class="table-sticky-header bg-slate-50 dark:bg-slate-950 border-b border-slate-200 dark:border-slate-800 text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                  <th class="py-3 px-3 w-10 text-center">
                    <input type="checkbox" aria-label="Select all pins on page" @click="toggleSelectAllPins()"
                           :checked="paginatedPins.length > 0 && paginatedPins.every(p => isPinSelected(p.pin_id))"
                           class="w-3.5 h-3.5 rounded text-slate-900 focus:ring-slate-500 border-slate-300 dark:border-slate-700">
                  </th>
                  <th class="py-3 px-3 w-14">Preview</th>
                  <th class="py-3 px-4 min-w-[260px]">Pin Title & ID</th>
                  <th x-show="serpVisibleColumns.dual_rank" class="py-3 px-3 w-36">Dual Rank</th>
                  <th x-show="serpVisibleColumns.board" class="py-3 px-3 w-36">Board</th>
                  <th x-show="serpVisibleColumns.saves" class="py-3 px-3 w-28">Saves</th>
                  <th x-show="serpVisibleColumns.repins" class="py-3 px-3 w-28">Repins</th>
                  <th x-show="serpVisibleColumns.comments" class="py-3 px-2 w-20">Comments</th>
                  <th x-show="serpVisibleColumns.shares" class="py-3 px-2 w-20">Shares</th>
                  <th x-show="serpVisibleColumns.velocity" class="py-3 px-3 w-28">Velocity</th>
                  <th x-show="serpVisibleColumns.domain" class="py-3 px-3 w-36">Domain</th>
                  <th class="py-3 px-3 w-28 text-right">Actions</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-200 dark:divide-slate-800 text-xs">
                <template x-for="(pin, idx) in paginatedPins" :key="pin.pin_id">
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
                    showActions: true,
                    onRowClick: 'openPinInspector(pin)',
                    rowClass: 'hover:bg-slate-50 dark:hover:bg-slate-800/40 transition group cursor-pointer',
                    checkboxHtml: `
                    <td class="py-3 px-3 text-center" @click.stop>
                      <input type="checkbox" aria-label="Select pin" :checked="isPinSelected(pin.pin_id)" @click="togglePinSelection(pin.pin_id)"
                             class="w-3.5 h-3.5 rounded text-slate-900 focus:ring-slate-500 border-slate-300 dark:border-slate-700">
                    </td>`,
                    thumbHtml: `
                    <td class="py-3 px-3">
                      <a :href="getPinDossierUrl(pin)" @click.stop :aria-label="'Open Pin ' + pin.pin_id"
                         @mouseenter="openHoverPreview(pin.image_url, pin.title, getPrimaryRankLabel(pin), $event)"
                         @mouseleave="closeHoverPreview()"
                         @focus="openHoverPreview(pin.image_url, pin.title, getPrimaryRankLabel(pin), $event)"
                         @blur="closeHoverPreview()"
                         class="relative group/img shrink-0 block" title="Open Dedicated Pin Intelligence">
                        <template x-if="pin.image_url">
                          <img :src="safeUrl(pin.image_url)" alt="" class="w-10 h-14 rounded-lg object-cover border border-slate-200 dark:border-slate-800 group-hover/img:scale-105 transition" onerror="window.handlePinImgError&&window.handlePinImgError(this)">
                        </template>
                        <template x-if="!pin.image_url">
                          <div class="w-10 h-14 rounded-lg bg-slate-100 dark:bg-slate-800 flex items-center justify-center">
                            <i data-lucide="image" class="w-3.5 h-3.5 text-slate-400"></i>
                          </div>
                        </template>
                      </a>
                    </td>`,
                    titleHtml: `
                    <td class="py-3 px-4 min-w-[260px]">
                      <div class="space-y-1">
                        <a :href="getPinDossierUrl(pin)" @click.stop
                           class="font-semibold text-slate-900 dark:text-slate-100 hover:underline line-clamp-2 block"
                           x-text="decodeText(pin.title || 'Untitled Pin')"></a>
                        <div class="flex items-center flex-wrap gap-1.5 text-[10px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                          <a :href="getPinDossierUrl(pin)" @click.stop class="hover:underline truncate" x-text="'ID: ' + pin.pin_id"></a>
                          <template x-if="pin.metadata?.pinner || pin.creator_username">
                            <span class="flex items-center space-x-1 truncate max-w-[130px]">
                              <template x-if="pin.metadata?.pinner?.image_small_url">
                                <img :src="safeUrl(pin.metadata.pinner.image_small_url)" alt="" class="w-3 h-3 rounded-full object-cover shrink-0">
                              </template>
                              <span class="truncate" x-text="decodeText(pin.metadata?.pinner?.full_name || ('@' + (pin.metadata?.pinner?.username || pin.creator_username)))"></span>
                            </span>
                          </template>
                          <span class="px-1.5 py-0.2 rounded text-[9px] font-mono tabular-nums font-semibold border shrink-0"
                                :class="getPinMethodBadgeClass(pin)"
                                :title="'Method: ' + formatPinMethodLabel(pin)"
                                x-text="getPinMethod(pin)"></span>
                          <template x-if="getPinCreatedDate(pin)">
                            <span class="inline-flex items-center gap-0.5 text-slate-500 dark:text-slate-400 font-mono tabular-nums text-[9px] truncate shrink-0" :title="'Created: ' + formatPinCreated(pin)">
                              <i data-lucide="calendar" class="w-2.5 h-2.5 shrink-0"></i>
                              <span x-text="formatPinAge(pin) || formatPinCreated(pin)"></span>
                            </span>
                          </template>
                        </div>
                        <template x-if="serpVisibleColumns.annotations && (pin._hasVisualTags || getPinVisualTags(pin).length > 0)">
                          <div class="flex flex-wrap items-center gap-1 mt-1">
                            <template x-for="vtag in (pin._cachedVisualTagsSlice || getPinVisualTags(pin).slice(0, 1))" :key="vtag">
                              <button type="button" @click.stop="filterByVisualTag(vtag)"
                                      class="px-1.5 py-0.5 rounded-md text-[9px] font-mono tabular-nums transition cursor-pointer flex items-center gap-1 border"
                                      :class="serpTagBtnClass(vtag)"
                                      :title="'Filter by visual tag: #' + vtag">
                                <span x-text="'#' + decodeText(vtag)"></span>
                                <template x-if="getTagFrequency(vtag) > 1">
                                  <span class="text-[8px] opacity-75" x-text="getTagFrequency(vtag) + 'x'"></span>
                                </template>
                              </button>
                            </template>
                            <template x-if="(pin._extraTagsCount !== undefined ? pin._extraTagsCount : Math.max(0, getPinVisualTags(pin).length - 1)) > 0">
                              <button type="button" @click.stop="openAnnotationPopover(pin, $event)"
                                      aria-haspopup="dialog"
                                      :aria-expanded="annotationPopover.open && annotationPopover.pinId === String(pin.pin_id)"
                                      class="px-1.5 py-0.5 rounded-md text-[9px] font-mono tabular-nums font-semibold bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 transition cursor-pointer"
                                      :title="'Show ' + (pin._extraTagsCount !== undefined ? pin._extraTagsCount : (getPinVisualTags(pin).length - 1)) + ' more annotations'"
                                      x-text="'+' + (pin._extraTagsCount !== undefined ? pin._extraTagsCount : (getPinVisualTags(pin).length - 1))"></button>
                            </template>
                          </div>
                        </template>
                      </div>
                    </td>`,
                    rankHtml: `
                    <td x-show="serpVisibleColumns.dual_rank" class="py-3 px-3 font-mono tabular-nums font-semibold">
                      <template x-if="!pin.is_displaced">
                        <div class="flex flex-col space-y-1">
                          <div class="flex flex-wrap items-center gap-1">
                            <template x-if="pin.rank_position != null">
                              <span class="px-1.5 py-0.5 rounded-md text-[10px] border" :class="pinAuthRankBadgeClass(pin.rank_position)" x-text="'Auth #' + pin.rank_position"></span>
                            </template>
                            <template x-if="pin.guest_rank_position != null">
                              <span class="px-1.5 py-0.5 rounded-md text-[10px] bg-sky-50 dark:bg-sky-950/60 text-sky-700 dark:text-sky-300 border border-sky-200 dark:border-sky-800"
                                    :title="pin.guest_seen_count ? ('Guest seen ' + pin.guest_seen_count + 'd') : 'Guest SERP rank'"
                                    x-text="'Guest #' + pin.guest_rank_position"></span>
                            </template>
                            <template x-if="pin.rank_position == null && pin.guest_rank_position == null">
                              <span class="px-1.5 py-0.5 rounded-md text-[10px] bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400 border border-slate-200 dark:border-slate-700"
                                    x-text="getPrimaryRankLabel(pin)"></span>
                            </template>
                          </div>
                          <div class="flex flex-wrap items-center gap-1 text-[9px]">
                            <template x-if="pin.rank_position == null && pin.guest_rank_position != null">
                              <span class="px-1 py-0.2 rounded bg-sky-50 dark:bg-sky-950/60 text-sky-700 dark:text-sky-300 border border-sky-200 dark:border-sky-800">Guest Gem</span>
                            </template>
                            <template x-if="pin.metadata?.is_new">
                              <span class="px-1 py-0.2 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700">NEW</span>
                            </template>
                            <template x-if="!pin.metadata?.is_new && getPinRankMovement(pin) > 0">
                              <span class="text-emerald-700 dark:text-emerald-400 font-semibold" x-text="'+' + getPinRankMovement(pin)"></span>
                            </template>
                            <template x-if="!pin.metadata?.is_new && getPinRankMovement(pin) < 0">
                              <span class="text-slate-500 dark:text-slate-400" x-text="String(getPinRankMovement(pin))"></span>
                            </template>
                            <template x-if="pin.guest_seen_count > 0 && pin.guest_rank_position != null">
                              <span class="text-slate-400" x-text="pin.guest_seen_count + 'd'"></span>
                            </template>
                            <template x-if="pin.guest_rank_position == null && pin.last_known_guest_rank != null">
                              <span class="text-slate-400" x-text="'Prev G#' + pin.last_known_guest_rank"></span>
                            </template>
                          </div>
                        </div>
                      </template>
                      <template x-if="pin.is_displaced">
                        <div class="flex flex-col space-y-1">
                          <div class="flex items-center space-x-1.5 flex-wrap gap-y-0.5">
                            <span class="px-2 py-0.5 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 text-xs"
                                  x-text="'#' + (pin.catalog_rank || (effectiveSerpTopN + (getPinGlobalIndex(idx) + 1)))"></span>
                            <span class="px-1.5 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 text-[10px]"
                                  x-text="'Was #' + (pin.last_known_rank ?? pin.last_known_guest_rank ?? pin.rank_position ?? '?')"></span>
                          </div>
                          <span class="text-[9px] text-slate-500 dark:text-slate-400"
                                x-text="(pin.is_deleted || pin.metadata?.is_deleted || pin.metadata?.status === 'archived_404') ? 'Removed (404)' : ('Vault · ' + (pin.status || 'displaced'))"></span>
                        </div>
                      </template>
                    </td>`,
                    boardHtml: `
                    <td x-show="serpVisibleColumns.board" class="py-3 px-3">
                      <span class="text-xs text-slate-600 dark:text-slate-300 truncate max-w-[130px] block"
                            :title="decodeText(pin.board_name || pin.metadata?.board_name || 'General Board')"
                            x-text="decodeText(pin.board_name || pin.metadata?.board_name || '—')"></span>
                    </td>`,
                    savesHtml: `
                    <td x-show="serpVisibleColumns.saves" class="py-3 px-3 space-y-0.5 font-mono tabular-nums">
                      <div class="font-semibold text-slate-900 dark:text-slate-100" x-text="formatNumber(pin.save_count ?? pin.metadata?.raw_saves)"></div>
                      <template x-if="getPaceDelta(pin, 'saves') && getPaceDelta(pin, 'saves') !== '0'">
                        <span class="text-[10px] font-semibold text-emerald-700 dark:text-emerald-400 block" x-text="getPaceDelta(pin, 'saves')"></span>
                      </template>
                    </td>`,
                    repinsHtml: `
                    <td x-show="serpVisibleColumns.repins" class="py-3 px-3 space-y-0.5 font-mono tabular-nums">
                      <div class="font-semibold text-slate-700 dark:text-slate-300" x-text="formatNumber(pin.repin_count ?? pin.metadata?.repin_count)"></div>
                      <template x-if="getPaceDelta(pin, 'repins') && getPaceDelta(pin, 'repins') !== '0'">
                        <span class="text-[10px] font-semibold text-emerald-700 dark:text-emerald-400 block" x-text="getPaceDelta(pin, 'repins')"></span>
                      </template>
                    </td>`,
                    extraCellsAfterRepins: `
                    <td x-show="serpVisibleColumns.comments" class="py-3 px-2 font-mono tabular-nums text-slate-600 dark:text-slate-400" x-text="pin.comment_count ?? '—'"></td>
                    <td x-show="serpVisibleColumns.shares" class="py-3 px-2 font-mono tabular-nums text-slate-600 dark:text-slate-400" x-text="pin.share_count ?? '—'"></td>`,
                    velocityHtml: `
                    <td x-show="serpVisibleColumns.velocity" class="py-3 px-3 font-mono tabular-nums">
                      <span class="px-2 py-0.5 rounded-lg text-xs font-semibold block w-fit" :class="pinVelocityBadgeClass(pin)" x-text="formatVelocitySafe(pin.daily_save_velocity)"></span>
                    </td>`,
                    extraCellsBeforeActions: `
                    <td x-show="serpVisibleColumns.domain" class="py-3 px-3">
                      <span class="text-xs font-mono tabular-nums text-slate-600 dark:text-slate-400 truncate max-w-[130px] block" x-text="pin.domain || '—'"></span>
                    </td>`,
                    actionsHtml: `
                    <td class="py-3 px-3 text-right">
                      <div class="flex items-center justify-end space-x-1" @click.stop>
                        <a :href="getPinDossierUrl(pin)" aria-label="Open pin intelligence page"
                           class="p-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 transition"
                           title="Open Pin Intelligence">
                          <i data-lucide="external-link" class="w-3.5 h-3.5"></i>
                        </a>
                        <button type="button" @click="openPinInspector(pin)" aria-label="Inspect pin dossier"
                                class="p-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 transition cursor-pointer"
                                title="Inspect Dossier">
                          <i data-lucide="eye" class="w-3.5 h-3.5"></i>
                        </button>
                        <button type="button" @click="openVisualLens(pin)" aria-label="Visual similarity lens"
                                class="p-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 transition cursor-pointer"
                                title="Visual Similarity Lens">
                          <i data-lucide="camera" class="w-3.5 h-3.5"></i>
                        </button>
                        <a :href="'https://www.pinterest.com/pin/' + pin.pin_id + '/'" target="_blank" rel="noopener noreferrer" aria-label="Open pin on Pinterest"
                           class="p-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 transition"
                           title="Open on Pinterest">
                          <i data-lucide="arrow-up-right" class="w-3.5 h-3.5"></i>
                        </a>
                      </div>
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
  return `      <div class="px-4 sm:px-6 py-3.5 border-b border-slate-200 dark:border-slate-800 flex flex-col md:flex-row md:items-center justify-between gap-3 bg-white dark:bg-slate-900">
        <div class="flex flex-wrap items-center gap-1.5" role="tablist" aria-label="SERP Studio sections">
          <button type="button" role="tab" :aria-selected="activeTab === 'serp'" @click="activeTab = 'serp'"
                  class="px-3.5 py-2 rounded-xl text-xs font-semibold transition flex items-center space-x-2 cursor-pointer"
                  :class="serpTabBtnClass('serp')">
            <i data-lucide="list-ordered" class="w-4 h-4"></i>
            <span>SERP Rankings Matrix</span>
            <span class="px-1.5 py-0.2 rounded-full text-[10px] font-mono tabular-nums font-semibold" :class="serpTabBadgeClass('serp')" x-text="filteredPins.length || 0"></span>
          </button>
          <button type="button" role="tab" :aria-selected="activeTab === 'promoted'" @click="openPromotedTab()"
                  class="px-3.5 py-2 rounded-xl text-xs font-semibold transition flex items-center space-x-2 cursor-pointer"
                  :class="serpTabBtnClass('promoted')">
            <i data-lucide="megaphone" class="w-4 h-4"></i>
            <span>Promoted Ads</span>
            <span class="px-1.5 py-0.2 rounded-full text-[10px] font-mono tabular-nums font-semibold" :class="serpTabBadgeClass('promoted', 'amber')" x-text="promotedTabCount"></span>
          </button>
          <button type="button" role="tab" :aria-selected="activeTab === 'trends'" @click="activeTab = 'trends'"
                  class="px-3.5 py-2 rounded-xl text-xs font-semibold transition flex items-center space-x-2 cursor-pointer"
                  :class="serpTabBtnClass('trends')">
            <i data-lucide="trending-up" class="w-4 h-4"></i>
            <span>Pinterest Trends</span>
            <span class="px-1.5 py-0.2 rounded-full text-[10px] font-mono tabular-nums font-semibold" :class="serpTabBadgeClass('trends')" x-text="trendsData?.current_index != null ? trendsData.current_index + '/100' : '52w'"></span>
          </button>
          <button type="button" role="tab" :aria-selected="activeTab === 'intelligence'" @click="activeTab = 'intelligence'"
                  class="px-3.5 py-2 rounded-xl text-xs font-semibold transition flex items-center space-x-2 cursor-pointer"
                  :class="serpTabBtnClass('intelligence')">
            <i data-lucide="sparkles" class="w-4 h-4"></i>
            <span>SERP Intelligence</span>
          </button>
        </div>

        <div class="flex flex-wrap items-center gap-2 self-start md:self-auto shrink-0" x-show="activeTab === 'serp'">
          <div class="flex items-center p-1 rounded-xl bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 gap-0.5">
            <span class="text-[10px] font-mono tabular-nums font-semibold text-slate-500 uppercase px-1.5 hidden sm:inline">Pace</span>
            <button type="button" @click="growthPaceFilter = '24h'" class="px-2 py-1 rounded-lg text-xs font-semibold transition cursor-pointer font-mono tabular-nums" :class="growthPaceFilter === '24h' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shadow-xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'" title="24h Velocity Delta">24h</button>
            <button type="button" @click="growthPaceFilter = 'all'" class="px-2 py-1 rounded-lg text-xs font-semibold transition cursor-pointer font-mono tabular-nums" :class="growthPaceFilter === 'all' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shadow-xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'" title="All-Time Total Engagement">All</button>
          </div>

          <div x-show="viewMode === 'table'" class="relative" @click.outside="isSerpColumnsOpen = false" @keydown.escape.window="isSerpColumnsOpen = false">
            <button type="button" @click="isSerpColumnsOpen = !isSerpColumnsOpen"
                    aria-haspopup="menu" :aria-expanded="isSerpColumnsOpen" aria-label="Toggle SERP table columns"
                    class="px-2.5 py-1.5 rounded-xl bg-white dark:bg-slate-950 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 text-xs font-semibold flex items-center space-x-1.5 cursor-pointer">
              <i data-lucide="columns-3" class="w-3.5 h-3.5 text-slate-500"></i>
              <span>Columns</span>
              <template x-if="hiddenSerpColumnCount > 0">
                <span class="px-1.5 py-0.2 rounded-full text-[10px] font-mono tabular-nums bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400" x-text="'-' + hiddenSerpColumnCount"></span>
              </template>
            </button>
            <div x-show="isSerpColumnsOpen" x-cloak role="menu" aria-label="SERP Matrix columns"
                 class="absolute right-0 mt-2 w-56 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xl p-2 space-y-0.5 z-40 text-xs">
              <div class="px-2 py-1.5 text-[10px] font-mono uppercase text-slate-600 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
                <span>SERP Columns</span>
                <button type="button" @click="resetSerpColumns()" class="text-slate-900 dark:text-slate-100 underline cursor-pointer">Reset</button>
              </div>
              <template x-for="col in serpColumnDefinitions" :key="col.key">
                <label class="flex items-center justify-between px-2 py-1.5 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer">
                  <span class="flex items-center space-x-2">
                    <input type="checkbox" :checked="Boolean(serpVisibleColumns[col.key])" :disabled="col.required" @change="toggleSerpColumn(col.key)" class="w-3.5 h-3.5 rounded text-slate-900 border-slate-300 dark:border-slate-700">
                    <span class="text-xs text-slate-700 dark:text-slate-300" x-text="col.label"></span>
                  </span>
                  <span x-show="!serpVisibleColumns[col.key]" class="text-[10px] font-mono text-slate-400">Hidden</span>
                </label>
              </template>
            </div>
          </div>

          <div class="flex items-center p-1 rounded-xl bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
            <button type="button" @click="viewMode = 'table'" aria-label="Table view" class="px-2.5 py-1 rounded-lg text-xs font-semibold transition flex items-center space-x-1 cursor-pointer" :class="viewMode === 'table' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shadow-xs' : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'" title="Table View">
              <i data-lucide="table" class="w-3.5 h-3.5"></i>
              <span class="hidden sm:inline">Table</span>
            </button>
            <button type="button" @click="viewMode = 'cards'" aria-label="Cards view" class="px-2.5 py-1 rounded-lg text-xs font-semibold transition flex items-center space-x-1 cursor-pointer" :class="viewMode === 'cards' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shadow-xs' : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'" title="Cards Grid View">
              <i data-lucide="layout-grid" class="w-3.5 h-3.5"></i>
              <span class="hidden sm:inline">Cards</span>
            </button>
          </div>
        </div>
      </div>

      <div x-show="activeTab === 'serp'" class="px-4 sm:px-6 py-3 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div class="flex flex-wrap items-center gap-1.5">
          <button type="button" @click="serpScope = 'all'; pinPage = 1" class="px-3 py-1.5 rounded-xl text-xs font-semibold transition cursor-pointer flex items-center space-x-1.5 border" :class="serpScopeBtnClass('all')" :title="'Showing ' + allCombinedPins.length + ' of ' + totalCatalogCount + ' total catalog pins'">
            <span>All Pins</span>
            <span class="px-1.5 py-0.2 rounded-full text-[10px] font-mono tabular-nums" :class="serpScopeBadgeClass('all')" x-text="totalCatalogCount > allCombinedPins.length ? (allCombinedPins.length + ' / ' + totalCatalogCount) : totalCatalogCount"></span>
          </button>
          <button type="button" @click="serpScope = 'active'; pinPage = 1" class="px-3 py-1.5 rounded-xl text-xs font-semibold transition cursor-pointer flex items-center space-x-1.5 border" :class="serpScopeBtnClass('active')">
            <span>Active SERP</span>
            <span class="px-1.5 py-0.2 rounded-full text-[10px] font-mono tabular-nums" :class="serpScopeBadgeClass('active')" x-text="(selectedKeywordDetails?.current_pins || []).length"></span>
          </button>
          <button type="button" @click="serpScope = 'guest_gems'; pinPage = 1" class="px-3 py-1.5 rounded-xl text-xs font-semibold transition cursor-pointer flex items-center space-x-1.5 border" :class="serpScopeBtnClass('guest_gems', 'sky')" title="Guest-only SERP pins and unresolved Guest image signatures">
            <span>Guest Gems</span>
            <span class="px-1.5 py-0.2 rounded-full text-[10px] font-mono tabular-nums" :class="serpScopeBadgeClass('guest_gems', 'sky')" x-text="guestGemPinsCount"></span>
          </button>
          <button type="button" @click="serpScope = 'displaced'; pinPage = 1; if(selectedKeyword && displacedVaultPins.length === 0) fetchDisplacedPins()" class="px-3 py-1.5 rounded-xl text-xs font-semibold transition cursor-pointer flex items-center space-x-1.5 border" :class="serpScopeBtnClass('displaced')">
            <span>Displaced Vault</span>
            <span class="px-1.5 py-0.2 rounded-full text-[10px] font-mono tabular-nums" :class="serpScopeBadgeClass('displaced')" x-text="totalDisplacedCount > displacedVaultPins.length ? (displacedVaultPins.length + ' / ' + totalDisplacedCount) : totalDisplacedCount"></span>
          </button>
          <button type="button" @click="serpScope = 'breakout'; pinPage = 1" class="px-3 py-1.5 rounded-xl text-xs font-semibold transition cursor-pointer flex items-center space-x-1.5 border" :class="serpScopeBtnClass('breakout')">
            <span>Breakouts</span>
            <span class="px-1.5 py-0.2 rounded-full text-[10px] font-mono tabular-nums" :class="serpScopeBadgeClass('breakout')" x-text="breakoutPins.length"></span>
          </button>
          <button type="button" @click="serpScope = 'velocity'; pinPage = 1" class="px-3 py-1.5 rounded-xl text-xs font-semibold transition cursor-pointer flex items-center space-x-1.5 border" :class="serpScopeBtnClass('velocity')">
            <span>High Velocity</span>
          </button>

          <template x-if="activeVisualTagFilter">
            <div class="flex items-center space-x-1.5 px-2.5 py-1 rounded-xl bg-slate-200 dark:bg-slate-800 text-slate-800 dark:text-slate-200 border border-slate-300 dark:border-slate-700 text-xs">
              <span class="font-semibold font-mono tabular-nums" x-text="'Tag: #' + decodeText(activeVisualTagFilter)"></span>
              <button type="button" @click="activeVisualTagFilter = ''; pinPage = 1" aria-label="Clear visual tag filter" class="hover:text-slate-950 dark:hover:text-white cursor-pointer"><i data-lucide="x" class="w-3 h-3"></i></button>
            </div>
          </template>
          <template x-if="activeDomainFilter">
            <div class="flex items-center space-x-1.5 px-2.5 py-1 rounded-xl bg-slate-200 dark:bg-slate-800 text-slate-800 dark:text-slate-200 border border-slate-300 dark:border-slate-700 text-xs">
              <span class="font-semibold font-mono tabular-nums" x-text="'Domain: ' + activeDomainFilter"></span>
              <button type="button" @click="activeDomainFilter = ''; pinPage = 1" aria-label="Clear domain filter" class="hover:text-slate-950 dark:hover:text-white cursor-pointer"><i data-lucide="x" class="w-3 h-3"></i></button>
            </div>
          </template>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <div class="relative">
            <i data-lucide="search" class="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2"></i>
            <input type="text" x-model="pinSearch" @input="pinPage = 1" aria-label="Filter SERP pins by title, creator, or domain" placeholder="Filter title, creator, domain..." class="w-44 sm:w-52 pl-8 pr-7 py-1.5 text-xs rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-800 dark:text-slate-200 focus:outline-none focus:ring-2 focus:ring-slate-400/40">
            <button type="button" x-show="pinSearch" @click="pinSearch = ''; pinPage = 1" aria-label="Clear pin filter" class="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 p-0.5 cursor-pointer"><i data-lucide="x" class="w-3 h-3"></i></button>
          </div>
          <select x-model="formatFilter" @change="pinPage = 1" aria-label="Filter pin format" class="px-2.5 py-1.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-700 dark:text-slate-300 focus:outline-none cursor-pointer">
            <option value="ALL">All Formats</option>
            <option value="STANDARD IMAGE">Standard Image</option>
            <option value="VIDEO PIN">Video Pin</option>
            <option value="IDEA PIN">Idea Pin</option>
            <option value="PRODUCT CARD">Product Card</option>
          </select>
          <select x-model="pinSort" @change="pinPage = 1" aria-label="Sort SERP pins" class="px-2.5 py-1.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-700 dark:text-slate-300 focus:outline-none cursor-pointer">
            <option value="rank" x-text="'Sort: SERP Rank #1-' + effectiveSerpTopN">Sort: SERP Rank</option>
            <option value="velocity">Sort: 24h Velocity</option>
            <option value="saves">Sort: Saves</option>
            <option value="age">Sort: Newest First</option>
          </select>
          <select x-model="pinPageSize" @change="pinPage = 1" aria-label="Pins per page" class="px-2.5 py-1.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-xs font-mono tabular-nums font-medium text-slate-700 dark:text-slate-300 focus:outline-none cursor-pointer">
            <option :value="25">25 / page</option>
            <option :value="50">50 / page</option>
            <option :value="100">100 / page</option>
            <option value="all">All Pins</option>
          </select>
        </div>
      </div>`;
}
