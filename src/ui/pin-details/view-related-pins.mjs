/**
 * Pin Details UI — Tab 4: Related Pins V6 Workbench & Campaign Membership Modal
 * (`src/ui/pin-details/view-related-pins.mjs`, < 440 LOC)
 */

const F = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500';
const CHIP_BASE = `px-2 py-1 rounded-lg text-[11px] font-mono tabular-nums border transition cursor-pointer ${F}`;
const CHIP_ON = 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100 font-semibold';
const CHIP_OFF = 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800';
const NUM_IN = `h-7 w-20 px-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-[11px] font-mono tabular-nums text-slate-900 dark:text-slate-100 placeholder-slate-400 focus:outline-none ${F}`;
const LINK_BTN = `px-2.5 py-1 rounded-lg transition cursor-pointer ${F}`;
const LINK_ON = 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold';
const LINK_OFF = 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white';
const PAGE_BTN = `px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 text-[11px] font-semibold transition cursor-pointer disabled:opacity-40 ${F}`;

const AGE_PRESETS = [
  ['all', 'All'], ['lte14', '&lt;= 14d'], ['lte30', '&lt;= 30d'], ['lte60', '&lt;= 60d'],
  ['gt14', '&gt; 14d'], ['gt30', '&gt; 30d'], ['gt60', '&gt; 60d']
];
const SAVES_PRESETS = [['', 'All'], ['500', '500+'], ['1000', '1K+'], ['2000', '2K+'], ['5000', '5K+']];
const REPINS_PRESETS = [['', 'All'], ['50', '50+'], ['100', '100+'], ['500', '500+'], ['1000', '1K+']];

