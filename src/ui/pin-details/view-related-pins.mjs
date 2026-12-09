/**
 * Pin Details UI — Tab 4: Related Pins Graph & Campaign Membership Modal
 * (`src/ui/pin-details/view-related-pins.mjs`, <= 265 LOC)
 */

export function getPinDetailsRelatedPinsHtml() {
  return `
        <!-- TAB 4: RELATED PINS GRAPH -->
        <div
          id="pin-panel-related"
          role="tabpanel"
          aria-labelledby="pin-tab-related"
          x-show="activeTab === 'related'"
          class="space-y-4"
        >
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
              <span class="font-mono tabular-nums font-semibold text-slate-800 dark:text-slate-200" x-text="formatNumber(dossier?.related_pins?.total_related_pins || 0) + ' Extracted Pins'"></span>
              <template x-if="(dossier?.related_pins?.reverse_edges || []).length > 0">
                <span class="font-mono tabular-nums text-slate-500 dark:text-slate-400" x-text="'· ' + dossier.related_pins.reverse_edges.length + ' reverse'"></span>
              </template>
              <template x-if="dossier?.related_pins?.last_crawled_at">
                <span class="text-[11px] text-slate-500 dark:text-slate-400 font-mono" x-text="'· Crawled ' + formatShortDate(dossier.related_pins.last_crawled_at)"></span>
              </template>
            </div>

            <button
              type="button"
              @click="launchRelatedFleet()"
              :disabled="isLaunchingRelatedFleet"
              class="inline-flex h-9 items-center justify-center gap-1.5 px-3 rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold transition cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 shrink-0"
            >
              <i data-lucide="git-branch" class="w-3.5 h-3.5" aria-hidden="true"></i>
              <span x-text="isLaunchingRelatedFleet ? 'Dispatching...' : 'Launch Related Pins'"></span>
            </button>
          </div>

          <!-- Arbitrage Summary Strip: Extracted Pins vs Pre-Ranking Recall Pool -->
          <template x-if="dossier?.related_pins?.arbitrage_summary">
            <div class="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden shadow-xs">
              <div class="grid grid-cols-2 lg:grid-cols-6 divide-y lg:divide-y-0 lg:divide-x divide-slate-200 dark:divide-slate-800 text-xs">
                <div class="p-3.5">
                  <div class="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Extracted Pins</div>
                  <div class="text-base font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-0.5" x-text="formatNumber(dossier?.related_pins?.total_related_pins || 0)"></div>
                  <div class="text-[10px] text-slate-500 dark:text-slate-400 mt-0.5">Stored nodes below</div>
                </div>
                <div class="p-3.5">
                  <div class="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Pre-Ranking Recall Pool</div>
                  <div class="text-base font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-0.5" x-text="formatNumber(dossier.related_pins.arbitrage_summary.total_candidates)"></div>
                  <div class="text-[10px] text-slate-500 dark:text-slate-400 mt-0.5">Raw recall candidates</div>
                </div>
                <div class="p-3.5">
                  <div class="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">RecGPT</div>
                  <div class="text-base font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-0.5" x-text="formatNumber(dossier.related_pins.arbitrage_summary.recgpt_count)"></div>
                </div>
                <div class="p-3.5">
                  <div class="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">NavBoost</div>
                  <div class="text-base font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-0.5" x-text="formatNumber(dossier.related_pins.arbitrage_summary.navboost_count)"></div>
                </div>
                <div class="p-3.5">
                  <div class="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Fresh Pins (&lt;= 30d)</div>
                  <div class="text-base font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-0.5" x-text="formatNumber(dossier.related_pins.fresh_30d_count ?? dossier.related_pins.arbitrage_summary.fresh_candidate_count)"></div>
                </div>
                <div class="p-3.5">
                  <div class="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Commercial Gap</div>
                  <div class="text-base font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-0.5" x-text="dossier.related_pins.arbitrage_summary.commercial_gap_ratio != null ? (Number(dossier.related_pins.arbitrage_summary.commercial_gap_ratio).toFixed(0) + '%') : '—'"></div>
                </div>
              </div>
            </div>
          </template>

          <!-- Interactive Sort, Link Filter, Engine Filter, Search & Paginated Outgoing Nodes -->
          <template x-if="(dossier?.related_pins?.nodes || []).length > 0">
            <div class="space-y-3">
              <div class="p-3.5 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-xs flex flex-col lg:flex-row lg:items-center justify-between gap-2.5 text-xs">
                <div class="flex items-center gap-2 flex-wrap">
                  <input
                    type="text"
                    x-model="relatedSearchQuery"
                    @input="relatedPage = 1"
                    aria-label="Search related pins"
                    placeholder="Search title, domain, OCR..."
                    class="h-9 px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs text-slate-900 dark:text-slate-100 placeholder-slate-500 dark:placeholder-slate-400 focus:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 w-48 sm:w-56"
                  />
                  <div class="inline-flex items-center p-0.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-950 text-[11px] font-medium" role="group" aria-label="Link filter">
                    <button type="button" @click="relatedLinkFilter = 'all'; relatedPage = 1" class="px-2.5 py-1 rounded-lg transition cursor-pointer" :class="relatedLinkFilter === 'all' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'">All</button>
                    <button type="button" @click="relatedLinkFilter = 'direct'; relatedPage = 1" class="px-2.5 py-1 rounded-lg transition cursor-pointer" :class="relatedLinkFilter === 'direct' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'">Direct Link</button>
                    <button type="button" @click="relatedLinkFilter = 'linkless'; relatedPage = 1" class="px-2.5 py-1 rounded-lg transition cursor-pointer" :class="relatedLinkFilter === 'linkless' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'">Linkless</button>
                  </div>
                </div>

                <div class="flex items-center gap-2 flex-wrap">
                  <select
                    x-model="relatedEngineFilter"
                    @change="relatedPage = 1"
                    aria-label="Filter by engine"
                    class="h-9 px-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-medium text-slate-800 dark:text-slate-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 cursor-pointer"
                  >
                    <option value="all">All Engines</option>
                    <option value="recgpt">RecGPT</option>
                    <option value="navboost">NavBoost</option>
                    <option value="two_tower">Two-Tower</option>
                    <option value="randomwalk">RandomWalk</option>
                  </select>
                  <select
                    x-model="relatedSortBy"
                    @change="relatedPage = 1"
                    aria-label="Sort related pins"
                    class="h-9 px-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-medium text-slate-800 dark:text-slate-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 cursor-pointer"
                  >
                    <option value="saves">Sort: Saves</option>
                    <option value="repins">Sort: Re-pins</option>
                    <option value="age">Sort: Age</option>
                    <option value="velocity">Sort: 24h Velocity</option>
                  </select>
                </div>
              </div>

              <div class="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden shadow-xs">
                <div class="overflow-x-auto">
                  <table class="w-full text-left text-xs border-collapse">
                    <thead>
                      <tr class="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 text-slate-500 dark:text-slate-400 font-mono text-[10.5px] uppercase tracking-wider">
                        <th class="py-3 px-4">Related Pin</th>
                        <th class="py-3 px-4">Domain</th>
                        <th class="py-3 px-4 text-right">Saves</th>
                        <th class="py-3 px-4 text-right">Re-pins</th>
                        <th class="py-3 px-4 text-right">Age</th>
                        <th class="py-3 px-4 text-right">24h Vel</th>
                        <th class="py-3 px-4">Engine</th>
                        <th class="py-3 px-4 text-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody class="divide-y divide-slate-100 dark:divide-slate-800">
                      <template x-for="node in getPaginatedRelatedNodes()" :key="node.pin_id">
                        <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/60 transition">
                          <td class="py-2.5 px-4 max-w-[280px]">
                            <div class="flex items-center gap-2.5 min-w-0">
                              <div class="w-8 h-10 rounded-md overflow-hidden shrink-0 border border-slate-200 dark:border-slate-700" :style="'background-color: ' + safeColor(node.dominant_color, '#e2e8f0')">
                                <template x-if="node.image_url">
                                  <img :src="safeUrl(node.image_url)" :alt="decodeText(node.title || ('Pin ' + node.pin_id))" loading="lazy" class="w-full h-full object-cover" />
                                </template>
                              </div>
                              <div class="min-w-0">
                                <a
                                  :href="node.has_dossier ? ('/pin/' + encodeURIComponent(node.pin_id)) : ('https://www.pinterest.com/pin/' + encodeURIComponent(node.pin_id) + '/')"
                                  :target="node.has_dossier ? null : '_blank'"
                                  :rel="node.has_dossier ? null : 'noopener noreferrer'"
                                  class="font-semibold text-slate-900 dark:text-slate-100 hover:underline block truncate"
                                  x-text="decodeText(node.title || ('Pin #' + node.pin_id))"
                                ></a>
                                <template x-if="node.ocr_text">
                                  <div class="text-[10.5px] text-slate-500 dark:text-slate-400 truncate" x-text="'OCR: ' + decodeText(node.ocr_text)"></div>
                                </template>
                              </div>
                            </div>
                          </td>
                          <td class="py-2.5 px-4 font-mono text-[11px] text-slate-600 dark:text-slate-300 whitespace-nowrap" x-text="node.is_linkless ? 'Linkless' : (node.domain || '—')"></td>
                          <td class="py-2.5 px-4 text-right font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100 whitespace-nowrap" x-text="formatNumber(node.save_count)"></td>
                          <td class="py-2.5 px-4 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300 whitespace-nowrap" x-text="formatNumber(node.repins ?? node.repin_count)"></td>
                          <td class="py-2.5 px-4 text-right font-mono tabular-nums text-slate-600 dark:text-slate-300 whitespace-nowrap" x-text="formatUniversalAge(node.pin_created_at || node.created_at_pinterest || node.age_days)"></td>
                          <td class="py-2.5 px-4 text-right font-mono tabular-nums text-slate-600 dark:text-slate-300 whitespace-nowrap" x-text="node.daily_save_velocity != null ? ((Number(node.daily_save_velocity) > 0 ? '+' : '') + formatNumber(node.daily_save_velocity) + '/d') : '—'"></td>
                          <td class="py-2.5 px-4 whitespace-nowrap">
                            <span class="px-2 py-0.5 rounded-md text-[10px] font-mono bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700" x-text="node.provenance_engine || 'P2P'"></span>
                          </td>
                          <td class="py-2.5 px-4 text-right whitespace-nowrap">
                            <template x-if="node.has_dossier">
                              <a :href="'/pin/' + encodeURIComponent(node.pin_id)" class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 text-[11px] font-semibold transition">Inspect</a>
                            </template>
                            <template x-if="!node.has_dossier">
                              <div class="inline-flex items-center justify-end gap-1.5">
                                <a
                                  :href="'https://www.pinterest.com/pin/' + encodeURIComponent(node.pin_id) + '/'"
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  aria-label="Open candidate pin on Pinterest"
                                  title="Open on Pinterest"
                                  class="inline-flex items-center justify-center px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 text-[11px] font-medium transition"
                                >Pinterest</a>
                                <button
                                  type="button"
                                  @click="trackRelatedPin(node)"
                                  :disabled="isTrackingRelatedPin(node.pin_id)"
                                  class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-[11px] font-semibold transition cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                                  x-text="isTrackingRelatedPin(node.pin_id) ? 'Tracking...' : '+ Track'"
                                ></button>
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
                    <button
                      type="button"
                      @click="prevRelatedPage()"
                      :disabled="relatedPage <= 1"
                      class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 text-[11px] font-semibold transition cursor-pointer disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                    >Prev</button>
                    <span class="font-mono tabular-nums text-[11px] text-slate-600 dark:text-slate-300 px-1.5" x-text="'Page ' + Math.min(relatedPage, getRelatedTotalPages()) + ' / ' + getRelatedTotalPages()"></span>
                    <button
                      type="button"
                      @click="nextRelatedPage()"
                      :disabled="relatedPage >= getRelatedTotalPages()"
                      class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 text-[11px] font-semibold transition cursor-pointer disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                    >Next</button>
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
                  <a
                    :href="rev.has_dossier ? ('/pin/' + encodeURIComponent(rev.seed_pin_id)) : ('https://www.pinterest.com/pin/' + encodeURIComponent(rev.seed_pin_id) + '/')"
                    :target="rev.has_dossier ? null : '_blank'"
                    :rel="rev.has_dossier ? null : 'noopener noreferrer'"
                    class="flex items-center justify-between gap-2.5 p-2.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 hover:bg-slate-100 dark:hover:bg-slate-800 transition"
                  >
                    <div class="min-w-0">
                      <div class="font-semibold text-slate-900 dark:text-slate-100 truncate" x-text="decodeText(rev.seed_title || ('Seed #' + rev.seed_pin_id))"></div>
                      <div class="text-[10.5px] font-mono text-slate-500 dark:text-slate-400 mt-0.5" x-text="'#' + rev.seed_pin_id + ' · ' + (rev.provenance_engine || 'P2P')"></div>
                    </div>
                    <span class="font-mono tabular-nums text-[11px] font-semibold text-slate-700 dark:text-slate-300 shrink-0" x-text="rev.seed_save_count != null ? (formatNumber(rev.seed_save_count) + ' saves') : ''"></span>
                  </a>
                </template>
              </div>
            </div>
          </template>

          <!-- Empty State -->
          <template x-if="(dossier?.related_pins?.nodes || []).length === 0 && (dossier?.related_pins?.reverse_edges || []).length === 0">
            <div class="p-8 rounded-2xl border border-dashed border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-center space-y-2 text-xs">
              <div class="font-semibold text-slate-900 dark:text-slate-100">No Related Pins Graph Data Yet</div>
              <p class="text-slate-500 dark:text-slate-400 max-w-md mx-auto">Launch a Related Pins graph crawl for this pin to discover co-occurring candidates, OCR tokens, and arbitrage gaps in this workspace.</p>
            </div>
          </template>
        </div>
  `;
}

