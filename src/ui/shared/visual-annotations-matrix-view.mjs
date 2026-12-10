/**
 * Shared Master-Detail Visual Annotations & Intent Matrix — SSR View (< 240 LOC)
 * Calm Slate V6 12-col Master-Detail Card (7-col Pattern Table + 5-col Sticky Inspector).
 * Zero O(N^2) x-for getter calls, capped reactive slice + "Show more", inline SVGs inside x-for,
 * and Pillar 4 minimalist right-pane pin cards (Pin Age, Creation Method, Provenance, 1 tag + +N).
 */
import { compactHtmlFragment } from '../shared-head.mjs';

function escapeHtmlAttr(val) {
  return String(val ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const S0 = 'viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"';
const SVG_BRANCH = `<svg class="w-3 h-3 shrink-0" ${S0}><line x1="6" y1="3" x2="6" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/></svg>`;
const SVG_X = `<svg class="w-3 h-3" ${S0}><path d="M18 6 6 18M6 6l12 12"/></svg>`;
const SVG_COPY = `<svg class="w-3 h-3 shrink-0" ${S0}><rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>`;
const SVG_FILTER = `<svg class="w-3 h-3 shrink-0" ${S0}><polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"/></svg>`;
const SVG_IMG = `<svg class="w-4 h-4 text-slate-400" ${S0}><rect width="18" height="18" x="3" y="3" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21"/></svg>`;
const SVG_ARROW = `<svg class="w-3 h-3 shrink-0" ${S0}><path d="M7 7h10v10M7 17 17 7"/></svg>`;

export function renderVisualAnnotationsMatrixHtml(options = {}) {
  const containerId = String(options.id || 'shared-visual-annotations-matrix').replace(/[^a-zA-Z0-9_-]/g, '') || 'shared-visual-annotations-matrix';
  const title = escapeHtmlAttr(options.title || 'Visual Annotations & Intent Matrix');
  const subtitle = escapeHtmlAttr(options.subtitle || 'Select a visual pattern on the left to inspect matching pins, 24h velocity, search volume, and taxonomy.');
  const kw = Boolean(options.useKwClasses);
  const F = kw ? 'kw-rf' : 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400';
  const B = kw ? 'kw-b' : 'border-slate-200 dark:border-slate-800';
  const S = kw ? 'kw-s' : 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800';
  const W = kw ? 'kw-w' : 'bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800';
  const P = kw ? 'kw-p' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700';
  const I = kw ? 'kw-i' : 'text-slate-900 dark:text-slate-100';
  const T = kw ? 'kw-t' : 'text-slate-700 dark:text-slate-300';
  const M = kw ? 'kw-m' : 'text-slate-500 dark:text-slate-400';
  const N = kw ? 'kw-n' : 'font-mono tabular-nums';
  const PRI = kw ? 'kw-pri' : 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900';
  const BTN = kw ? 'kw-btn' : 'bg-white dark:bg-slate-950 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-800';
  const DIV = kw ? 'kw-d' : 'divide-slate-100 dark:divide-slate-800/80';

  return compactHtmlFragment(`<section id="${containerId}" x-init="syncSharedMatrixSelection()" aria-label="${title}" class="p-5 rounded-2xl ${S} space-y-4 shadow-xs shared-annotations-hub">
    <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b ${B}">
      <div class="flex items-center gap-3 min-w-0">
        <div class="w-9 h-9 rounded-xl ${P} flex items-center justify-center shrink-0"><i data-lucide="sparkles" class="w-4 h-4" aria-hidden="true"></i></div>
        <div class="min-w-0">
          <div class="flex items-center gap-2 flex-wrap">
            <h3 class="text-sm font-bold ${I} tracking-tight">${title}</h3>
            <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] ${N} font-medium ${P}"><i data-lucide="clock" class="w-3 h-3 shrink-0" aria-hidden="true"></i><span x-text="sharedMatrixUpdatedLabel"></span></span>
          </div>
          <p class="text-xs ${M} mt-0.5">${subtitle}</p>
        </div>
      </div>
      <div class="flex items-center gap-2 flex-wrap">
        <template x-if="sharedMatrixTreeFilter">
          <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium ${PRI}">
            ${SVG_BRANCH}
            <span class="break-words leading-snug" :title="sharedMatrixFilterLabel(sharedMatrixTreeFilter)" x-text="'Tree: ' + sharedMatrixFilterLabel(sharedMatrixTreeFilter)"></span>
            <button type="button" @click="handleSharedMatrixTreeClick(sharedMatrixTreeFilter)" aria-label="Clear tree filter" class="inline-flex rounded p-0.5 hover:opacity-80 cursor-pointer shrink-0 ${F}">${SVG_X}</button>
          </span>
        </template>
      </div>
    </div>

    <div class="flex items-center justify-between gap-3 flex-wrap p-2 rounded-xl ${W} text-xs">
      <div role="tablist" aria-label="Visual annotations matrix tabs" class="flex items-center gap-1.5 flex-wrap ${N}">
        <template x-for="tab in sharedMatrixTabs" :key="tab.key">
          <button type="button" role="tab" :aria-selected="sharedMatrixTab === tab.key ? 'true' : 'false'" @click="setSharedMatrixTab(tab.key)" :class="sharedMatrixTabCls(tab.key)" class="px-3 py-1.5 rounded-lg border transition cursor-pointer inline-flex items-center gap-1.5 ${F}">
            <span class="font-sans" x-text="tab.label"></span>
            <span class="px-1.5 py-0.2 rounded text-[10px] ${N}" :class="sharedMatrixTabBadgeCls(tab.key)" x-text="tab.count"></span>
          </button>
        </template>
      </div>
      <div class="flex items-center gap-2 flex-wrap">
        <div class="relative">
          <input type="text" x-model="sharedMatrixSearch" @input="onSharedMatrixFilterChange()" aria-label="Filter visual patterns" placeholder="Filter patterns…" class="px-3 py-1.5 pl-8 rounded-lg text-xs ${S} ${I} placeholder-slate-400 focus:outline-none focus:border-slate-400 w-44">
          <i data-lucide="search" class="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2 pointer-events-none" aria-hidden="true"></i>
        </div>
        <select x-model="sharedMatrixSort" @change="onSharedMatrixFilterChange()" aria-label="Sort visual patterns" class="px-2.5 py-1.5 rounded-lg ${S} ${T} text-xs cursor-pointer ${F}">
          <option value="velocity">Sort: 24h Daily Velocity (+X/d)</option>
          <option value="frequency">Sort: Pin Count</option>
          <option value="volume">Sort: Search Volume</option>
          <option value="saves">Sort: Avg Saves</option>
        </select>
      </div>
    </div>

    <div class="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
      <div class="lg:col-span-7 rounded-xl ${S} overflow-hidden">
        <div x-show="sharedMatrixLoading" class="p-4 space-y-2.5 animate-pulse"><template x-for="i in 4" :key="i"><div class="h-9 rounded-lg bg-slate-100 dark:bg-slate-800"></div></template></div>
        <div x-show="!sharedMatrixLoading" class="overflow-x-auto max-h-[600px] overflow-y-auto">
          <table class="w-full text-left border-collapse">
            <thead class="sticky top-0 z-10 ${W} border-b ${B} text-[10px] font-semibold uppercase tracking-wider ${M}">
              <tr>
                <th scope="col" class="px-2.5 py-2.5">Annotation / Pattern</th>
                <th scope="col" class="px-2.5 py-2.5 text-right whitespace-nowrap">24h Velocity</th>
                <th scope="col" class="px-2.5 py-2.5 text-right whitespace-nowrap">Volume</th>
                <th scope="col" class="px-2.5 py-2.5 whitespace-nowrap">Category Tree</th>
                <th scope="col" class="px-2.5 py-2.5 text-right whitespace-nowrap">Pins / Saves</th>
              </tr>
            </thead>
            <tbody class="divide-y ${DIV} text-xs">
              <template x-for="(row, rIdx) in sharedMatrixVisibleRows" :key="rIdx">
                <tr @click="selectSharedMatrixRow(row)" @keydown.enter.prevent="selectSharedMatrixRow(row)" @keydown.space.prevent="selectSharedMatrixRow(row)" tabindex="0" :aria-selected="sharedMatrixSelectedKey === row.key ? 'true' : 'false'" :class="sharedMatrixSelectedKey === row.key ? 'bg-slate-100 dark:bg-slate-800/80' : 'hover:bg-slate-50 dark:hover:bg-slate-900/60'" class="transition-colors cursor-pointer ${F}">
                  <td class="px-2.5 py-2.5 align-top">
                    <div class="min-w-[135px]">
                      <template x-if="row._isMultiTag">
                        <div class="flex items-center gap-1 flex-wrap">
                          <template x-for="(tg, tgIdx) in (row._tagsDecoded || [])" :key="tgIdx">
                            <span class="inline-flex items-center gap-1">
                              <span x-show="tgIdx > 0" class="text-[10px] font-bold ${M}" aria-hidden="true">+</span>
                              <button type="button" @click.stop="sharedMatrixToggleTagSearch(tg)" :title="'Filter by ' + tg" :class="sharedMatrixTagChipCls(tg)" class="px-1.5 py-0.5 rounded text-[11px] font-semibold border cursor-pointer ${F}" x-text="tg"></button>
                            </span>
                          </template>
                          <span x-show="row.kw_count > 0" class="px-1.5 py-0.2 rounded text-[10px] ${N} ${P}" x-text="row.kw_count + ' kw'"></span>
                        </div>
                      </template>
                      <template x-if="!row._isMultiTag">
                        <div class="flex items-center gap-1.5 flex-wrap">
                          <span class="font-semibold ${I} leading-snug" x-text="row._labelDecoded"></span>
                          <span x-show="row._modifierChip" class="px-1.5 py-0.2 rounded text-[10px] font-medium ${P}" x-text="row._modifierChip"></span>
                          <span x-show="row.kw_count > 0" class="px-1.5 py-0.2 rounded text-[10px] ${N} ${P}" x-text="row.kw_count + ' kw'"></span>
                          <button type="button" @click.stop="sharedMatrixHasFilterAction() ? sharedMatrixApplyFilter(row) : sharedMatrixToggleTagSearch(row._labelDecoded)" :aria-label="'Filter ' + row._labelDecoded" :title="'Filter ' + row._labelDecoded" class="inline-flex items-center justify-center w-5 h-5 rounded ${BTN} opacity-80 hover:opacity-100 shrink-0 ${F}">${SVG_FILTER}</button>
                        </div>
                      </template>
                    </div>
                  </td>
                  <td class="px-2.5 py-2.5 text-right align-top whitespace-nowrap"><span class="inline-flex px-2 py-0.5 rounded text-[11px] ${N} font-semibold" :class="sharedMatrixVelCls(row.velocity)" x-text="row._velDisplay"></span></td>
                  <td class="px-2.5 py-2.5 text-right align-top whitespace-nowrap ${N}"><span :class="sharedMatrixVolCls(row)" :title="row._isPeakTax ? ('Peak: ' + row._peakTagLabel) : null" x-text="row._volDisplay"></span></td>
                  <td class="px-2.5 py-2.5 align-top min-w-[135px]">
                    <div x-show="row._segs && row._segs.length > 0" class="flex flex-wrap gap-1 break-words leading-snug">
                      <template x-for="(seg, sIdx) in (row._segs || [])" :key="sIdx">
                        <span class="inline-flex items-center gap-1 max-w-full">
                          <span x-show="sIdx > 0" class="text-[10px] ${M}" aria-hidden="true">&rsaquo;</span>
                          <button type="button" @click.stop="handleSharedMatrixTreeClick(seg.branch_path)" :title="seg.branch_path" :class="sharedMatrixTreeCls(seg.branch_path)" class="px-1.5 py-0.5 rounded text-[10px] font-medium border break-words text-left cursor-pointer ${F}" x-text="seg.name"></button>
                        </span>
                      </template>
                    </div>
                    <button type="button" x-show="(!row._segs || row._segs.length === 0) && row._isStandalone" @click.stop="handleSharedMatrixTreeClick('__standalone__')" :class="sharedMatrixTreeCls('__standalone__')" class="inline-flex items-center px-2 py-0.5 rounded-md text-[10px] font-medium border cursor-pointer ${F}">Standalone</button>
                    <span x-show="(!row._segs || row._segs.length === 0) && !row._isStandalone" class="text-[11px] ${N} ${M}">&mdash;</span>
                    <div x-show="row._isPeakTax" class="mt-0.5 text-[10px] ${M} leading-tight break-words" :title="'Peak tag: ' + row._peakTagLabel" x-text="'Peak: ' + row._peakTagLabel"></div>
                  </td>
                  <td class="px-2.5 py-2.5 text-right align-top whitespace-nowrap ${N}">
                    <div class="text-xs font-semibold ${I}" x-text="row._pinCountDisplay + ' pins'"></div>
                    <div class="text-[10px] ${M}" x-text="row._avgSavesDisplay + ' avg'"></div>
                  </td>
                </tr>
              </template>
            </tbody>
          </table>
          <div x-show="sharedMatrixTotalFiltered > sharedMatrixVisibleRows.length" class="p-3 border-t ${B} ${W} flex items-center justify-between gap-2 text-xs">
            <span class="${N} ${M}" x-text="'Showing ' + sharedMatrixVisibleRows.length + ' of ' + sharedMatrixTotalFiltered + ' patterns'"></span>
            <button type="button" @click="sharedMatrixShowMore()" class="px-3 py-1 rounded-lg ${BTN} font-semibold cursor-pointer ${F}">Show more</button>
          </div>
          <div x-show="sharedMatrixTotalFiltered === 0" class="p-8 text-center text-xs ${M}">No annotation patterns match the active filter.</div>
        </div>
      </div>

      <div class="lg:col-span-5 sticky top-3 rounded-xl ${W} overflow-hidden flex flex-col">
        <template x-if="sharedMatrixSelectedRow">
          <div class="flex flex-col">
            <div class="p-4 border-b ${B} ${S} space-y-2.5">
              <div class="flex items-start justify-between gap-2">
                <div class="flex items-center gap-1.5 flex-wrap min-w-0">
                  <h4 class="text-sm font-bold ${I} leading-snug break-words" x-text="sharedMatrixSel._labelDecoded || sharedMatrixDecode(sharedMatrixSel.label)"></h4>
                  <template x-if="sharedMatrixSel._modifierChip"><span class="px-1.5 py-0.2 rounded text-[10px] font-medium ${P}" x-text="sharedMatrixSel._modifierChip"></span></template>
                  <template x-if="sharedMatrixSel.kw_count > 0"><span class="px-1.5 py-0.2 rounded text-[10px] ${N} ${P}" x-text="sharedMatrixSel.kw_count + ' kw'"></span></template>
                </div>
                <div class="flex items-center gap-1.5 shrink-0">
                  <button type="button" @click="copySharedMatrixPattern(sharedMatrixSel.label)" aria-label="Copy pattern" class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg ${BTN} text-[11px] font-medium ${F}">${SVG_COPY}<span>Copy</span></button>
                  <template x-if="sharedMatrixHasFilterAction()">
                    <button type="button" @click="sharedMatrixApplyFilter(sharedMatrixSel)" class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg ${PRI} text-[11px] font-semibold ${F}">${SVG_FILTER}<span>Filter</span></button>
                  </template>
                </div>
              </div>
              <div class="flex items-center gap-1.5 flex-wrap text-[11px] ${N}">
                <span class="px-2 py-0.5 rounded font-semibold" :class="sharedMatrixVelCls(sharedMatrixSel.velocity)" x-text="sharedMatrixSel._velDisplay"></span>
                <span class="px-2 py-0.5 rounded ${P}" :title="sharedMatrixSel._isPeakTax ? ('Peak: ' + sharedMatrixSel._peakTagLabel) : null" x-text="'Vol: ' + sharedMatrixSel._volDisplay"></span>
                <template x-if="sharedMatrixSel._isPeakTax">
                  <span class="px-1.5 py-0.5 rounded text-[10px] font-sans ${P}" :title="'Peak tag: ' + sharedMatrixSel._peakTagLabel" x-text="'Peak: ' + sharedMatrixSel._peakTagLabel"></span>
                </template>
              </div>
              <template x-if="sharedMatrixSel._segs && sharedMatrixSel._segs.length > 0">
                <div class="flex flex-wrap gap-1 break-words leading-snug font-sans">
                  <template x-for="(seg, sIdx) in (sharedMatrixSel._segs || [])" :key="'ss-' + sIdx">
                    <span class="inline-flex items-center gap-1 max-w-full">
                      <span x-show="sIdx > 0" class="text-[10px] ${M}" aria-hidden="true">&rsaquo;</span>
                      <button type="button" @click="handleSharedMatrixTreeClick(seg.branch_path)" :title="seg.branch_path" :class="sharedMatrixTreeCls(seg.branch_path)" class="px-1.5 py-0.5 rounded text-[10px] font-medium border break-words text-left cursor-pointer ${F}" x-text="seg.name"></button>
                    </span>
                  </template>
                </div>
              </template>
              <template x-if="(!sharedMatrixSel._segs || sharedMatrixSel._segs.length === 0) && sharedMatrixSel._isStandalone">
                <div><button type="button" @click="handleSharedMatrixTreeClick('__standalone__')" :class="sharedMatrixTreeCls('__standalone__')" class="px-2 py-0.5 rounded border font-sans text-[10px] cursor-pointer ${F}">Standalone</button></div>
              </template>
            </div>

            <div x-show="sharedMatrixInspectorLoading" class="p-3.5 grid grid-cols-1 sm:grid-cols-2 gap-3 animate-pulse"><template x-for="i in 4" :key="i"><div class="h-28 rounded-xl bg-slate-200 dark:bg-slate-800"></div></template></div>

            <div x-show="!sharedMatrixInspectorLoading && sharedMatrixInspectorPins.length > 0" class="p-3.5 grid grid-cols-1 sm:grid-cols-2 gap-3 max-h-[540px] overflow-y-auto">
              <template x-for="(pin, pIdx) in sharedMatrixInspectorPins" :key="(pin.pin_id || 'p') + '-' + pIdx">
                <article class="p-2.5 rounded-xl ${S} flex flex-col justify-between gap-2">
                  <div class="flex items-start gap-2.5">
                    <a :href="sharedMatrixPinHref(pin)" :target="sharedMatrixPinTarget(pin)" :rel="sharedMatrixPinRel(pin)" :aria-label="sharedMatrixDecode(pin.title || ('Pin ' + (pin.pin_id || '')))" class="w-12 h-16 rounded-lg overflow-hidden border ${B} bg-slate-100 dark:bg-slate-800 shrink-0 block">
                      <template x-if="sharedMatrixPinThumbUrl(pin)"><img :src="sharedMatrixPinThumbUrl(pin)" alt="" class="w-full h-full object-cover" loading="lazy" onerror="window.handlePinImgError&&window.handlePinImgError(this)"></template>
                      <template x-if="!sharedMatrixPinThumbUrl(pin)"><div class="w-full h-full flex items-center justify-center">${SVG_IMG}</div></template>
                    </a>
                    <div class="flex flex-col gap-1 min-w-0 flex-1">
                      <a :href="sharedMatrixPinHref(pin)" :target="sharedMatrixPinTarget(pin)" :rel="sharedMatrixPinRel(pin)" class="text-xs font-semibold ${I} hover:underline line-clamp-2 leading-snug" x-text="sharedMatrixDecode(pin.title || (pin.pin_id ? ('Pin #' + pin.pin_id) : 'Untitled Pin'))"></a>
                      <div class="flex items-center gap-1 flex-wrap ${N} text-[10px]">
                        <span class="px-1.5 py-0.2 rounded font-semibold" :class="sharedMatrixVelCls(pin.daily_save_velocity ?? pin.effective_velocity)" x-text="formatSharedMatrixVelocity(pin.daily_save_velocity ?? pin.effective_velocity)"></span>
                        <span class="${M}" x-text="sharedMatrixFormatCount(pin.save_count) + ' saves'"></span>
                      </div>
                      <div class="flex items-center gap-1 flex-wrap text-[10px] ${M}">
                        <template x-if="sharedMatrixPinAge(pin)"><span class="${N}" x-text="sharedMatrixPinAge(pin)"></span></template>
                        <template x-if="sharedMatrixPinCreationMethod(pin)"><span class="px-1.5 py-0.2 rounded text-[9px] ${N} ${P} shrink-0" x-text="sharedMatrixPinCreationMethod(pin)"></span></template>
                      </div>
                      <template x-if="sharedMatrixPinFirstTag(pin)">
                        <div class="flex items-center gap-1 flex-wrap">
                          <span class="px-1.5 py-0.2 rounded text-[9px] ${P} truncate max-w-[110px]" x-text="sharedMatrixPinFirstTag(pin)"></span>
                          <template x-if="sharedMatrixPinMoreCount(pin) > 0">
                            <button type="button" @click.stop="sharedMatrixTogglePinTags('m-' + (pin.pin_id || pIdx))" :title="sharedMatrixPinMoreTags(pin).join(', ')" class="px-1.5 py-0.2 rounded text-[9px] ${N} ${BTN} cursor-pointer" x-text="'+' + sharedMatrixPinMoreCount(pin)"></button>
                          </template>
                        </div>
                      </template>
                      <template x-if="sharedMatrixExpandedPinKey === ('m-' + (pin.pin_id || pIdx)) && sharedMatrixPinMoreCount(pin) > 0">
                        <div class="flex items-center gap-1 flex-wrap pt-0.5">
                          <template x-for="(et, etIdx) in sharedMatrixPinMoreTags(pin)" :key="'me-' + (pin.pin_id || pIdx) + '-' + etIdx">
                            <span class="px-1.5 py-0.2 rounded text-[9px] ${P} truncate max-w-[110px]" x-text="et"></span>
                          </template>
                        </div>
                      </template>
                    </div>
                  </div>
                  <div class="pt-1.5 border-t ${B} flex items-center justify-between gap-1.5 text-[10px] ${N}">
                    <div class="flex items-center gap-1.5 min-w-0 flex-wrap">
                      <template x-if="sharedMatrixPinBadge(pin)"><span class="px-1.5 py-0.2 rounded ${P} whitespace-nowrap shrink-0" x-text="sharedMatrixPinBadge(pin)"></span></template>
                      <template x-if="sharedMatrixPinDomain(pin) && sharedMatrixPinDestUrl(pin)"><a :href="sharedMatrixPinDestUrl(pin)" target="_blank" rel="noopener noreferrer" class="${M} hover:underline truncate max-w-[180px]" x-text="sharedMatrixPinDomain(pin)"></a></template>
                      <template x-if="sharedMatrixPinDomain(pin) && !sharedMatrixPinDestUrl(pin)"><span class="${M} truncate max-w-[180px]" x-text="sharedMatrixPinDomain(pin)"></span></template>
                    </div>
                    <a :href="sharedMatrixPinHref(pin)" :target="sharedMatrixPinTarget(pin)" :rel="sharedMatrixPinRel(pin)" class="inline-flex items-center gap-0.5 ${T} hover:underline font-semibold shrink-0"><span x-text="sharedMatrixIsInternalPin(pin) ? 'Dossier' : 'Pinterest'"></span>${SVG_ARROW}</a>
                  </div>
                </article>
              </template>
            </div>
            <div x-show="!sharedMatrixInspectorLoading && sharedMatrixInspectorPins.length === 0" class="p-8 text-center text-xs ${M}">No matching pins found for this pattern.</div>
          </div>
        </template>
        <div x-show="!sharedMatrixSelectedRow" class="p-10 text-center text-xs ${M}">Select a visual pattern on the left to inspect matching pins.</div>
      </div>
    </div>
  </section>`);
}
