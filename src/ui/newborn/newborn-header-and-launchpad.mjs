/**
 * src/ui/newborn/newborn-header-and-launchpad.mjs
 *
 * Calm Slate Monochrome Discovery Studio Header, Unified Seed Omnibar,
 * Row 2 Top `Surfaces:` Pill Toggles + `Pin Targets` Popover + Live `/settings` Defaults Readout,
 * Compact Collapsible Idea Page Strip, Live HTTP 202 Progress Bar, and 4-Tab Bar.
 */

const ACTIVE_PILL_CLS = "bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900 font-semibold";
const IDLE_PILL_CLS = "bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800";

function renderSurfaceToggle(key, labelExpr) {
  return `<button type="button" @click="huntPaths.${key}.enabled = !huntPaths.${key}.enabled" :aria-pressed="huntPaths.${key}.enabled ? 'true' : 'false'" class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border text-[11px] pae-num transition-colors cursor-pointer" :class="huntPaths.${key}.enabled ? '${ACTIVE_PILL_CLS}' : '${IDLE_PILL_CLS}'" x-text="${labelExpr}"></button>`;
}

function renderPinTargetField(label, model, ariaLabel, min, max, step) {
  return `<label class="flex items-center justify-between gap-2">
    <span class="text-slate-600 dark:text-slate-300">${label}</span>
    <input type="number" min="${min}" max="${max}" step="${step}" x-model.number="${model}" aria-label="${ariaLabel}" class="pae-input w-24 px-2 py-1 rounded-lg pae-num text-right" />
  </label>`;
}

function renderIdeaDeltaBadge(prop, label) {
  return `<template x-if="activeIdeaPage.${prop} != null">
    <span class="px-2 py-0.5 rounded-lg text-[11px] font-semibold"
          :class="Number(activeIdeaPage.${prop}) > 0 ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'"
          x-text="'${label} ' + formatTrendDeltaPct(activeIdeaPage.${prop})"></span>
  </template>`;
}

