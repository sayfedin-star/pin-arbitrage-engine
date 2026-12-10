/**
 * SERP Studio — Tab 3 Row 2: Hierarchical Category Tree Frequency Counter (4 cols)
 * + Unified Multi-Select Explorer & Instant Branch Pins Inspector (8 cols) (< 260 LOC)
 */
const SEL = 'px-2.5 py-1.5 rounded-xl kw-s kw-t text-xs font-medium cursor-pointer kw-rf';
const IBTN = 'w-6 h-6 rounded-md inline-flex items-center justify-center shrink-0 opacity-70 hover:opacity-100 cursor-pointer kw-rf';

export function renderIntelTaxonomyExplorerRow() {
  return `<div class="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
    <section class="kw-bento-4 p-4 rounded-2xl kw-w space-y-3" aria-label="Category Tree Frequency Counter">
      <div class="space-y-2.5 pb-3 border-b kw-b">
        <div class="flex items-center justify-between gap-2">
          <div class="min-w-0">
            <div class="flex items-center gap-2"><h3 class="text-xs font-bold uppercase tracking-wider kw-i kw-n">Category Tree Frequency</h3><span class="px-1.5 py-0.2 rounded-full text-[10px] kw-n font-semibold kw-p" x-text="kwTaxCategoryTrees.length"></span></div>
            <p class="text-[11px] kw-m mt-0.5">Filter Explorer, Branch Pins &amp; Visual Matrix.</p>
          </div>
          <template x-if="kwTaxTreeFilter"><button type="button" @click="setKeywordTreeFilter(kwTaxTreeFilter)" class="px-2 py-1 rounded-lg text-[10px] font-semibold kw-pri shrink-0 kw-rf">Clear</button></template>
        </div>
        <div role="tablist" aria-label="Category tree view" class="grid grid-cols-2 p-0.5 rounded-lg kw-s text-[11px]">
          <button type="button" role="tab" :aria-selected="kwTaxTreeMode === 'hierarchy' ? 'true' : 'false'" @click="kwTaxTreeMode = 'hierarchy'" :class="kwTaxSegCls(kwTaxTreeMode === 'hierarchy')" class="px-2 py-1 rounded-md cursor-pointer kw-rf">Hierarchy</button>
          <button type="button" role="tab" :aria-selected="kwTaxTreeMode === 'niches' ? 'true' : 'false'" @click="kwTaxTreeMode = 'niches'" :class="kwTaxSegCls(kwTaxTreeMode === 'niches')" class="px-2 py-1 rounded-md cursor-pointer kw-rf">Top Niches</button>
        </div>
      </div>

      <div class="max-h-[540px] overflow-y-auto pr-0.5 space-y-1.5">
        <template x-if="kwTaxTreeMode === 'hierarchy'">
          <div class="rounded-xl kw-s divide-y kw-d overflow-hidden">
            <template x-for="node in kwTaxFlatTreeNodes" :key="node.path">
              <div :class="kwTaxTreeRowCls(node.path)" class="flex items-center gap-1 pr-1.5" :style="{ paddingLeft: (node.depth * 14 + 6) + 'px' }">
                <template x-if="node.has_children">
                  <button type="button" @click.stop="kwTaxToggleBranch(node.path)" :aria-expanded="node.is_expanded ? 'true' : 'false'" :aria-label="(node.is_expanded ? 'Collapse ' : 'Expand ') + node.name" class="w-5 h-5 rounded inline-flex items-center justify-center shrink-0 opacity-75 hover:opacity-100 cursor-pointer kw-rf"><i data-lucide="chevron-right" class="w-3.5 h-3.5 transition-transform" :class="node.is_expanded ? 'rotate-90' : ''" aria-hidden="true"></i></button>
                </template>
                <template x-if="!node.has_children"><span class="w-5 h-5 inline-flex items-center justify-center shrink-0 opacity-40" aria-hidden="true">&middot;</span></template>
                <button type="button" @click="setKeywordTreeFilter(node.path)" :aria-pressed="kwTaxTreeFilter === node.path ? 'true' : 'false'" :title="node.path" class="flex-1 min-w-0 py-2 text-left cursor-pointer kw-rf">
                  <div class="flex items-center justify-between gap-2"><span class="text-xs font-semibold truncate" x-text="node.name"></span><span class="text-[10px] kw-n font-semibold shrink-0" :class="kwTaxTreeVelCls(node.velocity_sum, kwTaxTreeFilter === node.path)" x-text="formatSharedMatrixVelocity(node.velocity_sum)"></span></div>
                  <div class="text-[10px] kw-n opacity-75" x-text="node.annotation_count + ' terms · ' + node.pin_count + ' pins'"></div>
                </button>
                <button type="button" @click.stop="kwTaxInspectBranchPins(node.path)" :aria-label="'Inspect pins in ' + node.name" title="Branch Pins" class="${IBTN}"><i data-lucide="layout-grid" class="w-3 h-3" aria-hidden="true"></i></button>
              </div>
            </template>
            <template x-if="kwTaxFlatTreeNodes.length === 0"><div class="py-8 px-3 text-center text-xs kw-m">No mapped category trees yet. Click Sync Taxonomy to resolve volumes &amp; trees.</div></template>
          </div>
        </template>

        <template x-if="kwTaxTreeMode === 'niches'">
          <div class="space-y-1.5">
            <template x-for="tr in kwTaxTopNiches" :key="tr.path">
              <div :class="kwTaxNicheCls(tr.path)" class="p-2.5 rounded-xl border flex items-start gap-1.5">
                <button type="button" @click="setKeywordTreeFilter(tr.path)" :aria-pressed="kwTaxTreeFilter === tr.path ? 'true' : 'false'" :title="tr.path" class="flex-1 min-w-0 text-left cursor-pointer space-y-1 kw-rf">
                  <div class="flex items-center justify-between gap-2"><span class="text-xs font-semibold truncate" x-text="tr.name"></span><span class="text-[10px] kw-n font-semibold shrink-0" :class="kwTaxTreeVelCls(tr.velocity_sum, kwTaxTreeFilter === tr.path)" x-text="formatSharedMatrixVelocity(tr.velocity_sum)"></span></div>
                  <div class="text-[10px] truncate opacity-75" x-text="taxBranchLabel(tr.path)"></div>
                  <div class="text-[10px] kw-n opacity-75" x-text="tr.annotation_count + ' terms · ' + tr.pin_count + ' pins'"></div>
                  <div class="h-1.5 rounded-full overflow-hidden" :class="kwTaxBarTrackCls(tr.path)"><div class="h-full rounded-full" :class="kwTaxBarFillCls(tr.path)" :style="{ width: (tr.share_pct || 10) + '%' }"></div></div>
                </button>
                <button type="button" @click.stop="kwTaxInspectBranchPins(tr.path)" :aria-label="'Inspect pins in ' + tr.name" title="Branch Pins" class="${IBTN}"><i data-lucide="layout-grid" class="w-3 h-3" aria-hidden="true"></i></button>
              </div>
            </template>
            <template x-if="kwTaxTopNiches.length === 0"><div class="py-8 px-3 text-center text-xs kw-m rounded-xl kw-s">No ranked niche branches yet.</div></template>
          </div>
        </template>

        <template x-if="kwTaxStandaloneBucket">
          <div class="rounded-xl kw-s overflow-hidden">
            <button type="button" @click="kwTaxStandaloneOpen = !kwTaxStandaloneOpen" :aria-expanded="kwTaxStandaloneOpen ? 'true' : 'false'" class="w-full px-3 py-2 flex items-center justify-between gap-2 text-[10px] kw-n uppercase tracking-wider kw-m cursor-pointer kw-rf">
              <span class="inline-flex items-center gap-1.5"><i data-lucide="chevron-right" class="w-3 h-3 transition-transform" :class="kwTaxStandaloneOpen ? 'rotate-90' : ''" aria-hidden="true"></i><span>Standalone Interests</span></span>
              <span class="px-1.5 py-0.2 rounded kw-p" x-text="kwTaxStandaloneBucket.annotation_count"></span>
            </button>
            <div x-show="kwTaxStandaloneOpen" :class="kwTaxTreeRowCls(STANDALONE_TREE_KEY)" class="flex items-center gap-1.5 px-3 py-2 border-t kw-b">
              <button type="button" @click="setKeywordTreeFilter(STANDALONE_TREE_KEY)" :aria-pressed="kwTaxTreeFilter === STANDALONE_TREE_KEY ? 'true' : 'false'" class="flex-1 min-w-0 text-left cursor-pointer kw-rf">
                <div class="flex items-center justify-between gap-2"><span class="text-xs font-semibold truncate">Unparented Mapped Interests</span><span class="text-[10px] kw-n font-semibold shrink-0" :class="kwTaxTreeVelCls(kwTaxStandaloneBucket.velocity_sum, kwTaxTreeFilter === STANDALONE_TREE_KEY)" x-text="formatSharedMatrixVelocity(kwTaxStandaloneBucket.velocity_sum)"></span></div>
                <div class="text-[10px] kw-n opacity-75" x-text="kwTaxStandaloneBucket.annotation_count + ' terms · ' + kwTaxStandaloneBucket.pin_count + ' pins'"></div>
              </button>
              <button type="button" @click.stop="kwTaxInspectBranchPins(STANDALONE_TREE_KEY)" aria-label="Inspect Standalone Interests pins" title="Branch Pins" class="${IBTN}"><i data-lucide="layout-grid" class="w-3 h-3" aria-hidden="true"></i></button>
            </div>
          </div>
        </template>
      </div>
    </section>

    <section class="kw-bento-8 p-5 rounded-2xl kw-w space-y-3" aria-label="Annotation, Search Volume and Category Tree Explorer">
      <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b kw-b">
        <div class="min-w-0">
          <div class="flex items-center gap-2 flex-wrap">
            <h3 class="text-sm font-bold kw-i tracking-tight">Annotation &amp; Taxonomy Explorer</h3>
            <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] kw-n kw-p"><i data-lucide="clock" class="w-3 h-3 shrink-0" aria-hidden="true"></i><span x-text="formatSharedMatrixUpdated()"></span></span>
          </div>
          <p class="text-xs kw-m mt-0.5">Deduplicated Seed, Related Interests, Full-Name Pivots, Expansions &amp; Discovery Annotations.</p>
        </div>
        <div class="flex items-center gap-2 shrink-0 flex-wrap">
          <div role="tablist" aria-label="Explorer view" class="inline-flex p-0.5 rounded-xl kw-s text-xs">
            <button type="button" role="tab" :aria-selected="kwTaxViewMode === 'terms' ? 'true' : 'false'" @click="kwTaxViewMode = 'terms'" :class="kwTaxSegCls(kwTaxViewMode === 'terms')" class="px-2.5 py-1 rounded-lg inline-flex items-center gap-1 cursor-pointer kw-rf"><span>Matching Terms</span><span class="text-[10px] kw-n opacity-80" x-text="kwTaxFilteredRows.length"></span></button>
            <button type="button" role="tab" :aria-selected="kwTaxViewMode === 'pins' ? 'true' : 'false'" @click="kwTaxViewMode = 'pins'" :class="kwTaxSegCls(kwTaxViewMode === 'pins')" class="px-2.5 py-1 rounded-lg inline-flex items-center gap-1 cursor-pointer kw-rf"><span>Branch Pins</span><span class="text-[10px] kw-n opacity-80" x-text="kwTaxBranchPins.length"></span></button>
          </div>
          <button type="button" @click="triggerKeywordTaxonomySync(false)" :disabled="kwTaxSyncBusy || !selectedKeyword?.id" class="px-3 py-1.5 rounded-xl text-xs font-semibold kw-pri inline-flex items-center gap-1.5 disabled:opacity-50 kw-rf"><i data-lucide="refresh-cw" class="w-3.5 h-3.5" :class="kwTaxSyncBusy ? 'animate-spin' : ''" aria-hidden="true"></i><span x-text="kwTaxSyncBusy ? 'Syncing...' : 'Sync Taxonomy'">Sync Taxonomy</span></button>
        </div>
      </div>

      <div class="flex flex-wrap items-center justify-between gap-2">
        <div x-show="kwTaxViewMode === 'terms'" class="flex flex-wrap items-center gap-2">
          <div class="relative">
            <i data-lucide="search" class="w-3.5 h-3.5 kw-m absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" aria-hidden="true"></i>
            <input type="text" x-model="kwTaxSearch" @input="kwTaxPage = 1" aria-label="Search explorer terms" placeholder="Filter terms or trees..." class="w-44 sm:w-52 pl-8 pr-7 py-1.5 text-xs rounded-xl kw-s kw-i kw-rf">
            <button type="button" x-show="kwTaxSearch" @click="kwTaxSearch = ''; kwTaxPage = 1" aria-label="Clear search" class="absolute right-2 top-1/2 -translate-y-1/2 inline-flex items-center justify-center w-6 h-6 rounded kw-ico kw-rf"><i data-lucide="x" class="w-3 h-3" aria-hidden="true"></i></button>
          </div>
          <select x-model="kwTaxSourceFilter" @change="kwTaxPage = 1" aria-label="Filter source" class="${SEL}">
            <option value="all">All Sources</option><option value="seed">Seed Keyword</option><option value="interest">Related Interests</option><option value="pivot">Guided Pivots</option><option value="expansion">Expansions</option><option value="annotation">SERP Annotations</option>
          </select>
          <select x-model="kwTaxSort" @change="kwTaxPage = 1" aria-label="Sort explorer" class="${SEL}">
            <option value="velocity">Sort: 24h Velocity</option><option value="volume">Sort: Search Volume</option><option value="pin_count">Sort: Discovery Pins</option><option value="label">Sort: Term A-Z</option>
          </select>
        </div>
        <template x-if="kwTaxTreeFilter">
          <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] font-medium kw-pri"><span class="max-w-[200px] truncate" :title="taxBranchLabel(kwTaxTreeFilter)" x-text="'Tree: ' + taxBranchLabel(kwTaxTreeFilter)"></span><button type="button" @click="setKeywordTreeFilter(kwTaxTreeFilter)" aria-label="Clear tree filter" class="inline-flex rounded p-0.5 hover:opacity-80 cursor-pointer kw-rf"><i data-lucide="x" class="w-3 h-3" aria-hidden="true"></i></button></span>
        </template>
      </div>

      <div x-show="kwTaxViewMode === 'terms'" class="space-y-3">
        <div class="p-2.5 rounded-xl kw-s flex flex-wrap items-center justify-between gap-2 text-xs">
          <div class="flex items-center gap-2 kw-n">
            <span class="px-2 py-0.5 rounded-md kw-p font-semibold text-[11px]" x-text="kwTaxSelectedSlugs.length + ' selected'"></span>
            <template x-if="kwTaxSelectedSlugs.length > 0"><button type="button" @click="kwTaxClearSelection()" class="text-[11px] kw-m hover:underline cursor-pointer kw-rf">Clear</button></template>
          </div>
          <div class="flex flex-wrap items-center gap-1.5">
            <button type="button" @click="kwTaxTrackSelected()" :disabled="kwTaxSelectedSlugs.length === 0 || kwTaxBulkBusy" class="px-2.5 py-1.5 rounded-lg text-[11px] font-semibold kw-pri inline-flex items-center gap-1 disabled:opacity-40 kw-rf"><i data-lucide="plus-circle" class="w-3.5 h-3.5" aria-hidden="true"></i><span>Track Keywords</span></button>
            <template x-if="!activeFolderId && folders.length > 0">
              <select x-model="kwTaxCampaignFolderId" aria-label="Target campaign" class="px-2 py-1.5 rounded-lg kw-w kw-t text-[11px] cursor-pointer kw-rf max-w-[160px]"><option value="">Target Campaign...</option><template x-for="f in folders" :key="f.id"><option :value="String(f.id)" x-text="decodeText(f.name)"></option></template></select>
            </template>
            <button type="button" @click="kwTaxAddSelectedToCampaign()" :disabled="kwTaxSelectedSlugs.length === 0 || kwTaxBulkBusy" class="px-2.5 py-1.5 rounded-lg text-[11px] font-semibold kw-btn inline-flex items-center gap-1 disabled:opacity-40 kw-rf"><i data-lucide="folder-plus" class="w-3.5 h-3.5" aria-hidden="true"></i><span>Add to Campaign</span></button>
            <button type="button" @click="kwTaxCopySelected()" :disabled="kwTaxSelectedSlugs.length === 0" class="px-2.5 py-1.5 rounded-lg text-[11px] font-semibold kw-btn inline-flex items-center gap-1 disabled:opacity-40 kw-rf"><i data-lucide="copy" class="w-3.5 h-3.5" aria-hidden="true"></i><span>Copy</span></button>
          </div>
        </div>

        <div class="rounded-xl kw-s overflow-hidden">
          <div class="overflow-x-auto max-h-[540px] overflow-y-auto">
            <table class="w-full text-left border-collapse text-xs">
              <thead class="sticky top-0 z-10 kw-w border-b kw-b text-[10px] font-semibold uppercase tracking-wider kw-m kw-n">
                <tr>
                  <th scope="col" class="py-2.5 px-3 w-9 text-center"><input type="checkbox" aria-label="Select all terms" @click="kwTaxToggleSelectAll()" :checked="kwTaxPaginatedRows.length > 0 && kwTaxPaginatedRows.every(r => kwTaxSelectedSlugs.includes(r.slug))" class="w-3.5 h-3.5 rounded"></th>
                  <th scope="col" class="py-2.5 px-3 min-w-[180px]">Annotation / Term</th>
                  <th scope="col" class="py-2.5 px-3 text-right whitespace-nowrap">Search Volume</th>
                  <th scope="col" class="py-2.5 px-3 whitespace-nowrap">Category Tree</th>
                  <th scope="col" class="py-2.5 px-3 text-right whitespace-nowrap">Pins</th>
                  <th scope="col" class="py-2.5 px-3 text-right whitespace-nowrap">24h Velocity</th>
                </tr>
              </thead>
              <tbody class="divide-y kw-d">
                <template x-for="row in kwTaxPaginatedRows" :key="row.slug">
                  <tr class="hover:bg-slate-50 dark:hover:bg-slate-900/60">
                    <td class="py-2.5 px-3 text-center"><input type="checkbox" :aria-label="'Select ' + decodeText(row.label)" :checked="kwTaxSelectedSlugs.includes(row.slug)" @change="kwTaxToggleSelect(row.slug)" class="w-3.5 h-3.5 rounded"></td>
                    <td class="py-2.5 px-3">
                      <div class="flex flex-col gap-1">
                        <div class="flex items-center gap-1.5 flex-wrap"><span class="font-semibold kw-i leading-snug" x-text="decodeText(row.label)"></span><template x-if="row.is_tracked"><span class="px-1.5 py-0.2 rounded text-[9px] font-semibold kw-em kw-n">Tracked</span></template></div>
                        <div class="flex items-center gap-1 flex-wrap text-[9px] kw-n"><template x-for="src in row.sources" :key="row.slug + '-' + src"><span class="px-1.5 py-0.2 rounded kw-p" x-text="kwTaxFormatSourceLabel(src)"></span></template></div>
                      </div>
                    </td>
                    <td class="py-2.5 px-3 text-right whitespace-nowrap kw-n"><span :class="kwTaxVolCls(row)" x-text="formatSharedMatrixVolume(row.search_volume, row.taxonomy_status)"></span></td>
                    <td class="py-2.5 px-3 max-w-[220px]">
                      <template x-if="taxBreadcrumbSegments(row).length > 0">
                        <div class="flex items-center flex-wrap gap-1">
                          <template x-for="(seg, sIdx) in taxBreadcrumbSegments(row)" :key="row.slug + '-s-' + sIdx">
                            <span class="inline-flex items-center gap-1">
                              <template x-if="sIdx > 0"><span class="text-[10px] kw-m" aria-hidden="true">&rsaquo;</span></template>
                              <button type="button" @click="setKeywordTreeFilter(seg.branch_path)" :title="'Filter by ' + seg.branch_path" :class="kwTaxCrumbCls(seg.branch_path)" class="px-1.5 py-0.5 rounded text-[10px] font-medium border cursor-pointer kw-rf" x-text="seg.name"></button>
                            </span>
                          </template>
                        </div>
                      </template>
                      <template x-if="taxBreadcrumbSegments(row).length === 0 && taxIsStandaloneRow(row)">
                        <div class="inline-flex items-center gap-1">
                          <button type="button" @click="setKeywordTreeFilter(STANDALONE_TREE_KEY)" :class="kwTaxCrumbCls(STANDALONE_TREE_KEY)" class="px-2 py-0.5 rounded text-[10px] font-medium border cursor-pointer kw-rf">Standalone</button>
                          <template x-if="taxStandaloneUrl(row)"><a :href="taxStandaloneUrl(row)" target="_blank" rel="noopener noreferrer" aria-label="Open Pinterest Ideas page" class="inline-flex items-center justify-center w-5 h-5 rounded kw-ico kw-rf"><i data-lucide="external-link" class="w-3 h-3" aria-hidden="true"></i></a></template>
                        </div>
                      </template>
                      <template x-if="taxBreadcrumbSegments(row).length === 0 && !taxIsStandaloneRow(row)"><span class="text-[11px] kw-n kw-m">&mdash;</span></template>
                    </td>
                    <td class="py-2.5 px-3 text-right whitespace-nowrap kw-n"><span class="font-semibold kw-i" x-text="row.pin_count > 0 ? row.pin_count : '—'"></span></td>
                    <td class="py-2.5 px-3 text-right whitespace-nowrap kw-n"><span class="inline-flex px-2 py-0.5 rounded text-[11px] font-semibold" :class="kwTaxVelCls(row.daily_save_velocity)" x-text="formatSharedMatrixVelocity(row.daily_save_velocity)"></span></td>
                  </tr>
                </template>
              </tbody>
            </table>
            <div x-show="kwTaxFilteredRows.length === 0" class="p-8 text-center text-xs kw-m">No terms match the active filter.</div>
          </div>
          <template x-if="kwTaxTotalPages > 1">
            <div class="px-3.5 py-2.5 border-t kw-b kw-w flex items-center justify-between gap-2 text-[11px] kw-n">
              <span class="kw-m" x-text="'Page ' + kwTaxEffectivePage + ' of ' + kwTaxTotalPages + ' (' + kwTaxFilteredRows.length + ' terms)'"></span>
              <div class="flex items-center gap-1.5">
                <button type="button" @click="kwTaxPage = Math.max(1, kwTaxEffectivePage - 1)" :disabled="kwTaxEffectivePage <= 1" class="px-2.5 py-1 rounded-lg kw-btn disabled:opacity-40 kw-rf">Prev</button>
                <button type="button" @click="kwTaxPage = Math.min(kwTaxTotalPages, kwTaxEffectivePage + 1)" :disabled="kwTaxEffectivePage >= kwTaxTotalPages" class="px-2.5 py-1 rounded-lg kw-btn disabled:opacity-40 kw-rf">Next</button>
              </div>
            </div>
          </template>
        </div>
      </div>

      <div x-show="kwTaxViewMode === 'pins'" class="max-h-[540px] overflow-y-auto">
        <div x-show="kwTaxBranchPins.length > 0" class="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <template x-for="(pin, pIdx) in kwTaxBranchPins" :key="(pin.pin_id || 'kbp') + '-' + pIdx">
            <article class="p-2.5 rounded-xl kw-s flex flex-col justify-between gap-2">
              <div class="flex items-start gap-2.5">
                <button type="button" @click="openPinInspector(pin)" :aria-label="'Inspect ' + decodeText(pin.title || ('Pin ' + (pin.pin_id || '')))" class="w-12 h-16 rounded-lg overflow-hidden border kw-b bg-slate-100 dark:bg-slate-800 shrink-0 block cursor-pointer kw-rf">
                  <template x-if="sharedMatrixPinThumbUrl(pin)"><img :src="sharedMatrixPinThumbUrl(pin)" alt="" class="w-full h-full object-cover" loading="lazy" onerror="window.handlePinImgError&&window.handlePinImgError(this)"></template>
                  <template x-if="!sharedMatrixPinThumbUrl(pin)"><div class="w-full h-full flex items-center justify-center"><i data-lucide="image" class="w-4 h-4 kw-m" aria-hidden="true"></i></div></template>
                </button>
                <div class="min-w-0 flex-1 space-y-1">
                  <button type="button" @click="openPinInspector(pin)" class="text-left text-xs font-semibold kw-i hover:underline line-clamp-2 leading-snug cursor-pointer kw-rf" x-text="decodeText(pin.title || ('Pin #' + (pin.pin_id || '')))"></button>
                  <div class="flex items-center gap-1.5 flex-wrap kw-n text-[10px]"><span class="px-1.5 py-0.2 rounded font-semibold" :class="kwTaxVelCls(pin.daily_save_velocity)" x-text="formatSharedMatrixVelocity(pin.daily_save_velocity)"></span><span class="kw-m" x-text="sharedMatrixFormatCount(pin.save_count ?? pin.metadata?.raw_saves) + ' saves'"></span></div>
                  <template x-if="Array.isArray(pin.matching_tags) && pin.matching_tags.length > 0">
                    <div class="flex items-center gap-1 flex-wrap"><template x-for="(mt, mtIdx) in pin.matching_tags.slice(0, 3)" :key="(pin.pin_id || pIdx) + '-kmt-' + mtIdx"><span class="px-1.5 py-0.2 rounded text-[9px] kw-p truncate max-w-[110px]" x-text="decodeText(mt)"></span></template></div>
                  </template>
                </div>
              </div>
              <div class="pt-1.5 border-t kw-b flex items-center justify-between gap-2 text-[10px] kw-n">
                <span class="px-1.5 py-0.2 rounded kw-p truncate max-w-[100px]" x-text="pin.surface_badge || kwTaxPinProvenanceBadge(pin) || 'SERP'"></span>
                <div class="flex items-center gap-2 shrink-0">
                  <button type="button" @click="openPinInspector(pin)" class="font-semibold kw-t hover:underline cursor-pointer kw-rf">Inspect</button>
                  <a :href="getPinDossierUrl(pin)" class="inline-flex items-center gap-0.5 font-semibold kw-i hover:underline kw-rf"><span>Dossier</span><i data-lucide="arrow-up-right" class="w-3 h-3" aria-hidden="true"></i></a>
                </div>
              </div>
            </article>
          </template>
        </div>
        <div x-show="kwTaxBranchPins.length === 0" class="py-10 text-center text-xs kw-m rounded-xl kw-s">No discovery pins match the active branch or term filter.</div>
      </div>
    </section>
  </div>`;
}
