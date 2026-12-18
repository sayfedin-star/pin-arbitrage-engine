/**
 * src/ui/watchlist/index.mjs
 *
 * V6 Calm Slate High-Density 3-Tab Workspace Watchlist Studio (`/watchlist`).
 * Strictly 3 entity tabs (`Creators`, `Domains`, `Pins`), explicit dark/light canvas,
 * zero-DDL `#tags`, watched-domain bridge, and `< 120 KiB` 35-campaign SSR budget.
 */

import { renderAppSidebar } from '../app-sidebar.mjs';
import { renderSharedDocumentHead, compactHtmlFragment } from '../shared-head.mjs';
import { renderPageBootstrapScript, renderClientJsScriptTag } from '../client-assets.mjs';
import { renderSvgIcon } from '../shared/svg-icons.mjs';
import { renderCreatorVisualFeedModal } from '../shared/creator-visual-feed-modal.mjs';
import { renderWatchlistCreatorsTabHtml } from './watchlist-creators-tab.mjs';
import { renderWatchlistDomainsTabHtml, renderWatchlistPinsTabHtml } from './watchlist-domains-pins-tabs.mjs';

function renderWatchlistModalShell(condExpr, closeExpr, titleId, titleText, subtitleHtml, bodyHtml) {
  const closeIcon = renderSvgIcon('x', { className: 'w-4 h-4' });
  const closeBtn = 'pae-icon-btn p-1.5 rounded-lg border-transparent bg-transparent text-slate-400';
  return `<template x-if="${condExpr}">
      <div class="pae-backdrop z-50 flex items-center justify-center p-4" @click.self="${closeExpr}" @keydown.escape.window="${closeExpr}">
        <div role="dialog" aria-modal="true" aria-labelledby="${titleId}" class="pae-card w-full max-w-md p-5 shadow-2xl space-y-4">
          <div class="flex items-center justify-between gap-2">
            <div class="min-w-0">
              <h3 id="${titleId}" class="text-base font-bold pae-text">${titleText}</h3>${subtitleHtml}
            </div>
            <button type="button" @click="${closeExpr}" class="${closeBtn}" aria-label="Close ${titleText} dialog">${closeIcon}</button>
          </div>
          ${bodyHtml}
        </div>
      </div>
    </template>`;
}