function renderIdeaPageStripHtml() {
  const pivExpr = 'piv.full_name || piv.label || piv.name';
  const relExpr = "typeof rel === 'string' ? rel : (rel.name || rel.key)";
  return `
      <template x-if="isLookingUpIdeaPage">
        <div class="pae-panel flex items-center gap-2 px-3 py-2 text-xs pae-muted">
          <i data-lucide="loader-2" class="w-3.5 h-3.5 animate-spin" aria-hidden="true"></i>
          <span>Resolving official Idea Page &amp; pivot topics...</span>
        </div>
      </template>

      <template x-if="!isLookingUpIdeaPage && activeIdeaPage && activeIdeaPage.found">
        <div class="pae-panel px-3 py-2.5 space-y-2.5">
          <div class="flex flex-col lg:flex-row lg:items-center justify-between gap-2">
            <div class="flex items-center gap-2 flex-wrap min-w-0">
              <span class="px-2 py-0.5 rounded-md bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 text-[10px] font-mono font-semibold uppercase shrink-0">Idea Page</span>
              <a :href="safeUrl(activeIdeaPage.idea_url)" target="_blank" rel="noopener noreferrer"
                 class="inline-flex items-center gap-1 text-xs font-semibold text-slate-800 dark:text-slate-200 hover:underline truncate max-w-md">
                <span x-text="activeIdeaPage.idea_url"></span>
                <i data-lucide="arrow-up-right" class="w-3 h-3 shrink-0" aria-hidden="true"></i>
              </a>
            </div>
            <div class="flex items-center gap-1.5 flex-wrap pae-num text-xs shrink-0">
              <span class="pae-surface inline-flex items-center gap-1 px-2 py-0.5 rounded-lg pae-text">
                <span class="text-[10px] font-sans uppercase tracking-wider pae-muted">Vol</span>
                <strong x-text="formatNullableCount(activeIdeaPage.internal_search_count)"></strong>
              </span>
              ${renderIdeaDeltaBadge('weekly_change', '7d')}
              ${renderIdeaDeltaBadge('monthly_change', '30d')}
              ${renderIdeaDeltaBadge('yearly_change', '1y')}
              <template x-if="getIdeaPageTotalPivotsCount() > 0">
                <button type="button" @click="ideaPageCompact = !ideaPageCompact; refreshIcons()" :aria-expanded="(!ideaPageCompact).toString()"
                        class="pae-btn px-2.5 py-0.5 rounded-lg font-sans text-[11px] font-semibold">
                  <span x-text="ideaPageCompact ? ('Pivots & Related (' + getIdeaPageTotalPivotsCount() + ')') : 'Hide Pivots'"></span>
                  <i data-lucide="chevron-down" class="w-3 h-3 transition-transform" :class="ideaPageCompact ? '' : 'rotate-180'" aria-hidden="true"></i>
                </button>
              </template>
            </div>
          </div>

          <template x-if="!ideaPageCompact">
            <div class="space-y-2.5">
              <template x-if="Array.isArray(activeIdeaPage.ideas_pivots) && activeIdeaPage.ideas_pivots.length > 0">
                <div class="space-y-1.5 pt-2 border-t pae-border">
                  <div class="flex items-center justify-between gap-2">
                    <span class="text-[11px] font-semibold pae-muted" x-text="'Idea Pivots (' + activeIdeaPage.ideas_pivots.length + ' uncapped)'"></span>
                    <button type="button" @click="addKeywordsToBasket(activeIdeaPage.ideas_pivots.map((p) => p.full_name || p.label || p.name).filter(Boolean))" class="text-[11px] font-semibold text-slate-700 dark:text-slate-200 hover:underline cursor-pointer">+ Add All Pivots</button>
                  </div>
                  <div class="flex items-center gap-1.5 flex-wrap">
                    <template x-for="(piv, idx) in activeIdeaPage.ideas_pivots" :key="(piv.id || piv.full_name || piv.label || idx)">
                      <div class="inline-flex items-center gap-1 px-2 py-1 rounded-lg border text-[11px] transition-colors"
                           :class="isInBasket(${pivExpr}) ? '${ACTIVE_PILL_CLS}' : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300'">
                        <button type="button" @click="toggleBasketKeyword(${pivExpr})" class="cursor-pointer" x-text="decodeText(${pivExpr})"></button>
                        <button type="button" @click="inspectIdeaPillTerm(${pivExpr})" :aria-label="'Inspect pivot term ' + decodeText(${pivExpr})" class="opacity-70 hover:opacity-100 cursor-pointer">
                          <i data-lucide="arrow-up-right" class="w-3 h-3" aria-hidden="true"></i>
                        </button>
                      </div>
                    </template>
                  </div>
                </div>
              </template>

              <template x-if="Array.isArray(activeIdeaPage.related_interests) && activeIdeaPage.related_interests.length > 0">
                <div class="space-y-1.5 pt-2 border-t pae-border">
                  <div class="flex items-center justify-between gap-2 flex-wrap">
                    <div class="flex items-center gap-2">
                      <span class="text-[11px] font-semibold pae-muted" x-text="'Related Interests (' + activeIdeaPage.related_interests.length + ')'"></span>
                      <template x-if="activeIdeaPage.related_interests.length > 10">
                        <button type="button" @click="ideaPageShowAllRelated = !ideaPageShowAllRelated; refreshIcons()" class="text-[11px] font-semibold text-slate-600 dark:text-slate-300 hover:underline cursor-pointer" x-text="ideaPageShowAllRelated ? 'Show top 10' : ('Show all ' + activeIdeaPage.related_interests.length)"></button>
                      </template>
                    </div>
                    <button type="button" @click="addKeywordsToBasket(activeIdeaPage.related_interests.map((r) => typeof r === 'string' ? r : (r.name || r.key)).filter(Boolean))" class="text-[11px] font-semibold text-slate-700 dark:text-slate-200 hover:underline cursor-pointer">+ Add All Related</button>
                  </div>
                  <div class="flex items-center gap-1.5 flex-wrap">
                    <template x-for="(rel, idx) in getVisibleIdeaRelatedInterests()" :key="(typeof rel === 'string' ? rel : (rel.name || rel.key || idx))">
                      <div class="inline-flex items-center gap-1 px-2 py-1 rounded-lg border text-[11px] transition-colors"
                           :class="isInBasket(${relExpr}) ? '${ACTIVE_PILL_CLS}' : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300'">
                        <button type="button" @click="toggleBasketKeyword(${relExpr})" class="cursor-pointer" x-text="decodeText(${relExpr})"></button>
                        <button type="button" @click="inspectIdeaPillTerm(${relExpr})" :aria-label="'Inspect related interest ' + decodeText(${relExpr})" class="opacity-70 hover:opacity-100 cursor-pointer">
                          <i data-lucide="arrow-up-right" class="w-3 h-3" aria-hidden="true"></i>
                        </button>
                      </div>
                    </template>
                  </div>
                </div>
              </template>
            </div>
          </template>
        </div>
      </template>`;
}

