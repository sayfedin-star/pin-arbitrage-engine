/**
 * Creator Hub & Account Studio UI (src/ui/dashboard/index.mjs)
 * Includes Dedicated Board Detail View (`/:username/:board`) & Studio Modals.
 */

import { renderAppSidebar } from '../app-sidebar.mjs';
import { renderCreatorVisualFeedModal } from '../shared/creator-visual-feed-modal.mjs';
import { renderStudioMainOpen, renderStudioTh, renderPaginationBar } from '../shared/ssr-primitives.mjs';
import { getDashboardCreatorsHtml } from './dashboard-creators.mjs';
import { renderClientJsScriptTag, renderPageBootstrapScript } from '../client-assets.mjs';
import { renderSharedDocumentHead, compactHtmlFragment } from '../shared-head.mjs';
import { renderIcon } from '../shared/pae-icon.mjs';

function renderBoardKpiCard(title, valueExpr, subHtml) {
  return `<div class="pae-card p-4 space-y-1">
    <div class="text-[10px] font-sans font-semibold uppercase tracking-wider pae-muted">${title}</div>
    <div class="text-xl font-bold pae-text" x-text="${valueExpr}"></div>
    ${subHtml}
  </div>`;
}

function getDashboardBoardViewHtml() {
  const filterBtn = (key, label) =>
    `<button type="button" @click="boardPinsFilter = '${key}'; boardPinsPage = 1; fetchBoardPinsPage()" class="px-3 py-1 rounded-lg transition cursor-pointer" :class="boardPinsFilter === '${key}' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400'">${label}</button>`;
  const viewBtn = (mode, label) =>
    `<button type="button" @click="boardPinsViewMode = '${mode}'" class="px-2.5 py-1 rounded-lg transition cursor-pointer" :class="boardPinsViewMode === '${mode}' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400'">${label}</button>`;

  return `    <!-- DEDICATED BOARD DETAIL VIEW -->
    <div x-show="activeBoardName" x-cloak class="space-y-6 max-w-7xl mx-auto">

      <!-- Breadcrumbs & Actions -->
      <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pb-3 border-b pae-border">
        <div class="flex items-center gap-2 flex-wrap text-xs pae-muted">
          <button type="button" @click="closeBoardPage()" class="pae-btn px-3 py-1.5 font-semibold">
            ${renderIcon('arrow-left', 'w-3.5 h-3.5')}
            <span>Back to @<span x-text="cleanHandle(activeBoardCreator ? activeBoardCreator.username : (activeCreator ? activeCreator.username : ''))"></span></span>
          </button>
          <span>/</span>
          <span class="font-semibold pae-text" x-text="decodeText(activeBoardName)"></span>
        </div>

        <div class="flex items-center gap-2 flex-wrap">
          <template x-if="activeBoard?.board_id || activeBoard?.id">
            <button type="button" @click="openBoardVisualFeed(activeBoard)" class="pae-btn px-3 py-1.5 font-semibold focus-visible:ring-2">
              ${renderIcon('grid-2x2', 'w-3.5 h-3.5')}
              <span>Peek 50</span>
            </button>
          </template>
          <button type="button" @click="dispatchCreatorCrawlScope('single_board', { boardIds: activeBoard?.board_id ? [activeBoard.board_id] : [], boardName: activeBoardName })" :disabled="isSyncingActiveCreator"
                  class="pae-btn px-3 py-1.5 font-semibold disabled:opacity-50">
            ${renderIcon('refresh-cw', 'w-3.5 h-3.5', `:class="isSyncingActiveCreator ? 'animate-spin' : ''"`)}
            <span>Crawl Board</span>
          </button>
          <a :href="activeBoard ? safeUrl(activeBoard.url || ('https://www.pinterest.com/' + encodeURIComponent(cleanHandle(activeBoardCreator ? activeBoardCreator.username : (activeCreator ? activeCreator.username : ''))) + '/' + encodeURIComponent(normalizeBoardSlug(activeBoardName || '')) + '/')) : '#'"
             target="_blank" rel="noopener noreferrer" class="pae-btn-pri px-3 py-1.5">
            <span>View on Pinterest</span>
            ${renderIcon('external-link', 'w-3.5 h-3.5')}
          </a>
        </div>
      </div>

      <!-- Board Hero Card -->
      <div class="pae-card p-5 flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div class="flex items-start sm:items-center gap-4 min-w-0">
          <div class="w-16 h-16 rounded-2xl overflow-hidden bg-slate-100 dark:bg-slate-800 border pae-border shrink-0">
            <template x-if="activeBoard && safeImg(activeBoard.image_cover_url)">
              <img :src="safeImg(activeBoard.image_cover_url)" alt="" class="w-full h-full object-cover" />
            </template>
            <template x-if="!activeBoard || !safeImg(activeBoard.image_cover_url)">
              <div class="w-full h-full flex items-center justify-center text-slate-400">${renderIcon('layout-grid', 'w-6 h-6')}</div>
            </template>
          </div>
          <div class="space-y-1 min-w-0">
            <h1 class="text-xl font-bold pae-text truncate" x-text="decodeText(activeBoardName)"></h1>
            <div class="flex items-center gap-2 text-xs pae-muted pae-num flex-wrap">
              <span x-text="'@' + cleanHandle(activeBoardCreator ? activeBoardCreator.username : (activeCreator ? activeCreator.username : ''))"></span>
              <span>·</span>
              <span x-text="(activeBoard && activeBoard.board_created_at) ? ('Created ' + new Date(activeBoard.board_created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })) : 'Public Board'"></span>
              <template x-if="activeBoard && activeBoard.last_pinned_at">
                <span x-text="'· Last pinned ' + new Date(activeBoard.last_pinned_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })"></span>
              </template>
            </div>
            <template x-if="activeBoard && activeBoard.description">
              <p class="text-xs pae-muted line-clamp-2 max-w-2xl" x-text="decodeText(activeBoard.description)"></p>
            </template>
          </div>
        </div>
      </div>

      <!-- Related Topics Chips -->
      <template x-if="activeBoard && activeBoard.board_vase && activeBoard.board_vase.length > 0">
        <div class="pae-card p-4 space-y-2">
          <div class="pae-th">Related Board Topics</div>
          <div class="flex flex-wrap gap-1.5">
            <template x-for="v in activeBoard.board_vase" :key="v.text || v">
              <button type="button" @click="boardPinsSearch = (v.text || v); boardPinsPage = 1; fetchBoardPinsPage()" class="pae-badge rounded-lg px-2.5 py-1 text-xs hover:bg-slate-200 dark:hover:bg-slate-700 transition cursor-pointer" x-text="'#' + decodeText(v.text || v)"></button>
            </template>
          </div>
        </div>
      </template>

      <!-- 4 KPI Cards -->
      <div class="grid grid-cols-2 sm:grid-cols-4 gap-3 pae-num">
        ${renderBoardKpiCard('Board Pins', '(activeBoard && activeBoard.pin_count ? activeBoard.pin_count : 0) || boardPinsKpis?.indexed_pins || boardPinsTotal || boardPins.length || 0', `<div class="text-[11px] font-sans pae-muted" x-text="formatNumber(boardPinsKpis?.indexed_pins ?? boardPinsTotal ?? boardPins.length) + ' indexed'"></div>`)}
        ${renderBoardKpiCard('Total Saves', "boardTotalSaves != null ? formatNumber(boardTotalSaves) : '—'", '<div class="text-[11px] font-sans pae-muted">Cumulative saves</div>')}
        ${renderBoardKpiCard('High-Engagement Pins', 'formatNumber(boardWinningPinsCount)', '<div class="text-[11px] font-sans pae-muted">Top performers</div>')}
        ${renderBoardKpiCard('Product Pins', 'formatNumber(boardProductPinsCount)', '<div class="text-[11px] font-sans pae-muted">Shopping &amp; catalog</div>')}
      </div>

      <!-- Filter, Search & View Mode Bar -->
      <div class="pae-card p-4 flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div class="inline-flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-950 rounded-xl border pae-border text-xs font-semibold self-start">
          ${filterBtn('all', 'All')}
          ${filterBtn('qualified', 'High Engagement')}
          ${filterBtn('product', 'Products')}
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <div class="relative">
            ${renderIcon('search', 'w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2')}
            <input type="text" x-model="boardPinsSearch" @input.debounce.250ms="boardPinsPage = 1; fetchBoardPinsPage()" aria-label="Search board pins" placeholder="Search title or domain..." class="pae-input h-9 w-48 sm:w-56 pl-8 pr-3" />
          </div>
          <select x-model="boardPinsSort" @change="boardPinsPage = 1; fetchBoardPinsPage()" aria-label="Sort board pins" class="pae-input h-9 px-3 font-semibold cursor-pointer">
            <option value="saves_desc">Most Saves</option>
            <option value="repins_desc">Most Repins</option>
            <option value="velocity">Highest Velocity</option>
            <option value="newest">Newest Pinned</option>
          </select>
          <div class="inline-flex items-center rounded-xl border pae-border bg-slate-100 dark:bg-slate-950 p-0.5 text-xs font-semibold">
            ${viewBtn('grid', 'Grid')}
            ${viewBtn('table', 'Table')}
          </div>
        </div>
      </div>

      <div x-show="isLoadingBoardPins" class="py-14 text-center text-xs pae-muted font-mono">Loading board pins...</div>

      <div x-show="!isLoadingBoardPins && filteredBoardPins.length === 0" class="pae-card p-12 text-center space-y-2">
        <h3 class="text-sm font-semibold pae-text">No pins found for this board</h3>
        <p class="text-xs pae-muted">Sync this board or clear active search filters.</p>
      </div>

      <!-- Grid View -->
      <div x-show="!isLoadingBoardPins && boardPinsViewMode === 'grid' && paginatedBoardPins.length > 0" class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
        <template x-for="p in paginatedBoardPins" :key="p.pin_id || p.id">
          <div class="pae-card group flex flex-col overflow-hidden hover:border-slate-400 dark:hover:border-slate-600 transition">
            <div class="relative h-60 w-full overflow-hidden bg-slate-100 dark:bg-slate-950 cursor-pointer" @click="openPinPage(p)">
              <img :src="safeImg(p.image_url)" :alt="decodeText(p.title || 'Pin')" loading="lazy" class="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300" onerror="if(window.handlePinImgError){window.handlePinImgError(this)}else{this.onerror=null}" />
              <div class="absolute bottom-2 inset-x-2 flex items-center justify-between text-[11px] pae-num text-white">
                <span class="px-2 py-0.5 rounded-lg bg-slate-950/75 font-semibold" x-text="(p.saves ?? p.save_count) != null ? (formatNumber(p.saves ?? p.save_count) + ' saves') : '—'"></span>
                <template x-if="Number(p.repins ?? p.repin_count ?? 0) > 0">
                  <span class="px-2 py-0.5 rounded-lg bg-slate-950/75" x-text="formatNumber(p.repins ?? p.repin_count) + ' repins'"></span>
                </template>
              </div>
            </div>
            <div class="p-3.5 flex-1 flex flex-col justify-between space-y-2">
              <a :href="getPinActionHref(p)" :target="hasPinDossier(p) ? null : '_blank'" :rel="hasPinDossier(p) ? null : 'noopener noreferrer'" @click="onPinPageLinkClick($event, p)"
                 class="font-semibold text-xs pae-text hover:underline line-clamp-2" x-text="decodeText(p.title || 'Untitled Pin')"></a>
              <div class="flex items-center justify-between text-[11px] pae-num pae-muted pt-2 border-t pae-border">
                <span class="truncate max-w-[140px]" x-text="p.link_domain || p.domain || '—'"></span>
                <span x-text="p.created_at_pinterest ? new Date(p.created_at_pinterest).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : '—'"></span>
              </div>
            </div>
          </div>
        </template>
      </div>

      <!-- Table View -->
      <div x-show="!isLoadingBoardPins && boardPinsViewMode === 'table' && paginatedBoardPins.length > 0" class="pae-card overflow-hidden">
        <div class="overflow-x-auto">
          <table class="w-full text-left text-xs border-collapse">
            <thead class="bg-slate-50 dark:bg-slate-950/60 border-b pae-border">
              <tr>
                ${renderStudioTh({ label: 'Pin', className: 'py-3 px-4 w-14' })}
                ${renderStudioTh({ label: 'Title &amp; Destination', className: 'py-3 px-4' })}
                ${renderStudioTh({ label: 'Saves', align: 'right', className: 'py-3 px-4' })}
                ${renderStudioTh({ label: 'Repins', align: 'right', className: 'py-3 px-4' })}
                ${renderStudioTh({ label: '24h Vel', align: 'right', className: 'py-3 px-4' })}
                ${renderStudioTh({ label: 'Date', align: 'right', className: 'py-3 px-4' })}
              </tr>
            </thead>
            <tbody class="divide-y divide-slate-100 dark:divide-slate-800/80 pae-num">
              <template x-for="p in paginatedBoardPins" :key="p.pin_id || p.id">
                <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition">
                  <td class="py-2.5 px-4 w-14">
                    <a :href="getPinActionHref(p)" :target="hasPinDossier(p) ? null : '_blank'" :rel="hasPinDossier(p) ? null : 'noopener noreferrer'" @click="onPinPageLinkClick($event, p)" class="block w-10 h-14 rounded-lg overflow-hidden border pae-border bg-slate-100 dark:bg-slate-800">
                      <img :src="safeImg(p.image_url)" alt="" loading="lazy" class="w-full h-full object-cover" onerror="if(window.handlePinImgError){window.handlePinImgError(this)}else{this.onerror=null}" />
                    </a>
                  </td>
                  <td class="py-2.5 px-4 font-sans max-w-md">
                    <a :href="getPinActionHref(p)" :target="hasPinDossier(p) ? null : '_blank'" :rel="hasPinDossier(p) ? null : 'noopener noreferrer'" @click="onPinPageLinkClick($event, p)"
                       class="font-semibold pae-text hover:underline line-clamp-2" x-text="decodeText(p.title || 'Untitled Pin')"></a>
                    <div class="text-[11px] font-mono pae-muted mt-0.5" x-text="p.link_domain || p.domain || '—'"></div>
                  </td>
                  <td class="py-2.5 px-4 text-right font-semibold pae-text" x-text="formatNumber(p.saves ?? p.save_count)"></td>
                  <td class="py-2.5 px-4 text-right text-slate-700 dark:text-slate-300" x-text="(p.repins ?? p.repin_count) != null ? formatNumber(p.repins ?? p.repin_count) : '—'"></td>
                  <td class="py-2.5 px-4 text-right">
                    <span :class="Number(p.delta_saves_24h ?? p.velocity ?? 0) > 0 ? 'text-emerald-700 dark:text-emerald-400 font-semibold' : 'pae-muted'" x-text="formatVelocity(p.delta_saves_24h ?? p.velocity)"></span>
                  </td>
                  <td class="py-2.5 px-4 text-right pae-muted" x-text="p.created_at_pinterest ? new Date(p.created_at_pinterest).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : '—'"></td>
                </tr>
              </template>
            </tbody>
          </table>
        </div>
      </div>

      ${renderPaginationBar({
        showExpr: '!isLoadingBoardPins && filteredBoardPins.length > 0',
        summaryExpr: "'Showing ' + (((boardPinsPage - 1) * boardPinsPageSize) + 1) + '–' + Math.min(boardPinsPage * boardPinsPageSize, _boardPinsServerPaged ? boardPinsTotal : filteredBoardPins.length) + ' of ' + formatNumber(_boardPinsServerPaged ? boardPinsTotal : filteredBoardPins.length) + ' pins'",
        pageExpr: 'boardPinsPage',
        totalPagesExpr: 'boardPinsTotalPages',
        pagePrefix: 'Page ',
        prevClick: 'if (boardPinsPage > 1) { boardPinsPage--; fetchBoardPinsPage(); }',
        nextClick: 'if (boardPinsPage < boardPinsTotalPages) { boardPinsPage++; fetchBoardPinsPage(); }',
        limitModel: 'boardPinsPageSize',
        limitChange: 'boardPinsPage = 1; fetchBoardPinsPage()',
        limitAriaLabel: 'Board pins rows per page',
        className: 'pae-card px-5 py-3'
      })}
    </div>`;
}