function renderWatchlistModalsHtml() {
  const field = 'pae-input w-full px-3 py-2 bg-slate-50 dark:bg-slate-950';
  const lbl = 'block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1';

  const addCreatorForm = `<form @submit.prevent="submitAddCreator()" class="space-y-3.5">
            <div><label for="wl-creator-input" class="${lbl}">Pinterest Handle or Profile URL</label><input id="wl-creator-input" type="text" required x-model="newCreatorInput" placeholder="@makeourrecipe or https://pinterest.com/makeourrecipe/" class="${field}" /></div>
            <div><label for="wl-creator-mode" class="${lbl}">Tracking Mode</label><select id="wl-creator-mode" x-model="newCreatorMode" class="${field}"><option value="metrics_only">Metrics Only (M) — Instant Zero-Cookie Pulse</option><option value="full_sweep">Full Sweep (F) — Scheduled Board &amp; Pin Catalog</option></select></div>
            <div><label for="wl-creator-notes" class="${lbl}">#Tags &amp; Notes (Optional)</label><input id="wl-creator-notes" type="text" x-model="newCreatorNotes" placeholder="#recipes #seasonal Competitor niche notes..." class="${field}" /></div>
            <div class="flex justify-end gap-2 pt-2"><button type="button" @click="showAddCreatorModal = false" class="pae-btn px-3.5 py-2 font-semibold">Cancel</button><button type="submit" :disabled="isSubmittingCreator" class="pae-btn-pri px-4 py-2 disabled:opacity-50" x-text="isSubmittingCreator ? 'Verifying...' : 'Add Creator'"></button></div>
          </form>`;

  const addDomainForm = `<form @submit.prevent="submitAddDomain()" class="space-y-3.5">
            <div><label for="wl-domain-input" class="${lbl}">Domain Name or URL</label><input id="wl-domain-input" type="text" required x-model="newDomainInput" placeholder="example.com" class="${field} font-mono" /></div>
            <div><label for="wl-domain-notes" class="${lbl}">Notes (Optional)</label><input id="wl-domain-notes" type="text" x-model="newDomainNotes" placeholder="Competitor blog or store..." class="${field}" /></div>
            <div class="flex justify-end gap-2 pt-2"><button type="button" @click="showAddDomainModal = false" class="pae-btn px-3.5 py-2 font-semibold">Cancel</button><button type="submit" :disabled="isSubmittingDomain" class="pae-btn-pri px-4 py-2 disabled:opacity-50" x-text="isSubmittingDomain ? 'Adding...' : 'Add Domain'"></button></div>
          </form>`;

  const editNotesForm = `<form @submit.prevent="submitEditNotes()" class="space-y-3.5">
            <div><label for="wl-edit-notes" class="${lbl}">#Tags &amp; Notes</label><textarea id="wl-edit-notes" rows="3" x-model="editNotesDraft" placeholder="Use #hashtags (e.g. #food #keto) to organize creators..." class="${field}"></textarea></div>
            <div class="flex justify-end gap-2 pt-2"><button type="button" @click="closeEditNotesModal()" class="pae-btn px-3.5 py-2 font-semibold">Cancel</button><button type="submit" :disabled="isSavingNotes" class="pae-btn-pri px-4 py-2 disabled:opacity-50" x-text="isSavingNotes ? 'Saving...' : 'Save Notes'"></button></div>
          </form>`;

  const bulkTagForm = `<form @submit.prevent="submitBulkAddTag()" class="space-y-3.5">
            <div><label for="wl-bulk-tag" class="${lbl}">Tag Name</label><input id="wl-bulk-tag" type="text" required x-model="bulkTagInput" placeholder="#recipes or seasonal" class="${field} font-mono" /></div>
            <div class="flex justify-end gap-2 pt-2"><button type="button" @click="showBulkTagModal = false" class="pae-btn px-3.5 py-2 font-semibold">Cancel</button><button type="submit" :disabled="isBulkBusy" class="pae-btn-pri px-4 py-2 disabled:opacity-50" x-text="isBulkBusy ? 'Applying...' : 'Apply #Tag'"></button></div>
          </form>`;

  const pinCampaignBody = `<template x-if="pinCampaignFoldersLoading"><div class="py-6 text-center text-xs pae-muted">Loading workspace campaigns...</div></template>
          <template x-if="!pinCampaignFoldersLoading && workspaceFolders.length === 0">
            <div class="py-6 text-center text-xs pae-muted border border-dashed pae-border rounded-xl">No campaigns in this workspace yet. Create one in <a href="/campaigns" class="pae-text font-semibold underline">Campaigns</a>.</div>
          </template>
          <template x-if="!pinCampaignFoldersLoading && workspaceFolders.length > 0">
            <div class="space-y-1.5 max-h-64 overflow-y-auto">
              <template x-for="f in workspaceFolders" :key="f.id">
                <div class="flex items-center justify-between gap-2 px-3 py-2 rounded-xl border transition" :class="isSavedPinInFolder(pinCampaignTarget, f.id) ? 'border-slate-400 dark:border-slate-600 bg-slate-100 dark:bg-slate-800' : 'border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950'">
                  <div class="flex items-center gap-2 min-w-0">
                    <span class="w-2 h-2 rounded-full shrink-0" :style="'background-color:' + safeColor(f.color, '#64748b')"></span>
                    <a :href="'/campaigns/' + f.id" class="text-xs font-semibold pae-text hover:underline truncate" x-text="decodeTitle(f.name) || ('Campaign #' + f.id)"></a>
                  </div>
                  <div class="shrink-0">
                    <template x-if="isSavedPinInFolder(pinCampaignTarget, f.id)"><button type="button" @click="removeSavedPinFromFolder(pinCampaignTarget, f)" :disabled="pinCampaignBusy" class="pae-btn px-2.5 py-1 rounded-lg text-[11px] font-semibold disabled:opacity-40">Remove</button></template>
                    <template x-if="!isSavedPinInFolder(pinCampaignTarget, f.id)"><button type="button" @click="assignSavedPinToFolder(pinCampaignTarget, f)" :disabled="pinCampaignBusy" class="pae-btn-pri px-2.5 py-1 rounded-lg text-[11px] disabled:opacity-40">+ Add</button></template>
                  </div>
                </div>
              </template>
            </div>
          </template>`;

  return [
    renderWatchlistModalShell('showAddCreatorModal', 'showAddCreatorModal = false', 'wl-add-creator-title', 'Add Creator to Watchlist', '', addCreatorForm),
    renderWatchlistModalShell('showAddDomainModal', 'showAddDomainModal = false', 'wl-add-domain-title', 'Add Domain to Watchlist', '', addDomainForm),
    renderWatchlistModalShell('showEditNotesModal', 'closeEditNotesModal()', 'wl-edit-notes-title', 'Edit #Tags / Notes', '<p class="text-[11px] font-mono pae-muted truncate" x-text="editNotesTarget ? (editNotesTarget.entity_type === \'creator\' ? (\'@\' + editNotesTarget.entity_key) : editNotesTarget.entity_key) : \'\'"></p>', editNotesForm),
    renderWatchlistModalShell('showBulkTagModal', 'showBulkTagModal = false', 'wl-bulk-tag-title', 'Add #Tag to Selected Creators', '<p class="text-[11px] pae-muted" x-text="selectedCreatorIds.length + \' creator(s) selected\'"></p>', bulkTagForm),
    renderWatchlistModalShell('showPinCampaignModal', 'closePinCampaignModal()', 'wl-pin-campaign-title', 'Assign Pin to Campaign', '<p class="text-[11px] pae-muted truncate" x-text="pinCampaignTarget ? (decodeTitle(pinCampaignTarget.pin_title) || (\'Pin #\' + pinCampaignTarget.entity_key)) : \'\'"></p>', pinCampaignBody),
    renderCreatorVisualFeedModal()
  ].join('\n');
}

