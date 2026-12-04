/**
 * src/ui/settings/index.mjs
 *
 * Centralized V5 Calm Slate Workspace Settings Page (`/settings`).
 * Assembles the 6 SSOT configuration cards cleanly below the LOC ceiling.
 */

import { renderAppSidebar } from '../app-sidebar.mjs';
import { renderSharedDocumentHead, compactHtmlFragment } from '../shared-head.mjs';
import { renderPageBootstrapScript, renderClientJsScriptTag } from '../client-assets.mjs';
import { getSettingsCoreCardsHtml } from './settings-cards.mjs';
import { getSettingsVaultAndProfilesHtml } from './settings-vault-and-profiles.mjs';

export function getSettingsPageHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
${renderSharedDocumentHead({
  title: 'Settings — Pin Arbitrage Engine',
  referrerPolicy: 'no-referrer',
  tailwindScriptHtml: `  <script>
    tailwind.config = {
      darkMode: 'class',
      theme: {
        extend: {
          fontFamily: {
            sans: ['Geist', 'system-ui', 'sans-serif'],
            mono: ['JetBrains Mono', 'monospace']
          }
        }
      }
    };
  </script>`
})}
</head>
<body
  class="bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-sans antialiased min-h-screen transition-colors duration-150"
  x-data="settingsApp()"
  x-cloak>

${renderAppSidebar({
  activeNav: 'settings',
  refreshHandler: 'loadAll()',
  refreshLoadingExpr: 'isLoading'
})}

  <main
    id="main-content"
    class="transition-all duration-300 ease-in-out md:ml-64 lg:ml-72 min-h-[calc(100vh-56px)]"
    :class="isSidebarCollapsed ? 'md:!ml-20' : 'md:ml-64 lg:ml-72'">

    <div class="max-w-[1280px] mx-auto px-4 sm:px-6 lg:px-8 py-6 space-y-6">

      <header class="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 class="text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100">Workspace Settings</h1>
          <p class="text-sm text-slate-500 dark:text-slate-400 mt-1">
            Centralized defaults for Discovery, SERP tracking, Watchlist sweeps, Related Pins graph rules, encrypted session cookie vault, rule profiles, and workspaces.
          </p>
        </div>

        <button
          type="button"
          @click="saveSettings()"
          :disabled="isSaving"
          class="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold transition shadow-xs cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
          <i data-lucide="save" class="w-4 h-4" aria-hidden="true"></i>
          <span x-text="isSaving ? 'Saving...' : 'Save Workspace Settings'">Save Workspace Settings</span>
        </button>
      </header>

      <template x-if="errorMessage">
        <div role="alert" class="px-4 py-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 border-l-4 border-l-slate-900 dark:border-l-slate-100 text-xs text-slate-800 dark:text-slate-200" x-text="errorMessage"></div>
      </template>

${compactHtmlFragment(getSettingsCoreCardsHtml())}
${compactHtmlFragment(getSettingsVaultAndProfilesHtml())}

    </div>
  </main>

${renderPageBootstrapScript({})}
${renderClientJsScriptTag('settings')}
</body>
</html>`;
}
