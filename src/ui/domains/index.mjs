/**
 * Dedicated Domain Intelligence Studio Page Shell (`src/ui/domains/index.mjs`)
 */

import { renderAppSidebar } from '../app-sidebar.mjs';
import { renderCampaignWorkspaceHeader } from '../campaign-workspace-header.mjs';
import { getDomainsLeaderboardViewHtml } from './domains-leaderboard-view.mjs';
import { getDomainsStudioHeaderHtml } from './domains-studio-header.mjs';
import { getDomainsStudioHubArticlesHtml } from './domains-studio-hub-articles.mjs';
import { getDomainsStudioHubPinsKeywordsHtml } from './domains-studio-hub-pins-keywords.mjs';
import { getDomainsStudioSecondaryTabsHtml } from './domains-studio-tabs.mjs';
import { renderClientJsScriptTag, renderPageBootstrapScript } from '../client-assets.mjs';
import { renderSharedDocumentHead, compactHtmlFragment } from '../shared-head.mjs';

export function getDomainsPageHtml(initialDomain = '', folderId = '') {
  const rawDomain = String(initialDomain || '').trim();
  const rawLower = rawDomain.toLowerCase();
  const isOrganicVault = rawLower === 'uploaded by user' || rawLower === 'uploaded-by-user' || rawLower === 'organic';
  const safeInitialDomain = isOrganicVault
    ? 'uploaded by user'
    : rawDomain.replace(/[^a-zA-Z0-9.-]/g, '').toLowerCase();
  const hasInitialDomain = Boolean(safeInitialDomain);
  const rawFolderId = String(folderId || '').trim();
  const safeFolderId = rawFolderId.replace(/[^a-zA-Z0-9_-]/g, '');

  return `<!DOCTYPE html>
<html lang="en">
<head>
${renderSharedDocumentHead({
  title: 'Domains — Pin Arbitrage Engine',
  referrerPolicy: 'same-origin'
})}
</head>
<body x-cloak
      class="bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 min-h-screen antialiased flex flex-col font-sans transition-colors duration-150"
      x-data="domainsApp('${safeInitialDomain}'${safeFolderId ? `, '${safeFolderId}'` : ''})"
      @keydown.escape.window="if (isBlueprintModalOpen) closeBlueprintModal(); else if (isDossierOpen) closeDossier();">

  ${renderAppSidebar({ activeNav: safeFolderId ? 'campaigns' : 'domains', refreshHandler: 'refreshDomains()' })}

  <!-- Main Container (Offset for Unified Desktop Sidebar) -->
  <main id="main-content" class="flex-1 min-h-screen p-4 sm:p-6 lg:p-8 space-y-6 max-w-full overflow-x-hidden transition-all duration-300 ease-in-out"
        :class="isSidebarCollapsed ? 'md:!ml-20' : 'md:ml-64 lg:ml-72'">

    ${safeFolderId ? compactHtmlFragment(renderCampaignWorkspaceHeader({ activeRoom: 'domains', folderId: safeFolderId })) : ''}

    <template x-if="!scopedFolderId">
      <section class="p-4 sm:p-5 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xs flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div class="flex items-center gap-3.5">
          <div class="w-10 h-10 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 flex items-center justify-center shrink-0">
            <i data-lucide="globe" class="w-5 h-5" aria-hidden="true"></i>
          </div>
          <div>
            <h1 class="text-lg sm:text-xl font-bold tracking-tight text-slate-900 dark:text-slate-100">Domain Intelligence</h1>
            <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">SERP market share, WHOIS age, ad monetization, and pin-to-URL multipliers</p>
          </div>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <a href="/watchlist" class="px-3 py-1.5 rounded-lg text-xs font-medium bg-slate-50 hover:bg-slate-100 dark:bg-slate-950 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-800 transition inline-flex items-center gap-1.5">
            <i data-lucide="eye" class="w-3.5 h-3.5 text-slate-500 dark:text-slate-400" aria-hidden="true"></i>
            <span>Watchlist</span>
          </a>
          <a href="/discover" class="px-3 py-1.5 rounded-lg text-xs font-medium bg-slate-50 hover:bg-slate-100 dark:bg-slate-950 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-800 transition inline-flex items-center gap-1.5">
            <i data-lucide="compass" class="w-3.5 h-3.5 text-slate-500 dark:text-slate-400" aria-hidden="true"></i>
            <span>Discovery</span>
          </a>
          <a href="/campaigns" class="px-3 py-1.5 rounded-lg text-xs font-medium bg-slate-50 hover:bg-slate-100 dark:bg-slate-950 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-800 transition inline-flex items-center gap-1.5">
            <i data-lucide="folder-kanban" class="w-3.5 h-3.5 text-slate-500 dark:text-slate-400" aria-hidden="true"></i>
            <span>Campaigns</span>
          </a>
          <button type="button" @click="refreshDomains()" :disabled="refreshingRollup || loading"
                  class="px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-slate-900 hover:bg-slate-800 text-white dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white transition inline-flex items-center gap-1.5 disabled:opacity-50 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
            <i data-lucide="refresh-cw" class="w-3.5 h-3.5" :class="(refreshingRollup || loading) ? 'animate-spin' : ''" aria-hidden="true"></i>
            <span x-text="refreshingRollup ? 'Refreshing...' : 'Refresh'">Refresh</span>
          </button>
        </div>
      </section>
    </template>

    ${compactHtmlFragment(getDomainsLeaderboardViewHtml({ hasInitialDomain }))}

    ${compactHtmlFragment(getDomainsStudioViewHtml({ hasInitialDomain }))}

  </main>

  ${compactHtmlFragment(getDomainsModalsHtml())}

${renderPageBootstrapScript({ initialDomain: safeInitialDomain, folderId: safeFolderId })}
${renderClientJsScriptTag('domains')}
</body>
</html>`;
}

