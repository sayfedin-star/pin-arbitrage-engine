/**
 * src/ui/radar/index.mjs
 *
 * Calm Slate Monochrome Workspace Radar — Rising Pins Studio (`/radar`, `/`, `/pulse`).
 * Dedicated, single-request rising pins radar strictly scoped to the active Workspace (`24h` | `3d`).
 */

import { renderAppSidebar } from '../app-sidebar.mjs';
import { renderSharedDocumentHead, compactHtmlFragment } from '../shared-head.mjs';
import { renderPageBootstrapScript, renderClientJsScriptTag } from '../client-assets.mjs';
import { getRadarPulsePanelHtml } from './radar-pulse-panel.mjs';

export function getRadarPageHtml(_initialTab = 'pulse', folderId = '') {
  const rawFolderId = String(folderId || '').trim();
  const safeFolderId = /^\d+$/.test(rawFolderId) ? rawFolderId : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
${renderSharedDocumentHead({
  title: 'Rising Pins Studio — Pin Arbitrage Engine',
  referrerPolicy: 'no-referrer'
})}
</head>
<body
  class="bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-sans antialiased min-h-screen transition-colors duration-150"
  x-data="radarApp()"
  x-cloak>

${renderAppSidebar({
  activeNav: 'radar',
  refreshHandler: 'loadAll(true)',
  refreshLoadingExpr: 'isLoading'
})}

  <main
    id="main-content"
    class="transition-all duration-300 ease-in-out md:ml-64 lg:ml-72 min-h-[calc(100vh-56px)]"
    :class="isSidebarCollapsed ? 'md:!ml-20' : 'md:ml-64 lg:ml-72'">

    <div class="max-w-[1440px] mx-auto px-4 sm:px-6 lg:px-8 py-6 space-y-6">

      <!-- Header -->
      <div class="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
        <div>
          <h1 class="text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100">Rising Pins Studio</h1>
          <p class="text-sm text-slate-500 dark:text-slate-400 mt-1">
            Workspace-anchored daily save velocity and breakout pin signals across active campaigns.
          </p>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <a href="/creators" class="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition">
            <i data-lucide="users" class="w-3.5 h-3.5" aria-hidden="true"></i>
            <span>Creators</span>
          </a>
          <a href="/domains" class="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition">
            <i data-lucide="globe" class="w-3.5 h-3.5" aria-hidden="true"></i>
            <span>Domains</span>
          </a>
          <a href="/discover" class="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold transition shadow-xs">
            <i data-lucide="sparkles" class="w-3.5 h-3.5" aria-hidden="true"></i>
            <span>Discover Trends</span>
          </a>
        </div>
      </div>

      <!-- Campaign Scope Banner -->
      <template x-if="scopedFolderId">
        <div class="flex flex-wrap items-center justify-between gap-3 px-4 py-3 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-xs">
          <div class="flex items-center gap-2 text-slate-800 dark:text-slate-200 font-medium">
            <i data-lucide="folder-kanban" class="w-4 h-4 text-slate-600 dark:text-slate-400 shrink-0" aria-hidden="true"></i>
            <span>Scoped to <strong class="font-mono" x-text="'Campaign #' + scopedFolderId"></strong></span>
          </div>
          <div class="flex items-center gap-3">
            <a :href="'/campaigns/' + encodeURIComponent(scopedFolderId)" class="font-semibold text-slate-900 dark:text-slate-100 hover:underline">View Campaign</a>
            <a href="/radar" class="px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 font-semibold hover:bg-slate-200 dark:hover:bg-slate-700 transition">Clear scope</a>
          </div>
        </div>
      </template>

      <!-- KPI Summary Strip (100% fed by single /api/pulse/:window request) -->
      <div class="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 shadow-2xs">
          <div class="text-[11px] font-mono uppercase tracking-wider text-slate-500 dark:text-slate-400">Active SERP Pins</div>
          <div class="mt-1.5 text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100" x-text="fmtNum(pulseSummary.total_pins)">0</div>
          <div class="mt-1 text-xs font-mono tabular-nums" :class="Number(pulseSummary.total_gain || 0) > 0 ? 'text-emerald-700 dark:text-emerald-400 font-semibold' : 'text-slate-500 dark:text-slate-400'" x-text="fmtSigned(pulseSummary.total_gain) + ' saves (' + timeframe + ')'">0</div>
        </div>
        <div class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 shadow-2xs">
          <div class="text-[11px] font-mono uppercase tracking-wider text-slate-500 dark:text-slate-400">Pins Gaining</div>
          <div class="mt-1.5 text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100" x-text="fmtNum(pulseSummary.hot_pins)">0</div>
          <div class="mt-1 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums" x-text="'Save-only velocity (' + timeframe + ')'">Save-only velocity (24h)</div>
        </div>
        <div class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 shadow-2xs">
          <div class="text-[11px] font-mono uppercase tracking-wider text-slate-500 dark:text-slate-400">Fresh Rockets (14d)</div>
          <div class="mt-1.5 text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100" x-text="fmtNum(pulseSummary.fresh_rockets)">0</div>
          <div class="mt-1 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums" x-text="fmtNum(pulseSummary.vault_surges) + ' vault surges'">0 vault surges</div>
        </div>
        <div class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 shadow-2xs">
          <div class="text-[11px] font-mono uppercase tracking-wider text-slate-500 dark:text-slate-400">Active Domains</div>
          <div class="mt-1.5 text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100" x-text="fmtNum(pulseSummary.active_domains)">0</div>
          <div class="mt-1 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums" x-text="fmtNum(pulseSummary.breakout_creators) + ' breakout creators'">0 breakout creators</div>
        </div>
      </div>

      <!-- Filter & Timeframe Toolbar -->
      <div class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div class="relative flex-1 max-w-md">
          <i data-lucide="search" class="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" aria-hidden="true"></i>
          <input
            type="text"
            x-model="searchQuery"
            @input="currentPage = 1"
            placeholder="Filter pins, keywords, campaigns, @creators, or domains..."
            aria-label="Filter Rising Pins"
            class="w-full pl-9 pr-3 py-2 text-xs rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-500" />
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <div class="inline-flex items-center gap-1 p-1 rounded-xl bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800" role="group" aria-label="Pulse time window">
            <template x-for="tf in ['24h', '3d']" :key="tf">
              <button
                type="button"
                @click="setTimeframe(tf)"
                :aria-pressed="timeframe === tf ? 'true' : 'false'"
                class="px-3 py-1 rounded-lg text-[11px] font-mono font-semibold transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                :class="timeframe === tf ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shadow-2xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'"
                x-text="tf"></button>
            </template>
          </div>
        </div>
      </div>

      <!-- Error Banner -->
      <template x-if="errorMessage">
        <div role="alert" class="px-4 py-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 border-l-4 border-l-slate-900 dark:border-l-slate-100 text-xs text-slate-800 dark:text-slate-200" x-text="errorMessage"></div>
      </template>

      <!-- Degraded Telemetry Notice -->
      <template x-if="isPulseDegraded">
        <div role="status" class="flex items-start justify-between gap-3 px-4 py-3 rounded-2xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/70 text-xs text-amber-900 dark:text-amber-200">
          <div class="flex items-start gap-2.5 min-w-0">
            <i data-lucide="alert-triangle" class="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" aria-hidden="true"></i>
            <div>
              <div class="font-semibold">Degraded Pulse Telemetry</div>
              <p class="text-[11px] text-amber-800 dark:text-amber-200 mt-0.5">
                One or more background pulse queries timed out. Showing partial verified metrics; refresh to retry full telemetry.
              </p>
            </div>
          </div>
          <button
            type="button"
            @click="loadPulse()"
            class="px-2.5 py-1 rounded-lg bg-white dark:bg-slate-900 border border-amber-300 dark:border-amber-700 text-[11px] font-semibold text-amber-900 dark:text-amber-200 hover:bg-amber-100 dark:hover:bg-amber-900/40 transition shrink-0 cursor-pointer">
            Retry
          </button>
        </div>
      </template>

${compactHtmlFragment(getRadarPulsePanelHtml())}

    </div>
  </main>

${renderPageBootstrapScript({ folderId: safeFolderId })}
${renderClientJsScriptTag('radar')}
</body>
</html>`;
}
