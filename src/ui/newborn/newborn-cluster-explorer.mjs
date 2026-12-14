/**
 * src/ui/newborn/newborn-cluster-explorer.mjs
 *
 * Tab 2: 4-Source Cluster Builder (`activeView === 'cluster'`), Sticky Keyword Basket Bar,
 * and Sortable Paginated Cluster Table (`10 / page` default).
 * Bound to `GET /api/newborn/clusters`, `GET /api/newborn/clusters/:id`,
 * `POST /api/newborn/cluster/{build,enrich,hunt}` (202 on hunt).
 */

import { renderStudioTh } from '../shared/ssr-primitives.mjs';

function renderClusterFilterPopover({ kind, listProp, draftProp, submitFn, inputId, label, placeholder }) {
  return `<div class="relative" @click.outside="if (clusterFilterPopover === '${kind}') clusterFilterPopover = ''">
    <button type="button" @click="toggleClusterFilterPopover('${kind}')" aria-haspopup="true" :aria-expanded="clusterFilterPopover === '${kind}'"
            class="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border text-xs font-semibold transition-colors cursor-pointer"
            :class="${listProp}.length > 0 ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900' : 'bg-slate-50 dark:bg-slate-950 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'">
      <span x-text="${listProp}.length > 0 ? ('${label} (' + ${listProp}.length + ')') : '${label}'">${label}</span>
      <i data-lucide="chevron-down" class="w-3 h-3" aria-hidden="true"></i>
    </button>
    <template x-if="clusterFilterPopover === '${kind}'">
      <div class="pae-surface absolute left-0 mt-1.5 w-72 z-30 rounded-xl shadow-lg p-3">
        <form @submit.prevent="${submitFn}()" class="space-y-2">
          <label for="${inputId}" class="block text-[11px] font-mono uppercase pae-muted">${label}</label>
          <div class="flex items-center gap-1.5">
            <input id="${inputId}" type="text" x-model="${draftProp}" placeholder="${placeholder}" class="pae-input flex-1 min-w-0 px-2.5 py-1.5 rounded-lg" />
            <button type="submit" :disabled="!${draftProp}.trim()" class="pae-btn-pri px-2.5 py-1.5 rounded-lg disabled:opacity-50">Add</button>
          </div>
        </form>
      </div>
    </template>
  </div>`;
}

function renderClusterSortTh(col, label, align = 'left', extraClass = '') {
  return renderStudioTh({
    label,
    align,
    className: `py-3 px-3 ${extraClass}`.trim(),
    clickExpr: `toggleClusterSort('${col}')`,
    sortIconExpr: `getSortIndicator(clusterFilters.sort, clusterFilters.sortDir, '${col}')`,
    extraAttrs: `:aria-sort="getAriaSort(clusterFilters.sort, clusterFilters.sortDir, '${col}')"`
  });
}

function renderClusterDeltaCell(prop) {
  return `<td class="py-2.5 px-3 text-right whitespace-nowrap pae-num text-[11px]">
    <span class="px-1.5 py-0.5 rounded font-semibold"
          :class="kw.${prop} != null && Number(kw.${prop}) > 0 ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'text-slate-600 dark:text-slate-400'"
          x-text="formatTrendDeltaPct(kw.${prop})"></span>
  </td>`;
}

