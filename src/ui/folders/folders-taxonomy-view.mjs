/**
 * Campaign 6-Surface Taxonomy & Intelligence Studio View (/campaigns/:folderId/taxonomy)
 * Mounted inside Room 1 (`currentRoom === 'taxonomy'`), integrating the Shared Master-Detail
 * Visual Annotations & Intent Matrix (`src/ui/shared/visual-annotations-matrix-view.mjs`).
 */
import { renderVisualAnnotationsMatrixHtml } from '../shared/visual-annotations-matrix-view.mjs';

const F = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400';
const CARD = 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-xs';
const INPUT = 'rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-xs text-slate-900 dark:text-slate-100';

export function getFoldersTaxonomyViewHtml() {
  return `      <!-- CAMPAIGN 6-SURFACE TAXONOMY & INTELLIGENCE STUDIO (/campaigns/:folderId/taxonomy) -->
      <div x-show="currentRoom === 'taxonomy'" class="space-y-6" x-cloak>
        <section class="${CARD} p-5 space-y-4">
          <div class="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div class="min-w-0">
              <div class="flex items-center gap-2 flex-wrap">
                <h2 class="text-base font-bold text-slate-900 dark:text-slate-100 tracking-tight">Taxonomy &amp; Intelligence</h2>
                <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-mono tabular-nums bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 border border-slate-200 dark:border-slate-700">
                  <i data-lucide="clock" class="w-3 h-3 shrink-0" aria-hidden="true"></i>
                  <span x-text="campTaxFormatUpdated()"></span>
                </span>
                <span class="px-2 py-0.5 rounded-md text-[10px] font-mono tabular-nums font-semibold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700"
                      x-text="formatNumber(campTaxTelemetry.mapped_count || 0) + ' / ' + formatNumber(campTaxTelemetry.total_unique_slugs || 0) + ' mapped'"></span>
                <template x-if="(campTaxTelemetry.pending_count || 0) > 0 || (campTaxTelemetry.stale_count || 0) > 0">
                  <span class="px-2 py-0.5 rounded-md text-[10px] font-mono tabular-nums bg-slate-50 dark:bg-slate-950 text-slate-600 dark:text-slate-400 border border-slate-200 dark:border-slate-800"
                        x-text="formatNumber(campTaxTelemetry.pending_count || 0) + ' pending · ' + formatNumber(campTaxTelemetry.stale_count || 0) + ' stale'"></span>
                </template>
              </div>
              <p class="text-xs text-slate-500 dark:text-slate-400 mt-1">Explore search volume, Pinterest category trees, and co-occurring visual annotations across all six campaign surfaces.</p>
            </div>
            <div class="flex items-center gap-2 flex-wrap shrink-0">
              <label for="camp-tax-cadence" class="text-[10px] font-mono uppercase text-slate-500 dark:text-slate-400">Cadence</label>
              <select id="camp-tax-cadence" :value="campTaxCadenceMode" @change="campTaxSaveCadence($event.target.value)" :disabled="campTaxSavingCadence"
                      aria-label="Per-campaign taxonomy refresh cadence" class="px-2.5 py-1.5 ${INPUT} font-mono cursor-pointer disabled:opacity-50 ${F}">
                <option value="" x-text="'Inherit (' + formatTaxonomyRefreshLabel(workspaceSettingsDefaults.default_taxonomy_refresh_days) + ')'"></option>
                <option value="0">Manual (0d)</option>
                <option value="7">7d</option>
                <option value="14">14d</option>
                <option value="30">30d</option>
              </select>
              <button type="button" @click="campTaxTriggerSync(false)" :disabled="campTaxSyncing"
                      class="px-3.5 py-1.5 rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white disabled:opacity-50 text-xs font-semibold transition inline-flex items-center gap-1.5 cursor-pointer ${F}">
                <i data-lucide="refresh-cw" class="w-3.5 h-3.5" :class="campTaxSyncing ? 'animate-spin' : ''" aria-hidden="true"></i>
                <span x-text="campTaxSyncing ? 'Syncing...' : 'Sync Taxonomy'"></span>
              </button>
            </div>
          </div>

          <div role="tablist" aria-label="Campaign taxonomy surfaces" class="flex items-center gap-1.5 flex-wrap pt-3 border-t border-slate-200 dark:border-slate-800">
            <template x-for="surf in campTaxSurfaces" :key="surf.key">
              <button type="button" role="tab" :aria-selected="campTaxSurface === surf.key ? 'true' : 'false'"
                      @click="campTaxSetSurface(surf.key)" :class="campTaxPillCls(campTaxSurface === surf.key)"
                      class="px-3 py-1.5 rounded-lg text-xs border transition inline-flex items-center gap-1.5 cursor-pointer ${F}">
                <span x-text="surf.label"></span>
                <span class="px-1.5 py-0.2 rounded text-[10px] font-mono tabular-nums opacity-80" x-text="formatNumber(campTaxSurfaceCounts[surf.key] ?? 0)"></span>
              </button>
            </template>
          </div>
        </section>

        <!-- Category Tree Dominance Counter (1/3 = 4 cols) + Explorer Table (2/3 = 8 cols) -->
        <div class="grid grid-cols-1 md:grid-cols-3 gap-5 items-start">
          <section aria-label="Category tree dominance" class="${CARD} overflow-hidden">
            <div class="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2">
              <div class="flex items-center gap-2 min-w-0">
                <i data-lucide="git-branch" class="w-4 h-4 text-slate-500 shrink-0" aria-hidden="true"></i>
                <h3 class="text-xs font-bold uppercase tracking-wider font-mono text-slate-900 dark:text-slate-100 truncate">Category Trees</h3>
                <span class="text-[10px] font-mono tabular-nums px-1.5 py-0.2 rounded bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400" x-text="campTaxCategoryTrees.length"></span>
              </div>
              <button type="button" x-show="campTaxTreeFilter" @click="campTaxClearTreeFilter()" class="text-[11px] font-semibold text-slate-700 dark:text-slate-300 underline cursor-pointer ${F}">Clear</button>
            </div>
            <div x-show="campTaxLoading" class="p-3.5 space-y-2 animate-pulse">
              <template x-for="i in 5" :key="i"><div class="h-11 rounded-lg bg-slate-100 dark:bg-slate-800"></div></template>
            </div>
            <div x-show="!campTaxLoading" class="divide-y divide-slate-100 dark:divide-slate-800/80 max-h-[540px] overflow-y-auto">
              <template x-for="tr in campTaxCategoryTrees" :key="tr.category_tree">
                <button type="button" @click="campTaxSelectTree(tr.category_tree)" :title="decodeText(tr.category_tree)"
                        :aria-pressed="campTaxTreeFilter === tr.category_tree ? 'true' : 'false'"
                        :class="campTaxTreeRowCls(tr.category_tree)"
                        class="w-full text-left px-3.5 py-2.5 transition-colors cursor-pointer flex flex-col gap-1 ${F}">
                  <div class="flex items-center justify-between gap-2">
                    <span class="text-xs font-semibold truncate" x-text="decodeText(tr.leaf_name || sharedMatrixTreeLeaf(tr.category_tree))"></span>
                    <span class="text-[10px] font-mono tabular-nums font-semibold shrink-0"
                          :class="campTaxTreeFilter === tr.category_tree ? 'opacity-80' : (Number(tr.velocity_sum || 0) > 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400')"
                          x-text="formatSharedMatrixVelocity(tr.velocity_sum)"></span>
                  </div>
                  <div class="text-[10px] truncate opacity-70" x-text="decodeText(tr.category_tree)"></div>
                  <div class="flex items-center justify-between gap-2 text-[10px] font-mono tabular-nums opacity-80">
                    <span x-text="formatNumber(tr.annotation_count || 0) + ' terms · ' + formatNumber(tr.pin_count || 0) + ' pins'"></span>
                    <template x-if="(tr.max_search_volume || 0) > 0"><span x-text="'Peak ' + formatNumber(tr.max_search_volume)"></span></template>
                  </div>
                </button>
              </template>
              <div x-show="campTaxCategoryTrees.length === 0" class="p-8 text-center text-xs text-slate-500 dark:text-slate-400">No mapped category trees for this surface yet.</div>
            </div>
          </section>

          <section aria-label="Campaign taxonomy explorer" class="md:col-span-2 ${CARD} overflow-hidden flex flex-col">
            <div class="p-3.5 bg-slate-50 dark:bg-slate-950 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between flex-wrap gap-2">
              <div class="flex items-center gap-2 flex-wrap">
                <div class="relative">
                  <input type="search" x-model="campTaxSearch" @input="campTaxOnSearchInput()" aria-label="Filter taxonomy annotations" placeholder="Filter annotations or terms..."
                         class="w-56 pl-8 pr-3 py-1.5 ${INPUT} placeholder-slate-400 focus:outline-none focus:border-slate-400">
                  <i data-lucide="search" class="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2 pointer-events-none" aria-hidden="true"></i>
                </div>
                <select x-model="campTaxSort" @change="campTaxOnSortChange()" aria-label="Sort taxonomy explorer" class="px-2.5 py-1.5 ${INPUT} cursor-pointer ${F}">
                  <option value="velocity">Sort: 24h Velocity</option>
                  <option value="pin_count">Sort: Pin Frequency</option>
                  <option value="volume">Sort: Search Volume</option>
                  <option value="keyword_overlap">Sort: Keyword Overlap</option>
                </select>
                <template x-if="campTaxTreeFilter">
                  <span class="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-medium bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900">
                    <span class="max-w-[160px] truncate" :title="campTaxTreeFilter" x-text="sharedMatrixTreeLeaf(campTaxTreeFilter)"></span>
                    <button type="button" @click="campTaxClearTreeFilter()" aria-label="Clear tree filter" class="inline-flex p-0.5 hover:opacity-80 cursor-pointer"><i data-lucide="x" class="w-3 h-3" aria-hidden="true"></i></button>
                  </span>
                </template>
              </div>
              <span class="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400" x-text="formatNumber(campTaxExplorerTotal) + ' terms'"></span>
            </div>

            <div x-show="campTaxSelectedTerms.length > 0" x-cloak class="px-4 py-2 bg-slate-100 dark:bg-slate-950 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between flex-wrap gap-2 text-xs">
              <span class="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100" x-text="campTaxSelectedTerms.length + ' selected'"></span>
              <div class="flex items-center gap-2">
                <button type="button" @click="campTaxTrackSelected()" :disabled="campTaxTracking"
                        class="px-3 py-1 rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white disabled:opacity-50 font-semibold inline-flex items-center gap-1 cursor-pointer ${F}">
                  <i data-lucide="plus" class="w-3.5 h-3.5" aria-hidden="true"></i>
                  <span x-text="campTaxTracking ? 'Tracking...' : 'Track Keywords'"></span>
                </button>
                <button type="button" @click="campTaxCopySelected()" class="px-2.5 py-1 ${INPUT} hover:bg-slate-50 dark:hover:bg-slate-800 font-medium inline-flex items-center gap-1 cursor-pointer ${F}">
                  <i data-lucide="copy" class="w-3 h-3" aria-hidden="true"></i><span>Copy</span>
                </button>
                <button type="button" @click="campTaxClearSelection()" class="px-2 py-1 text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer">Clear</button>
              </div>
            </div>

            <div class="overflow-x-auto max-h-[540px] overflow-y-auto">
              <table class="w-full text-left border-collapse text-xs">
                <thead class="sticky top-0 z-10 bg-slate-50 dark:bg-slate-950 border-b border-slate-200 dark:border-slate-800 text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  <tr>
                    <th scope="col" class="px-3 py-2.5 w-8 text-center">
                      <input type="checkbox" :checked="campTaxAllVisibleSelected()" @change="campTaxToggleSelectAll()" aria-label="Select all visible terms" class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-400 cursor-pointer">
                    </th>
                    <th scope="col" class="px-3 py-2.5">Annotation / Term</th>
                    <th scope="col" class="px-3 py-2.5 text-right whitespace-nowrap">Search Volume</th>
                    <th scope="col" class="px-3 py-2.5 whitespace-nowrap">Category Tree</th>
                    <th scope="col" class="px-3 py-2.5 text-right whitespace-nowrap">Pin Frequency</th>
                    <th scope="col" class="px-3 py-2.5 text-right whitespace-nowrap">24h Velocity</th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-slate-100 dark:divide-slate-800/80">
                  <template x-for="row in campTaxExplorerRows" :key="row.slug || row.label">
                    <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors">
                      <td class="px-3 py-2 text-center align-top">
                        <input type="checkbox" :checked="campTaxIsSelected(row.label)" @change="campTaxToggleRow(row.label)" :aria-label="'Select ' + decodeText(row.label)" class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-400 cursor-pointer">
                      </td>
                      <td class="px-3 py-2 align-top">
                        <div class="flex items-center gap-1.5 flex-wrap">
                          <span class="font-semibold text-slate-900 dark:text-slate-100" x-text="decodeText(row.label)"></span>
                          <template x-if="row.is_tracked_keyword"><span class="px-1.5 py-0.2 rounded text-[9px] font-mono bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800">Tracked</span></template>
                          <template x-if="(row.keyword_overlap_count || 0) > 0"><span class="px-1.5 py-0.2 rounded text-[9px] font-mono tabular-nums bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400" x-text="row.keyword_overlap_count + ' kw'"></span></template>
                        </div>
                      </td>
                      <td class="px-3 py-2 text-right align-top whitespace-nowrap font-mono tabular-nums">
                        <span :class="sharedMatrixVolumeIsMapped(row.search_volume, row.taxonomy_status) ? 'font-semibold text-slate-900 dark:text-slate-100' : 'px-1.5 py-0.2 rounded text-[10px] font-sans bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400'"
                              x-text="formatSharedMatrixVolume(row.search_volume, row.taxonomy_status)"></span>
                      </td>
                      <td class="px-3 py-2 align-top max-w-[160px]">
                        <template x-if="row.category_tree">
                          <button type="button" @click="campTaxSelectTree(row.category_tree)" :title="decodeText(row.category_tree)"
                                  class="inline-flex max-w-full px-2 py-0.5 rounded-md text-[10px] font-medium border truncate cursor-pointer bg-slate-50 dark:bg-slate-950 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800 hover:border-slate-400"
                                  x-text="sharedMatrixTreeLeaf(row.category_tree)"></button>
                        </template>
                        <template x-if="!row.category_tree"><span class="text-[11px] font-mono text-slate-400 dark:text-slate-500">&mdash;</span></template>
                      </td>
                      <td class="px-3 py-2 text-right align-top whitespace-nowrap font-mono tabular-nums">
                        <div class="font-semibold text-slate-900 dark:text-slate-100" x-text="formatNumber(row.pin_count || 0)"></div>
                        <template x-if="row.avg_saves != null"><div class="text-[10px] text-slate-500 dark:text-slate-400" x-text="formatNumber(row.avg_saves) + ' avg'"></div></template>
                      </td>
                      <td class="px-3 py-2 text-right align-top whitespace-nowrap font-mono tabular-nums">
                        <span class="inline-flex px-2 py-0.5 rounded text-[11px] font-semibold" :class="campTaxVelCls(row.velocity_sum ?? row.velocity_avg)" x-text="formatSharedMatrixVelocity(row.velocity_sum ?? row.velocity_avg)"></span>
                      </td>
                    </tr>
                  </template>
                  <tr x-show="campTaxLoading"><td colspan="6" class="p-8 text-center text-slate-500 dark:text-slate-400">Loading campaign taxonomy...</td></tr>
                  <tr x-show="!campTaxLoading && campTaxExplorerRows.length === 0"><td colspan="6" class="p-8 text-center text-slate-500 dark:text-slate-400">No annotations or terms match the active surface and filter.</td></tr>
                </tbody>
              </table>
            </div>

            <div x-show="campTaxExplorerTotal > 0" class="flex items-center justify-between p-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-xs font-mono tabular-nums">
              <span class="text-slate-500 dark:text-slate-400" x-text="'Page ' + campTaxPage + ' / ' + campTaxTotalPages() + ' (' + formatNumber(campTaxExplorerTotal) + ' total)'"></span>
              <div class="flex items-center gap-1.5">
                <button type="button" :disabled="campTaxPage <= 1 || campTaxLoading" @click="campTaxSetPage(campTaxPage - 1)" class="px-2.5 py-1 ${INPUT} disabled:opacity-40 cursor-pointer hover:bg-slate-100 dark:hover:bg-slate-800 ${F}">Prev</button>
                <button type="button" :disabled="campTaxPage >= campTaxTotalPages() || campTaxLoading" @click="campTaxSetPage(campTaxPage + 1)" class="px-2.5 py-1 ${INPUT} disabled:opacity-40 cursor-pointer hover:bg-slate-100 dark:hover:bg-slate-800 ${F}">Next</button>
              </div>
            </div>
          </section>
        </div>

${renderVisualAnnotationsMatrixHtml({ id: 'campaign-taxonomy-visual-matrix' })}
      </div>`;
}