const TAB_ALIAS_MAP = {
  creator: 'creator',
  creators: 'creator',
  domain: 'domain',
  domains: 'domain',
  pin: 'pin',
  pins: 'pin'
};

function renderWatchlistTabBtn(tabKey, svgName, label) {
  return `<button type="button" role="tab" :aria-selected="activeTab === '${tabKey}' ? 'true' : 'false'" @click="setActiveTab('${tabKey}')"
    class="px-3.5 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer flex items-center gap-1.5"
    :class="activeTab === '${tabKey}' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shadow-2xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">
    ${renderSvgIcon(svgName, { className: 'w-3.5 h-3.5' })}
    <span>${label}</span>
    <span class="pae-num text-[11px] opacity-80" x-text="'(' + (counts.${tabKey} || 0) + ')'">(0)</span>
  </button>`;
}

export function getWatchlistPageHtml(initialTab = 'creator') {
  const normalized = String(initialTab || '').trim().toLowerCase();
  const safeTab = TAB_ALIAS_MAP[normalized] || 'creator';
  const userPlusSvg = renderSvgIcon('user-plus', { className: 'w-3.5 h-3.5' });
  const globeSvg = renderSvgIcon('globe', { className: 'w-3.5 h-3.5' });

  return `<!DOCTYPE html>
<html lang="en">
<head>
${renderSharedDocumentHead({
  title: 'Watchlist — Pin Arbitrage Engine',
  referrerPolicy: 'no-referrer'
})}
</head>
<body class="bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-sans antialiased min-h-screen transition-colors duration-150" x-data="watchlistApp()" x-cloak>

${renderAppSidebar({
  activeNav: 'watchlist',
  refreshHandler: 'loadWatchlist(true)',
  refreshLoadingExpr: 'isLoading'
})}

  <main id="main-content" class="transition-all duration-300 ease-in-out md:ml-64 lg:ml-72 min-h-[calc(100vh-56px)]" :class="isSidebarCollapsed ? 'md:!ml-20' : 'md:ml-64 lg:ml-72'">

    <div class="max-w-[1440px] mx-auto px-4 sm:px-6 lg:px-8 py-6 space-y-5">

      <!-- Header & Primary Actions -->
      <div class="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
        <div>
          <h1 class="text-2xl font-bold tracking-tight pae-text">Workspace Watchlist</h1>
          <p class="text-sm pae-muted mt-1">
            Monitor workspace-isolated Creators, Domains, and Pins with instant zero-cookie metrics, domain bridging, and bulk actions.
          </p>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <button type="button" @click="showAddCreatorModal = true" class="pae-btn-pri px-3.5 py-2 shadow-xs">
            ${userPlusSvg}
            <span>+ Add Creator</span>
          </button>
          <button type="button" @click="showAddDomainModal = true" class="pae-btn px-3.5 py-2 font-semibold shadow-2xs">
            ${globeSvg}
            <span>+ Add Domain</span>
          </button>
        </div>
      </div>

      <!-- 3-Tab Entity Selector -->
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div class="inline-flex p-1 rounded-xl bg-white dark:bg-slate-900 border pae-border shadow-2xs" role="tablist" aria-label="Watchlist Categories">
          ${renderWatchlistTabBtn('creator', 'users', 'Creators')}
          ${renderWatchlistTabBtn('domain', 'globe', 'Domains')}
          ${renderWatchlistTabBtn('pin', 'bookmark', 'Pins')}
        </div>
      </div>

      <!-- Error Banner -->
      <template x-if="errorMessage">
        <div role="alert" class="px-4 py-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 border-l-4 border-l-slate-900 dark:border-l-slate-100 text-xs text-slate-800 dark:text-slate-200" x-text="errorMessage"></div>
      </template>

${compactHtmlFragment(renderWatchlistCreatorsTabHtml())}
${compactHtmlFragment(renderWatchlistDomainsTabHtml())}
${compactHtmlFragment(renderWatchlistPinsTabHtml())}

    </div>

${compactHtmlFragment(renderWatchlistModalsHtml())}
  </main>

${renderPageBootstrapScript({ initialTab: safeTab })}
${renderClientJsScriptTag('watchlist')}
</body>
</html>`;
}
