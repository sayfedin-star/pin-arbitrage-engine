/**
 * src/ui/watchlist/watchlist-modals.mjs
 *
 * Calm Slate Monochrome modals for `/watchlist`:
 * - Add Creator (`Metrics Only` vs `Full Sweep`)
 * - Add Domain
 * - Assign Saved Pin to Campaign
 */

import { renderCreatorVisualFeedModal } from '../shared/creator-visual-feed-modal.mjs';

export function getWatchlistModalsHtml() {
  return `
    <!-- Modal: + Add Creator -->
    <template x-if="showAddCreatorModal">
      <div class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/60 backdrop-blur-xs" @click.self="showAddCreatorModal = false" @keydown.escape.window="showAddCreatorModal = false">
        <div role="dialog" aria-modal="true" aria-labelledby="wl-add-creator-title" class="w-full max-w-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 shadow-2xl space-y-4">
          <div class="flex items-center justify-between">
            <h3 id="wl-add-creator-title" class="text-base font-bold text-slate-900 dark:text-slate-100">Add Creator to Watchlist</h3>
            <button type="button" @click="showAddCreatorModal = false" class="p-1.5 rounded-lg text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500" aria-label="Close Add Creator dialog">
              <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>
            </button>
          </div>
          <form @submit.prevent="submitAddCreator()" class="space-y-3.5">
            <div>
              <label for="wl-creator-input" class="block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1">Pinterest Handle or Profile URL</label>
              <input id="wl-creator-input" type="text" required x-model="newCreatorInput" placeholder="@makeourrecipe or https://pinterest.com/makeourrecipe/" class="w-full px-3 py-2 text-xs rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-500" />
            </div>
            <div>
              <label for="wl-creator-mode" class="block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1">Sweep Mode</label>
              <select id="wl-creator-mode" x-model="newCreatorMode" class="w-full px-3 py-2 text-xs rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-500">
                <option value="metrics_only">Metrics Only (Daily Audience &amp; Impressions)</option>
                <option value="full_sweep">Full Sweep (Scheduled Board &amp; Pin Catalog Crawl)</option>
              </select>
            </div>
            <div>
              <label for="wl-creator-notes" class="block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1">Notes (Optional)</label>
              <input id="wl-creator-notes" type="text" x-model="newCreatorNotes" placeholder="Competitor niche notes..." class="w-full px-3 py-2 text-xs rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-500" />
            </div>
            <div class="flex justify-end gap-2 pt-2">
              <button type="button" @click="showAddCreatorModal = false" class="px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-300 cursor-pointer">Cancel</button>
              <button type="submit" :disabled="isSubmittingCreator" class="px-4 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold cursor-pointer disabled:opacity-50" x-text="isSubmittingCreator ? 'Adding...' : 'Add Creator'"></button>
            </div>
          </form>
        </div>
      </div>
    </template>

    <!-- Modal: + Add Domain -->
    <template x-if="showAddDomainModal">
      <div class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/60 backdrop-blur-xs" @click.self="showAddDomainModal = false" @keydown.escape.window="showAddDomainModal = false">
        <div role="dialog" aria-modal="true" aria-labelledby="wl-add-domain-title" class="w-full max-w-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 shadow-2xl space-y-4">
          <div class="flex items-center justify-between">
            <h3 id="wl-add-domain-title" class="text-base font-bold text-slate-900 dark:text-slate-100">Add Domain to Watchlist</h3>
            <button type="button" @click="showAddDomainModal = false" class="p-1.5 rounded-lg text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500" aria-label="Close Add Domain dialog">
              <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>
            </button>
          </div>
          <form @submit.prevent="submitAddDomain()" class="space-y-3.5">
            <div>
              <label for="wl-domain-input" class="block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1">Domain Name or URL</label>
              <input id="wl-domain-input" type="text" required x-model="newDomainInput" placeholder="example.com" class="w-full px-3 py-2 text-xs font-mono rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-500" />
            </div>
            <div>
              <label for="wl-domain-notes" class="block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1">Notes (Optional)</label>
              <input id="wl-domain-notes" type="text" x-model="newDomainNotes" placeholder="Competitor blog or store..." class="w-full px-3 py-2 text-xs rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-500" />
            </div>
            <div class="flex justify-end gap-2 pt-2">
              <button type="button" @click="showAddDomainModal = false" class="px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-300 cursor-pointer">Cancel</button>
              <button type="submit" :disabled="isSubmittingDomain" class="px-4 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold cursor-pointer disabled:opacity-50" x-text="isSubmittingDomain ? 'Adding...' : 'Add Domain'"></button>
            </div>
          </form>
        </div>
      </div>
    </template>

    <!-- Modal: Assign Saved Pin to Campaign -->
    <template x-if="showPinCampaignModal">
      <div class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/60 backdrop-blur-xs" @click.self="closePinCampaignModal()" @keydown.escape.window="closePinCampaignModal()">
        <div role="dialog" aria-modal="true" aria-labelledby="wl-pin-campaign-title" class="w-full max-w-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 shadow-2xl space-y-4">
          <div class="flex items-center justify-between gap-2">
            <div class="min-w-0">
              <h3 id="wl-pin-campaign-title" class="text-base font-bold text-slate-900 dark:text-slate-100">Assign Pin to Campaign</h3>
              <p class="text-[11px] text-slate-500 dark:text-slate-400 truncate" x-text="pinCampaignTarget ? (decodeTitle(pinCampaignTarget.pin_title) || ('Pin #' + pinCampaignTarget.entity_key)) : ''"></p>
            </div>
            <button type="button" @click="closePinCampaignModal()" class="p-1.5 rounded-lg text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500" aria-label="Close campaign picker">
              <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>
            </button>
          </div>
          <template x-if="pinCampaignFoldersLoading">
            <div class="py-6 text-center text-xs text-slate-500 dark:text-slate-400">Loading workspace campaigns...</div>
          </template>
          <template x-if="!pinCampaignFoldersLoading && workspaceFolders.length === 0">
            <div class="py-6 text-center text-xs text-slate-500 dark:text-slate-400 border border-dashed border-slate-200 dark:border-slate-700 rounded-xl">
              No campaigns in this workspace yet. Create one in <a href="/campaigns" class="text-slate-900 dark:text-slate-100 font-semibold underline">Campaigns</a>.
            </div>
          </template>
          <template x-if="!pinCampaignFoldersLoading && workspaceFolders.length > 0">
            <div class="space-y-1.5 max-h-64 overflow-y-auto">
              <template x-for="f in workspaceFolders" :key="f.id">
                <div class="flex items-center justify-between gap-2 px-3 py-2 rounded-xl border transition"
                     :class="isSavedPinInFolder(pinCampaignTarget, f.id)
                       ? 'border-slate-400 dark:border-slate-600 bg-slate-100 dark:bg-slate-800'
                       : 'border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950'">
                  <div class="flex items-center gap-2 min-w-0">
                    <span class="w-2 h-2 rounded-full shrink-0" :style="'background-color:' + safeColor(f.color, '#64748b')"></span>
                    <a :href="'/campaigns/' + f.id" class="text-xs font-semibold text-slate-900 dark:text-slate-100 hover:underline truncate" x-text="decodeTitle(f.name) || ('Campaign #' + f.id)"></a>
                  </div>
                  <div class="shrink-0">
                    <template x-if="isSavedPinInFolder(pinCampaignTarget, f.id)">
                      <button type="button"
                              @click="removeSavedPinFromFolder(pinCampaignTarget, f)"
                              :disabled="pinCampaignBusy"
                              class="px-2.5 py-1 rounded-lg text-[11px] font-semibold text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-700 border border-slate-300 dark:border-slate-700 transition cursor-pointer disabled:opacity-40">
                        Remove
                      </button>
                    </template>
                    <template x-if="!isSavedPinInFolder(pinCampaignTarget, f.id)">
                      <button type="button"
                              @click="assignSavedPinToFolder(pinCampaignTarget, f)"
                              :disabled="pinCampaignBusy"
                              class="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white transition cursor-pointer disabled:opacity-40">
                        + Add
                      </button>
                    </template>
                  </div>
                </div>
              </template>
            </div>
          </template>
        </div>
      </div>
    </template>
${renderCreatorVisualFeedModal()}`;
}