function renderStudioTab(view, icon, label, badgeHtml = '') {
  return `<button type="button" role="tab" id="tab-discover-${view}" :aria-selected="activeView === '${view}' ? 'true' : 'false'" aria-controls="panel-discover-${view}"
          @click="switchView('${view}')"
          class="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer"
          :class="activeView === '${view}' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">
    <i data-lucide="${icon}" class="w-3.5 h-3.5" aria-hidden="true"></i>
    <span>${label}</span>${badgeHtml}
  </button>`;
}

export function getNewbornHeaderAndLaunchpadHtml({ folderId = '' } = {}) {
  const safeFolderId = String(folderId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  const isCampaignScoped = Boolean(safeFolderId);
  return `
    <header class="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
      <div class="min-w-0">
        <div class="flex items-center gap-2.5 flex-wrap">
          <div class="w-9 h-9 rounded-xl bg-slate-100 dark:bg-slate-800 border pae-border flex items-center justify-center text-slate-700 dark:text-slate-200 shrink-0">
            <i data-lucide="compass" class="w-4 h-4" aria-hidden="true"></i>
          </div>
          <h1 class="text-xl sm:text-2xl font-bold tracking-tight pae-text">${isCampaignScoped ? 'Campaign Discovery' : 'Discovery Studio'}</h1>
        </div>
        <p class="text-xs sm:text-sm pae-muted mt-1">
          ${isCampaignScoped
            ? 'Run multi-surface discovery scoped to this campaign folder and review qualified pins and past hunts.'
            : 'Explore 52-week Pinterest Trends, build 4-source keyword clusters, review qualified pins, and launch multi-surface hunts.'}
        </p>
      </div>

      <div class="flex items-center gap-2 shrink-0">
        ${isCampaignScoped
          ? `<a href="/discover?folder_id=${safeFolderId}" class="pae-btn px-3.5 py-2 font-semibold shadow-2xs">
              <span>Open in Discovery Studio</span>
              <i data-lucide="arrow-up-right" class="w-3.5 h-3.5" aria-hidden="true"></i>
            </a>`
          : ''}
        <a href="/settings" class="pae-btn gap-2 px-3.5 py-2 font-semibold shadow-2xs">
          <i data-lucide="sliders-horizontal" class="w-4 h-4 pae-muted" aria-hidden="true"></i>
          <span>Workspace Settings</span>
        </a>
      </div>
    </header>

    <template x-if="cookieStatus && !cookieStatus.has_cookie">
      <div class="pae-card px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div class="flex items-start gap-2.5 min-w-0">
          <i data-lucide="key-round" class="w-4 h-4 pae-muted shrink-0 mt-0.5" aria-hidden="true"></i>
          <div class="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
            <strong class="font-semibold pae-text">Session cookie not active.</strong>
            Authenticated deep-scroll surfaces use guest fallback until a valid session cookie is saved in Settings.
          </div>
        </div>
        <a href="/settings#cookie" class="pae-btn-pri px-3.5 py-2 shrink-0"><span>Configure Cookie</span></a>
      </div>
    </template>

    <!-- Unified Seed Omnibar + Country Selector + Live /settings Defaults Readout -->
    <section aria-label="Discovery omnibar" class="pae-card p-4 sm:p-5 space-y-3.5">
      <form @submit.prevent="onOmnibarSubmit()" class="flex flex-col lg:flex-row items-stretch lg:items-center gap-2.5">
        <div class="relative flex-1 min-w-0">
          <i data-lucide="search" class="w-4 h-4 text-slate-400 dark:text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" aria-hidden="true"></i>
          <input type="text" x-model="huntInput" @input.debounce.450ms="lookupIdeaPage(huntInput)"
                 aria-label="Enter a seed keyword, Pinterest board URL, or pin ID"
                 placeholder="Enter a seed keyword (e.g. meal prep), board URL, or pin ID..."
                 class="pae-input w-full pl-10 pr-9 py-2.5 text-sm placeholder:text-slate-400 dark:placeholder:text-slate-500 transition-colors" />
          <template x-if="huntInput && huntInput.trim().length > 0">
            <button type="button" @click="huntInput = ''; ideaPageInfo = null" aria-label="Clear seed input"
                    class="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer">
              <i data-lucide="x" class="w-3.5 h-3.5" aria-hidden="true"></i>
            </button>
          </template>
        </div>

        <div class="flex flex-wrap sm:flex-nowrap items-center gap-2 shrink-0">
          <select x-model="selectedCountry" @change="onCountryChanged()" aria-label="Country selector" class="pae-input px-3 py-2.5 font-medium">
            <template x-for="c in supportedCountries" :key="c.code">
              <option :value="c.code" x-text="c.label"></option>
            </template>
          </select>

          <button type="button" @click="inspectSeedTrends()" :disabled="!huntInput.trim() || isLoadingTrends"
                  class="pae-btn px-3.5 py-2.5 bg-slate-50 dark:bg-slate-800 disabled:opacity-50 font-semibold">
            <i data-lucide="trending-up" class="w-3.5 h-3.5" aria-hidden="true"></i>
            <span>Trends</span>
          </button>

          <button type="button" @click="buildClusterFromOmnibar()" :disabled="!huntInput.trim() || isBuildingCluster"
                  class="pae-btn px-3.5 py-2.5 bg-slate-50 dark:bg-slate-800 disabled:opacity-50 font-semibold">
            <i data-lucide="network" class="w-3.5 h-3.5" aria-hidden="true"></i>
            <span>Build Cluster</span>
          </button>

          <button type="submit" :disabled="isSubmittingHunt" class="pae-btn-pri gap-2 px-4 py-2.5 disabled:opacity-60 shadow-2xs">
            <i data-lucide="radar" class="w-4 h-4" :class="isSubmittingHunt ? 'animate-spin' : ''" aria-hidden="true"></i>
            <span x-text="isSubmittingHunt ? 'Launching...' : 'Launch Hunt'">Launch Hunt</span>
          </button>
        </div>
      </form>

      <!-- Row 2: Top Surfaces Pill Toggles + Pin Targets Popover + Workspace Defaults + Related Auto-Trigger -->
      <div class="pae-panel flex flex-col xl:flex-row xl:items-center justify-between gap-2.5 px-3 py-2 text-xs">
        <div class="flex items-center gap-1.5 flex-wrap" role="group" aria-label="Discovery surface selection">
          <span class="text-[11px] font-mono uppercase pae-muted mr-0.5">Surfaces:</span>
          ${renderSurfaceToggle('search', "'Search ' + (huntPaths.search.target_pins || 500)")}
          ${renderSurfaceToggle('idea_page', "'Idea Page ' + (huntPaths.idea_page.target_pins || 250)")}
          ${renderSurfaceToggle('boards', "'Boards ' + (huntPaths.boards.max_boards || 10) + '×' + (huntPaths.boards.target_pins_per_board || 100)")}
          ${renderSurfaceToggle('related', "'Related Pins ' + (huntPaths.related.target_pins || 300)")}
          ${renderSurfaceToggle('home_feed', "'Home Feed ' + (huntPaths.home_feed.target_pins || 250)")}

          <div class="relative" @click.outside="pinTargetsPopoverOpen = false">
            <button type="button" @click="pinTargetsPopoverOpen = !pinTargetsPopoverOpen; refreshIcons()" aria-haspopup="true" :aria-expanded="pinTargetsPopoverOpen ? 'true' : 'false'"
                    class="pae-btn gap-1 px-2.5 py-1 rounded-lg text-[11px] font-semibold">
              <i data-lucide="sliders-horizontal" class="w-3 h-3 pae-muted" aria-hidden="true"></i>
              <span>Pin Targets</span>
            </button>
            <template x-if="pinTargetsPopoverOpen">
              <div class="pae-surface absolute left-0 mt-1.5 w-72 z-30 rounded-xl shadow-lg p-3 space-y-2.5">
                <div class="flex items-center justify-between border-b pae-border pb-2">
                  <span class="text-[11px] font-mono uppercase font-semibold text-slate-700 dark:text-slate-200">Surface Pin Targets</span>
                  <button type="button" @click="pinTargetsPopoverOpen = false" aria-label="Close pin targets" class="text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer">
                    <i data-lucide="x" class="w-3.5 h-3.5" aria-hidden="true"></i>
                  </button>
                </div>
                <div class="space-y-2 text-xs">
                  ${renderPinTargetField('Search Pins', 'huntPaths.search.target_pins', 'Search target pins', 25, 1000, 25)}
                  ${renderPinTargetField('Idea Page Pins', 'huntPaths.idea_page.target_pins', 'Idea Page target pins', 10, 1000, 10)}
                  ${renderPinTargetField('Max Boards', 'huntPaths.boards.max_boards', 'Boards max boards', 1, 50, 1)}
                  ${renderPinTargetField('Pins / Board', 'huntPaths.boards.target_pins_per_board', 'Pins per board target', 25, 400, 25)}
                  ${renderPinTargetField('Related Pins', 'huntPaths.related.target_pins', 'Related Pins target pins', 25, 2000, 25)}
                  ${renderPinTargetField('Home Feed Pins', 'huntPaths.home_feed.target_pins', 'Home Feed target pins', 25, 2000, 25)}
                </div>
                <div class="pt-2 border-t pae-border flex items-center justify-end">
                  <button type="button" @click="savePinTargetsToWorkspaceSettings()" :disabled="isSavingPinTargets"
                          class="pae-btn-pri px-2.5 py-1 rounded-lg disabled:opacity-50 text-[11px]"
                          x-text="isSavingPinTargets ? 'Saving...' : 'Save Defaults'"></button>
                </div>
              </div>
            </template>
          </div>
        </div>

        <div class="flex items-center gap-3 flex-wrap xl:justify-end min-w-0">
          <div class="flex items-center gap-1.5 flex-wrap min-w-0">
            <span class="px-2 py-0.5 rounded-md bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300 text-[10px] font-mono font-semibold uppercase shrink-0">Workspace Defaults</span>
            <span class="text-[11px] pae-num text-slate-600 dark:text-slate-300 truncate max-w-xs" x-text="settingsDefaultsReadout()"></span>
            <a href="/settings" class="inline-flex items-center gap-0.5 text-[11px] font-semibold text-slate-700 dark:text-slate-200 hover:underline shrink-0">
              <span>Edit in Settings</span>
              <i data-lucide="arrow-up-right" class="w-3 h-3" aria-hidden="true"></i>
            </a>
          </div>

          <label class="inline-flex items-center gap-1.5 text-[11px] font-semibold text-slate-700 dark:text-slate-200 cursor-pointer shrink-0 select-none">
            <input type="checkbox" x-model="guestOnlyDiscovery" @change="guestOnlyOverrideTouched = true"
                   aria-label="Pure Guest Discovery (Zero-Cookie) — runs without sending your stored Session Cookie Vault"
                   class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 cursor-pointer" />
            <span>Pure Guest</span>
            <span class="px-1.5 py-0.5 rounded text-[10px] font-mono bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300" x-text="guestOnlyDiscovery ? 'ON' : 'OFF'"></span>
          </label>

          <label class="inline-flex items-center gap-1.5 text-[11px] font-semibold text-slate-700 dark:text-slate-200 cursor-pointer shrink-0 select-none">
            <input type="checkbox" :checked="relatedAutoTriggerEnabled" :disabled="isTogglingRelatedAutoTrigger" @change="toggleRelatedAutoTrigger($event.target.checked)"
                   aria-label="Related Auto-Trigger" class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-500 cursor-pointer" />
            <span>Related Auto-Trigger</span>
            <span class="px-1.5 py-0.5 rounded text-[10px] font-mono bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300" x-text="relatedAutoTriggerEnabled ? 'ON' : 'OFF'"></span>
          </label>
        </div>
      </div>
${renderIdeaPageStripHtml()}
    </section>

    <!-- Live HTTP 202 Funnel Progress Strip -->
    <template x-if="activeRun && (isRunActiveStatus(activeRun.status) || activeRun.status === 'failed' || activeRun.status === 'partial_rate_limited' || activeRun.status === 'partial' || activeRun.status === 'cancelled' || showRunCompleteBanner)">
      <section role="status" aria-live="polite" class="pae-card p-4 space-y-2.5">
        <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div class="flex items-start gap-2.5 min-w-0">
            <div class="w-8 h-8 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 flex items-center justify-center shrink-0">
              <i data-lucide="activity" class="w-4 h-4" :class="isRunActiveStatus(activeRun.status) ? 'animate-pulse' : ''" aria-hidden="true"></i>
            </div>
            <div class="min-w-0">
              <div class="flex items-center gap-2 flex-wrap">
                <span class="text-xs font-semibold uppercase tracking-wider pae-text font-mono" x-text="'Hunt #' + activeRun.id + ' · ' + getRunStatusLabel(activeRun.status)"></span>
                <template x-if="activeRun.execution_mode === 'fleet'">
                  <span class="pae-badge pae-num rounded-md text-[10px]" x-text="'Shards ' + Number(activeRun.shards_completed || 0) + '/' + Number(activeRun.shards_total || 1)"></span>
                </template>
                <template x-if="formatRunSeedLabel(activeRun)">
                  <span class="text-xs font-semibold text-slate-700 dark:text-slate-300 truncate max-w-md" x-text="decodeText(formatRunSeedLabel(activeRun))"></span>
                </template>
              </div>
              <p class="text-xs pae-muted mt-0.5"
                 x-text="activeRun.status === 'failed' ? (activeRun.error_message || activeRun.progress_detail || 'Hunt failed.') : (activeRun.progress_detail || getHumanProgressStep(activeRun.progress_stage || activeRun.status))"></p>
            </div>
          </div>

          <div class="flex items-center gap-3 shrink-0 flex-wrap">
            <div class="flex items-center gap-2 text-xs pae-num pae-muted">
              <span>Scrolled: <strong class="pae-text" x-text="formatNullableCount(getRunFunnel(activeRun).scrolled)"></strong></span>
              <span>/</span>
              <span>Matched: <strong class="pae-text" x-text="formatNullableCount(getRunFunnel(activeRun).matchedRepins)"></strong></span>
              <span>/</span>
              <span>Qualified: <strong class="pae-text" x-text="formatNullableCount(getRunFunnel(activeRun).verifiedWinners)"></strong></span>
            </div>
            <template x-if="isRunActiveStatus(activeRun.status)">
              <button type="button" @click="cancelActiveRun()" :disabled="cancellingRun"
                      class="pae-btn px-2.5 py-1 rounded-lg bg-slate-50 dark:bg-slate-800 text-[11px] font-semibold disabled:opacity-50"
                      x-text="cancellingRun ? 'Cancelling...' : 'Cancel Hunt'"></button>
            </template>
            <template x-if="!isRunActiveStatus(activeRun.status)">
              <button type="button" @click="showRunCompleteBanner = false; activeRun = null" aria-label="Dismiss hunt status banner"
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
    <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b pae-border pb-3">
      <div role="tablist" aria-label="Discovery Studio tabs" class="inline-flex items-center gap-1 p-1 rounded-xl bg-slate-100 dark:bg-slate-900 border pae-border self-start flex-wrap">
        ${renderStudioTab('trends', 'trending-up', 'Trends Explorer')}
        ${renderStudioTab('cluster', 'network', '4-Source Cluster Builder', `<template x-if="activeCluster"><span class="px-1.5 py-0.5 rounded text-[10px] pae-num bg-slate-200/80 dark:bg-slate-700 text-slate-800 dark:text-slate-100" x-text="activeCluster.keyword_count || (activeCluster.keywords || []).length"></span></template>`)}
        ${renderStudioTab('results', 'sparkles', 'Golden Pins Results', `<span class="px-1.5 py-0.5 rounded text-[10px] pae-num bg-slate-200/80 dark:bg-slate-700 text-slate-800 dark:text-slate-100" x-text="formatNullableCount(candidatesLoaded ? candidatesTotal : (overview?.counts?.golden_pins_count ?? null))"></span>`)}
        ${renderStudioTab('history', 'history', 'Past Hunts', `<span class="px-1.5 py-0.5 rounded text-[10px] pae-num bg-slate-200/80 dark:bg-slate-700 text-slate-800 dark:text-slate-100" x-text="formatNullableCount(runsLoaded ? runsTotal : null)"></span>`)}
      </div>

      <div class="flex items-center gap-3 flex-wrap text-xs pae-num pae-muted">
        <span>Active Surfaces: <strong class="pae-text" x-text="getActiveSurfacesCount() + ' / 5'"></strong></span>
        <button type="button" @click="clusterBasket.length > 0 && openBasketCampaignModal()" :disabled="clusterBasket.length === 0"
                class="disabled:opacity-50 cursor-pointer hover:text-slate-900 dark:hover:text-slate-100">
          Basket: <strong class="pae-text" x-text="clusterBasket.length"></strong>
        </button>
        <span>Golden Pins: <strong class="pae-text" x-text="formatNullableCount(overview?.counts?.golden_pins_count ?? (candidatesLoaded ? candidatesTotal : null))"></strong></span>
        <span>No Link: <strong class="pae-text" x-text="formatNullableCount(overview?.counts?.linkless_vacuum_count ?? null)"></strong></span>
      </div>
    </div>
  `;
}
