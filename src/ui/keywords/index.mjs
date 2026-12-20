/**
 * Keyword Intelligence & Velocity Dashboard UI (src/ui/keywords/index.mjs)
 */

import { getKeywordDrawersAndModalsHtml } from '../keywords-drawers.mjs';
import { renderAppSidebar } from '../app-sidebar.mjs';
import { renderCampaignWorkspaceHeader } from '../campaign-workspace-header.mjs';
import { getKeywordsDashboardViewHtml } from './keywords-dashboard-view.mjs';
import { getKeywordsSerpStudioViewHtml } from './keywords-serp-studio.mjs';
import { getKeywordsIntakeModalHtml } from './keywords-intake-modal.mjs';
import { renderClientJsScriptTag, serializeSafeJsonForInlineScript } from '../client-assets.mjs';
import { renderSharedDocumentHead, compactHtmlFragment } from '../shared-head.mjs';
import { renderStudioMainOpen } from '../shared/ssr-primitives.mjs';
import { renderIcon } from '../shared/pae-icon.mjs';

const KEYWORDS_STUDIO_CSS = [
  '.table-sticky-header th{position:sticky;top:0;z-index:20}',
  '.kw-bar-rose{background-color:#e11d48}.kw-wrap{white-space:normal}',
  '.kw-age-row{display:grid;grid-template-columns:3.5rem minmax(0,1fr) 4.75rem;align-items:center;gap:.5rem}',
  '.kw-bento-8,.kw-bento-6,.kw-bento-4,.kw-bento-12{grid-column:span 1/span 1}',
  '@media(min-width:640px){.kw-collage-lead{grid-row:span 2/span 2;aspect-ratio:auto}.kw-rib-end{grid-column:span 1/span 1}}',
  '@media(min-width:1024px){.kw-bento-8{grid-column:span 8/span 8}.kw-bento-6{grid-column:span 6/span 6}.kw-bento-4{grid-column:span 4/span 4}.kw-bento-12{grid-column:span 12/span 12}}',
  '.kw-s{background:#fff;border:1px solid #e2e8f0}.dark .kw-s{background:#0f172a;border-color:#1e293b}',
  '.kw-w{background:#f8fafc;border:1px solid #e2e8f0}.dark .kw-w{background:#020617;border-color:#1e293b}',
  '.kw-b{border-color:#e2e8f0}.dark .kw-b{border-color:#1e293b}',
  '.kw-d>:not([hidden])~:not([hidden]){border-color:#e2e8f0}.dark .kw-d>:not([hidden])~:not([hidden]){border-color:#1e293b}',
  '.kw-i{color:#0f172a}.dark .kw-i{color:#f1f5f9}',
  '.kw-t{color:#334155}.dark .kw-t{color:#cbd5e1}',
  '.kw-m{color:#64748b}.dark .kw-m{color:#94a3b8}',
  '.kw-n{font-family:"JetBrains Mono",ui-monospace,monospace;font-variant-numeric:tabular-nums}',
  '.kw-rf:focus-visible{outline:none;box-shadow:0 0 0 2px rgba(148,163,184,.55)}',
  '.kw-btn{background:#fff;border:1px solid #e2e8f0;color:#334155;cursor:pointer;transition:.15s}.kw-btn:hover{background:#f1f5f9;color:#0f172a}',
  '.dark .kw-btn{background:#0f172a;border-color:#1e293b;color:#cbd5e1}.dark .kw-btn:hover{background:#1e293b;color:#f1f5f9}',
  '.kw-pri{background:#0f172a;color:#fff;cursor:pointer;transition:.15s}.kw-pri:hover{background:#1e293b}',
  '.dark .kw-pri{background:#f1f5f9;color:#0f172a}.dark .kw-pri:hover{background:#fff}',
  '.kw-act{background:#f1f5f9;color:#475569;cursor:pointer;transition:.15s}.kw-act:hover{background:#e2e8f0;color:#0f172a}',
  '.dark .kw-act{background:#1e293b;color:#cbd5e1}.dark .kw-act:hover{background:#334155;color:#f1f5f9}',
  '.kw-ico{color:#475569;cursor:pointer;transition:.15s}.kw-ico:hover{background:#f1f5f9;color:#0f172a}',
  '.dark .kw-ico{color:#cbd5e1}.dark .kw-ico:hover{background:#1e293b;color:#f1f5f9}',
  '.kw-inp{background:#f8fafc;border:1px solid #e2e8f0;color:#0f172a}.dark .kw-inp{background:#020617;border-color:#1e293b;color:#f1f5f9}',
  '.kw-p{background:#f1f5f9;border:1px solid #e2e8f0;color:#475569}.dark .kw-p{background:#1e293b;border-color:#334155;color:#cbd5e1}',
  '.kw-sky{background:#f0f9ff;border:1px solid #bae6fd;color:#0369a1}.dark .kw-sky{background:rgba(8,47,73,.6);border-color:#075985;color:#7dd3fc}',
  '.kw-amb{background:#fffbeb;border:1px solid #fde68a;color:#b45309}.dark .kw-amb{background:rgba(69,26,3,.6);border-color:#92400e;color:#fcd34d}',
  '.kw-em{background:#ecfdf5;border:1px solid #a7f3d0;color:#047857}.dark .kw-em{background:rgba(2,44,34,.6);border-color:#065f46;color:#34d399}',
  '.kw-rose{background:#fff1f2;border:1px solid #fecdd3;color:#be123c}.dark .kw-rose{background:rgba(76,5,25,.6);border-color:#9f1239;color:#fb7185}'
].join('');

