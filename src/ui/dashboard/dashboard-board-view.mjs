/**
 * Dedicated Board Detail View & Pin Inventory (Calm Slate Monochrome)
 * Route: /:username/:board
 */
export function getDashboardBoardViewHtml() {
  return `    <!-- DEDICATED BOARD DETAIL VIEW -->
    <div x-show="activeBoardName" x-cloak class="space-y-6 max-w-7xl mx-auto">

      <!-- Breadcrumbs & Actions -->
      <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pb-3 border-b border-slate-200 dark:border-slate-800">
        <div class="flex items-center gap-2 flex-wrap text-xs text-slate-500 dark:text-slate-400">
          <button type="button" @click="closeBoardPage()"
                  class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-300 transition cursor-pointer">
            <i data-lucide="arrow-left" class="w-3.5 h-3.5" aria-hidden="true"></i>
            <span>Back to @<span x-text="cleanHandle(activeBoardCreator ? activeBoardCreator.username : (activeCreator ? activeCreator.username : ''))"></span></span>
          </button>
          <span>/</span>
          <span class="font-semibold text-slate-900 dark:text-slate-100" x-text="decodeText(activeBoardName)"></span>
        </div>

        <div class="flex items-center gap-2 flex-wrap">
          <template x-if="activeBoard?.board_id || activeBoard?.id">
            <button type="button" @click="openBoardVisualFeed(activeBoard)"
                    class="px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-300 transition inline-flex items-center gap-1.5 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
              <i data-lucide="grid-2x2" class="w-3.5 h-3.5" aria-hidden="true"></i>
              <span>Peek 50</span>
            </button>
          </template>
          <button type="button"
                  @click="dispatchCreatorCrawlScope('single_board', { boardIds: activeBoard?.board_id ? [activeBoard.board_id] : [], boardName: activeBoardName })"
                  :disabled="isSyncingActiveCreator"
                  class="px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-300 transition inline-flex items-center gap-1.5 disabled:opacity-50 cursor-pointer">
            <i data-lucide="refresh-cw" class="w-3.5 h-3.5" :class="isSyncingActiveCreator ? 'animate-spin' : ''" aria-hidden="true"></i>
            <span>Crawl Board</span>
          </button>
          <a :href="activeBoard ? safeUrl(activeBoard.url || ('https://www.pinterest.com/' + encodeURIComponent(cleanHandle(activeBoardCreator ? activeBoardCreator.username : (activeCreator ? activeCreator.username : ''))) + '/' + encodeURIComponent(normalizeBoardSlug(activeBoardName || '')) + '/')) : '#'"
             target="_blank" rel="noopener noreferrer"
             class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold transition">
            <span>View on Pinterest</span>
            <i data-lucide="external-link" class="w-3.5 h-3.5" aria-hidden="true"></i>
          </a>
        </div>
      </div>

      <!-- Board Hero Card -->
      <div class="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div class="flex items-start sm:items-center gap-4 min-w-0">
          <div class="w-16 h-16 rounded-2xl overflow-hidden bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 shrink-0">
            <template x-if="activeBoard && safeImg(activeBoard.image_cover_url)">
              <img :src="safeImg(activeBoard.image_cover_url)" alt="" class="w-full h-full object-cover" />
            </template>
            <template x-if="!activeBoard || !safeImg(activeBoard.image_cover_url)">
              <div class="w-full h-full flex items-center justify-center text-slate-400">
                <i data-lucide="layout-grid" class="w-6 h-6" aria-hidden="true"></i>
              </div>
            </template>
          </div>
          <div class="space-y-1 min-w-0">
            <h1 class="text-xl font-bold text-slate-900 dark:text-slate-100 truncate" x-text="decodeText(activeBoardName)"></h1>
            <div class="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums flex-wrap">
              <span x-text="'@' + cleanHandle(activeBoardCreator ? activeBoardCreator.username : (activeCreator ? activeCreator.username : ''))"></span>
              <span>·</span>
              <span x-text="(activeBoard && activeBoard.board_created_at) ? ('Created ' + new Date(activeBoard.board_created_at).toLocaleDateString()) : 'Public Board'"></span>
              <template x-if="activeBoard && activeBoard.last_pinned_at">
                <span x-text="'· Last pinned ' + new Date(activeBoard.last_pinned_at).toLocaleDateString()"></span>
              </template>
            </div>
            <template x-if="activeBoard && activeBoard.description">
              <p class="text-xs text-slate-500 dark:text-slate-400 line-clamp-2 max-w-2xl" x-text="decodeText(activeBoard.description)"></p>
            </template>
          </div>
        </div>
      </div>

      <!-- Related Topics Chips -->
      <template x-if="activeBoard && activeBoard.board_vase && activeBoard.board_vase.length > 0">
        <div class="p-4 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-2">
          <div class="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Related Board Topics</div>
          <div class="flex flex-wrap gap-1.5">
            <template x-for="v in activeBoard.board_vase" :key="v.text || v">
              <button type="button" @click="boardPinsSearch = (v.text || v)"
                      class="px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700 transition cursor-pointer"
                      x-text="'#' + decodeText(v.text || v)"></button>
            </template>
          </div>
        </div>
      </template>

      <!-- 4 KPI Cards -->
      <div class="grid grid-cols-2 sm:grid-cols-4 gap-3 font-mono tabular-nums">
        <div class="p-4 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-1">
          <div class="text-[10px] font-sans font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Board Pins</div>
          <div class="text-xl font-bold text-slate-900 dark:text-slate-100" x-text="formatNumber((activeBoard && activeBoard.pin_count ? activeBoard.pin_count : 0) || boardPinsTotal || boardPins.length || 0)"></div>
          <div class="text-[11px] font-sans text-slate-500 dark:text-slate-400" x-text="boardPins.length + ' indexed'"></div>
        </div>
        <div class="p-4 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-1">
          <div class="text-[10px] font-sans font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Total Saves</div>
          <div class="text-xl font-bold text-slate-900 dark:text-slate-100" x-text="boardTotalSaves != null ? formatNumber(boardTotalSaves) : '—'"></div>
          <div class="text-[11px] font-sans text-slate-500 dark:text-slate-400">Cumulative saves</div>
        </div>
        <div class="p-4 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-1">
          <div class="text-[10px] font-sans font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">High-Engagement Pins</div>
          <div class="text-xl font-bold text-slate-900 dark:text-slate-100" x-text="formatNumber(boardWinningPinsCount)"></div>
          <div class="text-[11px] font-sans text-slate-500 dark:text-slate-400">Top performers</div>
        </div>
        <div class="p-4 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-1">
          <div class="text-[10px] font-sans font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Product Pins</div>
          <div class="text-xl font-bold text-slate-900 dark:text-slate-100" x-text="formatNumber(boardProductPinsCount)"></div>
          <div class="text-[11px] font-sans text-slate-500 dark:text-slate-400">Shopping &amp; catalog</div>
        </div>
      </div>

      <!-- Filter, Search & View Mode Bar -->
      <div class="p-4 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div class="inline-flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-950 rounded-xl border border-slate-200 dark:border-slate-800 text-xs font-semibold self-start">
          <button type="button" @click="boardPinsFilter = 'all'; boardPinsPage = 1" class="px-3 py-1 rounded-lg transition cursor-pointer" :class="boardPinsFilter === 'all' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400'">All</button>
          <button type="button" @click="boardPinsFilter = 'qualified'; boardPinsPage = 1" class="px-3 py-1 rounded-lg transition cursor-pointer" :class="boardPinsFilter === 'qualified' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400'">High Engagement</button>
          <button type="button" @click="boardPinsFilter = 'product'; boardPinsPage = 1" class="px-3 py-1 rounded-lg transition cursor-pointer" :class="boardPinsFilter === 'product' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400'">Products</button>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <div class="relative">
            <i data-lucide="search" class="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" aria-hidden="true"></i>
            <input type="text" x-model="boardPinsSearch" aria-label="Search board pins" placeholder="Search title or domain..."
                   class="h-9 w-48 sm:w-56 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 pl-8 pr-3 text-xs text-slate-900 dark:text-slate-100 focus:outline-none" />
          </div>
          <select x-model="boardPinsSort" aria-label="Sort board pins"
                  class="h-9 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 px-3 text-xs font-semibold text-slate-700 dark:text-slate-300 cursor-pointer">
            <option value="saves_desc">Most Saves</option>
            <option value="repins_desc">Most Repins</option>
            <option value="velocity">Highest Velocity</option>
            <option value="newest">Newest Pinned</option>
          </select>
          <div class="inline-flex items-center rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-950 p-0.5 text-xs font-semibold">
            <button type="button" @click="boardPinsViewMode = 'grid'" class="px-2.5 py-1 rounded-lg transition cursor-pointer" :class="boardPinsViewMode === 'grid' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400'">Grid</button>
            <button type="button" @click="boardPinsViewMode = 'table'" class="px-2.5 py-1 rounded-lg transition cursor-pointer" :class="boardPinsViewMode === 'table' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400'">Table</button>
          </div>
        </div>
      </div>

      <div x-show="isLoadingBoardPins" class="py-14 text-center text-xs text-slate-500 font-mono">Loading board pins...</div>

      <div x-show="!isLoadingBoardPins && filteredBoardPins.length === 0"
           class="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-12 text-center space-y-2">
        <h3 class="text-sm font-semibold text-slate-900 dark:text-slate-100">No pins found for this board</h3>
        <p class="text-xs text-slate-500 dark:text-slate-400">Sync this board or clear active search filters.</p>
      </div>

      <!-- Grid View -->
      <div x-show="!isLoadingBoardPins && boardPinsViewMode === 'grid' && paginatedBoardPins.length > 0"
           class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
        <template x-for="p in paginatedBoardPins" :key="p.pin_id || p.id">
          <div class="group flex flex-col rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden hover:border-slate-400 dark:hover:border-slate-600 transition">
            <div class="relative h-60 w-full overflow-hidden bg-slate-100 dark:bg-slate-950 cursor-pointer" @click="openPinPage(p)">
              <img :src="safeImg(p.image_url)" :alt="decodeText(p.title || 'Pin')" loading="lazy" class="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300" onerror="if(window.handlePinImgError){window.handlePinImgError(this)}else{this.onerror=null}" />
              <div class="absolute bottom-2 inset-x-2 flex items-center justify-between text-[11px] font-mono tabular-nums text-white">
                <span class="px-2 py-0.5 rounded-lg bg-slate-950/75 font-semibold" x-text="formatNumber(p.saves ?? p.save_count ?? 0) + ' saves'"></span>
                <template x-if="Number(p.repins ?? p.repin_count ?? 0) > 0">
                  <span class="px-2 py-0.5 rounded-lg bg-slate-950/75" x-text="formatNumber(p.repins ?? p.repin_count) + ' repins'"></span>
                </template>
              </div>
            </div>
            <div class="p-3.5 flex-1 flex flex-col justify-between space-y-2">
              <a :href="getPinActionHref(p)" :target="hasPinDossier(p) ? null : '_blank'" :rel="hasPinDossier(p) ? null : 'noopener noreferrer'" @click="onPinPageLinkClick($event, p)"
                 class="font-semibold text-xs text-slate-900 dark:text-slate-100 hover:underline line-clamp-2"
                 x-text="decodeText(p.title || 'Untitled Pin')"></a>
              <div class="flex items-center justify-between text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400 pt-2 border-t border-slate-100 dark:border-slate-800">
                <span class="truncate max-w-[140px]" x-text="p.link_domain || p.domain || '—'"></span>
                <span x-text="p.created_at_pinterest ? new Date(p.created_at_pinterest).toLocaleDateString() : '—'"></span>
              </div>
            </div>
          </div>
        </template>
      </div>

      <!-- Table View -->
      <div x-show="!isLoadingBoardPins && boardPinsViewMode === 'table' && paginatedBoardPins.length > 0"
           class="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
        <div class="overflow-x-auto">
          <table class="w-full text-left text-xs border-collapse">
            <thead class="bg-slate-50 dark:bg-slate-950/60 border-b border-slate-200 dark:border-slate-800 text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              <tr>
                <th class="py-3 px-4 w-14">Pin</th>
                <th class="py-3 px-4">Title &amp; Destination</th>
                <th class="py-3 px-4 text-right">Saves</th>
                <th class="py-3 px-4 text-right">Repins</th>
                <th class="py-3 px-4 text-right">24h Vel</th>
                <th class="py-3 px-4 text-right">Date</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-slate-100 dark:divide-slate-800/80 font-mono tabular-nums">
              <template x-for="p in paginatedBoardPins" :key="p.pin_id || p.id">
                <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition">
                  <td class="py-2.5 px-4 w-14">
                    <a :href="getPinActionHref(p)" :target="hasPinDossier(p) ? null : '_blank'" :rel="hasPinDossier(p) ? null : 'noopener noreferrer'" @click="onPinPageLinkClick($event, p)" class="block w-10 h-14 rounded-lg overflow-hidden border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-800">
                      <img :src="safeImg(p.image_url)" alt="" loading="lazy" class="w-full h-full object-cover" onerror="if(window.handlePinImgError){window.handlePinImgError(this)}else{this.onerror=null}" />
                    </a>
                  </td>
                  <td class="py-2.5 px-4 font-sans max-w-md">
                    <a :href="getPinActionHref(p)" :target="hasPinDossier(p) ? null : '_blank'" :rel="hasPinDossier(p) ? null : 'noopener noreferrer'" @click="onPinPageLinkClick($event, p)"
                       class="font-semibold text-slate-900 dark:text-slate-100 hover:underline line-clamp-2"
                       x-text="decodeText(p.title || 'Untitled Pin')"></a>
                    <div class="text-[11px] font-mono text-slate-500 dark:text-slate-400 mt-0.5" x-text="p.link_domain || p.domain || '—'"></div>
                  </td>
                  <td class="py-2.5 px-4 text-right font-semibold text-slate-900 dark:text-slate-100" x-text="formatNumber(p.saves ?? p.save_count ?? 0)"></td>
                  <td class="py-2.5 px-4 text-right text-slate-700 dark:text-slate-300" x-text="(p.repins ?? p.repin_count) != null ? formatNumber(p.repins ?? p.repin_count) : '—'"></td>
                  <td class="py-2.5 px-4 text-right">
                    <span :class="Number(p.delta_saves_24h ?? p.velocity ?? 0) > 0 ? 'text-emerald-700 dark:text-emerald-400 font-semibold' : 'text-slate-500 dark:text-slate-400'"
                          x-text="formatVelocity(p.delta_saves_24h ?? p.velocity)"></span>
                  </td>
                  <td class="py-2.5 px-4 text-right text-slate-500 dark:text-slate-400" x-text="p.created_at_pinterest ? new Date(p.created_at_pinterest).toLocaleDateString() : '—'"></td>
                </tr>
              </template>
            </tbody>
          </table>
        </div>
      </div>

      <!-- Pagination -->
      <div x-show="!isLoadingBoardPins && filteredBoardPins.length > 0"
           class="flex items-center justify-between border border-slate-200 dark:border-slate-800 px-5 py-3 bg-white dark:bg-slate-900 rounded-2xl text-xs text-slate-500 dark:text-slate-400">
        <span class="font-mono tabular-nums" x-text="'Showing ' + (((boardPinsPage - 1) * boardPinsPageSize) + 1) + '–' + Math.min(boardPinsPage * boardPinsPageSize, filteredBoardPins.length) + ' of ' + filteredBoardPins.length + ' pins'"></span>
        <div class="flex items-center gap-2">
          <button type="button" @click="boardPinsPage = Math.max(1, boardPinsPage - 1)" :disabled="boardPinsPage <= 1"
                  class="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-1 text-xs font-semibold text-slate-700 dark:text-slate-300 disabled:opacity-40 cursor-pointer">Previous</button>
          <span class="font-mono tabular-nums text-slate-700 dark:text-slate-300" x-text="'Page ' + boardPinsPage + ' / ' + boardPinsTotalPages"></span>
          <button type="button" @click="boardPinsPage = boardPinsPage + 1" :disabled="boardPinsPage >= boardPinsTotalPages"
                  class="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-1 text-xs font-semibold text-slate-700 dark:text-slate-300 disabled:opacity-40 cursor-pointer">Next</button>
        </div>
      </div>
    </div>`;
}
