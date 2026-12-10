/**
 * Campaign 6-Surface Taxonomy & Intelligence Studio View (/campaigns/:folderId/taxonomy) (< 285 LOC)
 * Full-width 12-col Progressive Horizontal Capsule Rail, Clickable Breadcrumb Bar, Non-Reactive Explorer,
 * Inline SVGs inside x-for (0 Lucide DOM scans), Pillar 4 Minimalist Branch Pins & Shared Visual Matrix.
 */
import { compactHtmlFragment } from '../shared-head.mjs';
import { renderVisualAnnotationsMatrixHtml } from '../shared/visual-annotations-matrix-view.mjs';

const F = 'kw-rf';
const B = 'kw-b';
const CARD = 'kw-s rounded-2xl shadow-xs';
const INPUT = 'rounded-lg kw-s kw-i text-xs';

const S0 = 'viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"';
const SVG_GRID = `<svg class="w-3 h-3 shrink-0" ${S0}><rect width="7" height="7" x="3" y="3" rx="1"/><rect width="7" height="7" x="14" y="3" rx="1"/><rect width="7" height="7" x="14" y="14" rx="1"/><rect width="7" height="7" x="3" y="14" rx="1"/></svg>`;
const SVG_PLUS = `<svg class="w-3.5 h-3.5 shrink-0" ${S0}><path d="M5 12h14M12 5v14"/></svg>`;
const SVG_COPY = `<svg class="w-3 h-3 shrink-0" ${S0}><rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>`;
const SVG_EXT = `<svg class="w-3 h-3 shrink-0" ${S0}><path d="M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg>`;
const SVG_IMG = `<svg class="w-4 h-4 text-slate-400" ${S0}><rect width="18" height="18" x="3" y="3" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21"/></svg>`;
const SVG_ARROW = `<svg class="w-3 h-3 shrink-0" ${S0}><path d="M7 7h10v10M7 17 17 7"/></svg>`;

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
          <p class="text-xs text-slate-500 dark:text-slate-400 mt-1">Explore search volume, Pinterest category branches, standalone interests, and deduplicated branch pins across all six campaign surfaces.</p>
        </div>
        <div class="flex items-center gap-2 flex-wrap shrink-0">
          <label for="camp-tax-cadence" class="text-[10px] font-mono uppercase text-slate-500 dark:text-slate-400">Cadence</label>
          <select id="camp-tax-cadence" :value="campTaxCadenceMode" @change="campTaxSaveCadence($event.target.value)" :disabled="campTaxSavingCadence" aria-label="Taxonomy refresh cadence" class="px-2.5 py-1.5 ${INPUT} font-mono cursor-pointer disabled:opacity-50 ${F}">
            <option value="" x-text="'Inherit (' + formatTaxonomyRefreshLabel(workspaceSettingsDefaults.default_taxonomy_refresh_days) + ')'"></option>
            <option value="0">Manual (0d)</option><option value="7">7d</option><option value="14">14d</option><option value="30">30d</option>
          </select>
          <button type="button" @click="campTaxTriggerSync(false)" :disabled="campTaxSyncing" class="px-3.5 py-1.5 rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 disabled:opacity-50 text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer ${F}">
            <i data-lucide="refresh-cw" class="w-3.5 h-3.5" :class="campTaxSyncing ? 'animate-spin' : ''" aria-hidden="true"></i>
            <span x-text="campTaxSyncing ? 'Syncing…' : 'Sync Taxonomy'"></span>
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

    <section id="campaign-taxonomy-explorer" aria-label="Campaign taxonomy explorer" class="${CARD} overflow-hidden flex flex-col">
      <div class="px-4 py-3 bg-slate-50 dark:bg-slate-950 border-b ${B} flex flex-col lg:flex-row lg:items-center justify-between gap-2.5">
        <div class="flex items-center gap-2 flex-wrap min-w-0">
          <nav aria-label="Category hierarchy breadcrumb" class="flex items-center gap-1 flex-wrap text-xs">
            <button type="button" @click="campTaxJumpToTree('')" :aria-current="!campTaxTreeFilter ? 'page' : null" :class="!campTaxTreeFilter ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800'" class="px-2 py-0.5 rounded-md transition cursor-pointer ${F}">All</button>
            <template x-for="crumb in campTaxBreadcrumbs" :key="crumb.path">
              <span class="inline-flex items-center gap-1">
                <span class="text-slate-400" aria-hidden="true">&rsaquo;</span>
                <button type="button" @click="campTaxJumpToTree(crumb.path)" :aria-current="crumb.isCurrent ? 'page' : null" :class="crumb.isCurrent ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold' : 'text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'" class="px-2 py-0.5 rounded-md transition max-w-[200px] truncate cursor-pointer ${F}" x-text="crumb.name"></button>
              </span>
            </template>
          </nav>
          <template x-if="campTaxActiveBranch">
            <span class="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-[10px] font-mono tabular-nums bg-white dark:bg-slate-900 border ${B} text-slate-600 dark:text-slate-300">
              <span x-text="formatNumber(campTaxActiveBranch.annotation_count || 0) + ' terms'"></span>
              <span aria-hidden="true">&middot;</span>
              <span x-text="formatNumber(campTaxActiveBranch.pin_count || 0) + ' pins'"></span>
              <template x-if="campTaxActiveBranch.velocity_sum !== null && campTaxActiveBranch.velocity_sum !== undefined && Number(campTaxActiveBranch.velocity_sum) > 0">
                <span class="font-semibold text-emerald-700 dark:text-emerald-400" x-text="formatSharedMatrixVelocity(campTaxActiveBranch.velocity_sum)"></span>
              </template>
            </span>
          </template>
          <button type="button" x-show="campTaxTreeFilter || campTaxStatusFilter !== 'all'" @click="campTaxClearTreeFilter()" class="text-[11px] font-semibold text-slate-700 dark:text-slate-300 underline cursor-pointer ${F}">Clear</button>
        </div>
        <div role="group" aria-label="Taxonomy status filter" class="flex items-center gap-1 flex-wrap shrink-0">
          <template x-for="opt in campTaxStatusOptions" :key="opt.key">
            <button type="button" @click="campTaxSetStatusFilter(opt.key)" :aria-pressed="campTaxStatusFilter === opt.key ? 'true' : 'false'" :class="campTaxPillCls(campTaxStatusFilter === opt.key)" class="px-2.5 py-1 rounded-lg text-[11px] border transition cursor-pointer ${F}" x-text="opt.label"></button>
          </template>
        </div>
      </div>

      <div class="px-4 py-3 border-b ${B} bg-white dark:bg-slate-900 space-y-2">
        <div class="flex items-center justify-between gap-2">
          <div class="flex items-center gap-1.5 text-[10px] font-mono uppercase tracking-wider text-slate-500 dark:text-slate-400">
            <i data-lucide="git-branch" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i>
            <span x-text="campTaxTreeFilter ? ('Sub-Niches in ' + (campTaxActiveBranch ? campTaxActiveBranch.name : taxBranchLabel(campTaxTreeFilter))) : 'Top Categories'"></span>
            <span class="px-1.5 py-0.2 rounded bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 tabular-nums" x-text="campTaxCapsules.length"></span>
          </div>
          <template x-if="campTaxTreeFilter && campTaxViewMode === 'terms' && campTaxBranchPinsBadgeCount() > 0">
            <button type="button" @click="campTaxInspectBranchPins(campTaxTreeFilter)" class="text-[11px] font-semibold text-slate-700 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white inline-flex items-center gap-1 cursor-pointer ${F}">
              ${SVG_GRID}
              <span x-text="'Inspect ' + formatNumber(campTaxBranchPinsBadgeCount()) + ' Branch Pins'"></span>
            </button>
          </template>
        </div>
        <div x-show="campTaxLoading" class="flex items-center gap-2 flex-wrap animate-pulse"><template x-for="i in 6" :key="i"><div class="h-8 w-36 rounded-full bg-slate-100 dark:bg-slate-800"></div></template></div>
        <div x-show="!campTaxLoading && campTaxCapsules.length > 0" class="flex items-center gap-2 flex-wrap">
          <template x-for="cap in campTaxCapsules" :key="cap.path">
            <button type="button" @click="campTaxClickCapsule(cap)" :aria-pressed="cap.is_needs_sync ? (campTaxStatusFilter === 'needs_sync' ? 'true' : 'false') : (campTaxTreeFilter === cap.path ? 'true' : 'false')" :title="cap.path" :class="campTaxCapsuleCls(cap)" class="px-3 py-1.5 rounded-full text-xs border transition inline-flex items-center gap-1.5 cursor-pointer ${F}">
              <span class="font-semibold truncate max-w-[200px]" x-text="cap.name"></span>
              <span class="text-[10px] font-mono tabular-nums opacity-75" x-text="campTaxCapsuleMetric(cap)"></span>
              <template x-if="cap.velocity_sum !== null && cap.velocity_sum !== undefined && Number(cap.velocity_sum) > 0">
                <span class="text-[10px] font-mono tabular-nums font-semibold text-emerald-700 dark:text-emerald-400" x-text="formatSharedMatrixVelocity(cap.velocity_sum)"></span>
              </template>
              <template x-if="(cap.child_count || 0) > 0">
                <span class="text-[10px] opacity-60" aria-hidden="true">&rsaquo;</span>
              </template>
            </button>
          </template>
        </div>
        <p x-show="!campTaxLoading && campTaxCapsules.length === 0 && campTaxTreeFilter" class="text-[11px] text-slate-500 dark:text-slate-400">Leaf branch &mdash; all matching terms and deduplicated branch pins are shown below.</p>
        <p x-show="!campTaxLoading && campTaxCapsules.length === 0 && !campTaxTreeFilter" class="text-[11px] text-slate-500 dark:text-slate-400">No mapped category branches for this surface yet. Run Sync Taxonomy to resolve Pinterest trees.</p>
      </div>

      <div class="px-4 py-2.5 bg-slate-50 dark:bg-slate-950 border-b ${B} flex items-center justify-between flex-wrap gap-2">
        <div role="tablist" aria-label="Explorer view" class="inline-flex p-0.5 rounded-lg bg-slate-200/70 dark:bg-slate-900 border ${B} text-xs">
          <button type="button" role="tab" :aria-selected="campTaxViewMode === 'terms' ? 'true' : 'false'" @click="campTaxSetViewMode('terms')" :class="campTaxSegBtnCls(campTaxViewMode === 'terms')" class="px-2.5 py-1 rounded-md inline-flex items-center gap-1.5 cursor-pointer ${F}"><span>Matching Terms</span><span class="text-[10px] font-mono tabular-nums opacity-80" x-text="formatNumber(campTaxExplorerTotal)"></span></button>
          <button type="button" role="tab" :aria-selected="campTaxViewMode === 'pins' ? 'true' : 'false'" @click="campTaxSetViewMode('pins')" :class="campTaxSegBtnCls(campTaxViewMode === 'pins')" class="px-2.5 py-1 rounded-md inline-flex items-center gap-1.5 cursor-pointer ${F}"><span>Branch Pins</span><template x-if="campTaxBranchPinsBadgeCount() > 0"><span class="text-[10px] font-mono tabular-nums opacity-80" x-text="formatNumber(campTaxBranchPinsBadgeCount())"></span></template></button>
        </div>
        <div x-show="campTaxViewMode === 'terms'" class="flex items-center gap-2 flex-wrap">
          <div class="relative">
            <input type="search" x-model="campTaxSearch" @input="campTaxOnSearchInput()" aria-label="Filter taxonomy annotations" placeholder="Filter annotations or terms…" class="w-56 pl-8 pr-3 py-1.5 ${INPUT} placeholder-slate-400 ${F}">
            <i data-lucide="search" class="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2 pointer-events-none" aria-hidden="true"></i>
          </div>
          <select x-model="campTaxSort" @change="campTaxOnSortChange()" aria-label="Sort taxonomy explorer" class="px-2.5 py-1.5 ${INPUT} cursor-pointer ${F}">
            <option value="velocity">Sort: 24h Velocity</option><option value="pin_count">Sort: Pin Frequency</option><option value="volume">Sort: Search Volume</option><option value="keyword_overlap">Sort: Keyword Overlap</option>
          </select>
        </div>
        <div x-show="campTaxViewMode === 'pins' && (campTaxTreeFilter || campTaxPatternFilter)" class="flex items-center gap-2 flex-wrap">
          <label for="camp-tax-pins-sort" class="text-[10px] font-mono uppercase text-slate-500 dark:text-slate-400">Sort</label>
          <select id="camp-tax-pins-sort" :value="campTaxBranchPinsSort" @change="campTaxSetBranchPinsSort($event.target.value)" aria-label="Sort branch pins" class="px-2.5 py-1.5 ${INPUT} cursor-pointer ${F}">
            <option value="velocity">24h Velocity</option><option value="saves">Total Saves</option><option value="age">Newest</option>
          </select>
        </div>
      </div>

      <template x-if="campTaxPatternFilter">
        <div class="px-4 py-2 kw-w border-b ${B} flex items-center justify-between flex-wrap gap-2 text-xs">
          <div class="flex items-center gap-2 flex-wrap min-w-0">
            <span class="px-2 py-0.5 rounded kw-pri text-[10px] kw-n uppercase font-semibold shrink-0" x-text="campTaxPatternBadge()"></span>
            <span class="font-semibold kw-i break-words" x-text="campTaxPatternFilter.label"></span>
            <span class="text-[11px] kw-n kw-m" x-text="'(' + formatNumber(campTaxBranchPinsTotal) + ' pins)'"></span>
          </div>
          <button type="button" @click="campTaxClearPatternFilter()" class="px-2.5 py-1 ${INPUT} font-medium shrink-0 ${F}">Clear Filter</button>
        </div>
      </template>

      <div x-show="campTaxViewMode === 'terms' && campTaxSelectedTerms.length > 0" x-cloak class="px-4 py-2 bg-slate-100 dark:bg-slate-950 border-b ${B} flex items-center justify-between flex-wrap gap-2 text-xs">
        <span class="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100" x-text="campTaxSelectedTerms.length + ' selected'"></span>
        <div class="flex items-center gap-2">
          <button type="button" @click="campTaxTrackSelected()" :disabled="campTaxTracking" class="px-3 py-1 rounded-lg bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 disabled:opacity-50 font-semibold inline-flex items-center gap-1 cursor-pointer ${F}">${SVG_PLUS}<span x-text="campTaxTracking ? 'Tracking…' : 'Track Keywords'"></span></button>
          <button type="button" @click="campTaxCopySelected()" class="px-2.5 py-1 ${INPUT} font-medium inline-flex items-center gap-1 cursor-pointer ${F}">${SVG_COPY}<span>Copy</span></button>
          <button type="button" @click="campTaxClearSelection()" class="px-2 py-1 text-slate-600 dark:text-slate-400 cursor-pointer ${F}">Clear</button>
        </div>
      </div>

      <div x-show="campTaxViewMode === 'terms'" class="overflow-x-auto max-h-[560px] overflow-y-auto">
        <table class="w-full text-left border-collapse text-xs">
          <thead class="sticky top-0 z-10 bg-slate-50 dark:bg-slate-950 border-b ${B} text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
            <tr>
              <th scope="col" class="px-3 py-2.5 w-8 text-center"><input type="checkbox" :checked="campTaxAllVisibleSelected()" @change="campTaxToggleSelectAll()" aria-label="Select all visible terms" class="rounded border-slate-300 dark:border-slate-700 cursor-pointer ${F}"></th>
              <th scope="col" class="px-3 py-2.5">Annotation / Term</th>
              <th scope="col" class="px-3 py-2.5 text-right whitespace-nowrap">Search Volume</th>
              <th scope="col" class="px-3 py-2.5 whitespace-nowrap">Category Tree</th>
              <th scope="col" class="px-3 py-2.5 text-right whitespace-nowrap">Pin Frequency</th>
              <th scope="col" class="px-3 py-2.5 text-right whitespace-nowrap">24h Velocity</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-100 dark:divide-slate-800/80">
            <template x-for="(row, rIdx) in campTaxExplorerRows" :key="rIdx">
              <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors">
                <td class="px-3 py-2 text-center align-top"><input type="checkbox" :checked="campTaxIsSelected(campTaxRowTrackTerm(row))" @change="campTaxToggleRow(campTaxRowTrackTerm(row))" :aria-label="'Select ' + row._labelDecoded" class="rounded border-slate-300 dark:border-slate-700 cursor-pointer"></td>
                <td class="px-3 py-2 align-top">
                  <div class="flex items-center gap-1.5 flex-wrap">
                    <span class="font-semibold text-slate-900 dark:text-slate-100" x-text="row._labelDecoded"></span>
                    <span x-show="row._modifierChip" class="px-1.5 py-0.2 rounded text-[9px] font-medium bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700" x-text="row._modifierChip"></span>
                    <span x-show="row.is_tracked_keyword" class="px-1.5 py-0.2 rounded text-[9px] font-mono bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800">Tracked</span>
                    <span x-show="(row.keyword_overlap_count || 0) > 0" class="px-1.5 py-0.2 rounded text-[9px] font-mono tabular-nums bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400" x-text="row.keyword_overlap_count + ' kw'"></span>
                  </div>
                </td>
                <td class="px-3 py-2 text-right align-top whitespace-nowrap font-mono tabular-nums"><span :class="campTaxVolCls(row)" x-text="row._volDisplay"></span></td>
                <td class="px-3 py-2 align-top max-w-md">
                  <div x-show="(row._crumbs || []).length > 0" class="flex items-center flex-wrap gap-1">
                    <template x-for="(seg, sIdx) in (row._crumbs || [])" :key="sIdx">
                      <span class="inline-flex items-center gap-1">
                        <span x-show="sIdx > 0" class="text-[10px] text-slate-400" aria-hidden="true">&rsaquo;</span>
                        <button type="button" @click="campTaxSelectTree(seg.branch_path)" :title="'Filter by ' + seg.branch_path" :class="campTaxCrumbCls(seg.branch_path)" class="px-1.5 py-0.5 rounded text-[10px] font-medium border cursor-pointer" x-text="seg.name"></button>
                      </span>
                    </template>
                  </div>
                  <div x-show="(row._crumbs || []).length === 0 && row._isStandalone" class="inline-flex items-center gap-1">
                    <button type="button" @click="campTaxSelectTree(STANDALONE_TREE_KEY)" :class="campTaxCrumbCls(STANDALONE_TREE_KEY)" class="px-2 py-0.5 rounded text-[10px] font-medium border cursor-pointer">Standalone</button>
                    <a x-show="row._standaloneUrl" :href="row._standaloneUrl || '#'" target="_blank" rel="noopener noreferrer" aria-label="Open Pinterest Ideas page" class="inline-flex items-center justify-center w-5 h-5 rounded text-slate-500 hover:text-slate-900 dark:hover:text-slate-100">${SVG_EXT}</a>
                  </div>
                  <span x-show="(row._crumbs || []).length === 0 && !row._isStandalone" class="text-[11px] font-mono text-slate-400">&mdash;</span>
                </td>
                <td class="px-3 py-2 text-right align-top whitespace-nowrap font-mono tabular-nums">
                  <div class="font-semibold text-slate-900 dark:text-slate-100" x-text="formatNumber(row.pin_count || 0)"></div>
                  <div x-show="row.avg_saves != null" class="text-[10px] text-slate-500 dark:text-slate-400" x-text="formatNumber(row.avg_saves) + ' avg'"></div>
                </td>
                <td class="px-3 py-2 text-right align-top whitespace-nowrap font-mono tabular-nums"><span class="inline-flex px-2 py-0.5 rounded text-[11px] font-semibold" :class="campTaxVelCls(row.daily_save_velocity ?? row.velocity_sum ?? row.velocity_avg)" x-text="row._velDisplay"></span></td>
              </tr>
            </template>
            <tr x-show="campTaxLoading"><td colspan="6" class="p-8 text-center text-slate-500 dark:text-slate-400">Loading campaign taxonomy…</td></tr>
            <tr x-show="!campTaxLoading && campTaxExplorerRows.length === 0"><td colspan="6" class="p-8 text-center text-slate-500 dark:text-slate-400">No annotations or terms match the active surface and filter.</td></tr>
          </tbody>
        </table>
      </div>

      <div x-show="campTaxViewMode === 'pins'" class="p-4 max-h-[560px] overflow-y-auto">
        <div x-show="!campTaxTreeFilter && !campTaxPatternFilter" class="py-12 text-center text-xs kw-m">Select a category capsule above or filter a matrix pattern to inspect deduplicated pins.</div>
        <div x-show="(campTaxTreeFilter || campTaxPatternFilter) && campTaxBranchPinsLoading" class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3 animate-pulse"><template x-for="i in 6" :key="i"><div class="h-28 rounded-xl kw-p"></div></template></div>
        <div x-show="(campTaxTreeFilter || campTaxPatternFilter) && !campTaxBranchPinsLoading && campTaxBranchPins.length > 0" class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
          <template x-for="(pin, pIdx) in campTaxBranchPins" :key="(pin.pin_id || 'bp') + '-' + pIdx">
            <article class="p-3 rounded-xl kw-w flex flex-col justify-between gap-2.5">
              <div class="flex items-start gap-2.5">
                <a :href="campTaxBranchPinHref(pin)" :target="sharedMatrixPinTarget(pin)" :rel="sharedMatrixPinRel(pin)" :aria-label="decodeText(pin.title || ('Pin ' + (pin.pin_id || '')))" class="w-12 h-16 rounded-lg overflow-hidden kw-p shrink-0 block">
                  <template x-if="sharedMatrixPinThumbUrl(pin)"><img :src="sharedMatrixPinThumbUrl(pin)" alt="" class="w-full h-full object-cover" loading="lazy" onerror="window.handlePinImgError&&window.handlePinImgError(this)"></template>
                  <template x-if="!sharedMatrixPinThumbUrl(pin)"><div class="w-full h-full flex items-center justify-center">${SVG_IMG}</div></template>
                </a>
                <div class="min-w-0 flex-1 space-y-1">
                  <a :href="campTaxBranchPinHref(pin)" :target="sharedMatrixPinTarget(pin)" :rel="sharedMatrixPinRel(pin)" class="text-xs font-semibold kw-i hover:underline line-clamp-2 leading-snug" x-text="decodeText(pin.title || ('Pin #' + (pin.pin_id || '')))"></a>
                  <div class="flex items-center gap-1.5 flex-wrap kw-n text-[10px]">
                    <span class="px-1.5 py-0.2 rounded font-semibold" :class="campTaxVelCls(pin.daily_save_velocity)" x-text="formatSharedMatrixVelocity(pin.daily_save_velocity)"></span>
                    <span class="kw-m" x-text="formatNumber(pin.save_count) + ' saves'"></span>
                    <template x-if="sharedMatrixPinAge(pin)"><span class="kw-m" x-text="sharedMatrixPinAge(pin)"></span></template>
                    <template x-if="campTaxPinCreationMethod(pin)"><span class="px-1.5 py-0.2 rounded text-[9px] kw-s kw-t shrink-0" x-text="campTaxPinCreationMethod(pin)"></span></template>
                  </div>
                  <template x-if="sharedMatrixPinFirstTag(pin)">
                    <div class="flex items-center gap-1 flex-wrap">
                      <span class="px-1.5 py-0.2 rounded text-[9px] kw-s kw-t truncate max-w-[130px]" x-text="sharedMatrixPinFirstTag(pin)"></span>
                      <template x-if="sharedMatrixPinMoreCount(pin) > 0">
                        <button type="button" @click.stop="sharedMatrixTogglePinTags('bp-' + (pin.pin_id || pIdx))" :title="sharedMatrixPinMoreTags(pin).join(', ')" class="px-1.5 py-0.2 rounded text-[9px] kw-n kw-btn" x-text="'+' + sharedMatrixPinMoreCount(pin)"></button>
                      </template>
                    </div>
                  </template>
                  <template x-if="sharedMatrixExpandedPinKey === ('bp-' + (pin.pin_id || pIdx)) && sharedMatrixPinMoreCount(pin) > 0">
                    <div class="flex items-center gap-1 flex-wrap pt-0.5">
                      <template x-for="(mt, mtIdx) in sharedMatrixPinMoreTags(pin)" :key="(pin.pin_id || pIdx) + '-mt-' + mtIdx">
                        <span class="px-1.5 py-0.2 rounded text-[9px] kw-s kw-t truncate max-w-[110px]" x-text="mt"></span>
                      </template>
                    </div>
                  </template>
                </div>
              </div>
              <div class="pt-1.5 border-t ${B} flex items-center justify-between gap-2 text-[10px] kw-n">
                <div class="flex items-center gap-1.5 min-w-0 flex-wrap">
                  <span class="px-1.5 py-0.2 rounded kw-s kw-t whitespace-nowrap shrink-0" x-text="sharedMatrixPinBadge(pin) || 'Cluster'"></span>
                  <template x-if="sharedMatrixPinDomain(pin) && sharedMatrixPinDestUrl(pin)"><a :href="sharedMatrixPinDestUrl(pin)" target="_blank" rel="noopener noreferrer" class="kw-m hover:underline truncate max-w-[180px]" x-text="sharedMatrixPinDomain(pin)"></a></template>
                  <template x-if="sharedMatrixPinDomain(pin) && !sharedMatrixPinDestUrl(pin)"><span class="kw-m truncate max-w-[180px]" x-text="sharedMatrixPinDomain(pin)"></span></template>
                </div>
                <a :href="campTaxBranchPinHref(pin)" :target="sharedMatrixPinTarget(pin)" :rel="sharedMatrixPinRel(pin)" class="inline-flex items-center gap-0.5 kw-t hover:underline font-semibold shrink-0 ${F}"><span x-text="sharedMatrixIsInternalPin(pin) ? 'Dossier' : 'Pinterest'"></span>${SVG_ARROW}</a>
              </div>
            </article>
          </template>
        </div>
        <div x-show="(campTaxTreeFilter || campTaxPatternFilter) && !campTaxBranchPinsLoading && campTaxBranchPins.length === 0" class="py-10 text-center text-xs kw-m">No pins matched this branch or pattern on the active surface.</div>
      </div>

      <div x-show="campTaxViewMode === 'terms' && campTaxExplorerTotal > 0" class="flex items-center justify-between p-3 border-t ${B} bg-slate-50 dark:bg-slate-950 text-xs font-mono tabular-nums">
        <span class="text-slate-500 dark:text-slate-400" x-text="'Page ' + campTaxPage + ' / ' + campTaxTotalPages() + ' (' + formatNumber(campTaxExplorerTotal) + ' total)'"></span>
        <div class="flex items-center gap-1.5">
          <button type="button" :disabled="campTaxPage <= 1 || campTaxLoading" @click="campTaxSetPage(campTaxPage - 1)" class="px-2.5 py-1 ${INPUT} disabled:opacity-40 cursor-pointer ${F}">Prev</button>
          <button type="button" :disabled="campTaxPage >= campTaxTotalPages() || campTaxLoading" @click="campTaxSetPage(campTaxPage + 1)" class="px-2.5 py-1 ${INPUT} disabled:opacity-40 cursor-pointer ${F}">Next</button>
        </div>
      </div>

      <div x-show="campTaxViewMode === 'pins' && (campTaxTreeFilter || campTaxPatternFilter) && campTaxBranchPinsTotal > 0" class="flex items-center justify-between p-3 border-t ${B} bg-slate-50 dark:bg-slate-950 text-xs font-mono tabular-nums">
        <span class="text-slate-500 dark:text-slate-400" x-text="'Page ' + campTaxBranchPinsPage + ' / ' + campTaxBranchPinsTotalPages + ' (' + formatNumber(campTaxBranchPinsTotal) + ' pins)'"></span>
        <div class="flex items-center gap-1.5">
          <button type="button" :disabled="campTaxBranchPinsPage <= 1 || campTaxBranchPinsLoading" @click="campTaxSetBranchPinsPage(campTaxBranchPinsPage - 1)" class="px-2.5 py-1 ${INPUT} disabled:opacity-40 cursor-pointer ${F}">Prev</button>
          <button type="button" :disabled="campTaxBranchPinsPage >= campTaxBranchPinsTotalPages || campTaxBranchPinsLoading" @click="campTaxSetBranchPinsPage(campTaxBranchPinsPage + 1)" class="px-2.5 py-1 ${INPUT} disabled:opacity-40 cursor-pointer ${F}">Next</button>
        </div>
      </div>
    </section>

${renderVisualAnnotationsMatrixHtml({ id: 'campaign-taxonomy-visual-matrix', useKwClasses: true })}
  </div>`);
}
