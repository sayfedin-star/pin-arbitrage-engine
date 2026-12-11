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

export function getNewbornSettingsAndModalsHtml() {
  return `
    <!-- 1. Pin Preview Slide-Over -->
    <template x-if="dossierOpen">
      <div class="fixed inset-0 z-[65] flex justify-end" role="dialog" aria-modal="true" aria-labelledby="newborn-dossier-title">
        <div class="fixed inset-0 bg-slate-950/60 backdrop-blur-[1px]" @click="dossierOpen = false"></div>
        <aside class="relative z-10 w-full max-w-xl bg-white dark:bg-slate-900 border-l border-slate-200 dark:border-slate-800 h-full flex flex-col shadow-2xl">
          <div class="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
            <h2 id="newborn-dossier-title" class="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate" x-text="decodeText(dossierData?.creative?.title || 'Pin Preview')"></h2>
            <div class="flex items-center gap-2 shrink-0">
              <template x-if="dossierData?.pin_id">
                <a
                  :href="buildPinDetailsHref(dossierData.pin_id)"
                  class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-[11px] font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                >
                  <i data-lucide="external-link" class="w-3 h-3" aria-hidden="true"></i>
                  <span>Full Dossier</span>
                </a>
              </template>
              <button type="button" @click="dossierOpen = false" aria-label="Close pin preview" class="p-1.5 rounded-lg text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
                <i data-lucide="x" class="w-4 h-4" aria-hidden="true"></i>
              </button>
            </div>
          </div>
          <div class="flex-1 overflow-y-auto p-5 space-y-4">
            <template x-if="isLoadingDossier">
              <div class="py-12 text-center text-xs text-slate-500 dark:text-slate-400">Loading pin details...</div>
            </template>
            <template x-if="!isLoadingDossier && dossierData?.creative">
              <div class="space-y-4">
                <template x-if="dossierData.creative.image_url">
                  <img :src="safeUrl(dossierData.creative.image_url)" :alt="decodeText(dossierData.creative.title || 'Pin image')" width="480" height="360" loading="lazy"
                       onerror="window.handlePinImgError && window.handlePinImgError(this)" class="w-full max-h-72 object-cover rounded-xl bg-slate-100 dark:bg-slate-800" />
                </template>
                <div class="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 overflow-hidden">
                  <div class="grid grid-cols-2 sm:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-slate-200 dark:divide-slate-800 text-center font-mono tabular-nums">
                    <div class="p-2.5">
                      <div class="text-[10px] font-sans uppercase text-slate-500 dark:text-slate-400">Pin Age</div>
                      <div class="text-sm font-bold text-slate-900 dark:text-slate-100 mt-0.5" x-text="formatRootAge(computePinAgeDays(dossierData.creative.created_at_pinterest))"></div>
                    </div>
                    <div class="p-2.5">
                      <div class="text-[10px] font-sans uppercase text-slate-500 dark:text-slate-400">Saves</div>
                      <div class="text-sm font-bold text-slate-900 dark:text-slate-100 mt-0.5" x-text="formatNullableCount(dossierData.creative.save_count)"></div>
                    </div>
                    <div class="p-2.5">
                      <div class="text-[10px] font-sans uppercase text-slate-500 dark:text-slate-400">Re-pins</div>
                      <div class="text-sm font-bold text-slate-900 dark:text-slate-100 mt-0.5" x-text="formatNullableCount(dossierData.creative.repin_count)"></div>
                    </div>
                    <div class="p-2.5">
                      <div class="text-[10px] font-sans uppercase text-slate-500 dark:text-slate-400">24h Vel</div>
                      <div class="text-sm font-bold mt-0.5" :class="Number(dossierData.creative.daily_repin_velocity ?? dossierData.creative.daily_save_velocity) > 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-700 dark:text-slate-300'" x-text="formatVelocity(dossierData.creative.daily_repin_velocity ?? dossierData.creative.daily_save_velocity)"></div>
                    </div>
                  </div>
                </div>
                <div class="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 space-y-2 text-xs">
                  <div class="flex justify-between gap-2"><span class="text-slate-600 dark:text-slate-400">Created (UTC)</span><span class="font-mono tabular-nums text-slate-900 dark:text-slate-100" x-text="formatShortTimestamp(dossierData.creative.created_at_pinterest)"></span></div>
                  <div class="flex justify-between gap-2"><span class="text-slate-600 dark:text-slate-400">Destination</span><span class="font-mono text-slate-900 dark:text-slate-100 truncate max-w-[240px]" x-text="dossierData?.domain_summary?.is_linkless ? 'Uploaded by user' : (dossierData?.domain_summary?.display_label || dossierData?.domain_summary?.clean_domain || '—')"></span></div>
                  <div class="flex justify-between gap-2"><span class="text-slate-600 dark:text-slate-400">Creation Method</span><span class="text-slate-900 dark:text-slate-100" x-text="formatCreationMethodLabel(dossierData.creative.creation_method) || '—'"></span></div>
                  <div class="pt-2 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2">
                    <div class="font-mono tabular-nums text-slate-700 dark:text-slate-300"
                         x-text="dossierData?.creator_summary?.total_audience != null ? ('@' + (dossierData?.creator_summary?.username || 'creator') + ' · Audience: ' + formatReach(dossierData.creator_summary.total_audience)) : 'Account reach not pulled'"></div>
                    <button type="button" @click="pullAccountReach([dossierData.pin_id], true)" :disabled="Boolean(pullingAccountPins[dossierData.pin_id])"
                            class="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-[11px] font-semibold text-slate-700 dark:text-slate-200 cursor-pointer shrink-0"
                            x-text="pullingAccountPins[dossierData.pin_id] ? 'Pulling...' : 'Pull Reach'"></button>
                  </div>
                </div>
                <div class="flex flex-wrap items-center gap-2 pt-2">
                  <a :href="buildPinDetailsHref(dossierData.pin_id)"
                     class="px-3.5 py-2 rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold inline-flex items-center gap-1.5">
                    <i data-lucide="external-link" class="w-3.5 h-3.5" aria-hidden="true"></i>
                    <span>Full Dossier</span>
                  </a>
                  <a :href="'https://www.pinterest.com/pin/' + encodeURIComponent(dossierData.pin_id) + '/'" target="_blank" rel="noopener noreferrer"
                     class="px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200">View on Pinterest</a>
                  <button type="button" @click="dossierOpen = false; scrollRelatedPins([dossierData.pin_id])"
                          class="px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs font-semibold text-slate-800 dark:text-slate-200 cursor-pointer">Scroll Related</button>
                  <button type="button" @click="dossierOpen = false; openPromoteModal([dossierData.pin_id])"
                          class="px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-800 dark:text-slate-100 text-xs font-semibold cursor-pointer">Track Daily</button>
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
        <div class="fixed inset-0 bg-slate-950/60 backdrop-blur-[1px]" @click="runDetailsModalOpen = false"></div>
        <div class="relative z-10 w-full max-w-lg bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-2xl p-5 space-y-4">
          <div class="flex items-center justify-between gap-2 border-b border-slate-200 dark:border-slate-800 pb-3">
            <h2 id="run-details-modal-title" class="text-sm font-semibold text-slate-900 dark:text-slate-100 font-mono"
                x-text="runDetailsData ? ('Hunt #' + runDetailsData.id + ' Details') : 'Hunt Details'"></h2>
            <button type="button" @click="runDetailsModalOpen = false" aria-label="Close run details" class="p-1 rounded-lg text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer">
              <i data-lucide="x" class="w-4 h-4" aria-hidden="true"></i>
            </button>
          </div>
          <template x-if="isLoadingRunDetails">
            <div class="py-8 text-center text-xs text-slate-500 dark:text-slate-400">Loading hunt telemetry...</div>
          </template>
          <template x-if="!isLoadingRunDetails && runDetailsData">
            <div class="space-y-3 text-xs">
              <div class="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 overflow-hidden">
                <div class="grid grid-cols-3 divide-x divide-slate-200 dark:divide-slate-800 font-mono tabular-nums text-center">
                  <div class="p-2.5">
                    <div class="text-[10px] font-sans uppercase text-slate-500 dark:text-slate-400">Scrolled</div>
                    <div class="text-sm font-bold text-slate-900 dark:text-slate-100 mt-0.5" x-text="formatNullableCount(getRunFunnel(runDetailsData).scrolled)"></div>
                  </div>
                  <div class="p-2.5">
                    <div class="text-[10px] font-sans uppercase text-slate-500 dark:text-slate-400">Matched</div>
                    <div class="text-sm font-bold text-slate-900 dark:text-slate-100 mt-0.5" x-text="formatNullableCount(getRunFunnel(runDetailsData).matchedRepins)"></div>
                  </div>
                  <div class="p-2.5">
                    <div class="text-[10px] font-sans uppercase text-slate-500 dark:text-slate-400">Qualified</div>
                    <div class="text-sm font-bold text-slate-900 dark:text-slate-100 mt-0.5" x-text="formatNullableCount(getRunFunnel(runDetailsData).verifiedWinners)"></div>
                  </div>
                </div>
              </div>
              <div class="p-3 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 space-y-1.5">
                <div class="flex justify-between gap-2"><span class="text-slate-600 dark:text-slate-400">Status</span><span class="font-mono font-semibold text-slate-900 dark:text-slate-100" x-text="getRunStatusLabel(runDetailsData.status)"></span></div>
                <div class="flex justify-between gap-2"><span class="text-slate-600 dark:text-slate-400">Execution Mode</span><span class="font-mono text-slate-900 dark:text-slate-100" x-text="runDetailsData.execution_mode || '—'"></span></div>
                <div class="flex justify-between gap-2"><span class="text-slate-600 dark:text-slate-400">Started</span><span class="font-mono tabular-nums text-slate-900 dark:text-slate-100" x-text="formatShortTimestamp(runDetailsData.started_at)"></span></div>
                <div class="flex justify-between gap-2"><span class="text-slate-600 dark:text-slate-400">Seeds</span><span class="text-slate-900 dark:text-slate-100 truncate max-w-[260px]" x-text="decodeText(formatRunSeedLabel(runDetailsData) || '—')"></span></div>
              </div>
              <div class="flex items-center justify-between pt-1">
                <a href="/settings" class="text-[11px] font-semibold text-slate-600 dark:text-slate-300 hover:underline">Manage Global Rules in Settings</a>
                <button type="button" @click="runDetailsModalOpen = false; selectPastRun(runDetailsData)"
                        class="px-3.5 py-1.5 rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold cursor-pointer">
                  Open Results
                </button>
              </div>
            </div>
          </template>
        </div>
      </div>
    </template>

    <!-- 3. Track Daily / Promote Modal -->
    <template x-if="promoteModalOpen">
      <div class="fixed inset-0 z-[75] flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-labelledby="newborn-promote-modal-title">
        <div class="fixed inset-0 bg-slate-950/60 backdrop-blur-[1px]" @click="promoteModalOpen = false"></div>
        <div class="relative z-10 w-full max-w-md bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-2xl p-5 space-y-4">
          <div class="flex items-center justify-between gap-2">
            <h2 id="newborn-promote-modal-title" class="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Track Daily <span class="font-mono tabular-nums text-slate-500" x-text="'(' + promotePinIds.length + ')'"></span>
            </h2>
            <button type="button" @click="promoteModalOpen = false" aria-label="Close Track Daily dialog" class="p-1 rounded-lg text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer">
              <i data-lucide="x" class="w-4 h-4" aria-hidden="true"></i>
            </button>
          </div>
          <div class="space-y-3 text-xs">
            <label class="flex items-start gap-2.5 p-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 cursor-pointer">
              <input type="checkbox" x-model="promoteForm.promoteToDailySsot" class="mt-0.5 rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-500" />
              <div>
                <div class="font-semibold text-slate-900 dark:text-slate-100">Enroll in Daily Velocity Tracking</div>
                <div class="text-[11px] text-slate-500 dark:text-slate-400">Enrolls selected pins into daily metric refreshes.</div>
              </div>
            </label>
            <label class="flex items-start gap-2.5 p-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 cursor-pointer">
              <input type="checkbox" x-model="promoteForm.promoteKeyword" class="mt-0.5 rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-500" />
              <div>
                <div class="font-semibold text-slate-900 dark:text-slate-100">Track Top Annotation as Keyword</div>
                <div class="text-[11px] text-slate-500 dark:text-slate-400">Adds the primary pin annotation to tracked keywords.</div>
              </div>
            </label>
            <label class="block space-y-1">
              <span class="font-semibold text-slate-700 dark:text-slate-200">Campaign Folder (Optional)</span>
              <select x-model="promoteForm.folderId" @change="handleCampaignDropdownChange('promote', $event.target.value)"
                      class="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-xs text-slate-900 dark:text-slate-100">
                <option value="">Ungrouped (Workspace-Level)</option>
                <template x-for="f in foldersList" :key="f.id">
                  <option :value="String(f.id)" x-text="decodeText(f.name)"></option>
                </template>
                <option value="__create_new__">+ Create New Campaign...</option>
              </select>
            </label>
          </div>
          <div class="flex items-center justify-end gap-2 pt-2 border-t border-slate-100 dark:border-slate-800">
            <button type="button" @click="promoteModalOpen = false" class="px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-300 cursor-pointer">Cancel</button>
            <button type="button" @click="submitPromotePins()" :disabled="isPromoting"
                    class="px-4 py-2 rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white disabled:opacity-60 text-xs font-semibold cursor-pointer"
                    x-text="isPromoting ? 'Enrolling...' : 'Start Tracking'"></button>
          </div>
        </div>
      </div>
    </template>

    <!-- 4. Create / Add Basket to Campaign Modal -->
    <template x-if="basketCampaignModalOpen">
      <div class="fixed inset-0 z-[75] flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-labelledby="basket-campaign-modal-title">
        <div class="fixed inset-0 bg-slate-950/60 backdrop-blur-[1px]" @click="basketCampaignModalOpen = false"></div>
        <form @submit.prevent="submitBasketToCampaign()" class="relative z-10 w-full max-w-lg bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-2xl p-5 space-y-4">
          <div class="flex items-center justify-between gap-2 border-b border-slate-100 dark:border-slate-800 pb-3">
            <div>
              <h2 id="basket-campaign-modal-title" class="text-sm font-semibold text-slate-900 dark:text-slate-100" x-text="campaignModalFromBasket ? 'Add Basket to Campaign' : 'Add Keyword to Campaign'">Add Keywords to Campaign</h2>
              <p class="text-xs text-slate-500 dark:text-slate-400">
                <span x-text="campaignModalKeywords.length + ' keyword' + (campaignModalKeywords.length === 1 ? '' : 's') + ' selected'"></span>
                <template x-if="!campaignModalFromBasket && campaignModalKeywords[0]">
                  <span class="font-mono text-slate-700 dark:text-slate-300" x-text="' · ' + decodeText(campaignModalKeywords[0])"></span>
                </template>
                <template x-if="campaignModalFromCluster">
                  <span class="text-slate-500 dark:text-slate-400"> · Cluster already expanded (skipping duplicate 4-source expansion)</span>
                </template>
              </p>
            </div>
            <button type="button" @click="basketCampaignModalOpen = false" aria-label="Close campaign modal" class="p-1.5 rounded-lg text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer">
              <i data-lucide="x" class="w-4 h-4" aria-hidden="true"></i>
            </button>
          </div>
          <div class="space-y-3 text-xs">
            <div class="inline-flex p-1 rounded-xl bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 w-full">
              <button type="button" @click="basketCampaignForm.mode = 'new'" class="flex-1 py-1.5 rounded-lg font-semibold transition cursor-pointer"
                      :class="basketCampaignForm.mode === 'new' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400'">Create New</button>
              <button type="button" @click="basketCampaignForm.mode = 'existing'" class="flex-1 py-1.5 rounded-lg font-semibold transition cursor-pointer"
                      :class="basketCampaignForm.mode === 'existing' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400'">Existing Campaign</button>
              <button type="button" @click="basketCampaignForm.mode = 'ungrouped'; basketCampaignForm.existingFolderId = ''" class="flex-1 py-1.5 rounded-lg font-semibold transition cursor-pointer"
                      :class="basketCampaignForm.mode === 'ungrouped' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400'">Ungrouped</button>
            </div>
            <template x-if="basketCampaignForm.mode === 'new'">
              <label class="block space-y-1">
                <span class="font-semibold text-slate-700 dark:text-slate-200">Campaign Name</span>
                <input type="text" required x-model="basketCampaignForm.newName" placeholder="e.g. Seasonal Trends"
                       class="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100" />
              </label>
            </template>
            <template x-if="basketCampaignForm.mode === 'existing'">
              <label class="block space-y-1">
                <span class="font-semibold text-slate-700 dark:text-slate-200">Select Campaign</span>
                <select x-model="basketCampaignForm.existingFolderId"
                        class="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100">
                  <option value="">Ungrouped (Workspace-Level)</option>
                  <template x-for="f in foldersList" :key="f.id">
                    <option :value="String(f.id)" x-text="decodeText(f.name)"></option>
                  </template>
                </select>
              </label>
            </template>
            <template x-if="basketCampaignForm.mode === 'ungrouped'">
              <p class="p-2.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-[11px] text-slate-600 dark:text-slate-400">
                Ungrouped (Workspace-Level): launches intake directly in this workspace without linking to a campaign folder.
              </p>
            </template>
            <label class="flex items-center justify-between gap-2 p-2.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 cursor-pointer">
              <div class="flex items-center gap-2">
                <input type="checkbox" x-model="basketCampaignForm.extractNewbornPins" class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-500" />
                <div>
                  <span class="font-semibold text-slate-900 dark:text-slate-100 block">Extract Newborn Pins</span>
                  <span class="text-[11px] text-slate-500 dark:text-slate-400">Run multi-surface Newborn discovery on intake.</span>
                </div>
              </div>
              <span class="px-1.5 py-0.5 rounded text-[10px] font-mono bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300" x-text="basketCampaignForm.extractNewbornPins ? 'ON' : 'OFF'"></span>
            </label>
            <div class="p-2.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 space-y-2" :class="basketCampaignForm.extractNewbornPins ? '' : 'opacity-60'">
              <span class="text-[10px] font-mono uppercase text-slate-500 dark:text-slate-400 block">Discovery Surfaces (Workspace Defaults)</span>
              <div class="grid grid-cols-2 sm:grid-cols-3 gap-1.5">
                <template x-for="sf in [{k:'search', l:'Search'}, {k:'idea_page', l:'Idea Page'}, {k:'boards', l:'Boards'}, {k:'related_pins', l:'Related Pins'}, {k:'home_feed', l:'Home Feed'}]" :key="sf.k">
                  <label class="inline-flex items-center gap-1.5 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                    <input type="checkbox" :checked="Boolean(basketCampaignForm.surfaces[sf.k])" :disabled="!basketCampaignForm.extractNewbornPins" @change="toggleBasketSurface(sf.k)" class="rounded border-slate-300 dark:border-slate-700 text-slate-900" />
                    <span x-text="sf.l"></span>
                  </label>
                </template>
              </div>
            </div>
            <label class="inline-flex items-center gap-2 font-semibold text-slate-700 dark:text-slate-200 cursor-pointer">
              <input type="checkbox" x-model="basketCampaignForm.trackTopNDaily" class="rounded border-slate-300 dark:border-slate-700 text-slate-900" />
              <span x-text="'Track Top ' + (basketCampaignForm.serpTopN || 25) + ' SERP Daily'">Track Top 25 SERP Daily</span>
            </label>
          </div>
          <div class="flex items-center justify-end gap-2 pt-2 border-t border-slate-100 dark:border-slate-800">
            <button type="button" @click="basketCampaignModalOpen = false" class="px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-semibold cursor-pointer">Cancel</button>
            <button type="submit" :disabled="isSubmittingBasketCampaign"
                    class="px-4 py-2 rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white disabled:opacity-60 text-xs font-semibold cursor-pointer"
                    x-text="isSubmittingBasketCampaign ? 'Saving...' : 'Save to Campaign'"></button>
          </div>
        </form>
      </div>
    </template>

    <!-- 5. Quick Create Campaign Modal -->
    <template x-if="quickCampaignModalOpen">
      <div class="fixed inset-0 z-[80] flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-labelledby="quick-campaign-modal-title">
        <div class="fixed inset-0 bg-slate-950/60 backdrop-blur-[1px]" @click="closeQuickCampaignModal()"></div>
        <form @submit.prevent="submitQuickCreateCampaign()" class="relative z-10 w-full max-w-sm bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-2xl p-5 space-y-4">
          <div class="flex items-center justify-between gap-2">
            <h2 id="quick-campaign-modal-title" class="text-sm font-semibold text-slate-900 dark:text-slate-100">Create New Campaign</h2>
            <button type="button" @click="closeQuickCampaignModal()" aria-label="Close new campaign dialog" class="p-1 rounded-lg text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer">
              <i data-lucide="x" class="w-4 h-4" aria-hidden="true"></i>
            </button>
          </div>
          <label class="block space-y-1 text-xs">
            <span class="font-semibold text-slate-700 dark:text-slate-200">Campaign Name</span>
            <input type="text" required x-model="quickCampaignName" placeholder="e.g. Fall Recipes 2026"
                   class="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100" />
          </label>
          <div class="flex items-center justify-end gap-2 pt-2 border-t border-slate-100 dark:border-slate-800">
            <button type="button" @click="closeQuickCampaignModal()" class="px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-semibold cursor-pointer">Cancel</button>
            <button type="submit" :disabled="isCreatingQuickCampaign || !quickCampaignName.trim()"
                    class="px-4 py-1.5 rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white disabled:opacity-50 text-xs font-semibold cursor-pointer"
                    x-text="isCreatingQuickCampaign ? 'Creating...' : 'Create'"></button>
          </div>
        </form>
      </div>
    </template>
  `;
}
