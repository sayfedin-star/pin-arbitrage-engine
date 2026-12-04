/**
 * src/ui/newborn/newborn-cluster-explorer.mjs
 *
 * Tab 2: 4-Source Cluster Builder (`activeView === 'cluster'`)
 * Bound to `GET /api/newborn/clusters`, `GET /api/newborn/clusters/:id`,
 * `POST /api/newborn/cluster/{build,enrich,hunt}` (202 on hunt).
 * Features `Smart Compound` <-> `Raw Capsule` toggle, `Verified Taxonomy Only`,
 * `Min Vol`, and `Top 5 / Top 10 / Select All` selection controls.
 */

export function getNewbornClusterExplorerHtml() {
  return `
    <template x-if="activeView === 'cluster'">
      <section id="panel-discover-cluster" role="tabpanel" aria-labelledby="tab-discover-cluster" class="space-y-4">

        <!-- Cluster Builder Card -->
        <div class="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 sm:p-5 shadow-2xs space-y-3.5">
          <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div>
              <h2 class="text-sm font-semibold text-slate-900 dark:text-slate-100">4-Source Cluster Builder</h2>
              <p class="text-xs text-slate-500 dark:text-slate-400">
                Merges Pinterest Trends, Search Typeahead, Idea Page Taxonomy, and Related Interests into one deduplicated keyword cluster.
              </p>
            </div>

            <template x-if="recentClusters.length > 0">
              <div class="flex items-center gap-1.5 flex-wrap">
                <span class="text-[11px] text-slate-500 dark:text-slate-400">Recent:</span>
                <template x-for="rc in recentClusters.slice(0, 5)" :key="rc.id">
                  <button type="button"
                          @click="openSavedCluster(rc.id)"
                          class="px-2.5 py-1 rounded-lg border text-[11px] font-medium transition-colors cursor-pointer"
                          :class="activeCluster && Number(activeCluster.id) === Number(rc.id) ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900 font-semibold' : 'border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'">
                    <span x-text="decodeText(rc.seed_keyword)"></span>
                    <span class="font-mono tabular-nums text-[10px] opacity-75 ml-1" x-text="'(' + (rc.keyword_count || 0) + ')'"></span>
                  </button>
                </template>
              </div>
            </template>
          </div>

          <form @submit.prevent="buildClusterNow()" class="grid grid-cols-1 md:grid-cols-12 gap-2.5 items-end">
            <div class="md:col-span-3 space-y-1">
              <label for="cluster-seed-input" class="block text-[11px] font-mono uppercase text-slate-500 dark:text-slate-400">Seed Keyword</label>
              <input id="cluster-seed-input"
                     type="text"
                     required
                     x-model="clusterForm.seed_keyword"
                     placeholder="e.g. soup, meal prep, nail designs..."
                     class="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-xs font-medium text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-500" />
            </div>

            <div class="md:col-span-2 space-y-1">
              <label for="cluster-l1-select" class="block text-[11px] font-mono uppercase text-slate-500 dark:text-slate-400">Interest Category</label>
              <select id="cluster-l1-select"
                      x-model="clusterForm.l1_interest"
                      class="w-full px-2.5 py-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-xs font-medium text-slate-800 dark:text-slate-200">
                <option value="all">All Categories</option>
                <template x-for="cat in l1InterestsCatalog" :key="cat.slug">
                  <option :value="cat.slug" x-text="cat.label"></option>
                </template>
              </select>
            </div>

            <div class="md:col-span-2 space-y-1">
              <label for="cluster-include-input" class="block text-[11px] font-mono uppercase text-slate-500 dark:text-slate-400">Include Terms</label>
              <input id="cluster-include-input"
                     type="text"
                     x-model="clusterForm.include_terms"
                     placeholder="e.g. chicken, easy"
                     class="w-full px-2.5 py-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-xs text-slate-800 dark:text-slate-200 focus:outline-none focus:ring-2 focus:ring-slate-500" />
            </div>

            <div class="md:col-span-3 space-y-1">
              <label for="cluster-exclude-input" class="block text-[11px] font-mono uppercase text-slate-500 dark:text-slate-400">Exclude Terms</label>
              <input id="cluster-exclude-input"
                     type="text"
                     x-model="clusterForm.exclude_terms"
                     placeholder="e.g. vegan, keto"
                     class="w-full px-2.5 py-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-xs text-slate-800 dark:text-slate-200 focus:outline-none focus:ring-2 focus:ring-slate-500" />
            </div>

            <div class="md:col-span-2">
              <button type="submit"
                      :disabled="isBuildingCluster || !clusterForm.seed_keyword.trim()"
                      class="w-full inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white disabled:opacity-60 text-xs font-semibold transition-colors cursor-pointer">
                <i data-lucide="network" class="w-3.5 h-3.5" :class="isBuildingCluster ? 'animate-spin' : ''" aria-hidden="true"></i>
                <span x-text="isBuildingCluster ? 'Building...' : 'Build Cluster'">Build Cluster</span>
              </button>
            </div>
          </form>
        </div>

        <template x-if="!isBuildingCluster && !activeCluster">
          <div class="bg-white dark:bg-slate-900 rounded-2xl border border-dashed border-slate-300 dark:border-slate-700 p-10 text-center space-y-2">
            <h3 class="text-sm font-semibold text-slate-900 dark:text-slate-100">Build a 4-Source Keyword Cluster</h3>
            <p class="text-xs text-slate-500 dark:text-slate-400 max-w-lg mx-auto">
              Enter a seed keyword above to combine Pinterest Trends, Typeahead suggestions, Idea Page taxonomy, and Related Interests, then select targets to launch a multi-surface hunt.
            </p>
          </div>
        </template>

        <template x-if="isBuildingCluster">
          <div class="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-6 space-y-3 animate-pulse">
            <div class="text-xs font-semibold text-slate-700 dark:text-slate-300">Building 4-source keyword cluster and enriching initial volumes...</div>
            <div class="h-10 w-full rounded-xl bg-slate-100 dark:bg-slate-800"></div>
            <div class="h-10 w-full rounded-xl bg-slate-100 dark:bg-slate-800"></div>
          </div>
        </template>

        <!-- Active Cluster Workspace -->
        <template x-if="!isBuildingCluster && activeCluster">
          <div class="space-y-4">
            <div class="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 shadow-2xs space-y-3">
              <div class="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                <div class="space-y-1">
                  <div class="flex items-center gap-2 flex-wrap">
                    <span class="px-2 py-0.5 rounded-md bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 text-[10px] font-mono font-semibold uppercase">Cluster</span>
                    <h3 class="text-sm font-bold text-slate-900 dark:text-slate-100" x-text="decodeText(activeCluster.seed_keyword)"></h3>
                    <span class="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400"
                          x-text="(activeCluster.keyword_count || (activeCluster.keywords || []).length) + ' keywords · ' + (activeCluster.country || selectedCountry)"></span>
                  </div>
                  <div class="flex items-center gap-3 flex-wrap text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                    <span>Trends: <strong class="text-slate-900 dark:text-slate-100" x-text="countClusterBySource('trends')"></strong></span>
                    <span>Typeahead: <strong class="text-slate-900 dark:text-slate-100" x-text="countClusterBySource('typeahead')"></strong></span>
                    <span>Idea / Related: <strong class="text-slate-900 dark:text-slate-100" x-text="countClusterBySource('idea_page')"></strong></span>
                    <span>Enriched: <strong class="text-slate-900 dark:text-slate-100" x-text="(activeCluster.enriched_count || 0) + ' / ' + (activeCluster.keyword_count || (activeCluster.keywords || []).length)"></strong></span>
                  </div>
                </div>

                <div class="flex flex-wrap items-center gap-2">
                  <!-- Smart Compound <-> Raw Capsule Toggle -->
                  <div class="inline-flex p-0.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-950" role="group" aria-label="Capsule display mode">
                    <button type="button"
                            @click="setCapsuleMode('smart_compound')"
                            class="px-2.5 py-1 rounded-md text-[11px] font-semibold transition-colors cursor-pointer"
                            :class="capsuleMode === 'smart_compound' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400'">
                      Smart Compound
                    </button>
                    <button type="button"
                            @click="setCapsuleMode('raw_capsule')"
                            class="px-2.5 py-1 rounded-md text-[11px] font-semibold transition-colors cursor-pointer"
                            :class="capsuleMode === 'raw_capsule' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400'">
                      Raw Capsule
                    </button>
                  </div>

                  <template x-if="!isEnrichingCluster && getClusterPendingVolumeCount() > 0">
                    <button type="button"
                            @click="enrichClusterVolumesNow()"
                            class="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer"
                            x-text="'Enrich Volumes (' + getClusterPendingVolumeCount() + ')'"></button>
                  </template>

                  <template x-if="isEnrichingCluster">
                    <div class="inline-flex items-center gap-1.5">
                      <span class="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs font-mono tabular-nums text-slate-700 dark:text-slate-200"
                            x-text="'Enriching ' + enrichProgressDone + '/' + Math.max(enrichProgressTotal, enrichProgressDone) + '...'"></span>
                      <button type="button" @click="stopEnrichingCluster()" :disabled="enrichStopRequested"
                              class="px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer"
                              x-text="enrichStopRequested ? 'Stopping...' : 'Stop'"></button>
                    </div>
                  </template>

                  <template x-if="!isEnrichingCluster && getClusterFailedVolumeCount() > 0">
                    <button type="button"
                            @click="retryFailedClusterVolumes()"
                            class="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer"
                            x-text="'Retry Failed (' + getClusterFailedVolumeCount() + ')'"></button>
                  </template>

                  <button type="button"
                          @click="launchClusterHunt()"
                          :disabled="isLaunchingClusterHunt || selectedClusterKeywords.length === 0"
                          class="px-3.5 py-1.5 rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white disabled:opacity-50 text-xs font-semibold cursor-pointer"
                          x-text="isLaunchingClusterHunt ? 'Launching...' : ('Hunt Selected (' + selectedClusterKeywords.length + ')')"></button>
                </div>
              </div>

              <!-- Typeahead Discovered Accounts Strip -->
              <template x-if="Array.isArray(activeCluster.discovered_accounts) && activeCluster.discovered_accounts.length > 0">
                <div class="pt-2.5 border-t border-slate-100 dark:border-slate-800 flex items-center gap-2 flex-wrap">
                  <span class="text-[11px] font-semibold text-slate-500 dark:text-slate-400">Typeahead Accounts:</span>
                  <template x-for="acc in activeCluster.discovered_accounts" :key="acc.username">
                    <a :href="safeUrl(acc.profile_url || ('https://www.pinterest.com/' + encodeURIComponent(acc.username) + '/'))"
                       target="_blank"
                       rel="noopener noreferrer"
                       class="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-[11px] font-mono text-slate-700 dark:text-slate-300 hover:underline">
                      <span x-text="'@' + acc.username"></span>
                    </a>
                  </template>
                </div>
              </template>

              <!-- Filters & Top 5 / Top 10 / Select All Controls -->
              <div class="pt-2.5 border-t border-slate-100 dark:border-slate-800 space-y-2">
                <div class="flex flex-col xl:flex-row xl:items-center justify-between gap-2.5">
                  <div class="flex flex-wrap items-center gap-2">
                    <input type="search" x-model="clusterFilters.q" @input="resetClusterPage()" aria-label="Filter cluster keywords" placeholder="Filter keywords..."
                           class="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-xs text-slate-900 dark:text-slate-100 w-36" />

                    <!-- Cluster Include keyword popover -->
                    <div class="relative" @click.outside="if (clusterFilterPopover === 'include') clusterFilterPopover = ''">
                      <button type="button" @click="toggleClusterFilterPopover('include')" aria-haspopup="true" :aria-expanded="clusterFilterPopover === 'include'"
                              class="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border text-xs font-semibold transition-colors cursor-pointer"
                              :class="clusterIncludeTerms.length > 0 ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900' : 'bg-slate-50 dark:bg-slate-950 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'">
                        <span x-text="clusterIncludeTerms.length > 0 ? ('Include keyword (' + clusterIncludeTerms.length + ')') : 'Include keyword'">Include keyword</span>
                        <i data-lucide="chevron-down" class="w-3 h-3" aria-hidden="true"></i>
                      </button>
                      <template x-if="clusterFilterPopover === 'include'">
                        <div class="absolute left-0 mt-1.5 w-72 z-30 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-lg p-3">
                          <form @submit.prevent="addClusterIncludeTerms()" class="space-y-2">
                            <label for="cluster-table-include-input" class="block text-[11px] font-mono uppercase text-slate-500 dark:text-slate-400">Include Keyword</label>
                            <div class="flex items-center gap-1.5">
                              <input id="cluster-table-include-input" type="text" x-model="clusterIncludeDraft" placeholder="e.g. soup, easy"
                                     class="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-500" />
                              <button type="submit" :disabled="!clusterIncludeDraft.trim()" class="px-2.5 py-1.5 rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 disabled:opacity-50 text-xs font-semibold cursor-pointer">Add</button>
                            </div>
                          </form>
                        </div>
                      </template>
                    </div>

                    <!-- Cluster Exclude keyword popover -->
                    <div class="relative" @click.outside="if (clusterFilterPopover === 'exclude') clusterFilterPopover = ''">
                      <button type="button" @click="toggleClusterFilterPopover('exclude')" aria-haspopup="true" :aria-expanded="clusterFilterPopover === 'exclude'"
                              class="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border text-xs font-semibold transition-colors cursor-pointer"
                              :class="clusterExcludeTerms.length > 0 ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900' : 'bg-slate-50 dark:bg-slate-950 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'">
                        <span x-text="clusterExcludeTerms.length > 0 ? ('Exclude keyword (' + clusterExcludeTerms.length + ')') : 'Exclude keyword'">Exclude keyword</span>
                        <i data-lucide="chevron-down" class="w-3 h-3" aria-hidden="true"></i>
                      </button>
                      <template x-if="clusterFilterPopover === 'exclude'">
                        <div class="absolute left-0 mt-1.5 w-72 z-30 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-lg p-3">
                          <form @submit.prevent="addClusterExcludeTerms()" class="space-y-2">
                            <label for="cluster-table-exclude-input" class="block text-[11px] font-mono uppercase text-slate-500 dark:text-slate-400">Exclude Keyword</label>
                            <div class="flex items-center gap-1.5">
                              <input id="cluster-table-exclude-input" type="text" x-model="clusterExcludeDraft" placeholder="e.g. vegan, keto"
                                     class="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-500" />
                              <button type="submit" :disabled="!clusterExcludeDraft.trim()" class="px-2.5 py-1.5 rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 disabled:opacity-50 text-xs font-semibold cursor-pointer">Add</button>
                            </div>
                          </form>
                        </div>
                      </template>
                    </div>

                    <select x-model="clusterFilters.source" @change="resetClusterPage()" aria-label="Filter by source"
                            class="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-xs text-slate-700 dark:text-slate-200">
                      <option value="all">All Sources</option>
                      <option value="trends">Trends</option>
                      <option value="typeahead">Typeahead</option>
                      <option value="idea_page">Idea Page / Related</option>
                    </select>

                    <button type="button"
                            @click="clusterFilters.taxonomyOnly = !clusterFilters.taxonomyOnly; resetClusterPage()"
                            class="px-2.5 py-1.5 rounded-lg text-xs font-semibold border transition-colors cursor-pointer"
                            :class="clusterFilters.taxonomyOnly ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900' : 'bg-slate-50 dark:bg-slate-950 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'">
                      Verified Taxonomy Only
                    </button>

                    <label class="inline-flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-400">
                      <span>Min Vol</span>
                      <input type="number" min="0" step="1000" x-model.number="clusterFilters.minVolume" @input="resetClusterPage()" @change="resetClusterPage()" placeholder="0"
                             class="w-20 px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100" />
                    </label>

                    <select x-model="clusterFilters.sort" @change="resetClusterPage()" aria-label="Sort cluster keywords"
                            class="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-xs text-slate-700 dark:text-slate-200">
                      <option value="score">Sort: Cluster Rank</option>
                      <option value="volume">Sort: Search Volume</option>
                      <option value="monthly">Sort: 30d Growth</option>
                      <option value="weekly">Sort: 7d Growth</option>
                    </select>

                    <template x-if="hasActiveClusterFilters()">
                      <button type="button" @click="resetClusterFilters()"
                              class="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-medium text-slate-600 dark:text-slate-300 cursor-pointer">
                        Reset filters
                      </button>
                    </template>
                  </div>

                  <div class="flex items-center gap-1.5 flex-wrap text-xs">
                    <span class="text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums mr-1" x-text="getFilteredClusterKeywords().length + ' shown'"></span>
                    <button type="button" @click="selectTopClusterKeywords(5)" class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-[11px] font-semibold text-slate-700 dark:text-slate-200 cursor-pointer">Top 5</button>
                    <button type="button" @click="selectTopClusterKeywords(10)" class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-[11px] font-semibold text-slate-700 dark:text-slate-200 cursor-pointer">Top 10</button>
                    <button type="button" @click="selectAllClusterKeywords()" class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-[11px] font-semibold text-slate-700 dark:text-slate-200 cursor-pointer" x-text="'Select All (' + getFilteredClusterKeywords().length + ')'">Select All</button>
                    <template x-if="selectedClusterKeywords.length > 0">
                      <button type="button" @click="clearClusterSelection()" class="px-2 py-1 text-[11px] text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer">Clear</button>
                    </template>
                  </div>
                </div>

                <template x-if="clusterIncludeTerms.length > 0 || clusterExcludeTerms.length > 0">
                  <div class="flex items-center gap-1.5 flex-wrap pt-1.5 border-t border-slate-100 dark:border-slate-800">
                    <template x-for="inc in clusterIncludeTerms" :key="'c-inc-' + inc">
                      <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 text-[11px] font-medium">
                        <span x-text="'Include: ' + inc"></span>
                        <button type="button" @click="removeClusterIncludeTerm(inc)" :aria-label="'Remove include filter ' + inc" class="opacity-75 hover:opacity-100 cursor-pointer">
                          <i data-lucide="x" class="w-3 h-3" aria-hidden="true"></i>
                        </button>
                      </span>
                    </template>
                    <template x-for="exc in clusterExcludeTerms" :key="'c-exc-' + exc">
                      <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 border border-slate-300 dark:border-slate-600 text-slate-800 dark:text-slate-200 text-[11px] font-medium">
                        <span x-text="'Exclude: ' + exc"></span>
                        <button type="button" @click="removeClusterExcludeTerm(exc)" :aria-label="'Remove exclude filter ' + exc" class="opacity-75 hover:opacity-100 cursor-pointer">
                          <i data-lucide="x" class="w-3 h-3" aria-hidden="true"></i>
                        </button>
                      </span>
                    </template>
                  </div>
                </template>
              </div>
            </div>

            <!-- Cluster Table -->
            <div class="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-2xs overflow-x-auto">
              <table class="w-full text-left border-collapse">
                <thead>
                  <tr class="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-[11px] uppercase tracking-wider text-slate-500 dark:text-slate-400">
                    <th class="py-3 pl-4 pr-2 w-9">
                      <input type="checkbox"
                             :checked="areAllCurrentPageClusterKeywordsSelected()"
                             @change="toggleSelectCurrentClusterPage()"
                             aria-label="Select current page of cluster keywords"
                             class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-500 cursor-pointer" />
                    </th>
                    <th class="py-3 px-3 font-semibold min-w-[220px]">Keyword</th>
                    <th class="py-3 px-3 font-semibold text-right whitespace-nowrap">Volume</th>
                    <th class="py-3 px-3 font-semibold text-center whitespace-nowrap">Taxonomy</th>
                    <th class="py-3 px-3 font-semibold whitespace-nowrap">7d / 30d / 1y</th>
                    <th class="py-3 px-3 font-semibold whitespace-nowrap">Sources</th>
                    <th class="py-3 pl-3 pr-4 font-semibold text-right whitespace-nowrap">Actions</th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                  <template x-for="kw in getPaginatedClusterKeywords()" :key="kw.keyword">
                    <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors"
                        :class="selectedClusterKeywords.includes(kw.keyword) ? 'bg-slate-50 dark:bg-slate-800/60' : ''">
                      <td class="py-2.5 pl-4 pr-2">
                        <input type="checkbox"
                               :checked="selectedClusterKeywords.includes(kw.keyword)"
                               @change="toggleClusterKeyword(kw.keyword)"
                               :aria-label="'Select keyword ' + decodeText(kw.keyword)"
                               class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-500 cursor-pointer" />
                      </td>
                      <td class="py-2.5 px-3">
                        <div class="flex items-center gap-2 min-w-0">
                          <a :href="safeUrl(kw.idea_url || ('https://www.pinterest.com/search/pins/?q=' + encodeURIComponent(kw.keyword)))"
                             target="_blank"
                             rel="noopener noreferrer"
                             class="font-semibold text-slate-900 dark:text-slate-100 hover:underline truncate max-w-[260px]"
                             x-text="formatCapsuleTerm(kw.keyword)"></a>
                        </div>
                      </td>
                      <td class="py-2.5 px-3 text-right font-mono tabular-nums whitespace-nowrap">
                        <template x-if="kw.volume != null && Number(kw.volume) > 0">
                          <span class="font-semibold text-slate-900 dark:text-slate-100" x-text="formatNullableCount(kw.volume)"></span>
                        </template>
                        <template x-if="(kw.volume == null || Number(kw.volume) <= 0) && kw.volume_error">
                          <button type="button" @click="retryClusterVolume(kw.keyword)" class="text-[11px] text-slate-600 dark:text-slate-300 underline cursor-pointer">Retry</button>
                        </template>
                        <template x-if="(kw.volume == null || Number(kw.volume) <= 0) && !kw.volume_error">
                          <span class="text-slate-500 dark:text-slate-400" x-text="kw.volume_enriched ? '—' : 'Pending'"></span>
                        </template>
                      </td>
                      <td class="py-2.5 px-3 text-center font-mono">
                        <span :class="kw.has_taxonomy ? 'text-slate-900 dark:text-slate-100 font-semibold' : 'text-slate-500 dark:text-slate-400'"
                              x-text="kw.has_taxonomy ? 'Verified' : '—'"></span>
                      </td>
                      <td class="py-2.5 px-3 whitespace-nowrap font-mono tabular-nums text-[11px]">
                        <div class="inline-flex items-center gap-1">
                          <template x-if="kw.weekly_change != null">
                            <span class="px-1.5 py-0.5 rounded font-semibold"
                                  :class="Number(kw.weekly_change) > 0 ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400'"
                                  x-text="'7d ' + (Number(kw.weekly_change) > 0 ? '+' : '') + Math.round(kw.weekly_change) + '%'"></span>
                          </template>
                          <template x-if="kw.monthly_change != null">
                            <span class="px-1.5 py-0.5 rounded font-semibold"
                                  :class="Number(kw.monthly_change) > 0 ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400'"
                                  x-text="'30d ' + (Number(kw.monthly_change) > 0 ? '+' : '') + Math.round(kw.monthly_change) + '%'"></span>
                          </template>
                          <template x-if="kw.yearly_change != null">
                            <span class="px-1.5 py-0.5 rounded font-semibold"
                                  :class="Number(kw.yearly_change) > 0 ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400'"
                                  x-text="'1y ' + (Number(kw.yearly_change) > 0 ? '+' : '') + Math.round(kw.yearly_change) + '%'"></span>
                          </template>
                          <template x-if="kw.weekly_change == null && kw.monthly_change == null && kw.yearly_change == null">
                            <span class="text-slate-400">—</span>
                          </template>
                        </div>
                      </td>
                      <td class="py-2.5 px-3 whitespace-nowrap">
                        <div class="flex items-center gap-1 flex-wrap max-w-[180px]">
                          <template x-for="src in getClusterRowSourceBadges(kw).slice(0, 4)" :key="src">
                            <span class="px-1.5 py-0.5 rounded text-[10px] font-medium bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300" x-text="src"></span>
                          </template>
                        </div>
                      </td>
                      <td class="py-2.5 pl-3 pr-4 text-right whitespace-nowrap">
                        <div class="inline-flex items-center gap-1.5">
                          <button type="button" @click="openSingleKeywordCampaignModal(kw.keyword)" aria-label="Add keyword to campaign"
                                  class="px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-[11px] font-semibold text-slate-700 dark:text-slate-200 cursor-pointer">
                            + Campaign
                          </button>
                          <button type="button" @click="huntSingleClusterKeyword(kw.keyword)"
                                  class="px-2.5 py-1 rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-[11px] font-semibold cursor-pointer">
                            Hunt
                          </button>
                        </div>
                      </td>
                    </tr>
                  </template>
                  <template x-if="getPaginatedClusterKeywords().length === 0">
                    <tr>
                      <td colspan="7" class="py-8 px-4 text-center text-xs text-slate-500 dark:text-slate-400">
                        No cluster keywords match your current filters.
                      </td>
                    </tr>
                  </template>
                </tbody>
              </table>

              <!-- Cluster Pagination Footer -->
              <div class="border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 px-4 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                <span class="font-mono tabular-nums text-slate-600 dark:text-slate-400" x-text="getClusterPageRangeText()"></span>
                <div class="flex items-center gap-2 flex-wrap">
                  <select :value="clusterPageSize" @change="setClusterPageSize($event.target.value)" aria-label="Cluster keywords per page"
                          class="px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-mono text-slate-700 dark:text-slate-200">
                    <option value="25">25 / page</option>
                    <option value="50">50 / page</option>
                    <option value="100">100 / page</option>
                  </select>
                  <button type="button" @click="prevClusterPage()" :disabled="getSafeClusterPage() <= 1"
                          class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer">
                    Prev
                  </button>
                  <span class="font-mono tabular-nums text-slate-700 dark:text-slate-300" x-text="'Page ' + getSafeClusterPage() + ' / ' + getClusterTotalPages()"></span>
                  <button type="button" @click="nextClusterPage()" :disabled="getSafeClusterPage() >= getClusterTotalPages()"
                          class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer">
                    Next
                  </button>
                </div>
              </div>
            </div>
          </div>
        </template>

      </section>
    </template>
  `;
}
