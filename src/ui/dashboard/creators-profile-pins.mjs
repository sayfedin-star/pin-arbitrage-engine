/**
 * Account Studio — Tab 2: Account Pins (`All Account Pins` ⟷ `Tracked Daily`)
 * Single 2-way segmented toggle + compact 2-row Power Filter Bar +
 * Gmail-style `Select All Filtered (N pins)` banner -> `POST /api/creators/tracked-pins/bulk`.
 */
export function renderCreatorsProfilePins() {
  return `          <!-- TAB 2: ACCOUNT PINS -->
          <div id="creator-panel-all_pins" role="tabpanel" aria-labelledby="creator-tab-all_pins" x-show="activeCreatorTab === 'all_pins'" class="space-y-4">

            <!-- Header & Single 2-Way Segmented Toggle -->
            <div class="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 space-y-3.5">
              <div class="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                <div class="flex flex-wrap items-center gap-2.5">
                  <!-- Single 2-Way Segmented Toggle -->
                  <div class="inline-flex items-center gap-1 p-1 rounded-xl bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs font-semibold">
                    <button type="button" @click="switchAccountPinsMode('all')"
                            class="px-3.5 py-1.5 rounded-lg transition cursor-pointer inline-flex items-center gap-2"
                            :class="creatorPinsViewMode === 'all' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">
                      <span>All Account Pins</span>
                      <span class="px-1.5 py-0.5 rounded text-[10px] font-mono tabular-nums"
                            :class="creatorPinsViewMode === 'all' ? 'bg-white/15 text-white dark:bg-slate-900/15 dark:text-slate-900' : 'bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300'"
                            x-text="formatNumber(activeCreatorCatalogTotal || activeCreatorAllPinsTotal || 0)"></span>
                    </button>
                    <button type="button" @click="switchAccountPinsMode('tracked')"
                            class="px-3.5 py-1.5 rounded-lg transition cursor-pointer inline-flex items-center gap-2"
                            :class="creatorPinsViewMode === 'tracked' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">
                      <span>Tracked Daily</span>
                      <span class="px-1.5 py-0.5 rounded text-[10px] font-mono tabular-nums"
                            :class="creatorPinsViewMode === 'tracked' ? 'bg-white/15 text-white dark:bg-slate-900/15 dark:text-slate-900' : 'bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300'"
                            x-text="formatNumber(activeCreatorTrackedPinsTotal || 0)"></span>
                    </button>
                  </div>

                  <!-- Workspace Tracking Pool & Mode Pill -->
                  <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-[11px] font-mono tabular-nums text-slate-700 dark:text-slate-300">
                    <i data-lucide="activity" class="w-3 h-3 shrink-0" aria-hidden="true"></i>
                    <span x-text="'Daily Velocity Pool: ' + formatNumber(activeCreatorTrackedPinsTotal || 0) + ' active pins · 24h Pidgets refresh'"></span>
                  </span>
                  <span class="px-2 py-0.5 rounded-md text-[10px] font-semibold border"
                        :class="hasActiveCreatorFullSweep()
                          ? 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700'
                          : 'bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-800/60'"
                        x-text="hasActiveCreatorFullSweep() ? 'Full Sweep Catalog' : 'Metrics Only — SERP/Manual Pins Only'"></span>
                </div>

                <div class="flex items-center gap-2">
                  <button type="button" x-show="creatorPinsViewMode === 'tracked' && activeCreatorTrackedPins.length > 0"
                          @click="clearAllTrackedPins()"
                          class="px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-300 transition cursor-pointer">
                    Clear All Tracked
                  </button>
                  <button type="button" @click="creatorPinsViewMode === 'tracked' ? fetchCreatorTrackedPins() : fetchCreatorAllPins()"
                          class="px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-300 transition inline-flex items-center gap-1.5 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
                    <i data-lucide="refresh-cw" class="w-3.5 h-3.5" :class="(isLoadingAllPins || isLoadingTrackedPins) ? 'animate-spin' : ''" aria-hidden="true"></i>
                    <span>Refresh</span>
                  </button>
                </div>
              </div>

              <!-- Compact 2-Row Power Filter Bar (All Account Pins Mode) -->
              <div x-show="creatorPinsViewMode === 'all'" class="space-y-2.5 pt-3 border-t border-slate-200 dark:border-slate-800">
                <!-- Row 1: Search, Board, Link State, Sort, Reset -->
                <div class="flex flex-wrap items-center gap-2">
                  <div class="relative flex-1 min-w-[200px]">
                    <i data-lucide="search" class="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" aria-hidden="true"></i>
                    <input type="text" x-model="creatorAllPinSearch"
                           @input.debounce.350ms="activeCreatorAllPinsPage = 1; selectAllFilteredMode = false; fetchCreatorAllPins()"
                           aria-label="Search account pins"
                           placeholder="Search pin title, description, or domain..."
                           class="w-full h-9 pl-8 pr-3 text-xs rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-500" />
                  </div>

                  <select x-model="creatorAllPinBoard"
                          @change="activeCreatorAllPinsPage = 1; selectAllFilteredMode = false; fetchCreatorAllPins()"
                          aria-label="Filter by board"
                          class="h-9 px-3 text-xs rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-slate-800 dark:text-slate-200 cursor-pointer max-w-[180px]">
                    <option value="">All Boards</option>
                    <template x-for="b in activeCreatorAllPinsBoards" :key="typeof b === 'object' && b !== null ? b.board_name : b">
                      <option :value="typeof b === 'object' && b !== null ? b.board_name : b"
                              x-text="typeof b === 'object' && b !== null ? (decodeText(b.board_name) + ' (' + (b.count || 0) + ')') : decodeText(b)"></option>
                    </template>
                  </select>

                  <!-- All | Has Link | Linkless -->
                  <div class="inline-flex items-center p-0.5 rounded-xl bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs font-semibold">
                    <button type="button" @click="pinFilterLinkState = 'all'; activeCreatorAllPinsPage = 1; selectAllFilteredMode = false; fetchCreatorAllPins()"
                            class="px-2.5 py-1 rounded-lg transition cursor-pointer"
                            :class="pinFilterLinkState === 'all' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400'">All</button>
                    <button type="button" @click="pinFilterLinkState = 'linked'; activeCreatorAllPinsPage = 1; selectAllFilteredMode = false; fetchCreatorAllPins()"
                            class="px-2.5 py-1 rounded-lg transition cursor-pointer"
                            :class="pinFilterLinkState === 'linked' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400'">Has Link</button>
                    <button type="button" @click="pinFilterLinkState = 'linkless'; activeCreatorAllPinsPage = 1; selectAllFilteredMode = false; fetchCreatorAllPins()"
                            class="px-2.5 py-1 rounded-lg transition cursor-pointer"
                            :class="pinFilterLinkState === 'linkless' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400'">Linkless</button>
                  </div>

                  <select x-model="creatorAllPinSort"
                          @change="activeCreatorAllPinsPage = 1; fetchCreatorAllPins()"
                          aria-label="Sort pins"
                          class="h-9 px-3 text-xs rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-slate-800 dark:text-slate-200 cursor-pointer">
                    <option value="saves_desc">Highest Saves</option>
                    <option value="velocity_desc">24h Velocity ↓</option>
                    <option value="repins_desc">Highest Repins</option>
                    <option value="created_desc">Newest Pin</option>
                    <option value="created_asc">Oldest Pin</option>
                  </select>

                  <button type="button" @click="resetAccountPinFilters()"
                          class="h-9 px-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-semibold text-slate-600 dark:text-slate-300 transition cursor-pointer">
                    Reset
                  </button>
                </div>

                <!-- Row 2: Pin Age (min/max + <=7d/<=30d/<=90d chips), Saves, Repins, 24h Velocity -->
                <div class="flex flex-wrap items-center gap-2 text-xs">
                  <div class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950">
                    <span class="text-[11px] font-semibold text-slate-500 dark:text-slate-400">Pin Age (d)</span>
                    <input type="number" min="0" x-model="pinFilterMinAge" @input.debounce.350ms="activeCreatorAllPinsPage = 1; selectAllFilteredMode = false; fetchCreatorAllPins()" aria-label="Minimum pin age in days" placeholder="Min"
                           class="w-14 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg px-2 py-0.5 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100 focus:outline-none" />
                    <span class="text-slate-400">–</span>
                    <input type="number" min="0" x-model="pinFilterMaxAge" @input.debounce.350ms="activeCreatorAllPinsPage = 1; selectAllFilteredMode = false; fetchCreatorAllPins()" aria-label="Maximum pin age in days" placeholder="Max"
                           class="w-14 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg px-2 py-0.5 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100 focus:outline-none" />
                    <div class="inline-flex items-center gap-1 pl-1 border-l border-slate-200 dark:border-slate-800">
                      <button type="button" @click="applyPinAgePreset(7)" class="px-1.5 py-0.5 rounded font-mono text-[10px] font-semibold transition cursor-pointer" :class="String(pinFilterMaxAge) === '7' && !pinFilterMinAge ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:bg-slate-200 dark:hover:bg-slate-800'">≤7d</button>
                      <button type="button" @click="applyPinAgePreset(30)" class="px-1.5 py-0.5 rounded font-mono text-[10px] font-semibold transition cursor-pointer" :class="String(pinFilterMaxAge) === '30' && !pinFilterMinAge ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:bg-slate-200 dark:hover:bg-slate-800'">≤30d</button>
                      <button type="button" @click="applyPinAgePreset(90)" class="px-1.5 py-0.5 rounded font-mono text-[10px] font-semibold transition cursor-pointer" :class="String(pinFilterMaxAge) === '90' && !pinFilterMinAge ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:bg-slate-200 dark:hover:bg-slate-800'">≤90d</button>
                    </div>
                  </div>

                  <div class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950">
                    <span class="text-[11px] font-semibold text-slate-500 dark:text-slate-400">Saves ≥</span>
                    <input type="number" min="0" x-model="pinFilterMinSaves"
                           @input.debounce.350ms="creatorAllPinMinSaves = Number(pinFilterMinSaves || 0); activeCreatorAllPinsPage = 1; selectAllFilteredMode = false; fetchCreatorAllPins()"
                           aria-label="Minimum saves" placeholder="0"
                           class="w-16 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg px-2 py-0.5 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100 focus:outline-none" />
                  </div>

                  <div class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950">
                    <span class="text-[11px] font-semibold text-slate-500 dark:text-slate-400">Repins ≥</span>
                    <input type="number" min="0" x-model="pinFilterMinRepins" @input.debounce.350ms="activeCreatorAllPinsPage = 1; selectAllFilteredMode = false; fetchCreatorAllPins()"
                           aria-label="Minimum repins" placeholder="0"
                           class="w-16 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg px-2 py-0.5 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100 focus:outline-none" />
                  </div>

                  <div class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950">
                    <span class="text-[11px] font-semibold text-slate-500 dark:text-slate-400">24h Vel ≥</span>
                    <input type="number" min="0" step="0.5" x-model="pinFilterMinVelocity" @input.debounce.350ms="activeCreatorAllPinsPage = 1; selectAllFilteredMode = false; fetchCreatorAllPins()"
                           aria-label="Minimum 24h velocity" placeholder="0"
                           class="w-16 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg px-2 py-0.5 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100 focus:outline-none" />
                  </div>

                  <button type="button" @click="selectAllFilteredPins()"
                          x-show="activeCreatorAllPinsTotal > 0"
                          :disabled="!hasActiveCreatorFullSweep()"
                          :title="hasActiveCreatorFullSweep() ? 'Enroll all filtered catalog pins' : 'Upgrade to Full Sweep to enroll all filtered catalog pins'"
                          class="ml-auto px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200 transition disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer">
                    <span x-text="'Select All Filtered (' + formatNumber(activeCreatorAllPinsTotal) + ' pins)'"></span>
                  </button>
                </div>
              </div>
            </div>

            <!-- Gmail-Style Select All Filtered Banner -->
            <div x-show="creatorPinsViewMode === 'all' && (selectedCreatorPinIds.length > 0 || selectAllFilteredMode)"
                 class="rounded-2xl border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-900 px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
              <div class="flex flex-wrap items-center gap-2 text-slate-800 dark:text-slate-200">
                <template x-if="!selectAllFilteredMode">
                  <span class="inline-flex flex-wrap items-center gap-2">
                    <span class="font-mono tabular-nums font-semibold" x-text="selectedCreatorPinIds.length + ' pin(s) selected on this page.'"></span>
                    <button type="button" x-show="activeCreatorAllPinsTotal > selectedCreatorPinIds.length"
                            :disabled="!hasActiveCreatorFullSweep()"
                            @click="selectAllFilteredPins()"
                            class="font-semibold underline text-slate-900 dark:text-slate-100 disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer"
                            x-text="'Select All Filtered (' + formatNumber(activeCreatorAllPinsTotal) + ' pins)'"></button>
                  </span>
                </template>
                <template x-if="selectAllFilteredMode">
                  <span class="font-mono tabular-nums font-semibold"
                        x-text="'All filtered pins matching current criteria selected (' + formatNumber(activeCreatorAllPinsTotal) + ' pins).'"></span>
                </template>
                <button type="button" @click="clearSelectedCreatorPins()" class="text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 underline cursor-pointer">Clear</button>
              </div>

              <button type="button" @click="bulkTrackCreatorPins()" :disabled="isBulkTrackingPins"
                      class="px-3.5 py-1.5 rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold transition disabled:opacity-50 inline-flex items-center gap-1.5 cursor-pointer self-start sm:self-auto">
                <i data-lucide="activity" class="w-3.5 h-3.5" aria-hidden="true"></i>
                <span x-text="isBulkTrackingPins ? 'Enrolling...' : (selectAllFilteredMode ? ('Track All Filtered (' + formatNumber(activeCreatorAllPinsTotal) + ')') : ('Track Daily (' + selectedCreatorPinIds.length + ')'))"></span>
              </button>
            </div>

            <!-- ALL ACCOUNT PINS TABLE -->
            <div x-show="creatorPinsViewMode === 'all'" class="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
              <div x-show="isLoadingAllPins" class="py-12 text-center text-xs text-slate-500 dark:text-slate-400 font-mono">Loading account pins...</div>

              <div x-show="!isLoadingAllPins && activeCreatorDetail?.has_full_sweep === false && activeCreatorAllPinsTotal === 0"
                   class="p-6 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                <div class="space-y-1 max-w-xl">
                  <p class="text-sm font-semibold text-slate-900 dark:text-slate-100">Metrics Only — Catalog Pins Not Indexed</p>
                  <p class="text-xs text-slate-500 dark:text-slate-400">This creator is tracked in Metrics Only mode with no SERP or manually enrolled pins yet. Preview recent pins live or upgrade to Full Sweep to index the full catalog.</p>
                </div>
                <div class="flex flex-wrap items-center gap-2 shrink-0">
                  <button type="button" @click="openCreatorVisualFeed(activeCreator.username)"
                          class="inline-flex h-9 items-center gap-1.5 px-3.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200 transition cursor-pointer">
                    <i data-lucide="grid-2x2" class="w-3.5 h-3.5" aria-hidden="true"></i>
                    <span>Show 50 Pins (Pidgets)</span>
                  </button>
                  <button type="button" @click="dispatchCreatorCrawlScope('full_sweep')" :disabled="isSyncingActiveCreator"
                          class="inline-flex h-9 items-center gap-1.5 px-3.5 rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold transition disabled:opacity-50 cursor-pointer">
                    <i data-lucide="layers" class="w-3.5 h-3.5" aria-hidden="true"></i>
                    <span>Upgrade to Full Sweep</span>
                  </button>
                </div>
              </div>

              <div x-show="!isLoadingAllPins && !(activeCreatorDetail?.has_full_sweep === false && activeCreatorAllPinsTotal === 0) && filteredAccountPins.length === 0" class="py-12 px-6 text-center space-y-2">
                <p class="text-sm font-semibold text-slate-900 dark:text-slate-100">No pins match these filters</p>
                <p class="text-xs text-slate-500 dark:text-slate-400">Reset filters or run a Full Sweep crawl to refresh this creator catalog.</p>
              </div>

              <div x-show="!isLoadingAllPins && filteredAccountPins.length > 0" class="overflow-x-auto">
                <table class="w-full text-left text-xs">
                  <thead class="bg-slate-50 dark:bg-slate-950/60 border-b border-slate-200 dark:border-slate-800 text-[11px] uppercase tracking-wider text-slate-500 dark:text-slate-400 font-semibold">
                    <tr>
                      <th class="py-3 px-3 w-10 text-center">
                        <input type="checkbox" aria-label="Select all pins on page"
                               :checked="filteredAccountPins.length > 0 && filteredAccountPins.every(p => isPinSelected(p.pin_id))"
                               @change="toggleSelectAllVisiblePins($event.target.checked)"
                               class="rounded border-slate-300 dark:border-slate-700 text-slate-900 cursor-pointer" />
                      </th>
                      <th class="py-3 px-3 w-14">Pin</th>
                      <th class="py-3 px-4">Title &amp; Destination</th>
                      <th class="py-3 px-3">Board</th>
                      <th class="py-3 px-3 text-right">Saves</th>
                      <th class="py-3 px-3 text-right">Repins</th>
                      <th class="py-3 px-3 text-right">24h Vel</th>
                      <th class="py-3 px-3 text-right">Age</th>
                      <th class="py-3 px-4 text-right">Daily Track</th>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-slate-100 dark:divide-slate-800/80 font-mono tabular-nums">
                    <template x-for="p in filteredAccountPins" :key="p.pin_id">
                      <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition"
                          :class="isPinSelected(p.pin_id) ? 'bg-slate-100/70 dark:bg-slate-800/60' : ''">
                        <td class="py-2.5 px-3 text-center">
                          <input type="checkbox" :aria-label="'Select pin ' + p.pin_id"
                                 :checked="selectAllFilteredMode || isPinSelected(p.pin_id)"
                                 @change="togglePinSelection(p.pin_id)"
                                 class="rounded border-slate-300 dark:border-slate-700 text-slate-900 cursor-pointer" />
                        </td>
                        <td class="py-2.5 px-3 w-14">
                          <a :href="getPinActionHref(p)" :target="hasPinDossier(p) ? null : '_blank'" :rel="hasPinDossier(p) ? null : 'noopener noreferrer'" @click="onPinDossierLinkClick($event, p)" :aria-label="'Inspect Pin ' + p.pin_id" class="block w-10 h-14 rounded-lg overflow-hidden border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
                            <template x-if="safeImg(p.image_url)">
                              <img :src="safeImg(p.image_url)" alt="" loading="lazy" class="w-full h-full object-cover" onerror="if(window.handlePinImgError){window.handlePinImgError(this)}else{this.onerror=null}" />
                            </template>
                          </a>
                        </td>
                        <td class="py-2.5 px-4 font-sans max-w-md">
                          <a :href="getPinActionHref(p)" :target="hasPinDossier(p) ? null : '_blank'" :rel="hasPinDossier(p) ? null : 'noopener noreferrer'" @click="onPinDossierLinkClick($event, p)"
                             class="font-semibold text-slate-900 dark:text-slate-100 hover:underline line-clamp-2"
                             x-text="decodeText(p.title || 'Untitled Pin')"></a>
                          <div class="flex items-center gap-2 mt-1 text-[10px] font-mono tabular-nums text-slate-500 dark:text-slate-400 flex-wrap">
                            <span x-text="p.pin_id"></span>
                            <template x-if="p.destination_url">
                              <a :href="safeUrl(p.destination_url)" target="_blank" rel="noopener noreferrer"
                                 class="text-slate-600 dark:text-slate-300 hover:underline truncate max-w-[180px]"
                                 x-text="p.clean_domain || p.link_domain || p.domain || 'Link'"></a>
                            </template>
                            <template x-if="(p.active_serp_rank != null || p.rank_position != null) && p.active_keyword">
                              <a :href="getKeywordHref({ keyword: p.active_keyword, keyword_slug: p.active_keyword_slug })"
                                 class="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:underline truncate max-w-[180px]"
                                 x-text="'#' + (p.active_serp_rank ?? p.rank_position) + ' · ' + decodeText(p.active_keyword)"></a>
                            </template>
                            <template x-if="(p.active_serp_rank != null || p.rank_position != null) && !p.active_keyword">
                              <span class="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300"
                                    x-text="'#' + (p.active_serp_rank ?? p.rank_position)"></span>
                            </template>
                          </div>
                        </td>
                        <td class="py-2.5 px-3 font-sans">
                          <button type="button" @click="filterPinsByBoard(p.board_name)"
                                  class="px-2 py-0.5 rounded-lg text-[11px] font-medium bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 hover:bg-slate-200 dark:hover:bg-slate-700 transition truncate max-w-[140px] cursor-pointer"
                                  x-text="decodeText(p.board_name || 'General')"></button>
                        </td>
                        <td class="py-2.5 px-3 text-right font-semibold text-slate-900 dark:text-slate-100" x-text="formatNumber(p.saves ?? p.save_count ?? 0)"></td>
                        <td class="py-2.5 px-3 text-right text-slate-700 dark:text-slate-300" x-text="(p.repins ?? p.repin_count) != null ? formatNumber(p.repins ?? p.repin_count) : '—'"></td>
                        <td class="py-2.5 px-3 text-right">
                          <template x-if="Number(p.delta_saves_24h ?? p.velocity ?? 0) > 0">
                            <span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400"
                                  x-text="formatVelocity(p.delta_saves_24h ?? p.velocity)"></span>
                          </template>
                          <template x-if="!(Number(p.delta_saves_24h ?? p.velocity ?? 0) > 0)">
                            <span class="text-slate-500 dark:text-slate-400" x-text="formatVelocity(p.delta_saves_24h ?? p.velocity)"></span>
                          </template>
                        </td>
                        <td class="py-2.5 px-3 text-right text-slate-500 dark:text-slate-400" x-text="formatAgeDays(p.age_days)"></td>
                        <td class="py-2.5 px-4 text-right font-sans">
                          <button type="button" @click="toggleSingleTrackedPin(p)"
                                  class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-semibold transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                                  :class="p.is_tracked
                                    ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                                    : 'border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'">
                            <span x-show="p.is_tracked" class="inline-flex items-center gap-1"><i data-lucide="check" class="w-3 h-3" aria-hidden="true"></i><span>Tracked</span></span>
                            <span x-show="!p.is_tracked" class="inline-flex items-center gap-1"><i data-lucide="plus" class="w-3 h-3" aria-hidden="true"></i><span>Track</span></span>
                          </button>
                        </td>
                      </tr>
                    </template>
                  </tbody>
                </table>
              </div>

              <!-- Pagination Bar -->
              <div x-show="activeCreatorAllPinsTotal > 0"
                   class="flex items-center justify-between border-t border-slate-200 dark:border-slate-800 px-5 py-3 bg-slate-50 dark:bg-slate-950/60 text-xs text-slate-500 dark:text-slate-400">
                <span class="font-mono tabular-nums"
                      x-text="'Showing ' + (((activeCreatorAllPinsPage - 1) * 25) + 1) + '–' + Math.min(activeCreatorAllPinsPage * 25, activeCreatorAllPinsTotal) + ' of ' + formatNumber(activeCreatorAllPinsTotal) + ' pins'"></span>
                <div class="flex items-center gap-2">
                  <button type="button" @click="activeCreatorAllPinsPage = Math.max(1, activeCreatorAllPinsPage - 1); fetchCreatorAllPins()" :disabled="activeCreatorAllPinsPage <= 1"
                          class="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-1 text-xs font-semibold text-slate-700 dark:text-slate-300 disabled:opacity-40 cursor-pointer">Previous</button>
                  <span class="font-mono tabular-nums text-slate-700 dark:text-slate-300" x-text="'Page ' + activeCreatorAllPinsPage + ' / ' + Math.max(1, activeCreatorAllPinsTotalPages)"></span>
                  <button type="button" @click="activeCreatorAllPinsPage = activeCreatorAllPinsPage + 1; fetchCreatorAllPins()" :disabled="activeCreatorAllPinsPage >= activeCreatorAllPinsTotalPages"
                          class="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-1 text-xs font-semibold text-slate-700 dark:text-slate-300 disabled:opacity-40 cursor-pointer">Next</button>
                </div>
              </div>
            </div>

            <!-- TRACKED DAILY PINS TABLE -->
            <div x-show="creatorPinsViewMode === 'tracked'" class="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
              <div x-show="isLoadingTrackedPins" class="py-12 text-center text-xs text-slate-500 dark:text-slate-400 font-mono">Loading tracked daily pins...</div>

              <div x-show="!isLoadingTrackedPins && activeCreatorTrackedPins.length === 0" class="py-12 px-6 text-center space-y-2">
                <p class="text-sm font-semibold text-slate-900 dark:text-slate-100">No pins enrolled for daily tracking yet</p>
                <p class="text-xs text-slate-500 dark:text-slate-400">Filter pins in All Account Pins and enroll them with 1-click daily tracking.</p>
                <div class="pt-2">
                  <button type="button" @click="switchAccountPinsMode('all')"
                          class="px-3.5 py-2 rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold transition cursor-pointer">
                    Browse All Account Pins
                  </button>
                </div>
              </div>

              <div x-show="!isLoadingTrackedPins && activeCreatorTrackedPins.length > 0" class="overflow-x-auto">
                <table class="w-full text-left text-xs">
                  <thead class="bg-slate-50 dark:bg-slate-950/60 border-b border-slate-200 dark:border-slate-800 text-[11px] uppercase tracking-wider text-slate-500 dark:text-slate-400 font-semibold">
                    <tr>
                      <th class="py-3 px-3 w-14">Pin</th>
                      <th class="py-3 px-4">Title &amp; Board</th>
                      <th class="py-3 px-3 text-right">Saves</th>
                      <th class="py-3 px-3 text-right">Repins</th>
                      <th class="py-3 px-3 text-right">24h Vel</th>
                      <th class="py-3 px-3 text-right">7d Gain</th>
                      <th class="py-3 px-3">Source</th>
                      <th class="py-3 px-4 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-slate-100 dark:divide-slate-800/80 font-mono tabular-nums">
                    <template x-for="tp in activeCreatorTrackedPins" :key="tp.pin_id">
                      <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition">
                        <td class="py-2.5 px-3 w-14">
                          <a :href="getPinActionHref(tp)" :target="hasPinDossier(tp) ? null : '_blank'" :rel="hasPinDossier(tp) ? null : 'noopener noreferrer'" @click="onPinDossierLinkClick($event, tp)" :aria-label="'Inspect Pin ' + tp.pin_id" class="block w-10 h-14 rounded-lg overflow-hidden border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
                            <template x-if="safeImg(tp.image_url)">
                              <img :src="safeImg(tp.image_url)" alt="" loading="lazy" class="w-full h-full object-cover" onerror="if(window.handlePinImgError){window.handlePinImgError(this)}else{this.onerror=null}" />
                            </template>
                          </a>
                        </td>
                        <td class="py-2.5 px-4 font-sans max-w-md">
                          <a :href="getPinActionHref(tp)" :target="hasPinDossier(tp) ? null : '_blank'" :rel="hasPinDossier(tp) ? null : 'noopener noreferrer'" @click="onPinDossierLinkClick($event, tp)"
                             class="font-semibold text-slate-900 dark:text-slate-100 hover:underline line-clamp-2"
                             x-text="decodeText(tp.title || ('Pin #' + tp.pin_id))"></a>
                          <div class="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 truncate" x-text="decodeText(tp.board_name || 'General')"></div>
                        </td>
                        <td class="py-2.5 px-3 text-right font-semibold text-slate-900 dark:text-slate-100" x-text="tp.save_count != null ? formatNumber(tp.save_count) : '—'"></td>
                        <td class="py-2.5 px-3 text-right text-slate-700 dark:text-slate-300" x-text="tp.repin_count != null ? formatNumber(tp.repin_count) : '—'"></td>
                        <td class="py-2.5 px-3 text-right">
                          <template x-if="Number(tp.delta_saves_24h ?? tp.daily_save_velocity ?? 0) > 0">
                            <span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400"
                                  x-text="formatVelocity(tp.delta_saves_24h ?? tp.daily_save_velocity)"></span>
                          </template>
                          <template x-if="!(Number(tp.delta_saves_24h ?? tp.daily_save_velocity ?? 0) > 0)">
                            <span class="text-slate-500 dark:text-slate-400" x-text="formatVelocity(tp.delta_saves_24h ?? tp.daily_save_velocity)"></span>
                          </template>
                        </td>
                        <td class="py-2.5 px-3 text-right">
                          <span :class="Number(tp.gains_7d || 0) > 0 ? 'text-emerald-700 dark:text-emerald-400 font-semibold' : 'text-slate-500 dark:text-slate-400'"
                                x-text="formatDelta(tp.gains_7d)"></span>
                        </td>
                        <td class="py-2.5 px-3">
                          <span class="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 text-[10px] text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700"
                                x-text="tp.enrollment_source || 'manual_filter'"></span>
                        </td>
                        <td class="py-2.5 px-4 text-right font-sans">
                          <button type="button" @click="removeTrackedPins([tp.pin_id])"
                                  class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-[11px] font-semibold text-slate-600 dark:text-slate-300 transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
                            Stop Tracking
                          </button>
                        </td>
                      </tr>
                    </template>
                  </tbody>
                </table>
              </div>

              <!-- Tracked Daily Server Pagination Bar -->
              <div x-show="!isLoadingTrackedPins && activeCreatorTrackedPinsTotal > 0"
                   class="flex items-center justify-between border-t border-slate-200 dark:border-slate-800 px-5 py-3 bg-slate-50 dark:bg-slate-950/60 text-xs text-slate-500 dark:text-slate-400">
                <span class="font-mono tabular-nums"
                      x-text="'Showing ' + (((activeCreatorTrackedPinsPage - 1) * activeCreatorTrackedPinsLimit) + 1) + '–' + Math.min(activeCreatorTrackedPinsPage * activeCreatorTrackedPinsLimit, activeCreatorTrackedPinsTotal) + ' of ' + formatNumber(activeCreatorTrackedPinsTotal) + ' tracked pins'"></span>
                <div class="flex items-center gap-2">
                  <button type="button" @click="activeCreatorTrackedPinsPage = Math.max(1, activeCreatorTrackedPinsPage - 1); fetchCreatorTrackedPins()" :disabled="activeCreatorTrackedPinsPage <= 1"
                          class="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-1 text-xs font-semibold text-slate-700 dark:text-slate-300 disabled:opacity-40 cursor-pointer">Previous</button>
                  <span class="font-mono tabular-nums text-slate-700 dark:text-slate-300" x-text="'Page ' + activeCreatorTrackedPinsPage + ' / ' + Math.max(1, activeCreatorTrackedPinsTotalPages)"></span>
                  <button type="button" @click="activeCreatorTrackedPinsPage = activeCreatorTrackedPinsPage + 1; fetchCreatorTrackedPins()" :disabled="activeCreatorTrackedPinsPage >= activeCreatorTrackedPinsTotalPages"
                          class="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-1 text-xs font-semibold text-slate-700 dark:text-slate-300 disabled:opacity-40 cursor-pointer">Next</button>
                </div>
              </div>
            </div>
          </div>`;
}
