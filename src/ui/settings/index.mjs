/**
 * src/ui/settings/index.mjs
 *
 * Centralized V6 Calm Slate Workspace Settings Page (`/settings`).
 * Assembles all 7 configuration cards: Cards 1–4 (Workspace Defaults form with sticky
 * save bar) and Cards 5–7 (instant-save operational managers).
 */

import { renderAppSidebar } from '../app-sidebar.mjs';
import { renderSharedDocumentHead, compactHtmlFragment } from '../shared-head.mjs';
import { renderPageBootstrapScript, renderClientJsScriptTag } from '../client-assets.mjs';
import { getSettingsCoreCardsHtml } from './settings-cards.mjs';
import { getSettingsSecondaryCardsHtml } from './settings-vault-and-profiles.mjs';
import { renderIcon } from '../shared/pae-icon.mjs';

export function getSettingsPageHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
${renderSharedDocumentHead({
  title: 'Settings — Pin Arbitrage Engine',
  referrerPolicy: 'no-referrer'
})}
</head>
<body class="bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-sans antialiased min-h-screen transition-colors duration-150" x-data="settingsApp()" x-cloak>

${renderAppSidebar({
  activeNav: 'settings',
  refreshHandler: 'loadAll(true)',
  refreshLoadingExpr: 'isLoading'
})}

  <main id="main-content" class="transition-all duration-300 ease-in-out md:ml-64 lg:ml-72 min-h-[calc(100vh-56px)]" :class="isSidebarCollapsed ? 'md:!ml-20' : 'md:ml-64 lg:ml-72'">
    <div class="max-w-[1280px] mx-auto px-4 sm:px-6 lg:px-8 py-6 space-y-6">
      <header class="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 class="text-2xl font-bold tracking-tight pae-text">Workspace Settings</h1>
          <p class="text-sm pae-muted mt-1">Centralized defaults for Discovery, SERP tracking, Watchlist sweeps, Related Pins graph rules, Interest Taxonomy harvesting, encrypted session cookie pool, storage retention, and workspaces.</p>
        </div>

        <div class="flex items-center gap-2 shrink-0">
          <button type="button" @click="resetDefaults()" :disabled="isSaving" class="pae-btn px-3.5 py-2.5 font-semibold disabled:opacity-50">
            ${renderIcon('rotate-ccw', 'w-3.5 h-3.5')}
            <span>Reset Defaults</span>
          </button>
          <button type="button" @click="saveSettings()" :disabled="isSaving || !hasUnsavedChanges" class="pae-btn-pri px-4 py-2.5 shadow-xs disabled:opacity-50">
            ${renderIcon('save', 'w-4 h-4')}
            <span x-text="isSaving ? 'Saving...' : 'Save Workspace Settings'">Save Workspace Settings</span>
          </button>
        </div>
      </header>

      <template x-if="errorMessage">
        <div role="alert" class="pae-surface px-4 py-3 rounded-xl border-l-4 border-l-slate-900 dark:border-l-slate-100 text-xs text-slate-800 dark:text-slate-200" x-text="errorMessage"></div>
      </template>

${compactHtmlFragment(getSettingsCoreCardsHtml())}
${compactHtmlFragment(getSettingsSecondaryCardsHtml())}

      <template x-if="hasUnsavedChanges">
        <div role="region" aria-label="Unsaved workspace settings" class="sticky bottom-4 z-30 pae-card px-4 py-3 shadow-lg flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div class="flex items-center gap-2 text-xs min-w-0">
            <span class="px-2 py-0.5 rounded-md bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 font-mono text-[11px] font-semibold shrink-0" x-text="unsavedChangesCount + (unsavedChangesCount === 1 ? ' change' : ' changes')"></span>
            <span class="pae-text font-medium truncate">Unsaved changes in Workspace Defaults (Cards 1–4).</span>
          </div>
          <div class="flex items-center gap-2 shrink-0">
            <button type="button" @click="discardChanges()" :disabled="isSaving" class="pae-btn px-3 py-1.5 font-semibold disabled:opacity-50">
              ${renderIcon('x', 'w-3.5 h-3.5')}
              <span>Discard</span>
            </button>
            <button type="button" @click="saveSettings()" :disabled="isSaving" class="pae-btn-pri px-3.5 py-1.5 shadow-xs disabled:opacity-50">
              ${renderIcon('save', 'w-3.5 h-3.5')}
              <span x-text="isSaving ? 'Saving...' : 'Save Workspace Settings'">Save Workspace Settings</span>
            </button>
          </div>
        </div>
      </template>
    </div>
  </main>

${renderPageBootstrapScript({})}
${renderClientJsScriptTag('settings')}
</body>
</html>`;
}
