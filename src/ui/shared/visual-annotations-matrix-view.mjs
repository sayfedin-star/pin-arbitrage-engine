/**
 * Shared Master-Detail Visual Annotations & Intent Matrix — SSR View (< 245 LOC)
 * Calm Slate V6 12-col Master-Detail Card (7-col Pattern Table + 5-col Sticky Inspector).
 */
import { compactHtmlFragment } from '../shared-head.mjs';

function escapeHtmlAttr(val) {
  return String(val ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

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
            <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] ${N} font-medium ${P}"><i data-lucide="clock" class="w-3 h-3 shrink-0" aria-hidden="true"></i><span x-text="formatSharedMatrixUpdated()"></span></span>
          </div>
          <p class="text-xs ${M} mt-0.5">${subtitle}</p>
        </div>
      </div>
      <div class="flex items-center gap-2 flex-wrap">
        <template x-if="sharedMatrixTreeFilter">
          <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium ${PRI}">
            <i data-lucide="git-branch" class="w-3 h-3 shrink-0" aria-hidden="true"></i>
            <span class="max-w-[220px] truncate" :title="sharedMatrixFilterLabel(sharedMatrixTreeFilter)" x-text="'Tree: ' + sharedMatrixFilterLabel(sharedMatrixTreeFilter)"></span>
            <button type="button" @click="handleSharedMatrixTreeClick(sharedMatrixTreeFilter)" aria-label="Clear tree filter" class="inline-flex rounded p-0.5 hover:opacity-80 cursor-pointer ${F}"><i data-lucide="x" class="w-3 h-3" aria-hidden="true"></i></button>
          </span>
        </template>
      </div>
    </div>

    <div class="flex items-center justify-between gap-3 flex-wrap p-2 rounded-xl ${W} text-xs">
      <div role="tablist" aria-label="Visual annotations matrix tabs" class="flex items-center gap-1.5 flex-wrap ${N}">
        <template x-for="tab in getSharedMatrixTabs()" :key="tab.key">
          <button type="button" role="tab" :aria-selected="sharedMatrixTab === tab.key ? 'true' : 'false'" @click="setSharedMatrixTab(tab.key)" :class="sharedMatrixTabCls(tab.key)" class="px-3 py-1.5 rounded-lg border transition cursor-pointer inline-flex items-center gap-1.5 ${F}">
            <span class="font-sans" x-text="tab.label"></span>
            <span class="px-1.5 py-0.2 rounded text-[10px] ${N}" :class="sharedMatrixTabBadgeCls(tab.key)" x-text="tab.count"></span>
          </button>
        </template>
      </div>
      <div class="flex items-center gap-2 flex-wrap">
        <div class="relative">
          <input type="text" x-model="sharedMatrixSearch" @input="syncSharedMatrixSelection()" aria-label="Filter visual patterns" placeholder="Filter patterns..." class="px-3 py-1.5 pl-8 rounded-lg text-xs ${S} ${I} placeholder-slate-400 focus:outline-none focus:border-slate-400 w-44">
          <i data-lucide="search" class="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2 pointer-events-none" aria-hidden="true"></i>
        </div>
        <select x-model="sharedMatrixSort" @change="syncSharedMatrixSelection()" aria-label="Sort visual patterns" class="px-2.5 py-1.5 rounded-lg ${S} ${T} text-xs cursor-pointer ${F}">
          <option value="velocity">Sort: 24h Daily Velocity (+X/d)</option>
          <option value="frequency">Sort: Pin Count</option>
          <option value="volume">Sort: Search Volume</option>
          <option value="saves">Sort: Avg Saves</option>
        </select>
      </div>
    </div>

    <div class="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
      <div class="lg:col-span-7 rounded-xl ${S} overflow-hidden">
        <div x-show="_sharedMatrixSource().loading" class="p-4 space-y-2.5 animate-pulse"><template x-for="i in 4" :key="i"><div class="h-9 rounded-lg bg-slate-100 dark:bg-slate-800"></div></template></div>
        <div x-show="!_sharedMatrixSource().loading" class="overflow-x-auto max-h-[600px] overflow-y-auto">
          <table class="w-full text-left border-collapse">
            <thead class="sticky top-0 z-10 ${W} border-b ${B} text-[10px] font-semibold uppercase tracking-wider ${M}">
              <tr>
                <th scope="col" class="px-3 py-2.5">Annotation / Pattern</th>
                <th scope="col" class="px-3 py-2.5 text-right whitespace-nowrap">24h Velocity</th>
                <th scope="col" class="px-3 py-2.5 text-right whitespace-nowrap">Search Volume</th>
                <th scope="col" class="px-3 py-2.5 whitespace-nowrap">Category Tree</th>
                <th scope="col" class="px-3 py-2.5 text-right whitespace-nowrap">Pins / Avg Saves</th>
              </tr>
            </thead>
            <tbody class="divide-y ${DIV} text-xs">
              <template x-for="row in getSharedMatrixRows()" :key="row.key">
                <tr @click="selectSharedMatrixRow(row)" @keydown.enter.prevent="selectSharedMatrixRow(row)" @keydown.space.prevent="selectSharedMatrixRow(row)" tabindex="0" :aria-selected="sharedMatrixSel?.key === row.key ? 'true' : 'false'" :class="sharedMatrixRowCls(row)" class="transition-colors cursor-pointer ${F}">
                  <td class="px-3 py-2.5 align-top">
                    <div class="flex flex-col gap-1 min-w-[165px]">
                      <div class="flex items-center gap-1.5 flex-wrap">
                        <span class="font-semibold ${I} leading-snug" x-text="sharedMatrixDecode(row.label)"></span>
                        <template x-if="row.kw_count > 0"><span class="px-1.5 py-0.2 rounded text-[10px] ${N} ${P}" x-text="row.kw_count + ' kw'"></span></template>
                      </div>
                      <template x-if="row.tags && row.tags.length > 0">
                        <div class="flex items-center gap-1 flex-wrap">
                          <template x-for="(tg, tgIdx) in row.tags" :key="row.key + '-t-' + tgIdx">
                            <button type="button" @click.stop="sharedMatrixToggleTagSearch(tg)" :title="'Filter by ' + sharedMatrixDecode(tg)" class="px-1.5 py-0.2 rounded text-[10px] ${P} hover:border-slate-400 cursor-pointer" x-text="sharedMatrixDecode(tg)"></button>
                          </template>
                        </div>
                      </template>
                    </div>
                  </td>
                  <td class="px-3 py-2.5 text-right align-top whitespace-nowrap"><span class="inline-flex px-2 py-0.5 rounded text-[11px] ${N} font-semibold" :class="sharedMatrixVelCls(row.velocity)" x-text="formatSharedMatrixVelocity(row.velocity)"></span></td>
                  <td class="px-3 py-2.5 text-right align-top whitespace-nowrap ${N}"><span :class="sharedMatrixVolCls(row)" x-text="formatSharedMatrixVolume(row.search_volume, row.taxonomy_status)"></span></td>
                  <td class="px-3 py-2.5 align-top max-w-[200px]">
                    <template x-if="sharedMatrixTreeTrail(row)">
                      <button type="button" @click.stop="handleSharedMatrixTreeClick(sharedMatrixRowTreeTarget(row))" :title="sharedMatrixTreeTrail(row)" :class="sharedMatrixTreeCls(sharedMatrixRowTreeTarget(row))" class="inline-flex items-center max-w-full px-2 py-0.5 rounded-md text-[10px] font-medium border truncate cursor-pointer ${F}" x-text="sharedMatrixTreeTrail(row)"></button>
                    </template>
                    <template x-if="!sharedMatrixTreeTrail(row) && sharedMatrixRowIsStandalone(row)">
                      <button type="button" @click.stop="handleSharedMatrixTreeClick('__standalone__')" title="Standalone Pinterest Interest" :class="sharedMatrixTreeCls('__standalone__')" class="inline-flex items-center px-2 py-0.5 rounded-md text-[10px] font-medium border cursor-pointer ${F}">Standalone</button>
                    </template>
                    <template x-if="!sharedMatrixTreeTrail(row) && !sharedMatrixRowIsStandalone(row)"><span class="text-[11px] ${N} ${M}">&mdash;</span></template>
                  </td>
                  <td class="px-3 py-2.5 text-right align-top whitespace-nowrap ${N}">
                    <div class="text-xs font-semibold ${I}" x-text="sharedMatrixFormatCount(row.pin_count) + ' pins'"></div>
                    <div class="text-[10px] ${M}" x-text="sharedMatrixFormatCount(row.avg_saves) + ' avg'"></div>
                  </td>
                </tr>
              </template>
            </tbody>
          </table>
          <div x-show="getSharedMatrixRows().length === 0" class="p-8 text-center text-xs ${M}">No annotation patterns match the active filter.</div>
        </div>
      </div>

      <div class="lg:col-span-5 sticky top-3 rounded-xl ${W} overflow-hidden flex flex-col">
        <template x-if="sharedMatrixSel">
          <div class="flex flex-col">
            <div class="p-4 border-b ${B} ${S} space-y-2.5">
              <div class="flex items-start justify-between gap-2">
                <h4 class="text-sm font-bold ${I} leading-snug break-words" x-text="sharedMatrixDecode(sharedMatrixSel.label)"></h4>
                <div class="flex items-center gap-1.5 shrink-0">
                  <button type="button" @click="copySharedMatrixPattern(sharedMatrixSel.label)" aria-label="Copy pattern" class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg ${BTN} text-[11px] font-medium cursor-pointer ${F}"><i data-lucide="copy" class="w-3 h-3 shrink-0" aria-hidden="true"></i><span>Copy</span></button>
                  <template x-if="sharedMatrixHasFilterAction()">
                    <button type="button" @click="sharedMatrixApplyFilter(sharedMatrixSel)" class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg ${PRI} text-[11px] font-semibold cursor-pointer ${F}"><i data-lucide="filter" class="w-3 h-3 shrink-0" aria-hidden="true"></i><span>Filter</span></button>
                  </template>
                </div>
              </div>
              <div class="flex items-center gap-1.5 flex-wrap text-[11px] ${N}">
                <span class="px-2 py-0.5 rounded font-semibold" :class="sharedMatrixVelCls(sharedMatrixSel.velocity)" x-text="formatSharedMatrixVelocity(sharedMatrixSel.velocity)"></span>
                <span class="px-2 py-0.5 rounded ${P}" x-text="'Vol: ' + formatSharedMatrixVolume(sharedMatrixSel.search_volume, sharedMatrixSel.taxonomy_status)"></span>
                <template x-if="sharedMatrixTreeTrail(sharedMatrixSel)">
                  <button type="button" @click="handleSharedMatrixTreeClick(sharedMatrixRowTreeTarget(sharedMatrixSel))" :title="sharedMatrixTreeTrail(sharedMatrixSel)" class="px-2 py-0.5 rounded ${BTN} font-sans text-[10px] truncate max-w-[220px] cursor-pointer ${F}" x-text="sharedMatrixTreeTrail(sharedMatrixSel)"></button>
                </template>
                <template x-if="!sharedMatrixTreeTrail(sharedMatrixSel) && sharedMatrixRowIsStandalone(sharedMatrixSel)">
                  <button type="button" @click="handleSharedMatrixTreeClick('__standalone__')" class="px-2 py-0.5 rounded ${BTN} font-sans text-[10px] cursor-pointer ${F}">Standalone</button>
                </template>
              </div>
            </div>

            <div x-show="sharedMatrixInspectorLoading" class="p-3.5 grid grid-cols-1 sm:grid-cols-2 gap-3 animate-pulse"><template x-for="i in 4" :key="i"><div class="h-28 rounded-xl bg-slate-200 dark:bg-slate-800"></div></template></div>

            <div x-show="!sharedMatrixInspectorLoading && sharedMatrixInspectorPins.length > 0" class="p-3.5 grid grid-cols-1 sm:grid-cols-2 gap-3 max-h-[540px] overflow-y-auto">
              <template x-for="(pin, pIdx) in sharedMatrixInspectorPins" :key="(pin.pin_id || 'p') + '-' + pIdx">
                <article class="p-2.5 rounded-xl ${S} flex flex-col justify-between gap-2">
                  <div class="flex items-start gap-2.5">
                    <a :href="sharedMatrixPinHref(pin)" :target="sharedMatrixPinTarget(pin)" :rel="sharedMatrixPinRel(pin)" :aria-label="sharedMatrixDecode(pin.title || ('Pin ' + (pin.pin_id || '')))" class="w-12 h-16 rounded-lg overflow-hidden border ${B} bg-slate-100 dark:bg-slate-800 shrink-0 block">
                      <template x-if="sharedMatrixPinThumbUrl(pin)"><img :src="sharedMatrixPinThumbUrl(pin)" alt="" class="w-full h-full object-cover" loading="lazy" onerror="window.handlePinImgError&&window.handlePinImgError(this)"></template>
                      <template x-if="!sharedMatrixPinThumbUrl(pin)"><div class="w-full h-full flex items-center justify-center"><i data-lucide="image" class="w-4 h-4 ${M}" aria-hidden="true"></i></div></template>
                    </a>
                    <div class="flex flex-col gap-1 min-w-0 flex-1">
                      <a :href="sharedMatrixPinHref(pin)" :target="sharedMatrixPinTarget(pin)" :rel="sharedMatrixPinRel(pin)" class="text-xs font-semibold ${I} hover:underline line-clamp-2 leading-snug" x-text="sharedMatrixDecode(pin.title || (pin.pin_id ? ('Pin #' + pin.pin_id) : 'Untitled Pin'))"></a>
                      <div class="flex items-center gap-1 flex-wrap ${N} text-[10px]">
                        <span class="px-1.5 py-0.2 rounded font-semibold" :class="sharedMatrixVelCls(pin.daily_save_velocity ?? pin.effective_velocity)" x-text="formatSharedMatrixVelocity(pin.daily_save_velocity ?? pin.effective_velocity)"></span>
                        <span class="${M}" x-text="sharedMatrixFormatCount(pin.save_count) + ' saves'"></span>
                      </div>
                    </div>
                  </div>
                  <div class="pt-1.5 border-t ${B} flex items-center justify-between gap-1.5 text-[10px] ${N}">
                    <template x-if="sharedMatrixPinBadge(pin)"><span class="px-1.5 py-0.2 rounded ${P} truncate max-w-[110px]" x-text="sharedMatrixPinBadge(pin)"></span></template>
                    <template x-if="!sharedMatrixPinBadge(pin)"><span class="${M}">&mdash;</span></template>
                    <a :href="sharedMatrixPinHref(pin)" :target="sharedMatrixPinTarget(pin)" :rel="sharedMatrixPinRel(pin)" class="inline-flex items-center gap-0.5 ${T} hover:underline font-semibold shrink-0"><span x-text="sharedMatrixIsInternalPin(pin) ? 'Dossier' : 'Pinterest'"></span><i data-lucide="arrow-up-right" class="w-3 h-3" aria-hidden="true"></i></a>
                  </div>
                </article>
              </template>
            </div>
            <div x-show="!sharedMatrixInspectorLoading && sharedMatrixInspectorPins.length === 0" class="p-8 text-center text-xs ${M}">No matching pins found for this pattern.</div>
          </div>
        </template>
        <div x-show="!sharedMatrixSel" class="p-10 text-center text-xs ${M}">Select a visual pattern on the left to inspect matching pins.</div>
      </div>
    </div>
  </section>`);
}