function renderKeywordsModalsHtml() {
  const closeBtn = 'inline-flex items-center justify-center w-7 h-7 rounded-lg kw-ico focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400';
  return `  <div x-show="isBulkFolderModalOpen" @keydown.escape.window="isBulkFolderModalOpen = false" x-cloak class="fixed inset-0 z-50 flex items-center justify-center p-4">
    <div x-show="isBulkFolderModalOpen" @click="isBulkFolderModalOpen = false" class="pae-backdrop"></div>
    <div x-show="isBulkFolderModalOpen" class="relative w-full max-w-md kw-s rounded-2xl shadow-2xl p-6 space-y-4 z-10" role="dialog" aria-modal="true" aria-label="Add to Campaign Folder">
      <div class="flex items-center justify-between pb-3 border-b kw-b">
        <div class="flex items-center gap-2.5">
          <div class="w-8 h-8 rounded-xl kw-p flex items-center justify-center">${renderIcon('folder-plus', 'w-4 h-4')}</div>
          <div><h3 class="text-sm font-semibold kw-i">Add to Campaign</h3><p class="text-[11px] kw-m kw-n" x-text="selectedKeywordIds.length + ' keywords selected'"></p></div>
        </div>
        <button type="button" @click="isBulkFolderModalOpen = false" aria-label="Close modal" class="${closeBtn}">${renderIcon('x', 'w-4 h-4')}</button>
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
    <div x-show="isFleetDispatchModalOpen" @click="isFleetDispatchModalOpen = false" class="pae-backdrop"></div>
    <div x-show="isFleetDispatchModalOpen" class="relative w-full max-w-lg kw-s rounded-2xl shadow-2xl p-6 space-y-5 z-10" role="dialog" aria-modal="true" aria-label="Dispatch Background Fleet Sync">
      <div class="flex items-center justify-between pb-3 border-b kw-b">
        <div class="flex items-center gap-3">
          <div class="w-9 h-9 rounded-xl kw-p flex items-center justify-center">${renderIcon('play', 'w-4 h-4')}</div>
          <div><h3 class="text-sm font-semibold kw-i">Dispatch Fleet Sync</h3><p class="text-[11px] kw-m">Run asynchronous SERP ranking and velocity updates in the background</p></div>
        </div>
        <button type="button" @click="isFleetDispatchModalOpen = false" aria-label="Close modal" class="${closeBtn}">${renderIcon('x', 'w-4 h-4')}</button>
      </div>
      <div class="space-y-4">
        <div>
          <label class="block text-xs font-medium kw-t mb-1.5">Target Keyword</label>
          <select x-model="fleetDispatchTargetKeyword" @change="onFleetTargetKeywordChange()" aria-label="Target keyword for fleet sync" class="w-full px-3 py-2.5 rounded-xl text-xs kw-inp font-medium kw-rf">
            <option value="" x-text="activeFolderId ? ('All Campaign Keywords (' + decodeText(activeFolder?.name || ('Campaign #' + activeFolderId)) + ' — ' + effectiveDashboardTotalCount + ' KW)') : 'All Tracked Keywords (Workspace Sweep)'"></option>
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
          <div class="flex items-center justify-between mb-1"><label class="text-xs font-medium kw-t">SERP Depth (Top N)</label><span class="text-[11px] kw-n kw-t font-semibold" x-text="'Top ' + fleetDispatchMaxPins + ' pins'"></span></div>
          <select x-model.number="fleetDispatchMaxPins" aria-label="SERP depth top N" class="w-full px-3 py-2 rounded-xl text-xs kw-inp kw-n kw-rf">
            <option :value="fleetDispatchMaxPins" x-show="![10, 25, 30, 50].includes(fleetDispatchMaxPins)" x-text="'Top ' + fleetDispatchMaxPins + ' Pins (Custom)'"></option>
            <option :value="10">Top 10 Pins (Focused)</option><option :value="25">Top 25 Pins (Default)</option><option :value="30">Top 30 Pins (Extended)</option><option :value="50">Top 50 Pins (Deep SERP)</option>
          </select>
        </div>
      </div>
      <div class="flex items-center justify-between pt-3 border-t kw-b">
        <span class="text-[11px] kw-m kw-n" x-text="appSettings.execution_mode === 'direct' ? 'Execution: Direct (VPS)' : 'Execution: Fleet (Async)'">Execution: Fleet (Async)</span>
        <div class="flex items-center gap-2">
          <button type="button" @click="isFleetDispatchModalOpen = false" class="px-4 py-2 rounded-xl text-xs font-medium kw-btn kw-rf">Cancel</button>
          <button type="button" @click="executeFleetDispatch()" :disabled="isWorkflowDispatching" class="px-4 py-2 rounded-xl text-xs font-semibold kw-pri disabled:opacity-50 shadow-xs inline-flex items-center gap-1.5 kw-rf">
            ${renderIcon('play', 'w-3.5 h-3.5', `:class="isWorkflowDispatching ? 'animate-spin' : ''"`)}<span>Dispatch Sync</span>
          </button>
        </div>
      </div>
    </div>
  </div>

  <div x-show="isCreateFolderModalOpen" x-cloak class="fixed inset-0 z-[60] flex items-center justify-center p-4" @keydown.escape.window="if (isCreateFolderModalOpen) { $event.stopImmediatePropagation(); isCreateFolderModalOpen = false; newFolderConflict = null; }">
    <div x-show="isCreateFolderModalOpen" @click="isCreateFolderModalOpen = false; newFolderConflict = null" class="fixed inset-0 bg-slate-950/60 backdrop-blur-xs"></div>
    <div x-show="isCreateFolderModalOpen" class="relative w-full max-w-md kw-s rounded-2xl shadow-2xl p-6 space-y-4 z-10" role="dialog" aria-modal="true" aria-label="Create Campaign">
      <div class="flex items-center justify-between pb-3 border-b kw-b">
        <div class="flex items-center gap-2">${renderIcon('folder-plus', 'w-4 h-4 kw-t')}<h3 class="text-sm font-semibold kw-i">Create Campaign</h3></div>
        <button type="button" @click="isCreateFolderModalOpen = false; newFolderConflict = null" aria-label="Close modal" class="${closeBtn}">${renderIcon('x', 'w-4 h-4')}</button>
      </div>
      <div class="space-y-3 text-xs">
        <div>
          <label for="kw-create-campaign-name" class="block font-medium kw-t mb-1">Campaign Name</label>
          <input id="kw-create-campaign-name" type="text" x-model="newFolder.name" @input="newFolderConflict = null" placeholder="e.g. Autumn Dinners & Casseroles" class="w-full px-3 py-2 rounded-xl kw-inp kw-rf">
          <template x-if="getDuplicateNewCampaignMatch()">
            <div class="mt-2 px-3 py-2 rounded-lg bg-amber-50 dark:bg-amber-950/60 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-300 text-xs flex items-center justify-between gap-2">
              <span class="min-w-0 break-words" x-text="'Campaign &quot;' + decodeText(getDuplicateNewCampaignMatch().name || newFolder.name.trim()) + '&quot; already exists.'"></span>
              <template x-if="getDuplicateNewCampaignMatch().id">
                <button type="button" @click="selectExistingDuplicateCampaign(getDuplicateNewCampaignMatch())" class="px-2 py-1 rounded-md bg-white dark:bg-slate-900 border border-amber-300 dark:border-amber-800 text-amber-800 dark:text-amber-300 text-[11px] font-semibold shrink-0 cursor-pointer kw-rf">Switch to Existing</button>
              </template>
            </div>
          </template>
        </div>
        <div><label for="kw-create-campaign-desc" class="block font-medium kw-t mb-1">Description (Optional)</label><textarea id="kw-create-campaign-desc" x-model="newFolder.description" rows="2" placeholder="Niche focus or publishing notes..." class="w-full px-3 py-2 rounded-xl kw-inp kw-rf"></textarea></div>
        <div>
          <span class="block font-medium kw-t mb-1.5">Tag Color</span>
          <div class="flex items-center gap-2">
            <template x-for="c in ['#0f172a', '#334155', '#475569', '#64748b', '#94a3b8']" :key="c">
              <button type="button" @click="newFolder.color = c" aria-label="Select campaign color" class="w-6 h-6 rounded-full transition flex items-center justify-center cursor-pointer border kw-rf" :class="newFolder.color === c ? 'ring-2 ring-offset-2 ring-slate-900 dark:ring-slate-100 dark:ring-offset-slate-900 border-white' : 'border-transparent'" :style="{ backgroundColor: safeColor(c, '#334155') }">
                <span x-show="newFolder.color === c" class="inline-flex">${renderIcon('check', 'w-3 h-3 text-white')}</span>
              </button>
            </template>
          </div>
        </div>
      </div>
      <div class="flex items-center justify-end gap-2 pt-3 border-t kw-b">
        <button type="button" @click="isCreateFolderModalOpen = false; newFolderConflict = null" class="px-4 py-2 rounded-xl text-xs font-medium kw-btn kw-rf">Cancel</button>
        <button type="button" @click="saveNewCampaignFolder()" :disabled="!newFolder.name?.trim() || Boolean(getDuplicateNewCampaignMatch())" class="px-4 py-2 rounded-xl text-xs font-semibold kw-pri disabled:opacity-50 kw-rf">Create Campaign</button>
      </div>
    </div>
  </div>`;
}

