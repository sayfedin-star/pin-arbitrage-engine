/**
 * src/ui/newborn/newborn-results-table.mjs
 *
 * Tab 3: Golden Pins Results (`activeView === 'results'`)
 * Bound to `GET /api/newborn/candidates` and `POST /api/newborn/promote` (pins only).
 * Replaces `newborn-candidates-and-rookies.mjs` with zero rookie/crossover residue.
 */

export function getNewbornResultsTableHtml({ folderId = '' } = {}) {
  const isCampaignScoped = Boolean(String(folderId || '').trim());
  return `
    <template x-if="activeView === 'results'">
      <section id="panel-discover-results" role="tabpanel" aria-labelledby="tab-discover-results" class="space-y-4">

        <!-- Filter Toolbar & Bulk Selection Bar -->
        <div class="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-3.5 shadow-2xs space-y-3">
          <div class="flex flex-col md:flex-row md:items-center justify-between gap-2.5">
            <div class="flex items-center gap-2 flex-wrap shrink-0">
              <template x-if="activeRunId">
                <div class="inline-flex items-center gap-2 px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs">
                  <span class="font-semibold text-slate-900 dark:text-slate-100 font-mono tabular-nums" x-text="'Hunt #' + activeRunId"></span>
                  <button type="button" @click="clearRunScope()" class="text-[11px] font-semibold text-slate-600 dark:text-slate-300 hover:underline cursor-pointer">Show all hunts</button>
                </div>
              </template>
              <template x-if="!activeRunId">
                <span class="text-xs font-semibold text-slate-700 dark:text-slate-200">${isCampaignScoped ? 'Campaign Golden Pins' : 'All Discovered Golden Pins'}</span>
              </template>
              <template x-if="filters.annotation">
                <button type="button" @click="selectAnnotationFilter(filters.annotation)"
                        class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 text-[11px] font-semibold cursor-pointer">
                  <span x-text="'Tag: ' + decodeText(filters.annotation)"></span>
                  <i data-lucide="x" class="w-3 h-3" aria-hidden="true"></i>
                </button>
              </template>
            </div>

            <div class="flex flex-wrap items-center gap-2">
              <div class="inline-flex items-center rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-950 p-0.5 text-xs" role="group" aria-label="Filter by outbound link status">
                <button type="button" @click="setLinkFilter('all')"
                        class="px-2 py-0.5 rounded-md font-medium transition-colors cursor-pointer"
                        :class="filters.linkFilter === 'all' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400'">All</button>
                <button type="button" @click="setLinkFilter('linkless')"
                        class="px-2 py-0.5 rounded-md font-medium transition-colors cursor-pointer"
                        :class="filters.linkFilter === 'linkless' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400'">No Link</button>
                <button type="button" @click="setLinkFilter('linked')"
                        class="px-2 py-0.5 rounded-md font-medium transition-colors cursor-pointer"
                        :class="filters.linkFilter === 'linked' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400'">Has Link</button>
              </div>

              <select x-model="filters.surface" @change="onCandidateFilterChange()" aria-label="Filter by discovery source"
                      class="px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-xs text-slate-700 dark:text-slate-200 cursor-pointer">
                <option value="">Source: All</option>
                <option value="pin_serp_capsules">Search</option>
                <option value="boards">Boards</option>
                <option value="ideas_feeds">Idea Page</option>
                <option value="home_feed">Home Feed</option>
                <option value="related_pin_snowball">Related Pins</option>
              </select>

              <select x-model="filters.repinFilter" @change="onCandidateFilterChange()" aria-label="Filter by pin type"
                      class="px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-xs text-slate-700 dark:text-slate-200 cursor-pointer">
                <option value="">Type: All</option>
                <option value="original">Original</option>
                <option value="repin">Repin</option>
              </select>

              <input type="search" x-model="filters.search" @input.debounce.300ms="onCandidateFilterChange()"
                     aria-label="Filter results by title, domain, or board" placeholder="Filter title, domain..."
                     class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-xs text-slate-900 dark:text-slate-100 w-36 sm:w-44 focus:outline-none focus:ring-2 focus:ring-slate-500" />

              <select x-model="filters.sort" @change="loadCandidates(true)" aria-label="Sort Golden Pins"
                      class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-xs font-medium text-slate-700 dark:text-slate-200 cursor-pointer">
                <option value="repins">Sort: Re-pins (High)</option>
                <option value="repins_asc">Sort: Re-pins (Low)</option>
                <option value="cluster_hits">Sort: Cluster Hits</option>
                <option value="fresh">Sort: Age (Youngest)</option>
                <option value="age_desc">Sort: Age (Oldest)</option>
                <option value="repin_per_day">Sort: Re-pins / day</option>
                <option value="saves">Sort: Saves</option>
              </select>

              <button type="button" @click="exportAllCsv()" :disabled="candidates.length === 0 || isExportingCsv"
                      class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 disabled:opacity-50 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer">
                <i data-lucide="download" class="w-3.5 h-3.5" aria-hidden="true"></i>
                <span x-text="isExportingCsv ? 'Exporting...' : 'Export CSV'">Export CSV</span>
              </button>
            </div>
          </div>

          <!-- Bulk Actions -->
          <template x-if="selectedPinIds.length > 0">
            <div class="flex flex-wrap items-center justify-between gap-2 pt-2.5 border-t border-slate-100 dark:border-slate-800">
              <div class="flex items-center gap-2 text-xs font-semibold text-slate-800 dark:text-slate-200">
                <span class="px-2 py-0.5 rounded-md bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 font-mono tabular-nums" x-text="selectedPinIds.length + ' selected'"></span>
                <button type="button" @click="selectedPinIds = []" class="text-slate-500 hover:underline font-normal cursor-pointer">Clear</button>
              </div>
              <div class="flex flex-wrap items-center gap-2">
                <button type="button" @click="scrollRelatedPins(selectedPinIds)"
                        class="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer">
                  Scroll Related
                </button>
                <button type="button" @click="pullAccountReach(selectedPinIds)" :disabled="isPullingBulkAccounts"
                        class="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 disabled:opacity-50 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer"
                        x-text="isPullingBulkAccounts ? 'Pulling...' : 'Pull Account Reach'"></button>
                <div class="inline-flex items-center gap-1.5 pl-1 border-l border-slate-200 dark:border-slate-800">
                  <select x-model="targetCampaignFolderId" @change="handleCampaignDropdownChange('target', $event.target.value)" aria-label="Target campaign folder"
                          class="px-2 py-1.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-xs text-slate-700 dark:text-slate-200 max-w-[175px]">
                    <option value="">Campaign...</option>
                    <template x-for="f in foldersList" :key="f.id">
                      <option :value="String(f.id)" x-text="decodeText(f.name)"></option>
                    </template>
                    <option value="__create_new__">+ Create New Campaign...</option>
                  </select>
                  <button type="button" @click="sendSelectedNewbornPinsToCampaign()"
                          :disabled="isSendingToCampaign || !targetCampaignFolderId || targetCampaignFolderId === '__create_new__'"
                          class="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 disabled:opacity-50 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer"
                          x-text="isSendingToCampaign ? 'Sending...' : 'Send to Campaign'"></button>
                </div>
                <button type="button" @click="openPromoteModal(selectedPinIds)"
                        class="px-3 py-1.5 rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold cursor-pointer">
                  Track Daily
                </button>
                <button type="button" @click="stagePins(selectedPinIds, 'discarded')"
                        class="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer">
                  Discard
                </button>
              </div>
            </div>
          </template>
        </div>

        <template x-if="!isLoading && candidates.length === 0">
          <div class="bg-white dark:bg-slate-900 rounded-2xl border border-dashed border-slate-300 dark:border-slate-700 p-10 text-center space-y-2">
            <h2 class="text-sm font-semibold text-slate-900 dark:text-slate-100">No Golden Pins in this view yet</h2>
            <p class="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto">
              Enter a seed keyword above or select keywords from Trends Explorer or 4-Source Cluster Builder, then launch a hunt from the omnibar or Cluster Builder basket bar.
            </p>
          </div>
        </template>

        <template x-if="isLoading && candidates.length === 0">
          <div class="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-6 space-y-3 animate-pulse">
            <div class="h-12 w-full rounded bg-slate-100 dark:bg-slate-800"></div>
            <div class="h-12 w-full rounded bg-slate-100 dark:bg-slate-800"></div>
          </div>
        </template>

        <!-- Golden Pins Table -->
        <template x-if="candidates.length > 0">
          <div class="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-2xs overflow-hidden">
            <div class="overflow-x-auto">
              <table class="w-full text-left border-collapse">
                <thead>
                  <tr class="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-[11px] uppercase tracking-wider text-slate-500 dark:text-slate-400">
                    <th class="py-3 pl-3 pr-1.5 w-8">
                      <input type="checkbox" :checked="candidates.length > 0 && selectedPinIds.length === candidates.length"
                             @change="toggleSelectAllPins($event.target.checked)" aria-label="Select all Golden Pins"
                             class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-500 cursor-pointer" />
                    </th>
                    <th class="py-3 px-2.5 font-semibold min-w-[220px]">Pin &amp; Destination</th>
                    <th class="py-3 px-2.5 font-semibold whitespace-nowrap">
                      <button type="button" @click="toggleColumnSort('age')" class="inline-flex items-center gap-1 uppercase tracking-wider cursor-pointer hover:text-slate-900 dark:hover:text-slate-100">
                        <span>Pin Age</span>
                      </button>
                    </th>
                    <th class="py-3 px-2.5 font-semibold whitespace-nowrap">
                      <button type="button" @click="toggleColumnSort('repins')" class="inline-flex items-center gap-1 uppercase tracking-wider cursor-pointer hover:text-slate-900 dark:hover:text-slate-100">
                        <span>Re-pins &amp; Velocity</span>
                      </button>
                    </th>
                    <th class="py-3 px-2.5 font-semibold min-w-[170px]">Annotations</th>
                    <th class="py-3 px-2.5 font-semibold whitespace-nowrap">Source</th>
                    <th class="py-3 px-2.5 font-semibold whitespace-nowrap">Account</th>
                    <th class="py-3 pl-2 pr-4 font-semibold text-right whitespace-nowrap">Actions</th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                  <template x-for="pin in candidates" :key="pin.pin_id">
                    <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 align-top transition-colors">
                      <td class="py-3 pl-3 pr-1.5">
                        <input type="checkbox" :value="pin.pin_id" :checked="selectedPinIds.includes(pin.pin_id)"
                               @change="togglePinSelection(pin.pin_id)" :aria-label="'Select pin ' + pin.pin_id"
                               class="mt-1 rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-500 cursor-pointer" />
                      </td>
                      <td class="py-3 px-2.5">
                        <div class="flex items-start gap-2.5 min-w-0">
                          <button type="button" @click="openDossier(pin.pin_id)" aria-label="Preview pin details"
                                  class="w-12 h-16 rounded-lg overflow-hidden bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 shrink-0 cursor-pointer">
                            <template x-if="pin.image_url">
                              <img :src="safeUrl(pin.image_url)" :alt="decodeText(pin.title || 'Pin thumbnail')" width="48" height="64" loading="lazy"
                                   onerror="window.handlePinImgError && window.handlePinImgError(this)" class="w-full h-full object-cover" />
                            </template>
                            <template x-if="!pin.image_url">
                              <span class="flex items-center justify-center w-full h-full text-[10px] font-mono text-slate-500 dark:text-slate-400">PIN</span>
                            </template>
                          </button>
                          <div class="min-w-0 space-y-1">
                            <button type="button" @click="openDossier(pin.pin_id)"
                                    class="text-left font-semibold text-slate-900 dark:text-slate-100 hover:underline line-clamp-2 leading-snug cursor-pointer"
                                    x-text="decodeText(pin.title || ('Pin #' + pin.pin_id))"></button>
                            <div class="flex items-center gap-1.5 flex-wrap">
                              <template x-if="pin.is_linkless">
                                <span class="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 text-[10px] font-mono font-semibold">No Link</span>
                              </template>
                              <template x-if="!pin.is_linkless && pin.clean_domain">
                                <a :href="safeUrl(pin.destination_url || ('https://' + encodeURIComponent(String(pin.clean_domain || '').trim())))"
                                   target="_blank" rel="noopener noreferrer"
                                   class="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:underline text-[11px] font-mono truncate max-w-[170px]"
                                   x-text="pin.clean_domain"></a>
                              </template>
                              <a :href="buildPinDetailsHref(pin.pin_id)" class="text-[11px] font-mono font-semibold text-slate-600 dark:text-slate-300 hover:underline">Dossier</a>
                              <a :href="'https://www.pinterest.com/pin/' + encodeURIComponent(pin.pin_id) + '/'" target="_blank" rel="noopener noreferrer"
                                 class="text-[11px] font-mono text-slate-500 hover:underline">Pinterest</a>
                            </div>
                          </div>
                        </div>
                      </td>
                      <td class="py-3 px-2.5 whitespace-nowrap">
                        <span class="inline-flex items-center px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 text-slate-900 dark:text-slate-100 text-xs font-mono tabular-nums font-semibold"
                              x-text="formatRootAge(pin.age_days)"></span>
                        <div class="text-[10px] font-mono tabular-nums text-slate-500 dark:text-slate-400 mt-1" x-text="formatUtcDateOnly(pin.created_at_pinterest) || '—'"></div>
                      </td>
                      <td class="py-3 px-2.5 whitespace-nowrap font-mono tabular-nums">
                        <div class="text-sm font-bold text-slate-900 dark:text-slate-100" x-text="formatNullableCount(pin.repin_count)"></div>
                        <template x-if="pin.repin_per_day != null">
                          <div class="text-[11px] font-semibold inline-block px-1.5 py-0.5 rounded mt-0.5"
                               :class="Number(pin.repin_per_day) > 0 ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400'"
                               x-text="formatVelocity(pin.repin_per_day)"></div>
                        </template>
                        <template x-if="pin.repin_per_day == null">
                          <div class="text-[11px] text-slate-500 dark:text-slate-400">—</div>
                        </template>
                        <div class="text-[10px] text-slate-500 dark:text-slate-400 mt-0.5" x-text="'Saves: ' + formatNullableCount(pin.save_count)"></div>
                      </td>
                      <td class="py-3 px-2.5">
                        <div class="flex flex-wrap items-center gap-1 max-w-[205px]">
                          <template x-for="tag in getVisiblePinAnnotationNames(pin, 3)" :key="tag">
                            <button type="button" @click="selectAnnotationFilter(tag)"
                                    class="px-2 py-0.5 rounded-md text-[11px] border transition-colors cursor-pointer truncate max-w-[155px]"
                                    :class="filters.annotation && filters.annotation.toLowerCase() === tag.toLowerCase() ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900 font-semibold' : 'bg-slate-50 dark:bg-slate-950 border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300'"
                                    x-text="decodeText(tag)"></button>
                          </template>
                          <template x-if="getHiddenPinAnnotationCount(pin, 3) > 0">
                            <button type="button" @click.stop="togglePinAnnotations(pin.pin_id)"
                                    class="px-1.5 py-0.5 rounded-md text-[10px] font-mono tabular-nums bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 cursor-pointer"
                                    x-text="isPinAnnotationsExpanded(pin.pin_id) ? 'Less' : ('+' + getHiddenPinAnnotationCount(pin, 3))"></button>
                          </template>
                          <template x-if="extractPinAnnotationNames(pin).length === 0">
                            <span class="text-[11px] font-mono text-slate-500 dark:text-slate-400">—</span>
                          </template>
                        </div>
                      </td>
                      <td class="py-3 px-2.5">
                        <div class="flex items-center gap-1 flex-wrap max-w-[150px]">
                          <template x-for="surf in getPinDisplaySurfaces(pin)" :key="surf">
                            <span class="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 text-[10px] font-semibold" x-text="formatSurfaceLabel(surf)"></span>
                          </template>
                        </div>
                        <template x-if="pin.seed_query">
                          <a :href="buildKeywordHref(pin.seed_query)"
                             class="block text-[11px] text-slate-600 dark:text-slate-300 hover:underline truncate max-w-[145px] mt-1"
                             x-text="decodeText(pin.seed_query)"></a>
                        </template>
                        <template x-if="pin.discovery_board_name && formatBoardUrl(pin.discovery_board_url || pin.board_url)">
                          <a :href="safeUrl(formatBoardUrl(pin.discovery_board_url || pin.board_url))" target="_blank" rel="noopener noreferrer"
                             class="block text-[11px] text-slate-600 dark:text-slate-300 hover:underline truncate max-w-[145px] mt-1"
                             x-text="decodeText(pin.discovery_board_name)"></a>
                        </template>
                      </td>
                      <td class="py-3 px-2.5 whitespace-nowrap">
                        <template x-if="pin.creator_monthly_reach != null || pin.creator_profile_views != null">
                          <div class="space-y-0.5 max-w-[130px]">
                            <div class="font-semibold text-slate-800 dark:text-slate-200 truncate" x-text="pin.effective_creator_username ? ('@' + pin.effective_creator_username) : 'Creator'"></div>
                            <div class="text-[11px] font-mono tabular-nums text-slate-700 dark:text-slate-300" x-text="'Audience: ' + formatReach(pin.creator_monthly_reach)"></div>
                            <div class="text-[10px] font-mono tabular-nums text-slate-500 dark:text-slate-400" x-text="'Impr: ' + formatReach(pin.creator_profile_views)"></div>
                          </div>
                        </template>
                        <template x-if="pin.creator_monthly_reach == null && pin.creator_profile_views == null">
                          <span class="text-[11px] font-mono text-slate-500 dark:text-slate-400" x-text="pin.effective_creator_username ? ('@' + pin.effective_creator_username) : '—'"></span>
                        </template>
                      </td>
                      <td class="py-3 pl-2 pr-4 text-right whitespace-nowrap">
                        <div class="inline-flex items-center justify-end gap-1.5">
                          <button type="button" @click="scrollRelatedPins([pin.pin_id])" title="Scroll Related Pins" aria-label="Scroll Related Pins"
                                  class="w-8 h-8 inline-flex items-center justify-center rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 cursor-pointer">
                            <i data-lucide="git-branch" class="w-3.5 h-3.5" aria-hidden="true"></i>
                          </button>
                          <button type="button" @click="openPromoteModal([pin.pin_id])" title="Track Daily" aria-label="Track Daily"
                                  class="w-8 h-8 inline-flex items-center justify-center rounded-lg transition-colors cursor-pointer"
                                  :class="pin.stage === 'promoted' ? 'bg-slate-100 dark:bg-slate-800 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200' : 'bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white'">
                            <i data-lucide="bookmark-plus" class="w-3.5 h-3.5" aria-hidden="true"></i>
                          </button>
                          <button type="button" @click="pullAccountReach([pin.pin_id])" :disabled="Boolean(pullingAccountPins[pin.pin_id])"
                                  title="Pull Account Reach" aria-label="Pull Account Reach"
                                  class="w-8 h-8 inline-flex items-center justify-center rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 disabled:opacity-50 text-slate-700 dark:text-slate-200 cursor-pointer">
                            <i data-lucide="user-check" class="w-3.5 h-3.5" aria-hidden="true"></i>
                          </button>
                        </div>
                      </td>
                    </tr>
                  </template>
                </tbody>
              </table>
            </div>
            <div class="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-xs text-slate-600 dark:text-slate-400">
              <span class="font-mono tabular-nums" x-text="'Showing ' + candidatesRangeStart() + '–' + candidatesRangeEnd() + ' of ' + candidatesTotal"></span>
              <div class="flex items-center gap-2">
                <select x-model.number="candidatesPageSize" @change="changeCandidatesPageSize()" aria-label="Rows per page"
                        class="px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-xs text-slate-700 dark:text-slate-200">
                  <option value="50">50 / page</option>
                  <option value="100">100 / page</option>
                  <option value="200">200 / page</option>
                </select>
                <button type="button" @click="prevCandidatesPage()" :disabled="!hasPrevCandidatesPage()"
                        class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 disabled:opacity-40 text-slate-700 dark:text-slate-200 cursor-pointer">Prev</button>
                <button type="button" @click="nextCandidatesPage()" :disabled="!hasNextCandidatesPage()"
                        class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 disabled:opacity-40 text-slate-700 dark:text-slate-200 cursor-pointer">Next</button>
              </div>
            </div>
          </div>
        </template>

      </section>
    </template>
  `;
}
