/**
 * Creator Hub Modals (src/ui/dashboard/dashboard-creator-modals.mjs)
 *
 * Extracted `< 250 LOC` sibling helper for `dashboard-creators.mjs`:
 * - Assign Existing Creators to Campaign modal
 * - Remove Creator confirmation modal with unchecked-by-default
 *   "Also remove from Personal Watchlist" opt-in checkbox (Lock 7)
 */

export function renderCreatorsAssignModal() {
  return `  <!-- Modal: Assign Existing Creators to Campaign -->
  <div x-show="isAssignExistingCreatorModalOpen" x-cloak
       class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/60 backdrop-blur-xs"
       @keydown.escape.window="closeAssignExistingCreatorModal()">
    <div class="relative w-full max-w-xl rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-2xl p-5 space-y-4 max-h-[85vh] flex flex-col"
         role="dialog" aria-modal="true" aria-label="Assign Creators to Campaign"
         @click.outside="closeAssignExistingCreatorModal()">
      <div class="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-3 shrink-0">
        <div class="flex items-center gap-2.5">
          <div class="h-9 w-9 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 flex items-center justify-center">
            <i data-lucide="user-check" class="w-4 h-4" aria-hidden="true"></i>
          </div>
          <div>
            <h3 class="text-sm font-semibold text-slate-900 dark:text-slate-100">Assign Creators to Campaign</h3>
            <p class="text-xs text-slate-500 dark:text-slate-400">Link creators from your catalog to monitor in this campaign.</p>
          </div>
        </div>
        <button type="button" @click="closeAssignExistingCreatorModal()" aria-label="Close assign creators modal"
                class="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
          <i data-lucide="x" class="w-4 h-4" aria-hidden="true"></i>
        </button>
      </div>

      <div class="relative shrink-0">
        <i data-lucide="search" class="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" aria-hidden="true"></i>
        <input type="text" x-model="assignCreatorSearch" @input.debounce.250ms="fetchAssignCatalogCreators(assignCreatorSearch)"
               aria-label="Search creators catalog"
               placeholder="Search creators by username or display name..."
               class="w-full pl-9 pr-3 py-2 text-xs rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-500" />
      </div>

      <div class="flex-1 overflow-y-auto space-y-2 pr-1 min-h-[220px]">
        <template x-if="isAssignExistingCreatorModalOpen && isLoadingAssignCatalog">
          <div class="py-8 text-center text-xs text-slate-500 dark:text-slate-400 font-mono">Loading creator catalog...</div>
        </template>
        <template x-if="isAssignExistingCreatorModalOpen && !isLoadingAssignCatalog">
          <div class="space-y-2">
            <template x-for="c in (assignCatalogCreators || []).filter(comp => !assignCreatorSearch.trim() || (comp.username && comp.username.toLowerCase().includes(assignCreatorSearch.toLowerCase().replace('@', ''))) || (comp.display_name && comp.display_name.toLowerCase().includes(assignCreatorSearch.toLowerCase()))).slice(0, 100)" :key="c.id || c.username">
              <div class="p-2.5 rounded-xl border border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3 hover:bg-slate-50 dark:hover:bg-slate-800/50 transition">
                <div class="flex items-center gap-2.5 min-w-0">
                  <template x-if="safeImg(c.avatar_url)">
                    <img :src="safeImg(c.avatar_url)" alt="" class="w-8 h-8 rounded-full object-cover shrink-0 border border-slate-200 dark:border-slate-800" />
                  </template>
                  <template x-if="!safeImg(c.avatar_url)">
                    <div class="w-8 h-8 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 flex items-center justify-center font-semibold text-xs shrink-0">
                      <span x-text="(c.username || '?')[0].toUpperCase()"></span>
                    </div>
                  </template>
                  <div class="min-w-0">
                    <div class="flex items-center gap-1.5 truncate">
                      <span class="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate" x-text="decodeText(c.display_name || c.username)"></span>
                      <span class="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400 truncate" x-text="'@' + cleanHandle(c.username)"></span>
                    </div>
                    <div class="text-[10px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                      <span x-text="formatCeilingMetric(c.monthly_reach) + ' audience'"></span>
                      <span> · </span>
                      <span x-text="formatNumber(c.total_pins || 0) + ' pins'"></span>
                    </div>
                  </div>
                </div>

                <button type="button"
                        @click="assignCreatorToFolder(c.competitor_id || c.id || c.username, scopedFolderId)"
                        class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-semibold transition shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                        :class="isCreatorInFolder(c.competitor_id || c.id || c.username, scopedFolderId)
                          ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                          : 'bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-800'">
                  <span x-show="isCreatorInFolder(c.competitor_id || c.id || c.username, scopedFolderId)" class="inline-flex items-center gap-1">
                    <i data-lucide="check" class="w-3 h-3" aria-hidden="true"></i>
                    <span>Linked</span>
                  </span>
                  <span x-show="!isCreatorInFolder(c.competitor_id || c.id || c.username, scopedFolderId)" class="inline-flex items-center gap-1">
                    <i data-lucide="plus" class="w-3 h-3" aria-hidden="true"></i>
                    <span>Link</span>
                  </span>
                </button>
              </div>
            </template>
            <div x-show="!assignCatalogCreators || assignCatalogCreators.length === 0" class="py-8 text-center text-xs text-slate-500 dark:text-slate-400">
              No matching creators found in catalog.
            </div>
          </div>
        </template>
      </div>

      <div class="flex items-center justify-between border-t border-slate-200 dark:border-slate-800 pt-3 shrink-0">
        <span class="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums" x-text="((folderCreatorMap[scopedFolderId] ? folderCreatorMap[scopedFolderId].size : (scopedFolderCreatorIds ? scopedFolderCreatorIds.size : 0)) || 0) + ' creators linked'"></span>
        <button type="button" @click="closeAssignExistingCreatorModal()"
                class="px-3.5 py-1.5 rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
          Done
        </button>
      </div>
    </div>
  </div>`;
}