function renderClusterTableAndBasketHtml() {
  const basketChip = (keyPrefix, extraSpanCls = '') => `
    <span class="pae-badge rounded-md">
      <span${extraSpanCls ? ` class="${extraSpanCls}"` : ''} x-text="decodeText(kw)"></span>
      <button type="button" @click="removeFromBasket(kw)" :aria-label="'Remove ' + decodeText(kw)" class="inline-flex items-center justify-center w-5 h-5 rounded text-slate-600 hover:text-slate-900 hover:bg-slate-200 dark:text-slate-300 dark:hover:text-slate-100 dark:hover:bg-slate-700 transition-colors cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
        <i data-lucide="x" class="w-3 h-3" aria-hidden="true"></i>
      </button>
    </span>`;

  return `
            <!-- Unified Sticky Keyword Basket & Intake Launch Bar (Directly Above Cluster Table) -->
            <div id="discover-cluster-basket-bar" x-cloak x-show="clusterBasket.length > 0"
                 role="region" aria-label="Keyword Basket and Intake Launch Bar"
                 class="sticky top-3 z-30 rounded-2xl border pae-border bg-white/95 dark:bg-slate-900/95 backdrop-blur-md shadow-lg px-3.5 py-2.5 space-y-2">
              <div class="flex flex-col lg:flex-row lg:items-center justify-between gap-2.5">
                <div class="flex items-center gap-2 flex-wrap min-w-0">
                  <span class="px-2.5 py-1 rounded-lg bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 text-xs pae-num font-semibold shrink-0" x-text="clusterBasket.length + ' in Basket'"></span>
                  <template x-if="clusterBasket.length > 500">
                    <span class="px-2 py-0.5 rounded-md bg-amber-50 dark:bg-amber-950/60 border border-amber-200 dark:border-slate-700 text-[11px] font-mono font-semibold text-amber-700 dark:text-amber-400">Max 500 per batch</span>
                  </template>
                  <template x-if="clusterBasket.length > 0 && clusterBasket.length <= 3">
                    <div class="flex items-center gap-1.5 flex-wrap min-w-0">
                      <template x-for="kw in clusterBasket" :key="'inline-b-' + kw">${basketChip('inline-b-', 'truncate max-w-[160px]')}</template>
                    </div>
                  </template>
                  <template x-if="clusterBasket.length > 3">
                    <button type="button" @click="basketTrayOpen = !basketTrayOpen" :aria-expanded="basketTrayOpen ? 'true' : 'false'"
                            class="pae-btn gap-1 px-2.5 py-1 rounded-lg bg-slate-50 dark:bg-slate-800 text-[11px] font-semibold">
                      <span x-text="basketTrayOpen ? 'Hide chips' : ('Preview chips (' + clusterBasket.length + ')')"></span>
                      <i data-lucide="chevron-down" class="w-3 h-3 transition-transform" :class="basketTrayOpen ? 'rotate-180' : ''" aria-hidden="true"></i>
                    </button>
                  </template>
                </div>

                <div class="flex items-center gap-1.5 flex-wrap lg:flex-nowrap shrink-0">
                  <button type="button" @click="clearBasket()" class="pae-btn px-2.5 py-1.5 font-semibold whitespace-nowrap">Clear Basket</button>
                  <button type="button" @click="openBasketCampaignModal()" :disabled="clusterBasket.length > 500"
                          class="pae-btn px-2.5 py-1.5 bg-slate-50 dark:bg-slate-800 font-semibold disabled:opacity-50 whitespace-nowrap"
                          x-text="'+ Campaign (' + clusterBasket.length + ')'"></button>
                  <button type="button" @click="launchUnifiedDockHunt()" :disabled="isSubmittingHunt || isLaunchingClusterHunt || clusterBasket.length > 500"
                          class="pae-btn-pri px-3.5 py-1.5 disabled:opacity-50 whitespace-nowrap">
                    <i data-lucide="play" class="w-3.5 h-3.5" aria-hidden="true"></i>
                    <span x-text="isLaunchingClusterHunt ? 'Launching...' : ('Hunt Basket (' + clusterBasket.length + ')')">Hunt Basket</span>
                  </button>
                </div>
              </div>

              <template x-if="clusterBasket.length > 3 && basketTrayOpen">
                <div class="flex items-center gap-1.5 flex-wrap pt-2 border-t pae-border" :class="basketExpanded ? 'max-h-24 overflow-y-auto' : ''">
                  <template x-for="kw in getVisibleBasketKeywords()" :key="'tray-b-' + kw">${basketChip('tray-b-')}</template>
                  <template x-if="clusterBasket.length > 10">
                    <button type="button" @click="basketExpanded = !basketExpanded" class="pae-btn px-2 py-0.5 rounded-md text-[11px] font-mono font-semibold"
                            x-text="basketExpanded ? 'Collapse' : ('+' + (clusterBasket.length - 10) + ' more')"></button>
                  </template>
                </div>
              </template>
            </div>

            <!-- Cluster Table -->
            <div class="pae-card overflow-x-auto">
              <table class="w-full text-left border-collapse">
                <thead>
                  <tr class="border-b pae-border bg-slate-50 dark:bg-slate-950">
                    <th class="py-3 pl-4 pr-2 w-9">
                      <input type="checkbox" :checked="areAllCurrentPageClusterKeywordsSelected()" @change="toggleSelectCurrentClusterPage()"
                             aria-label="Select current page of cluster keywords" class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-500 cursor-pointer" />
                    </th>
                    ${renderClusterSortTh('keyword', 'Keyword', 'left', 'min-w-[220px]')}
                    ${renderClusterSortTh('volume', 'Search Volume', 'right', 'whitespace-nowrap')}
                    ${renderClusterSortTh('taxonomy', 'Taxonomy', 'center', 'whitespace-nowrap')}
                    ${renderClusterSortTh('weekly', '7d', 'right', 'whitespace-nowrap')}
                    ${renderClusterSortTh('monthly', '30d', 'right', 'whitespace-nowrap')}
                    ${renderClusterSortTh('yearly', '1y', 'right', 'whitespace-nowrap')}
                    ${renderStudioTh({ label: 'Sources', className: 'py-3 px-3 whitespace-nowrap' })}
                    ${renderStudioTh({ label: 'Actions', align: 'right', className: 'py-3 pl-3 pr-4 whitespace-nowrap' })}
                  </tr>
                </thead>
                <tbody class="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                  <template x-for="kw in getPaginatedClusterKeywords()" :key="kw.keyword">
                    <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors" :class="selectedClusterKeywords.includes(kw.keyword) ? 'bg-slate-50 dark:bg-slate-800/60' : ''">
                      <td class="py-2.5 pl-4 pr-2">
                        <input type="checkbox" :checked="selectedClusterKeywords.includes(kw.keyword)" @change="toggleClusterKeyword(kw.keyword)"
                               :aria-label="'Select keyword ' + decodeText(kw.keyword)" class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-500 cursor-pointer" />
                      </td>
                      <td class="py-2.5 px-3">
                        <div class="flex items-center gap-1.5 min-w-0">
                          <button type="button" @click="inspectIdeaPillTerm(kw.keyword)" class="font-semibold pae-text hover:underline text-left truncate max-w-[240px] cursor-pointer" x-text="formatCapsuleTerm(kw.keyword)"></button>
                          <a :href="buildKeywordHref(kw.keyword)" :aria-label="'Keyword dossier for ' + decodeText(kw.keyword)" class="px-1.5 py-0.5 rounded text-[10px] font-mono pae-muted hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 shrink-0">SERP</a>
                          <a :href="safeUrl(kw.idea_url || ('https://www.pinterest.com/search/pins/?q=' + encodeURIComponent(kw.keyword)))" target="_blank" rel="noopener noreferrer" :aria-label="'Open Pinterest for ' + decodeText(kw.keyword)"
                             class="p-0.5 rounded text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 shrink-0"><i data-lucide="arrow-up-right" class="w-3 h-3" aria-hidden="true"></i></a>
                        </div>
                      </td>
                      <td class="py-2.5 px-3 text-right pae-num whitespace-nowrap">
                        <template x-if="kw.volume != null && Number(kw.volume) > 0"><span class="font-semibold pae-text" x-text="formatNullableCount(kw.volume)"></span></template>
                        <template x-if="(kw.volume == null || Number(kw.volume) <= 0) && kw.volume_error"><button type="button" @click="retryClusterVolume(kw.keyword)" class="text-[11px] text-slate-600 dark:text-slate-300 underline cursor-pointer">Retry</button></template>
                        <template x-if="(kw.volume == null || Number(kw.volume) <= 0) && !kw.volume_error"><span class="pae-muted" x-text="kw.volume_enriched ? '—' : 'Pending'"></span></template>
                      </td>
                      <td class="py-2.5 px-3 text-center font-mono">
                        <span :class="kw.has_taxonomy ? 'pae-text font-semibold' : 'pae-muted'" x-text="kw.has_taxonomy ? 'Verified' : '—'"></span>
                      </td>
                      ${renderClusterDeltaCell('weekly_change')}
                      ${renderClusterDeltaCell('monthly_change')}
                      ${renderClusterDeltaCell('yearly_change')}
                      <td class="py-2.5 px-3 whitespace-nowrap">
                        <div class="flex items-center gap-1 flex-wrap max-w-[160px]">
                          <template x-for="src in getClusterRowSourceBadges(kw).slice(0, 4)" :key="src">
                            <span class="px-1.5 py-0.5 rounded text-[10px] font-medium bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300" x-text="src"></span>
                          </template>
                        </div>
                      </td>
                      <td class="py-2.5 pl-3 pr-4 text-right whitespace-nowrap">
                        <div class="inline-flex items-center gap-1.5">
                          <button type="button" @click="openSingleKeywordCampaignModal(kw.keyword)" aria-label="Add keyword to campaign" class="pae-btn px-2 py-1 rounded-lg bg-slate-50 dark:bg-slate-800 text-[11px] font-semibold">+ Campaign</button>
                          <button type="button" @click="huntSingleClusterKeyword(kw.keyword)" class="pae-btn-pri px-2.5 py-1 rounded-lg text-[11px]">Hunt</button>
                        </div>
                      </td>
                    </tr>
                  </template>
                  <template x-if="getPaginatedClusterKeywords().length === 0">
                    <tr><td colspan="9" class="py-8 px-4 text-center text-xs pae-muted">No cluster keywords match your current filters.</td></tr>
                  </template>
                </tbody>
              </table>

              <div class="border-t pae-border bg-slate-50 dark:bg-slate-950 px-4 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                <span class="pae-num pae-muted" x-text="getClusterPageRangeText()"></span>
                <div class="flex items-center gap-1.5 flex-wrap">
                  <select :value="clusterPageSize" @change="setClusterPageSize($event.target.value)" aria-label="Cluster keywords per page" class="pae-input px-2 py-1 rounded-lg font-mono mr-1">
                    <option value="10">10 / page</option>
                    <option value="25">25 / page</option>
                    <option value="50">50 / page</option>
                    <option value="100">100 / page</option>
                  </select>
                  <button type="button" @click="prevClusterPage()" :disabled="getSafeClusterPage() <= 1" class="pae-btn px-2.5 py-1 rounded-lg font-semibold disabled:opacity-40">Prev</button>
                  <template x-for="pg in buildPaginationItems(getSafeClusterPage(), getClusterTotalPages())" :key="'cp-' + pg.key">
                    <div class="inline-flex">
                      <template x-if="pg.isEllipsis"><span class="px-1.5 py-1 font-mono text-slate-400 select-none">...</span></template>
                      <template x-if="!pg.isEllipsis">
                        <button type="button" @click="setClusterPage(pg.page)" :aria-current="getSafeClusterPage() === pg.page ? 'page' : null"
                                class="min-w-[28px] px-2 py-1 rounded-lg border pae-num text-xs font-semibold transition-colors cursor-pointer"
                                :class="getSafeClusterPage() === pg.page ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900' : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'"
                                x-text="pg.label"></button>
                      </template>
                    </div>
                  </template>
                  <button type="button" @click="nextClusterPage()" :disabled="getSafeClusterPage() >= getClusterTotalPages()" class="pae-btn px-2.5 py-1 rounded-lg font-semibold disabled:opacity-40">Next</button>
                </div>
              </div>
            </div>`;
}