function renderDashboardCreatorModals() {
  return `  <!-- Modal: Track Pinterest Creator -->
  <div x-show="isAddCompetitorModalOpen" x-cloak class="pae-backdrop z-50 overflow-y-auto flex items-center justify-center p-4" @keydown.escape.window="isAddCompetitorModalOpen = false">
    <div class="pae-card w-full max-w-lg shadow-2xl p-6 space-y-5" role="dialog" aria-modal="true" aria-label="Track Pinterest Creator" @click.away="isAddCompetitorModalOpen = false">
      <div class="flex items-center justify-between border-b pae-border pb-4">
        <div class="flex items-center gap-3">
          <div class="w-9 h-9 rounded-xl bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 flex items-center justify-center shrink-0">
            ${renderIcon('user-plus', 'w-4 h-4')}
          </div>
          <div>
            <h3 class="font-semibold pae-text text-sm">Track Pinterest Creator</h3>
            <p class="text-xs pae-muted">Add a creator handle or profile URL to monitor audience, boards, and pins.</p>
          </div>
        </div>
        <button type="button" @click="isAddCompetitorModalOpen = false" aria-label="Close track creator modal" class="pae-icon-btn border-0 bg-transparent p-1.5 rounded-lg">
          ${renderIcon('x', 'w-4 h-4')}
        </button>
      </div>

      <div class="space-y-4 text-xs">
        <div>
          <label for="pae-new-creator-handle" class="block font-semibold text-slate-800 dark:text-slate-200 mb-1.5">Pinterest Profile URL or Username</label>
          <div class="relative">
            <span class="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 font-mono text-xs">@</span>
            <input id="pae-new-creator-handle" type="text" x-model="newCompetitorHandle" @keydown.enter.prevent="submitTrackCreatorUnified()"
                   placeholder="creatorhandle or https://pinterest.com/creatorhandle" class="pae-input w-full pl-8 pr-3 py-2.5 font-mono" />
          </div>
          <p class="text-[11px] pae-muted mt-1">Accepts a raw handle or full Pinterest profile URL.</p>
        </div>

        <div class="pae-panel p-3.5 space-y-3">
          <label for="pae-new-creator-watchlist" class="flex items-start gap-2.5 cursor-pointer">
            <input id="pae-new-creator-watchlist" type="checkbox" x-model="newCompetitorAddToWatchlist" aria-describedby="pae-new-creator-watchlist-hint"
                   class="mt-0.5 rounded border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-slate-500 cursor-pointer" />
            <div>
              <span class="font-semibold pae-text block">Add to Personal Watchlist</span>
              <span id="pae-new-creator-watchlist-hint" class="text-[11px] pae-muted block mt-0.5"
                    x-text="(!scopedFolderId && !folderFilter) ? 'Opt in to add this creator to your Personal Watchlist (required outside a campaign).' : 'Optional: also add this creator to your Personal Watchlist.'"></span>
            </div>
          </label>
          <label class="flex items-start gap-2.5 cursor-pointer pt-2.5 border-t pae-border">
            <input type="checkbox" x-model="newCompetitorSyncNow" class="mt-0.5 rounded border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 focus:ring-slate-500" />
            <div>
              <span class="font-semibold pae-text block">Dispatch initial sync immediately</span>
              <span class="text-[11px] pae-muted block mt-0.5">Queues a background sweep to populate audience, boards, and pin inventory.</span>
            </div>
          </label>
        </div>
      </div>

      <div class="pt-3 border-t pae-border flex items-center justify-end gap-2">
        <button type="button" @click="isAddCompetitorModalOpen = false" class="pae-btn px-4 py-2 font-semibold">Cancel</button>
        <button type="button" @click="submitTrackCreatorUnified()" :disabled="!newCompetitorHandle.trim() || isSubmittingCreator" class="pae-btn-pri px-4 py-2 disabled:opacity-50">
          ${renderIcon('plus', 'w-3.5 h-3.5', `:class="isSubmittingCreator ? 'animate-spin' : ''"`)}
          <span x-text="isSubmittingCreator ? 'Adding...' : 'Track Creator'">Track Creator</span>
        </button>
      </div>
    </div>
  </div>

  <!-- Modal: Board Sections Inspector -->
  <div x-show="isBoardSectionsModalOpen" x-cloak class="pae-backdrop z-50 overflow-y-auto flex items-center justify-center p-4" @keydown.escape.window="isBoardSectionsModalOpen = false">
    <div class="pae-card w-full max-w-xl shadow-2xl p-5 space-y-4 pae-text" role="dialog" aria-modal="true" aria-label="Board Sections Inspector" @click.away="isBoardSectionsModalOpen = false">
      <div class="flex items-center justify-between border-b pae-border pb-3">
        <div class="flex items-center gap-2.5 min-w-0">
          <div class="w-8 h-8 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 flex items-center justify-center shrink-0">
            ${renderIcon('folder', 'w-4 h-4')}
          </div>
          <div class="min-w-0">
            <h3 class="font-semibold text-sm pae-text truncate"><span>Board Sections: </span><span x-text="decodeText(boardSectionsTitle)"></span></h3>
            <p class="text-[11px] pae-muted pae-num truncate" x-text="'ID: ' + boardSectionsBoardId"></p>
          </div>
        </div>
        <button type="button" @click="isBoardSectionsModalOpen = false" aria-label="Close board sections modal" class="pae-icon-btn border-0 bg-transparent p-1.5 rounded-lg">
          ${renderIcon('x', 'w-4 h-4')}
        </button>
      </div>

      <div class="space-y-3">
        <div x-show="isLoadingBoardSections" class="py-8 text-center space-y-2">
          ${renderIcon('loader', 'w-5 h-5 animate-spin mx-auto pae-muted')}
          <p class="text-xs pae-muted font-mono">Loading board sections...</p>
        </div>
        <div x-show="!isLoadingBoardSections && boardSectionsList.length === 0" class="py-8 text-center pae-muted text-xs">No subsections found for this board.</div>
        <div x-show="!isLoadingBoardSections && boardSectionsList.length > 0" class="divide-y divide-slate-100 dark:divide-slate-800 max-h-96 overflow-y-auto">
          <template x-for="sec in boardSectionsList" :key="sec.id || sec.title || sec.slug">
            <div class="py-2.5 px-3 flex items-center justify-between gap-3 hover:bg-slate-50 dark:hover:bg-slate-800/50 rounded-xl transition">
              <div class="flex items-center gap-2.5 min-w-0">
                <span class="w-7 h-7 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 flex items-center justify-center shrink-0">
                  ${renderIcon('folder-open', 'w-3.5 h-3.5')}
                </span>
                <div class="min-w-0">
                  <div class="font-semibold text-xs pae-text truncate" x-text="decodeText(sec.title || sec.name || 'Untitled Section')"></div>
                  <div class="text-[10px] pae-muted font-mono truncate" x-text="sec.slug || 'default'"></div>
                </div>
              </div>
              <div class="flex items-center gap-3 pae-num text-xs shrink-0">
                <span class="pae-badge rounded-md border-0 font-semibold" x-text="formatNumber(sec.pin_count || 0) + ' pins'"></span>
                <a :href="safeUrl(sec.url || ('https://www.pinterest.com/' + encodeURIComponent(cleanHandle(activeCreator?.username)) + '/' + encodeURIComponent(normalizeBoardSlug(boardSectionsTitle || activeBoardName || '')) + '/' + encodeURIComponent(String(sec.slug || '').replace(/^[/]+|[/]+$/g, '')) + '/'))"
                   target="_blank" rel="noopener noreferrer" aria-label="Open section on Pinterest" class="text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 transition">
                  ${renderIcon('external-link', 'w-3.5 h-3.5')}
                </a>
              </div>
            </div>
          </template>
        </div>
      </div>

      <div class="pt-3 border-t pae-border flex items-center justify-between text-xs">
        <span class="pae-muted pae-num text-[11px]" x-text="boardSectionsList.length + ' sections'"></span>
        <button type="button" @click="isBoardSectionsModalOpen = false" class="pae-btn px-3.5 py-1.5 bg-slate-50 dark:bg-slate-800 font-semibold">Close</button>
      </div>
    </div>
  </div>`;
}

