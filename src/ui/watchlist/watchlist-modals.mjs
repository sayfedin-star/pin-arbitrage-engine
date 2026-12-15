/**
 * Watchlist Studio Modals Partial (`src/ui/watchlist/watchlist-modals.mjs`)
 *
 * Add Creator, Add Domain, Edit #Tags / Notes, Bulk Add #Tag,
 * Assign Pin to Campaign, and unified Quick Peek 50 Visual Feed Modal.
 */

import { renderCreatorVisualFeedModal } from '../shared/creator-visual-feed-modal.mjs';
import { renderSvgIcon } from '../shared/svg-icons.mjs';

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

export function renderWatchlistModalsHtml() {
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
