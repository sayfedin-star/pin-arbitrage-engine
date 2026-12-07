/**
 * Campaign Overview — Visual Annotations, Intent Matrix & Color Studio (Calm Slate Monochrome)
 */
export function getFoldersVisualMatrixHtml() {
  return `      <!-- SECTION 2: VISUAL ANNOTATIONS, INTENT MATRIX & COLOR STUDIO -->
      <div id="visual-crossover-hub" class="p-5 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-5 shadow-xs shared-annotations-hub">
        <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-slate-200 dark:border-slate-800">
          <div class="flex items-center space-x-3">
            <div class="w-9 h-9 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 flex items-center justify-center shrink-0">
              <i data-lucide="sparkles" class="w-4 h-4"></i>
            </div>
            <div>
              <div class="flex items-center space-x-2 flex-wrap gap-y-1">
                <h3 class="text-sm font-bold text-slate-900 dark:text-slate-100 tracking-tight">Visual Annotations &amp; Intent Matrix</h3>
                <span class="px-2 py-0.5 rounded-md text-[10px] font-mono tabular-nums font-medium bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 border border-slate-200 dark:border-slate-700"
                      x-text="powerPairs.length + ' Pairs · ' + powerTriplets.length + ' Triplets · ' + coreAnchorsList.length + ' Bridges'"></span>
              </div>
              <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">Select any tag pair, triplet, bridge, guided capsule, or swatch on the left to inspect matching cluster pins.</p>
            </div>
          </div>

          <div class="flex items-center gap-2 flex-wrap">
            <template x-if="activeMatrixFilter">
              <button type="button" @click="clearMatrixFilter()" class="px-3 py-1.5 rounded-xl text-xs font-medium bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 transition cursor-pointer" x-text="'Clear Filter: ' + activeMatrixFilter.label"></button>
            </template>
            <button type="button" @click="copyAnnotations()" class="px-3 py-1.5 rounded-xl text-xs font-medium bg-white hover:bg-slate-50 dark:bg-slate-950 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-800 transition flex items-center gap-1.5 cursor-pointer">
              <i data-lucide="clipboard-list" class="w-3.5 h-3.5 text-slate-500 shrink-0"></i>
              <span>Copy Annotations</span>
            </button>
          </div>
        </div>

        <!-- 5-Tab Matrix Navigation Bar -->
        <div class="flex items-center justify-between gap-3 flex-wrap p-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs font-mono tabular-nums">
          <div role="tablist" aria-label="Visual annotation matrix views" class="flex items-center gap-1.5 flex-wrap">
            <button type="button" role="tab" :aria-selected="(visualHubTab === 'pairs' || visualHubTab === 'all') ? 'true' : 'false'" @click="switchMatrixTab('pairs')" :class="(visualHubTab === 'pairs' || visualHubTab === 'all') ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold' : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-400 border border-slate-200 dark:border-slate-800 hover:text-slate-900 dark:hover:text-slate-100'" class="px-3 py-1.5 rounded-lg transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400">
              Pairs (<span x-text="powerPairs.length"></span>)
            </button>
            <button type="button" role="tab" :aria-selected="visualHubTab === 'triplets' ? 'true' : 'false'" @click="switchMatrixTab('triplets')" :class="visualHubTab === 'triplets' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold' : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-400 border border-slate-200 dark:border-slate-800 hover:text-slate-900 dark:hover:text-slate-100'" class="px-3 py-1.5 rounded-lg transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400">
              Triplets (<span x-text="powerTriplets.length"></span>)
            </button>
            <button type="button" role="tab" :aria-selected="visualHubTab === 'anchors' ? 'true' : 'false'" @click="switchMatrixTab('anchors')" :class="visualHubTab === 'anchors' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold' : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-400 border border-slate-200 dark:border-slate-800 hover:text-slate-900 dark:hover:text-slate-100'" class="px-3 py-1.5 rounded-lg transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400">
              Bridges (<span x-text="coreAnchorsList.length"></span>)
            </button>
            <button type="button" role="tab" :aria-selected="visualHubTab === 'guided' ? 'true' : 'false'" @click="switchMatrixTab('guided')" :class="visualHubTab === 'guided' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold' : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-400 border border-slate-200 dark:border-slate-800 hover:text-slate-900 dark:hover:text-slate-100'" class="px-3 py-1.5 rounded-lg transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400">
              Capsules (<span x-text="(crossoverData?.guided_pivots || []).length"></span>)
            </button>
            <button type="button" role="tab" :aria-selected="visualHubTab === 'colors' ? 'true' : 'false'" @click="switchMatrixTab('colors')" :class="visualHubTab === 'colors' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold' : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-400 border border-slate-200 dark:border-slate-800 hover:text-slate-900 dark:hover:text-slate-100'" class="px-3 py-1.5 rounded-lg transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400">
              Colors (<span x-text="(crossoverData?.dominant_colors || []).length"></span>)
            </button>
          </div>

          <div class="flex items-center gap-2 flex-wrap">
            <template x-if="visualHubTab === 'anchors'">
              <div class="flex items-center gap-1 text-[11px]">
                <button type="button" @click="anchorsTier = 'all'; selectedMatrixIndex = 0" :class="anchorsTier === 'all' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold' : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-400 border border-slate-200 dark:border-slate-800'" class="px-2 py-1 rounded-lg cursor-pointer">All</button>
                <button type="button" @click="anchorsTier = 'universal'; selectedMatrixIndex = 0" :class="anchorsTier === 'universal' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold' : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-400 border border-slate-200 dark:border-slate-800'" class="px-2 py-1 rounded-lg cursor-pointer">Bridges (&ge;50%)</button>
                <button type="button" @click="anchorsTier = 'whales'; selectedMatrixIndex = 0" :class="anchorsTier === 'whales' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold' : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-400 border border-slate-200 dark:border-slate-800'" class="px-2 py-1 rounded-lg cursor-pointer">High (&ge;25)</button>
              </div>
            </template>

            <div class="relative">
              <input type="text" x-model="matrixSearch" @input="selectedMatrixIndex = 0" aria-label="Filter visual matrix patterns" placeholder="Filter patterns..."
                     class="px-3 py-1.5 pl-8 rounded-lg text-xs bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:border-slate-400 w-44 font-sans">
              <i data-lucide="search" class="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2 pointer-events-none"></i>
            </div>

            <select x-model="matrixSort" @change="selectedMatrixIndex = 0" aria-label="Sort visual matrix patterns" class="px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-800 dark:text-slate-200 text-xs font-sans cursor-pointer">
              <option value="velocity_desc">Sort: 24h Velocity</option>
              <option value="freq_desc">Sort: Pin Count</option>
              <option value="keywords_desc">Sort: Keyword Coverage</option>
              <option value="lift_desc">Sort: Synergy Lift</option>
              <option value="saves_desc">Sort: Combined Saves</option>
            </select>
          </div>
        </div>

        <!-- Master-Detail Split View -->
        <div class="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          <!-- Left Master List -->
          <div class="lg:col-span-5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 overflow-hidden flex flex-col">
            <div class="px-4 py-2.5 border-b border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 flex items-center justify-between text-[11px] font-mono tabular-nums text-slate-600 dark:text-slate-400 uppercase tracking-wider font-semibold">
              <span x-text="getActiveMatrixTitle()"></span>
              <span x-text="getActiveMatrixItems().length + ' items'"></span>
            </div>

            <div class="divide-y divide-slate-200 dark:divide-slate-800 max-h-[600px] overflow-y-auto">
              <template x-for="(item, mIdx) in getActiveMatrixItems().slice(0, matrixListLimit)" :key="item._key || mIdx">
                <div @click="selectMatrixItem(item, mIdx)"
                     tabindex="0" role="button"
                     @keydown.enter.prevent="selectMatrixItem(item, mIdx)"
                     @keydown.space.prevent="selectMatrixItem(item, mIdx)"
                     :class="isMatrixItemSelected(item, mIdx) ? 'bg-white dark:bg-slate-900 border-l-2 border-l-slate-900 dark:border-l-slate-100' : 'hover:bg-white/70 dark:hover:bg-slate-900/60 border-l-2 border-l-transparent'"
                     class="p-3.5 transition-colors cursor-pointer flex flex-col gap-2">
                  <div class="flex items-start justify-between gap-2">
                    <div class="flex items-center gap-1.5 min-w-0 flex-wrap">
                      <span class="text-[10px] font-mono tabular-nums text-slate-500 dark:text-slate-400" x-text="'#' + (mIdx + 1)"></span>

                      <template x-if="visualHubTab === 'pairs' || visualHubTab === 'all'">
                        <div class="flex items-center gap-1 flex-wrap text-xs font-semibold text-slate-900 dark:text-slate-100">
                          <span class="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700" x-text="decodeText(item.tag_a)"></span>
                          <span class="text-slate-400">+</span>
                          <span class="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700" x-text="decodeText(item.tag_b)"></span>
                        </div>
                      </template>

                      <template x-if="visualHubTab === 'triplets'">
                        <div class="flex items-center gap-1 flex-wrap text-[11px] font-semibold text-slate-900 dark:text-slate-100">
                          <template x-for="(tg, tIdx) in (item.tags || [])" :key="tg">
                            <div class="flex items-center gap-1">
                              <span x-show="tIdx > 0" class="text-slate-400">+</span>
                              <span class="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700" x-text="decodeText(tg)"></span>
                            </div>
                          </template>
                        </div>
                      </template>

                      <template x-if="visualHubTab === 'anchors'">
                        <div class="flex items-center gap-1.5 min-w-0">
                          <span class="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate" x-text="decodeText(item.tag)"></span>
                          <template x-if="item.overlap_percentage >= 50">
                            <span class="px-1.5 py-0.25 rounded text-[9px] font-mono tabular-nums bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700" x-text="item.overlap_percentage + '% SERPs'"></span>
                          </template>
                        </div>
                      </template>

                      <template x-if="visualHubTab === 'guided'">
                        <div class="flex items-center gap-2 min-w-0">
                          <span class="w-2.5 h-2.5 rounded-full shrink-0 border border-slate-300 dark:border-slate-700" :style="'background-color: ' + safeColor(item.dominant_color, '#64748b')"></span>
                          <span class="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate" x-text="decodeText(item.display_label || item.term)"></span>
                        </div>
                      </template>

                      <template x-if="visualHubTab === 'colors'">
                        <div class="flex items-center gap-2 min-w-0">
                          <span class="w-5 h-5 rounded-md shrink-0 border border-slate-300 dark:border-slate-700" :style="'background-color: ' + safeColor(item.hex, '#64748b')"></span>
                          <span class="text-xs font-semibold font-mono tabular-nums text-slate-900 dark:text-slate-100" x-text="item.hex"></span>
                        </div>
                      </template>
                    </div>

                    <span class="px-2 py-0.5 rounded text-[10px] font-mono tabular-nums font-semibold shrink-0"
                          :class="(item.total_velocity ?? item.velocity_gain) != null && Number(item.total_velocity ?? item.velocity_gain) > 0 ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400'"
                          x-text="formatVelocityPill(item.total_velocity ?? item.velocity_gain)"></span>
                  </div>

                  <div class="flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                    <div class="flex items-center gap-2 flex-wrap">
                      <span x-text="(item.keywords_count ?? item.keyword_count ?? item.shared_count ?? item.keyword_overlap_count ?? 0) + ' kw'"></span>
                      <span>&middot;</span>
                      <span class="text-slate-700 dark:text-slate-300 font-medium" x-text="(item.joint_count ?? item.pin_count ?? item.count ?? 0) + ' pins'"></span>
                      <template x-if="item.lift">
                        <span x-text="item.lift + 'x lift'"></span>
                      </template>
                    </div>
                    <template x-if="(item.total_saves || 0) > 0">
                      <span x-text="formatNumber(item.total_saves) + ' saves'"></span>
                    </template>
                  </div>
                </div>
              </template>

              <div x-show="getActiveMatrixItems().length === 0" class="p-8 text-center text-xs text-slate-500 font-mono">
                No visual patterns match the current filter.
              </div>
            </div>

            <div x-show="getActiveMatrixItems().length > 25" class="p-2.5 border-t border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 flex items-center justify-between text-[11px] font-mono tabular-nums">
              <span class="text-slate-500" x-text="Math.min(matrixListLimit, getActiveMatrixItems().length) + ' / ' + getActiveMatrixItems().length"></span>
              <div class="flex items-center gap-1.5">
                <button type="button" x-show="matrixListLimit < getActiveMatrixItems().length" @click="matrixListLimit += 30" class="px-2.5 py-1 rounded-lg bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 font-semibold cursor-pointer">+30 More</button>
                <button type="button" x-show="matrixListLimit > 30" @click="matrixListLimit = 30" class="px-2 py-1 rounded-lg bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300 cursor-pointer">Collapse</button>
              </div>
            </div>
          </div>

          <!-- Right Inspector Panel -->
          <div class="lg:col-span-7 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 overflow-hidden flex flex-col">
            <template x-if="getSelectedMatrixItem()">
              <div class="flex flex-col">
                <div class="p-4 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900 space-y-2.5">
                  <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                    <h4 class="text-sm font-bold text-slate-900 dark:text-slate-100 font-mono tabular-nums" x-text="decodeText(getMatrixItemLabel(getSelectedMatrixItem()))"></h4>
                    <div class="flex items-center gap-2 flex-wrap">
                      <button type="button" @click="applyMatrixFilter(getSelectedMatrixItem(), visualHubTab)" class="px-3 py-1.5 rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold font-mono tabular-nums cursor-pointer">
                        Filter Table (<span x-text="getTableMatchingPinsCount(getSelectedMatrixItem(), visualHubTab)"></span>)
                      </button>
                      <button type="button" @click="copyMatrixItemBlueprint(getSelectedMatrixItem(), visualHubTab)" class="px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-950 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-800 text-xs font-medium cursor-pointer">
                        Blueprint
                      </button>
                    </div>
                  </div>
                  <div class="flex items-center gap-2 flex-wrap text-[11px] font-mono tabular-nums text-slate-600 dark:text-slate-400">
                    <span class="px-2 py-0.5 rounded bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800" x-text="(getSelectedMatrixItem().keywords_count ?? getSelectedMatrixItem().keyword_count ?? getSelectedMatrixItem().shared_count ?? 0) + ' keywords'"></span>
                    <span class="px-2 py-0.5 rounded" :class="(getSelectedMatrixItem().total_velocity ?? getSelectedMatrixItem().velocity_gain) != null && Number(getSelectedMatrixItem().total_velocity ?? getSelectedMatrixItem().velocity_gain) > 0 ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400 font-semibold' : 'bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400'" x-text="formatVelocityPill(getSelectedMatrixItem().total_velocity ?? getSelectedMatrixItem().velocity_gain)"></span>
                  </div>
                </div>

                <div class="p-4 grid grid-cols-1 sm:grid-cols-2 gap-3 max-h-[540px] overflow-y-auto">
                  <template x-for="mp in getInspectorMatchingPins(getSelectedMatrixItem(), visualHubTab).slice(0, 24)" :key="mp.pin_id">
                    <div class="p-3 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 flex flex-col justify-between gap-2.5">
                      <div class="flex items-start gap-3">
                        <a :href="'/pin/' + mp.pin_id + '?folder_id=' + encodeURIComponent(activeFolder?.id || activeFolderId || '')" :aria-label="'Open Pin ' + mp.pin_id" class="w-14 h-20 rounded-lg overflow-hidden border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-800 shrink-0 block">
                          <template x-if="safeImg(mp.image_url)">
                            <img :src="safeImg(mp.image_url)" alt="" class="w-full h-full object-cover" loading="lazy" onerror="if(window.handlePinImgError){window.handlePinImgError(this)}else{this.onerror=null}">
                          </template>
                          <template x-if="!safeImg(mp.image_url)">
                            <div class="w-full h-full flex items-center justify-center"><i data-lucide="image" class="w-4 h-4 text-slate-400" aria-hidden="true"></i></div>
                          </template>
                        </a>
                        <div class="flex flex-col gap-1 min-w-0 flex-1">
                          <a :href="'/pin/' + mp.pin_id + '?folder_id=' + encodeURIComponent(activeFolder?.id || activeFolderId || '')" class="text-xs font-semibold text-slate-900 dark:text-slate-100 hover:underline line-clamp-2 leading-snug" x-text="decodeText(mp.title || ('Pin #' + mp.pin_id))"></a>
                          <div class="flex items-center gap-1.5 flex-wrap font-mono tabular-nums text-[10px]">
                            <span class="px-1.5 py-0.25 rounded font-semibold" :class="(mp.effective_velocity ?? mp.daily_save_velocity) != null && Number(mp.effective_velocity ?? mp.daily_save_velocity) > 0 ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400'" x-text="formatVelocityPill(mp.effective_velocity ?? mp.daily_save_velocity)"></span>
                            <span class="text-slate-500 dark:text-slate-400" x-text="(mp.save_count == null ? '—' : formatNumber(mp.save_count)) + ' saves'"></span>
                            <span class="text-slate-500 dark:text-slate-400" x-text="formatUniversalAge(mp.pin_age_days)"></span>
                          </div>
                          <div class="text-[10px] text-slate-500 dark:text-slate-400 truncate font-mono" x-text="mp.domain || 'Uploaded by user'"></div>
                        </div>
                      </div>
                      <div class="pt-2 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between text-[10px] font-mono">
                        <button type="button" @click="copyPinBlueprint(mp)" class="px-2 py-0.5 rounded bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 cursor-pointer">Blueprint</button>
                        <a :href="'/pin/' + mp.pin_id + '?folder_id=' + encodeURIComponent(activeFolder?.id || activeFolderId || '')" class="text-slate-900 dark:text-slate-100 hover:underline font-semibold">Open Dossier</a>
                      </div>
                    </div>
                  </template>
                </div>
              </div>
            </template>

            <div x-show="!getSelectedMatrixItem()" class="p-12 text-center text-xs text-slate-500 font-mono">
              Select a visual pattern on the left to inspect matching cluster pins.
            </div>
          </div>
        </div>
      </div>`;
}