export function getPinDetailsRelatedPinsHtml() {
  const agePresetBtns = AGE_PRESETS.map(([k, lbl]) =>
    `<button type="button" @click="applyRelatedAgePreset('${k}')" :aria-pressed="isRelatedAgePresetActive('${k}') ? 'true' : 'false'" :class="isRelatedAgePresetActive('${k}') ? '${CHIP_ON}' : '${CHIP_OFF}'" class="${CHIP_BASE}">${lbl}</button>`
  ).join('');
  const savesPresetBtns = SAVES_PRESETS.map(([val, lbl]) =>
    `<button type="button" @click="setRelatedMinSavesPreset('${val}')" :aria-pressed="String(relatedMinSaves || '') === '${val}' ? 'true' : 'false'" :class="String(relatedMinSaves || '') === '${val}' ? '${CHIP_ON}' : '${CHIP_OFF}'" class="${CHIP_BASE}">${lbl}</button>`
  ).join('');
  const repinsPresetBtns = REPINS_PRESETS.map(([val, lbl]) =>
    `<button type="button" @click="setRelatedMinRepinsPreset('${val}')" :aria-pressed="String(relatedMinRepins || '') === '${val}' ? 'true' : 'false'" :class="String(relatedMinRepins || '') === '${val}' ? '${CHIP_ON}' : '${CHIP_OFF}'" class="${CHIP_BASE}">${lbl}</button>`
  ).join('');

  return `
        <!-- TAB 4: RELATED PINS V6 WORKBENCH -->
        <div id="pin-panel-related" role="tabpanel" aria-labelledby="pin-tab-related" x-show="activeTab === 'related'" class="space-y-4">
          <!-- Header & Single Canonical Manual Launch Control -->
          <div class="p-4 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs shadow-xs">
            <div class="flex items-center gap-2.5 flex-wrap">
              <span class="text-slate-500 dark:text-slate-400 font-medium">Seed Status:</span>
              <span
                class="px-2 py-0.5 rounded-md text-[10.5px] font-mono uppercase tracking-wider border"
                :class="dossier?.related_pins?.seed_status === 'crawled'
                  ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-400 dark:border-emerald-900'
                  : 'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700'"
                x-text="(dossier?.related_pins?.seed_status || 'not_seeded').replace(/_/g, ' ')"
              ></span>
              <span class="font-mono tabular-nums font-semibold text-slate-800 dark:text-slate-200" x-text="formatNumber(getRelatedSummary().total_extracted) + ' Extracted Pins'"></span>
              <template x-if="(dossier?.related_pins?.reverse_edges || []).length > 0">
                <span class="font-mono tabular-nums text-slate-500 dark:text-slate-400" x-text="'· ' + dossier.related_pins.reverse_edges.length + ' reverse'"></span>
              </template>
              <template x-if="dossier?.related_pins?.last_crawled_at">
                <span class="text-[11px] text-slate-500 dark:text-slate-400 font-mono" x-text="'· Crawled ' + formatShortDate(dossier.related_pins.last_crawled_at)"></span>
              </template>
            </div>
            <button type="button" @click="launchRelatedFleet()" :disabled="isLaunchingRelatedFleet" class="inline-flex h-9 items-center justify-center gap-1.5 px-3 rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold transition cursor-pointer disabled:opacity-50 shrink-0 ${F}">
              <i data-lucide="git-branch" class="w-3.5 h-3.5" aria-hidden="true"></i>
              <span x-text="isLaunchingRelatedFleet ? 'Dispatching...' : 'Launch Related Pins'"></span>
            </button>
          </div>

          <!-- V6 Summary Metrics Strip -->
          <template x-if="getAllRelatedNodes().length > 0 || getRelatedSummary().total_extracted > 0">
            <div class="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden shadow-xs">
              <div class="grid grid-cols-2 lg:grid-cols-5 divide-y lg:divide-y-0 lg:divide-x divide-slate-200 dark:divide-slate-800 text-xs">
                <div class="p-3.5">
                  <div class="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Extracted Pins</div>
                  <div class="text-base font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-0.5" x-text="formatNumber(getRelatedSummary().total_extracted)"></div>
                  <div class="text-[10px] font-mono tabular-nums text-slate-500 dark:text-slate-400 mt-0.5" x-text="formatNumber(getRelatedSummary().tracked_count) + ' tracked'"></div>
                </div>
                <div class="p-3.5">
                  <div class="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Filtered Match</div>
                  <div class="text-base font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-0.5" x-text="formatNumber(getFilteredRelatedNodes().length)"></div>
                  <div class="text-[10px] font-mono tabular-nums text-slate-500 dark:text-slate-400 mt-0.5" x-text="hasActiveRelatedFilters() ? ('of ' + formatNumber(getAllRelatedNodes().length) + ' loaded') : 'All loaded shown'"></div>
                </div>
                <div class="p-3.5">
                  <div class="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Fresh Pins (&lt;= 30d)</div>
                  <div class="text-base font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-0.5" x-text="formatNumber(getRelatedSummary().fresh_30d_count)"></div>
                  <div class="text-[10px] text-slate-500 dark:text-slate-400 mt-0.5">Published within 30d</div>
                </div>
                <div class="p-3.5">
                  <div class="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Linked Domains</div>
                  <div class="text-base font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-0.5" x-text="formatNumber(getRelatedSummary().unique_domains_count)"></div>
                  <div class="text-[10px] font-mono tabular-nums text-slate-500 dark:text-slate-400 mt-0.5" x-text="formatNumber(getRelatedSummary().linked_count) + ' linked · ' + formatNumber(getRelatedSummary().linkless_count) + ' linkless'"></div>
                </div>
                <div class="col-span-2 lg:col-span-1 p-3.5">
                  <div class="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Top Velocity / Saves</div>
                  <div class="text-base font-bold font-mono tabular-nums mt-0.5" :class="(getRelatedSummary().top_velocity != null && Number(getRelatedSummary().top_velocity) > 0) ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-900 dark:text-slate-100'" x-text="formatRelatedVelocity(getRelatedSummary().top_velocity)"></div>
                  <div class="text-[10px] font-mono tabular-nums text-slate-500 dark:text-slate-400 mt-0.5" x-text="formatNumber(getRelatedSummary().top_saves) + ' top saves'"></div>
                </div>
              </div>
            </div>
          </template>

          <!-- V6 Composable Filters, Multi-Select Bar & Paginated Table -->
          <template x-if="getAllRelatedNodes().length > 0">
            <div class="space-y-3">
              <div class="p-3.5 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-xs space-y-3 text-xs">
                <div class="flex flex-col lg:flex-row lg:items-center justify-between gap-2.5">
                  <div class="flex items-center gap-2 flex-wrap">
                    <input type="text" x-model="relatedSearchQuery" @input="relatedPage = 1" aria-label="Search related pins" placeholder="Search title, domain, OCR..." class="h-9 px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs text-slate-900 dark:text-slate-100 placeholder-slate-500 dark:placeholder-slate-400 focus:outline-none w-48 sm:w-56 ${F}" />
                    <div class="inline-flex items-center p-0.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-950 text-[11px] font-medium" role="group" aria-label="Link status filter">
                      <button type="button" @click="relatedLinkFilter = 'all'; relatedPage = 1" class="${LINK_BTN}" :class="relatedLinkFilter === 'all' ? '${LINK_ON}' : '${LINK_OFF}'">All</button>
                      <button type="button" @click="relatedLinkFilter = 'linked'; relatedPage = 1" class="${LINK_BTN}" :class="(relatedLinkFilter === 'linked' || relatedLinkFilter === 'direct') ? '${LINK_ON}' : '${LINK_OFF}'">Linked</button>
                      <button type="button" @click="relatedLinkFilter = 'linkless'; relatedPage = 1" class="${LINK_BTN}" :class="relatedLinkFilter === 'linkless' ? '${LINK_ON}' : '${LINK_OFF}'">Linkless</button>
                    </div>
                  </div>
                  <div class="flex items-center gap-2 flex-wrap">
                    <span class="px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 font-mono tabular-nums text-[11px] font-semibold text-slate-700 dark:text-slate-200" x-text="formatNumber(getFilteredRelatedNodes().length) + ' matching'"></span>
                    <template x-if="hasActiveRelatedFilters()">
                      <button type="button" @click="resetRelatedFilters()" class="text-[11px] font-semibold text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white underline cursor-pointer rounded px-1 ${F}">Reset</button>
                    </template>
                    <select x-model="relatedSortBy" @change="relatedPage = 1" aria-label="Sort related pins" class="h-9 px-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-medium text-slate-800 dark:text-slate-200 focus:outline-none cursor-pointer ${F}">
                      <option value="velocity">Sort: Velocity</option>
                      <option value="saves">Sort: Saves</option>
                      <option value="repins">Sort: Re-pins</option>
                      <option value="newest">Sort: Newest</option>
                      <option value="oldest">Sort: Oldest</option>
                    </select>
                  </div>
                </div>

                <!-- Flexible Age (Upper/Lower/Range), Min Saves & Min Re-pins Rows -->
                <div class="pt-2.5 border-t border-slate-100 dark:border-slate-800 space-y-2">
                  <div class="flex items-center gap-1.5 flex-wrap">
                    <span class="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 w-16 shrink-0">Pin Age</span>
                    <div class="flex items-center gap-1 flex-wrap" role="group" aria-label="Pin age presets">${agePresetBtns}</div>
                    <div class="inline-flex items-center gap-1 ml-1">
                      <input type="number" min="0" x-model="relatedMinAgeDays" @input="relatedAgeMinStrict = false; relatedPage = 1" aria-label="Minimum age in days" placeholder="Min (d)" class="${NUM_IN}" />
                      <span class="text-slate-400" aria-hidden="true">&ndash;</span>
                      <input type="number" min="0" x-model="relatedMaxAgeDays" @input="relatedPage = 1" aria-label="Maximum age in days" placeholder="Max (d)" class="${NUM_IN}" />
                    </div>
                  </div>
                  <div class="flex flex-col xl:flex-row xl:items-center gap-2 xl:gap-6">
                    <div class="flex items-center gap-1.5 flex-wrap">
                      <span class="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 w-16 shrink-0">Min Saves</span>
                      <div class="flex items-center gap-1 flex-wrap" role="group" aria-label="Minimum saves presets">${savesPresetBtns}</div>
                      <input type="number" min="0" x-model="relatedMinSaves" @input="relatedPage = 1" aria-label="Custom minimum saves" placeholder="Custom" class="${NUM_IN}" />
                    </div>
                    <div class="flex items-center gap-1.5 flex-wrap">
                      <span class="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 w-16 shrink-0">Min Re-pins</span>
                      <div class="flex items-center gap-1 flex-wrap" role="group" aria-label="Minimum re-pins presets">${repinsPresetBtns}</div>
                      <input type="number" min="0" x-model="relatedMinRepins" @input="relatedPage = 1" aria-label="Custom minimum re-pins" placeholder="Custom" class="${NUM_IN}" />
                    </div>
                  </div>
                </div>
              </div>

              <!-- Multi-Select & Bulk Track Action Bar -->
              <div class="px-3.5 py-2.5 rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/90 flex items-center justify-between gap-2.5 flex-wrap text-xs">
                <div class="flex items-center gap-2.5 flex-wrap">
                  <span class="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100" x-text="relatedSelectedIds.length > 0 ? (formatNumber(relatedSelectedIds.length) + ' selected') : 'Bulk Selection'"></span>
                  <button type="button" @click="selectAllFilteredRelated()" :disabled="getTrackableFilteredRelatedNodes().length === 0 || isBulkTrackingRelated" class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 text-[11px] font-semibold transition cursor-pointer disabled:opacity-40 ${F}" x-text="'Select All Filtered (' + formatNumber(getTrackableFilteredRelatedNodes().length) + ')'"></button>
                  <template x-if="relatedSelectedIds.length > 0">
                    <button type="button" @click="clearRelatedSelection()" :disabled="isBulkTrackingRelated" class="px-2 py-1 rounded-lg text-[11px] font-medium text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white cursor-pointer disabled:opacity-40 ${F}">Clear Selection</button>
                  </template>
                </div>
                <div class="flex items-center gap-2 flex-wrap">
                  <label for="related-target-campaign" class="text-[10.5px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Target:</label>
                  <select id="related-target-campaign" x-model="relatedTargetFolderId" @focus="ensureRelatedCampaignFoldersLoaded()" @mousedown="ensureRelatedCampaignFoldersLoaded()" aria-label="Target campaign for tracking related pins" class="h-8 max-w-[200px] px-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-[11.5px] font-medium text-slate-800 dark:text-slate-200 focus:outline-none cursor-pointer ${F}">
                    <option value="" x-text="uniqueTrackedCampaigns.length > 0 ? ('Auto: ' + decodeText(uniqueTrackedCampaigns[0].folder_name || ('Campaign #' + uniqueTrackedCampaigns[0].folder_id))) : 'Auto (Parent Campaign)'"></option>
                    <template x-for="f in getRelatedCampaignOptions()" :key="f.id">
                      <option :value="String(f.id)" x-text="f.name"></option>
                    </template>
                    <option value="none">Watchlist Only</option>
                  </select>
                  <button type="button" @click="bulkTrackSelectedRelatedPins()" :disabled="relatedSelectedIds.length === 0 || isBulkTrackingRelated" class="inline-flex h-8 items-center gap-1.5 px-3 rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-[11.5px] font-semibold transition cursor-pointer disabled:opacity-40 ${F}">
                    <svg class="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14"/><path d="M12 5v14"/></svg>
                    <span x-text="isBulkTrackingRelated ? 'Tracking Selected...' : (relatedSelectedIds.length > 0 ? ('Track Selected (' + relatedSelectedIds.length + ')') : 'Track Selected')"></span>
                  </button>
                </div>
              </div>

              <!-- Related Pins V6 Data Table -->
              <div class="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden shadow-xs">
                <div class="overflow-x-auto">
                  <table class="w-full text-left text-xs border-collapse">
                    <thead>
                      <tr class="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 text-slate-500 dark:text-slate-400 font-mono text-[10.5px] uppercase tracking-wider">
                        <th scope="col" class="py-3 px-3 w-9 text-center">
                          <input type="checkbox" :checked="areAllVisibleRelatedSelected()" @change="toggleSelectAllVisibleRelated()" :disabled="getPaginatedRelatedNodes().filter((n) => !isRelatedNodeTracked(n)).length === 0" aria-label="Select all visible untracked related pins" class="rounded border-slate-300 dark:border-slate-700 cursor-pointer disabled:opacity-40 ${F}" />
                        </th>
                        <th scope="col" class="py-3 px-4">Related Pin</th>
                        <th scope="col" class="py-3 px-4">Domain</th>
                        <th scope="col" class="py-3 px-4 text-right">Saves</th>
                        <th scope="col" class="py-3 px-4 text-right">Re-pins</th>
                        <th scope="col" class="py-3 px-4 text-right">Age</th>
                        <th scope="col" class="py-3 px-4 text-right">Velocity</th>
                        <th scope="col" class="py-3 px-4 text-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody class="divide-y divide-slate-100 dark:divide-slate-800">
                      <template x-for="node in getPaginatedRelatedNodes()" :key="getRelatedNodeId(node)">
                        <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/60 transition" :class="isRelatedNodeSelected(node) ? 'bg-slate-50/90 dark:bg-slate-800/40' : ''">
                          <td class="py-2.5 px-3 text-center">
                            <input type="checkbox" :checked="isRelatedNodeSelected(node)" @change="toggleRelatedNodeSelection(node)" :disabled="isRelatedNodeTracked(node)" :aria-label="isRelatedNodeTracked(node) ? ('Already tracked pin ' + getRelatedNodeId(node)) : ('Select related pin ' + getRelatedNodeId(node))" class="rounded border-slate-300 dark:border-slate-700 cursor-pointer disabled:opacity-35 ${F}" />
                          </td>
                          <td class="py-2.5 px-4 max-w-[290px]">
                            <div class="flex items-center gap-2.5 min-w-0">
                              <div class="w-8 h-10 rounded-md overflow-hidden shrink-0 border border-slate-200 dark:border-slate-700" :style="'background-color: ' + safeColor(node.dominant_color, '#e2e8f0')">
                                <template x-if="node.image_url"><img :src="safeUrl(node.image_url)" :alt="decodeText(node.title || ('Pin ' + getRelatedNodeId(node)))" loading="lazy" class="w-full h-full object-cover" /></template>
                              </div>
                              <div class="min-w-0">
                                <a :href="isRelatedNodeTracked(node) ? ('/pin/' + encodeURIComponent(getRelatedNodeId(node))) : ('https://www.pinterest.com/pin/' + encodeURIComponent(getRelatedNodeId(node)) + '/')" :target="isRelatedNodeTracked(node) ? null : '_blank'" :rel="isRelatedNodeTracked(node) ? null : 'noopener noreferrer'" class="font-semibold text-slate-900 dark:text-slate-100 hover:underline block truncate" x-text="decodeText(node.title || ('Pin #' + getRelatedNodeId(node)))"></a>
                                <template x-if="getRelatedNodeDistinctOcr(node)">
                                  <div class="text-[10.5px] text-slate-500 dark:text-slate-400 truncate" x-text="'OCR: ' + getRelatedNodeDistinctOcr(node)"></div>
                                </template>
                              </div>
                            </div>
                          </td>
                          <td class="py-2.5 px-4 font-mono text-[11px] whitespace-nowrap max-w-[170px]">
                            <template x-if="isRelatedNodeLinkless(node)">
                              <span class="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400 text-[10px] font-sans font-medium">Linkless</span>
                            </template>
                            <template x-if="!isRelatedNodeLinkless(node) && node.destination_url && safeUrl(node.destination_url) !== '#'">
                              <a :href="safeUrl(node.destination_url)" target="_blank" rel="noopener noreferrer" class="text-slate-700 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white hover:underline block truncate" :title="node.destination_url" x-text="getRelatedNodeDomain(node) || '—'"></a>
                            </template>
                            <template x-if="!isRelatedNodeLinkless(node) && (!node.destination_url || safeUrl(node.destination_url) === '#')">
                              <span class="text-slate-600 dark:text-slate-300 block truncate" x-text="getRelatedNodeDomain(node) || '—'"></span>
                            </template>
                          </td>
                          <td class="py-2.5 px-4 text-right font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100 whitespace-nowrap" x-text="formatNumber(node.save_count)"></td>
                          <td class="py-2.5 px-4 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300 whitespace-nowrap" x-text="formatNumber(node.repins ?? node.repin_count)"></td>
                          <td class="py-2.5 px-4 text-right font-mono tabular-nums text-slate-600 dark:text-slate-300 whitespace-nowrap" x-text="formatUniversalAge(node.pin_created_at || node.created_at_pinterest || node.age_days)"></td>
                          <td class="py-2.5 px-4 text-right font-mono tabular-nums whitespace-nowrap">
                            <span class="inline-flex px-1.5 py-0.5 rounded text-[11px] font-semibold" :class="(getRelatedNodeVelocity(node) !== null && getRelatedNodeVelocity(node) > 0) ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400'" :title="node.velocity_source === 'verified_24h' ? 'Verified 24h velocity' : 'Daily save pace'" x-text="formatRelatedVelocity(getRelatedNodeVelocity(node))"></span>
                          </td>
                          <td class="py-2.5 px-4 text-right whitespace-nowrap">
                            <template x-if="isRelatedNodeTracked(node)">
                              <div class="inline-flex items-center justify-end gap-1.5">
                                <span class="px-2 py-0.5 rounded-md text-[10px] font-mono font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-400 dark:border-emerald-900 max-w-[170px] truncate" :title="getRelatedNodeTrackedBadge(node)" x-text="getRelatedNodeTrackedBadge(node)"></span>
                                <a :href="'/pin/' + encodeURIComponent(getRelatedNodeId(node))" class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 text-[11px] font-semibold transition">Inspect</a>
                              </div>
                            </template>
                            <template x-if="!isRelatedNodeTracked(node)">
                              <div class="inline-flex items-center justify-end gap-1.5">
                                <a :href="'https://www.pinterest.com/pin/' + encodeURIComponent(getRelatedNodeId(node)) + '/'" target="_blank" rel="noopener noreferrer" aria-label="Open candidate pin on Pinterest" title="Open on Pinterest" class="inline-flex items-center justify-center px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 text-[11px] font-medium transition">Pinterest</a>
                                <button type="button" @click="trackRelatedPin(node)" :disabled="isTrackingRelatedPin(getRelatedNodeId(node)) || isBulkTrackingRelated" class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-[11px] font-semibold transition cursor-pointer disabled:opacity-50 ${F}" x-text="isTrackingRelatedPin(getRelatedNodeId(node)) ? 'Tracking...' : '+ Track'"></button>
                              </div>
                            </template>
                          </td>
                        </tr>
                      </template>
                      <template x-if="getPaginatedRelatedNodes().length === 0">
                        <tr>
                          <td colspan="8" class="py-6 px-4 text-center text-xs text-slate-500 dark:text-slate-400">
                            <span>No extracted pins match the active filters.</span>
                            <button type="button" @click="resetRelatedFilters()" class="ml-2 underline font-semibold text-slate-700 dark:text-slate-200 cursor-pointer">Reset filters</button>
                          </td>
                        </tr>
                      </template>
                    </tbody>
                  </table>
                </div>

                <!-- Pagination Footer (25 per page) -->
                <div class="px-4 py-2.5 border-t border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 flex items-center justify-between gap-2 text-xs">
                  <span class="font-mono tabular-nums text-[11px] text-slate-600 dark:text-slate-300" x-text="getRelatedPageSummary()"></span>
                  <div class="flex items-center gap-1.5">
                    <button type="button" @click="prevRelatedPage()" :disabled="relatedPage <= 1" class="${PAGE_BTN}">Prev</button>
                    <span class="font-mono tabular-nums text-[11px] text-slate-600 dark:text-slate-300 px-1.5" x-text="'Page ' + Math.min(relatedPage, getRelatedTotalPages()) + ' / ' + getRelatedTotalPages()"></span>
                    <button type="button" @click="nextRelatedPage()" :disabled="relatedPage >= getRelatedTotalPages()" class="${PAGE_BTN}">Next</button>
                  </div>
                </div>
              </div>
            </div>
          </template>

          <!-- Reverse Edges (Discovered From Caller-Owned Seeds — Zero-404 Gated) -->
          <template x-if="(dossier?.related_pins?.reverse_edges || []).length > 0">
            <div class="p-4 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-xs space-y-3 text-xs">
              <div class="text-[10.5px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Discovered From Workspace Seed Pins</div>
              <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <template x-for="rev in (dossier?.related_pins?.reverse_edges || [])" :key="rev.seed_pin_id">
                  <a :href="rev.has_dossier ? ('/pin/' + encodeURIComponent(rev.seed_pin_id)) : ('https://www.pinterest.com/pin/' + encodeURIComponent(rev.seed_pin_id) + '/')" :target="rev.has_dossier ? null : '_blank'" :rel="rev.has_dossier ? null : 'noopener noreferrer'" class="flex items-center justify-between gap-2.5 p-2.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 hover:bg-slate-100 dark:hover:bg-slate-800 transition">
                    <div class="min-w-0">
                      <div class="font-semibold text-slate-900 dark:text-slate-100 truncate" x-text="decodeText(rev.seed_title || ('Seed #' + rev.seed_pin_id))"></div>
                      <div class="text-[10.5px] font-mono text-slate-500 dark:text-slate-400 mt-0.5" x-text="'#' + rev.seed_pin_id"></div>
                    </div>
                    <span class="font-mono tabular-nums text-[11px] font-semibold text-slate-700 dark:text-slate-300 shrink-0" x-text="rev.seed_save_count != null ? (formatNumber(rev.seed_save_count) + ' saves') : ''"></span>
                  </a>
                </template>
              </div>
            </div>
          </template>

          <!-- Empty State -->
          <template x-if="getAllRelatedNodes().length === 0 && (dossier?.related_pins?.reverse_edges || []).length === 0">
            <div class="p-8 rounded-2xl border border-dashed border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-center space-y-2 text-xs">
              <div class="font-semibold text-slate-900 dark:text-slate-100">No Related Pins Graph Data Yet</div>
              <p class="text-slate-500 dark:text-slate-400 max-w-md mx-auto">Launch a Related Pins graph crawl for this pin to discover related candidates, outbound domains, saves, and daily velocity.</p>
            </div>
          </template>
        </div>
  `;
}