export function renderRemoveCreatorModal() {
  return `  <!-- Modal: Confirm Unscoped Creator Removal (Personal Watchlist Isolated by Default) -->
  <div x-show="isRemoveCreatorModalOpen" x-cloak
       class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/60 backdrop-blur-xs"
       @keydown.escape.window="closeRemoveCreatorModal()">
    <div class="relative w-full max-w-md rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-2xl p-6 space-y-4"
         role="dialog" aria-modal="true" aria-labelledby="pae-remove-creator-title" aria-describedby="pae-remove-creator-desc"
         @click.outside="closeRemoveCreatorModal()">
      <div class="flex items-start justify-between gap-3">
        <div class="flex items-start gap-3">
          <div class="w-9 h-9 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 flex items-center justify-center shrink-0">
            <i data-lucide="trash-2" class="w-4 h-4" aria-hidden="true"></i>
          </div>
          <div>
            <h3 id="pae-remove-creator-title" class="text-sm font-semibold text-slate-900 dark:text-slate-100">Remove Creator</h3>
            <p id="pae-remove-creator-desc" class="text-xs text-slate-600 dark:text-slate-400 mt-1"
               x-text="'Remove @' + (removeCreatorTarget?.username || removeCreatorTarget?.numericId || '') + ' from your Creators workspace? Campaign links and tracked pins in this workspace will be unlinked.'"></p>
          </div>
        </div>
        <button type="button" @click="closeRemoveCreatorModal()" aria-label="Close remove creator modal"
                class="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
          <i data-lucide="x" class="w-4 h-4" aria-hidden="true"></i>
        </button>
      </div>

      <label for="pae-remove-creator-watchlist"
             class="flex items-start gap-2.5 p-3.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 cursor-pointer">
        <input id="pae-remove-creator-watchlist" type="checkbox"
               x-model="removeCreatorAlsoFromWatchlist"
               aria-describedby="pae-remove-creator-watchlist-hint"
               class="mt-0.5 rounded border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-slate-500 cursor-pointer" />
        <span class="text-xs">
          <span class="font-semibold text-slate-900 dark:text-slate-100 block">Also remove from Personal Watchlist</span>
          <span id="pae-remove-creator-watchlist-hint" class="text-[11px] text-slate-500 dark:text-slate-400 block mt-0.5">
            Leave unchecked to keep this creator in your Personal Watchlist.
          </span>
        </span>
      </label>

      <div class="pt-2 border-t border-slate-200 dark:border-slate-800 flex items-center justify-end gap-2">
        <button type="button" @click="closeRemoveCreatorModal()" :disabled="isRemovingCreator"
                class="px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-xs font-semibold text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 transition cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
          Cancel
        </button>
        <button type="button" @click="confirmRemoveCreator()" :disabled="isRemovingCreator"
                class="px-4 py-2 rounded-xl text-xs font-semibold bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white transition cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
          <span x-text="isRemovingCreator ? 'Removing...' : 'Remove Creator'">Remove Creator</span>
        </button>
      </div>
    </div>
  </div>`;
}
