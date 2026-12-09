/**
 * Shared Master-Detail Visual Annotations & Intent Matrix — SSR View (< 240 LOC)
 * Calm Slate V6 12-col Master-Detail Card (7-col Pattern Table + 5-col Sticky Inspector).
 */
const FOCUS = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400';
const VEL_POS = 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800';
const VEL_ZERO = 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400';
const TAB_ACT = 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold border-slate-900 dark:border-slate-100';
const TAB_IDLE = 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-400 border-slate-200 dark:border-slate-800 hover:text-slate-900 dark:hover:text-slate-100';
const TREE_ACT = 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 border-slate-900 dark:border-slate-100';
const TREE_IDLE = 'bg-slate-50 dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:border-slate-400';

function escapeHtmlAttr(val) {
  return String(val ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export function renderVisualAnnotationsMatrixHtml(options = {}) {
  const containerId = String(options.id || 'shared-visual-annotations-matrix').replace(/[^a-zA-Z0-9_-]/g, '') || 'shared-visual-annotations-matrix';
  const title = escapeHtmlAttr(options.title || 'Visual Annotations & Intent Matrix');
  const subtitle = escapeHtmlAttr(options.subtitle || 'Select a visual pattern on the left to inspect matching pins, 24h velocity, search volume, and taxonomy.');

  return `      <!-- SHARED MASTER-DETAIL VISUAL ANNOTATIONS & INTENT MATRIX -->
      <section id="${containerId}" x-init="syncSharedMatrixSelection()" aria-label="${title}"
               class="p-5 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-4 shadow-xs shared-annotations-hub">
        <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-slate-200 dark:border-slate-800">
          <div class="flex items-center gap-3 min-w-0">
            <div class="w-9 h-9 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 flex items-center justify-center shrink-0">
              <i data-lucide="sparkles" class="w-4 h-4" aria-hidden="true"></i>
            </div>
            <div class="min-w-0">
              <div class="flex items-center gap-2 flex-wrap">
                <h3 class="text-sm font-bold text-slate-900 dark:text-slate-100 tracking-tight">${title}</h3>
                <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-mono tabular-nums font-medium bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 border border-slate-200 dark:border-slate-700">
                  <i data-lucide="clock" class="w-3 h-3 shrink-0" aria-hidden="true"></i>
                  <span x-text="formatSharedMatrixUpdated()"></span>
                </span>
              </div>
              <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">${subtitle}</p>
            </div>
          </div>
          <div class="flex items-center gap-2 flex-wrap">
            <template x-if="sharedMatrixTreeFilter">
              <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900">
                <i data-lucide="git-branch" class="w-3 h-3 shrink-0" aria-hidden="true"></i>
                <span class="max-w-[200px] truncate" :title="sharedMatrixTreeFilter" x-text="'Tree: ' + sharedMatrixTreeLeaf(sharedMatrixTreeFilter)"></span>
                <button type="button" @click="handleSharedMatrixTreeClick(sharedMatrixTreeFilter)" aria-label="Clear category tree filter" class="inline-flex items-center justify-center rounded p-0.5 hover:opacity-80 transition cursor-pointer ${FOCUS}">
                  <i data-lucide="x" class="w-3 h-3" aria-hidden="true"></i>
                </button>
              </span>
            </template>
          </div>
        </div>

        <div class="flex items-center justify-between gap-3 flex-wrap p-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs">
          <div role="tablist" aria-label="Visual annotations matrix tabs" class="flex items-center gap-1.5 flex-wrap font-mono tabular-nums">
            <template x-for="tab in getSharedMatrixTabs()" :key="tab.key">
              <button type="button" role="tab" :aria-selected="sharedMatrixTab === tab.key ? 'true' : 'false'" @click="setSharedMatrixTab(tab.key)"
                      :class="sharedMatrixTab === tab.key ? '${TAB_ACT}' : '${TAB_IDLE}'"
                      class="px-3 py-1.5 rounded-lg border transition cursor-pointer inline-flex items-center gap-1.5 ${FOCUS}">
                <span class="font-sans" x-text="tab.label"></span>
                <span class="px-1.5 py-0.2 rounded text-[10px] font-mono tabular-nums" :class="sharedMatrixTab === tab.key ? 'bg-white/20 text-white dark:bg-slate-900/15 dark:text-slate-900' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400'" x-text="tab.count"></span>
              </button>
            </template>
          </div>
          <div class="flex items-center gap-2 flex-wrap">
            <div class="relative">
              <input type="text" x-model="sharedMatrixSearch" @input="syncSharedMatrixSelection()" aria-label="Filter visual annotation patterns" placeholder="Filter patterns..."
                     class="px-3 py-1.5 pl-8 rounded-lg text-xs bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:border-slate-400 w-44">
              <i data-lucide="search" class="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2 pointer-events-none" aria-hidden="true"></i>
            </div>
            <select x-model="sharedMatrixSort" @change="syncSharedMatrixSelection()" aria-label="Sort visual annotation patterns"
                    class="px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-800 dark:text-slate-200 text-xs cursor-pointer ${FOCUS}">
              <option value="velocity">Sort: 24h Daily Velocity (+X/d)</option>
              <option value="frequency">Sort: Pin Count</option>
              <option value="volume">Sort: Search Volume</option>
              <option value="saves">Sort: Avg Saves</option>
            </select>
          </div>
        </div>

        <div class="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          <!-- Left 7-Col Master Pattern Table -->
          <div class="lg:col-span-7 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 overflow-hidden">
            <div x-show="_sharedMatrixSource().loading" class="p-4 space-y-2.5 animate-pulse">
              <template x-for="i in 4" :key="i"><div class="h-9 rounded-lg bg-slate-100 dark:bg-slate-800"></div></template>
            </div>
            <div x-show="!_sharedMatrixSource().loading" class="overflow-x-auto max-h-[600px] overflow-y-auto">
              <table class="w-full text-left border-collapse">
                <thead class="sticky top-0 z-10 bg-slate-50 dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  <tr>
                    <th scope="col" class="px-3 py-2.5">Annotation / Pattern</th>
                    <th scope="col" class="px-3 py-2.5 text-right whitespace-nowrap">24h Velocity</th>
                    <th scope="col" class="px-3 py-2.5 text-right whitespace-nowrap">Search Volume</th>
                    <th scope="col" class="px-3 py-2.5 whitespace-nowrap">Category Tree</th>
                    <th scope="col" class="px-3 py-2.5 text-right whitespace-nowrap">Pins / Avg Saves</th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-slate-100 dark:divide-slate-800/80 text-xs">
                  <template x-for="row in getSharedMatrixRows()" :key="row.key">
                    <tr @click="selectSharedMatrixRow(row)" @keydown.enter.prevent="selectSharedMatrixRow(row)" @keydown.space.prevent="selectSharedMatrixRow(row)" tabindex="0"
                        :aria-selected="getSelectedSharedMatrixRow()?.key === row.key ? 'true' : 'false'"
                        :class="getSelectedSharedMatrixRow()?.key === row.key ? 'bg-slate-100 dark:bg-slate-800/80' : 'hover:bg-slate-50 dark:hover:bg-slate-900/60'"
                        class="transition-colors cursor-pointer ${FOCUS}">
                      <td class="px-3 py-2.5 align-top">
                        <div class="flex flex-col gap-1 min-w-[170px]">
                          <div class="flex items-center gap-1.5 flex-wrap">
                            <span class="font-semibold text-slate-900 dark:text-slate-100 leading-snug" x-text="sharedMatrixDecode(row.label)"></span>
                            <template x-if="row.kw_count > 0">
                              <span class="px-1.5 py-0.2 rounded text-[10px] font-mono tabular-nums font-medium bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700" x-text="row.kw_count + ' kw'"></span>
                            </template>
                          </div>
                          <template x-if="row.tags && row.tags.length > 0">
                            <div class="flex items-center gap-1 flex-wrap">
                              <template x-for="(tg, tgIdx) in row.tags" :key="row.key + '-t-' + tgIdx">
                                <button type="button" @click.stop="sharedMatrixToggleTagSearch(tg)" :title="'Filter by ' + sharedMatrixDecode(tg)"
                                        class="px-1.5 py-0.2 rounded text-[10px] bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 hover:border-slate-400 dark:hover:border-slate-600 transition cursor-pointer" x-text="sharedMatrixDecode(tg)"></button>
                              </template>
                            </div>
                          </template>
                        </div>
                      </td>
                      <td class="px-3 py-2.5 text-right align-top whitespace-nowrap">
                        <span class="inline-flex px-2 py-0.5 rounded text-[11px] font-mono tabular-nums font-semibold" :class="row.velocity !== null && row.velocity > 0 ? '${VEL_POS}' : '${VEL_ZERO}'" x-text="formatSharedMatrixVelocity(row.velocity)"></span>
                      </td>
                      <td class="px-3 py-2.5 text-right align-top whitespace-nowrap font-mono tabular-nums">
                        <span :class="sharedMatrixVolumeIsMapped(row.search_volume, row.taxonomy_status) ? 'text-xs font-semibold text-slate-900 dark:text-slate-100' : 'inline-flex px-1.5 py-0.5 rounded text-[10px] font-sans font-medium bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400'" x-text="formatSharedMatrixVolume(row.search_volume, row.taxonomy_status)"></span>
                      </td>
                      <td class="px-3 py-2.5 align-top max-w-[160px]">
                        <template x-if="row.category_tree">
                          <button type="button" @click.stop="handleSharedMatrixTreeClick(row.category_tree)" :title="sharedMatrixDecode(row.category_tree)" :class="sharedMatrixTreeFilter === row.category_tree ? '${TREE_ACT}' : '${TREE_IDLE}'"
                                  class="inline-flex items-center max-w-full px-2 py-0.5 rounded-md text-[10px] font-medium border truncate transition cursor-pointer" x-text="sharedMatrixTreeLeaf(row.category_tree)"></button>
                        </template>
                        <template x-if="!row.category_tree"><span class="text-[11px] font-mono text-slate-400 dark:text-slate-500">&mdash;</span></template>
                      </td>
                      <td class="px-3 py-2.5 text-right align-top whitespace-nowrap font-mono tabular-nums">
                        <div class="text-xs font-semibold text-slate-900 dark:text-slate-100" x-text="sharedMatrixFormatCount(row.pin_count) + ' pins'"></div>
                        <div class="text-[10px] text-slate-500 dark:text-slate-400" x-text="sharedMatrixFormatCount(row.avg_saves) + ' avg'"></div>
                      </td>
                    </tr>
                  </template>
                </tbody>
              </table>
              <div x-show="getSharedMatrixRows().length === 0" class="p-8 text-center text-xs text-slate-500 dark:text-slate-400">No annotation patterns match the active filter.</div>
            </div>
          </div>

          <!-- Right 5-Col Sticky Matching Pins Inspector -->
          <div class="lg:col-span-5 sticky top-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 overflow-hidden flex flex-col">
            <template x-if="getSelectedSharedMatrixRow()">
              <div class="flex flex-col">
                <div class="p-4 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-2.5">
                  <div class="flex items-start justify-between gap-2">
                    <h4 class="text-sm font-bold text-slate-900 dark:text-slate-100 leading-snug break-words" x-text="sharedMatrixDecode(getSelectedSharedMatrixRow().label)"></h4>
                    <div class="flex items-center gap-1.5 shrink-0">
                      <button type="button" @click="copySharedMatrixPattern(getSelectedSharedMatrixRow().label)" aria-label="Copy selected pattern" title="Copy pattern"
                              class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white dark:bg-slate-950 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-800 text-[11px] font-medium transition cursor-pointer ${FOCUS}">
                        <i data-lucide="copy" class="w-3 h-3 shrink-0" aria-hidden="true"></i><span>Copy</span>
                      </button>
                      <template x-if="sharedMatrixHasFilterAction()">
                        <button type="button" @click="sharedMatrixApplyFilter(getSelectedSharedMatrixRow())"
                                class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-[11px] font-semibold transition cursor-pointer ${FOCUS}">
                          <i data-lucide="filter" class="w-3 h-3 shrink-0" aria-hidden="true"></i><span>Filter</span>
                        </button>
                      </template>
                    </div>
                  </div>
                  <div class="flex items-center gap-1.5 flex-wrap text-[11px] font-mono tabular-nums">
                    <span class="px-2 py-0.5 rounded font-semibold" :class="getSelectedSharedMatrixRow().velocity !== null && getSelectedSharedMatrixRow().velocity > 0 ? '${VEL_POS}' : '${VEL_ZERO}'" x-text="formatSharedMatrixVelocity(getSelectedSharedMatrixRow().velocity)"></span>
                    <span class="px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700" x-text="'Vol: ' + formatSharedMatrixVolume(getSelectedSharedMatrixRow().search_volume, getSelectedSharedMatrixRow().taxonomy_status)"></span>
                    <template x-if="getSelectedSharedMatrixRow().category_tree">
                      <button type="button" @click="handleSharedMatrixTreeClick(getSelectedSharedMatrixRow().category_tree)" :title="sharedMatrixDecode(getSelectedSharedMatrixRow().category_tree)"
                              class="px-2 py-0.5 rounded bg-white dark:bg-slate-950 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-800 hover:border-slate-400 font-sans text-[10px] truncate max-w-[200px] cursor-pointer" x-text="sharedMatrixTreeLeaf(getSelectedSharedMatrixRow().category_tree)"></button>
                    </template>
                  </div>
                </div>

                <div x-show="sharedMatrixInspectorLoading" class="p-3.5 grid grid-cols-1 sm:grid-cols-2 gap-3 animate-pulse">
                  <template x-for="i in 4" :key="i"><div class="h-28 rounded-xl bg-slate-200 dark:bg-slate-800"></div></template>
                </div>

                <div x-show="!sharedMatrixInspectorLoading && sharedMatrixInspectorPins.length > 0" class="p-3.5 grid grid-cols-1 sm:grid-cols-2 gap-3 max-h-[540px] overflow-y-auto">
                  <template x-for="(pin, pIdx) in sharedMatrixInspectorPins" :key="(pin.pin_id || 'p') + '-' + pIdx">
                    <article class="p-2.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 flex flex-col justify-between gap-2">
                      <div class="flex items-start gap-2.5">
                        <a :href="sharedMatrixPinHref(pin)" :target="sharedMatrixIsInternalPin(pin) ? null : '_blank'" :rel="sharedMatrixIsInternalPin(pin) ? null : 'noopener noreferrer'"
                           :aria-label="sharedMatrixDecode(pin.title || ('Pin ' + (pin.pin_id || '')))"
                           class="w-12 h-16 rounded-lg overflow-hidden border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-800 shrink-0 block">
                          <template x-if="sharedMatrixPinThumbUrl(pin)">
                            <img :src="sharedMatrixPinThumbUrl(pin)" alt="" class="w-full h-full object-cover" loading="lazy" onerror="if(window.handlePinImgError){window.handlePinImgError(this)}else{this.onerror=null}">
                          </template>
                          <template x-if="!sharedMatrixPinThumbUrl(pin)">
                            <div class="w-full h-full flex items-center justify-center"><i data-lucide="image" class="w-4 h-4 text-slate-400" aria-hidden="true"></i></div>
                          </template>
                        </a>
                        <div class="flex flex-col gap-1 min-w-0 flex-1">
                          <a :href="sharedMatrixPinHref(pin)" :target="sharedMatrixIsInternalPin(pin) ? null : '_blank'" :rel="sharedMatrixIsInternalPin(pin) ? null : 'noopener noreferrer'"
                             class="text-xs font-semibold text-slate-900 dark:text-slate-100 hover:underline line-clamp-2 leading-snug" x-text="sharedMatrixDecode(pin.title || (pin.pin_id ? ('Pin #' + pin.pin_id) : 'Untitled Pin'))"></a>
                          <div class="flex items-center gap-1 flex-wrap font-mono tabular-nums text-[10px]">
                            <span class="px-1.5 py-0.2 rounded font-semibold" :class="(pin.daily_save_velocity ?? pin.effective_velocity) != null && Number(pin.daily_save_velocity ?? pin.effective_velocity) > 0 ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : '${VEL_ZERO}'" x-text="formatSharedMatrixVelocity(pin.daily_save_velocity ?? pin.effective_velocity)"></span>
                            <span class="text-slate-500 dark:text-slate-400" x-text="sharedMatrixFormatCount(pin.save_count) + ' saves'"></span>
                          </div>
                        </div>
                      </div>
                      <div class="pt-1.5 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between gap-1.5 text-[10px] font-mono tabular-nums">
                        <template x-if="sharedMatrixPinBadge(pin)"><span class="px-1.5 py-0.2 rounded bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 truncate max-w-[110px]" x-text="sharedMatrixPinBadge(pin)"></span></template>
                        <template x-if="!sharedMatrixPinBadge(pin)"><span class="text-slate-400 dark:text-slate-500">&mdash;</span></template>
                        <a :href="sharedMatrixPinHref(pin)" :target="sharedMatrixIsInternalPin(pin) ? null : '_blank'" :rel="sharedMatrixIsInternalPin(pin) ? null : 'noopener noreferrer'"
                           class="inline-flex items-center gap-0.5 text-slate-700 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white font-semibold shrink-0">
                          <span x-text="sharedMatrixIsInternalPin(pin) ? 'Dossier' : 'Pinterest'"></span>
                          <i data-lucide="arrow-up-right" class="w-3 h-3" aria-hidden="true"></i>
                        </a>
                      </div>
                    </article>
                  </template>
                </div>

                <div x-show="!sharedMatrixInspectorLoading && sharedMatrixInspectorPins.length === 0" class="p-8 text-center text-xs text-slate-500 dark:text-slate-400">No matching pins found for this pattern.</div>
              </div>
            </template>
            <div x-show="!getSelectedSharedMatrixRow()" class="p-10 text-center text-xs text-slate-500 dark:text-slate-400">Select a visual pattern on the left to inspect matching pins.</div>
          </div>
        </div>
      </section>`;
}