export function getKeywordsPageHtml(initialSlug = '', _initialKeyword = '', folderId = '') {
  const safeFolderId = String(folderId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');

  return `<!DOCTYPE html>
<html lang="en">
<head>
${renderSharedDocumentHead({
  title: 'Keyword Intelligence & Velocity | Pin Arbitrage Engine',
  referrerPolicy: 'same-origin',
  includeThemeScript: true,
  extraStyleCss: KEYWORDS_STUDIO_CSS,
  extraHeadHtml: `  <script>
    window.__INITIAL_KEYWORD_SLUG__ = ${serializeSafeJsonForInlineScript(String(initialSlug || ''))};
    window.__INITIAL_FOLDER_ID__ = ${serializeSafeJsonForInlineScript(safeFolderId)};
    window.__PAE_PAGE_DATA__ = ${serializeSafeJsonForInlineScript({ initialSlug: String(initialSlug || ''), folderId: safeFolderId })};
  </script>`
})}
</head>
<body x-cloak class="bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 min-h-screen font-sans antialiased transition-colors duration-150" x-data="keywordStudio()">

  ${renderAppSidebar({ activeNav: safeFolderId ? 'folders' : 'keywords', refreshHandler: safeFolderId ? 'refreshWorkspace(true)' : 'fetchKeywords(true)' })}

  <!-- Main Workspace Container -->
  ${renderStudioMainOpen()}

    ${safeFolderId ? compactHtmlFragment(renderCampaignWorkspaceHeader({ activeRoom: 'keywords', folderId: safeFolderId })) : ''}

    ${compactHtmlFragment(getKeywordsDashboardViewHtml())}

    ${compactHtmlFragment(getKeywordsSerpStudioViewHtml())}

  </main>

  ${compactHtmlFragment(getKeywordsIntakeModalHtml())}

  ${compactHtmlFragment(renderKeywordsModalsHtml())}

  ${compactHtmlFragment(getKeywordDrawersAndModalsHtml())}

${renderClientJsScriptTag('keywords')}
</body>
</html>`;
}
