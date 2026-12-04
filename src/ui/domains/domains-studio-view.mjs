/**
 * Dedicated Full-Page Domain Intelligence Studio View Assembler
 * (`src/ui/domains/domains-studio-view.mjs`)
 */

import { getDomainsStudioHeaderHtml } from './domains-studio-header.mjs';
import { getDomainsStudioHubArticlesHtml } from './domains-studio-hub-articles.mjs';
import { getDomainsStudioHubPinsKeywordsHtml } from './domains-studio-hub-pins-keywords.mjs';
import { getDomainsStudioSecondaryTabsHtml } from './domains-studio-tabs.mjs';

export function getDomainsStudioViewHtml({ hasInitialDomain = false } = {}) {
  const rawHtml = `    <!-- DEDICATED FULL-PAGE DOMAIN INTELLIGENCE STUDIO VIEW -->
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
  return rawHtml
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/^[ \t]+/gm, '')
    .replace(/\n{2,}/g, '\n');
}
