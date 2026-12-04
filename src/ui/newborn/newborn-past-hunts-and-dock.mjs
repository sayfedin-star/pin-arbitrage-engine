/**
 * src/ui/newborn/newborn-past-hunts-and-dock.mjs
 *
 * Tab 4: Past Hunts (`activeView === 'history'`)
 * Plus the Sticky Bottom Unified Launch & Surface Selection Dock
 * (`Search`, `Idea Page`, `Boards`, `Related Pins`, `Home Feed` +
 * `POST /api/newborn/{discover,snowball,auto-run,fleet-dispatch}`).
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
            No past hunts recorded yet. Launch a discovery hunt from the dock below.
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
                                class="p-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer disabled:opacity-50">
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

    <!-- STICKY BOTTOM UNIFIED LAUNCH & SURFACE SELECTION DOCK -->
    <div id="discover-launch-dock"
         class="sticky bottom-3 z-40 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white/95 dark:bg-slate-900/95 backdrop-blur-md shadow-xl p-3.5 space-y-2.5">
      <div class="flex flex-col xl:flex-row xl:items-center justify-between gap-3">
        <!-- 5 Surface Checkboxes -->
        <div class="flex items-center gap-2 flex-wrap" role="group" aria-label="Discovery surface selection">
          <span class="text-[11px] font-mono uppercase text-slate-500 dark:text-slate-400 mr-1">Surfaces:</span>
          <label class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-xs font-medium cursor-pointer select-none"
                 :class="huntPaths.search.enabled ? 'border-slate-900 dark:border-slate-100 bg-slate-100 dark:bg-slate-800 text-slate-900 dark:text-slate-100 font-semibold' : 'border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400'">
            <input type="checkbox" x-model="huntPaths.search.enabled" class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-500 cursor-pointer" />
            <span>Search</span>
          </label>
          <label class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-xs font-medium cursor-pointer select-none"
                 :class="huntPaths.idea_page.enabled ? 'border-slate-900 dark:border-slate-100 bg-slate-100 dark:bg-slate-800 text-slate-900 dark:text-slate-100 font-semibold' : 'border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400'">
            <input type="checkbox" x-model="huntPaths.idea_page.enabled" class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-500 cursor-pointer" />
            <span>Idea Page</span>
          </label>
          <label class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-xs font-medium cursor-pointer select-none"
                 :class="huntPaths.boards.enabled ? 'border-slate-900 dark:border-slate-100 bg-slate-100 dark:bg-slate-800 text-slate-900 dark:text-slate-100 font-semibold' : 'border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400'">
            <input type="checkbox" x-model="huntPaths.boards.enabled" class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-500 cursor-pointer" />
            <span>Boards</span>
          </label>
          <label class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-xs font-medium cursor-pointer select-none"
                 :class="huntPaths.related.enabled ? 'border-slate-900 dark:border-slate-100 bg-slate-100 dark:bg-slate-800 text-slate-900 dark:text-slate-100 font-semibold' : 'border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400'">
            <input type="checkbox" x-model="huntPaths.related.enabled" class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-500 cursor-pointer" />
            <span>Related Pins</span>
          </label>
          <label class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-xs font-medium cursor-pointer select-none"
                 :class="huntPaths.home_feed.enabled ? 'border-slate-900 dark:border-slate-100 bg-slate-100 dark:bg-slate-800 text-slate-900 dark:text-slate-100 font-semibold' : 'border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400'">
            <input type="checkbox" x-model="huntPaths.home_feed.enabled" class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-500 cursor-pointer" />
            <span>Home Feed</span>
          </label>
        </div>

        <!-- Unified Launch Actions -->
        <div class="flex flex-wrap items-center gap-2 shrink-0">
          <template x-if="clusterBasket.length > 0">
            <button type="button" @click="clearBasket()"
                    class="px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer">
              Clear Basket
            </button>
          </template>

          <template x-if="clusterBasket.length > 0">
            <button type="button" @click="openBasketCampaignModal()"
                    class="px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer"
                    x-text="'Add to Campaign (' + clusterBasket.length + ')'"></button>
          </template>

          <template x-if="selectedPinIds.length > 0">
            <button type="button" @click="scrollRelatedPins(selectedPinIds)"
                    class="px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer"
                    x-text="'Snowball (' + selectedPinIds.length + ')'"></button>
          </template>

          <button type="button" @click="runAutoCycleNow()" :disabled="isSubmittingHunt"
                  class="px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer disabled:opacity-50">
            Auto-Run
          </button>

          <button type="button" @click="dispatchFleetWorkflow()" :disabled="isSubmittingHunt"
                  class="px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer disabled:opacity-50">
            Fleet Dispatch
          </button>

          <button type="button" @click="launchUnifiedDockHunt()" :disabled="isSubmittingHunt || isLaunchingClusterHunt"
                  class="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white disabled:opacity-50 text-xs font-semibold cursor-pointer">
            <i data-lucide="play" class="w-3.5 h-3.5" aria-hidden="true"></i>
            <span x-text="clusterBasket.length > 0 ? ('Discover Basket (' + clusterBasket.length + ')') : 'Discover Seed'">Discover Seed</span>
          </button>
        </div>
      </div>

      <!-- Compact Basket Pills Strip when keywords collected (max 10 shown unless expanded) -->
      <template x-if="clusterBasket.length > 0">
        <div class="flex items-center gap-1.5 flex-wrap pt-2 border-t border-slate-100 dark:border-slate-800"
             :class="basketExpanded ? 'max-h-20 overflow-y-auto' : ''">
          <span class="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400" x-text="'Basket (' + clusterBasket.length + '):'"></span>
          <template x-for="kw in getVisibleBasketKeywords()" :key="kw">
            <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-[11px] text-slate-700 dark:text-slate-300">
              <span x-text="decodeText(kw)"></span>
              <button type="button" @click="removeFromBasket(kw)" :aria-label="'Remove ' + decodeText(kw)" class="text-slate-400 hover:text-slate-900 dark:hover:text-white cursor-pointer">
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
