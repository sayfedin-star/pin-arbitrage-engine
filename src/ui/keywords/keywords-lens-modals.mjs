/**
 * Keywords Visual Similarity Lens & Create Campaign Modals
 */
export function getKeywordsLensAndFolderModalsHtml() {
  return `  <!-- VISUAL SIMILARITY LENS MODAL -->
  <div x-show="isVisualLensModalOpen" x-cloak
       x-transition:enter="transition ease-out duration-200"
       x-transition:enter-start="opacity-0"
       x-transition:enter-end="opacity-100"
       x-transition:leave="transition ease-in duration-150"
       x-transition:leave-start="opacity-100"
       x-transition:leave-end="opacity-0"
       @keydown.escape.window="closeVisualLens()"
       class="fixed inset-0 z-50 overflow-y-auto bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4">

    <div @click.away="closeVisualLens()"
         class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl w-full max-w-4xl max-h-[90vh] flex flex-col overflow-hidden"
         role="dialog" aria-modal="true" aria-label="Visual Similarity Lens">

      <div class="p-5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between bg-slate-50 dark:bg-slate-950">
        <div class="flex items-center space-x-3">
          <div class="w-9 h-9 rounded-xl bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 flex items-center justify-center shrink-0">
            <i data-lucide="camera" class="w-4 h-4"></i>
          </div>
          <div>
            <h3 class="text-sm font-semibold text-slate-900 dark:text-slate-100">Visual Similarity Lens</h3>
            <p class="text-[11px] text-slate-500 dark:text-slate-400">Discover visually similar pins, domain clones, and competing templates</p>
          </div>
        </div>
        <button type="button" @click="closeVisualLens()" aria-label="Close visual similarity lens"
                class="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition cursor-pointer">
          <i data-lucide="x" class="w-4 h-4"></i>
        </button>
      </div>

      <template x-if="visualLensPin">
        <div class="p-4 bg-slate-50 dark:bg-slate-950 border-b border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div class="flex items-center space-x-3 min-w-0">
            <template x-if="visualLensPin.image_url">
              <img :src="safeUrl(visualLensPin.image_url)" alt="" class="w-10 h-14 rounded-lg object-cover border border-slate-200 dark:border-slate-700 shrink-0">
            </template>
            <div class="min-w-0">
              <div class="flex flex-wrap items-center gap-1.5 text-[10px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                <span>Seed Pin</span>
                <span x-text="'ID: ' + visualLensPin.pin_id"></span>
                <template x-if="visualLensMeta?.source_mode">
                  <span class="px-1.5 py-0.2 rounded bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300 font-semibold"
                        x-text="formatVisualLensSource(visualLensMeta.source_mode)"></span>
                </template>
                <template x-if="visualLensMeta?.related_graph_count > 0">
                  <span class="px-1.5 py-0.2 rounded bg-sky-50 dark:bg-sky-950/60 text-sky-700 dark:text-sky-300 border border-sky-200 dark:border-sky-800"
                        x-text="visualLensMeta.related_graph_count + ' graph nodes'"></span>
                </template>
              </div>
              <h4 class="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate pt-0.5" x-text="decodeText(visualLensPin.title || 'Untitled Pin')"></h4>
              <div class="flex items-center space-x-2 text-[10px] text-slate-500 font-mono tabular-nums">
                <span x-text="visualLensPin.domain || 'Pinterest'"></span>
                <span>·</span>
                <span x-text="formatNumber(visualLensPin.save_count) + ' saves'"></span>
              </div>
            </div>
          </div>
          <div class="flex flex-wrap items-center gap-1.5 shrink-0">
            <button type="button" @click="openVisualLens(visualLensPin, true)" :disabled="isVisualLensLoading"
                    class="px-2.5 py-1.5 rounded-xl bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 text-xs font-semibold transition inline-flex items-center space-x-1.5 cursor-pointer disabled:opacity-50"
                    title="Force live RelatedModulesResource preview refresh">
              <i data-lucide="refresh-cw" class="w-3 h-3" :class="isVisualLensLoading ? 'animate-spin' : ''"></i>
              <span>Refresh</span>
            </button>
            <a :href="getPinDossierUrl(visualLensPin)"
               class="px-2.5 py-1.5 rounded-xl bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 text-xs font-semibold transition inline-flex items-center space-x-1.5">
              <span>Pin Dossier</span>
              <i data-lucide="arrow-right" class="w-3 h-3"></i>
            </a>
            <a :href="'https://www.pinterest.com/pin/' + visualLensPin.pin_id + '/'" target="_blank" rel="noopener noreferrer"
               class="px-2.5 py-1.5 rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold transition inline-flex items-center space-x-1.5">
              <span>View Seed</span>
              <i data-lucide="external-link" class="w-3 h-3"></i>
            </a>
          </div>
        </div>
      </template>

      <div class="p-5 flex-1 overflow-y-auto space-y-4">
        <template x-if="isVisualLensLoading">
          <div class="py-12 text-center space-y-2.5">
            <i data-lucide="loader-2" class="w-5 h-5 animate-spin text-slate-500 mx-auto"></i>
            <p class="text-xs font-semibold text-slate-700 dark:text-slate-300">Scanning visual graph for similar pins...</p>
          </div>
        </template>

        <template x-if="!isVisualLensLoading && visualLensError">
          <div class="p-6 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-center space-y-2">
            <i data-lucide="alert-triangle" class="w-5 h-5 text-slate-500 mx-auto"></i>
            <p class="text-xs font-semibold text-slate-800 dark:text-slate-200" x-text="visualLensError"></p>
            <button type="button" @click="openVisualLens(visualLensPin)"
                    class="px-3 py-1.5 rounded-xl bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 text-xs font-semibold cursor-pointer">
              Retry
            </button>
          </div>
        </template>

        <template x-if="!isVisualLensLoading && !visualLensError && visualLensResults.length === 0">
          <div class="py-12 text-center space-y-2">
            <i data-lucide="search-x" class="w-7 h-7 text-slate-400 mx-auto"></i>
            <p class="text-xs font-semibold text-slate-700 dark:text-slate-300">No Visual Clones Found</p>
          </div>
        </template>

        <template x-if="!isVisualLensLoading && !visualLensError && visualLensResults.length > 0">
          <div class="space-y-3">
            <div class="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 pb-2 border-b border-slate-200 dark:border-slate-800">
              <span class="font-semibold text-slate-800 dark:text-slate-200" x-text="visualLensResults.length + ' Visual Matches'"></span>
              <span class="text-[11px] font-mono tabular-nums">Ranked by proximity</span>
            </div>
            <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
              <template x-for="match in visualLensResults" :key="match.pin_id">
                <div class="p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 flex items-start space-x-3">
                  <template x-if="match.image_url">
                    <img :src="safeUrl(match.image_url)" alt="" class="w-14 h-20 rounded-lg object-cover border border-slate-200 dark:border-slate-700 shrink-0">
                  </template>
                  <div class="min-w-0 flex-1 space-y-1.5">
                    <div class="flex items-center justify-between gap-1">
                      <span class="px-2 py-0.5 rounded text-[9px] font-mono font-semibold uppercase bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300"
                            x-text="match.similarity_badge || match.similarity_type"></span>
                      <span class="text-[10px] font-mono tabular-nums font-semibold text-slate-700 dark:text-slate-300" x-text="formatNumber(match.save_count) + ' saves'"></span>
                    </div>
                    <a :href="'https://www.pinterest.com/pin/' + match.pin_id + '/'" target="_blank" rel="noopener noreferrer"
                       class="text-xs font-semibold text-slate-900 dark:text-slate-100 hover:underline line-clamp-2 block"
                       x-text="decodeText(match.title || 'Untitled Pin')"></a>
                    <div class="flex items-center justify-between text-[10px] font-mono text-slate-500">
                      <span class="truncate max-w-[140px]" x-text="match.domain || 'Pinterest'"></span>
                      <a :href="'https://www.pinterest.com/pin/' + match.pin_id + '/'" target="_blank" rel="noopener noreferrer" aria-label="Open match on Pinterest" class="hover:text-slate-900 dark:hover:text-slate-100">
                        <i data-lucide="external-link" class="w-3.5 h-3.5"></i>
                      </a>
                    </div>
                  </div>
                </div>
              </template>
            </div>
          </div>
        </template>
      </div>

      <div class="p-4 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 flex flex-wrap items-center justify-between gap-3">
        <div class="flex flex-wrap items-center gap-2">
          <button type="button" @click="launchRelatedPinsGraph()"
                  :disabled="isLaunchingRelatedGraph || !visualLensPin?.pin_id"
                  class="px-4 py-2 rounded-xl text-xs font-semibold bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white transition inline-flex items-center space-x-1.5 cursor-pointer disabled:opacity-50 shadow-xs">
            <i data-lucide="git-branch" class="w-3.5 h-3.5" :class="isLaunchingRelatedGraph ? 'animate-spin' : ''"></i>
            <span x-text="isLaunchingRelatedGraph ? 'Launching...' : (relatedGraphLaunchStatus === 'queued' ? 'Related Graph Queued' : 'Launch Related Pins Graph')">Launch Related Pins Graph</span>
          </button>
          <template x-if="visualLensPin?.pin_id">
            <a :href="getPinDossierUrl(visualLensPin)"
               class="text-[11px] font-mono tabular-nums text-slate-600 dark:text-slate-400 hover:underline">
              Open /pin/<span x-text="visualLensPin.pin_id"></span>
            </a>
          </template>
        </div>
        <button type="button" @click="closeVisualLens()"
                class="px-4 py-2 rounded-xl text-xs font-semibold bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 transition cursor-pointer">
          Close
        </button>
      </div>
    </div>
  </div>

  <!-- MODAL: CREATE CAMPAIGN FOLDER -->
  <div x-show="isCreateFolderModalOpen" x-cloak class="fixed inset-0 z-50 flex items-center justify-center p-4" @keydown.escape.window="isCreateFolderModalOpen = false">
    <div x-show="isCreateFolderModalOpen"
         x-transition:enter="transition-opacity ease-linear duration-200"
         x-transition:enter-start="opacity-0"
         x-transition:enter-end="opacity-100"
         x-transition:leave="transition-opacity ease-linear duration-150"
         x-transition:leave-start="opacity-100"
         x-transition:leave-end="opacity-0"
         @click="isCreateFolderModalOpen = false"
         class="fixed inset-0 bg-slate-950/60 backdrop-blur-xs"></div>

    <div x-show="isCreateFolderModalOpen"
         x-transition:enter="transition ease-out duration-200"
         x-transition:enter-start="opacity-0 scale-95"
         x-transition:enter-end="opacity-100 scale-100"
         x-transition:leave="transition ease-in duration-150"
         x-transition:leave-start="opacity-100 scale-100"
         x-transition:leave-end="opacity-0 scale-95"
         class="relative w-full max-w-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl p-6 space-y-4 z-10"
         role="dialog" aria-modal="true" aria-label="Create Campaign">

      <div class="flex items-center justify-between pb-3 border-b border-slate-200 dark:border-slate-800">
        <div class="flex items-center space-x-2">
          <i data-lucide="folder-plus" class="w-4 h-4 text-slate-600 dark:text-slate-300"></i>
          <h3 class="text-sm font-semibold text-slate-900 dark:text-slate-100">Create Campaign</h3>
        </div>
        <button type="button" @click="isCreateFolderModalOpen = false" aria-label="Close modal"
                class="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer">
          <i data-lucide="x" class="w-4 h-4"></i>
        </button>
      </div>

      <div class="space-y-3 text-xs">
        <div>
          <label for="kw-create-campaign-name" class="block font-medium text-slate-700 dark:text-slate-300 mb-1">Campaign Name</label>
          <input id="kw-create-campaign-name" type="text" x-model="newFolder.name" placeholder="e.g. Autumn Dinners & Casseroles"
                 class="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-400/40">
        </div>
        <div>
          <label for="kw-create-campaign-desc" class="block font-medium text-slate-700 dark:text-slate-300 mb-1">Description (Optional)</label>
          <textarea id="kw-create-campaign-desc" x-model="newFolder.description" rows="2" placeholder="Niche focus or publishing notes..."
                    class="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-400/40"></textarea>
        </div>
        <div>
          <span class="block font-medium text-slate-700 dark:text-slate-300 mb-1.5">Tag Color</span>
          <div class="flex items-center space-x-2">
            <template x-for="c in ['#0f172a', '#334155', '#475569', '#64748b', '#94a3b8']" :key="c">
              <button type="button" @click="newFolder.color = c" aria-label="Select campaign color"
                      class="w-6 h-6 rounded-full transition flex items-center justify-center cursor-pointer border"
                      :class="newFolder.color === c ? 'ring-2 ring-offset-2 ring-slate-900 dark:ring-slate-100 dark:ring-offset-slate-900 border-white' : 'border-transparent'"
                      :style="'background-color: ' + safeColor(c, '#334155')">
                <span x-show="newFolder.color === c" class="inline-flex items-center justify-center"><i data-lucide="check" class="w-3 h-3 text-white"></i></span>
              </button>
            </template>
          </div>
        </div>
      </div>

      <div class="flex items-center justify-end space-x-2 pt-3 border-t border-slate-200 dark:border-slate-800">
        <button type="button" @click="isCreateFolderModalOpen = false"
                class="px-4 py-2 rounded-xl text-xs font-medium bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 transition cursor-pointer">
          Cancel
        </button>
        <button type="button" @click="saveNewCampaignFolder()" :disabled="!newFolder.name?.trim()"
                class="px-4 py-2 rounded-xl text-xs font-semibold bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white transition disabled:opacity-50 cursor-pointer">
          Create Campaign
        </button>
      </div>
    </div>
  </div>`;
}
