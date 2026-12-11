/**
 * src/ui/newborn/newborn-header-and-launchpad.mjs
 *
 * Calm Slate Monochrome Discovery Studio Header, Unified Seed Omnibar,
 * Row 2 Top `Surfaces:` Pill Toggles + `Pin Targets` Popover + Live `/settings` Defaults Readout,
 * Compact Collapsible Idea Page Strip, Live HTTP 202 Progress Bar, and 4-Tab Bar.
 */

import { getNewbornIdeaPageStripHtml } from './newborn-idea-page-strip.mjs';

export function getNewbornHeaderAndLaunchpadHtml({ folderId = '' } = {}) {
  const safeFolderId = String(folderId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  const isCampaignScoped = Boolean(safeFolderId);
  return `
    <header class="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
      <div class="min-w-0">
        <div class="flex items-center gap-2.5 flex-wrap">
          <div class="w-9 h-9 rounded-xl bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 flex items-center justify-center text-slate-700 dark:text-slate-200 shrink-0">
            <i data-lucide="compass" class="w-4 h-4" aria-hidden="true"></i>
          </div>
          <h1 class="text-xl sm:text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100">${isCampaignScoped ? 'Campaign Discovery' : 'Discovery Studio'}</h1>
        </div>
        <p class="text-xs sm:text-sm text-slate-500 dark:text-slate-400 mt-1">
          ${isCampaignScoped
            ? 'Run multi-surface discovery scoped to this campaign folder and review qualified pins and past hunts.'
            : 'Explore 52-week Pinterest Trends, build 4-source keyword clusters, review qualified pins, and launch multi-surface hunts.'}
        </p>
      </div>

      <div class="flex items-center gap-2 shrink-0">
        ${isCampaignScoped
          ? `<a href="/discover?folder_id=${safeFolderId}"
               class="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200 shadow-2xs transition-colors">
              <span>Open in Discovery Studio</span>
              <i data-lucide="arrow-up-right" class="w-3.5 h-3.5" aria-hidden="true"></i>
            </a>`
          : ''}
        <a href="/settings"
           class="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200 shadow-2xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
          <i data-lucide="sliders-horizontal" class="w-4 h-4 text-slate-500 dark:text-slate-400" aria-hidden="true"></i>
          <span>Workspace Settings</span>
        </a>
      </div>
    </header>

    <template x-if="cookieStatus && !cookieStatus.has_cookie">
      <div class="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div class="flex items-start gap-2.5 min-w-0">
          <i data-lucide="key-round" class="w-4 h-4 text-slate-500 dark:text-slate-400 shrink-0 mt-0.5" aria-hidden="true"></i>
          <div class="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
            <strong class="font-semibold text-slate-900 dark:text-slate-100">Session cookie not active.</strong>
            Authenticated deep-scroll surfaces use guest fallback until a valid session cookie is saved in Settings.
          </div>
        </div>
        <a href="/settings#cookie"
           class="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold shrink-0 transition-colors">
          <span>Configure Cookie</span>
        </a>
      </div>
    </template>

    <!-- Unified Seed Omnibar + Country Selector + Live /settings Defaults Readout -->
    <section aria-label="Discovery omnibar" class="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 sm:p-5 shadow-2xs space-y-3.5">
      <form @submit.prevent="onOmnibarSubmit()" class="flex flex-col lg:flex-row items-stretch lg:items-center gap-2.5">
        <div class="relative flex-1 min-w-0">
          <i data-lucide="search" class="w-4 h-4 text-slate-400 dark:text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" aria-hidden="true"></i>
          <input type="text"
                 x-model="huntInput"
                 @input.debounce.450ms="lookupIdeaPage(huntInput)"
                 aria-label="Enter a seed keyword, Pinterest board URL, or pin ID"
                 placeholder="Enter a seed keyword (e.g. meal prep), board URL, or pin ID..."
                 class="w-full pl-10 pr-9 py-2.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-slate-500 transition-colors" />
          <template x-if="huntInput && huntInput.trim().length > 0">
            <button type="button"
                    @click="huntInput = ''; ideaPageInfo = null"
                    aria-label="Clear seed input"
                    class="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer">
              <i data-lucide="x" class="w-3.5 h-3.5" aria-hidden="true"></i>
            </button>
          </template>
        </div>

        <div class="flex flex-wrap sm:flex-nowrap items-center gap-2 shrink-0">
          <select x-model="selectedCountry"
                  @change="onCountryChanged()"
                  aria-label="Country selector"
                  class="px-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-xs font-medium text-slate-800 dark:text-slate-200 focus:outline-none focus:ring-2 focus:ring-slate-500">
            <template x-for="c in supportedCountries" :key="c.code">
              <option :value="c.code" x-text="c.label"></option>
            </template>
          </select>

          <button type="button"
                  @click="inspectSeedTrends()"
                  :disabled="!huntInput.trim() || isLoadingTrends"
                  class="inline-flex items-center justify-center gap-1.5 px-3.5 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 disabled:opacity-50 text-xs font-semibold text-slate-700 dark:text-slate-200 transition-colors cursor-pointer">
            <i data-lucide="trending-up" class="w-3.5 h-3.5" aria-hidden="true"></i>
            <span>Trends</span>
          </button>

          <button type="button"
                  @click="buildClusterFromOmnibar()"
                  :disabled="!huntInput.trim() || isBuildingCluster"
                  class="inline-flex items-center justify-center gap-1.5 px-3.5 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 disabled:opacity-50 text-xs font-semibold text-slate-700 dark:text-slate-200 transition-colors cursor-pointer">
            <i data-lucide="network" class="w-3.5 h-3.5" aria-hidden="true"></i>
            <span>Build Cluster</span>
          </button>

          <button type="submit"
                  :disabled="isSubmittingHunt"
                  class="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white disabled:opacity-60 text-xs font-semibold shadow-2xs transition-colors cursor-pointer">
            <i data-lucide="radar" class="w-4 h-4" :class="isSubmittingHunt ? 'animate-spin' : ''" aria-hidden="true"></i>
            <span x-text="isSubmittingHunt ? 'Launching...' : 'Launch Hunt'">Launch Hunt</span>
          </button>
        </div>
      </form>

      <!-- Row 2: Top Surfaces Pill Toggles + Pin Targets Popover + Workspace Defaults + Related Auto-Trigger -->
      <div class="flex flex-col xl:flex-row xl:items-center justify-between gap-2.5 px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-xs">
        <div class="flex items-center gap-1.5 flex-wrap" role="group" aria-label="Discovery surface selection">
          <span class="text-[11px] font-mono uppercase text-slate-500 dark:text-slate-400 mr-0.5">Surfaces:</span>
          <button type="button"
                  @click="huntPaths.search.enabled = !huntPaths.search.enabled"
                  :aria-pressed="huntPaths.search.enabled ? 'true' : 'false'"
                  class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border text-[11px] font-mono tabular-nums transition-colors cursor-pointer"
                  :class="huntPaths.search.enabled ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900 font-semibold' : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'"
                  x-text="'Search ' + (huntPaths.search.target_pins || 500)"></button>
          <button type="button"
                  @click="huntPaths.idea_page.enabled = !huntPaths.idea_page.enabled"
                  :aria-pressed="huntPaths.idea_page.enabled ? 'true' : 'false'"
                  class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border text-[11px] font-mono tabular-nums transition-colors cursor-pointer"
                  :class="huntPaths.idea_page.enabled ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900 font-semibold' : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'"
                  x-text="'Idea Page ' + (huntPaths.idea_page.target_pins || 250)"></button>
          <button type="button"
                  @click="huntPaths.boards.enabled = !huntPaths.boards.enabled"
                  :aria-pressed="huntPaths.boards.enabled ? 'true' : 'false'"
                  class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border text-[11px] font-mono tabular-nums transition-colors cursor-pointer"
                  :class="huntPaths.boards.enabled ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900 font-semibold' : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'"
                  x-text="'Boards ' + (huntPaths.boards.max_boards || 10) + '×' + (huntPaths.boards.target_pins_per_board || 100)"></button>
          <button type="button"
                  @click="huntPaths.related.enabled = !huntPaths.related.enabled"
                  :aria-pressed="huntPaths.related.enabled ? 'true' : 'false'"
                  class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border text-[11px] font-mono tabular-nums transition-colors cursor-pointer"
                  :class="huntPaths.related.enabled ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900 font-semibold' : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'"
                  x-text="'Related Pins ' + (huntPaths.related.target_pins || 300)"></button>
          <button type="button"
                  @click="huntPaths.home_feed.enabled = !huntPaths.home_feed.enabled"
                  :aria-pressed="huntPaths.home_feed.enabled ? 'true' : 'false'"
                  class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border text-[11px] font-mono tabular-nums transition-colors cursor-pointer"
                  :class="huntPaths.home_feed.enabled ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900 font-semibold' : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'"
                  x-text="'Home Feed ' + (huntPaths.home_feed.target_pins || 250)"></button>

          <!-- Pin Targets Inline Popover -->
          <div class="relative" @click.outside="pinTargetsPopoverOpen = false">
            <button type="button"
                    @click="pinTargetsPopoverOpen = !pinTargetsPopoverOpen; refreshIcons()"
                    aria-haspopup="true"
                    :aria-expanded="pinTargetsPopoverOpen ? 'true' : 'false'"
                    class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-[11px] font-semibold text-slate-700 dark:text-slate-200 transition-colors cursor-pointer">
              <i data-lucide="sliders-horizontal" class="w-3 h-3 text-slate-500 dark:text-slate-400" aria-hidden="true"></i>
              <span>Pin Targets</span>
            </button>
            <template x-if="pinTargetsPopoverOpen">
              <div class="absolute left-0 mt-1.5 w-72 z-30 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-lg p-3 space-y-2.5">
                <div class="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-2">
                  <span class="text-[11px] font-mono uppercase font-semibold text-slate-700 dark:text-slate-200">Surface Pin Targets</span>
                  <button type="button" @click="pinTargetsPopoverOpen = false" aria-label="Close pin targets" class="text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer">
                    <i data-lucide="x" class="w-3.5 h-3.5" aria-hidden="true"></i>
                  </button>
                </div>
                <div class="space-y-2 text-xs">
                  <label class="flex items-center justify-between gap-2">
                    <span class="text-slate-600 dark:text-slate-300">Search Pins</span>
                    <input type="number" min="25" max="1000" step="25" x-model.number="huntPaths.search.target_pins" aria-label="Search target pins"
                           class="w-24 px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 font-mono tabular-nums text-right text-slate-900 dark:text-slate-100" />
                  </label>
                  <label class="flex items-center justify-between gap-2">
                    <span class="text-slate-600 dark:text-slate-300">Idea Page Pins</span>
                    <input type="number" min="10" max="1000" step="10" x-model.number="huntPaths.idea_page.target_pins" aria-label="Idea Page target pins"
                           class="w-24 px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 font-mono tabular-nums text-right text-slate-900 dark:text-slate-100" />
                  </label>
                  <label class="flex items-center justify-between gap-2">
                    <span class="text-slate-600 dark:text-slate-300">Max Boards</span>
                    <input type="number" min="1" max="50" step="1" x-model.number="huntPaths.boards.max_boards" aria-label="Boards max boards"
                           class="w-24 px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 font-mono tabular-nums text-right text-slate-900 dark:text-slate-100" />
                  </label>
                  <label class="flex items-center justify-between gap-2">
                    <span class="text-slate-600 dark:text-slate-300">Pins / Board</span>
                    <input type="number" min="25" max="400" step="25" x-model.number="huntPaths.boards.target_pins_per_board" aria-label="Pins per board target"
                           class="w-24 px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 font-mono tabular-nums text-right text-slate-900 dark:text-slate-100" />
                  </label>
                  <label class="flex items-center justify-between gap-2">
                    <span class="text-slate-600 dark:text-slate-300">Related Pins</span>
                    <input type="number" min="25" max="2000" step="25" x-model.number="huntPaths.related.target_pins" aria-label="Related Pins target pins"
                           class="w-24 px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 font-mono tabular-nums text-right text-slate-900 dark:text-slate-100" />
                  </label>
                  <label class="flex items-center justify-between gap-2">
                    <span class="text-slate-600 dark:text-slate-300">Home Feed Pins</span>
                    <input type="number" min="25" max="2000" step="25" x-model.number="huntPaths.home_feed.target_pins" aria-label="Home Feed target pins"
                           class="w-24 px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 font-mono tabular-nums text-right text-slate-900 dark:text-slate-100" />
                  </label>
                </div>
                <div class="pt-2 border-t border-slate-100 dark:border-slate-800 flex items-center justify-end">
                  <button type="button"
                          @click="savePinTargetsToWorkspaceSettings()"
                          :disabled="isSavingPinTargets"
                          class="px-2.5 py-1 rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white disabled:opacity-50 text-[11px] font-semibold cursor-pointer"
                          x-text="isSavingPinTargets ? 'Saving...' : 'Save Defaults'"></button>
                </div>
              </div>
            </template>
          </div>
        </div>

        <div class="flex items-center gap-3 flex-wrap xl:justify-end min-w-0">
          <div class="flex items-center gap-1.5 flex-wrap min-w-0">
            <span class="px-2 py-0.5 rounded-md bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300 text-[10px] font-mono font-semibold uppercase shrink-0">Workspace Defaults</span>
            <span class="text-[11px] font-mono tabular-nums text-slate-600 dark:text-slate-300 truncate max-w-xs" x-text="settingsDefaultsReadout()"></span>
            <a href="/settings" class="inline-flex items-center gap-0.5 text-[11px] font-semibold text-slate-700 dark:text-slate-200 hover:underline shrink-0">
              <span>Edit in Settings</span>
              <i data-lucide="arrow-up-right" class="w-3 h-3" aria-hidden="true"></i>
            </a>
          </div>

          <label class="inline-flex items-center gap-1.5 text-[11px] font-semibold text-slate-700 dark:text-slate-200 cursor-pointer shrink-0 select-none">
            <input type="checkbox"
                   x-model="guestOnlyDiscovery"
                   @change="guestOnlyOverrideTouched = true"
                   aria-label="Pure Guest Discovery (Zero-Cookie) — runs without sending your stored Session Cookie Vault"
                   class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 cursor-pointer" />
            <span>Pure Guest</span>
            <span class="px-1.5 py-0.5 rounded text-[10px] font-mono bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300" x-text="guestOnlyDiscovery ? 'ON' : 'OFF'"></span>
          </label>

          <label class="inline-flex items-center gap-1.5 text-[11px] font-semibold text-slate-700 dark:text-slate-200 cursor-pointer shrink-0 select-none">
            <input type="checkbox"
                   :checked="relatedAutoTriggerEnabled"
                   :disabled="isTogglingRelatedAutoTrigger"
                   @change="toggleRelatedAutoTrigger($event.target.checked)"
                   aria-label="Related Auto-Trigger"
                   class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-500 cursor-pointer" />
            <span>Related Auto-Trigger</span>
            <span class="px-1.5 py-0.5 rounded text-[10px] font-mono bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300" x-text="relatedAutoTriggerEnabled ? 'ON' : 'OFF'"></span>
          </label>
        </div>
      </div>
${getNewbornIdeaPageStripHtml()}
    </section>

    <!-- Live HTTP 202 Funnel Progress Strip -->
    <template x-if="activeRun && (isRunActiveStatus(activeRun.status) || activeRun.status === 'failed' || activeRun.status === 'partial_rate_limited' || activeRun.status === 'partial' || activeRun.status === 'cancelled' || showRunCompleteBanner)">
      <section role="status" aria-live="polite" class="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 shadow-2xs space-y-2.5">
        <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div class="flex items-start gap-2.5 min-w-0">
            <div class="w-8 h-8 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 flex items-center justify-center shrink-0">
              <i data-lucide="activity" class="w-4 h-4" :class="isRunActiveStatus(activeRun.status) ? 'animate-pulse' : ''" aria-hidden="true"></i>
            </div>
            <div class="min-w-0">
              <div class="flex items-center gap-2 flex-wrap">
                <span class="text-xs font-semibold uppercase tracking-wider text-slate-900 dark:text-slate-100 font-mono"
                      x-text="'Hunt #' + activeRun.id + ' · ' + getRunStatusLabel(activeRun.status)"></span>
                <template x-if="activeRun.execution_mode === 'fleet'">
                  <span class="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-[10px] font-mono tabular-nums text-slate-700 dark:text-slate-300"
                        x-text="'Shards ' + Number(activeRun.shards_completed || 0) + '/' + Number(activeRun.shards_total || 1)"></span>
                </template>
                <template x-if="formatRunSeedLabel(activeRun)">
                  <span class="text-xs font-semibold text-slate-700 dark:text-slate-300 truncate max-w-md" x-text="decodeText(formatRunSeedLabel(activeRun))"></span>
                </template>
              </div>
              <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5"
                 x-text="activeRun.status === 'failed' ? (activeRun.error_message || activeRun.progress_detail || 'Hunt failed.') : (activeRun.progress_detail || getHumanProgressStep(activeRun.progress_stage || activeRun.status))"></p>
            </div>
          </div>

          <div class="flex items-center gap-3 shrink-0 flex-wrap">
            <div class="flex items-center gap-2 text-xs font-mono tabular-nums text-slate-600 dark:text-slate-400">
              <span>Scrolled: <strong class="text-slate-900 dark:text-slate-100" x-text="formatNullableCount(getRunFunnel(activeRun).scrolled)"></strong></span>
              <span>/</span>
              <span>Matched: <strong class="text-slate-900 dark:text-slate-100" x-text="formatNullableCount(getRunFunnel(activeRun).matchedRepins)"></strong></span>
              <span>/</span>
              <span>Qualified: <strong class="text-slate-900 dark:text-slate-100" x-text="formatNullableCount(getRunFunnel(activeRun).verifiedWinners)"></strong></span>
            </div>
            <template x-if="isRunActiveStatus(activeRun.status)">
              <button type="button"
                      @click="cancelActiveRun()"
                      :disabled="cancellingRun"
                      class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-[11px] font-semibold text-slate-700 dark:text-slate-200 cursor-pointer disabled:opacity-50"
                      x-text="cancellingRun ? 'Cancelling...' : 'Cancel Hunt'"></button>
            </template>
            <template x-if="!isRunActiveStatus(activeRun.status)">
              <button type="button"
                      @click="showRunCompleteBanner = false; activeRun = null"
                      aria-label="Dismiss hunt status banner"
                      class="p-1 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer">
                <i data-lucide="x" class="w-4 h-4" aria-hidden="true"></i>
              </button>
            </template>
          </div>
        </div>

        <template x-if="isRunActiveStatus(activeRun.status)">
          <div role="progressbar" aria-label="Hunt progress" aria-valuemin="0" aria-valuemax="100" :aria-valuenow="activeRun.progress_pct || 0"
               class="w-full h-1.5 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
            <div class="h-full bg-slate-900 dark:bg-slate-100 rounded-full transition-all duration-300"
                 :style="'width: ' + Math.max(8, Math.min(100, Number(activeRun.progress_pct || 0))) + '%'"></div>
          </div>
        </template>
      </section>
    </template>

    <!-- 4 Clean Calm Slate Studio Tabs -->
    <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-200 dark:border-slate-800 pb-3">
      <div role="tablist" aria-label="Discovery Studio tabs" class="inline-flex items-center gap-1 p-1 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 self-start flex-wrap">
        <button type="button" role="tab" id="tab-discover-trends" :aria-selected="activeView === 'trends' ? 'true' : 'false'" aria-controls="panel-discover-trends"
                @click="switchView('trends')"
                class="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer"
                :class="activeView === 'trends' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">
          <i data-lucide="trending-up" class="w-3.5 h-3.5" aria-hidden="true"></i>
          <span>Trends Explorer</span>
        </button>

        <button type="button" role="tab" id="tab-discover-cluster" :aria-selected="activeView === 'cluster' ? 'true' : 'false'" aria-controls="panel-discover-cluster"
                @click="switchView('cluster')"
                class="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer"
                :class="activeView === 'cluster' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">
          <i data-lucide="network" class="w-3.5 h-3.5" aria-hidden="true"></i>
          <span>4-Source Cluster Builder</span>
          <template x-if="activeCluster">
            <span class="px-1.5 py-0.5 rounded text-[10px] font-mono tabular-nums bg-slate-200/80 dark:bg-slate-700 text-slate-800 dark:text-slate-100" x-text="activeCluster.keyword_count || (activeCluster.keywords || []).length"></span>
          </template>
        </button>

        <button type="button" role="tab" id="tab-discover-results" :aria-selected="activeView === 'results' ? 'true' : 'false'" aria-controls="panel-discover-results"
                @click="switchView('results')"
                class="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer"
                :class="activeView === 'results' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">
          <i data-lucide="sparkles" class="w-3.5 h-3.5" aria-hidden="true"></i>
          <span>Golden Pins Results</span>
          <span class="px-1.5 py-0.5 rounded text-[10px] font-mono tabular-nums bg-slate-200/80 dark:bg-slate-700 text-slate-800 dark:text-slate-100" x-text="candidatesTotal"></span>
        </button>

        <button type="button" role="tab" id="tab-discover-history" :aria-selected="activeView === 'history' ? 'true' : 'false'" aria-controls="panel-discover-history"
                @click="switchView('history')"
                class="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer"
                :class="activeView === 'history' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">
          <i data-lucide="history" class="w-3.5 h-3.5" aria-hidden="true"></i>
          <span>Past Hunts</span>
          <span class="px-1.5 py-0.5 rounded text-[10px] font-mono tabular-nums bg-slate-200/80 dark:bg-slate-700 text-slate-800 dark:text-slate-100" x-text="runs.length"></span>
        </button>
      </div>

      <div class="flex items-center gap-3 flex-wrap text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
        <span>Active Surfaces: <strong class="text-slate-900 dark:text-slate-100" x-text="getActiveSurfacesCount() + ' / 5'"></strong></span>
        <button type="button" @click="clusterBasket.length > 0 && openBasketCampaignModal()" :disabled="clusterBasket.length === 0"
                class="disabled:opacity-50 cursor-pointer hover:text-slate-900 dark:hover:text-slate-100">
          Basket: <strong class="text-slate-900 dark:text-slate-100" x-text="clusterBasket.length"></strong>
        </button>
        <span>Golden Pins: <strong class="text-slate-900 dark:text-slate-100" x-text="formatNullableCount(overview?.counts?.golden_pins_count ?? candidatesTotal)"></strong></span>
        <span>No Link: <strong class="text-slate-900 dark:text-slate-100" x-text="formatNullableCount(overview?.counts?.linkless_vacuum_count ?? 0)"></strong></span>
      </div>
    </div>
  `;
}