function getDomainsStudioViewHtml({ hasInitialDomain = false } = {}) {
  return `    <!-- DEDICATED FULL-PAGE DOMAIN INTELLIGENCE STUDIO VIEW -->
    <div x-show="isDossierOpen" x-cloak class="flex flex-col gap-5 w-full" ${hasInitialDomain ? 'style="display:flex;"' : ''}>

${getDomainsStudioHeaderHtml()}

      <!-- Studio Content Body -->
      <div class="flex flex-col gap-4">
        <!-- Loading State -->
        <template x-if="dossierLoading">
          <div class="py-24 text-center text-slate-500 dark:text-slate-400 font-mono tabular-nums flex flex-col items-center justify-center gap-3">
            <i data-lucide="loader-2" class="w-7 h-7 animate-spin text-slate-600 dark:text-slate-300" aria-hidden="true"></i>
            <span class="text-sm">Loading domain dossier...</span>
          </div>
        </template>

        <!-- Error State -->
        <template x-if="!dossierLoading && !dossierData">
          <div class="py-20 text-center flex flex-col items-center justify-center gap-4 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-8 shadow-xs">
            <div class="w-12 h-12 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 flex items-center justify-center">
              <i data-lucide="alert-triangle" class="w-6 h-6" aria-hidden="true"></i>
            </div>
            <div class="flex flex-col gap-1 max-w-md">
              <span class="text-base font-bold text-slate-900 dark:text-slate-100">Dossier Unavailable</span>
              <span class="text-xs text-slate-500 dark:text-slate-400">Could not load dossier details for <span class="font-mono tabular-nums font-bold text-slate-800 dark:text-slate-200" x-text="dossierDomain"></span>. Try again in a moment.</span>
            </div>
            <button type="button" @click="openDossier(dossierDomain, false, true)"
                    class="px-5 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-mono tabular-nums font-semibold transition inline-flex items-center gap-2 cursor-pointer">
              <i data-lucide="refresh-cw" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i>
              <span>Retry Loading Dossier</span>
            </button>
          </div>
        </template>

        <!-- Main Studio Tab Views -->
        <template x-if="!dossierLoading && dossierData">
          <div class="flex flex-col gap-4">

            <!-- TAB 1: SERP & CONTENT HUB -->
            <div x-show="dossierTab === 'hub'" class="space-y-3.5">
${getDomainsStudioHubArticlesHtml()}

${getDomainsStudioHubPinsKeywordsHtml()}
            </div>

${getDomainsStudioSecondaryTabsHtml()}

          </div>
        </template>
      </div>

    </div>
    <!-- END DEDICATED FULL-PAGE DOMAIN INTELLIGENCE STUDIO VIEW -->
`;
}

