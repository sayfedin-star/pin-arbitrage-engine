/**
 * Campaign Folders Modals (New Campaign, Delete Campaign, Shared Creator Visual Feed Modal)
 */
import { renderCreatorVisualFeedModal } from '../shared/creator-visual-feed-modal.mjs';
import { renderIcon } from '../shared/pae-icon.mjs';

export function getFoldersModalsHtml() {
  return `
  <!-- New Campaign Modal -->
  <div x-show="openNewFolderModal" @keydown.escape.window="openNewFolderModal = false; newFolderConflict = null" class="pae-backdrop z-50 flex items-center justify-center p-4" x-cloak>
    <div @click.away="openNewFolderModal = false; newFolderConflict = null" class="pae-card max-w-md w-full p-6 shadow-xl flex flex-col gap-4" role="dialog" aria-modal="true" aria-label="Create New Campaign">
      <div class="flex items-center justify-between border-b pae-border pb-3">
        <h3 class="text-sm font-bold pae-text flex items-center gap-2">
          ${renderIcon('folder', 'w-4 h-4 text-slate-500 shrink-0')}
          <span>Create New Campaign</span>
        </h3>
        <button type="button" @click="openNewFolderModal = false; newFolderConflict = null" aria-label="Close modal" class="pae-icon-btn p-1 rounded-lg border-transparent bg-transparent">
          ${renderIcon('x', 'w-4 h-4')}
        </button>
      </div>

      <div class="flex flex-col gap-3">
        <div>
          <label for="new-folder-name" class="text-xs pae-muted block mb-1 font-medium">Campaign Name *</label>
          <input id="new-folder-name" type="text" x-model="newFolderName" @input="newFolderConflict = null" placeholder="e.g. High-Velocity Dinners 2026" class="pae-input w-full p-2.5 bg-slate-50 dark:bg-slate-950 font-sans">
          <template x-if="getDuplicateNewFolderMatch()">
            <div class="mt-2 px-3 py-2 rounded-lg bg-amber-50 dark:bg-amber-950/60 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-300 text-xs flex items-center justify-between gap-2">
              <span class="min-w-0 break-words" x-text="'Campaign &quot;' + decodeText(getDuplicateNewFolderMatch().name || newFolderName.trim()) + '&quot; already exists.'"></span>
              <template x-if="getDuplicateNewFolderMatch().id">
                <button type="button" @click="switchToExistingFolderMatch(getDuplicateNewFolderMatch())" class="px-2 py-1 rounded-md bg-white dark:bg-slate-900 border border-amber-300 dark:border-amber-800 text-amber-800 dark:text-amber-300 text-[11px] font-semibold shrink-0 cursor-pointer">Switch to Existing</button>
              </template>
            </div>
          </template>
        </div>
        <div>
          <label for="new-folder-desc" class="text-xs pae-muted block mb-1 font-medium">Description (Optional)</label>
          <textarea id="new-folder-desc" x-model="newFolderDesc" rows="3" placeholder="Target niche, seasonal strategy, and content focus..." class="pae-input w-full p-2.5 bg-slate-50 dark:bg-slate-950 font-sans"></textarea>
        </div>
        <div>
          <span class="text-xs pae-muted block mb-1 font-medium">Accent Swatch</span>
          <div class="flex items-center gap-2">
            <template x-for="c in colorOptions" :key="c">
              <button type="button" @click="newFolderColor = c" :aria-label="'Select accent color ' + c"
                      class="w-7 h-7 rounded-lg border-2 transition-transform cursor-pointer"
                      :class="newFolderColor === c ? 'scale-110 border-slate-900 dark:border-slate-100 shadow-xs' : 'border-transparent'"
                      :style="'background-color: ' + safeColor(c, '#475569')"></button>
            </template>
          </div>
        </div>
      </div>

      <div class="flex items-center justify-end gap-2.5 pt-3 border-t pae-border">
        <button type="button" @click="openNewFolderModal = false; newFolderConflict = null" class="pae-btn px-4 py-2 rounded-lg">Cancel</button>
        <button type="button" @click="createFolder()" :disabled="!newFolderName.trim() || Boolean(getDuplicateNewFolderMatch())" class="pae-btn-pri px-4 py-2 rounded-lg disabled:opacity-50">Create Campaign</button>
      </div>
    </div>
  </div>

  <!-- Delete Confirmation Modal -->
  <div x-show="deleteModalFolderId" @keydown.escape.window="deleteModalFolderId = null" class="pae-backdrop z-50 flex items-center justify-center p-4" x-cloak>
    <div class="pae-card max-w-sm w-full p-6 shadow-xl flex flex-col gap-4 text-center" role="dialog" aria-modal="true" aria-label="Delete Campaign">
      <div class="w-11 h-11 rounded-xl bg-slate-100 dark:bg-slate-800 border pae-border text-slate-700 dark:text-slate-300 flex items-center justify-center mx-auto">
        ${renderIcon('trash-2', 'w-5 h-5')}
      </div>
      <div>
        <h3 class="text-sm font-bold pae-text">Delete Campaign?</h3>
        <p class="text-xs pae-muted mt-1">This removes the campaign grouping. Underlying tracked keywords and pin snapshots are preserved unless orphaned.</p>
      </div>
      <div class="flex items-center justify-center gap-2.5 pt-2">
        <button type="button" @click="deleteModalFolderId = null" class="pae-btn px-4 py-2 rounded-lg">Cancel</button>
        <button type="button" @click="executeDeleteFolder()" class="pae-btn-pri px-4 py-2 rounded-lg">Delete Campaign</button>
      </div>
    </div>
  </div>

${renderCreatorVisualFeedModal()}
`;
}
