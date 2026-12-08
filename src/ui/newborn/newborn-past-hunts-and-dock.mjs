/**
 * src/ui/newborn/newborn-past-hunts-and-dock.mjs
 *
 * Tab 4: Past Hunts (`activeView === 'history'`)
 * Plus the Auto-Hiding Single-Row Contextual Basket Command Bar (`#discover-launch-dock`)
 * (`POST /api/newborn/{discover,cluster/hunt,snowball,auto-run,fleet-dispatch}`).
 */

export function getNewbornPastHuntsAndDockHtml() {
  return `
    <!-- TAB 4: PAST HUNTS -->
    <template x-if="activeView === 'history'">
      <section id="panel-discover-history" role="tabpanel" aria-labelledby="tab-discover-history" class="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-2xs overflow-x-auto">
        <div class="flex flex-wrap items-center justify-between gap-2 px-4 py-3 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950">
          <div class="flex items-center gap-2 text-xs font-semibold text-slate-800 dark:text-slate-200">
            <i data-lucide="history" class="w-4 h-4 text-slate-500" aria-hidden="true"></i>
            <span>Past Hunts</span>
            <span class="px-2 py-0.5 rounded-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-[11px] font-mono tabular-nums text-slate-600 dark:text-slate-400" x-text="runs.length"></span>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <template x-if="selectedRunIds.length > 0">
              <button type="button"
                      @click="deleteSelectedRuns()"
                      :disabled="isBulkDeletingRuns"
                      class="px-2.5 py-1 rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold cursor-pointer disabled:opacity-50"
                      x-text="isBulkDeletingRuns ? 'Deleting...' : ('Delete Selected (' + selectedRunIds.length + ')')"></button>
            </template>
            <template x-if="failedOrEmptyRunsCount() > 0">
              <button type="button"
                      @click="clearFailedAndEmptyRuns()"
                      :disabled="isClearingRuns"
                      class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200 disabled:opacity-50 cursor-pointer"
                      x-text="isClearingRuns ? 'Clearing...' : ('Clear Failed & Empty (' + failedOrEmptyRunsCount() + ')')"></button>
            </template>
          </div>
        </div>

        <template x-if="runs.length === 0">
          <div class="p-8 text-center text-xs text-slate-500 dark:text-slate-400">
            No past hunts recorded yet. Launch a discovery hunt from the omnibar above.
          </div>
        </template>

        <template x-if="runs.length > 0">
          <table class="w-full text-left border-collapse">
            <thead>
              <tr class="border-b border-slate-200 dark:border-slate-800 text-[11px] uppercase tracking-wider text-slate-500 dark:text-slate-400">
                <th class="py-3 pl-4 pr-2 w-8">
                  <input type="checkbox" :checked="areAllVisibleRunsSelected()" @change="toggleSelectAllRuns()" aria-label="Select all deletable hunts"
                         class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-500 cursor-pointer" />
                </th>
                <th class="py-3 px-4 font-semibold">Hunt</th>
                <th class="py-3 px-4 font-semibold">Status</th>
                <th class="py-3 px-4 font-semibold">Scrolled / Matched / Qualified</th>
                <th class="py-3 px-4 font-semibold">Started</th>
                <th class="py-3 px-4 font-semibold text-right">Actions</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
              <template x-for="r in runs" :key="r.id">
                <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 cursor-pointer" tabindex="0" @click="selectPastRun(r)" @keydown.enter.prevent="selectPastRun(r)">
                  <td class="py-3 pl-4 pr-2 w-8" @click.stop>
                    <input type="checkbox" :checked="isRunSelected(r.id)" :disabled="isRunActiveStatus(r.status)"
                           @change="toggleRunSelection(r.id)" :aria-label="'Select hunt #' + r.id"
                           class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-500 cursor-pointer disabled:opacity-40" />
                  </td>
                  <td class="py-3 px-4">
                    <div class="font-semibold text-slate-900 dark:text-slate-100" x-text="'#' + r.id + ' · ' + decodeText(formatRunSeedLabel(r) || r.run_type)"></div>
                    <div class="text-[11px] text-slate-500 dark:text-slate-400 truncate max-w-md" x-text="r.progress_detail || r.execution_mode || ''"></div>
                  </td>
                  <td class="py-3 px-4">
                    <span class="px-2 py-0.5 rounded-md text-[11px] font-mono font-semibold"
                          :class="getRunStatusBadgeClass(r.status)"
                          x-text="getRunStatusLabel(r.status)"></span>
                  </td>
                  <td class="py-3 px-4 font-mono tabular-nums text-slate-700 dark:text-slate-300">
                    <span x-text="formatNullableCount(getRunFunnel(r).scrolled)"></span>
                    <span class="text-slate-400 mx-1">/</span>
                    <span x-text="formatNullableCount(getRunFunnel(r).matchedRepins)"></span>
                    <span class="text-slate-400 mx-1">/</span>
                    <strong class="text-slate-900 dark:text-slate-100" x-text="formatNullableCount(getRunFunnel(r).verifiedWinners)"></strong>
                  </td>
                  <td class="py-3 px-4 font-mono tabular-nums text-slate-500 dark:text-slate-400" x-text="formatShortTimestamp(r.started_at)"></td>
                  <td class="py-3 px-4 text-right whitespace-nowrap" @click.stop>
                    <div class="inline-flex items-center gap-1.5">
                      <button type="button" @click="openRunDetails(r.id)"
                              class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer">
                        Details
                      </button>
                      <button type="button" @click="selectPastRun(r)"
                              class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer">
                        Results
                      </button>
                      <template x-if="!isRunActiveStatus(r.status)">
                        <button type="button" @click="deletePastRun(r)" :disabled="deletingRunId === Number(r.id)"
                                aria-label="Delete hunt"
                                title="Delete hunt"
                                class="inline-flex items-center justify-center w-7 h-7 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-slate-100 transition-colors cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
                          <i data-lucide="trash-2" class="w-3.5 h-3.5" aria-hidden="true"></i>
                        </button>
                      </template>
                    </div>
                  </td>
                </tr>
              </template>
            </tbody>
          </table>
        </template>
      </section>
    </template>

    <!-- AUTO-HIDING SINGLE-ROW CONTEXTUAL BASKET COMMAND BAR -->
    <div id="discover-launch-dock"
         x-cloak
         x-show="clusterBasket.length > 0 || selectedPinIds.length > 0"
         class="sticky bottom-3 z-40 max-w-6xl mx-auto rounded-2xl border border-slate-200 dark:border-slate-800 bg-white/95 dark:bg-slate-900/95 backdrop-blur-md shadow-xl px-3.5 py-2.5 space-y-2">
      <div class="flex flex-col lg:flex-row lg:items-center justify-between gap-2.5">
        <!-- Left: Dark Basket Badge + Inline Chips (<= 3) or Preview Toggle (> 3) -->
        <div class="flex items-center gap-2 flex-wrap min-w-0">
          <span class="px-2.5 py-1 rounded-lg bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 text-xs font-mono tabular-nums font-semibold shrink-0"
                x-text="clusterBasket.length > 0 ? (clusterBasket.length + ' in Basket') : (selectedPinIds.length + ' Pins Selected')"></span>

          <template x-if="clusterBasket.length > 0 && clusterBasket.length <= 3">
            <div class="flex items-center gap-1.5 flex-wrap min-w-0">
              <template x-for="kw in clusterBasket" :key="'inline-b-' + kw">
                <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-[11px] text-slate-700 dark:text-slate-300">
                  <span class="truncate max-w-[160px]" x-text="decodeText(kw)"></span>
                  <button type="button" @click="removeFromBasket(kw)" :aria-label="'Remove ' + decodeText(kw)" class="inline-flex items-center justify-center w-5 h-5 rounded text-slate-600 hover:text-slate-900 hover:bg-slate-200 dark:text-slate-300 dark:hover:text-slate-100 dark:hover:bg-slate-700 transition-colors cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
                    <i data-lucide="x" class="w-3 h-3" aria-hidden="true"></i>
                  </button>
                </span>
              </template>
            </div>
          </template>

          <template x-if="clusterBasket.length > 3">
            <button type="button"
                    @click="basketTrayOpen = !basketTrayOpen"
                    :aria-expanded="basketTrayOpen ? 'true' : 'false'"
                    class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-[11px] font-semibold text-slate-700 dark:text-slate-200 cursor-pointer">
              <span x-text="basketTrayOpen ? 'Hide chips' : ('Preview chips (' + clusterBasket.length + ')')"></span>
              <i data-lucide="chevron-up" class="w-3 h-3 transition-transform" :class="basketTrayOpen ? '' : 'rotate-180'" aria-hidden="true"></i>
            </button>
          </template>
        </div>

        <!-- Right: Single-Row Command Actions -->
        <div class="flex items-center gap-1.5 flex-wrap lg:flex-nowrap shrink-0">
          <template x-if="clusterBasket.length > 0">
            <button type="button" @click="clearBasket()"
                    class="px-2.5 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer whitespace-nowrap">
              Clear Basket
            </button>
          </template>

          <template x-if="clusterBasket.length > 0">
            <button type="button" @click="openBasketCampaignModal()"
                    class="px-2.5 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer whitespace-nowrap"
                    x-text="'+ Campaign (' + clusterBasket.length + ')'"></button>
          </template>

          <template x-if="selectedPinIds.length > 0">
            <button type="button" @click="scrollRelatedPins(selectedPinIds)"
                    class="px-2.5 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer whitespace-nowrap"
                    x-text="'Snowball (' + selectedPinIds.length + ')'"></button>
          </template>

          <!-- Upward Modes Popover -->
          <div class="relative" @click.outside="dockModesOpen = false">
            <button type="button"
                    @click="dockModesOpen = !dockModesOpen"
                    aria-haspopup="true"
                    :aria-expanded="dockModesOpen ? 'true' : 'false'"
                    class="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer whitespace-nowrap">
              <span>Modes</span>
              <i data-lucide="chevron-up" class="w-3 h-3" aria-hidden="true"></i>
            </button>
            <template x-if="dockModesOpen">
              <div class="absolute bottom-full right-0 mb-2 w-64 z-50 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-xl p-1.5 space-y-1">
                <button type="button"
                        @click="dockModesOpen = false; runAutoCycleNow()"
                        :disabled="isSubmittingHunt"
                        class="w-full text-left px-3 py-2 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 text-xs font-semibold text-slate-800 dark:text-slate-200 cursor-pointer">
                  <div>Auto-Cycle (Watchlist + Hunt)</div>
                  <div class="text-[11px] font-normal text-slate-500 dark:text-slate-400">Run immediate forced discovery cycle</div>
                </button>
                <button type="button"
                        @click="dockModesOpen = false; dispatchFleetWorkflow()"
                        :disabled="isSubmittingHunt"
                        class="w-full text-left px-3 py-2 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 text-xs font-semibold text-slate-800 dark:text-slate-200 cursor-pointer">
                  <div>Background Workflow Dispatch</div>
                  <div class="text-[11px] font-normal text-slate-500 dark:text-slate-400">Dispatch async fleet crawl job</div>
                </button>
              </div>
            </template>
          </div>

          <button type="button" @click="launchUnifiedDockHunt()" :disabled="isSubmittingHunt || isLaunchingClusterHunt"
                  class="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white disabled:opacity-50 text-xs font-semibold cursor-pointer whitespace-nowrap">
            <i data-lucide="play" class="w-3.5 h-3.5" aria-hidden="true"></i>
            <span x-text="clusterBasket.length > 0 ? ('Hunt Basket (' + clusterBasket.length + ')') : 'Hunt Seed'">Hunt Basket</span>
          </button>
        </div>
      </div>

      <!-- Expandable Compact Chip Tray (> 3 keywords, max 10 shown unless expanded) -->
      <template x-if="clusterBasket.length > 3 && basketTrayOpen">
        <div class="flex items-center gap-1.5 flex-wrap pt-2 border-t border-slate-100 dark:border-slate-800"
             :class="basketExpanded ? 'max-h-24 overflow-y-auto' : ''">
          <template x-for="kw in getVisibleBasketKeywords()" :key="'tray-b-' + kw">
            <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-[11px] text-slate-700 dark:text-slate-300">
              <span x-text="decodeText(kw)"></span>
              <button type="button" @click="removeFromBasket(kw)" :aria-label="'Remove ' + decodeText(kw)" class="inline-flex items-center justify-center w-5 h-5 rounded text-slate-600 hover:text-slate-900 hover:bg-slate-200 dark:text-slate-300 dark:hover:text-slate-100 dark:hover:bg-slate-700 transition-colors cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
                <i data-lucide="x" class="w-3 h-3" aria-hidden="true"></i>
              </button>
            </span>
          </template>
          <template x-if="clusterBasket.length > 10">
            <button type="button" @click="basketExpanded = !basketExpanded"
                    class="px-2 py-0.5 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-[11px] font-mono font-semibold text-slate-700 dark:text-slate-200 cursor-pointer"
                    x-text="basketExpanded ? 'Collapse' : ('+' + (clusterBasket.length - 10) + ' more')"></button>
          </template>
        </div>
      </template>
    </div>
  `;
}
