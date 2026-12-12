/**
 * Keywords Visual Similarity Lens & Create Campaign Modals (< 180 LOC)
 */
const CLOSE_BTN = 'inline-flex items-center justify-center w-7 h-7 rounded-lg kw-ico focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400';

export function getKeywordsLensAndFolderModalsHtml() {
  return `  <div x-show="isVisualLensModalOpen" x-cloak @keydown.escape.window="closeVisualLens()"
       class="fixed inset-0 z-50 overflow-y-auto bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4">
    <div @click.away="closeVisualLens()" class="kw-s rounded-2xl shadow-2xl w-full max-w-4xl max-h-[90vh] flex flex-col overflow-hidden" role="dialog" aria-modal="true" aria-label="Visual Similarity Lens">
      <div class="p-5 border-b kw-b flex items-center justify-between kw-w">
        <div class="flex items-center gap-3">
          <div class="w-9 h-9 rounded-xl kw-pri flex items-center justify-center shrink-0 pointer-events-none"><i data-lucide="camera" class="w-4 h-4" aria-hidden="true"></i></div>
          <div><h3 class="text-sm font-semibold kw-i">Visual Similarity Lens</h3><p class="text-[11px] kw-m">Discover visually similar pins, domain clones, and competing templates</p></div>
        </div>
        <button type="button" @click="closeVisualLens()" aria-label="Close visual similarity lens" class="${CLOSE_BTN}"><i data-lucide="x" class="w-4 h-4" aria-hidden="true"></i></button>
      </div>

      <template x-if="visualLensPin">
        <div class="p-4 kw-w border-b kw-b flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div class="flex items-center gap-3 min-w-0">
            <template x-if="visualLensPin.image_url"><img :src="safeUrl(visualLensPin.image_url)" alt="" class="w-10 h-14 rounded-lg object-cover border kw-b shrink-0"></template>
            <div class="min-w-0">
              <div class="flex flex-wrap items-center gap-1.5 text-[10px] kw-n kw-m">
                <span>Seed Pin</span><span x-text="'ID: ' + visualLensPin.pin_id"></span>
                <template x-if="visualLensMeta?.source_mode"><span class="px-1.5 py-0.2 rounded kw-p font-semibold" x-text="formatVisualLensSource(visualLensMeta.source_mode)"></span></template>
                <template x-if="visualLensMeta?.related_graph_count > 0"><span class="px-1.5 py-0.2 rounded kw-sky" x-text="visualLensMeta.related_graph_count + ' graph nodes'"></span></template>
              </div>
              <h4 class="text-xs font-semibold kw-i truncate pt-0.5" x-text="decodeText(visualLensPin.title || 'Untitled Pin')"></h4>
              <div class="flex items-center gap-2 text-[10px] kw-m kw-n"><span x-text="visualLensPin.domain || 'Pinterest'"></span><span>·</span><span x-text="formatNumber(visualLensPin.save_count) + ' saves'"></span></div>
            </div>
          </div>
          <div class="flex flex-wrap items-center gap-1.5 shrink-0">
            <button type="button" @click="openVisualLens(visualLensPin, true)" :disabled="isVisualLensLoading" class="px-2.5 py-1.5 rounded-xl kw-btn text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-50 kw-rf" title="Force live RelatedModulesResource preview refresh"><i data-lucide="refresh-cw" class="w-3 h-3" :class="isVisualLensLoading ? 'animate-spin' : ''" aria-hidden="true"></i><span>Refresh</span></button>
            <a :href="getPinDossierUrl(visualLensPin)" class="px-2.5 py-1.5 rounded-xl kw-btn text-xs font-semibold inline-flex items-center gap-1.5 kw-rf"><span>Pin Dossier</span><i data-lucide="arrow-right" class="w-3 h-3" aria-hidden="true"></i></a>
            <a :href="'https://www.pinterest.com/pin/' + visualLensPin.pin_id + '/'" target="_blank" rel="noopener noreferrer" class="px-2.5 py-1.5 rounded-xl kw-pri text-xs font-semibold inline-flex items-center gap-1.5 kw-rf"><span>View Seed</span><i data-lucide="external-link" class="w-3 h-3" aria-hidden="true"></i></a>
          </div>
        </div>
      </template>

      <div class="p-5 flex-1 overflow-y-auto space-y-4">
        <template x-if="isVisualLensLoading"><div class="py-12 text-center space-y-2.5"><i data-lucide="loader-2" class="w-5 h-5 animate-spin kw-m mx-auto" aria-hidden="true"></i><p class="text-xs font-semibold kw-t">Scanning visual graph for similar pins...</p></div></template>
        <template x-if="!isVisualLensLoading && visualLensError"><div class="p-6 rounded-xl kw-w text-center space-y-2"><i data-lucide="alert-triangle" class="w-5 h-5 kw-m mx-auto" aria-hidden="true"></i><p class="text-xs font-semibold kw-i" x-text="visualLensError"></p><button type="button" @click="openVisualLens(visualLensPin)" class="px-3 py-1.5 rounded-xl kw-pri text-xs font-semibold kw-rf">Retry</button></div></template>
        <template x-if="!isVisualLensLoading && !visualLensError && visualLensResults.length === 0"><div class="py-12 text-center space-y-2"><i data-lucide="search-x" class="w-7 h-7 kw-m mx-auto" aria-hidden="true"></i><p class="text-xs font-semibold kw-t">No Visual Clones Found</p></div></template>

        <template x-if="!isVisualLensLoading && !visualLensError && visualLensResults.length > 0">
          <div class="space-y-3">
            <div class="flex items-center justify-between text-xs kw-m pb-2 border-b kw-b"><span class="font-semibold kw-i" x-text="visualLensResults.length + ' Visual Matches'"></span><span class="text-[11px] kw-n">Ranked by proximity</span></div>
            <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
              <template x-for="match in visualLensResults" :key="match.pin_id">
                <div class="p-3.5 rounded-xl kw-w flex items-start gap-3">
                  <template x-if="match.image_url"><img :src="safeUrl(match.image_url)" alt="" class="w-14 h-20 rounded-lg object-cover border kw-b shrink-0"></template>
                  <div class="min-w-0 flex-1 space-y-1.5">
                    <div class="flex items-center justify-between gap-1">
                      <span class="px-2 py-0.5 rounded text-[9px] kw-n font-semibold uppercase kw-p" x-text="match.similarity_badge || match.similarity_type"></span>
                      <span class="text-[10px] kw-n font-semibold kw-t" x-text="formatNumber(match.save_count) + ' saves'"></span>
                    </div>
                    <a :href="'https://www.pinterest.com/pin/' + match.pin_id + '/'" target="_blank" rel="noopener noreferrer" class="text-xs font-semibold kw-i hover:underline line-clamp-2 block" x-text="decodeText(match.title || 'Untitled Pin')"></a>
                    <div class="flex items-center justify-between text-[10px] kw-n kw-m">
                      <span class="truncate max-w-[140px]" x-text="match.domain || 'Pinterest'"></span>
                      <a :href="'https://www.pinterest.com/pin/' + match.pin_id + '/'" target="_blank" rel="noopener noreferrer" aria-label="Open match on Pinterest" class="inline-flex items-center justify-center w-7 h-7 rounded-lg kw-ico kw-rf"><i data-lucide="external-link" class="w-3.5 h-3.5" aria-hidden="true"></i></a>
                    </div>
                  </div>
                </div>
              </template>
            </div>
          </div>
        </template>
      </div>

      <div class="p-4 border-t kw-b kw-w flex flex-wrap items-center justify-between gap-3">
        <div class="flex flex-wrap items-center gap-2">
          <button type="button" @click="launchRelatedPinsGraph()" :disabled="isLaunchingRelatedGraph || !visualLensPin?.pin_id" class="px-4 py-2 rounded-xl text-xs font-semibold kw-pri inline-flex items-center gap-1.5 disabled:opacity-50 shadow-xs kw-rf">
            <i data-lucide="git-branch" class="w-3.5 h-3.5" :class="isLaunchingRelatedGraph ? 'animate-spin' : ''" aria-hidden="true"></i>
            <span x-text="isLaunchingRelatedGraph ? 'Launching...' : (relatedGraphLaunchStatus === 'queued' ? 'Related Graph Queued' : 'Launch Related Pins Graph')">Launch Related Pins Graph</span>
          </button>
          <template x-if="visualLensPin?.pin_id"><a :href="getPinDossierUrl(visualLensPin)" class="text-[11px] kw-n kw-m hover:underline">Pin Dossier #<span x-text="visualLensPin.pin_id"></span></a></template>
        </div>
        <button type="button" @click="closeVisualLens()" class="px-4 py-2 rounded-xl text-xs font-semibold kw-btn kw-rf">Close</button>
      </div>
    </div>
  </div>

  <div x-show="isCreateFolderModalOpen" x-cloak class="fixed inset-0 z-[60] flex items-center justify-center p-4" @keydown.escape.window="if (isCreateFolderModalOpen) { $event.stopImmediatePropagation(); isCreateFolderModalOpen = false; }">
    <div x-show="isCreateFolderModalOpen" @click="isCreateFolderModalOpen = false" class="fixed inset-0 bg-slate-950/60 backdrop-blur-xs"></div>
    <div x-show="isCreateFolderModalOpen" class="relative w-full max-w-md kw-s rounded-2xl shadow-2xl p-6 space-y-4 z-10" role="dialog" aria-modal="true" aria-label="Create Campaign">
      <div class="flex items-center justify-between pb-3 border-b kw-b">
        <div class="flex items-center gap-2"><i data-lucide="folder-plus" class="w-4 h-4 kw-t" aria-hidden="true"></i><h3 class="text-sm font-semibold kw-i">Create Campaign</h3></div>
        <button type="button" @click="isCreateFolderModalOpen = false" aria-label="Close modal" class="${CLOSE_BTN}"><i data-lucide="x" class="w-4 h-4" aria-hidden="true"></i></button>
      </div>
      <div class="space-y-3 text-xs">
        <div><label for="kw-create-campaign-name" class="block font-medium kw-t mb-1">Campaign Name</label><input id="kw-create-campaign-name" type="text" x-model="newFolder.name" placeholder="e.g. Autumn Dinners & Casseroles" class="w-full px-3 py-2 rounded-xl kw-inp kw-rf"></div>
        <div><label for="kw-create-campaign-desc" class="block font-medium kw-t mb-1">Description (Optional)</label><textarea id="kw-create-campaign-desc" x-model="newFolder.description" rows="2" placeholder="Niche focus or publishing notes..." class="w-full px-3 py-2 rounded-xl kw-inp kw-rf"></textarea></div>
        <div>
          <span class="block font-medium kw-t mb-1.5">Tag Color</span>
          <div class="flex items-center gap-2">
            <template x-for="c in ['#0f172a', '#334155', '#475569', '#64748b', '#94a3b8']" :key="c">
              <button type="button" @click="newFolder.color = c" aria-label="Select campaign color" class="w-6 h-6 rounded-full transition flex items-center justify-center cursor-pointer border kw-rf" :class="newFolder.color === c ? 'ring-2 ring-offset-2 ring-slate-900 dark:ring-slate-100 dark:ring-offset-slate-900 border-white' : 'border-transparent'" :style="{ backgroundColor: safeColor(c, '#334155') }">
                <span x-show="newFolder.color === c" class="inline-flex"><i data-lucide="check" class="w-3 h-3 text-white" aria-hidden="true"></i></span>
              </button>
            </template>
          </div>
        </div>
      </div>
      <div class="flex items-center justify-end gap-2 pt-3 border-t kw-b">
        <button type="button" @click="isCreateFolderModalOpen = false" class="px-4 py-2 rounded-xl text-xs font-medium kw-btn kw-rf">Cancel</button>
        <button type="button" @click="saveNewCampaignFolder()" :disabled="!newFolder.name?.trim()" class="px-4 py-2 rounded-xl text-xs font-semibold kw-pri disabled:opacity-50 kw-rf">Create Campaign</button>
      </div>
    </div>
  </div>`;
}
