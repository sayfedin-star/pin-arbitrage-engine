/**
 * Keywords Modals (Bulk Add to Campaign Folder, Background Fleet Dispatch) (< 120 LOC)
 */
const CLOSE_BTN = 'inline-flex items-center justify-center w-7 h-7 rounded-lg kw-ico focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400';

export function getKeywordsModalsHtml() {
  return `  <div x-show="isBulkFolderModalOpen" @keydown.escape.window="isBulkFolderModalOpen = false" x-cloak class="fixed inset-0 z-50 flex items-center justify-center p-4">
    <div x-show="isBulkFolderModalOpen" @click="isBulkFolderModalOpen = false" class="fixed inset-0 bg-slate-950/60 backdrop-blur-xs"></div>
    <div x-show="isBulkFolderModalOpen" class="relative w-full max-w-md kw-s rounded-2xl shadow-2xl p-6 space-y-4 z-10" role="dialog" aria-modal="true" aria-label="Add to Campaign Folder">
      <div class="flex items-center justify-between pb-3 border-b kw-b">
        <div class="flex items-center gap-2.5">
          <div class="w-8 h-8 rounded-xl kw-p flex items-center justify-center"><i data-lucide="folder-plus" class="w-4 h-4" aria-hidden="true"></i></div>
          <div><h3 class="text-sm font-semibold kw-i">Add to Campaign</h3><p class="text-[11px] kw-m kw-n" x-text="selectedKeywordIds.length + ' keywords selected'"></p></div>
        </div>
        <button type="button" @click="isBulkFolderModalOpen = false" aria-label="Close modal" class="${CLOSE_BTN}"><i data-lucide="x" class="w-4 h-4" aria-hidden="true"></i></button>
      </div>
      <div class="space-y-2.5">
        <label class="block text-xs font-medium kw-t">Target Campaign</label>
        <select x-model="bulkTargetFolderId" aria-label="Select target campaign" class="w-full px-3 py-2 rounded-xl text-xs kw-inp kw-rf">
          <template x-for="f in folders" :key="f.id"><option :value="f.id" x-text="decodeText(f.name) + ' (' + (f.keyword_count || 0) + ' keywords)'"></option></template>
        </select>
        <template x-if="folders.length === 0"><p class="text-xs kw-m">No campaigns available yet. Create a campaign first.</p></template>
      </div>
      <div class="flex items-center justify-end gap-2 pt-3 border-t kw-b">
        <button type="button" @click="isBulkFolderModalOpen = false" class="px-4 py-2 rounded-xl text-xs font-medium kw-btn kw-rf">Cancel</button>
        <button type="button" @click="commitBulkFolder()" :disabled="!bulkTargetFolderId || folders.length === 0 || isBulkLoading" class="px-4 py-2 rounded-xl text-xs font-semibold kw-pri disabled:opacity-50 shadow-xs kw-rf">Add Keywords</button>
      </div>
    </div>
  </div>

  <div x-show="isFleetDispatchModalOpen" @keydown.escape.window="isFleetDispatchModalOpen = false" x-cloak class="fixed inset-0 z-50 flex items-center justify-center p-4">
    <div x-show="isFleetDispatchModalOpen" @click="isFleetDispatchModalOpen = false" class="fixed inset-0 bg-slate-950/60 backdrop-blur-xs"></div>
    <div x-show="isFleetDispatchModalOpen" class="relative w-full max-w-lg kw-s rounded-2xl shadow-2xl p-6 space-y-5 z-10" role="dialog" aria-modal="true" aria-label="Dispatch Background Fleet Sync">
      <div class="flex items-center justify-between pb-3 border-b kw-b">
        <div class="flex items-center gap-3">
          <div class="w-9 h-9 rounded-xl kw-p flex items-center justify-center"><i data-lucide="play" class="w-4 h-4" aria-hidden="true"></i></div>
          <div><h3 class="text-sm font-semibold kw-i">Dispatch Fleet Sync</h3><p class="text-[11px] kw-m">Run asynchronous SERP ranking and velocity updates in the background</p></div>
        </div>
        <button type="button" @click="isFleetDispatchModalOpen = false" aria-label="Close modal" class="${CLOSE_BTN}"><i data-lucide="x" class="w-4 h-4" aria-hidden="true"></i></button>
      </div>

      <div class="space-y-4">
        <div>
          <label class="block text-xs font-medium kw-t mb-1.5">Target Keyword</label>
          <select x-model="fleetDispatchTargetKeyword" @change="onFleetTargetKeywordChange()" aria-label="Target keyword for fleet sync" class="w-full px-3 py-2.5 rounded-xl text-xs kw-inp font-medium kw-rf">
            <option value="" x-text="activeFolderId ? ('All Campaign Keywords (' + decodeText(activeFolder?.name || ('Campaign #' + activeFolderId)) + ' — ' + keywords.length + ' KW)') : 'All Tracked Keywords (Workspace Sweep)'"></option>
            <template x-for="kw in keywords" :key="kw.id"><option :value="kw.keyword" x-text="decodeText(kw.keyword) + ' (' + (getKeywordTotalPins(kw) || kw.total_pins || 0) + ' pins)'"></option></template>
          </select>
          <p class="mt-1 text-[11px] kw-m" x-text="activeFolderId ? 'Audit an individual keyword or queue all active keywords in this campaign.' : 'Queue a single keyword or dispatch a full workspace sync.'"></p>
        </div>

        <div class="p-3.5 rounded-xl kw-w flex items-start justify-between gap-3">
          <div class="space-y-0.5">
            <label class="text-xs font-medium kw-i cursor-pointer" @click="fleetDispatchHarvestSerp = !fleetDispatchHarvestSerp">Fetch Fresh Live SERP First</label>
            <p class="text-[11px] kw-m leading-relaxed">Captures current search rankings before refreshing pin telemetry snapshots</p>
          </div>
          <label class="relative inline-flex items-center cursor-pointer shrink-0 mt-0.5">
            <input type="checkbox" x-model="fleetDispatchHarvestSerp" class="sr-only peer" aria-label="Fetch fresh live SERP first">
            <div class="w-9 h-5 bg-slate-200 dark:bg-slate-800 rounded-full peer peer-checked:after:translate-x-full after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white dark:after:bg-slate-200 after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-slate-900 dark:peer-checked:bg-slate-100 dark:peer-checked:after:bg-slate-900"></div>
          </label>
        </div>

        <div>
          <label class="block text-xs font-medium kw-t mb-1.5">Crawl Scope</label>
          <div class="grid grid-cols-2 gap-2">
            <button type="button" @click="fleetDispatchScope = 'all_pins'" class="p-3 rounded-xl text-left transition cursor-pointer kw-rf" :class="fleetDispatchScope === 'all_pins' ? 'kw-pri' : 'kw-w kw-t'">
              <div class="text-xs font-semibold">All Pins</div><div class="text-[10px] opacity-75 mt-0.5">Active SERP + Displaced Vault</div>
            </button>
            <button type="button" @click="fleetDispatchScope = 'active_serp'" class="p-3 rounded-xl text-left transition cursor-pointer kw-rf" :class="fleetDispatchScope === 'active_serp' ? 'kw-pri' : 'kw-w kw-t'">
              <div class="text-xs font-semibold">Active SERP Only</div><div class="text-[10px] opacity-75 mt-0.5">Top ranked organic SERP pins</div>
            </button>
          </div>
        </div>

        <div>
          <div class="flex items-center justify-between mb-1"><label class="text-xs font-medium kw-t">SERP Depth (Top N)</label><span class="text-[11px] kw-n kw-t font-semibold" x-text="'Top ' + fleetDispatchMaxPins + ' pins'"></span></div>
          <select x-model.number="fleetDispatchMaxPins" aria-label="SERP depth top N" class="w-full px-3 py-2 rounded-xl text-xs kw-inp kw-n kw-rf">
            <option :value="fleetDispatchMaxPins" x-show="![10, 25, 30, 50, 100].includes(fleetDispatchMaxPins)" x-text="'Top ' + fleetDispatchMaxPins + ' Pins (Custom)'"></option>
            <option :value="10">Top 10 Pins (Focused)</option><option :value="25">Top 25 Pins (Default)</option><option :value="30">Top 30 Pins (Extended)</option><option :value="50">Top 50 Pins (Deep SERP)</option><option :value="100">Top 100 Pins (Maximum SERP)</option>
          </select>
        </div>
      </div>

      <div class="flex items-center justify-between pt-3 border-t kw-b">
        <span class="text-[11px] kw-m kw-n">Execution: Fleet (Async)</span>
        <div class="flex items-center gap-2">
          <button type="button" @click="isFleetDispatchModalOpen = false" class="px-4 py-2 rounded-xl text-xs font-medium kw-btn kw-rf">Cancel</button>
          <button type="button" @click="executeFleetDispatch()" :disabled="isWorkflowDispatching" class="px-4 py-2 rounded-xl text-xs font-semibold kw-pri disabled:opacity-50 shadow-xs inline-flex items-center gap-1.5 kw-rf">
            <i data-lucide="play" class="w-3.5 h-3.5" :class="isWorkflowDispatching ? 'animate-spin' : ''" aria-hidden="true"></i><span>Dispatch Sync</span>
          </button>
        </div>
      </div>
    </div>
  </div>
`;
}