export function getPinDetailsCampaignModalHtml() {
  return `
  <!-- Campaign Membership & Related Pin Graph Seed Modal -->
  <div
    x-show="v4CampaignModalOpen"
    @keydown.escape.window="v4CampaignModalOpen = false"
    class="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4"
    x-cloak
  >
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="pin-campaign-modal-title"
      @click.away="v4CampaignModalOpen = false"
      class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl max-w-md w-full p-5 shadow-2xl space-y-4"
    >
      <div class="flex items-center justify-between">
        <div class="flex items-center gap-2">
          <i data-lucide="folder-kanban" class="w-4 h-4 text-slate-600 dark:text-slate-300" aria-hidden="true"></i>
          <h3 id="pin-campaign-modal-title" class="text-sm font-semibold text-slate-900 dark:text-slate-100">Campaign Membership</h3>
        </div>
        <button
          type="button"
          @click="v4CampaignModalOpen = false"
          class="p-1 rounded-lg text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-white cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
          aria-label="Close Campaign Modal"
        >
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
              <div
                class="flex items-center justify-between gap-2 px-3 py-2 rounded-xl border transition"
                :class="isFolderAssigned(f.id)
                  ? 'border-slate-400 dark:border-slate-600 bg-slate-100/80 dark:bg-slate-800'
                  : 'border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60'"
              >
                <div class="flex items-center gap-2 min-w-0">
                  <span
                    class="w-4 h-4 rounded flex items-center justify-center border shrink-0"
                    :class="isFolderAssigned(f.id)
                      ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900'
                      : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700'"
                  >
                    <svg x-show="isFolderAssigned(f.id)" class="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>
                  </span>
                  <a :href="'/campaigns/' + f.id" class="text-xs font-semibold text-slate-900 dark:text-slate-100 hover:underline truncate" x-text="decodeText(f.name || ('Campaign #' + f.id))"></a>
                  <template x-if="getFolderMembership(f.id)">
                    <span class="px-1.5 py-0.5 rounded text-[9px] font-mono uppercase border shrink-0 bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300"
                          x-text="formatCampaignSourceBadge(getFolderMembership(f.id))"></span>
                  </template>
                </div>
                <div class="shrink-0 flex items-center gap-1.5">
                  <template x-if="isFolderAssigned(f.id) && getFolderMembership(f.id)?.can_remove !== false">
                    <button
                      type="button"
                      @click="removePinFromCampaign(f.id, getFolderMembership(f.id)?.source_type || null)"
                      :disabled="v4CampaignActionBusy"
                      class="px-2 py-1 rounded-lg text-[11px] font-semibold text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 transition cursor-pointer disabled:opacity-40"
                    >
                      Remove
                    </button>
                  </template>
                  <template x-if="isFolderAssigned(f.id) && getFolderMembership(f.id)?.can_remove === false">
                    <a
                      :href="'/campaigns/' + f.id"
                      class="px-2 py-1 rounded-lg text-[11px] font-semibold text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 transition"
                    >
                      Open
                    </a>
                  </template>
                  <template x-if="!isFolderAssigned(f.id)">
                    <button
                      type="button"
                      @click="addPinToSpecificCampaign(f.id)"
                      :disabled="v4CampaignActionBusy"
                      class="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-slate-900 hover:bg-slate-800 text-white dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white transition cursor-pointer disabled:opacity-40"
                    >
                      + Add
                    </button>
                  </template>
                </div>
              </div>
            </template>
          </div>
        </template>
        <template x-if="v4CampaignFolders.length === 0">
          <div class="text-xs text-slate-500 dark:text-slate-400 py-3 text-center border border-dashed border-slate-200 dark:border-slate-800 rounded-xl">
            No workspace campaigns found yet.
          </div>
        </template>
      </div>

      <div class="space-y-1.5">
        <label for="pin-seed-target-campaign" class="text-[10px] font-mono uppercase tracking-wider text-slate-500 dark:text-slate-400">Seed Target Campaign</label>
        <select
          id="pin-seed-target-campaign"
          x-model="v4SelectedFolderId"
          class="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs text-slate-900 dark:text-slate-100"
        >
          <option value="">Select a campaign...</option>
          <template x-for="f in v4CampaignFolders" :key="f.id">
            <option :value="String(f.id)" x-text="formatCampaignSelectOption(f)"></option>
          </template>
        </select>
      </div>

      <div class="pt-3 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2">
        <div class="text-[11px] text-slate-500 dark:text-slate-400 leading-tight">
          Queue this pin as a related graph crawl seed in the selected campaign.
        </div>
        <button
          type="button"
          @click="queuePinAsGraphSeed()"
          :disabled="!v4SelectedFolderId || v4CampaignActionBusy"
          class="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100 text-[11px] font-semibold cursor-pointer disabled:opacity-40 inline-flex items-center gap-1.5 shrink-0 transition"
        >
          <i data-lucide="git-branch" class="w-3 h-3" aria-hidden="true"></i>
          <span>Queue Graph Seed</span>
        </button>
      </div>
    </div>
  </div>
  `;
}