export function getPinDetailsCampaignModalHtml() {
  return `
  <!-- Campaign Membership & Related Pin Graph Seed Modal -->
  <div x-show="v4CampaignModalOpen" @keydown.escape.window="v4CampaignModalOpen = false" class="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4" x-cloak>
    <div role="dialog" aria-modal="true" aria-labelledby="pin-campaign-modal-title" @click.away="v4CampaignModalOpen = false" class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl max-w-md w-full p-5 shadow-2xl space-y-4">
      <div class="flex items-center justify-between">
        <div class="flex items-center gap-2">
          <i data-lucide="folder-kanban" class="w-4 h-4 text-slate-600 dark:text-slate-300" aria-hidden="true"></i>
          <h3 id="pin-campaign-modal-title" class="text-sm font-semibold text-slate-900 dark:text-slate-100">Campaign Membership</h3>
        </div>
        <button type="button" @click="v4CampaignModalOpen = false" class="p-1 rounded-lg text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-white cursor-pointer ${F}" aria-label="Close Campaign Modal">
          <i data-lucide="x" class="w-4 h-4" aria-hidden="true"></i>
        </button>
      </div>

      <div class="space-y-2">
        <div class="flex items-center justify-between">
          <span class="text-[10px] font-mono uppercase tracking-wider text-slate-500 dark:text-slate-400">Workspace Campaigns</span>
          <span class="text-[10px] font-mono text-slate-600 dark:text-slate-300" x-text="uniqueTrackedCampaigns.length + ' assigned'"></span>
        </div>
        <template x-if="v4CampaignFolders.length > 0">
          <div class="space-y-1.5 max-h-56 overflow-y-auto pr-0.5">
            <template x-for="f in v4CampaignFolders" :key="f.id">
              <div class="flex items-center justify-between gap-2 px-3 py-2 rounded-xl border transition" :class="isFolderAssigned(f.id) ? 'border-slate-400 dark:border-slate-600 bg-slate-100/80 dark:bg-slate-800' : 'border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60'">
                <div class="flex items-center gap-2 min-w-0">
                  <span class="w-4 h-4 rounded flex items-center justify-center border shrink-0" :class="isFolderAssigned(f.id) ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900' : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700'">
                    <svg x-show="isFolderAssigned(f.id)" class="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>
                  </span>
                  <a :href="'/campaigns/' + f.id" class="text-xs font-semibold text-slate-900 dark:text-slate-100 hover:underline truncate" x-text="decodeText(f.name || ('Campaign #' + f.id))"></a>
                  <template x-if="getFolderMembership(f.id)">
                    <span class="px-1.5 py-0.5 rounded text-[9px] font-mono uppercase border shrink-0 bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300" x-text="formatCampaignSourceBadge(getFolderMembership(f.id))"></span>
                  </template>
                </div>
                <div class="shrink-0 flex items-center gap-1.5">
                  <template x-if="isFolderAssigned(f.id) && getFolderMembership(f.id)?.can_remove !== false">
                    <button type="button" @click="removePinFromCampaign(f.id, getFolderMembership(f.id)?.source_type || null)" :disabled="v4CampaignActionBusy" class="px-2 py-1 rounded-lg text-[11px] font-semibold text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 transition cursor-pointer disabled:opacity-40">Remove</button>
                  </template>
                  <template x-if="isFolderAssigned(f.id) && getFolderMembership(f.id)?.can_remove === false">
                    <a :href="'/campaigns/' + f.id" class="px-2 py-1 rounded-lg text-[11px] font-semibold text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 transition">Open</a>
                  </template>
                  <template x-if="!isFolderAssigned(f.id)">
                    <button type="button" @click="addPinToSpecificCampaign(f.id)" :disabled="v4CampaignActionBusy" class="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-slate-900 hover:bg-slate-800 text-white dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white transition cursor-pointer disabled:opacity-40">+ Add</button>
                  </template>
                </div>
              </div>
            </template>
          </div>
        </template>
        <template x-if="v4CampaignFolders.length === 0">
          <div class="text-xs text-slate-500 dark:text-slate-400 py-3 text-center border border-dashed border-slate-200 dark:border-slate-800 rounded-xl">No workspace campaigns found yet.</div>
        </template>
      </div>

      <div class="space-y-1.5">
        <label for="pin-seed-target-campaign" class="text-[10px] font-mono uppercase tracking-wider text-slate-500 dark:text-slate-400">Seed Target Campaign</label>
        <select id="pin-seed-target-campaign" x-model="v4SelectedFolderId" class="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs text-slate-900 dark:text-slate-100">
          <option value="">Select a campaign...</option>
          <template x-for="f in v4CampaignFolders" :key="f.id">
            <option :value="String(f.id)" x-text="formatCampaignSelectOption(f)"></option>
          </template>
        </select>
      </div>

      <div class="pt-3 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2">
        <div class="text-[11px] text-slate-500 dark:text-slate-400 leading-tight">Queue this pin as a related graph crawl seed in the selected campaign.</div>
        <button type="button" @click="queuePinAsGraphSeed()" :disabled="!v4SelectedFolderId || v4CampaignActionBusy" class="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100 text-[11px] font-semibold cursor-pointer disabled:opacity-40 inline-flex items-center gap-1.5 shrink-0 transition">
          <i data-lucide="git-branch" class="w-3 h-3" aria-hidden="true"></i>
          <span>Queue Graph Seed</span>
        </button>
      </div>
    </div>
  </div>
  `;
}
