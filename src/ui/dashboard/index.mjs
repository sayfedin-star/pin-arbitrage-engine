/**
 * Creator Hub & Account Studio UI (src/ui/dashboard/index.mjs)
 */

import { renderAppSidebar } from '../app-sidebar.mjs';
import { renderCreatorVisualFeedModal } from '../shared/creator-visual-feed-modal.mjs';
import { getDashboardBoardViewHtml } from './dashboard-board-view.mjs';
import { getDashboardCreatorsHtml } from './dashboard-creators.mjs';
import { renderClientJsScriptTag, renderPageBootstrapScript } from '../client-assets.mjs';
import { renderSharedDocumentHead, compactHtmlFragment } from '../shared-head.mjs';

export function getDashboardHtml(folderId = '') {
  const safeFolderId = String(folderId || '').replace(/[^a-zA-Z0-9_-]/g, '').trim();

  return `<!DOCTYPE html>
<html lang="en">
<head>
${renderSharedDocumentHead({
  title: 'Creators — Pin Arbitrage Engine'
})}
</head>
<body x-cloak class="bg-slate-50 text-slate-900 dark:bg-slate-950 dark:text-slate-100 min-h-screen font-sans selection:bg-slate-900 selection:text-white dark:selection:bg-slate-100 dark:selection:text-slate-900 antialiased transition-colors duration-200" x-data="dashboardApp('${safeFolderId}')" x-init="initDashboard()">

  ${renderAppSidebar({ activeNav: safeFolderId ? 'campaigns' : 'creators', isDashboardSpa: true, refreshHandler: 'refreshAll()' })}

  <!-- Main Content Area (Offset for Desktop Sidebar) -->
  <main id="main-content" class="flex-1 min-h-screen p-4 sm:p-6 lg:p-8 space-y-6 max-w-full overflow-x-hidden transition-all duration-300 ease-in-out" :class="isSidebarCollapsed ? 'md:!ml-20' : 'md:ml-64 lg:ml-72'">

    ${compactHtmlFragment(getDashboardBoardViewHtml())}

    <div x-show="!activeBoardName" x-cloak class="space-y-6">

      ${compactHtmlFragment(getDashboardCreatorsHtml({ safeFolderId }))}

    </div>

  </main>

  ${compactHtmlFragment(getDashboardModalsHtml())}

${renderPageBootstrapScript({ folderId: safeFolderId })}
${renderClientJsScriptTag('dashboard')}
</body>
</html>`;
}

