/**
 * SERP Studio Intelligence — Visual Anchors Suite (Cloud / Cards / Table)
 */
export function renderSerpStudioAnchorsSuite() {
  return `          <!-- Visual Anchors Suite -->
          <div class="space-y-4 pt-3 border-t border-slate-200 dark:border-slate-800">
            <div class="flex flex-col md:flex-row md:items-center justify-between gap-3">
              <div>
                <div class="flex items-center space-x-2">
                  <h4 class="text-xs font-semibold uppercase tracking-wider text-slate-900 dark:text-slate-100 font-mono tabular-nums">Computer Vision Signals & Visual Anchors</h4>
                  <span class="px-2 py-0.5 rounded-full text-[10px] font-mono tabular-nums font-semibold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700"
                        x-text="filteredAnchorsList().length + ' anchors'"></span>
                </div>
                <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">Semantic visual annotations across ranking pins. Click any anchor to filter the SERP matrix.</p>
              </div>

              <div class="flex items-center gap-2 flex-wrap">
                <div class="relative">
                  <input type="text" x-model="anchorsSearch" @input="anchorsPage = 1" aria-label="Filter visual anchors"
                         placeholder="Filter anchors..."
                         class="px-3 py-1.5 pl-8 rounded-xl text-xs bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-slate-400/40 w-44 sm:w-52">
                  <i data-lucide="search" class="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2 pointer-events-none"></i>
                  <button type="button" x-show="anchorsSearch" @click="anchorsSearch = ''; anchorsPage = 1" aria-label="Clear anchor search"
                          class="absolute right-2.5 top-1.5 text-xs text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer">
                    <i data-lucide="x" class="w-3 h-3"></i>
                  </button>
                </div>

                <!-- Tier Filter Pills -->
                <div class="flex items-center p-0.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-xs font-mono tabular-nums">
                  <button type="button" @click="anchorsTier = 'all'; anchorsPage = 1"
                          :class="anchorsTier === 'all' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'"
                          class="px-2 py-1 rounded-lg transition cursor-pointer">
                    All
                  </button>
                  <button type="button" @click="anchorsTier = 'high'; anchorsPage = 1"
                          :class="anchorsTier === 'high' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'"
                          class="px-2 py-1 rounded-lg transition cursor-pointer" title="Anchors present on >= 10 pins">
                    High (&gt;=10)
                  </button>
                  <button type="button" @click="anchorsTier = 'core'; anchorsPage = 1"
                          :class="anchorsTier === 'core' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'"
                          class="px-2 py-1 rounded-lg transition cursor-pointer" title="Anchors present on >= 5 pins">
                    Core (&gt;=5)
                  </button>
                </div>

                <!-- View Switcher -->
                <div class="flex items-center p-0.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-xs font-mono tabular-nums">
                  <button type="button" @click="anchorsView = 'cloud'"
                          :class="anchorsView === 'cloud' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'"
                          class="px-2.5 py-1 rounded-lg transition flex items-center gap-1.5 cursor-pointer">
                    <i data-lucide="cloud" class="w-3.5 h-3.5 shrink-0"></i>
                    <span>Cloud</span>
                  </button>
                  <button type="button" @click="anchorsView = 'cards'"
                          :class="anchorsView === 'cards' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'"
                          class="px-2.5 py-1 rounded-lg transition flex items-center gap-1.5 cursor-pointer">
                    <i data-lucide="layers" class="w-3.5 h-3.5 shrink-0"></i>
                    <span>Cards</span>
                  </button>
                  <button type="button" @click="anchorsView = 'table'"
                          :class="anchorsView === 'table' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'"
                          class="px-2.5 py-1 rounded-lg transition flex items-center gap-1.5 cursor-pointer">
                    <i data-lucide="bar-chart-3" class="w-3.5 h-3.5 shrink-0"></i>
                    <span>Table</span>
                  </button>
                </div>
              </div>
            </div>

            <!-- VIEW 1: CLOUD -->
            <div x-show="anchorsView === 'cloud' && filteredAnchorsList().length > 0"
                 class="p-5 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-3">
              <div class="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums pb-2 border-b border-slate-200 dark:border-slate-800">
                <span>Weighted Semantic Cloud</span>
                <span>Click any tag to filter SERP</span>
              </div>
              <div class="flex flex-wrap gap-2 items-center justify-center py-3">
                <template x-for="anchor in filteredAnchorsList().slice(0, 120)" :key="anchor.tag">
                  <button type="button" @click="filterByVisualTag(anchor.tag)"
                          class="rounded-xl font-semibold transition cursor-pointer flex items-center gap-1.5 border"
                          :class="activeVisualTagFilter === anchor.tag.toLowerCase()
                            ? 'px-3 py-1 text-xs bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100'
                            : (anchor.count >= 20
                              ? 'px-3.5 py-1.5 text-sm bg-slate-100 dark:bg-slate-800 text-slate-900 dark:text-slate-100 border-slate-300 dark:border-slate-700 hover:bg-slate-200 dark:hover:bg-slate-700'
                              : (anchor.count >= 8
                                ? 'px-3 py-1 text-xs bg-slate-50 dark:bg-slate-950 text-slate-800 dark:text-slate-200 border-slate-200 dark:border-slate-800 hover:border-slate-400'
                                : 'px-2.5 py-0.5 text-[11px] bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-400 border-slate-200 dark:border-slate-800 hover:border-slate-400'))">
                    <span x-text="'#' + decodeText(anchor.tag)"></span>
                    <span class="text-[9px] font-mono tabular-nums opacity-75 px-1 rounded bg-slate-200/80 dark:bg-slate-800" x-text="anchor.count"></span>
                  </button>
                </template>
              </div>
            </div>

            <!-- VIEW 2: CARDS -->
            <div x-show="anchorsView === 'cards' && filteredAnchorsList().length > 0" class="space-y-4">
              <div class="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
                <template x-for="(anchor, idx) in filteredAnchorsList().slice(0, anchorsLimit)" :key="anchor.tag">
                  <button type="button" @click="filterByVisualTag(anchor.tag)"
                          class="p-2.5 rounded-xl bg-white dark:bg-slate-900 border text-left hover:border-slate-400 dark:hover:border-slate-600 transition cursor-pointer flex flex-col justify-between"
                          :class="activeVisualTagFilter === anchor.tag.toLowerCase() ? 'border-slate-900 dark:border-slate-100 ring-1 ring-slate-900 dark:ring-slate-100' : 'border-slate-200 dark:border-slate-800'">
                    <div class="flex items-center justify-between text-[10px] font-mono tabular-nums text-slate-500 dark:text-slate-400 mb-1">
                      <span x-text="'#' + (idx + 1)"></span>
                      <span class="font-semibold text-slate-800 dark:text-slate-200" x-text="anchor.count + ' pins'"></span>
                    </div>
                    <div class="text-xs font-semibold text-slate-900 dark:text-slate-100 capitalize truncate" x-text="decodeText(anchor.tag)"></div>
                  </button>
                </template>
              </div>

              <div class="flex items-center justify-between p-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-xs">
                <span class="font-mono tabular-nums text-slate-500 dark:text-slate-400"
                      x-text="'Showing ' + Math.min(anchorsLimit, filteredAnchorsList().length) + ' of ' + filteredAnchorsList().length + ' anchors'"></span>
                <div class="flex items-center gap-2 font-mono tabular-nums">
                  <button type="button" x-show="anchorsLimit < filteredAnchorsList().length" @click="anchorsLimit += 36"
                          class="px-3 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300 font-semibold transition cursor-pointer">
                    Show +36
                  </button>
                  <button type="button" x-show="anchorsLimit < filteredAnchorsList().length" @click="anchorsLimit = filteredAnchorsList().length"
                          class="px-3 py-1 rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white font-semibold transition cursor-pointer">
                    Show All (<span x-text="filteredAnchorsList().length"></span>)
                  </button>
                  <button type="button" x-show="anchorsLimit > 24" @click="anchorsLimit = 24"
                          class="px-3 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-400 font-semibold transition cursor-pointer">
                    Collapse
                  </button>
                </div>
              </div>
            </div>

            <!-- VIEW 3: TABLE -->
            <div x-show="anchorsView === 'table' && filteredAnchorsList().length > 0" class="space-y-3">
              <div class="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
                <table class="w-full text-left text-xs font-mono tabular-nums">
                  <thead class="bg-slate-50 dark:bg-slate-950 border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400 uppercase text-[10px]">
                    <tr>
                      <th class="p-3 w-16 text-center">Rank</th>
                      <th class="p-3">Visual Anchor Tag</th>
                      <th class="p-3">Frequency</th>
                      <th class="p-3">SERP Share</th>
                      <th class="p-3 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-slate-200 dark:divide-slate-800 text-slate-700 dark:text-slate-300">
                    <template x-for="(anchor, idx) in paginatedAnchorsTable()" :key="anchor.tag">
                      <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition">
                        <td class="p-3 text-center text-slate-500" x-text="'#' + (((anchorsPage - 1) * anchorsPageSize) + idx + 1)"></td>
                        <td class="p-3">
                          <button type="button" @click="filterByVisualTag(anchor.tag)"
                                  class="font-semibold text-slate-900 dark:text-slate-100 hover:underline cursor-pointer flex items-center gap-1.5 text-left capitalize">
                            <i data-lucide="tag" class="w-3.5 h-3.5 text-slate-400 shrink-0"></i>
                            <span x-text="decodeText(anchor.tag)"></span>
                          </button>
                        </td>
                        <td class="p-3">
                          <div class="flex items-center gap-2">
                            <div class="w-24 bg-slate-100 dark:bg-slate-800 rounded-full h-1.5 overflow-hidden">
                              <div class="h-full rounded-full bg-slate-700 dark:bg-slate-300"
                                   :style="'width: ' + Math.min(100, Math.round((anchor.count / (coreAnchorsList[0]?.count || 1)) * 100)) + '%'"></div>
                            </div>
                            <span class="font-semibold text-slate-900 dark:text-slate-100" x-text="anchor.count + ' pins'"></span>
                          </div>
                        </td>
                        <td class="p-3 text-slate-500 dark:text-slate-400"
                            x-text="((anchor.count / (totalAnalyzedPinsCount || 1)) * 100).toFixed(1) + '%'"></td>
                        <td class="p-3 text-right">
                          <button type="button" @click="filterByVisualTag(anchor.tag)"
                                  class="px-2.5 py-1 rounded-lg text-xs font-semibold transition cursor-pointer border"
                                  :class="activeVisualTagFilter === anchor.tag.toLowerCase() ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100' : 'bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700'">
                            <span x-text="activeVisualTagFilter === anchor.tag.toLowerCase() ? 'Filtered' : 'Filter Pins'"></span>
                          </button>
                        </td>
                      </tr>
                    </template>
                  </tbody>
                </table>
              </div>

              <div class="flex items-center justify-between p-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-xs font-mono tabular-nums">
                <span class="text-slate-500 dark:text-slate-400"
                      x-text="'Page ' + anchorsPage + ' of ' + totalAnchorsPages() + ' (' + filteredAnchorsList().length + ' anchors)'"></span>
                <div class="flex items-center gap-1.5">
                  <button type="button" :disabled="anchorsPage <= 1" @click="anchorsPage--" class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 disabled:opacity-40 cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800 transition">Prev</button>
                  <span class="px-2 py-1 font-semibold text-slate-700 dark:text-slate-300" x-text="anchorsPage + ' / ' + totalAnchorsPages()"></span>
                  <button type="button" :disabled="anchorsPage >= totalAnchorsPages()" @click="anchorsPage++" class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 disabled:opacity-40 cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800 transition">Next</button>
                </div>
              </div>
            </div>

            <div x-show="filteredAnchorsList().length === 0" class="py-8 text-center text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
              No visual anchors match the current filter.
            </div>
          </div>`;
}
