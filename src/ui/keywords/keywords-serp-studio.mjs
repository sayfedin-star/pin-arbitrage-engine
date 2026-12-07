/**
 * SERP Studio View & Floating Bulk Action Bar
 */
import { renderSerpStudioHeader } from './serp-studio-header.mjs';
import { renderSerpStudioMatrixTab } from './serp-studio-matrix-tab.mjs';
import { renderSerpStudioPromotedTab } from './serp-studio-promoted-tab.mjs';
import { renderSerpStudioTrendsTab } from './serp-studio-trends-tab.mjs';
import { renderSerpStudioIntelligenceTab } from './serp-studio-intelligence-tab.mjs';
import { renderSerpStudioOverlays } from './serp-studio-overlays.mjs';

export function getKeywordsSerpStudioViewHtml() {
  return `    <!-- SERP STUDIO VIEW (viewModeLevel === 'serp_studio') -->
    <div x-show="viewModeLevel === 'serp_studio'" x-cloak class="space-y-6">

${renderSerpStudioHeader()}

    <!-- FULL-WIDTH TABBED WORKSPACE -->
    <section class="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xs overflow-hidden">

${renderSerpStudioMatrixTab()}

${renderSerpStudioPromotedTab()}

${renderSerpStudioTrendsTab()}

${renderSerpStudioIntelligenceTab()}

    </section>

    </div>

${renderSerpStudioOverlays()}

  <!-- ELEVATED FLOATING BULK ACTION BAR (DASHBOARD) -->
  <div x-show="viewModeLevel === 'dashboard' && selectedKeywordIds.length > 0" x-cloak
       x-transition:enter="transition ease-out duration-200"
       x-transition:enter-start="opacity-0 translate-y-6"
       x-transition:enter-end="opacity-100 translate-y-0"
       x-transition:leave="transition ease-in duration-150"
       x-transition:leave-start="opacity-100 translate-y-0"
       x-transition:leave-end="opacity-0 translate-y-6"
       class="fixed bottom-6 inset-x-0 mx-auto w-fit z-50 bg-slate-900 dark:bg-slate-950 border border-slate-700 dark:border-slate-800 shadow-2xl px-4 sm:px-5 py-2.5 rounded-2xl flex flex-wrap items-center gap-2 text-xs text-slate-100">
    <div class="flex items-center space-x-2">
      <span class="px-2.5 py-1 rounded-lg bg-slate-800 text-slate-100 font-mono tabular-nums font-semibold" x-text="selectedKeywordIds.length + ' selected'"></span>
    </div>

    <div class="h-4 w-px bg-slate-700 hidden sm:block"></div>

    <button type="button" @click="bulkSyncKeywords()" :disabled="isBulkLoading"
            class="px-3 py-1.5 rounded-xl font-semibold bg-white text-slate-900 hover:bg-slate-100 transition flex items-center space-x-1.5 cursor-pointer disabled:opacity-50">
      <i data-lucide="refresh-cw" class="w-3.5 h-3.5" :class="isBulkLoading ? 'animate-spin' : ''"></i>
      <span>Sync via Fleet</span>
    </button>

    <button type="button" @click="openBulkFolderModal()" :disabled="isBulkLoading"
            class="px-3 py-1.5 rounded-xl font-medium bg-slate-800 hover:bg-slate-700 text-slate-100 border border-slate-700 transition flex items-center space-x-1.5 cursor-pointer disabled:opacity-50">
      <i data-lucide="folder-plus" class="w-3.5 h-3.5"></i>
      <span>Add to Campaign</span>
    </button>

    <button type="button" @click="bulkToggleKeywordStatus(false)" :disabled="isBulkLoading"
            class="px-3 py-1.5 rounded-xl font-medium bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 transition flex items-center space-x-1.5 cursor-pointer disabled:opacity-50">
      <i data-lucide="pause-circle" class="w-3.5 h-3.5"></i>
      <span>Pause</span>
    </button>

    <button type="button" @click="bulkToggleKeywordStatus(true)" :disabled="isBulkLoading"
            class="px-3 py-1.5 rounded-xl font-medium bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 transition flex items-center space-x-1.5 cursor-pointer disabled:opacity-50">
      <i data-lucide="play-circle" class="w-3.5 h-3.5"></i>
      <span>Resume</span>
    </button>

    <template x-if="activeFolderId">
      <div class="flex items-center gap-2">
        <button type="button" @click="bulkRemoveFromActiveFolder()" :disabled="isBulkLoading"
                class="px-3 py-1.5 rounded-xl font-medium bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 transition flex items-center space-x-1.5 cursor-pointer disabled:opacity-50"
                title="Remove selected keywords from this campaign (keeps global history)">
          <i data-lucide="folder-minus" class="w-3.5 h-3.5"></i>
          <span>Remove</span>
        </button>
        <button type="button" @click="bulkDeleteKeywords()" :disabled="isBulkLoading"
                class="px-3 py-1.5 rounded-xl font-medium bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 transition flex items-center space-x-1.5 cursor-pointer disabled:opacity-50"
                title="Permanently delete selected keywords across all campaigns">
          <i data-lucide="trash-2" class="w-3.5 h-3.5"></i>
          <span>Delete</span>
        </button>
      </div>
    </template>
    <template x-if="!activeFolderId">
      <button type="button" @click="bulkDeleteKeywords()" :disabled="isBulkLoading"
              class="px-3 py-1.5 rounded-xl font-medium bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 transition flex items-center space-x-1.5 cursor-pointer disabled:opacity-50">
        <i data-lucide="trash-2" class="w-3.5 h-3.5"></i>
        <span>Delete</span>
      </button>
    </template>

    <button type="button" @click="clearSelectedKeywords()" aria-label="Clear selection"
            class="p-1.5 rounded-xl hover:bg-slate-800 text-slate-400 hover:text-white transition cursor-pointer" title="Clear Selection">
      <i data-lucide="x" class="w-4 h-4"></i>
    </button>
  </div>
`;
}
