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
import { renderPdIcon, renderPinDetailsSvgSprite } from '../shared/svg-icons.mjs';
import { renderIcon } from '../shared/pae-icon.mjs';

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
    .pd-neg{color:#e11d48;font-weight:600}.dark .pd-neg{color:#fb7185}
    .pd-pos-pill{background:#ecfdf5;color:#047857}.dark .pd-pos-pill{background:rgba(2,44,34,.6);color:#34d399}
    .pd-neg-pill{background:#fff1f2;color:#be123c}.dark .pd-neg-pill{background:rgba(76,5,25,.6);color:#fb7185}
    .pd-hold{background:#fffbeb;color:#b45309;border-color:#fde68a}.pd-hold:hover{background:#fef3c7}.dark .pd-hold{background:rgba(69,26,3,.6);color:#fbbf24;border-color:#92400e}.dark .pd-hold:hover{background:rgba(120,53,15,.65)}
    .pd-card{border-radius:1rem;border:1px solid var(--border-subtle);background:var(--surface-card);box-shadow:var(--card-shadow)}
    .pd-well{border-radius:.75rem;border:1px solid var(--border-subtle);background:var(--surface-secondary)}
    .pd-in{border:1px solid var(--border-subtle);background:var(--surface-secondary);color:var(--text-primary);border-radius:.75rem}
    .pd-lbl{font-size:10px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--text-secondary)}
    .pd-m{color:var(--text-secondary)}.pd-i{color:var(--text-primary)}.pd-sep{color:var(--text-muted)}
    .pd-div{border-color:var(--border-subtle)}
    .pd-n{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-variant-numeric:tabular-nums}
    .pd-fb{display:flex;align-items:center;justify-content:space-between;gap:.5rem}
    .pd-fw{display:flex;align-items:center;gap:.375rem;flex-wrap:wrap}
    .pd-th{border-bottom:1px solid var(--border-subtle);background:var(--surface-secondary);color:var(--text-secondary);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:10.5px;text-transform:uppercase;letter-spacing:.05em}
    .pd-tr{transition:background .15s}.pd-tr:hover{background:var(--surface-secondary)}
    .pd-tb>:not([hidden])~:not([hidden]){border-top:1px solid var(--border-divider)}
    .pd-kpi{font-size:1rem;line-height:1.5rem;font-weight:700;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-variant-numeric:tabular-nums;margin-top:.125rem}
    .pd-cell{padding:.625rem 1rem;white-space:nowrap}
    .pd-row{padding:.625rem 1rem;border-top:1px solid var(--border-subtle);background:var(--surface-secondary);display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:.5rem;font-size:.75rem;color:var(--text-secondary)}
    .pd-bub{padding:.375rem .75rem;border-radius:9999px;font-size:.75rem;border:1px solid var(--border-subtle);background:var(--surface-secondary);color:var(--text-primary);display:inline-flex;align-items:center;gap:.375rem;cursor:pointer;transition:background .15s,border-color .15s}
    .pd-bub:hover{background:var(--surface-hover)}
    .pd-cnt{padding:.125rem .375rem;border-radius:.375rem;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-variant-numeric:tabular-nums;font-size:10px;font-weight:600}
    @media (prefers-reduced-motion:reduce){.pd-ic,.pd-chip,.pd-tab,.pd-btn{transition:none}}
  </style>
  `;
}

function getPinDetailsBodyHtml(safePinId) {
  const headerBtnCls = 'pae-btn h-9 px-3 rounded-xl font-semibold shadow-2xs shrink-0';

  const customHeaderLeftHtml = `
      <a
        :href="getBackUrl()"
        class="${headerBtnCls}"
        :title="getBackButtonTitle()"
      >
        ${renderPdIcon('arrow-left', 'w-3.5 h-3.5 text-slate-400 shrink-0')}
        <span class="truncate max-w-[120px] sm:max-w-[160px]" x-text="getBackButtonLabel()">Back</span>
      </a>

      <!-- Breadcrumbs Trail -->
      <nav aria-label="Breadcrumb" class="hidden lg:flex items-center gap-1.5 text-xs pae-muted min-w-0 overflow-hidden">
        <template x-if="isCreatorContext()">
          <div class="flex items-center gap-1.5 truncate">
            <span class="pd-sep">/</span>
            <a href="/creators" class="pae-muted hover:text-slate-900 dark:hover:text-white">Creators</a>
            <span class="pd-sep">/</span>
            <a :href="canOpenCreatorStudioFor(originCreator) ? getCreatorProfileUrlFor(originCreator) : externalPinterestProfileUrl(originCreator)" :target="canOpenCreatorStudioFor(originCreator) ? null : '_blank'" :rel="canOpenCreatorStudioFor(originCreator) ? null : 'noopener noreferrer'" class="pae-text hover:underline font-mono font-medium truncate" x-text="'@' + originCreator"></a>
            <template x-if="originBoard">
              <span class="flex items-center gap-1.5 truncate">
                <span class="pd-sep">/</span>
                <span class="pd-i truncate" x-text="decodeText(originBoard)"></span>
              </span>
            </template>
          </div>
        </template>
        <template x-if="!isCreatorContext() && originSource === 'folder'">
          <div class="flex items-center gap-1.5 truncate">
            <span class="pd-sep">/</span>
            <a href="/campaigns" class="pae-muted hover:text-slate-900 dark:hover:text-white">Campaigns</a>
            <template x-if="originFolderId">
              <span class="flex items-center gap-1.5 truncate">
                <span class="pd-sep">/</span>
                <a :href="'/campaigns/' + encodeURIComponent(originFolderId)" class="pae-text hover:underline truncate" x-text="originFolderName || ('Campaign #' + originFolderId)"></a>
              </span>
            </template>
          </div>
        </template>
        <template x-if="!isCreatorContext() && originSource === 'domain'">
          <div class="flex items-center gap-1.5 truncate">
            <span class="pd-sep">/</span>
            <a href="/domains" class="pae-muted hover:text-slate-900 dark:hover:text-white">Domains</a>
            <template x-if="originDomain">
              <span class="flex items-center gap-1.5 truncate">
                <span class="pd-sep">/</span>
                <a :href="getDomainHrefFor(originDomain)" :target="hasDomainDossierFor(originDomain) ? null : '_blank'" :rel="hasDomainDossierFor(originDomain) ? null : 'noopener noreferrer'" class="font-mono pae-text hover:underline truncate" x-text="originDomain"></a>
              </span>
            </template>
          </div>
        </template>
        <template x-if="!isCreatorContext() && originSource === 'radar'">
          <div class="flex items-center gap-1.5 truncate">
            <span class="pd-sep">/</span>
            <a :href="sanitizeReturnUrl(originReturnUrl) || '/radar'" class="pd-i hover:underline font-medium truncate">Radar</a>
            <template x-if="originFolderId">
              <span class="flex items-center gap-1.5 truncate">
                <span class="pd-sep">/</span>
                <a :href="'/radar?folder_id=' + encodeURIComponent(originFolderId)" class="pae-text hover:underline truncate" x-text="originFolderName || ('Campaign #' + originFolderId)"></a>
              </span>
            </template>
          </div>
        </template>
        <template x-if="!isCreatorContext() && originSource === 'discover'">
          <div class="flex items-center gap-1.5 truncate">
            <span class="pd-sep">/</span>
            <a :href="sanitizeReturnUrl(originReturnUrl) || '/discover'" class="pd-i hover:underline font-medium truncate">Discovery</a>
            <template x-if="originFolderId">
              <span class="flex items-center gap-1.5 truncate">
                <span class="pd-sep">/</span>
                <a :href="'/campaigns/' + encodeURIComponent(originFolderId) + '/discover'" class="pae-text hover:underline truncate" x-text="originFolderName || ('Campaign #' + originFolderId)"></a>
              </span>
            </template>
          </div>
        </template>
        <template x-if="!isCreatorContext() && originSource !== 'folder' && originSource !== 'domain' && originSource !== 'radar' && originSource !== 'discover' && originKeyword">
          <div class="flex items-center gap-1.5 truncate">
            <span class="pd-sep">/</span>
            <a href="/keywords" class="pae-muted hover:text-slate-900 dark:hover:text-white">Keywords</a>
            <span class="pd-sep">/</span>
            <a :href="buildKeywordHref(originKeyword)" class="pae-text hover:underline font-medium truncate" x-text="decodeText(originKeyword)"></a>
          </div>
        </template>
        <span class="pd-sep shrink-0">/</span>
        <span class="pae-num pae-text font-semibold truncate max-w-[130px] xl:max-w-[180px]" :title="'#' + pinId">#<span x-text="pinId">${safePinId}</span></span>
      </nav>`;

  const customHeaderRightHtml = `
      <!-- Silent Refresh Pill -->
      <template x-if="isSilentRefreshing">
        <div class="pae-surface inline-flex h-9 items-center gap-1.5 px-3 rounded-xl text-[11px] text-slate-600 dark:text-slate-300 shadow-2xs">
          ${renderPdIcon('spin', 'w-3.5 h-3.5 animate-spin text-slate-500')}
          <span class="hidden sm:inline">Refreshing...</span>
        </div>
      </template>`;

  return `
<body x-cloak class="bg-slate-50 text-slate-900 dark:bg-slate-950 dark:text-slate-100 min-h-screen antialiased flex flex-col font-sans transition-colors duration-150" x-data="pinDetailApp('${safePinId}')">
  ${renderPinDetailsSvgSprite()}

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
        <div class="text-sm font-semibold pae-text">Loading Pin Dossier...</div>
        <div class="text-xs pae-muted pae-num">Resolving telemetry and historical snapshots</div>
      </div>
    </div>

    <!-- Error State -->
    <div x-show="!loading && (!dossier || !dossier.success)" class="flex-1 flex items-center justify-center p-8" x-cloak>
      <div class="pae-card max-w-md w-full p-8 text-center flex flex-col items-center gap-4 shadow-lg">
        <div class="pae-badge w-12 h-12 p-0 rounded-full justify-center">
          <span x-show="isDbBusy" class="inline-flex">${renderIcon('hourglass', 'w-5 h-5')}</span>
          <span x-show="!isDbBusy" class="inline-flex">${renderIcon('alert-circle', 'w-5 h-5')}</span>
        </div>
        <div>
          <h2 class="text-base font-semibold pae-text" x-text="isDbBusy ? 'Database Busy' : 'Pin Telemetry Unavailable'"></h2>
          <p class="text-xs pae-muted mt-1 leading-relaxed" x-text="errorMessage || (isDbBusy ? 'The database is temporarily busy. Please retry shortly.' : 'Pin #' + pinId + ' is offline, not yet synced, or unavailable in this workspace.')"></p>
        </div>
        <div class="flex items-center gap-3 pt-2">
          <button type="button" @click="loadDossier(true)" class="pae-btn-pri px-4 py-2 rounded-lg">
            <span x-text="isDbBusy ? 'Retry' : 'Refresh Pin'"></span>
          </button>
          <a href="/keywords" class="pae-btn px-4 py-2 rounded-lg">Return to Keywords</a>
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
                ${renderIcon('sparkles', 'w-3.5 h-3.5')}<span>Intelligence</span>
              </button>
              <button type="button" id="pin-tab-ledger" role="tab" aria-controls="pin-panel-ledger" :aria-selected="activeTab === 'ledger' ? 'true' : 'false'" :tabindex="activeTab === 'ledger' ? 0 : -1" @click="activeTab = 'ledger'" @keydown="onTabKeydown($event, 1)" class="pd-tab pd-f" :class="activeTab === 'ledger' ? 'pd-tab-on' : 'pd-tab-off'">
                ${renderIcon('history', 'w-3.5 h-3.5')}<span>Snapshot Log</span>
                <span class="pd-cnt" :class="activeTab === 'ledger' ? 'pd-pri' : 'pd-pill'" x-text="filteredDays().length"></span>
              </button>
              <button type="button" id="pin-tab-rankings" role="tab" aria-controls="pin-panel-rankings" :aria-selected="activeTab === 'rankings' ? 'true' : 'false'" :tabindex="activeTab === 'rankings' ? 0 : -1" @click="activeTab = 'rankings'" @keydown="onTabKeydown($event, 2)" class="pd-tab pd-f" :class="activeTab === 'rankings' ? 'pd-tab-on' : 'pd-tab-off'">
                ${renderIcon('search', 'w-3.5 h-3.5')}<span>SERP &amp; Trend Rankings</span>
                <span class="pd-cnt" :class="activeTab === 'rankings' ? 'pd-pri' : 'pd-pill'" x-text="dossier?.dual_serp?.ranking_keywords?.length || 0"></span>
              </button>
              <button type="button" id="pin-tab-related" role="tab" aria-controls="pin-panel-related" :aria-selected="activeTab === 'related' ? 'true' : 'false'" :tabindex="activeTab === 'related' ? 0 : -1" @click="activeTab = 'related'" @keydown="onTabKeydown($event, 3)" class="pd-tab pd-f" :class="activeTab === 'related' ? 'pd-tab-on' : 'pd-tab-off'">
                ${renderIcon('git-branch', 'w-3.5 h-3.5')}<span>Related Pins</span>
                <span class="pd-cnt" :class="activeTab === 'related' ? 'pd-pri' : 'pd-pill'" x-text="dossier?.related_pins?.total_related_pins || 0"></span>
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