function renderDashboardCreatorModals() {
  return `  <!-- Modal: Track Pinterest Creator -->
  <div x-show="isAddCompetitorModalOpen" x-cloak
       class="fixed inset-0 z-50 overflow-y-auto bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4"
       @keydown.escape.window="isAddCompetitorModalOpen = false">
    <div class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl w-full max-w-lg shadow-2xl p-6 space-y-5"
         role="dialog" aria-modal="true" aria-label="Track Pinterest Creator"
         @click.away="isAddCompetitorModalOpen = false">

      <div class="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-4">
        <div class="flex items-center gap-3">
          <div class="w-9 h-9 rounded-xl bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 flex items-center justify-center shrink-0">
            <i data-lucide="user-plus" class="w-4 h-4" aria-hidden="true"></i>
          </div>
          <div>
            <h3 class="font-semibold text-slate-900 dark:text-slate-100 text-sm">Track Pinterest Creator</h3>
            <p class="text-xs text-slate-500 dark:text-slate-400">Add a creator handle or profile URL to monitor audience, boards, and pins.</p>
          </div>
        </div>
        <button type="button" @click="isAddCompetitorModalOpen = false" aria-label="Close track creator modal"
                class="text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 transition cursor-pointer">
          <i data-lucide="x" class="w-4 h-4" aria-hidden="true"></i>
        </button>
      </div>

      <div class="space-y-4 text-xs">
        <div>
          <label for="pae-new-creator-handle" class="block font-semibold text-slate-800 dark:text-slate-200 mb-1.5">
            Pinterest Profile URL or Username
          </label>
          <div class="relative">
            <span class="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 font-mono text-xs">@</span>
            <input id="pae-new-creator-handle" type="text" x-model="newCompetitorHandle"
                   @keydown.enter.prevent="submitTrackCreatorUnified()"
                   placeholder="creatorhandle or https://pinterest.com/creatorhandle"
                   class="w-full pl-8 pr-3 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 text-xs focus:outline-none focus:ring-2 focus:ring-slate-500 font-mono" />
          </div>
          <p class="text-[11px] text-slate-500 dark:text-slate-400 mt-1">Accepts a raw handle or full Pinterest profile URL.</p>
        </div>

        <div class="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 space-y-3">
          <label for="pae-new-creator-watchlist" class="flex items-start gap-2.5 cursor-pointer">
            <input id="pae-new-creator-watchlist" type="checkbox" x-model="newCompetitorAddToWatchlist"
                   aria-describedby="pae-new-creator-watchlist-hint"
                   class="mt-0.5 rounded border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-slate-500 cursor-pointer" />
            <div>
              <span class="font-semibold text-slate-900 dark:text-slate-100 block">Add to Personal Watchlist</span>
              <span id="pae-new-creator-watchlist-hint" class="text-[11px] text-slate-500 dark:text-slate-400 block mt-0.5"
                    x-text="(!scopedFolderId && !folderFilter) ? 'Opt in to add this creator to your Personal Watchlist (required outside a campaign).' : 'Optional: also add this creator to your Personal Watchlist.'"></span>
            </div>
          </label>

          <label class="flex items-start gap-2.5 cursor-pointer pt-2.5 border-t border-slate-200 dark:border-slate-800">
            <input type="checkbox" x-model="newCompetitorSyncNow"
                   class="mt-0.5 rounded border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 focus:ring-slate-500" />
            <div>
              <span class="font-semibold text-slate-900 dark:text-slate-100 block">Dispatch initial sync immediately</span>
              <span class="text-[11px] text-slate-500 dark:text-slate-400 block mt-0.5">Queues a background sweep to populate audience, boards, and pin inventory.</span>
            </div>
          </label>
        </div>
      </div>

      <div class="pt-3 border-t border-slate-200 dark:border-slate-800 flex items-center justify-end gap-2">
        <button type="button" @click="isAddCompetitorModalOpen = false"
                class="px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-xs font-semibold text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 transition cursor-pointer">
          Cancel
        </button>
        <button type="button" @click="submitTrackCreatorUnified()" :disabled="!newCompetitorHandle.trim() || isSubmittingCreator"
                class="px-4 py-2 rounded-xl text-xs font-semibold bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white transition disabled:opacity-50 inline-flex items-center gap-1.5 cursor-pointer">
          <i data-lucide="plus" class="w-3.5 h-3.5" :class="isSubmittingCreator ? 'animate-spin' : ''" aria-hidden="true"></i>
          <span x-text="isSubmittingCreator ? 'Adding...' : 'Track Creator'">Track Creator</span>
        </button>
      </div>
    </div>
  </div>

  <!-- Modal: Board Sections Inspector -->
  <div x-show="isBoardSectionsModalOpen" x-cloak
       class="fixed inset-0 z-50 overflow-y-auto bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4"
       @keydown.escape.window="isBoardSectionsModalOpen = false">
    <div class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl w-full max-w-xl shadow-2xl p-5 space-y-4 text-slate-900 dark:text-slate-100"
         role="dialog" aria-modal="true" aria-label="Board Sections Inspector"
         @click.away="isBoardSectionsModalOpen = false">

      <div class="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-3">
        <div class="flex items-center gap-2.5 min-w-0">
          <div class="w-8 h-8 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 flex items-center justify-center shrink-0">
            <i data-lucide="folder" class="w-4 h-4" aria-hidden="true"></i>
          </div>
          <div class="min-w-0">
            <h3 class="font-semibold text-sm text-slate-900 dark:text-slate-100 truncate">
              <span>Board Sections: </span>
              <span x-text="decodeText(boardSectionsTitle)"></span>
            </h3>
            <p class="text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums truncate" x-text="'ID: ' + boardSectionsBoardId"></p>
          </div>
        </div>
        <button type="button" @click="isBoardSectionsModalOpen = false" aria-label="Close board sections modal"
                class="text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 transition cursor-pointer">
          <i data-lucide="x" class="w-4 h-4" aria-hidden="true"></i>
        </button>
      </div>

      <div class="space-y-3">
        <div x-show="isLoadingBoardSections" class="py-8 text-center space-y-2">
          <i data-lucide="loader" class="w-5 h-5 animate-spin mx-auto text-slate-500" aria-hidden="true"></i>
          <p class="text-xs text-slate-500 dark:text-slate-400 font-mono">Loading board sections...</p>
        </div>

        <div x-show="!isLoadingBoardSections && boardSectionsList.length === 0" class="py-8 text-center text-slate-500 dark:text-slate-400 text-xs">
          No subsections found for this board.
        </div>

        <div x-show="!isLoadingBoardSections && boardSectionsList.length > 0" class="divide-y divide-slate-100 dark:divide-slate-800 max-h-96 overflow-y-auto">
          <template x-for="sec in boardSectionsList" :key="sec.id || sec.title || sec.slug">
            <div class="py-2.5 px-3 flex items-center justify-between gap-3 hover:bg-slate-50 dark:hover:bg-slate-800/50 rounded-xl transition">
              <div class="flex items-center gap-2.5 min-w-0">
                <span class="w-7 h-7 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 flex items-center justify-center shrink-0">
                  <i data-lucide="folder-open" class="w-3.5 h-3.5" aria-hidden="true"></i>
                </span>
                <div class="min-w-0">
                  <div class="font-semibold text-xs text-slate-900 dark:text-slate-100 truncate" x-text="decodeText(sec.title || sec.name || 'Untitled Section')"></div>
                  <div class="text-[10px] text-slate-500 dark:text-slate-400 font-mono truncate" x-text="sec.slug || 'default'"></div>
                </div>
              </div>
              <div class="flex items-center gap-3 font-mono tabular-nums text-xs shrink-0">
                <span class="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 font-semibold" x-text="formatNumber(sec.pin_count || 0) + ' pins'"></span>
                <a :href="safeUrl(sec.url || ('https://www.pinterest.com/' + encodeURIComponent(cleanHandle(activeCreator?.username)) + '/' + encodeURIComponent(normalizeBoardSlug(boardSectionsTitle || activeBoardName || '')) + '/' + encodeURIComponent(String(sec.slug || '').replace(/^[/]+|[/]+$/g, '')) + '/'))"
                   target="_blank" rel="noopener noreferrer" aria-label="Open section on Pinterest"
                   class="text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 transition">
                  <i data-lucide="external-link" class="w-3.5 h-3.5" aria-hidden="true"></i>
                </a>
              </div>
            </div>
          </template>
        </div>
      </div>

      <div class="pt-3 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between text-xs">
        <span class="text-slate-500 dark:text-slate-400 font-mono tabular-nums text-[11px]" x-text="boardSectionsList.length + ' sections'"></span>
        <button type="button" @click="isBoardSectionsModalOpen = false"
                class="px-3.5 py-1.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 transition cursor-pointer">
          Close
        </button>
      </div>
    </div>
  </div>`;
}

function getDashboardModalsHtml() {
  return [
    renderDashboardCreatorModals(),
    renderCreatorVisualFeedModal({ variant: 'dashboard' })
  ].filter(Boolean).join('\n\n');
}