export function getDashboardHtml(folderId = '') {
  const safeFolderId = String(folderId || '').replace(/[^a-zA-Z0-9_-]/g, '').trim();
  const modalsHtml = [renderDashboardCreatorModals(), renderCreatorVisualFeedModal({ variant: 'dashboard' })].filter(Boolean).join('\n\n');

  return `<!DOCTYPE html>
<html lang="en">
<head>
${renderSharedDocumentHead({
  title: 'Creators — Pin Arbitrage Engine'
})}
</head>
<body x-cloak class="bg-slate-50 dark:bg-slate-950 pae-text min-h-screen font-sans selection:bg-slate-900 selection:text-white dark:selection:bg-slate-100 dark:selection:text-slate-900 antialiased transition-colors duration-200" x-data="dashboardApp('${safeFolderId}')" x-init="initDashboard()">

  ${renderAppSidebar({ activeNav: safeFolderId ? 'campaigns' : 'creators', isDashboardSpa: true, refreshHandler: 'refreshAll()' })}

  ${renderStudioMainOpen()}
    ${compactHtmlFragment(getDashboardBoardViewHtml())}

    <div x-show="!activeBoardName" x-cloak class="space-y-6">
      ${compactHtmlFragment(getDashboardCreatorsHtml({ safeFolderId }))}
    </div>
  </main>

  ${compactHtmlFragment(modalsHtml)}

${renderPageBootstrapScript({ folderId: safeFolderId })}
${renderClientJsScriptTag('dashboard')}
</body>
</html>`;
}
