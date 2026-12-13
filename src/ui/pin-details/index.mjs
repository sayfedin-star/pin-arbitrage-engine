/**
 * Dedicated Pin Intelligence Page UI (`src/ui/pin-details/index.mjs`)
 */

import { renderAppSidebar } from '../app-sidebar.mjs';
import { getPinDetailsLeftRailHtml } from './view-left-rail.mjs';
import { getPinDetailsOverviewHtml } from './view-overview.mjs';
import { getPinDetailsLedgerAndRankingsHtml } from './view-ledger-rankings.mjs';
import { getPinDetailsIntelligenceHtml } from './view-intelligence.mjs';
import { getPinDetailsRelatedPinsHtml, getPinDetailsCampaignModalHtml, getPinDetailsTrackCreatorModalHtml } from './view-related-pins.mjs';
import { renderCreatorVisualFeedModal } from '../shared/creator-visual-feed-modal.mjs';
import { renderClientJsScriptTag, renderPageBootstrapScript } from '../client-assets.mjs';
import { escapeHtml, renderSharedDocumentHead, compactHtmlFragment } from '../shared-head.mjs';

export function getPinDetailPageHtml(pinId = '') {
  const safePinId = String(pinId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 128);
  const escapedPinId = escapeHtml(safePinId);

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <!-- Pin Dossier ${escapedPinId} -->
${renderSharedDocumentHead({
  title: `Pin Dossier #${escapedPinId} — Pin Arbitrage Engine`,
  referrerPolicy: 'same-origin',
  includeThemeScript: true
})}
${getPinDetailsStyles()}
</head>
${compactHtmlFragment(getPinDetailsBodyHtml(safePinId))}
${renderPageBootstrapScript({ pinId: safePinId })}
${renderClientJsScriptTag('pin-details')}
</body>
</html>`;
}

function getPinDetailsStyles() {
  return `
  <style>
    :root{--canvas-bg:#F8FAFC;--surface-card:#FFFFFF;--surface-secondary:#F1F5F9;--surface-hover:#E2E8F0;--surface-highlight:#E2E8F0;--border-subtle:#E2E8F0;--border-divider:#F1F5F9;--text-primary:#0F172A;--text-secondary:#475569;--text-muted:#94A3B8;--signal-emerald:#047857;--card-shadow:0 1px 2px 0 rgba(15,23,42,.04);color-scheme:light}
    .dark{--canvas-bg:#020617;--surface-card:#0F172A;--surface-secondary:#1E293B;--surface-hover:#334155;--surface-highlight:#334155;--border-subtle:#1E293B;--border-divider:#1E293B;--text-primary:#F8FAFC;--text-secondary:#94A3B8;--text-muted:#64748B;--signal-emerald:#34D399;--card-shadow:0 1px 2px 0 rgba(2,6,23,.45);color-scheme:dark}
    select,input{color:var(--text-primary)}
    svg line.grid-line{stroke:var(--border-subtle)}
    .chip-rose{background-color:#FFF1F2;border-color:#FECDD3}
    .dark .chip-rose{background-color:rgba(76,5,25,.55);border-color:rgba(136,19,55,.75)}
    .chip-rose-link:hover{background-color:#FFE4E6}
    .dark .chip-rose-link:hover{background-color:rgba(136,19,55,.45)}
    .pd-ic{fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
    .pd-f:focus-visible{outline:none;box-shadow:0 0 0 2px #64748b}
    .pd-chip{padding:.25rem .5rem;border-radius:.5rem;font-size:11px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-variant-numeric:tabular-nums;border:1px solid var(--border-subtle);background:var(--surface-card);color:var(--text-secondary);cursor:pointer;transition:background .15s,color .15s,border-color .15s}
    .pd-chip:hover{background:var(--surface-secondary)}
    .pd-chip-on{background:#0f172a;color:#fff;border-color:#0f172a;font-weight:600}
    .dark .pd-chip-on{background:#f1f5f9;color:#0f172a;border-color:#f1f5f9}
    .pd-tab{padding:.5rem .875rem;border-radius:.5rem;font-size:.75rem;font-weight:600;display:inline-flex;align-items:center;gap:.375rem;cursor:pointer;flex-shrink:0;border:1px solid transparent;transition:all .15s}
    .pd-tab-on{background:#fff;color:#0f172a;border-color:rgba(226,232,240,.8);box-shadow:0 1px 2px rgba(15,23,42,.05)}
    .dark .pd-tab-on{background:#1e293b;color:#f1f5f9;border-color:#334155}
    .pd-tab-off{color:#475569}.pd-tab-off:hover{color:#0f172a}
    .dark .pd-tab-off{color:#94a3b8}.dark .pd-tab-off:hover{color:#e2e8f0}
    .pd-btn{display:inline-flex;align-items:center;gap:.25rem;padding:.25rem .625rem;border-radius:.5rem;font-size:11px;font-weight:600;border:1px solid var(--border-subtle);background:var(--surface-card);color:var(--text-primary);cursor:pointer;transition:background .15s}
    .pd-btn:hover{background:var(--surface-secondary)}
    .pd-btn-m{background:var(--surface-secondary)}
    .pd-btn-m:hover{background:var(--surface-hover)}
    .pd-pri{background:#0f172a;color:#fff;border-color:#0f172a}.pd-pri:hover{background:#1e293b}
    .dark .pd-pri{background:#f1f5f9;color:#0f172a;border-color:#f1f5f9}.dark .pd-pri:hover{background:#fff}
    .pd-pill{display:inline-flex;align-items:center;gap:.25rem;padding:.125rem .45rem;border-radius:.375rem;font-size:10px;font-weight:600;border:1px solid var(--border-subtle);background:var(--surface-secondary);color:var(--text-secondary)}
    .pd-ok{background:#ecfdf5;color:#047857;border-color:#a7f3d0}.dark .pd-ok{background:rgba(2,44,34,.6);color:#34d399;border-color:#065f46}
    .pd-em{border-radius:.75rem;border:1px solid #a7f3d0;background:#ecfdf5}.dark .pd-em{border-color:#064e3b;background:rgba(2,44,34,.6)}
    .pd-pos{color:#047857;font-weight:600}.dark .pd-pos{color:#34d399}
    .pd-card{border-radius:1rem;border:1px solid var(--border-subtle);background:var(--surface-card);box-shadow:var(--card-shadow)}
    .pd-well{border-radius:.75rem;border:1px solid var(--border-subtle);background:var(--surface-secondary)}
    .pd-in{border:1px solid var(--border-subtle);background:var(--surface-secondary);color:var(--text-primary);border-radius:.75rem}
    .pd-lbl{font-size:10px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--text-secondary)}
    .pd-m{color:var(--text-secondary)}.pd-i{color:var(--text-primary)}
    .pd-div{border-color:var(--border-subtle)}
    @media (prefers-reduced-motion:reduce){.pd-ic,.pd-chip,.pd-tab,.pd-btn{transition:none}}
  </style>
  `;
}

function getPinDetailsSvgSpriteHtml() {
  return `<svg class="hidden" aria-hidden="true"><defs>
    <symbol id="pd-arrow-left" viewBox="0 0 24 24"><path d="m12 19-7-7 7-7"/><path d="M19 12H5"/></symbol>
    <symbol id="pd-spin" viewBox="0 0 24 24"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></symbol>
    <symbol id="pd-shield" viewBox="0 0 24 24"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/></symbol>
    <symbol id="pd-repeat" viewBox="0 0 24 24"><path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/></symbol>
    <symbol id="pd-link" viewBox="0 0 24 24"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></symbol>
    <symbol id="pd-unlink" viewBox="0 0 24 24"><path d="M18.84 12.25 20.56 10.53a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M5.17 11.75 3.45 13.47a5 5 0 0 0 7.07 7.07l1.71-1.71"/><line x1="2" y1="2" x2="22" y2="22"/></symbol>
    <symbol id="pd-globe" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/></symbol>
    <symbol id="pd-ban" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><line x1="4.93" y1="4.93" x2="19.07" y2="19.07"/></symbol>
    <symbol id="pd-chev-r" viewBox="0 0 24 24"><path d="m9 18 6-6-6-6"/></symbol>
    <symbol id="pd-chev-d" viewBox="0 0 24 24"><path d="m6 9 6 6 6-6"/></symbol>
    <symbol id="pd-ext" viewBox="0 0 24 24"><path d="M7 17 17 7"/><path d="M7 7h10v10"/></symbol>
    <symbol id="pd-chart" viewBox="0 0 24 24"><path d="M3 3v18h18"/><path d="m19 9-5 5-4-4-3 3"/></symbol>
    <symbol id="pd-copy" viewBox="0 0 24 24"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></symbol>
    <symbol id="pd-check" viewBox="0 0 24 24"><path d="M20 6 9 17l-5-5"/></symbol>
    <symbol id="pd-bookmark" viewBox="0 0 24 24"><path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z"/></symbol>
    <symbol id="pd-trash" viewBox="0 0 24 24"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></symbol>
    <symbol id="pd-folder" viewBox="0 0 24 24"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></symbol>
    <symbol id="pd-x" viewBox="0 0 24 24"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></symbol>
    <symbol id="pd-plus" viewBox="0 0 24 24"><path d="M5 12h14"/><path d="M12 5v14"/></symbol>
    <symbol id="pd-grid" viewBox="0 0 24 24"><rect width="7" height="7" x="3" y="3" rx="1"/><rect width="7" height="7" x="14" y="3" rx="1"/><rect width="7" height="7" x="14" y="14" rx="1"/><rect width="7" height="7" x="3" y="14" rx="1"/></symbol>
    <symbol id="pd-refresh" viewBox="0 0 24 24"><path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/></symbol>
  </defs></svg>`;
}

function getPinDetailsBodyHtml(safePinId) {
  const headerBtnCls = 'inline-flex h-9 items-center gap-1.5 px-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200 transition shadow-2xs shrink-0 pd-f';

  const customHeaderLeftHtml = `
      <a
        :href="getBackUrl()"
        class="${headerBtnCls}"
        :title="getBackButtonTitle()"
      >
        <svg class="w-3.5 h-3.5 text-slate-400 shrink-0 pd-ic" aria-hidden="true"><use href="#pd-arrow-left"/></svg>
        <span class="truncate max-w-[120px] sm:max-w-[160px]" x-text="getBackButtonLabel()">Back</span>
      </a>

      <!-- Breadcrumbs Trail -->
      <nav aria-label="Breadcrumb" class="hidden lg:flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400 min-w-0 overflow-hidden">
        <template x-if="isCreatorContext()">
          <div class="flex items-center gap-1.5 truncate">
            <span class="text-slate-400 dark:text-slate-600">/</span>
            <a href="/creators" class="text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white">Creators</a>
            <span class="text-slate-400 dark:text-slate-600">/</span>
            <a :href="canOpenCreatorStudioFor(originCreator) ? getCreatorProfileUrlFor(originCreator) : externalPinterestProfileUrl(originCreator)" :target="canOpenCreatorStudioFor(originCreator) ? null : '_blank'" :rel="canOpenCreatorStudioFor(originCreator) ? null : 'noopener noreferrer'" class="text-slate-900 dark:text-slate-100 hover:underline font-mono font-medium truncate" x-text="'@' + originCreator"></a>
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
                <a
                  :href="getDomainHrefFor(originDomain)"
                  :target="hasDomainDossierFor(originDomain) ? null : '_blank'"
                  :rel="hasDomainDossierFor(originDomain) ? null : 'noopener noreferrer'"
                  class="font-mono text-slate-900 dark:text-slate-100 hover:underline truncate"
                  x-text="originDomain"
                ></a>
              </span>
            </template>
          </div>
        </template>
        <template x-if="!isCreatorContext() && originSource === 'radar'">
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
        <template x-if="!isCreatorContext() && originSource === 'discover'">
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
        <template x-if="!isCreatorContext() && originSource !== 'folder' && originSource !== 'domain' && originSource !== 'radar' && originSource !== 'discover'">
          <div class="flex items-center gap-1.5 truncate">
            <span class="text-slate-400 dark:text-slate-600">/</span>
            <a href="/keywords" class="text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white">Keywords</a>
            <template x-if="originKeyword">
              <span class="flex items-center gap-1.5 truncate">
                <span class="text-slate-400 dark:text-slate-600">/</span>
                <a :href="buildKeywordHref(originKeyword)" class="text-slate-900 dark:text-slate-100 hover:underline font-medium truncate" x-text="decodeText(originKeyword)"></a>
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
        <div class="inline-flex h-9 items-center gap-1.5 px-3 rounded-xl text-[11px] text-slate-600 dark:text-slate-300 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-2xs">
          <svg class="w-3.5 h-3.5 animate-spin text-slate-500 pd-ic" aria-hidden="true"><use href="#pd-spin"/></svg>
          <span class="hidden sm:inline">Refreshing...</span>
        </div>
      </template>`;

  return `
<body x-cloak class="bg-slate-50 text-slate-900 dark:bg-slate-950 dark:text-slate-100 min-h-screen antialiased flex flex-col font-sans transition-colors duration-150" x-data="pinDetailApp('${safePinId}')">
  ${getPinDetailsSvgSpriteHtml()}

  ${renderAppSidebar({
    activeNav: 'keywords',
    refreshHandler: '',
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

      <!-- Right Column: Overview, Telemetry Ribbon, Trajectory & 4-Tab Segmented Cockpit -->
      <div class="flex-1 min-w-0 space-y-6">
        ${getPinDetailsOverviewHtml()}

        <!-- 4-Tab Segmented Navigation Bar -->
        <div class="space-y-4">
          <div class="flex items-center justify-between gap-2 overflow-x-auto pb-1">
            <div
              class="inline-flex items-center p-1 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 gap-1 shrink-0"
              role="tablist"
              aria-label="Pin telemetry sections"
            >
              <button type="button" id="pin-tab-intelligence" role="tab" aria-controls="pin-panel-intelligence" :aria-selected="activeTab === 'intelligence' ? 'true' : 'false'" :tabindex="activeTab === 'intelligence' ? 0 : -1" @click="activeTab = 'intelligence'" @keydown="onTabKeydown($event, 0)" class="pd-tab pd-f" :class="activeTab === 'intelligence' ? 'pd-tab-on' : 'pd-tab-off'">
                <i data-lucide="sparkles" class="w-3.5 h-3.5" aria-hidden="true"></i><span>Intelligence</span>
              </button>
              <button type="button" id="pin-tab-ledger" role="tab" aria-controls="pin-panel-ledger" :aria-selected="activeTab === 'ledger' ? 'true' : 'false'" :tabindex="activeTab === 'ledger' ? 0 : -1" @click="activeTab = 'ledger'" @keydown="onTabKeydown($event, 1)" class="pd-tab pd-f" :class="activeTab === 'ledger' ? 'pd-tab-on' : 'pd-tab-off'">
                <i data-lucide="history" class="w-3.5 h-3.5" aria-hidden="true"></i><span>Snapshot Log</span>
                <span class="px-1.5 py-0.5 rounded-md font-mono tabular-nums text-[10px] font-semibold" :class="activeTab === 'ledger' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'bg-slate-200/80 text-slate-700 dark:bg-slate-800 dark:text-slate-300'" x-text="filteredDays().length"></span>
              </button>
              <button type="button" id="pin-tab-rankings" role="tab" aria-controls="pin-panel-rankings" :aria-selected="activeTab === 'rankings' ? 'true' : 'false'" :tabindex="activeTab === 'rankings' ? 0 : -1" @click="activeTab = 'rankings'" @keydown="onTabKeydown($event, 2)" class="pd-tab pd-f" :class="activeTab === 'rankings' ? 'pd-tab-on' : 'pd-tab-off'">
                <i data-lucide="search" class="w-3.5 h-3.5" aria-hidden="true"></i><span>SERP Rankings</span>
                <span class="px-1.5 py-0.5 rounded-md font-mono tabular-nums text-[10px] font-semibold" :class="activeTab === 'rankings' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'bg-slate-200/80 text-slate-700 dark:bg-slate-800 dark:text-slate-300'" x-text="dossier?.dual_serp?.ranking_keywords?.length || 0"></span>
              </button>
              <button type="button" id="pin-tab-related" role="tab" aria-controls="pin-panel-related" :aria-selected="activeTab === 'related' ? 'true' : 'false'" :tabindex="activeTab === 'related' ? 0 : -1" @click="activeTab = 'related'" @keydown="onTabKeydown($event, 3)" class="pd-tab pd-f" :class="activeTab === 'related' ? 'pd-tab-on' : 'pd-tab-off'">
                <i data-lucide="git-branch" class="w-3.5 h-3.5" aria-hidden="true"></i><span>Related Pins</span>
                <span class="px-1.5 py-0.5 rounded-md font-mono tabular-nums text-[10px] font-semibold" :class="activeTab === 'related' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'bg-slate-200/80 text-slate-700 dark:bg-slate-800 dark:text-slate-300'" x-text="dossier?.related_pins?.total_related_pins || 0"></span>
              </button>
            </div>
          </div>

          ${getPinDetailsIntelligenceHtml()}
          ${getPinDetailsLedgerAndRankingsHtml()}
          ${getPinDetailsRelatedPinsHtml()}
        </div>
      </div>
    </div>

  </main>

  ${getPinDetailsCampaignModalHtml()}
  ${getPinDetailsTrackCreatorModalHtml()}
  ${renderCreatorVisualFeedModal()}
  `;
}
