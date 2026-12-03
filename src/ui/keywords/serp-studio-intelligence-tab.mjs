/**
 * SERP Studio — Tab 3: SERP Intelligence, Domain Authority & Visual Annotations
 */
import { renderSerpStudioAnchorsSuite } from './serp-studio-anchors-suite.mjs';

export function renderSerpStudioIntelligenceTab() {
  return `      <!-- TAB 3: SERP INTELLIGENCE & ARBITRAGE BREAKDOWN -->
      <div x-show="activeTab === 'intelligence'" class="p-4 sm:p-6 space-y-6">

        <!-- Scope Segment Selector -->
        <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-4 rounded-2xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
          <div class="flex items-center space-x-3">
            <div class="w-8 h-8 rounded-xl bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300 flex items-center justify-center shrink-0">
              <i data-lucide="layers" class="w-4 h-4"></i>
            </div>
            <div>
              <div class="flex items-center space-x-2">
                <span class="text-xs font-semibold uppercase tracking-wider text-slate-900 dark:text-slate-100">Intelligence Scope</span>
                <span class="px-2 py-0.5 rounded-full text-[10px] font-mono tabular-nums font-semibold bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300"
                      x-text="intelScope === 'all' ? ('Full Catalog (' + totalCatalogCount + ' pins)') : ('Active SERP (' + (selectedKeywordDetails?.current_pins?.length || 0) + ' pins)')"></span>
              </div>
              <p class="text-[11px] text-slate-500 dark:text-slate-400">Switch analysis between live active SERP pins and the full historical catalog.</p>
            </div>
          </div>

          <div class="flex items-center p-1 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 gap-1 self-start sm:self-auto shrink-0">
            <button type="button" @click="intelScope = 'all'"
                    class="px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer flex items-center space-x-1.5"
                    :class="intelScope === 'all' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shadow-xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'">
              <span>Full Catalog</span>
              <span class="px-1.5 py-0.2 rounded-full text-[10px] font-mono tabular-nums"
                    :class="intelScope === 'all' ? 'bg-white/20 text-white dark:bg-slate-900/15 dark:text-slate-900' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'"
                    x-text="totalCatalogCount > allCombinedPins.length ? (allCombinedPins.length + '/' + totalCatalogCount) : totalCatalogCount"></span>
            </button>
            <button type="button" @click="intelScope = 'active'"
                    class="px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer flex items-center space-x-1.5"
                    :class="intelScope === 'active' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shadow-xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'">
              <span>Active SERP</span>
              <span class="px-1.5 py-0.2 rounded-full text-[10px] font-mono tabular-nums"
                    :class="intelScope === 'active' ? 'bg-white/20 text-white dark:bg-slate-900/15 dark:text-slate-900' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'"
                    x-text="selectedKeywordDetails?.current_pins?.length || 0"></span>
            </button>
          </div>
        </div>

        <!-- Top 4-Metric Grid -->
        <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <div class="p-4 rounded-2xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 space-y-2.5">
            <div class="flex items-center justify-between">
              <span class="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 font-mono tabular-nums">SERP Engagement</span>
              <i data-lucide="bookmark" class="w-4 h-4 text-slate-400"></i>
            </div>
            <div class="space-y-1.5 text-xs">
              <div class="flex items-center justify-between">
                <span class="text-slate-500 dark:text-slate-400">Analyzed Pins</span>
                <span class="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100" x-text="totalAnalyzedPinsCount"></span>
              </div>
              <div class="flex items-center justify-between">
                <span class="text-slate-500 dark:text-slate-400">Avg Saves / Pin</span>
                <span class="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100" x-text="formatNumber(analyzedAvgSaves)"></span>
              </div>
              <div class="flex items-center justify-between">
                <span class="text-slate-500 dark:text-slate-400">Median Saves</span>
                <span class="font-mono tabular-nums font-semibold text-slate-700 dark:text-slate-300" x-text="formatNumber(analyzedMedianSaves)"></span>
              </div>
            </div>
          </div>

          <div class="p-4 rounded-2xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 space-y-2.5">
            <div class="flex items-center justify-between">
              <span class="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 font-mono tabular-nums">Domain Authority</span>
              <i data-lucide="globe" class="w-4 h-4 text-slate-400"></i>
            </div>
            <div class="space-y-1.5 text-xs">
              <div class="flex items-center justify-between">
                <span class="text-slate-500 dark:text-slate-400">Unique Domains</span>
                <span class="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100" x-text="uniqueDomainsCount"></span>
              </div>
              <div class="flex items-center justify-between">
                <span class="text-slate-500 dark:text-slate-400">Repeated (&gt;1 Pin)</span>
                <span class="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100" x-text="repeatedDomainsCount"></span>
              </div>
              <div class="flex items-center justify-between">
                <span class="text-slate-500 dark:text-slate-400">Top Domain</span>
                <span class="font-mono tabular-nums font-semibold text-slate-700 dark:text-slate-300 truncate max-w-[120px]" x-text="selectedKeywordDetails?.intelligence?.top_domain || domainBreakdownList[0]?.domain || '—'"></span>
              </div>
            </div>
          </div>

          <div class="p-4 rounded-2xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 space-y-2.5">
            <div class="flex items-center justify-between">
              <span class="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 font-mono tabular-nums">Visual Formats</span>
              <i data-lucide="image" class="w-4 h-4 text-slate-400"></i>
            </div>
            <div class="space-y-1.5 text-xs">
              <div class="flex items-center justify-between">
                <span class="text-slate-500 dark:text-slate-400">Standard (2:3)</span>
                <span class="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100" x-text="analyzedVisualFormats.standard_pct + '%'"></span>
              </div>
              <div class="flex items-center justify-between">
                <span class="text-slate-500 dark:text-slate-400">Extra Tall (1:2)</span>
                <span class="font-mono tabular-nums font-semibold text-slate-700 dark:text-slate-300" x-text="analyzedVisualFormats.extra_tall_pct + '%'"></span>
              </div>
              <div class="flex items-center justify-between">
                <span class="text-slate-500 dark:text-slate-400">Video & Idea</span>
                <span class="font-mono tabular-nums font-semibold text-slate-700 dark:text-slate-300" x-text="analyzedVisualFormats.video_idea_pct + '%'"></span>
              </div>
            </div>
          </div>

          <div class="p-4 rounded-2xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 space-y-2.5">
            <div class="flex items-center justify-between">
              <span class="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 font-mono tabular-nums">Opportunity Verdict</span>
              <i data-lucide="trending-up" class="w-4 h-4 text-slate-400"></i>
            </div>
            <div class="space-y-1.5">
              <div class="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate" x-text="selectedKeywordDetails?.intelligence?.opportunity?.badge || '—'"></div>
              <p class="text-[11px] text-slate-500 dark:text-slate-400 leading-snug line-clamp-2" x-text="selectedKeywordDetails?.intelligence?.opportunity?.summary || 'Awaiting SERP telemetry.'"></p>
            </div>
          </div>
        </div>

        <!-- SECTION 1: DOMAIN AUTHORITY BREAKDOWN -->
        <div class="p-5 rounded-2xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 space-y-4">
          <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-slate-200 dark:border-slate-800">
            <div>
              <div class="flex items-center space-x-2">
                <h3 class="text-sm font-semibold text-slate-900 dark:text-slate-100">Domain Authority & Repeat Frequency</h3>
                <span class="px-2 py-0.5 rounded-full text-[10px] font-mono tabular-nums font-semibold bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300"
                      x-text="repeatedDomainsCount + ' repeated'"></span>
              </div>
              <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">Website presence across organic SERP positions.</p>
            </div>

            <div class="flex items-center space-x-2 flex-wrap gap-2">
              <div class="relative">
                <input type="text" x-model="domainSearch" @input="domainPage = 1" aria-label="Filter domains"
                       placeholder="Filter domains..."
                       class="px-3 py-1.5 pl-8 rounded-xl text-xs bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-slate-400/40 w-40 sm:w-48">
                <i data-lucide="search" class="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2 pointer-events-none"></i>
                <button type="button" x-show="domainSearch" @click="domainSearch = ''; domainPage = 1" aria-label="Clear domain filter"
                        class="absolute right-2.5 top-1.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer">
                  <i data-lucide="x" class="w-3 h-3"></i>
                </button>
              </div>
              <span class="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums" x-text="filteredDomainsList().length + ' domains'"></span>
              <template x-if="activeDomainFilter">
                <button type="button" @click="activeDomainFilter = ''"
                        class="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-300 dark:hover:bg-slate-700 transition cursor-pointer">
                  Clear Filter
                </button>
              </template>
            </div>
          </div>

          <div class="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800">
            <table class="w-full text-left text-xs">
              <thead class="bg-slate-100 dark:bg-slate-900 text-slate-600 dark:text-slate-400 uppercase font-mono tabular-nums text-[10px] tracking-wider border-b border-slate-200 dark:border-slate-800">
                <tr>
                  <th class="py-2.5 px-3 w-12 text-center">#</th>
                  <th class="py-2.5 px-4">Domain</th>
                  <th class="py-2.5 px-3 text-center">Pins</th>
                  <th class="py-2.5 px-4">SERP Share</th>
                  <th class="py-2.5 px-3 text-right">Total Saves</th>
                  <th class="py-2.5 px-3 text-center">Best Rank</th>
                  <th class="py-2.5 px-3 text-center w-28">Action</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-200 dark:divide-slate-800 bg-white dark:bg-slate-900">
                <template x-for="(dom, idx) in paginatedDomainsList()" :key="dom.domain">
                  <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition">
                    <td class="py-2.5 px-3 text-center font-mono tabular-nums text-slate-500 dark:text-slate-400" x-text="((domainPage - 1) * domainPageSize) + idx + 1"></td>
                    <td class="py-2.5 px-4">
                      <div class="flex items-center space-x-2">
                        <a :href="safeUrl('https://' + encodeURIComponent(String(dom.domain || '').trim()))" target="_blank" rel="noopener noreferrer"
                           class="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100 hover:underline flex items-center space-x-1.5">
                          <span x-text="dom.domain"></span>
                          <i data-lucide="external-link" class="w-3 h-3 text-slate-400"></i>
                        </a>
                        <template x-if="dom.pin_count > 1">
                          <span class="px-1.5 py-0.5 rounded-full text-[9px] font-mono tabular-nums font-semibold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700"
                                x-text="dom.pin_count + ' pins'"></span>
                        </template>
                      </div>
                    </td>
                    <td class="py-2.5 px-3 text-center font-mono tabular-nums font-semibold text-slate-800 dark:text-slate-200" x-text="dom.pin_count"></td>
                    <td class="py-2.5 px-4">
                      <div class="space-y-1 max-w-[140px]">
                        <span class="text-[11px] font-mono tabular-nums font-semibold text-slate-700 dark:text-slate-300" x-text="dom.share_pct + '%'"></span>
                        <div class="h-1.5 w-full bg-slate-100 dark:bg-slate-800 rounded-full overflow-hidden">
                          <div class="h-full bg-slate-700 dark:bg-slate-300 rounded-full" :style="'width: ' + Math.min(100, dom.share_pct * 2.5) + '%'"></div>
                        </div>
                      </div>
                    </td>
                    <td class="py-2.5 px-3 text-right font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100" x-text="formatNumber(dom.total_saves)"></td>
                    <td class="py-2.5 px-3 text-center">
                      <span class="px-2 py-0.5 rounded-lg text-[11px] font-mono tabular-nums font-semibold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300" x-text="'#' + dom.best_rank"></span>
                    </td>
                    <td class="py-2.5 px-3 text-center">
                      <button type="button" @click="filterByDomain(dom.domain)"
                              class="px-2.5 py-1 rounded-lg text-[11px] font-semibold font-mono tabular-nums transition w-full cursor-pointer border"
                              :class="activeDomainFilter === dom.domain.toLowerCase() ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100' : 'bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700'">
                        <span x-text="activeDomainFilter === dom.domain.toLowerCase() ? 'Filtered' : 'Filter'"></span>
                      </button>
                    </td>
                  </tr>
                </template>
                <template x-if="filteredDomainsList().length === 0">
                  <tr>
                    <td colspan="7" class="py-8 text-center text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                      No domains match the current filter.
                    </td>
                  </tr>
                </template>
              </tbody>
            </table>
          </div>

          <div x-show="filteredDomainsList().length > domainPageSize" class="flex items-center justify-between p-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-xs font-mono tabular-nums">
            <span class="text-slate-500 dark:text-slate-400"
                  x-text="'Showing ' + (((domainPage - 1) * domainPageSize) + 1) + '-' + Math.min(domainPage * domainPageSize, filteredDomainsList().length) + ' of ' + filteredDomainsList().length + ' domains'"></span>
            <div class="flex items-center gap-1.5">
              <button type="button" :disabled="domainPage <= 1" @click="domainPage--" class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 disabled:opacity-40 cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800 transition">Prev</button>
              <span class="px-2 py-1 font-semibold text-slate-700 dark:text-slate-300" x-text="domainPage + ' / ' + totalDomainsPages()"></span>
              <button type="button" :disabled="domainPage >= totalDomainsPages()" @click="domainPage++" class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 disabled:opacity-40 cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800 transition">Next</button>
            </div>
          </div>
        </div>

        <!-- SECTION 2: VISUAL ANNOTATIONS CROSSOVER HUB -->
        <div class="p-5 rounded-2xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 space-y-5">
          <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-slate-200 dark:border-slate-800">
            <div>
              <div class="flex items-center space-x-2">
                <h3 class="text-sm font-semibold text-slate-900 dark:text-slate-100">Visual Annotations Crossover Hub</h3>
                <span class="px-2 py-0.5 rounded-full text-[10px] font-mono tabular-nums font-semibold bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300"
                      x-text="computeSerpPowerPairs().length + ' power pairs'"></span>
              </div>
              <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">Co-occurring visual entity tags and prompt blueprints across ranking pins.</p>
            </div>
            <template x-if="activeVisualTagFilter">
              <button type="button" @click="activeVisualTagFilter = ''"
                      class="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-300 dark:hover:bg-slate-700 transition cursor-pointer">
                <span x-text="'Clear #' + decodeText(activeVisualTagFilter)"></span>
              </button>
            </template>
          </div>

          <div class="space-y-3">
            <h4 class="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 font-mono tabular-nums">Co-Occurring Power Pairs</h4>

            <template x-if="computeSerpPowerPairs().length > 0">
              <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                <template x-for="(pair, idx) in computeSerpPowerPairs()" :key="idx">
                  <div class="p-3.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 flex flex-col justify-between space-y-2.5 hover:border-slate-400 dark:hover:border-slate-600 transition">
                    <div class="space-y-2">
                      <div class="flex items-center justify-between">
                        <span class="px-2 py-0.5 rounded-md text-[10px] font-mono tabular-nums font-semibold bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-200"
                              x-text="pair.lift + 'x lift'"></span>
                        <span class="text-[10px] font-mono tabular-nums text-slate-500 dark:text-slate-400" x-text="pair.count + ' pins (' + pair.supportPct + '%)'"></span>
                      </div>
                      <div class="flex items-center space-x-1.5 text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
                        <button type="button" @click="filterByVisualTag(pair.tagA)" class="capitalize hover:underline truncate cursor-pointer" x-text="decodeText(pair.tagA)"></button>
                        <span class="text-slate-400">+</span>
                        <button type="button" @click="filterByVisualTag(pair.tagB)" class="capitalize hover:underline truncate cursor-pointer" x-text="decodeText(pair.tagB)"></button>
                      </div>
                    </div>
                    <button type="button" @click="copySerpVisualBlueprint(pair)"
                            class="w-full py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 text-[10px] font-semibold font-mono tabular-nums transition flex items-center justify-center space-x-1 cursor-pointer">
                      <i data-lucide="copy" class="w-3 h-3"></i>
                      <span>Copy Blueprint</span>
                    </button>
                  </div>
                </template>
              </div>
            </template>

            <template x-if="computeSerpPowerPairs().length === 0">
              <div class="py-6 text-center text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                Co-occurring power pairs require at least 2 pins with shared visual annotations.
              </div>
            </template>
          </div>

${renderSerpStudioAnchorsSuite()}

        </div>

      </div>`;
}
