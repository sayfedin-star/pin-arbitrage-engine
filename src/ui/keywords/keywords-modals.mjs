/**
 * Keywords Modals (Bulk Add to Campaign Folder, Background Fleet Dispatch)
 */
export function getKeywordsModalsHtml() {
  return `  <!-- MODAL: BULK ADD KEYWORDS TO CAMPAIGN FOLDER -->
  <div x-show="isBulkFolderModalOpen" @keydown.escape.window="isBulkFolderModalOpen = false" x-cloak class="fixed inset-0 z-50 flex items-center justify-center p-4">
    <div x-show="isBulkFolderModalOpen"
         x-transition:enter="transition-opacity ease-linear duration-200"
         x-transition:enter-start="opacity-0"
         x-transition:enter-end="opacity-100"
         x-transition:leave="transition-opacity ease-linear duration-150"
         x-transition:leave-start="opacity-100"
         x-transition:leave-end="opacity-0"
         @click="isBulkFolderModalOpen = false"
         class="fixed inset-0 bg-slate-950/60 backdrop-blur-xs"></div>

    <div x-show="isBulkFolderModalOpen"
         x-transition:enter="transform transition ease-out duration-200"
         x-transition:enter-start="opacity-0 scale-95"
         x-transition:enter-end="opacity-100 scale-100"
         x-transition:leave="transform transition ease-in duration-150"
         x-transition:leave-start="opacity-100 scale-100"
         x-transition:leave-end="opacity-0 scale-95"
         class="relative w-full max-w-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl p-6 space-y-4 z-10"
         role="dialog" aria-modal="true" aria-label="Add to Campaign Folder">

      <div class="flex items-center justify-between pb-3 border-b border-slate-200 dark:border-slate-800">
        <div class="flex items-center space-x-2.5">
          <div class="w-8 h-8 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 flex items-center justify-center">
            <i data-lucide="folder-plus" class="w-4 h-4"></i>
          </div>
          <div>
            <h3 class="text-sm font-semibold text-slate-900 dark:text-slate-100">Add to Campaign</h3>
            <p class="text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums" x-text="selectedKeywordIds.length + ' keywords selected'"></p>
          </div>
        </div>
        <button type="button" @click="isBulkFolderModalOpen = false" aria-label="Close modal"
                class="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition cursor-pointer">
          <i data-lucide="x" class="w-4 h-4"></i>
        </button>
      </div>

      <div class="space-y-2.5">
        <label class="block text-xs font-medium text-slate-700 dark:text-slate-300">Target Campaign</label>
        <select x-model="bulkTargetFolderId" aria-label="Select target campaign"
                class="w-full px-3 py-2 rounded-xl text-xs bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-400/40">
          <template x-for="f in folders" :key="f.id">
            <option :value="f.id" x-text="decodeText(f.name) + ' (' + (f.keyword_count || 0) + ' keywords)'"></option>
          </template>
        </select>
        <template x-if="folders.length === 0">
          <p class="text-xs text-slate-500 dark:text-slate-400">No campaigns available yet. Create a campaign first.</p>
        </template>
      </div>

      <div class="flex items-center justify-end space-x-2 pt-3 border-t border-slate-200 dark:border-slate-800">
        <button type="button" @click="isBulkFolderModalOpen = false"
                class="px-4 py-2 rounded-xl text-xs font-medium bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 transition cursor-pointer">
          Cancel
        </button>
        <button type="button" @click="commitBulkFolder()" :disabled="!bulkTargetFolderId || folders.length === 0 || isBulkLoading"
                class="px-4 py-2 rounded-xl text-xs font-semibold bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white transition disabled:opacity-50 cursor-pointer shadow-xs">
          Add Keywords
        </button>
      </div>
    </div>
  </div>

  <!-- MODAL: BACKGROUND FLEET SYNC DISPATCH -->
  <div x-show="isFleetDispatchModalOpen" @keydown.escape.window="isFleetDispatchModalOpen = false" x-cloak class="fixed inset-0 z-50 flex items-center justify-center p-4">
    <div x-show="isFleetDispatchModalOpen"
         x-transition:enter="transition-opacity ease-linear duration-200"
         x-transition:enter-start="opacity-0"
         x-transition:enter-end="opacity-100"
         x-transition:leave="transition-opacity ease-linear duration-150"
         x-transition:leave-start="opacity-100"
         x-transition:leave-end="opacity-0"
         @click="isFleetDispatchModalOpen = false"
         class="fixed inset-0 bg-slate-950/60 backdrop-blur-xs"></div>

    <div x-show="isFleetDispatchModalOpen"
         x-transition:enter="transform transition ease-out duration-200"
         x-transition:enter-start="opacity-0 scale-95"
         x-transition:enter-end="opacity-100 scale-100"
         x-transition:leave="transform transition ease-in duration-150"
         x-transition:leave-start="opacity-100 scale-100"
         x-transition:leave-end="opacity-0 scale-95"
         class="relative w-full max-w-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl p-6 space-y-5 z-10"
         role="dialog" aria-modal="true" aria-label="Dispatch Background Fleet Sync">

      <div class="flex items-center justify-between pb-3 border-b border-slate-200 dark:border-slate-800">
        <div class="flex items-center space-x-3">
          <div class="w-9 h-9 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 flex items-center justify-center">
            <i data-lucide="play" class="w-4 h-4"></i>
          </div>
          <div>
            <h3 class="text-sm font-semibold text-slate-900 dark:text-slate-100">Dispatch Fleet Sync</h3>
            <p class="text-[11px] text-slate-500 dark:text-slate-400">Run asynchronous SERP ranking and velocity updates in the background</p>
          </div>
        </div>
        <button type="button" @click="isFleetDispatchModalOpen = false" aria-label="Close modal"
                class="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition cursor-pointer">
          <i data-lucide="x" class="w-4 h-4"></i>
        </button>
      </div>

      <div class="space-y-4">
        <div>
          <label class="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">Target Keyword</label>
          <select x-model="fleetDispatchTargetKeyword" @change="onFleetTargetKeywordChange()" aria-label="Target keyword for fleet sync"
                  class="w-full px-3 py-2.5 rounded-xl text-xs bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-400/40 font-medium">
            <option value="" x-text="activeFolderId ? ('All Campaign Keywords (' + decodeText(activeFolder?.name || ('Campaign #' + activeFolderId)) + ' — ' + keywords.length + ' KW)') : 'All Tracked Keywords (Workspace Sweep)'"></option>
            <template x-for="kw in keywords" :key="kw.id">
              <option :value="kw.keyword" x-text="decodeText(kw.keyword) + ' (' + (getKeywordTotalPins(kw) || kw.total_pins || 0) + ' pins)'"></option>
            </template>
          </select>
          <p class="mt-1 text-[11px] text-slate-500 dark:text-slate-400" x-text="activeFolderId ? 'Audit an individual keyword or queue all active keywords in this campaign.' : 'Queue a single keyword or dispatch a full workspace sync.'"></p>
        </div>

        <div class="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 flex items-start justify-between space-x-3">
          <div class="space-y-0.5">
            <label class="text-xs font-medium text-slate-900 dark:text-slate-100 cursor-pointer" @click="fleetDispatchHarvestSerp = !fleetDispatchHarvestSerp">
              Fetch Fresh Live SERP First
            </label>
            <p class="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
              Captures current search rankings before refreshing pin telemetry snapshots
            </p>
          </div>
          <label class="relative inline-flex items-center cursor-pointer shrink-0 mt-0.5">
            <input type="checkbox" x-model="fleetDispatchHarvestSerp" class="sr-only peer" aria-label="Fetch fresh live SERP first">
            <div class="w-9 h-5 bg-slate-200 dark:bg-slate-800 rounded-full peer peer-checked:after:translate-x-full after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white dark:after:bg-slate-200 after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-slate-900 dark:peer-checked:bg-slate-100 dark:peer-checked:after:bg-slate-900"></div>
          </label>
        </div>

        <div>
          <label class="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">Crawl Scope</label>
          <div class="grid grid-cols-2 gap-2">
            <button type="button" @click="fleetDispatchScope = 'all_pins'"
                    class="p-3 rounded-xl border text-left transition cursor-pointer"
                    :class="fleetDispatchScope === 'all_pins' ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100' : 'bg-slate-50 dark:bg-slate-950 border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:border-slate-300 dark:hover:border-slate-700'">
              <div class="text-xs font-semibold">All Pins</div>
              <div class="text-[10px] opacity-75 mt-0.5">Active SERP + Displaced Vault</div>
            </button>
            <button type="button" @click="fleetDispatchScope = 'active_serp'"
                    class="p-3 rounded-xl border text-left transition cursor-pointer"
                    :class="fleetDispatchScope === 'active_serp' ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100' : 'bg-slate-50 dark:bg-slate-950 border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:border-slate-300 dark:hover:border-slate-700'">
              <div class="text-xs font-semibold">Active SERP Only</div>
              <div class="text-[10px] opacity-75 mt-0.5">Top ranked organic SERP pins</div>
            </button>
          </div>
        </div>

        <div>
          <div class="flex items-center justify-between mb-1">
            <label class="text-xs font-medium text-slate-700 dark:text-slate-300">SERP Depth (Top N)</label>
            <span class="text-[11px] font-mono tabular-nums text-slate-700 dark:text-slate-300 font-semibold" x-text="'Top ' + fleetDispatchMaxPins + ' pins'"></span>
          </div>
          <select x-model.number="fleetDispatchMaxPins" aria-label="SERP depth top N"
                  class="w-full px-3 py-2 rounded-xl text-xs bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-400/40 font-mono tabular-nums">
            <option :value="fleetDispatchMaxPins" x-show="![10, 20, 30, 50, 100].includes(fleetDispatchMaxPins)" x-text="'Top ' + fleetDispatchMaxPins + ' Pins (Custom)'"></option>
            <option :value="10">Top 10 Pins (Focused)</option>
            <option :value="20">Top 20 Pins (Default)</option>
            <option :value="30">Top 30 Pins (Extended)</option>
            <option :value="50">Top 50 Pins (Deep SERP)</option>
            <option :value="100">Top 100 Pins (Maximum SERP)</option>
          </select>
        </div>
      </div>

      <div class="flex items-center justify-between pt-3 border-t border-slate-200 dark:border-slate-800">
        <span class="text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">Execution: Fleet (Async)</span>
        <div class="flex items-center space-x-2">
          <button type="button" @click="isFleetDispatchModalOpen = false"
                  class="px-4 py-2 rounded-xl text-xs font-medium bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 transition cursor-pointer">
            Cancel
          </button>
          <button type="button" @click="executeFleetDispatch()" :disabled="isWorkflowDispatching"
                  class="px-4 py-2 rounded-xl text-xs font-semibold bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white transition disabled:opacity-50 cursor-pointer shadow-xs flex items-center space-x-1.5">
            <i data-lucide="play" class="w-3.5 h-3.5" :class="isWorkflowDispatching ? 'animate-spin' : ''"></i>
            <span>Dispatch Sync</span>
          </button>
        </div>
      </div>

    </div>
  </div>
`;
}
