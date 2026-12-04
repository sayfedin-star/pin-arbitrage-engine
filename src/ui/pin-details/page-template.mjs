/**
 * Pin Details UI Body Template Assembler (`src/ui/pin-details/page-template.mjs`)
 *
 * Calm Slate Monochrome 2-column Pin Dossier layout composed from < 450 LOC partials.
 */

import { renderAppSidebar } from '../app-sidebar.mjs';
import { getPinDetailsLeftRailHtml } from './view-left-rail.mjs';
import { getPinDetailsOverviewHtml } from './view-overview.mjs';
import { getPinDetailsLedgerAndRankingsHtml } from './view-ledger-rankings.mjs';
import { getPinDetailsForensicsHtml, getPinDetailsCampaignModalHtml } from './view-forensics-modal.mjs';

export function getPinDetailsBodyHtml(safePinId) {
  const customHeaderLeftHtml = `
      <a
        :href="getBackUrl()"
        class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 transition shadow-2xs shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
        :title="getBackButtonTitle()"
      >
        <svg class="w-3.5 h-3.5 text-slate-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 19-7-7 7-7"/><path d="M19 12H5"/></svg>
        <span class="truncate max-w-[120px] sm:max-w-[160px]" x-text="getBackButtonLabel()">Back</span>
      </a>

      <!-- Breadcrumbs Trail -->
      <nav aria-label="Breadcrumb" class="hidden lg:flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400 min-w-0 overflow-hidden">
        <template x-if="isCreatorContext()">
          <div class="flex items-center gap-1.5 truncate">
            <span class="text-slate-400 dark:text-slate-600">/</span>
            <a href="/creators" class="text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white">Creators</a>
            <span class="text-slate-400 dark:text-slate-600">/</span>
            <a :href="'/creators/@' + encodeURIComponent(originCreator)" class="text-slate-900 dark:text-slate-100 hover:underline font-mono font-medium truncate" x-text="'@' + originCreator"></a>
            <template x-if="originBoard">
              <span class="flex items-center gap-1.5 truncate">
                <span class="text-slate-400 dark:text-slate-600">/</span>
                <span class="text-slate-600 dark:text-slate-300 truncate" x-text="decodeText(originBoard)"></span>
              </span>
            </template>
          </div>
        </template>
        <template x-if="!isCreatorContext() && originSource === 'folder'">
          <div class="flex items-center gap-1.5 truncate">
            <span class="text-slate-400 dark:text-slate-600">/</span>
            <a href="/campaigns" class="text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white">Campaigns</a>
            <template x-if="originFolderId">
              <span class="flex items-center gap-1.5 truncate">
                <span class="text-slate-400 dark:text-slate-600">/</span>
                <a :href="'/campaigns/' + encodeURIComponent(originFolderId)" class="text-slate-900 dark:text-slate-100 hover:underline truncate" x-text="originFolderName || ('Campaign #' + originFolderId)"></a>
              </span>
            </template>
          </div>
        </template>
        <template x-if="!isCreatorContext() && originSource === 'domain'">
          <div class="flex items-center gap-1.5 truncate">
            <span class="text-slate-400 dark:text-slate-600">/</span>
            <a href="/domains" class="text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white">Domains</a>
            <template x-if="originDomain">
              <span class="flex items-center gap-1.5 truncate">
                <span class="text-slate-400 dark:text-slate-600">/</span>
                <a :href="'/domains/' + encodeURIComponent(originDomain)" class="font-mono text-slate-900 dark:text-slate-100 hover:underline truncate" x-text="originDomain"></a>
              </span>
            </template>
          </div>
        </template>
        <template x-if="!isCreatorContext() && originSource === 'pulse'">
          <div class="flex items-center gap-1.5 truncate">
            <span class="text-slate-400 dark:text-slate-600">/</span>
            <a :href="sanitizeReturnUrl(originReturnUrl) || '/radar'" class="text-slate-700 dark:text-slate-300 hover:underline font-medium truncate">Radar</a>
            <template x-if="originFolderId">
              <span class="flex items-center gap-1.5 truncate">
                <span class="text-slate-400 dark:text-slate-600">/</span>
                <a :href="'/radar?folder_id=' + encodeURIComponent(originFolderId)" class="text-slate-900 dark:text-slate-100 hover:underline truncate" x-text="originFolderName || ('Campaign #' + originFolderId)"></a>
              </span>
            </template>
          </div>
        </template>
        <template x-if="!isCreatorContext() && originSource === 'newborn'">
          <div class="flex items-center gap-1.5 truncate">
            <span class="text-slate-400 dark:text-slate-600">/</span>
            <a :href="sanitizeReturnUrl(originReturnUrl) || '/discover'" class="text-slate-700 dark:text-slate-300 hover:underline font-medium truncate">Discovery</a>
            <template x-if="originFolderId">
              <span class="flex items-center gap-1.5 truncate">
                <span class="text-slate-400 dark:text-slate-600">/</span>
                <a :href="'/campaigns/' + encodeURIComponent(originFolderId) + '/discover'" class="text-slate-900 dark:text-slate-100 hover:underline truncate" x-text="originFolderName || ('Campaign #' + originFolderId)"></a>
              </span>
            </template>
          </div>
        </template>
        <template x-if="!isCreatorContext() && originSource !== 'folder' && originSource !== 'domain' && originSource !== 'pulse' && originSource !== 'newborn'">
          <div class="flex items-center gap-1.5 truncate">
            <span class="text-slate-400 dark:text-slate-600">/</span>
            <a href="/keywords" class="text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white">Keywords</a>
            <template x-if="originKeyword">
              <span class="flex items-center gap-1.5 truncate">
                <span class="text-slate-400 dark:text-slate-600">/</span>
                <span class="text-slate-900 dark:text-slate-100 font-medium truncate" x-text="decodeText(originKeyword)"></span>
              </span>
            </template>
          </div>
        </template>
        <span class="text-slate-400 dark:text-slate-600 shrink-0">/</span>
        <span class="font-mono tabular-nums text-slate-900 dark:text-slate-100 font-semibold truncate max-w-[130px] xl:max-w-[180px]" :title="'#' + pinId">#<span x-text="pinId">${safePinId}</span></span>
      </nav>`;

  const customHeaderRightHtml = `
      <!-- Silent Refresh Pill -->
      <template x-if="isSilentRefreshing">
        <div class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] text-slate-600 dark:text-slate-300 bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700">
          <svg class="w-3.5 h-3.5 animate-spin text-slate-500" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>
          <span class="hidden sm:inline">Refreshing...</span>
        </div>
      </template>

      <!-- Neutral Slate Pin Watchlist Toggle -->
      <button
        type="button"
        @click="savePinToWatchlist()"
        :disabled="v4WatchlistBusy"
        :aria-pressed="isWatchlisted ? 'true' : 'false'"
        :data-watchlisted="isWatchlisted ? 'true' : 'false'"
        :class="isWatchlisted
          ? 'bg-slate-200/80 dark:bg-slate-700 border-slate-300 dark:border-slate-600 text-slate-900 dark:text-slate-100'
          : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800'"
        class="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-semibold transition cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
        :title="isWatchlisted ? 'Remove pin from Watchlist' : 'Add pin to Watchlist'"
      >
        <svg class="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" :fill="isWatchlisted ? 'currentColor' : 'none'" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z"/></svg>
        <span class="hidden md:inline" x-text="v4WatchlistBusy ? (isWatchlisted ? 'Removing...' : 'Saving...') : (isWatchlisted ? 'Watchlisted' : '+ Watchlist')"></span>
      </button>

      <!-- Neutral Slate Campaigns (N) -->
      <button
        type="button"
        @click="openV4CampaignModal()"
        :aria-pressed="isInCampaign ? 'true' : 'false'"
        :data-in-campaign="isInCampaign ? 'true' : 'false'"
        class="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 text-xs font-semibold transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
        title="Manage campaign memberships"
      >
        <svg class="w-3.5 h-3.5 shrink-0 text-slate-500 dark:text-slate-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></svg>
        <span class="hidden md:inline" x-text="campaignButtonLabel">Campaigns</span>
      </button>

      <!-- Single Primary CTA: Sync Pin -->
      <button
        type="button"
        @click="triggerLiveDeepSync()"
        :disabled="isSyncing"
        class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold transition shadow-xs disabled:opacity-50 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
        title="Sync live metrics and metadata for this pin"
      >
        <svg :class="isSyncing ? 'animate-spin' : ''" class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/></svg>
        <span x-text="isSyncing ? 'Syncing...' : 'Sync Pin'"></span>
      </button>

      <!-- Open on Pinterest -->
      <a
        :href="'https://www.pinterest.com/pin/' + pinId + '/'"
        target="_blank"
        rel="noopener noreferrer"
        class="hidden sm:inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 text-xs font-medium transition"
        title="Open pin on Pinterest"
      >
        <span>Open on Pinterest</span>
        <svg class="w-3.5 h-3.5 text-slate-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 17 17 7"/><path d="M7 7h10v10"/></svg>
      </a>

      <!-- Calm Slate Remove Action -->
      <button
        type="button"
        @click="requestPurgePin()"
        :disabled="isDeleting"
        class="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white text-xs font-semibold transition cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
        title="Remove pin from this workspace"
        aria-label="Remove pin"
      >
        <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg>
        <span class="hidden sm:inline">Remove</span>
      </button>`;

  return `
<body x-cloak class="bg-slate-50 text-slate-900 dark:bg-slate-950 dark:text-slate-100 min-h-screen antialiased flex flex-col font-sans transition-colors duration-150" x-data="pinDetailApp('${safePinId}')">

  ${renderAppSidebar({
    activeNav: 'keywords',
    refreshHandler: 'loadDossier(true)',
    refreshLoadingExpr: 'loading',
    customHeaderLeftHtml,
    customHeaderRightHtml
  })}

  <main id="main-content" class="flex-1 min-h-screen flex flex-col transition-all duration-300 ease-in-out md:ml-64 lg:ml-72" :class="isSidebarCollapsed ? 'md:!ml-20' : 'md:ml-64 lg:ml-72'">

    <!-- Loading State -->
    <div x-show="loading && !dossier" class="flex-1 flex items-center justify-center p-12" x-cloak>
      <div class="flex flex-col items-center gap-3 max-w-sm text-center">
        <div class="w-9 h-9 border-2 border-slate-900 dark:border-slate-100 border-t-transparent rounded-full animate-spin"></div>
        <div class="text-sm font-semibold text-slate-900 dark:text-slate-100">Loading Pin Dossier...</div>
        <div class="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">Resolving telemetry and historical snapshots</div>
      </div>
    </div>

    <!-- Error State -->
    <div x-show="!loading && (!dossier || !dossier.success)" class="flex-1 flex items-center justify-center p-8" x-cloak>
      <div class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl max-w-md w-full p-8 text-center flex flex-col items-center gap-4 shadow-lg">
        <div class="w-12 h-12 rounded-full flex items-center justify-center border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300">
          <span x-show="isDbBusy" class="inline-flex"><i data-lucide="hourglass" class="w-5 h-5" aria-hidden="true"></i></span>
          <span x-show="!isDbBusy" class="inline-flex"><i data-lucide="alert-circle" class="w-5 h-5" aria-hidden="true"></i></span>
        </div>
        <div>
          <h2 class="text-base font-semibold text-slate-900 dark:text-slate-100" x-text="isDbBusy ? 'Database Busy' : 'Pin Telemetry Unavailable'"></h2>
          <p class="text-xs text-slate-500 dark:text-slate-400 mt-1 leading-relaxed" x-text="errorMessage || (isDbBusy ? 'The database is temporarily busy. Please retry shortly.' : 'Pin #' + pinId + ' is offline, not yet synced, or unavailable in this workspace.')"></p>
        </div>
        <div class="flex items-center gap-3 pt-2">
          <button
            type="button"
            @click="loadDossier(true)"
            class="px-4 py-2 rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold transition inline-flex items-center gap-1.5 cursor-pointer"
          >
            <span x-text="isDbBusy ? 'Retry' : 'Refresh Pin'"></span>
          </button>
          <a href="/keywords" class="px-4 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 text-xs font-medium transition">
            Return to Keywords
          </a>
        </div>
      </div>
    </div>

    <!-- Main 2-Column Pin Dossier -->
    <div x-show="dossier && dossier.success" class="flex-1 max-w-[1720px] w-full mx-auto p-4 sm:p-6 lg:p-8 flex flex-col md:flex-row gap-6" x-cloak>
      ${getPinDetailsLeftRailHtml()}

      <!-- Right Column: Overview, KPIs, Trajectory & 3 Tabs -->
      <div class="flex-1 min-w-0 space-y-6">
        ${getPinDetailsOverviewHtml()}

        <!-- 3-Tab Analytical Cockpit -->
        <div class="space-y-4">
          <div class="border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2 overflow-x-auto" role="tablist" aria-label="Pin telemetry sections">
            <div class="flex items-center gap-1">
              <button
                type="button"
                role="tab"
                :aria-selected="activeTab === 'ledger' ? 'true' : 'false'"
                @click="activeTab = 'ledger'"
                class="px-4 py-2.5 text-xs font-semibold border-b-2 transition flex items-center gap-2 cursor-pointer shrink-0"
                :class="activeTab === 'ledger' ? 'border-slate-900 text-slate-900 dark:border-slate-100 dark:text-slate-100' : 'border-transparent text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200'"
              >
                <span>Historical Snapshot Log</span>
                <span class="px-2 py-0.5 rounded-full font-mono tabular-nums text-[10px] font-semibold" :class="activeTab === 'ledger' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400'" x-text="filteredDays().length"></span>
              </button>

              <button
                type="button"
                role="tab"
                :aria-selected="activeTab === 'rankings' ? 'true' : 'false'"
                @click="activeTab = 'rankings'"
                class="px-4 py-2.5 text-xs font-semibold border-b-2 transition flex items-center gap-2 cursor-pointer shrink-0"
                :class="activeTab === 'rankings' ? 'border-slate-900 text-slate-900 dark:border-slate-100 dark:text-slate-100' : 'border-transparent text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200'"
              >
                <span>Keyword SERP Rankings</span>
                <span class="px-2 py-0.5 rounded-full font-mono tabular-nums text-[10px] font-semibold" :class="activeTab === 'rankings' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400'" x-text="dossier?.pillar_2_keywords_context?.ranking_keywords?.length || 0"></span>
              </button>

              <button
                type="button"
                role="tab"
                :aria-selected="activeTab === 'forensics' ? 'true' : 'false'"
                @click="activeTab = 'forensics'"
                class="px-4 py-2.5 text-xs font-semibold border-b-2 transition flex items-center gap-2 cursor-pointer shrink-0"
                :class="activeTab === 'forensics' ? 'border-slate-900 text-slate-900 dark:border-slate-100 dark:text-slate-100' : 'border-transparent text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200'"
              >
                <span>Cross-Pillar Intelligence</span>
              </button>
            </div>
          </div>

          ${getPinDetailsLedgerAndRankingsHtml()}
          ${getPinDetailsForensicsHtml()}
        </div>
      </div>
    </div>

  </main>

  ${getPinDetailsCampaignModalHtml()}
  `;
}