export function getNewbornClusterExplorerHtml() {
  return `
    <template x-if="activeView === 'cluster'">
      <section id="panel-discover-cluster" role="tabpanel" aria-labelledby="tab-discover-cluster" class="space-y-4">

        <!-- Cluster Builder Card -->
        <div class="pae-card p-4 sm:p-5 space-y-3.5">
          <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div>
              <h2 class="text-sm font-semibold pae-text">4-Source Cluster Builder</h2>
              <p class="text-xs pae-muted">Merges Pinterest Trends, Search Typeahead, Idea Page Taxonomy, and Search Bubbles into one deduplicated keyword cluster.</p>
            </div>
            <template x-if="recentClusters.length > 0">
              <div class="flex items-center gap-1.5 flex-wrap">
                <span class="text-[11px] pae-muted">Recent:</span>
                <template x-for="rc in recentClusters.slice(0, 5)" :key="rc.id">
                  <button type="button" @click="openSavedCluster(rc.id)"
                          class="px-2.5 py-1 rounded-lg border text-[11px] font-medium transition-colors cursor-pointer"
                          :class="activeCluster && Number(activeCluster.id) === Number(rc.id) ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900 font-semibold' : 'border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'">
                    <span x-text="decodeText(rc.seed_keyword)"></span>
                    <span class="pae-num text-[10px] opacity-75 ml-1" x-text="'(' + (rc.keyword_count || 0) + ')'"></span>
                  </button>
                </template>
              </div>
            </template>
          </div>

          <form @submit.prevent="buildClusterNow()" class="grid grid-cols-1 md:grid-cols-12 gap-2.5 items-end">
            <div class="md:col-span-3 space-y-1">
              <label for="cluster-seed-input" class="block text-[11px] font-mono uppercase pae-muted">Seed Keyword</label>
              <input id="cluster-seed-input" type="text" required x-model="clusterForm.seed_keyword" placeholder="e.g. soup, meal prep, nail designs..." class="pae-input w-full px-3 py-2 font-medium" />
            </div>
            <div class="md:col-span-2 space-y-1">
              <label for="cluster-l1-select" class="block text-[11px] font-mono uppercase pae-muted">Interest Category</label>
              <select id="cluster-l1-select" x-model="clusterForm.l1_interest" class="pae-input w-full px-2.5 py-2 font-medium">
                <option value="all">All Categories</option>
                <template x-for="cat in l1InterestsCatalog" :key="cat.slug"><option :value="cat.slug" x-text="cat.label"></option></template>
              </select>
            </div>
            <div class="md:col-span-2 space-y-1">
              <label for="cluster-include-input" class="block text-[11px] font-mono uppercase pae-muted">Include Terms</label>
              <input id="cluster-include-input" type="text" x-model="clusterForm.include_terms" placeholder="e.g. chicken, easy" class="pae-input w-full px-2.5 py-2" />
            </div>
            <div class="md:col-span-3 space-y-1">
              <label for="cluster-exclude-input" class="block text-[11px] font-mono uppercase pae-muted">Exclude Terms</label>
              <input id="cluster-exclude-input" type="text" x-model="clusterForm.exclude_terms" placeholder="e.g. vegan, keto" class="pae-input w-full px-2.5 py-2" />
            </div>
            <div class="md:col-span-2">
              <button type="submit" :disabled="isBuildingCluster || !clusterForm.seed_keyword.trim()" class="pae-btn-pri w-full px-4 py-2 disabled:opacity-60">
                <i data-lucide="network" class="w-3.5 h-3.5" :class="isBuildingCluster ? 'animate-spin' : ''" aria-hidden="true"></i>
                <span x-text="isBuildingCluster ? 'Building...' : 'Build Cluster'">Build Cluster</span>
              </button>
            </div>
          </form>
        </div>

        <template x-if="!isBuildingCluster && !activeCluster">
          <div class="pae-card border-dashed p-10 text-center space-y-2">
            <h3 class="text-sm font-semibold pae-text">Build a 4-Source Keyword Cluster</h3>
            <p class="text-xs pae-muted max-w-lg mx-auto">Enter a seed keyword above to combine Pinterest Trends, Typeahead suggestions, Idea Page taxonomy, and Search Bubbles, then select targets to launch a multi-surface hunt.</p>
          </div>
        </template>

        <template x-if="isBuildingCluster">
          <div class="pae-card p-6 space-y-3 animate-pulse">
            <div class="text-xs font-semibold text-slate-700 dark:text-slate-300">Building 4-source keyword cluster and enriching initial volumes...</div>
            <div class="h-10 w-full rounded-xl bg-slate-100 dark:bg-slate-800"></div>
            <div class="h-10 w-full rounded-xl bg-slate-100 dark:bg-slate-800"></div>
          </div>
        </template>

        <!-- Active Cluster Workspace -->
        <template x-if="!isBuildingCluster && activeCluster">
          <div class="space-y-4">
            <div class="pae-card p-4 space-y-3">
              <div class="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                <div class="space-y-1">
                  <div class="flex items-center gap-2 flex-wrap">
                    <span class="px-2 py-0.5 rounded-md bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 text-[10px] font-mono font-semibold uppercase">Cluster</span>
                    <h3 class="text-sm font-bold pae-text" x-text="decodeText(activeCluster.seed_keyword)"></h3>
                    <span class="text-xs pae-num pae-muted" x-text="(activeCluster.keyword_count || (activeCluster.keywords || []).length) + ' keywords · ' + (activeCluster.country || selectedCountry)"></span>
                  </div>
                  <div class="flex items-center gap-3 flex-wrap text-[11px] pae-num pae-muted">
                    <span>Trends: <strong class="pae-text" x-text="countClusterBySource('trends')"></strong></span>
                    <span>Typeahead: <strong class="pae-text" x-text="countClusterBySource('typeahead')"></strong></span>
                    <span>Idea / Related: <strong class="pae-text" x-text="countClusterBySource('idea_page')"></strong></span>
                    <span>Search Bubbles: <strong class="pae-text" x-text="countClusterBySource('search_bubbles')"></strong></span>
                    <span>Enriched: <strong class="pae-text" x-text="(activeCluster.enriched_count || 0) + ' / ' + (activeCluster.keyword_count || (activeCluster.keywords || []).length)"></strong></span>
                  </div>
                </div>

                <div class="flex flex-wrap items-center gap-2">
                  <div class="inline-flex p-0.5 rounded-lg border pae-border bg-slate-100 dark:bg-slate-950" role="group" aria-label="Capsule display mode">
                    <button type="button" @click="setCapsuleMode('smart_compound')" class="px-2.5 py-1 rounded-md text-[11px] font-semibold transition-colors cursor-pointer"
                            :class="capsuleMode === 'smart_compound' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400'">Smart Compound</button>
                    <button type="button" @click="setCapsuleMode('raw_capsule')" class="px-2.5 py-1 rounded-md text-[11px] font-semibold transition-colors cursor-pointer"
                            :class="capsuleMode === 'raw_capsule' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400'">Raw Capsule</button>
                  </div>

                  <template x-if="!isEnrichingCluster && getClusterCurrentPagePendingKeywords().length > 0">
                    <button type="button" @click="enrichCurrentClusterPageVolumes()" :disabled="isEnrichingClusterPage" class="pae-btn px-3 py-1.5 rounded-lg font-semibold disabled:opacity-50"
                            x-text="isEnrichingClusterPage ? 'Enriching Page...' : 'Enrich Page Vol'"></button>
                  </template>
                  <template x-if="!isEnrichingCluster && getClusterPendingVolumeCount() > 0">
                    <button type="button" @click="enrichClusterVolumesNow()" class="pae-btn px-3 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-800 font-semibold"
                            x-text="'Enrich All (' + getClusterPendingVolumeCount() + ')'"></button>
                  </template>
                  <template x-if="isEnrichingCluster">
                    <div class="inline-flex items-center gap-1.5">
                      <span class="pae-badge pae-num px-2.5 py-1.5 rounded-lg text-xs" x-text="'Enriching ' + enrichProgressDone + '/' + Math.max(enrichProgressTotal, enrichProgressDone) + '...'"></span>
                      <button type="button" @click="stopEnrichingCluster()" :disabled="enrichStopRequested" class="pae-btn px-2.5 py-1.5 rounded-lg font-semibold" x-text="enrichStopRequested ? 'Stopping...' : 'Stop'"></button>
                    </div>
                  </template>
                  <template x-if="!isEnrichingCluster && getClusterFailedVolumeCount() > 0">
                    <button type="button" @click="retryFailedClusterVolumes()" class="pae-btn px-3 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-800 font-semibold"
                            x-text="'Retry Failed (' + getClusterFailedVolumeCount() + ')'"></button>
                  </template>
                </div>
              </div>

              <template x-if="Array.isArray(activeCluster.discovered_accounts) && activeCluster.discovered_accounts.length > 0">
                <div class="pt-2.5 border-t pae-border flex items-center gap-2 flex-wrap">
                  <span class="text-[11px] font-semibold pae-muted">Typeahead Accounts:</span>
                  <template x-for="acc in activeCluster.discovered_accounts" :key="acc.username">
                    <a :href="safeUrl(acc.profile_url || ('https://www.pinterest.com/' + encodeURIComponent(acc.username) + '/'))" target="_blank" rel="noopener noreferrer"
                       class="pae-panel inline-flex items-center gap-1 px-2 py-0.5 rounded-lg text-[11px] font-mono text-slate-700 dark:text-slate-300 hover:underline">
                      <span x-text="'@' + acc.username"></span>
                    </a>
                  </template>
                </div>
              </template>

              <div class="pt-2.5 border-t pae-border space-y-2">
                <div class="flex flex-col xl:flex-row xl:items-center justify-between gap-2.5">
                  <div class="flex flex-wrap items-center gap-2">
                    <input type="search" x-model="clusterFilters.q" @input="resetClusterPage()" aria-label="Filter cluster keywords" placeholder="Filter keywords..." class="pae-input px-2.5 py-1.5 rounded-lg w-36" />
                    ${renderClusterFilterPopover({ kind: 'include', listProp: 'clusterIncludeTerms', draftProp: 'clusterIncludeDraft', submitFn: 'addClusterIncludeTerms', inputId: 'cluster-table-include-input', label: 'Include keyword', placeholder: 'e.g. soup, easy' })}
                    ${renderClusterFilterPopover({ kind: 'exclude', listProp: 'clusterExcludeTerms', draftProp: 'clusterExcludeDraft', submitFn: 'addClusterExcludeTerms', inputId: 'cluster-table-exclude-input', label: 'Exclude keyword', placeholder: 'e.g. vegan, keto' })}

                    <select x-model="clusterFilters.source" @change="resetClusterPage()" aria-label="Filter by source" class="pae-input px-2.5 py-1.5 rounded-lg">
                      <option value="all">All Sources</option>
                      <option value="trends">Trends</option>
                      <option value="typeahead">Typeahead</option>
                      <option value="idea_page">Idea Page / Related</option>
                      <option value="search_bubbles">Search Bubbles</option>
                    </select>

                    <button type="button" @click="clusterFilters.taxonomyOnly = !clusterFilters.taxonomyOnly; resetClusterPage()"
                            class="px-2.5 py-1.5 rounded-lg text-xs font-semibold border transition-colors cursor-pointer"
                            :class="clusterFilters.taxonomyOnly ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900' : 'bg-slate-50 dark:bg-slate-950 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'">Verified Taxonomy Only</button>

                    <label class="inline-flex items-center gap-1.5 text-xs pae-muted">
                      <span>Min Vol</span>
                      <input type="number" min="0" step="1000" x-model.number="clusterFilters.minVolume" @input="resetClusterPage()" @change="resetClusterPage()" placeholder="0" class="pae-input w-20 px-2 py-1 rounded-lg pae-num" />
                    </label>

                    <select :value="clusterFilters.sort" @change="setClusterSortBy($event.target.value)" aria-label="Sort cluster keywords" class="pae-input px-2.5 py-1.5 rounded-lg">
                      <option value="score">Sort: Cluster Rank</option>
                      <option value="keyword">Sort: Keyword</option>
                      <option value="volume">Sort: Search Volume</option>
                      <option value="taxonomy">Sort: Taxonomy</option>
                      <option value="weekly">Sort: 7d Growth</option>
                      <option value="monthly">Sort: 30d Growth</option>
                      <option value="yearly">Sort: 1y Growth</option>
                    </select>

                    <template x-if="hasActiveClusterFilters()">
                      <button type="button" @click="resetClusterFilters()" class="pae-btn px-2.5 py-1.5 rounded-lg">Reset filters</button>
                    </template>
                  </div>

                  <div class="flex items-center gap-1.5 flex-wrap text-xs">
                    <span class="text-[11px] pae-muted pae-num mr-1" x-text="getFilteredClusterKeywords().length + ' shown'"></span>
                    <button type="button" @click="selectTopClusterKeywords(5)" class="pae-btn px-2.5 py-1 rounded-lg bg-slate-50 dark:bg-slate-800 text-[11px] font-semibold">Top 5</button>
                    <button type="button" @click="selectTopClusterKeywords(10)" class="pae-btn px-2.5 py-1 rounded-lg bg-slate-50 dark:bg-slate-800 text-[11px] font-semibold">Top 10</button>
                    <button type="button" @click="selectAllClusterKeywords()" class="pae-btn px-2.5 py-1 rounded-lg bg-slate-50 dark:bg-slate-800 text-[11px] font-semibold" x-text="'Select All (' + getFilteredClusterKeywords().length + ')'">Select All</button>
                    <template x-if="selectedClusterKeywords.length > 0">
                      <button type="button" @click="clearClusterSelection()" class="px-2 py-1 text-[11px] pae-muted hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer">Clear</button>
                    </template>
                  </div>
                </div>

                <template x-if="clusterIncludeTerms.length > 0 || clusterExcludeTerms.length > 0">
                  <div class="flex items-center gap-1.5 flex-wrap pt-1.5 border-t pae-border">
                    <template x-for="inc in clusterIncludeTerms" :key="'c-inc-' + inc">
                      <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 text-[11px] font-medium">
                        <span x-text="'Include: ' + inc"></span>
                        <button type="button" @click="removeClusterIncludeTerm(inc)" :aria-label="'Remove include filter ' + inc" class="opacity-75 hover:opacity-100 cursor-pointer"><i data-lucide="x" class="w-3 h-3" aria-hidden="true"></i></button>
                      </span>
                    </template>
                    <template x-for="exc in clusterExcludeTerms" :key="'c-exc-' + exc">
                      <span class="pae-badge rounded-md">
                        <span x-text="'Exclude: ' + exc"></span>
                        <button type="button" @click="removeClusterExcludeTerm(exc)" :aria-label="'Remove exclude filter ' + exc" class="opacity-75 hover:opacity-100 cursor-pointer"><i data-lucide="x" class="w-3 h-3" aria-hidden="true"></i></button>
                      </span>
                    </template>
                  </div>
                </template>
              </div>
            </div>
${renderClusterTableAndBasketHtml()}
          </div>
        </template>

      </section>
    </template>
  `;
}
