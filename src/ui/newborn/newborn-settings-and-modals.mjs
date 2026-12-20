/**
 * src/ui/newborn/newborn-settings-and-modals.mjs
 *
 * Clean Calm Slate Discovery Studio Modals (Zero inline settings drawer):
 * 1. Pin Preview Dossier Slide-Over
 * 2. Run Details Modal
 * 3. Track Daily / Promote Modal (`POST /api/newborn/promote`)
 * 4. Add Basket to Campaign Modal
 * 5. Quick Create Campaign Modal
 */

import { renderCreatorVisualFeedModal } from '../shared/creator-visual-feed-modal.mjs';
import { renderIcon } from '../shared/pae-icon.mjs';

function renderRibbonMetricCell(label, valueExpr, extraClass = 'pae-text', dynamicClass = '') {
  return `<div class="p-2.5">
    <div class="text-[10px] font-sans uppercase pae-muted">${label}</div>
    <div class="text-sm font-bold ${extraClass} mt-0.5"${dynamicClass ? ` :class="${dynamicClass}"` : ''} x-text="${valueExpr}"></div>
  </div>`;
}

export function getNewbornSettingsAndModalsHtml() {
  const modeTab = (mode, label, clickExtra = '') =>
    `<button type="button" @click="setBasketCampaignMode('${mode}')${clickExtra}" class="flex-1 py-1.5 rounded-lg font-semibold transition cursor-pointer" :class="basketCampaignForm.mode === '${mode}' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400'">${label}</button>`;

  return `
    <!-- 1. Pin Preview Slide-Over -->
    <template x-if="dossierOpen">
      <div class="fixed inset-0 z-[65] flex justify-end" role="dialog" aria-modal="true" aria-labelledby="newborn-dossier-title">
        <div class="pae-backdrop" @click="dossierOpen = false"></div>
        <aside class="pae-surface relative z-10 w-full max-w-xl border-0 border-l pae-border h-full flex flex-col shadow-2xl">
          <div class="px-5 py-4 border-b pae-border flex items-center justify-between gap-3">
            <h2 id="newborn-dossier-title" class="text-sm font-semibold pae-text truncate" x-text="decodeText(dossierData?.creative?.title || 'Pin Preview')"></h2>
            <div class="flex items-center gap-2 shrink-0">
              <template x-if="dossierData?.pin_id">
                <a :href="buildPinDetailsHref(dossierData.pin_id)" class="pae-btn-pri gap-1 px-2.5 py-1 rounded-lg text-[11px]">
                  ${renderIcon('external-link', 'w-3 h-3')}
                  <span>Full Dossier</span>
                </a>
              </template>
              <button type="button" @click="dossierOpen = false" aria-label="Close pin preview" class="pae-icon-btn border-0 bg-transparent p-1.5 rounded-lg">
                ${renderIcon('x', 'w-4 h-4')}
              </button>
            </div>
          </div>
          <div class="flex-1 overflow-y-auto p-5 space-y-4">
            <template x-if="isLoadingDossier">
              <div class="py-12 text-center text-xs pae-muted">Loading pin details...</div>
            </template>
            <template x-if="!isLoadingDossier && dossierData?.creative">
              <div class="space-y-4">
                <template x-if="dossierData.creative.image_url">
                  <img :src="safeUrl(dossierData.creative.image_url)" :alt="decodeText(dossierData.creative.title || 'Pin image')" width="480" height="360" loading="lazy"
                       onerror="window.handlePinImgError && window.handlePinImgError(this)" class="w-full max-h-72 object-cover rounded-xl bg-slate-100 dark:bg-slate-800" />
                </template>
                <div class="pae-panel overflow-hidden">
                  <div class="grid grid-cols-2 sm:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-slate-200 dark:divide-slate-800 text-center pae-num">
                    ${renderRibbonMetricCell('Pin Age', 'formatRootAge(computePinAgeDays(dossierData.creative.created_at_pinterest))')}
                    ${renderRibbonMetricCell('Saves', 'formatNullableCount(dossierData.creative.save_count)')}
                    ${renderRibbonMetricCell('Re-pins', 'formatNullableCount(dossierData.creative.repin_count)')}
                    ${renderRibbonMetricCell('24h Vel', 'formatVelocity(dossierData.creative.daily_repin_velocity ?? dossierData.creative.daily_save_velocity)', '', "Number(dossierData.creative.daily_repin_velocity ?? dossierData.creative.daily_save_velocity) > 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-700 dark:text-slate-300'")}
                  </div>
                </div>
                <div class="pae-panel p-3.5 space-y-2 text-xs">
                  <div class="flex justify-between gap-2"><span class="pae-muted">Created (UTC)</span><span class="pae-num pae-text" x-text="formatShortTimestamp(dossierData.creative.created_at_pinterest)"></span></div>
                  <div class="flex justify-between gap-2"><span class="pae-muted">Destination</span><span class="font-mono pae-text truncate max-w-[240px]" :title="dossierData?.domain_summary?.is_linkless ? 'Uploaded by user' : (dossierData?.domain_summary?.display_label || dossierData?.domain_summary?.clean_domain || '')" x-text="dossierData?.domain_summary?.is_linkless ? 'Uploaded by user' : (dossierData?.domain_summary?.display_label || dossierData?.domain_summary?.clean_domain || '—')"></span></div>
                  <div class="flex justify-between gap-2"><span class="pae-muted">Creation Method</span><span class="pae-text" x-text="formatPinCreationMethod(dossierData?.creative)"></span></div>
                  <div class="pt-2 border-t pae-border flex items-center justify-between gap-2">
                    <div class="pae-num text-slate-700 dark:text-slate-300"
                         x-text="dossierData?.creator_summary?.total_audience != null ? ('@' + (dossierData?.creator_summary?.username || 'creator') + ' · Audience: ' + formatReach(dossierData.creator_summary.total_audience)) : 'Account reach not pulled'"></div>
                    <button type="button" @click="pullAccountReach([dossierData.pin_id], true)" :disabled="Boolean(pullingAccountPins[dossierData.pin_id])"
                            class="pae-btn px-2.5 py-1.5 rounded-lg text-[11px] font-semibold shrink-0"
                            x-text="pullingAccountPins[dossierData.pin_id] ? 'Pulling...' : 'Pull Reach'"></button>
                  </div>
                </div>
                <div class="flex flex-wrap items-center gap-2 pt-2">
                  <a :href="buildPinDetailsHref(dossierData.pin_id)" class="pae-btn-pri px-3.5 py-2">
                    ${renderIcon('external-link', 'w-3.5 h-3.5')}
                    <span>Full Dossier</span>
                  </a>
                  <a :href="'https://www.pinterest.com/pin/' + encodeURIComponent(dossierData.pin_id) + '/'" target="_blank" rel="noopener noreferrer" class="pae-btn px-3.5 py-2 bg-transparent font-semibold">View on Pinterest</a>
                  <button type="button" @click="dossierOpen = false; scrollRelatedPins([dossierData.pin_id])" class="pae-btn px-3.5 py-2 bg-slate-50 dark:bg-slate-800 font-semibold">Scroll Related</button>
                  <button type="button" @click="dossierOpen = false; openPromoteModal([dossierData.pin_id])" class="pae-btn px-3.5 py-2 font-semibold">Track Daily</button>
                </div>
              </div>
            </template>
          </div>
        </aside>
      </div>
    </template>

    <!-- 2. Run Details Modal -->
    <template x-if="runDetailsModalOpen">
      <div class="fixed inset-0 z-[70] flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-labelledby="run-details-modal-title">
        <div class="pae-backdrop" @click="runDetailsModalOpen = false"></div>
        <div class="pae-card relative z-10 w-full max-w-lg shadow-2xl p-5 space-y-4">
          <div class="flex items-center justify-between gap-2 border-b pae-border pb-3">
            <h2 id="run-details-modal-title" class="text-sm font-semibold pae-text font-mono"
                x-text="runDetailsData ? ('Hunt #' + runDetailsData.id + ' Details') : 'Hunt Details'"></h2>
            <button type="button" @click="runDetailsModalOpen = false" aria-label="Close run details" class="p-1 rounded-lg text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer">
              ${renderIcon('x', 'w-4 h-4')}
            </button>
          </div>
          <template x-if="isLoadingRunDetails"><div class="py-8 text-center text-xs pae-muted">Loading hunt telemetry...</div></template>
          <template x-if="!isLoadingRunDetails && runDetailsData">
            <div class="space-y-3 text-xs">
              <div class="pae-panel overflow-hidden">
                <div class="grid grid-cols-3 divide-x divide-slate-200 dark:divide-slate-800 pae-num text-center">
                  ${renderRibbonMetricCell('Scrolled', 'formatNullableCount(getRunFunnel(runDetailsData).scrolled)')}
                  ${renderRibbonMetricCell('Matched', 'formatNullableCount(getRunFunnel(runDetailsData).matchedRepins)')}
                  ${renderRibbonMetricCell('Qualified', 'formatNullableCount(getRunFunnel(runDetailsData).verifiedWinners)')}
                </div>
              </div>
              <div class="pae-panel p-3 space-y-1.5">
                <div class="flex justify-between gap-2"><span class="pae-muted">Status</span><span class="font-mono font-semibold pae-text" x-text="getRunStatusLabel(runDetailsData.status)"></span></div>
                <div class="flex justify-between gap-2"><span class="pae-muted">Execution Mode</span><span class="font-mono pae-text" x-text="runDetailsData.execution_mode || '—'"></span></div>
                <div class="flex justify-between gap-2"><span class="pae-muted">Started</span><span class="pae-num pae-text" x-text="formatShortTimestamp(runDetailsData.started_at)"></span></div>
                <div class="flex justify-between gap-2"><span class="pae-muted">Seeds</span><span class="pae-text truncate max-w-[260px]" :title="decodeText(formatRunSeedLabel(runDetailsData) || '')" x-text="decodeText(formatRunSeedLabel(runDetailsData) || '—')"></span></div>
              </div>
              <div class="flex items-center justify-between pt-1">
                <a href="/settings" class="text-[11px] font-semibold text-slate-600 dark:text-slate-300 hover:underline">Manage Global Rules in Settings</a>
                <button type="button" @click="runDetailsModalOpen = false; selectPastRun(runDetailsData)" class="pae-btn-pri px-3.5 py-1.5 rounded-lg">Open Results</button>
              </div>
            </div>
          </template>
        </div>
      </div>
    </template>

    <!-- 3. Track Daily / Promote Modal -->
    <template x-if="promoteModalOpen">
      <div class="fixed inset-0 z-[75] flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-labelledby="newborn-promote-modal-title">
        <div class="pae-backdrop" @click="promoteModalOpen = false"></div>
        <div class="pae-card relative z-10 w-full max-w-md shadow-2xl p-5 space-y-4">
          <div class="flex items-center justify-between gap-2">
            <h2 id="newborn-promote-modal-title" class="text-sm font-semibold pae-text">
              Track Daily <span class="pae-num pae-muted" x-text="'(' + promotePinIds.length + ')'"></span>
            </h2>
            <button type="button" @click="promoteModalOpen = false" aria-label="Close Track Daily dialog" class="p-1 rounded-lg text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer">
              ${renderIcon('x', 'w-4 h-4')}
            </button>
          </div>
          <div class="space-y-3 text-xs">
            <label class="pae-panel flex items-start gap-2.5 p-3 cursor-pointer">
              <input type="checkbox" x-model="promoteForm.promoteToDailySsot" class="mt-0.5 rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-500" />
              <div>
                <div class="font-semibold pae-text">Enroll in Daily Velocity Tracking</div>
                <div class="text-[11px] pae-muted">Enrolls selected pins into daily metric refreshes.</div>
              </div>
            </label>
            <label class="pae-panel flex items-start gap-2.5 p-3 cursor-pointer">
              <input type="checkbox" x-model="promoteForm.promoteKeyword" @change="onPromoteKeywordToggle()" class="mt-0.5 rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-500" />
              <div>
                <div class="font-semibold pae-text">Track Top Annotation as Keyword</div>
                <div class="text-[11px] pae-muted">Adds the primary pin annotation to tracked keywords.</div>
              </div>
            </label>
            <label class="block space-y-1">
              <span class="font-semibold text-slate-700 dark:text-slate-200" x-text="promoteForm.promoteKeyword ? 'Campaign Folder (Required for Keyword)' : 'Campaign Folder (Optional)'"></span>
              <select x-model="promoteForm.folderId" @change="handleCampaignDropdownChange('promote', $event.target.value)" class="pae-input w-full px-3 py-2">
                <template x-if="!promoteForm.promoteKeyword"><option value="">Pin-only (no campaign)</option></template>
                <template x-if="promoteForm.promoteKeyword"><option value="" disabled>Select a campaign...</option></template>
                <template x-for="f in foldersList" :key="f.id"><option :value="String(f.id)" x-text="decodeText(f.name)"></option></template>
                <option value="__create_new__">+ Create New Campaign...</option>
              </select>
            </label>
            <template x-if="promoteForm.folderId === '__create_new__'">
              <div class="space-y-2">
                <label class="block space-y-1">
                  <span class="font-semibold text-slate-700 dark:text-slate-200">New Campaign Name</span>
                  <input type="text" required x-model="promoteForm.newFolderName" @input="promoteCampaignConflict = null" placeholder="e.g. Seasonal Trends" class="pae-input w-full px-3 py-2" />
                </label>
                <template x-if="getPromoteDuplicateFolder()">
                  <div class="px-3 py-2 rounded-lg bg-amber-50 dark:bg-amber-950/60 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-300 text-xs flex items-center justify-between gap-2">
                    <span class="min-w-0 break-words" x-text="'Campaign &quot;' + decodeText(getPromoteDuplicateFolder().name || promoteForm.newFolderName.trim()) + '&quot; already exists.'"></span>
                    <template x-if="getPromoteDuplicateFolder().id">
                      <button type="button" @click="switchPromoteToExistingFolder(getPromoteDuplicateFolder())" class="px-2 py-1 rounded-md bg-white dark:bg-slate-900 border border-amber-300 dark:border-amber-800 text-amber-800 dark:text-amber-300 text-[11px] font-semibold shrink-0 cursor-pointer">Switch to Existing</button>
                    </template>
                  </div>
                </template>
              </div>
            </template>
          </div>
          <div class="flex items-center justify-end gap-2 pt-2 border-t pae-border">
            <button type="button" @click="promoteModalOpen = false" class="pae-btn px-3.5 py-2 bg-transparent font-semibold">Cancel</button>
            <button type="button" @click="submitPromotePins()" :disabled="isPromoting || !isPromoteFormValid()" class="pae-btn-pri px-4 py-2 disabled:opacity-60" x-text="isPromoting ? 'Enrolling...' : 'Start Tracking'"></button>
          </div>
        </div>
      </div>
    </template>

    <!-- 4. Create / Add Basket to Campaign Modal -->
    <template x-if="basketCampaignModalOpen">
      <div class="fixed inset-0 z-[75] flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-labelledby="basket-campaign-modal-title">
        <div class="pae-backdrop" @click="basketCampaignModalOpen = false"></div>
        <form @submit.prevent="submitBasketToCampaign()" class="pae-card relative z-10 w-full max-w-lg shadow-2xl p-5 space-y-4">
          <div class="flex items-center justify-between gap-2 border-b pae-border pb-3">
            <div>
              <h2 id="basket-campaign-modal-title" class="text-sm font-semibold pae-text" x-text="campaignModalFromBasket ? 'Add Basket to Campaign' : 'Add Keyword to Campaign'">Add Keywords to Campaign</h2>
              <p class="text-xs pae-muted">
                <span x-text="campaignModalKeywords.length + ' keyword' + (campaignModalKeywords.length === 1 ? '' : 's') + ' selected'"></span>
                <template x-if="!campaignModalFromBasket && campaignModalKeywords[0]">
                  <span class="font-mono text-slate-700 dark:text-slate-300" x-text="' · ' + decodeText(campaignModalKeywords[0])"></span>
                </template>
                <template x-if="campaignModalFromCluster">
                  <span class="pae-muted"> · Cluster already expanded (skipping duplicate 4-source expansion)</span>
                </template>
              </p>
            </div>
            <button type="button" @click="basketCampaignModalOpen = false" aria-label="Close campaign modal" class="p-1.5 rounded-lg text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer">
              ${renderIcon('x', 'w-4 h-4')}
            </button>
          </div>
          <div class="space-y-3 text-xs">
            <div class="inline-flex p-1 rounded-xl bg-slate-100 dark:bg-slate-950 border pae-border w-full">
              ${modeTab('existing', 'Existing Campaign')}
              ${modeTab('new', 'Create New')}
            </div>
            <template x-if="basketCampaignForm.mode === 'new'">
              <div class="space-y-2">
                <label class="block space-y-1">
                  <span class="font-semibold text-slate-700 dark:text-slate-200">Campaign Name</span>
                  <input type="text" required x-model="basketCampaignForm.newName" @input="basketCampaignConflict = null" placeholder="e.g. Seasonal Trends" class="pae-input w-full px-3 py-2" />
                </label>
                <template x-if="getBasketDuplicateFolder()">
                  <div class="px-3 py-2 rounded-lg bg-amber-50 dark:bg-amber-950/60 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-300 text-xs flex items-center justify-between gap-2">
                    <span class="min-w-0 break-words" x-text="'Campaign &quot;' + decodeText(getBasketDuplicateFolder().name || basketCampaignForm.newName.trim()) + '&quot; already exists.'"></span>
                    <template x-if="getBasketDuplicateFolder().id">
                      <button type="button" @click="switchBasketToExistingFolder(getBasketDuplicateFolder())" class="px-2 py-1 rounded-md bg-white dark:bg-slate-900 border border-amber-300 dark:border-amber-800 text-amber-800 dark:text-amber-300 text-[11px] font-semibold shrink-0 cursor-pointer">Switch to Existing</button>
                    </template>
                  </div>
                </template>
              </div>
            </template>
            <template x-if="basketCampaignForm.mode === 'existing'">
              <label class="block space-y-1">
                <span class="font-semibold text-slate-700 dark:text-slate-200">Select Campaign</span>
                <select x-model="basketCampaignForm.existingFolderId" @change="onBasketExistingFolderChange()" class="pae-input w-full px-3 py-2">
                  <option value="" disabled>Select a campaign...</option>
                  <template x-for="f in foldersList" :key="f.id"><option :value="String(f.id)" x-text="decodeText(f.name)"></option></template>
                </select>
              </label>
            </template>
            <label class="pae-panel flex items-center justify-between gap-2 p-2.5 cursor-pointer">
              <div class="flex items-center gap-2">
                <input type="checkbox" x-model="basketCampaignForm.extractNewbornPins" class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-500" />
                <div>
                  <span class="font-semibold pae-text block">Extract Newborn Pins</span>
                  <span class="text-[11px] pae-muted">Run multi-surface Newborn discovery on intake.</span>
                </div>
              </div>
              <span class="px-1.5 py-0.5 rounded text-[10px] font-mono bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300" x-text="basketCampaignForm.extractNewbornPins ? 'ON' : 'OFF'"></span>
            </label>
            <div class="pae-panel p-2.5 space-y-2" :class="basketCampaignForm.extractNewbornPins ? '' : 'opacity-60'">
              <span class="text-[10px] font-mono uppercase pae-muted block">Discovery Surfaces (Launchpad Defaults)</span>
              <div class="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
                <template x-for="sf in [{k:'search', l:'Search'}, {k:'idea_page', l:'Idea Page'}, {k:'boards', l:'Boards'}, {k:'home_feed', l:'Home Feed'}]" :key="sf.k">
                  <label class="inline-flex items-center gap-1.5 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                    <input type="checkbox" :checked="Boolean(basketCampaignForm.surfaces[sf.k])" :disabled="!basketCampaignForm.extractNewbornPins" @change="toggleBasketSurface(sf.k)" class="rounded border-slate-300 dark:border-slate-700 text-slate-900" />
                    <span x-text="sf.l"></span>
                  </label>
                </template>
              </div>
              <template x-if="basketCampaignForm.extractNewbornPins && getBasketActiveSurfacesCount() === 0">
                <p class="text-[11px] font-medium text-amber-700 dark:text-amber-400">Select at least one discovery surface or turn off Extract Newborn Pins.</p>
              </template>
            </div>
            <label class="pae-panel flex items-center justify-between gap-2 p-2.5 cursor-pointer">
              <div class="flex items-center gap-2">
                <input type="checkbox" x-model="basketCampaignForm.guestOnlyDiscovery" class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-500" />
                <div>
                  <span class="font-semibold pae-text block">Pure Guest Discovery (Zero-Cookie)</span>
                  <span class="text-[11px] pae-muted">Run discovery strictly without sending your Session Cookie Vault.</span>
                </div>
              </div>
              <span class="px-1.5 py-0.5 rounded text-[10px] font-mono bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300" x-text="basketCampaignForm.guestOnlyDiscovery ? 'ON' : 'OFF'"></span>
            </label>
            <label class="inline-flex items-center gap-2 font-semibold text-slate-700 dark:text-slate-200 cursor-pointer">
              <input type="checkbox" x-model="basketCampaignForm.trackTopNDaily" class="rounded border-slate-300 dark:border-slate-700 text-slate-900" />
              <span x-text="'Track Top ' + Math.min(50, Math.max(5, Number(basketCampaignForm.serpTopN || 25) || 25)) + ' SERP Daily'">Track Top 25 SERP Daily</span>
            </label>
          </div>
          <div class="flex items-center justify-end gap-2 pt-2 border-t pae-border">
            <button type="button" @click="basketCampaignModalOpen = false" class="pae-btn px-3.5 py-2 bg-transparent font-semibold">Cancel</button>
            <button type="submit" :disabled="isSubmittingBasketCampaign || !isBasketCampaignFormValid()" class="pae-btn-pri px-4 py-2 disabled:opacity-60" x-text="isSubmittingBasketCampaign ? 'Saving...' : 'Save to Campaign'"></button>
          </div>
        </form>
      </div>
    </template>

    <!-- 5. Quick Create Campaign Modal -->
    <template x-if="quickCampaignModalOpen">
      <div class="fixed inset-0 z-[80] flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-labelledby="quick-campaign-modal-title">
        <div class="pae-backdrop" @click="closeQuickCampaignModal()"></div>
        <form @submit.prevent="submitQuickCreateCampaign()" class="pae-card relative z-10 w-full max-w-sm shadow-2xl p-5 space-y-4">
          <div class="flex items-center justify-between gap-2">
            <h2 id="quick-campaign-modal-title" class="text-sm font-semibold pae-text">Create New Campaign</h2>
            <button type="button" @click="closeQuickCampaignModal()" aria-label="Close new campaign dialog" class="p-1 rounded-lg text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer">
              ${renderIcon('x', 'w-4 h-4')}
            </button>
          </div>
          <div class="space-y-2 text-xs">
            <label class="block space-y-1">
              <span class="font-semibold text-slate-700 dark:text-slate-200">Campaign Name</span>
              <input type="text" required x-model="quickCampaignName" @input="quickCampaignConflict = null" placeholder="e.g. Fall Recipes 2026" class="pae-input w-full px-3 py-2" />
            </label>
            <template x-if="getQuickCampaignDuplicateFolder()">
              <div class="px-3 py-2 rounded-lg bg-amber-50 dark:bg-amber-950/60 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-300 text-xs flex items-center justify-between gap-2">
                <span class="min-w-0 break-words" x-text="'Campaign &quot;' + decodeText(getQuickCampaignDuplicateFolder().name || quickCampaignName.trim()) + '&quot; already exists.'"></span>
                <template x-if="getQuickCampaignDuplicateFolder().id">
                  <button type="button" @click="switchQuickCampaignToExisting(getQuickCampaignDuplicateFolder())" class="px-2 py-1 rounded-md bg-white dark:bg-slate-900 border border-amber-300 dark:border-amber-800 text-amber-800 dark:text-amber-300 text-[11px] font-semibold shrink-0 cursor-pointer">Switch to Existing</button>
                </template>
              </div>
            </template>
          </div>
          <div class="flex items-center justify-end gap-2 pt-2 border-t pae-border">
            <button type="button" @click="closeQuickCampaignModal()" class="pae-btn px-3 py-1.5 bg-transparent font-semibold">Cancel</button>
            <button type="submit" :disabled="isCreatingQuickCampaign || !quickCampaignName.trim() || Boolean(getQuickCampaignDuplicateFolder())" class="pae-btn-pri px-4 py-1.5 disabled:opacity-50" x-text="isCreatingQuickCampaign ? 'Creating...' : 'Create'"></button>
          </div>
        </form>
      </div>
    </template>
    ${renderCreatorVisualFeedModal()}
  `;
}
