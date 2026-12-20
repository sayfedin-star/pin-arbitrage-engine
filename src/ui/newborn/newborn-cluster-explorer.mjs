/**
 * src/ui/newborn/newborn-cluster-explorer.mjs
 *
 * Tab 2: 4-Source Cluster Builder (`activeView === 'cluster'`), Hybrid Enrich All
 * (Fleet [Background] default + explicit VPS Now for up to 10 keywords), and Cluster Table (`<= 300 NL`).
 * Bound to `GET /api/newborn/clusters`, `GET /api/newborn/clusters/:id`,
 * `GET /api/newborn/clusters/:id/keywords`, and `POST /api/newborn/cluster/{build,enrich,hunt}`.
 */

import { renderIcon } from '../shared/pae-icon.mjs';
import { renderClusterTableAndBasketHtml } from './newborn-cluster-table.mjs';

function renderClusterFilterPopover({ kind, listProp, draftProp, submitFn, inputId, label, placeholder }) {
  return `<div class="relative" @click.outside="if (clusterFilterPopover === '${kind}') clusterFilterPopover = ''">
    <button type="button" @click="toggleClusterFilterPopover('${kind}')" aria-haspopup="true" :aria-expanded="clusterFilterPopover === '${kind}'"
            class="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border text-xs font-semibold transition-colors cursor-pointer"
            :class="${listProp}.length > 0 ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900' : 'bg-slate-50 dark:bg-slate-950 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'">
      <span x-text="${listProp}.length > 0 ? ('${label} (' + ${listProp}.length + ')') : '${label}'">${label}</span>
      ${renderIcon('chevron-down', 'w-3 h-3')}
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
                <template x-for="rc in (recentClustersExpanded ? recentClusters : recentClusters.slice(0, 5))" :key="rc.id">
                  <button type="button" @click="openSavedCluster(rc.id)" :title="decodeText(rc.seed_keyword)"
                          class="px-2.5 py-1 rounded-lg border text-[11px] font-medium transition-colors cursor-pointer"
                          :class="activeCluster && Number(activeCluster.id) === Number(rc.id) ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900 font-semibold' : 'border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'">
                    <span x-text="decodeText(rc.seed_keyword)"></span>
                    <span class="pae-num text-[10px] opacity-75 ml-1" x-text="'(' + (rc.keyword_count || 0) + ')'"></span>
                  </button>
                </template>
                <template x-if="recentClusters.length > 5">
                  <button type="button" @click="recentClustersExpanded = !recentClustersExpanded"
                          class="px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-700 text-[11px] font-mono pae-muted hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer"
                          x-text="recentClustersExpanded ? 'Less' : ('+' + (recentClusters.length - 5) + ' more')"></button>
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
                ${renderIcon('network', 'w-3.5 h-3.5', `:class="isBuildingCluster ? 'animate-spin' : ''"`)}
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
                    <span>Verified Taxonomy: <strong class="pae-text" x-text="countClusterBySource('verified_taxonomy')"></strong></span>
                    <span>Enriched: <strong class="pae-text" x-text="(activeCluster.enriched_count || 0) + ' / ' + (activeCluster.keyword_count || (activeCluster.keywords || []).length)"></strong></span>
                    <template x-if="activeCluster.last_enriched_at || activeCluster.metadata?.last_enriched_at">
                      <span>Last Enriched (UTC): <strong class="pae-text" x-text="formatUtcDateTime(activeCluster.last_enriched_at || activeCluster.metadata?.last_enriched_at)"></strong></span>
                    </template>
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
                    <button type="button" @click="enrichCurrentClusterPageVolumes('direct')" :disabled="isEnrichingClusterPage" class="pae-btn px-3 py-1.5 rounded-lg font-semibold disabled:opacity-50"
                            x-text="isEnrichingClusterPage ? 'Enriching Page...' : ('Page VPS Now (' + Math.min(getClusterCurrentPagePendingKeywords().length, 10) + ')')"></button>
                  </template>
                  <template x-if="!isEnrichingCluster && getClusterPendingVolumeCount() > 0 && getClusterPendingVolumeCount() <= 10">
                    <div class="inline-flex items-center gap-1.5" role="group" aria-label="Cluster enrich execution choice">
                      <button type="button" @click="enrichClusterVolumesNow('fleet')" class="pae-btn-pri px-3 py-1.5 rounded-lg text-xs font-semibold"
                              x-text="'Fleet (Background) (' + getClusterPendingVolumeCount() + ')'"></button>
                      <button type="button" @click="enrichClusterVolumesNow('direct')" class="pae-btn px-3 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-800 text-xs font-semibold"
                              x-text="'VPS Now (' + getClusterPendingVolumeCount() + ')'"></button>
                    </div>
                  </template>
                  <template x-if="!isEnrichingCluster && getClusterPendingVolumeCount() > 10">
                    <button type="button" @click="enrichClusterVolumesNow('fleet')" class="pae-btn-pri px-3 py-1.5 rounded-lg text-xs font-semibold"
                            x-text="'Enrich All (' + getClusterPendingVolumeCount() + ') · Fleet (Background)'"></button>
                  </template>
                  <template x-if="isEnrichingCluster">
                    <div class="inline-flex items-center gap-1.5">
                      <span class="pae-badge pae-num px-2.5 py-1.5 rounded-lg text-xs" x-text="'Enriching ' + enrichProgressDone + '/' + Math.max(enrichProgressTotal, enrichProgressDone) + '...'"></span>
                      <button type="button" @click="stopEnrichingCluster()" :disabled="enrichStopRequested" class="pae-btn px-2.5 py-1.5 rounded-lg font-semibold" x-text="enrichStopRequested ? 'Stopping...' : 'Stop'"></button>
                    </div>
                  </template>
                  <template x-if="!isEnrichingCluster && getClusterFailedVolumeCount() > 0">
                    <button type="button" @click="retryFailedClusterVolumes('fleet')" class="pae-btn px-3 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-800 font-semibold"
                            x-text="'Retry Failed (' + getClusterFailedVolumeCount() + ') · Fleet'"></button>
                  </template>
                </div>
              </div>

              <template x-if="clusterEnrichQueuedMessage">
                <div class="pae-panel px-3 py-2 flex items-center justify-between gap-2 text-xs">
                  <span class="pae-text font-medium" x-text="clusterEnrichQueuedMessage"></span>
                  <button type="button" @click="openSavedCluster(activeCluster.id)" class="pae-btn px-2.5 py-1 rounded-lg text-[11px] font-semibold">Refresh Cluster</button>
                </div>
              </template>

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
                    <input type="search" x-model="clusterFilters.q" @input="onClusterSearchInput()" aria-label="Filter cluster keywords" placeholder="Filter keywords..." class="pae-input px-2.5 py-1.5 rounded-lg w-36" />
                    ${renderClusterFilterPopover({ kind: 'include', listProp: 'clusterIncludeTerms', draftProp: 'clusterIncludeDraft', submitFn: 'addClusterIncludeTerms', inputId: 'cluster-table-include-input', label: 'Include keyword', placeholder: 'e.g. soup, easy' })}
                    ${renderClusterFilterPopover({ kind: 'exclude', listProp: 'clusterExcludeTerms', draftProp: 'clusterExcludeDraft', submitFn: 'addClusterExcludeTerms', inputId: 'cluster-table-exclude-input', label: 'Exclude keyword', placeholder: 'e.g. vegan, keto' })}

                    <select x-model="clusterFilters.source" @change="onClusterFilterChange()" aria-label="Filter by source" class="pae-input px-2.5 py-1.5 rounded-lg">
                      <option value="all">All Sources</option>
                      <option value="trends">Trends</option>
                      <option value="typeahead">Typeahead</option>
                      <option value="idea_page">Idea Page / Related</option>
                      <option value="search_bubbles">Search Bubbles</option>
                    </select>

                    <button type="button" @click="clusterFilters.taxonomyOnly = !clusterFilters.taxonomyOnly; onClusterFilterChange()"
                            class="px-2.5 py-1.5 rounded-lg text-xs font-semibold border transition-colors cursor-pointer"
                            :class="clusterFilters.taxonomyOnly ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900' : 'bg-slate-50 dark:bg-slate-950 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'">Verified Taxonomy Only</button>

                    <label class="inline-flex items-center gap-1.5 text-xs pae-muted">
                      <span>Min Vol</span>
                      <input type="number" min="0" step="1000" x-model.number="clusterFilters.minVolume" @input="onClusterSearchInput()" @change="onClusterFilterChange()" placeholder="0" class="pae-input w-20 px-2 py-1 rounded-lg pae-num" />
                    </label>

                    <select :value="clusterFilters.sort" @change="setClusterSortBy($event.target.value)" aria-label="Sort cluster keywords" class="pae-input px-2.5 py-1.5 rounded-lg">
                      <option value="score">Sort: Cluster Rank</option>
                      <option value="keyword">Sort: Keyword</option>
                      <option value="volume">Sort: Search Volume</option>
                      <option value="taxonomy">Sort: Taxonomy</option>
                      <option value="weekly">Sort: 7d Growth</option>
                      <option value="monthly">Sort: 30d Growth</option>
                      <option value="yearly">Sort: 1y Growth</option>
                      <option value="predicted_90d">Sort: 90d Peak</option>
                      <option value="last_enriched">Sort: Last Enriched (UTC)</option>
                    </select>

                    <template x-if="hasActiveClusterFilters()">
                      <button type="button" @click="resetClusterFilters()" class="pae-btn px-2.5 py-1.5 rounded-lg">Reset filters</button>
                    </template>
                  </div>

                  <div class="flex items-center gap-1.5 flex-wrap text-xs">
                    <span class="text-[11px] pae-muted pae-num mr-1" x-text="getClusterFilteredTotalCount() + ' matching'"></span>
                    <button type="button" @click="selectTopClusterKeywords(5)" class="pae-btn px-2.5 py-1 rounded-lg bg-slate-50 dark:bg-slate-800 text-[11px] font-semibold">Top 5</button>
                    <button type="button" @click="selectTopClusterKeywords(10)" class="pae-btn px-2.5 py-1 rounded-lg bg-slate-50 dark:bg-slate-800 text-[11px] font-semibold">Top 10</button>
                    <button type="button" @click="selectAllMatchingClusterKeywords()" :disabled="isSelectingAllMatching || getClusterFilteredTotalCount() === 0"
                            class="pae-btn px-2.5 py-1 rounded-lg bg-slate-50 dark:bg-slate-800 text-[11px] font-semibold disabled:opacity-50"
                            x-text="isSelectingAllMatching ? 'Selecting...' : ('Select All Matching (' + Math.min(getClusterFilteredTotalCount(), 500) + ')')">Select All Matching</button>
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
                        <button type="button" @click="removeClusterIncludeTerm(inc)" :aria-label="'Remove include filter ' + inc" class="opacity-75 hover:opacity-100 cursor-pointer">${renderIcon('x', 'w-3 h-3')}</button>
                      </span>
                    </template>
                    <template x-for="exc in clusterExcludeTerms" :key="'c-exc-' + exc">
                      <span class="pae-badge rounded-md">
                        <span x-text="'Exclude: ' + exc"></span>
                        <button type="button" @click="removeClusterExcludeTerm(exc)" :aria-label="'Remove exclude filter ' + exc" class="opacity-75 hover:opacity-100 cursor-pointer">${renderIcon('x', 'w-3 h-3')}</button>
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
