/**
 * Campaign 6-Surface Taxonomy & Intelligence Studio View (/campaigns/:folderId/taxonomy) (< 285 LOC)
 * Mounted inside Room 1 (`currentRoom === 'taxonomy'`), integrating Hierarchical Category Trees,
 * Ranked Top Niches, Standalone Interests, Direct Branch-to-Pins Inspection & Shared Visual Matrix.
 */
import { compactHtmlFragment } from '../shared-head.mjs';
import { renderVisualAnnotationsMatrixHtml } from '../shared/visual-annotations-matrix-view.mjs';

const F = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400';
const B = 'border-slate-200 dark:border-slate-800';
const CARD = `bg-white dark:bg-slate-900 border ${B} rounded-2xl shadow-xs`;
const INPUT = `rounded-lg bg-white dark:bg-slate-900 border ${B} text-xs text-slate-900 dark:text-slate-100`;
const IBTN = `w-6 h-6 rounded-md inline-flex items-center justify-center shrink-0 opacity-70 hover:opacity-100 cursor-pointer ${F}`;

export function getFoldersTaxonomyViewHtml() {
  return compactHtmlFragment(`<div x-show="currentRoom === 'taxonomy'" class="space-y-6" x-cloak>
    <section class="${CARD} p-5 space-y-4">
      <div class="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div class="min-w-0">
          <div class="flex items-center gap-2 flex-wrap">
            <h2 class="text-base font-bold text-slate-900 dark:text-slate-100 tracking-tight">Taxonomy &amp; Intelligence</h2>
            <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-mono tabular-nums bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 border border-slate-200 dark:border-slate-700"><i data-lucide="clock" class="w-3 h-3 shrink-0" aria-hidden="true"></i><span x-text="campTaxFormatUpdated()"></span></span>
            <span class="px-2 py-0.5 rounded-md text-[10px] font-mono tabular-nums font-semibold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700" x-text="formatNumber(campTaxTelemetry.mapped_count || 0) + ' / ' + formatNumber(campTaxTelemetry.total_unique_slugs || 0) + ' mapped'"></span>
            <template x-if="(campTaxTelemetry.pending_count || 0) > 0 || (campTaxTelemetry.stale_count || 0) > 0">
              <span class="px-2 py-0.5 rounded-md text-[10px] font-mono tabular-nums bg-slate-50 dark:bg-slate-950 text-slate-600 dark:text-slate-400 border ${B}" x-text="formatNumber(campTaxTelemetry.pending_count || 0) + ' pending · ' + formatNumber(campTaxTelemetry.stale_count || 0) + ' stale'"></span>
            </template>
          </div>
          <p class="text-xs text-slate-500 dark:text-slate-400 mt-1">Explore search volume, Pinterest category trees, standalone interests, and branch-level pins across all six campaign surfaces.</p>
        </div>
        <div class="flex items-center gap-2 flex-wrap shrink-0">
          <label for="camp-tax-cadence" class="text-[10px] font-mono uppercase text-slate-500 dark:text-slate-400">Cadence</label>
          <select id="camp-tax-cadence" :value="campTaxCadenceMode" @change="campTaxSaveCadence($event.target.value)" :disabled="campTaxSavingCadence" aria-label="Taxonomy refresh cadence" class="px-2.5 py-1.5 ${INPUT} font-mono cursor-pointer disabled:opacity-50 ${F}">
            <option value="" x-text="'Inherit (' + formatTaxonomyRefreshLabel(workspaceSettingsDefaults.default_taxonomy_refresh_days) + ')'"></option>
            <option value="0">Manual (0d)</option><option value="7">7d</option><option value="14">14d</option><option value="30">30d</option>
          </select>
          <button type="button" @click="campTaxTriggerSync(false)" :disabled="campTaxSyncing" class="px-3.5 py-1.5 rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 disabled:opacity-50 text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer ${F}">
            <i data-lucide="refresh-cw" class="w-3.5 h-3.5" :class="campTaxSyncing ? 'animate-spin' : ''" aria-hidden="true"></i>
            <span x-text="campTaxSyncing ? 'Syncing...' : 'Sync Taxonomy'"></span>
          </button>
        </div>
      </div>
      <div role="tablist" aria-label="Campaign taxonomy surfaces" class="flex items-center gap-1.5 flex-wrap pt-3 border-t ${B}">
        <template x-for="surf in campTaxSurfaces" :key="surf.key">
          <button type="button" role="tab" :aria-selected="campTaxSurface === surf.key ? 'true' : 'false'" @click="campTaxSetSurface(surf.key)" :class="campTaxPillCls(campTaxSurface === surf.key)" class="px-3 py-1.5 rounded-lg text-xs border transition inline-flex items-center gap-1.5 cursor-pointer ${F}">
            <span x-text="surf.label"></span>
            <span class="px-1.5 py-0.2 rounded text-[10px] font-mono tabular-nums opacity-80" x-text="formatNumber(campTaxSurfaceCounts[surf.key] ?? 0)"></span>
          </button>
        </template>
      </div>
    </section>

    <div class="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
      <section aria-label="Category tree dominance" class="lg:col-span-4 ${CARD} overflow-hidden">
        <div class="px-4 py-3 border-b ${B} space-y-2.5">
          <div class="flex items-center justify-between gap-2">
            <div class="flex items-center gap-2 min-w-0">
              <i data-lucide="git-branch" class="w-4 h-4 text-slate-500 shrink-0" aria-hidden="true"></i>
              <h3 class="text-xs font-bold uppercase tracking-wider font-mono text-slate-900 dark:text-slate-100 truncate">Category Trees</h3>
              <span class="text-[10px] font-mono tabular-nums px-1.5 py-0.2 rounded bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400" x-text="campTaxBranchCount()"></span>
            </div>
            <button type="button" x-show="campTaxTreeFilter" @click="campTaxClearTreeFilter()" class="text-[11px] font-semibold text-slate-700 dark:text-slate-300 underline cursor-pointer ${F}">Clear</button>
          </div>
          <div role="tablist" aria-label="Category tree view" class="grid grid-cols-2 p-0.5 rounded-lg bg-slate-100 dark:bg-slate-950 border ${B} text-[11px]">
            <button type="button" role="tab" :aria-selected="campTaxTreeMode === 'hierarchy' ? 'true' : 'false'" @click="campTaxTreeMode = 'hierarchy'" :class="campTaxSegBtnCls(campTaxTreeMode === 'hierarchy')" class="px-2 py-1 rounded-md cursor-pointer ${F}">Hierarchy</button>
            <button type="button" role="tab" :aria-selected="campTaxTreeMode === 'niches' ? 'true' : 'false'" @click="campTaxTreeMode = 'niches'" :class="campTaxSegBtnCls(campTaxTreeMode === 'niches')" class="px-2 py-1 rounded-md cursor-pointer ${F}">Top Niches</button>
          </div>
        </div>
        <div x-show="campTaxLoading" class="p-3.5 space-y-2 animate-pulse"><template x-for="i in 5" :key="i"><div class="h-10 rounded-lg bg-slate-100 dark:bg-slate-800"></div></template></div>
        <div x-show="!campTaxLoading" class="max-h-[560px] overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800/80">
          <template x-if="campTaxTreeMode === 'hierarchy'">
            <div class="divide-y divide-slate-100 dark:divide-slate-800/70">
              <template x-for="node in campTaxFlatTreeNodes()" :key="node.path">
                <div :class="campTaxTreeRowCls(node.path)" class="flex items-center gap-1 pr-2 transition-colors" :style="{ paddingLeft: (node.depth * 14 + 8) + 'px' }">
                  <template x-if="node.has_children">
                    <button type="button" @click.stop="campTaxToggleBranch(node.path)" :aria-expanded="node.is_expanded ? 'true' : 'false'" :aria-label="(node.is_expanded ? 'Collapse ' : 'Expand ') + node.name" class="w-5 h-5 rounded inline-flex items-center justify-center shrink-0 opacity-75 hover:opacity-100 cursor-pointer ${F}"><i data-lucide="chevron-right" class="w-3.5 h-3.5 transition-transform" :class="node.is_expanded ? 'rotate-90' : ''" aria-hidden="true"></i></button>
                  </template>
                  <template x-if="!node.has_children"><span class="w-5 h-5 inline-flex items-center justify-center shrink-0 opacity-40" aria-hidden="true">&middot;</span></template>
                  <button type="button" @click="campTaxSelectTree(node.path)" :aria-pressed="campTaxTreeFilter === node.path ? 'true' : 'false'" :title="node.path" class="flex-1 min-w-0 py-2 text-left cursor-pointer ${F}">
                    <div class="flex items-center justify-between gap-2">
                      <span class="text-xs font-semibold truncate" x-text="node.name"></span>
                      <span class="text-[10px] font-mono tabular-nums font-semibold shrink-0" :class="campTaxTreeVelCls(node.velocity_sum, campTaxTreeFilter === node.path)" x-text="formatSharedMatrixVelocity(node.velocity_sum)"></span>
                    </div>
                    <div class="text-[10px] font-mono tabular-nums opacity-75" x-text="formatNumber(node.annotation_count) + ' terms · ' + formatNumber(node.pin_count) + ' pins'"></div>
                  </button>
                  <button type="button" @click.stop="campTaxInspectBranchPins(node.path)" :aria-label="'Inspect pins in ' + node.name" title="Branch Pins" class="${IBTN}"><i data-lucide="layout-grid" class="w-3 h-3" aria-hidden="true"></i></button>
                </div>
              </template>
              <div x-show="campTaxFlatTreeNodes().length === 0" class="p-8 text-center text-xs text-slate-500 dark:text-slate-400">No mapped category trees for this surface yet.</div>
            </div>
          </template>
          <template x-if="campTaxTreeMode === 'niches'">
            <div class="divide-y divide-slate-100 dark:divide-slate-800/70">
              <template x-for="tr in campTaxTopNiches()" :key="tr.path">
                <div :class="campTaxTreeRowCls(tr.path)" class="flex items-start gap-1.5 px-3 py-2.5 transition-colors">
                  <button type="button" @click="campTaxSelectTree(tr.path)" :aria-pressed="campTaxTreeFilter === tr.path ? 'true' : 'false'" :title="tr.path" class="flex-1 min-w-0 text-left flex flex-col gap-1 cursor-pointer ${F}">
                    <div class="flex items-center justify-between gap-2">
                      <span class="text-xs font-semibold truncate" x-text="tr.name"></span>
                      <span class="text-[10px] font-mono tabular-nums font-semibold shrink-0" :class="campTaxTreeVelCls(tr.velocity_sum, campTaxTreeFilter === tr.path)" x-text="formatSharedMatrixVelocity(tr.velocity_sum)"></span>
                    </div>
                    <div class="text-[10px] truncate opacity-70" x-text="taxBranchLabel(tr.path)"></div>
                    <div class="flex items-center justify-between gap-2 text-[10px] font-mono tabular-nums opacity-80">
                      <span x-text="formatNumber(tr.annotation_count) + ' terms · ' + formatNumber(tr.pin_count) + ' pins'"></span>
                      <template x-if="(tr.max_search_volume || 0) > 0"><span x-text="'Peak ' + formatNumber(tr.max_search_volume)"></span></template>
                    </div>
                    <div class="h-1 rounded-full overflow-hidden mt-0.5" :class="campTaxBarTrackCls(tr.path)"><div class="h-full rounded-full" :class="campTaxBarFillCls(tr.path)" :style="{ width: (tr.share_pct || 10) + '%' }"></div></div>
                  </button>
                  <button type="button" @click.stop="campTaxInspectBranchPins(tr.path)" :aria-label="'Inspect pins in ' + tr.name" title="Branch Pins" class="${IBTN} mt-0.5"><i data-lucide="layout-grid" class="w-3 h-3" aria-hidden="true"></i></button>
                </div>
              </template>
              <div x-show="campTaxTopNiches().length === 0" class="p-8 text-center text-xs text-slate-500 dark:text-slate-400">No ranked niche branches for this surface yet.</div>
            </div>
          </template>
          <template x-if="campTaxStandaloneBucket()">
            <div class="bg-slate-50/70 dark:bg-slate-950/60">
              <button type="button" @click="campTaxStandaloneOpen = !campTaxStandaloneOpen" :aria-expanded="campTaxStandaloneOpen ? 'true' : 'false'" class="w-full px-3.5 py-2 flex items-center justify-between gap-2 text-[10px] font-mono uppercase tracking-wider text-slate-600 dark:text-slate-400 cursor-pointer ${F}">
                <span class="inline-flex items-center gap-1.5"><i data-lucide="chevron-right" class="w-3 h-3 transition-transform" :class="campTaxStandaloneOpen ? 'rotate-90' : ''" aria-hidden="true"></i><span>Standalone Interests</span></span>
                <span class="px-1.5 py-0.2 rounded bg-slate-200/80 dark:bg-slate-800 tabular-nums" x-text="formatNumber(campTaxStandaloneBucket().annotation_count)"></span>
              </button>
              <div x-show="campTaxStandaloneOpen" :class="campTaxTreeRowCls(STANDALONE_TREE_KEY)" class="flex items-center gap-1.5 px-3.5 py-2 border-t ${B}">
                <button type="button" @click="campTaxSelectTree(STANDALONE_TREE_KEY)" :aria-pressed="campTaxTreeFilter === STANDALONE_TREE_KEY ? 'true' : 'false'" class="flex-1 min-w-0 text-left cursor-pointer ${F}">
                  <div class="flex items-center justify-between gap-2">
                    <span class="text-xs font-semibold truncate">Unparented Mapped Interests</span>
                    <span class="text-[10px] font-mono tabular-nums font-semibold shrink-0" :class="campTaxTreeVelCls(campTaxStandaloneBucket().velocity_sum, campTaxTreeFilter === STANDALONE_TREE_KEY)" x-text="formatSharedMatrixVelocity(campTaxStandaloneBucket().velocity_sum)"></span>
                  </div>
                  <div class="text-[10px] font-mono tabular-nums opacity-75" x-text="formatNumber(campTaxStandaloneBucket().annotation_count) + ' terms · ' + formatNumber(campTaxStandaloneBucket().pin_count) + ' pins'"></div>
                </button>
                <button type="button" @click.stop="campTaxInspectBranchPins(STANDALONE_TREE_KEY)" aria-label="Inspect Standalone Interests pins" title="Branch Pins" class="${IBTN}"><i data-lucide="layout-grid" class="w-3 h-3" aria-hidden="true"></i></button>
              </div>
            </div>
          </template>
        </div>
      </section>

      <section aria-label="Campaign taxonomy explorer" class="lg:col-span-8 ${CARD} overflow-hidden flex flex-col">
        <div class="p-3.5 bg-slate-50 dark:bg-slate-950 border-b ${B} flex items-center justify-between flex-wrap gap-2">
          <div class="flex items-center gap-2 flex-wrap">
            <div role="tablist" aria-label="Explorer view" class="inline-flex p-0.5 rounded-lg bg-slate-200/70 dark:bg-slate-900 border ${B} text-xs">
              <button type="button" role="tab" :aria-selected="campTaxViewMode === 'terms' ? 'true' : 'false'" @click="campTaxSetViewMode('terms')" :class="campTaxSegBtnCls(campTaxViewMode === 'terms')" class="px-2.5 py-1 rounded-md inline-flex items-center gap-1.5 cursor-pointer ${F}"><span>Matching Terms</span><span class="text-[10px] font-mono tabular-nums opacity-80" x-text="formatNumber(campTaxExplorerTotal)"></span></button>
              <button type="button" role="tab" :aria-selected="campTaxViewMode === 'pins' ? 'true' : 'false'" @click="campTaxSetViewMode('pins')" :class="campTaxSegBtnCls(campTaxViewMode === 'pins')" class="px-2.5 py-1 rounded-md inline-flex items-center gap-1.5 cursor-pointer ${F}"><span>Branch Pins</span><template x-if="campTaxBranchPinsTotal > 0"><span class="text-[10px] font-mono tabular-nums opacity-80" x-text="formatNumber(campTaxBranchPinsTotal)"></span></template></button>
            </div>
            <template x-if="campTaxTreeFilter">
              <span class="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-medium bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900"><span class="max-w-[200px] truncate" :title="taxBranchLabel(campTaxTreeFilter)" x-text="taxBranchLabel(campTaxTreeFilter)"></span><button type="button" @click="campTaxClearTreeFilter()" aria-label="Clear tree filter" class="inline-flex p-0.5 hover:opacity-80 cursor-pointer ${F}"><i data-lucide="x" class="w-3 h-3" aria-hidden="true"></i></button></span>
            </template>
          </div>
          <div x-show="campTaxViewMode === 'terms'" class="flex items-center gap-2 flex-wrap">
            <div class="relative">
              <input type="search" x-model="campTaxSearch" @input="campTaxOnSearchInput()" aria-label="Filter taxonomy annotations" placeholder="Filter annotations or terms..." class="w-48 pl-8 pr-3 py-1.5 ${INPUT} placeholder-slate-400 focus:outline-none focus:border-slate-400">
              <i data-lucide="search" class="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2 pointer-events-none" aria-hidden="true"></i>
            </div>
            <select x-model="campTaxSort" @change="campTaxOnSortChange()" aria-label="Sort taxonomy explorer" class="px-2.5 py-1.5 ${INPUT} cursor-pointer ${F}">
              <option value="velocity">Sort: 24h Velocity</option><option value="pin_count">Sort: Pin Frequency</option><option value="volume">Sort: Search Volume</option><option value="keyword_overlap">Sort: Keyword Overlap</option>
            </select>
          </div>
        </div>

        <div x-show="campTaxViewMode === 'terms' && campTaxSelectedTerms.length > 0" x-cloak class="px-4 py-2 bg-slate-100 dark:bg-slate-950 border-b ${B} flex items-center justify-between flex-wrap gap-2 text-xs">
          <span class="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100" x-text="campTaxSelectedTerms.length + ' selected'"></span>
          <div class="flex items-center gap-2">
            <button type="button" @click="campTaxTrackSelected()" :disabled="campTaxTracking" class="px-3 py-1 rounded-lg bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 disabled:opacity-50 font-semibold inline-flex items-center gap-1 cursor-pointer ${F}"><i data-lucide="plus" class="w-3.5 h-3.5" aria-hidden="true"></i><span x-text="campTaxTracking ? 'Tracking...' : 'Track Keywords'"></span></button>
            <button type="button" @click="campTaxCopySelected()" class="px-2.5 py-1 ${INPUT} font-medium inline-flex items-center gap-1 cursor-pointer ${F}"><i data-lucide="copy" class="w-3 h-3" aria-hidden="true"></i><span>Copy</span></button>
            <button type="button" @click="campTaxClearSelection()" class="px-2 py-1 text-slate-600 dark:text-slate-400 cursor-pointer ${F}">Clear</button>
          </div>
        </div>

        <div x-show="campTaxViewMode === 'terms'" class="overflow-x-auto max-h-[540px] overflow-y-auto">
          <table class="w-full text-left border-collapse text-xs">
            <thead class="sticky top-0 z-10 bg-slate-50 dark:bg-slate-950 border-b ${B} text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              <tr>
                <th scope="col" class="px-3 py-2.5 w-8 text-center"><input type="checkbox" :checked="campTaxAllVisibleSelected()" @change="campTaxToggleSelectAll()" aria-label="Select all visible terms" class="rounded border-slate-300 dark:border-slate-700 cursor-pointer"></th>
                <th scope="col" class="px-3 py-2.5">Annotation / Term</th>
                <th scope="col" class="px-3 py-2.5 text-right whitespace-nowrap">Search Volume</th>
                <th scope="col" class="px-3 py-2.5 whitespace-nowrap">Category Tree</th>
                <th scope="col" class="px-3 py-2.5 text-right whitespace-nowrap">Pin Frequency</th>
                <th scope="col" class="px-3 py-2.5 text-right whitespace-nowrap">24h Velocity</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-slate-100 dark:divide-slate-800/80">
              <template x-for="row in campTaxExplorerRows" :key="row.key || row.slug">
                <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors">
                  <td class="px-3 py-2 text-center align-top"><input type="checkbox" :checked="campTaxIsSelected(row.label)" @change="campTaxToggleRow(row.label)" :aria-label="'Select ' + decodeText(row.label)" class="rounded border-slate-300 dark:border-slate-700 cursor-pointer"></td>
                  <td class="px-3 py-2 align-top">
                    <div class="flex items-center gap-1.5 flex-wrap">
                      <span class="font-semibold text-slate-900 dark:text-slate-100" x-text="decodeText(row.label)"></span>
                      <template x-if="row.is_tracked_keyword"><span class="px-1.5 py-0.2 rounded text-[9px] font-mono bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800">Tracked</span></template>
                      <template x-if="(row.keyword_overlap_count || 0) > 0"><span class="px-1.5 py-0.2 rounded text-[9px] font-mono tabular-nums bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400" x-text="row.keyword_overlap_count + ' kw'"></span></template>
                    </div>
                  </td>
                  <td class="px-3 py-2 text-right align-top whitespace-nowrap font-mono tabular-nums"><span :class="campTaxVolCls(row)" x-text="formatSharedMatrixVolume(row.search_volume, row.taxonomy_status)"></span></td>
                  <td class="px-3 py-2 align-top max-w-[240px]">
                    <template x-if="taxBreadcrumbSegments(row).length > 0">
                      <div class="flex items-center flex-wrap gap-1">
                        <template x-for="(seg, sIdx) in taxBreadcrumbSegments(row)" :key="(row.key || row.slug) + '-s-' + sIdx">
                          <span class="inline-flex items-center gap-1">
                            <template x-if="sIdx > 0"><span class="text-[10px] text-slate-400" aria-hidden="true">&rsaquo;</span></template>
                            <button type="button" @click="campTaxSelectTree(seg.branch_path)" :title="'Filter by ' + seg.branch_path" :class="campTaxCrumbCls(seg.branch_path)" class="px-1.5 py-0.5 rounded text-[10px] font-medium border cursor-pointer ${F}" x-text="seg.name"></button>
                          </span>
                        </template>
                      </div>
                    </template>
                    <template x-if="taxBreadcrumbSegments(row).length === 0 && taxIsStandaloneRow(row)">
                      <div class="inline-flex items-center gap-1">
                        <button type="button" @click="campTaxSelectTree(STANDALONE_TREE_KEY)" :class="campTaxCrumbCls(STANDALONE_TREE_KEY)" class="px-2 py-0.5 rounded text-[10px] font-medium border cursor-pointer ${F}">Standalone</button>
                        <template x-if="taxStandaloneUrl(row)"><a :href="taxStandaloneUrl(row)" target="_blank" rel="noopener noreferrer" aria-label="Open Pinterest Ideas page" class="inline-flex items-center justify-center w-5 h-5 rounded text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 ${F}"><i data-lucide="external-link" class="w-3 h-3" aria-hidden="true"></i></a></template>
                      </div>
                    </template>
                    <template x-if="taxBreadcrumbSegments(row).length === 0 && !taxIsStandaloneRow(row)"><span class="text-[11px] font-mono text-slate-400">&mdash;</span></template>
                  </td>
                  <td class="px-3 py-2 text-right align-top whitespace-nowrap font-mono tabular-nums">
                    <div class="font-semibold text-slate-900 dark:text-slate-100" x-text="formatNumber(row.pin_count || 0)"></div>
                    <template x-if="row.avg_saves != null"><div class="text-[10px] text-slate-500 dark:text-slate-400" x-text="formatNumber(row.avg_saves) + ' avg'"></div></template>
                  </td>
                  <td class="px-3 py-2 text-right align-top whitespace-nowrap font-mono tabular-nums"><span class="inline-flex px-2 py-0.5 rounded text-[11px] font-semibold" :class="campTaxVelCls(row.daily_save_velocity ?? row.velocity_sum ?? row.velocity_avg)" x-text="formatSharedMatrixVelocity(row.daily_save_velocity ?? row.velocity_sum ?? row.velocity_avg)"></span></td>
                </tr>
              </template>
              <tr x-show="campTaxLoading"><td colspan="6" class="p-8 text-center text-slate-500 dark:text-slate-400">Loading campaign taxonomy...</td></tr>
              <tr x-show="!campTaxLoading && campTaxExplorerRows.length === 0"><td colspan="6" class="p-8 text-center text-slate-500 dark:text-slate-400">No annotations or terms match the active surface and filter.</td></tr>
            </tbody>
          </table>
        </div>

        <div x-show="campTaxViewMode === 'pins'" class="p-4 max-h-[540px] overflow-y-auto">
          <div x-show="!campTaxTreeFilter" class="py-12 text-center text-xs text-slate-500 dark:text-slate-400">Select a category branch or Standalone Interests on the left to inspect deduplicated branch pins.</div>
          <div x-show="campTaxTreeFilter && campTaxBranchPinsLoading" class="grid grid-cols-1 sm:grid-cols-2 gap-3 animate-pulse"><template x-for="i in 4" :key="i"><div class="h-28 rounded-xl bg-slate-100 dark:bg-slate-800"></div></template></div>
          <div x-show="campTaxTreeFilter && !campTaxBranchPinsLoading && campTaxBranchPins.length > 0" class="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <template x-for="(pin, pIdx) in campTaxBranchPins" :key="(pin.pin_id || 'bp') + '-' + pIdx">
              <article class="p-2.5 rounded-xl bg-slate-50 dark:bg-slate-950 border ${B} flex flex-col justify-between gap-2">
                <div class="flex items-start gap-2.5">
                  <a :href="campTaxBranchPinHref(pin)" :target="sharedMatrixPinTarget(pin)" :rel="sharedMatrixPinRel(pin)" :aria-label="decodeText(pin.title || ('Pin ' + (pin.pin_id || '')))" class="w-12 h-16 rounded-lg overflow-hidden border ${B} bg-slate-100 dark:bg-slate-800 shrink-0 block">
                    <template x-if="sharedMatrixPinThumbUrl(pin)"><img :src="sharedMatrixPinThumbUrl(pin)" alt="" class="w-full h-full object-cover" loading="lazy" onerror="window.handlePinImgError&&window.handlePinImgError(this)"></template>
                    <template x-if="!sharedMatrixPinThumbUrl(pin)"><div class="w-full h-full flex items-center justify-center"><i data-lucide="image" class="w-4 h-4 text-slate-400" aria-hidden="true"></i></div></template>
                  </a>
                  <div class="min-w-0 flex-1 space-y-1">
                    <a :href="campTaxBranchPinHref(pin)" :target="sharedMatrixPinTarget(pin)" :rel="sharedMatrixPinRel(pin)" class="text-xs font-semibold text-slate-900 dark:text-slate-100 hover:underline line-clamp-2 leading-snug" x-text="decodeText(pin.title || ('Pin #' + (pin.pin_id || '')))"></a>
                    <div class="flex items-center gap-1.5 flex-wrap font-mono tabular-nums text-[10px]">
                      <span class="px-1.5 py-0.2 rounded font-semibold" :class="campTaxVelCls(pin.daily_save_velocity)" x-text="formatSharedMatrixVelocity(pin.daily_save_velocity)"></span>
                      <span class="text-slate-500 dark:text-slate-400" x-text="formatNumber(pin.save_count) + ' saves'"></span>
                    </div>
                    <template x-if="Array.isArray(pin.matching_tags) && pin.matching_tags.length > 0">
                      <div class="flex items-center gap-1 flex-wrap"><template x-for="(mt, mtIdx) in pin.matching_tags.slice(0, 3)" :key="(pin.pin_id || pIdx) + '-mt-' + mtIdx"><span class="px-1.5 py-0.2 rounded text-[9px] bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 border ${B} truncate max-w-[110px]" x-text="decodeText(mt)"></span></template></div>
                    </template>
                  </div>
                </div>
                <div class="pt-1.5 border-t ${B} flex items-center justify-between gap-2 text-[10px] font-mono tabular-nums">
                  <span class="px-1.5 py-0.2 rounded bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 border ${B} truncate max-w-[120px]" x-text="sharedMatrixPinBadge(pin) || 'Cluster'"></span>
                  <a :href="campTaxBranchPinHref(pin)" :target="sharedMatrixPinTarget(pin)" :rel="sharedMatrixPinRel(pin)" class="inline-flex items-center gap-0.5 text-slate-700 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white font-semibold shrink-0 ${F}"><span x-text="sharedMatrixIsInternalPin(pin) ? 'Dossier' : 'Pinterest'"></span><i data-lucide="arrow-up-right" class="w-3 h-3" aria-hidden="true"></i></a>
                </div>
              </article>
            </template>
          </div>
          <div x-show="campTaxTreeFilter && !campTaxBranchPinsLoading && campTaxBranchPins.length === 0" class="py-10 text-center text-xs text-slate-500 dark:text-slate-400">No pins matched this branch on the active surface.</div>
        </div>

        <div x-show="campTaxViewMode === 'terms' && campTaxExplorerTotal > 0" class="flex items-center justify-between p-3 border-t ${B} bg-slate-50 dark:bg-slate-950 text-xs font-mono tabular-nums">
          <span class="text-slate-500 dark:text-slate-400" x-text="'Page ' + campTaxPage + ' / ' + campTaxTotalPages() + ' (' + formatNumber(campTaxExplorerTotal) + ' total)'"></span>
          <div class="flex items-center gap-1.5">
            <button type="button" :disabled="campTaxPage <= 1 || campTaxLoading" @click="campTaxSetPage(campTaxPage - 1)" class="px-2.5 py-1 ${INPUT} disabled:opacity-40 cursor-pointer ${F}">Prev</button>
            <button type="button" :disabled="campTaxPage >= campTaxTotalPages() || campTaxLoading" @click="campTaxSetPage(campTaxPage + 1)" class="px-2.5 py-1 ${INPUT} disabled:opacity-40 cursor-pointer ${F}">Next</button>
          </div>
        </div>
      </section>
    </div>

${renderVisualAnnotationsMatrixHtml({ id: 'campaign-taxonomy-visual-matrix' })}
  </div>`);
}
