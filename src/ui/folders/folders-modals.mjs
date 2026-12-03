/**
 * Campaign Folders Modals (New Campaign, Delete Campaign, Creator Visual Feed Modal)
 */
export function getFoldersModalsHtml() {
  return `
  <!-- New Campaign Modal -->
  <div x-show="openNewFolderModal" @keydown.escape.window="openNewFolderModal = false" class="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4" x-cloak>
    <div @click.away="openNewFolderModal = false" class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl max-w-md w-full p-6 shadow-xl flex flex-col gap-4" role="dialog" aria-modal="true" aria-label="Create New Campaign">
      <div class="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-3">
        <h3 class="text-sm font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2">
          <i data-lucide="folder" class="w-4 h-4 text-slate-500 shrink-0"></i>
          <span>Create New Campaign</span>
        </h3>
        <button type="button" @click="openNewFolderModal = false" aria-label="Close modal" class="p-1 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-100 cursor-pointer">
          <i data-lucide="x" class="w-4 h-4"></i>
        </button>
      </div>

      <div class="flex flex-col gap-3">
        <div>
          <label for="new-folder-name" class="text-xs text-slate-600 dark:text-slate-400 block mb-1 font-medium">Campaign Name *</label>
          <input id="new-folder-name" type="text" x-model="newFolderName" placeholder="e.g. High-Velocity Dinners 2026" class="w-full p-2.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-slate-900 dark:text-slate-100 text-xs font-sans focus:outline-none focus:border-slate-400 dark:focus:border-slate-600">
        </div>
        <div>
          <label for="new-folder-desc" class="text-xs text-slate-600 dark:text-slate-400 block mb-1 font-medium">Description (Optional)</label>
          <textarea id="new-folder-desc" x-model="newFolderDesc" rows="3" placeholder="Target niche, seasonal strategy, and content focus..." class="w-full p-2.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-slate-900 dark:text-slate-100 text-xs font-sans focus:outline-none focus:border-slate-400 dark:focus:border-slate-600"></textarea>
        </div>
        <div>
          <span class="text-xs text-slate-600 dark:text-slate-400 block mb-1 font-medium">Accent Swatch</span>
          <div class="flex items-center gap-2">
            <template x-for="c in colorOptions" :key="c">
              <button type="button" @click="newFolderColor = c"
                      :aria-label="'Select accent color ' + c"
                      class="w-7 h-7 rounded-lg border-2 transition-transform cursor-pointer"
                      :class="newFolderColor === c ? 'scale-110 border-slate-900 dark:border-slate-100 shadow-xs' : 'border-transparent'"
                      :style="'background-color: ' + safeColor(c, '#475569')"></button>
            </template>
          </div>
        </div>
      </div>

      <div class="flex items-center justify-end gap-2.5 pt-3 border-t border-slate-200 dark:border-slate-800">
        <button type="button" @click="openNewFolderModal = false" class="px-4 py-2 rounded-lg bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300 text-xs font-medium cursor-pointer">Cancel</button>
        <button type="button" @click="createFolder()" :disabled="!newFolderName.trim()" class="px-4 py-2 rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white disabled:opacity-50 text-xs font-semibold cursor-pointer">Create Campaign</button>
      </div>
    </div>
  </div>

  <!-- Delete Confirmation Modal -->
  <div x-show="deleteModalFolderId" @keydown.escape.window="deleteModalFolderId = null" class="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4" x-cloak>
    <div class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl max-w-sm w-full p-6 shadow-xl flex flex-col gap-4 text-center" role="dialog" aria-modal="true" aria-label="Delete Campaign">
      <div class="w-11 h-11 rounded-xl bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 flex items-center justify-center mx-auto">
        <i data-lucide="trash-2" class="w-5 h-5"></i>
      </div>
      <div>
        <h3 class="text-sm font-bold text-slate-900 dark:text-slate-100">Delete Campaign?</h3>
        <p class="text-xs text-slate-500 dark:text-slate-400 mt-1">This removes the campaign grouping. Underlying tracked keywords and pin snapshots are preserved unless orphaned.</p>
      </div>
      <div class="flex items-center justify-center gap-2.5 pt-2">
        <button type="button" @click="deleteModalFolderId = null" class="px-4 py-2 rounded-lg bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300 text-xs font-medium cursor-pointer">Cancel</button>
        <button type="button" @click="executeDeleteFolder()" class="px-4 py-2 rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold cursor-pointer">Delete Campaign</button>
      </div>
    </div>
  </div>

  <!-- Creator Visual Feed Modal (Calm Slate Monochrome) -->
  <div x-show="isVisualFeedModalOpen" x-cloak
       class="fixed inset-0 z-50 overflow-y-auto bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-3 sm:p-6"
       @keydown.escape.window="isVisualFeedModalOpen = false">
    <div class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl w-full max-w-5xl max-h-[90vh] shadow-2xl flex flex-col text-slate-900 dark:text-slate-100 overflow-hidden"
         role="dialog" aria-modal="true" aria-label="Creator Visual Feed"
         @click.away="isVisualFeedModalOpen = false">

      <div class="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 p-4 bg-slate-50 dark:bg-slate-950 shrink-0">
        <div class="flex items-center space-x-3 min-w-0">
          <template x-if="visualFeedUser?.image_xlarge_url || visualFeedUser?.image_medium_url">
            <img :src="safeUrl(visualFeedUser?.image_xlarge_url || visualFeedUser?.image_medium_url || '')" alt="" class="w-10 h-10 rounded-full object-cover border border-slate-200 dark:border-slate-800 shrink-0">
          </template>
          <div class="min-w-0">
            <div class="flex items-center space-x-2">
              <h3 class="font-semibold text-sm sm:text-base text-slate-900 dark:text-slate-100 truncate" x-text="decodeText(visualFeedUser?.full_name || ('@' + visualFeedUsername))"></h3>
              <span class="px-2 py-0.5 rounded-full text-[10px] font-mono tabular-nums font-medium bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700 shrink-0">Latest Pins</span>
            </div>
            <div class="flex items-center space-x-2 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums mt-0.5">
              <span x-text="'@' + visualFeedUsername"></span>
              <span>&middot;</span>
              <span x-text="visualFeedPins.length + ' pins'"></span>
              <template x-if="visualFeedUser?.follower_count">
                <span class="inline-flex items-center gap-1.5">
                  <span>&middot;</span>
                  <span x-text="formatNumber(visualFeedUser.follower_count) + ' followers'"></span>
                </span>
              </template>
            </div>
          </div>
        </div>
        <button type="button" @click="isVisualFeedModalOpen = false" aria-label="Close creator visual feed"
                class="text-slate-400 hover:text-slate-700 dark:hover:text-slate-100 p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 transition cursor-pointer">
          <i data-lucide="x" class="w-4 h-4"></i>
        </button>
      </div>

      <div class="p-4 overflow-y-auto flex-1">
        <div x-show="isVisualFeedLoading" class="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3 animate-pulse">
          <template x-for="i in 10" :key="i">
            <div class="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-950 aspect-[2/3] p-2">
              <div class="h-full bg-slate-200 dark:bg-slate-800 rounded-lg"></div>
            </div>
          </template>
        </div>

        <div x-show="!isVisualFeedLoading && visualFeedPins.length === 0" class="text-center py-12 text-slate-500 dark:text-slate-400 text-xs font-mono">
          No live pins discovered for @<span x-text="visualFeedUsername"></span> yet.
        </div>

        <div x-show="!isVisualFeedLoading && visualFeedPins.length > 0" class="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3">
          <template x-for="p in visualFeedPins" :key="p.id || p.pin_id">
            <div class="group relative rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 overflow-hidden flex flex-col justify-between hover:border-slate-400 dark:hover:border-slate-600 transition">
              <div class="relative aspect-[2/3] bg-slate-100 dark:bg-slate-900 overflow-hidden">
                <img :src="safeUrl(p.images?.['1200x']?.url || p.image_url || '')"
                     alt=""
                     onerror="if(window.handlePinImgError){window.handlePinImgError(this)}else{this.onerror=null}"
                     class="w-full h-full object-cover group-hover:scale-105 transition duration-300"
                     loading="lazy" />
                <div class="absolute inset-0 bg-gradient-to-t from-slate-950/75 via-transparent to-transparent opacity-0 group-hover:opacity-100 transition flex flex-col justify-between p-2">
                  <div class="flex justify-end">
                    <a :href="safeUrl(p.link || ('https://www.pinterest.com/pin/' + encodeURIComponent(p.id || p.pin_id) + '/'))" target="_blank" rel="noopener noreferrer" aria-label="Open pin on Pinterest"
                       class="p-1 rounded bg-slate-900/80 text-white hover:bg-slate-900 transition">
                      <i data-lucide="external-link" class="w-3.5 h-3.5"></i>
                    </a>
                  </div>
                  <div class="text-[11px] text-white line-clamp-2" x-text="decodeText(p.title || p.description || 'Pinterest Pin')"></div>
                </div>
              </div>
              <div class="p-2 border-t border-slate-200 dark:border-slate-800 text-[11px] font-mono tabular-nums flex items-center justify-between text-slate-600 dark:text-slate-400">
                <span class="flex items-center space-x-1 font-semibold text-slate-900 dark:text-slate-100">
                  <i data-lucide="bookmark" class="w-3 h-3 text-slate-400"></i>
                  <span x-text="formatNumber(p.save_count ?? p.saves)"></span>
                </span>
                <span class="text-[10px] text-slate-500 dark:text-slate-400" x-text="p.published_at ? new Date(p.published_at).toLocaleDateString() : 'Live'"></span>
              </div>
            </div>
          </template>
        </div>
      </div>

      <div class="p-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 flex items-center justify-between text-xs shrink-0">
        <span class="font-mono tabular-nums text-slate-500 dark:text-slate-400 text-[11px]">Creator Pinterest Feed</span>
        <button type="button" @click="isVisualFeedModalOpen = false"
                class="px-4 py-1.5 rounded-xl text-xs font-semibold bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 transition cursor-pointer">
          Close
        </button>
      </div>
    </div>
  </div>
`;
}
