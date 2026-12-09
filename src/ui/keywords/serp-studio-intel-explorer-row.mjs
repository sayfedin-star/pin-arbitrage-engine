/**
 * SERP Studio — Tab 3 Row 2: Interactive Category Tree Frequency Counter (4 cols)
 * + Unified Multi-Select Annotation / Search Volume / Category Tree Explorer (8 cols) (< 210 LOC)
 */
const SEL_CLS = 'px-2.5 py-1.5 rounded-xl kw-s kw-t text-xs font-medium cursor-pointer kw-rf';

export function renderIntelTaxonomyExplorerRow() {
  return `        <!-- ROW 2: CATEGORY TREE FREQUENCY COUNTER (4 COLS) | UNIFIED ANNOTATION + VOLUME + TAXONOMY EXPLORER (8 COLS) -->
        <div class="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">

          <!-- Left 4-Col: Interactive Category Tree Frequency Counter -->
          <section class="kw-bento-4 p-5 rounded-2xl kw-w space-y-3" aria-label="Category Tree Frequency Counter">
            <div class="flex items-center justify-between gap-2 pb-3 border-b kw-b">
              <div class="min-w-0">
                <div class="flex items-center gap-2">
                  <h3 class="text-xs font-bold uppercase tracking-wider kw-i kw-n">Category Tree Frequency</h3>
                  <span class="px-1.5 py-0.2 rounded-full text-[10px] kw-n font-semibold kw-p" x-text="kwTaxCategoryTrees.length"></span>
                </div>
                <p class="text-[11px] kw-m mt-0.5">Click a tree to filter both Explorer and Visual Matrix.</p>
              </div>
              <template x-if="kwTaxTreeFilter">
                <button type="button" @click="setKeywordTreeFilter(kwTaxTreeFilter)" class="px-2 py-1 rounded-lg text-[10px] font-semibold kw-pri shrink-0 kw-rf">Clear</button>
              </template>
            </div>

            <div class="space-y-1.5 max-h-[540px] overflow-y-auto pr-0.5">
              <template x-for="tr in kwTaxCategoryTrees" :key="tr.category_tree">
                <button type="button" @click="setKeywordTreeFilter(tr.category_tree)" :title="decodeText(tr.category_tree)"
                        :class="kwTaxTreeFilter === tr.category_tree ? 'kw-pri border-slate-900 dark:border-slate-100' : 'kw-s hover:border-slate-400 dark:hover:border-slate-600'"
                        class="w-full text-left p-2.5 rounded-xl border transition cursor-pointer space-y-1.5 kw-rf">
                  <div class="flex items-center justify-between gap-2">
                    <span class="text-xs font-semibold truncate" :class="kwTaxTreeFilter === tr.category_tree ? '' : 'kw-i'" x-text="decodeText(tr.leaf)"></span>
                    <span class="text-[10px] kw-n shrink-0" :class="kwTaxTreeFilter === tr.category_tree ? 'opacity-80' : 'kw-m'" x-text="tr.term_count + ' terms · ' + tr.pin_count + ' pins'"></span>
                  </div>
                  <div class="text-[10px] truncate" :class="kwTaxTreeFilter === tr.category_tree ? 'opacity-80' : 'kw-m'" x-text="decodeText(tr.category_tree)"></div>
                  <div class="h-1.5 rounded-full overflow-hidden" :class="kwTaxTreeFilter === tr.category_tree ? 'bg-white/20 dark:bg-slate-900/20' : 'bg-slate-200 dark:bg-slate-800'">
                    <div class="h-full rounded-full" :class="kwTaxTreeFilter === tr.category_tree ? 'bg-white dark:bg-slate-900' : 'bg-slate-700 dark:bg-slate-300'" :style="{ width: tr.share_pct + '%' }"></div>
                  </div>
                </button>
              </template>
              <template x-if="kwTaxCategoryTrees.length === 0">
                <div class="py-8 text-center text-xs kw-m rounded-xl kw-s">No mapped category trees yet. Click Sync Taxonomy to resolve volumes &amp; trees.</div>
              </template>
            </div>
          </section>

          <!-- Right 8-Col: Unified Multi-Select Annotation + Search Volume + Category Tree Explorer -->
          <section class="kw-bento-8 p-5 rounded-2xl kw-w space-y-3" aria-label="Annotation, Search Volume and Category Tree Explorer">
            <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b kw-b">
              <div class="min-w-0">
                <div class="flex items-center gap-2 flex-wrap">
                  <h3 class="text-sm font-bold kw-i tracking-tight">Annotation &amp; Taxonomy Explorer</h3>
                  <span class="px-2 py-0.5 rounded-full text-[10px] kw-n font-semibold kw-p" x-text="kwTaxFilteredRows.length + ' terms'"></span>
                  <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] kw-n kw-p">
                    <i data-lucide="clock" class="w-3 h-3 shrink-0" aria-hidden="true"></i>
                    <span x-text="formatSharedMatrixUpdated()"></span>
                  </span>
                </div>
                <p class="text-xs kw-m mt-0.5">Deduplicated Seed, Related Interests, Full-Name Pivots, Expansions &amp; SERP Visual Annotations.</p>
              </div>
              <div class="flex items-center gap-2 shrink-0">
                <button type="button" @click="triggerKeywordTaxonomySync(false)" :disabled="kwTaxSyncBusy || !selectedKeyword?.id"
                        class="px-3.5 py-1.5 rounded-xl text-xs font-semibold kw-pri inline-flex items-center gap-1.5 disabled:opacity-50 shadow-xs kw-rf">
                  <i data-lucide="refresh-cw" class="w-3.5 h-3.5" :class="kwTaxSyncBusy ? 'animate-spin' : ''" aria-hidden="true"></i>
                  <span x-text="kwTaxSyncBusy ? 'Syncing...' : 'Sync Taxonomy'">Sync Taxonomy</span>
                </button>
              </div>
            </div>

            <!-- Controls & Filter Row -->
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div class="flex flex-wrap items-center gap-2">
                <div class="relative">
                  <i data-lucide="search" class="w-3.5 h-3.5 kw-m absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" aria-hidden="true"></i>
                  <input type="text" x-model="kwTaxSearch" @input="kwTaxPage = 1" aria-label="Search taxonomy explorer terms" placeholder="Filter terms or trees..." class="w-44 sm:w-52 pl-8 pr-7 py-1.5 text-xs rounded-xl kw-s kw-i kw-rf">
                  <button type="button" x-show="kwTaxSearch" @click="kwTaxSearch = ''; kwTaxPage = 1" aria-label="Clear explorer search" class="absolute right-2 top-1/2 -translate-y-1/2 inline-flex items-center justify-center w-6 h-6 rounded kw-ico kw-rf"><i data-lucide="x" class="w-3 h-3" aria-hidden="true"></i></button>
                </div>
                <select x-model="kwTaxSourceFilter" @change="kwTaxPage = 1" aria-label="Filter explorer source" class="${SEL_CLS}">
                  <option value="all">All Sources</option>
                  <option value="seed">Seed Keyword</option>
                  <option value="interest">Related Interests</option>
                  <option value="pivot">Guided Pivots</option>
                  <option value="expansion">Expansions</option>
                  <option value="annotation">SERP Annotations</option>
                </select>
                <select x-model="kwTaxSort" @change="kwTaxPage = 1" aria-label="Sort explorer terms" class="${SEL_CLS}">
                  <option value="velocity">Sort: 24h Velocity</option>
                  <option value="volume">Sort: Search Volume</option>
                  <option value="pin_count">Sort: SERP Pins</option>
                  <option value="label">Sort: Term A-Z</option>
                </select>
              </div>

              <template x-if="kwTaxTreeFilter">
                <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] font-medium kw-pri">
                  <span class="max-w-[180px] truncate" :title="decodeText(kwTaxTreeFilter)" x-text="'Tree: ' + sharedMatrixTreeLeaf(kwTaxTreeFilter)"></span>
                  <button type="button" @click="setKeywordTreeFilter(kwTaxTreeFilter)" aria-label="Clear tree filter" class="inline-flex items-center justify-center rounded p-0.5 hover:opacity-80 cursor-pointer kw-rf"><i data-lucide="x" class="w-3 h-3" aria-hidden="true"></i></button>
                </span>
              </template>
            </div>

            <!-- Multi-Select Bulk Action Bar -->
            <div class="p-2.5 rounded-xl kw-s flex flex-wrap items-center justify-between gap-2 text-xs">
              <div class="flex items-center gap-2 kw-n">
                <span class="px-2 py-0.5 rounded-md kw-p font-semibold text-[11px]" x-text="kwTaxSelectedSlugs.length + ' selected'"></span>
                <template x-if="kwTaxSelectedSlugs.length > 0">
                  <button type="button" @click="kwTaxClearSelection()" class="text-[11px] kw-m hover:underline cursor-pointer kw-rf">Clear</button>
                </template>
              </div>
              <div class="flex flex-wrap items-center gap-1.5">
                <button type="button" @click="kwTaxTrackSelected()" :disabled="kwTaxSelectedSlugs.length === 0 || kwTaxBulkBusy"
                        class="px-2.5 py-1.5 rounded-lg text-[11px] font-semibold kw-pri inline-flex items-center gap-1 disabled:opacity-40 kw-rf">
                  <i data-lucide="plus-circle" class="w-3.5 h-3.5" aria-hidden="true"></i><span>Track Keywords</span>
                </button>
                <template x-if="!activeFolderId && folders.length > 0">
                  <select x-model="kwTaxCampaignFolderId" aria-label="Select campaign for bulk add" class="px-2 py-1.5 rounded-lg kw-w kw-t text-[11px] cursor-pointer kw-rf max-w-[160px]">
                    <option value="">Target Campaign...</option>
                    <template x-for="f in folders" :key="f.id">
                      <option :value="String(f.id)" x-text="decodeText(f.name)"></option>
                    </template>
                  </select>
                </template>
                <button type="button" @click="kwTaxAddSelectedToCampaign()" :disabled="kwTaxSelectedSlugs.length === 0 || kwTaxBulkBusy"
                        class="px-2.5 py-1.5 rounded-lg text-[11px] font-semibold kw-btn inline-flex items-center gap-1 disabled:opacity-40 kw-rf">
                  <i data-lucide="folder-plus" class="w-3.5 h-3.5" aria-hidden="true"></i>
                  <span x-text="activeFolderId ? 'Add to Campaign' : 'Add to Campaign'">Add to Campaign</span>
                </button>
                <button type="button" @click="kwTaxCopySelected()" :disabled="kwTaxSelectedSlugs.length === 0"
                        class="px-2.5 py-1.5 rounded-lg text-[11px] font-semibold kw-btn inline-flex items-center gap-1 disabled:opacity-40 kw-rf">
                  <i data-lucide="copy" class="w-3.5 h-3.5" aria-hidden="true"></i><span>Copy</span>
                </button>
              </div>
            </div>

            <!-- Explorer Table -->
            <div class="rounded-xl border kw-b bg-white dark:bg-slate-950 overflow-hidden">
              <div class="overflow-x-auto max-h-[540px] overflow-y-auto">
                <table class="w-full text-left border-collapse text-xs">
                  <thead class="sticky top-0 z-10 kw-w border-b kw-b text-[10px] font-semibold uppercase tracking-wider kw-m kw-n">
                    <tr>
                      <th scope="col" class="py-2.5 px-3 w-9 text-center">
                        <input type="checkbox" aria-label="Select all terms on page" @click="kwTaxToggleSelectAll()"
                               :checked="kwTaxPaginatedRows.length > 0 && kwTaxPaginatedRows.every(r => kwTaxSelectedSlugs.includes(r.slug))"
                               class="w-3.5 h-3.5 rounded text-slate-900 border-slate-300 dark:border-slate-700">
                      </th>
                      <th scope="col" class="py-2.5 px-3 min-w-[200px]">Annotation / Term</th>
                      <th scope="col" class="py-2.5 px-3 text-right whitespace-nowrap">Search Volume</th>
                      <th scope="col" class="py-2.5 px-3 whitespace-nowrap">Category Tree</th>
                      <th scope="col" class="py-2.5 px-3 text-right whitespace-nowrap">SERP Pins</th>
                      <th scope="col" class="py-2.5 px-3 text-right whitespace-nowrap">24h Velocity</th>
                    </tr>
                  </thead>
                  <tbody class="divide-y kw-d">
                    <template x-for="row in kwTaxPaginatedRows" :key="row.slug">
                      <tr class="hover:bg-slate-50 dark:hover:bg-slate-900/60 transition">
                        <td class="py-2.5 px-3 text-center">
                          <input type="checkbox" :aria-label="'Select ' + decodeText(row.label)" :checked="kwTaxSelectedSlugs.includes(row.slug)" @change="kwTaxToggleSelect(row.slug)"
                                 class="w-3.5 h-3.5 rounded text-slate-900 border-slate-300 dark:border-slate-700">
                        </td>
                        <td class="py-2.5 px-3">
                          <div class="flex flex-col gap-1">
                            <div class="flex items-center gap-1.5 flex-wrap">
                              <span class="font-semibold kw-i leading-snug" x-text="decodeText(row.label)"></span>
                              <template x-if="row.is_tracked">
                                <span class="px-1.5 py-0.2 rounded text-[9px] font-semibold kw-em kw-n">Tracked</span>
                              </template>
                            </div>
                            <div class="flex items-center gap-1 flex-wrap text-[9px] kw-n">
                              <template x-for="src in row.sources" :key="row.slug + '-' + src">
                                <span class="px-1.5 py-0.2 rounded kw-p" x-text="kwTaxFormatSourceLabel(src)"></span>
                              </template>
                            </div>
                          </div>
                        </td>
                        <td class="py-2.5 px-3 text-right whitespace-nowrap kw-n">
                          <span :class="sharedMatrixVolumeIsMapped(row.search_volume, row.taxonomy_status) ? 'font-semibold kw-i' : 'inline-flex px-1.5 py-0.5 rounded text-[10px] font-sans font-medium kw-p'"
                                x-text="formatSharedMatrixVolume(row.search_volume, row.taxonomy_status)"></span>
                        </td>
                        <td class="py-2.5 px-3 max-w-[160px]">
                          <template x-if="row.category_tree">
                            <button type="button" @click="setKeywordTreeFilter(row.category_tree)" :title="decodeText(row.category_tree)"
                                    :class="kwTaxTreeFilter === row.category_tree ? 'kw-pri border-slate-900 dark:border-slate-100' : 'kw-p hover:border-slate-400'"
                                    class="inline-flex items-center max-w-full px-2 py-0.5 rounded-md text-[10px] font-medium border truncate transition cursor-pointer kw-rf"
                                    x-text="sharedMatrixTreeLeaf(row.category_tree)"></button>
                          </template>
                          <template x-if="!row.category_tree"><span class="text-[11px] kw-n kw-m">&mdash;</span></template>
                        </td>
                        <td class="py-2.5 px-3 text-right whitespace-nowrap kw-n">
                          <span class="font-semibold kw-i" x-text="row.pin_count > 0 ? row.pin_count : '—'"></span>
                        </td>
                        <td class="py-2.5 px-3 text-right whitespace-nowrap kw-n">
                          <span class="inline-flex px-2 py-0.5 rounded text-[11px] font-semibold"
                                :class="row.daily_save_velocity !== null && row.daily_save_velocity > 0 ? 'kw-em' : 'kw-p'"
                                x-text="formatSharedMatrixVelocity(row.daily_save_velocity)"></span>
                        </td>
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
          </section>

        </div>`;
}
