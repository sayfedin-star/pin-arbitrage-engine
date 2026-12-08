/**
 * SERP Studio Intelligence — Module 6: Noise-Filtered Semantic Visual Signals Bento (`serp-studio-signals-bento.mjs`)
 */
const SEG_BTN = 'px-2.5 py-1 rounded-lg text-[11px] kw-n transition cursor-pointer kw-rf';

export function renderSerpStudioSignalsBento() {
  return `          <!-- MODULE 6: NOISE-FILTERED SEMANTIC VISUAL SIGNALS (12/12 cols) -->
          <div class="kw-bento-12 p-5 rounded-2xl kw-w space-y-4">
            <div class="flex flex-col md:flex-row md:items-center justify-between gap-3 pb-3 border-b kw-b">
              <div>
                <div class="flex items-center gap-2">
                  <h4 class="text-xs font-bold uppercase tracking-wider kw-i kw-n">Semantic Visual Signals</h4>
                  <span class="px-2 py-0.5 rounded-full text-[10px] kw-n font-semibold kw-p" x-text="filteredAnchorsList().length + ' signals'"></span>
                </div>
                <p class="text-[11px] kw-m mt-0.5">Default Signal (&gt;=2 pins) hides 1-pin noise. Click any signal to filter the SERP Matrix.</p>
              </div>

              <div class="flex flex-wrap items-center gap-2">
                <div class="relative">
                  <i data-lucide="search" class="w-3.5 h-3.5 kw-m absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" aria-hidden="true"></i>
                  <input type="text" x-model="anchorsSearch" aria-label="Filter visual signals" placeholder="Filter signals..." class="w-40 sm:w-48 pl-8 pr-7 py-1.5 rounded-xl text-xs kw-s kw-i placeholder:text-slate-400 kw-rf">
                  <button type="button" x-show="anchorsSearch" @click="anchorsSearch = ''" aria-label="Clear visual signal search" class="absolute right-2 top-1/2 -translate-y-1/2 inline-flex items-center justify-center w-6 h-6 rounded kw-ico kw-rf"><i data-lucide="x" class="w-3 h-3" aria-hidden="true"></i></button>
                </div>

                <div class="inline-flex items-center p-0.5 rounded-xl kw-s" role="group" aria-label="Signal noise filter">
                  <button type="button" @click="anchorsTier = 'core'" :class="anchorsTier === 'core' ? 'kw-pri font-semibold' : 'kw-m'" class="${SEG_BTN}" x-text="'Core (>=3) · ' + serpIntelV6.coreSignalsCount">Core (&gt;=3)</button>
                  <button type="button" @click="anchorsTier = 'signal'" :class="anchorsTier === 'signal' ? 'kw-pri font-semibold' : 'kw-m'" class="${SEG_BTN}" x-text="'Signal (>=2) · ' + serpIntelV6.signalTierCount">Signal (&gt;=2)</button>
                  <button type="button" @click="anchorsTier = 'all'" :class="anchorsTier === 'all' ? 'kw-pri font-semibold' : 'kw-m'" class="${SEG_BTN}" x-text="'All (+' + serpIntelV6.singletonSignalsCount + ' singletons)'">All</button>
                </div>
              </div>
            </div>

            <template x-if="filteredAnchorsList().length > 0">
              <div class="flex flex-wrap gap-2">
                <template x-for="anchor in filteredAnchorsList().slice(0, 80)" :key="anchor.key">
                  <button type="button" @click="filterByVisualTag(anchor.tag)"
                          class="px-2.5 py-1 rounded-xl text-xs font-medium transition cursor-pointer inline-flex items-center gap-1.5 kw-wrap break-words text-left kw-rf"
                          :class="activeVisualTagFilter === anchor.key ? 'kw-pri font-semibold' : 'kw-btn'">
                    <span x-text="'#' + decodeText(anchor.tag)"></span>
                    <span class="px-1.5 py-0.2 rounded-md text-[10px] kw-n" :class="activeVisualTagFilter === anchor.key ? 'bg-white/20 text-white dark:bg-slate-900/15 dark:text-slate-900' : 'kw-p'" x-text="anchor.count + ' · ' + anchor.sharePct + '%'"></span>
                  </button>
                </template>
              </div>
            </template>

            <template x-if="filteredAnchorsList().length === 0">
              <div class="py-6 text-center text-xs kw-m kw-n rounded-xl kw-s space-y-2">
                <p>No visual signals match the active threshold or search.</p>
                <template x-if="anchorsTier !== 'all' && serpIntelV6.singletonSignalsCount > 0">
                  <button type="button" @click="anchorsTier = 'all'" class="px-3 py-1 rounded-lg kw-act font-semibold kw-rf" x-text="'Show +' + serpIntelV6.singletonSignalsCount + ' singletons'"></button>
                </template>
              </div>
            </template>
          </div>`;
}