function getDomainsModalsHtml() {
  return `  <!-- COMPETITIVE ATTACK PLAN MODAL -->
  <div x-show="isBlueprintModalOpen"
       x-cloak
       class="fixed inset-0 z-50 overflow-y-auto flex items-center justify-center p-4 sm:p-6"
       data-blueprint-modal="true">
    <!-- Backdrop -->
    <div x-show="isBlueprintModalOpen"
         x-transition:enter="ease-out duration-200"
         x-transition:enter-start="opacity-0"
         x-transition:enter-end="opacity-100"
         x-transition:leave="ease-in duration-150"
         x-transition:leave-start="opacity-100"
         x-transition:leave-end="opacity-0"
         class="fixed inset-0 bg-slate-950/60 backdrop-blur-sm"
         @click="closeBlueprintModal()"></div>

    <!-- Modal Panel -->
    <div x-show="isBlueprintModalOpen"
         x-transition:enter="ease-out duration-300"
         x-transition:enter-start="opacity-0 translate-y-4 sm:translate-y-0 sm:scale-95"
         x-transition:enter-end="opacity-100 translate-y-0 sm:scale-100"
         x-transition:leave="ease-in duration-200"
         x-transition:leave-start="opacity-100 translate-y-0 sm:scale-100"
         x-transition:leave-end="opacity-0 translate-y-4 sm:translate-y-0 sm:scale-95"
         class="relative bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl max-w-4xl w-full max-h-[90vh] flex flex-col shadow-2xl overflow-hidden z-10"
         role="dialog"
         aria-modal="true"
         aria-label="Competitive Attack Plan">

      <!-- Modal Header -->
      <div class="px-6 py-4 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 flex items-center justify-between gap-4">
        <div class="flex items-center gap-3 min-w-0">
          <div class="w-10 h-10 rounded-xl bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 flex items-center justify-center shrink-0">
            <i data-lucide="zap" class="w-5 h-5" aria-hidden="true"></i>
          </div>
          <div class="min-w-0">
            <div class="flex items-center gap-2 flex-wrap">
              <h2 class="text-base font-bold text-slate-900 dark:text-slate-100 font-mono tabular-nums truncate" x-text="blueprintData?.domain || 'Generating Plan...'"></h2>
              <span class="px-2 py-0.5 rounded-full text-[10px] font-semibold font-mono tabular-nums bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-300 dark:border-slate-700">
                Attack Plan
              </span>
            </div>
            <p class="text-xs text-slate-500 dark:text-slate-400">Competitive content plan to match and outrank top articles</p>
          </div>
        </div>

        <div class="flex items-center gap-2 shrink-0">
          <button type="button" @click="copyBlueprintMarkdown()"
                  :disabled="!blueprintData"
                  class="px-3 py-1.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold font-mono tabular-nums transition inline-flex items-center gap-1.5 disabled:opacity-50 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
            <i data-lucide="clipboard-list" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i>
            <span>Copy Markdown</span>
          </button>
          <button type="button" @click="exportBlueprintJson()"
                  :disabled="!blueprintData"
                  class="px-3 py-1.5 rounded-xl bg-white hover:bg-slate-100 dark:bg-slate-900 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 text-xs font-semibold font-mono tabular-nums transition inline-flex items-center gap-1.5 border border-slate-200 dark:border-slate-700 disabled:opacity-50 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
            <i data-lucide="download" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i>
            <span>JSON</span>
          </button>
          <button type="button" @click="closeBlueprintModal()"
                  aria-label="Close Attack Plan modal"
                  class="w-8 h-8 rounded-xl bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 flex items-center justify-center transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
            <i data-lucide="x" class="w-4 h-4" aria-hidden="true"></i>
          </button>
        </div>
      </div>

      <!-- Modal Body -->
      <div class="p-6 overflow-y-auto space-y-5">
        <template x-if="blueprintLoading">
          <div class="py-20 text-center text-slate-500 dark:text-slate-400 font-mono tabular-nums flex flex-col items-center justify-center gap-2">
            <i data-lucide="loader-2" class="w-6 h-6 animate-spin text-slate-600 dark:text-slate-300" aria-hidden="true"></i>
            <span>Generating Competitive Attack Plan...</span>
          </div>
        </template>

        <template x-if="!blueprintLoading && blueprintData">
          <div class="space-y-5 font-sans">
            <!-- 1. Top Target Articles -->
            <div class="bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 space-y-3">
              <div class="flex items-center justify-between flex-wrap gap-2">
                <div class="flex items-center gap-2">
                  <i data-lucide="target" class="w-4 h-4 text-slate-600 dark:text-slate-400 shrink-0" aria-hidden="true"></i>
                  <h3 class="text-xs font-bold uppercase tracking-wider text-slate-900 dark:text-slate-100 font-mono tabular-nums">1. Top Target Articles</h3>
                </div>
                <span class="text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">Ranked by velocity and SERP share</span>
              </div>

              <div class="space-y-2.5">
                <template x-for="art in blueprintData.top_articles" :key="art.slug">
                  <div class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-3 flex flex-col gap-2">
                    <div class="flex items-start justify-between gap-3">
                      <div class="flex items-center gap-2 flex-wrap min-w-0">
                        <span class="w-5 h-5 rounded-full bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-mono tabular-nums text-[11px] font-bold flex items-center justify-center shrink-0" x-text="art.priority"></span>
                        <span class="font-mono tabular-nums text-xs font-bold text-slate-900 dark:text-slate-100 truncate" x-text="art.slug"></span>
                        <template x-if="art.is_vulnerable">
                          <span class="px-1.5 py-0.5 rounded text-[9px] font-bold font-mono tabular-nums bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900">
                            Vulnerable
                          </span>
                        </template>
                      </div>
                      <div class="flex items-center gap-3 shrink-0 font-mono tabular-nums text-xs">
                        <span class="text-slate-900 dark:text-slate-100 font-bold" x-text="formatNumber(art.total_saves) + ' saves'"></span>
                        <span class="text-slate-600 dark:text-slate-300 font-semibold" x-text="art.best_rank != null ? '#' + art.best_rank : 'Vault'"></span>
                      </div>
                    </div>

                    <div class="flex items-center justify-between gap-2 flex-wrap text-[11px] pt-1.5 border-t border-slate-100 dark:border-slate-800">
                      <div class="flex items-center gap-1.5 flex-wrap">
                        <span class="text-slate-500 dark:text-slate-400 font-mono tabular-nums">Keywords:</span>
                        <template x-for="kw in art.target_keywords" :key="kw">
                          <span class="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 font-mono tabular-nums text-[10px]" x-text="kw"></span>
                        </template>
                      </div>
                      <div class="flex items-center gap-1.5 flex-wrap">
                        <span class="text-slate-500 dark:text-slate-400 font-mono tabular-nums">Angle:</span>
                        <template x-for="ang in art.angles_used_by_competitor" :key="ang">
                          <span class="px-1.5 py-0.5 rounded bg-slate-50 dark:bg-slate-950 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-800 font-mono tabular-nums text-[10px]" x-text="ang"></span>
                        </template>
                      </div>
                    </div>
                  </div>
                </template>
              </div>
            </div>

            <!-- 2. Winning Title Formulas & Visual Tags -->
            <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div class="bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 space-y-2.5">
                <div class="flex items-center gap-2">
                  <i data-lucide="pen-line" class="w-4 h-4 text-slate-600 dark:text-slate-400 shrink-0" aria-hidden="true"></i>
                  <h3 class="text-xs font-bold uppercase tracking-wider text-slate-900 dark:text-slate-100 font-mono tabular-nums">2. Winning Title Formulas</h3>
                </div>
                <div class="space-y-2">
                  <template x-for="(t, idx) in blueprintData.title_blueprints" :key="idx">
                    <div class="p-2.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 font-mono tabular-nums text-xs flex items-center justify-between gap-2">
                      <span class="text-slate-800 dark:text-slate-200" x-text="t"></span>
                      <button type="button" @click="copyToClipboard(t, 'Copied title formula')" class="text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 inline-flex items-center cursor-pointer shrink-0" title="Copy title formula" aria-label="Copy title formula">
                        <i data-lucide="clipboard-list" class="w-3.5 h-3.5" aria-hidden="true"></i>
                      </button>
                    </div>
                  </template>
                </div>
              </div>

              <div class="bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 space-y-2.5">
                <div class="flex items-center gap-2">
                  <i data-lucide="dna" class="w-4 h-4 text-slate-600 dark:text-slate-400 shrink-0" aria-hidden="true"></i>
                  <h3 class="text-xs font-bold uppercase tracking-wider text-slate-900 dark:text-slate-100 font-mono tabular-nums">3. Visual Concept Targets</h3>
                </div>
                <div class="flex items-center gap-1.5 flex-wrap">
                  <template x-for="tag in blueprintData.visual_tags_checklist" :key="tag.tag">
                    <span class="px-2 py-1 rounded-lg bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-200 font-mono tabular-nums text-xs border border-slate-200 dark:border-slate-800 inline-flex items-center gap-1">
                      <span x-text="tag.tag"></span>
                      <span class="text-[9px] text-slate-500 dark:text-slate-400" x-text="'(' + tag.count + 'x)'"></span>
                    </span>
                  </template>
                </div>
              </div>
            </div>

            <!-- 3. Recommended 3-Pin Strategy -->
            <div class="p-4 rounded-2xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 font-mono tabular-nums text-xs text-slate-700 dark:text-slate-300 space-y-2">
              <div class="font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2">
                <i data-lucide="rocket" class="w-4 h-4 shrink-0 text-slate-600 dark:text-slate-400" aria-hidden="true"></i>
                <span>Recommended 3-Pin Multiplier Strategy</span>
              </div>
              <ul class="space-y-1 text-[11px] list-disc list-inside">
                <li><strong>Pin 1 (Speed &amp; Clarity):</strong> Step-by-step angle targeting quick-win search intent.</li>
                <li><strong>Pin 2 (Specialized Intent):</strong> Targeted angle capturing lifestyle, aesthetic, or vertical modifiers.</li>
                <li><strong>Pin 3 (Evergreen Guide):</strong> Practical checklist or budget-friendly multi-use guide angle.</li>
              </ul>
            </div>
          </div>
        </template>
      </div>

    </div>
  </div>
`;
}
