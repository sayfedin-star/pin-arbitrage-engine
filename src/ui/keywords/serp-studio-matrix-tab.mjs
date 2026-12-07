/**
 * SERP Studio — Workspace Nav/Filter Bars & Tab 1: SERP Matrix (Table, Cards & Pagination)
 */
import { renderPinRowTemplate } from '../pin-row.mjs';
import { renderSerpStudioMatrixCards, renderSerpStudioMatrixFooter } from './serp-studio-matrix-cards.mjs';

export function renderSerpStudioMatrixTab() {
  return `      <!-- TOP NAVIGATION BAR: Tabs (Left) + View Mode & Growth Pace (Right) -->
      <div class="px-4 sm:px-6 py-3.5 border-b border-slate-200 dark:border-slate-800 flex flex-col md:flex-row md:items-center justify-between gap-3 bg-white dark:bg-slate-900">

        <!-- Workspace Tabs -->
        <div class="flex flex-wrap items-center gap-1.5">
          <button type="button" @click="activeTab = 'serp'"
                  class="px-3.5 py-2 rounded-xl text-xs font-semibold transition flex items-center space-x-2 cursor-pointer"
                  :class="activeTab === 'serp' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shadow-xs' : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'">
            <i data-lucide="list-ordered" class="w-4 h-4"></i>
            <span>SERP Rankings Matrix</span>
            <span class="px-1.5 py-0.2 rounded-full text-[10px] font-mono tabular-nums font-semibold"
                  :class="activeTab === 'serp' ? 'bg-white/20 text-white dark:bg-slate-900/15 dark:text-slate-900' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'"
                  x-text="filteredPins.length || 0"></span>
          </button>

          <button type="button" @click="activeTab = 'trends'"
                  class="px-3.5 py-2 rounded-xl text-xs font-semibold transition flex items-center space-x-2 cursor-pointer"
                  :class="activeTab === 'trends' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shadow-xs' : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'">
            <i data-lucide="trending-up" class="w-4 h-4"></i>
            <span>Pinterest Trends</span>
            <span class="px-1.5 py-0.2 rounded-full text-[10px] font-mono tabular-nums font-semibold"
                  :class="activeTab === 'trends' ? 'bg-white/20 text-white dark:bg-slate-900/15 dark:text-slate-900' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'"
                  x-text="trendsData?.current_index != null ? trendsData.current_index + '/100' : '52w'"></span>
          </button>

          <button type="button" @click="activeTab = 'intelligence'"
                  class="px-3.5 py-2 rounded-xl text-xs font-semibold transition flex items-center space-x-2 cursor-pointer"
                  :class="activeTab === 'intelligence' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shadow-xs' : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'">
            <i data-lucide="sparkles" class="w-4 h-4"></i>
            <span>SERP Intelligence</span>
          </button>
        </div>

        <!-- Right Side: Growth Pace + Table/Cards Switcher -->
        <div class="flex items-center gap-2 self-start md:self-auto shrink-0" x-show="activeTab === 'serp'">
          <div class="flex items-center p-1 rounded-xl bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 gap-0.5">
            <span class="text-[10px] font-mono tabular-nums font-semibold text-slate-500 uppercase px-1.5 hidden sm:inline">Pace</span>
            <button type="button" @click="growthPaceFilter = '24h'"
                    class="px-2 py-1 rounded-lg text-xs font-semibold transition cursor-pointer font-mono tabular-nums"
                    :class="growthPaceFilter === '24h' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shadow-xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'"
                    title="24h Velocity Delta">
              24h
            </button>
            <button type="button" @click="growthPaceFilter = 'all'"
                    class="px-2 py-1 rounded-lg text-xs font-semibold transition cursor-pointer font-mono tabular-nums"
                    :class="growthPaceFilter === 'all' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shadow-xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'"
                    title="All-Time Total Engagement">
              All
            </button>
          </div>

          <div class="flex items-center p-1 rounded-xl bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
            <button type="button" @click="viewMode = 'table'" aria-label="Table view"
                    class="px-2.5 py-1 rounded-lg text-xs font-semibold transition flex items-center space-x-1 cursor-pointer"
                    :class="viewMode === 'table' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shadow-xs' : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'"
                    title="Table View">
              <i data-lucide="table" class="w-3.5 h-3.5"></i>
              <span class="hidden sm:inline">Table</span>
            </button>
            <button type="button" @click="viewMode = 'cards'" aria-label="Cards view"
                    class="px-2.5 py-1 rounded-lg text-xs font-semibold transition flex items-center space-x-1 cursor-pointer"
                    :class="viewMode === 'cards' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shadow-xs' : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'"
                    title="Cards Grid View">
              <i data-lucide="layout-grid" class="w-3.5 h-3.5"></i>
              <span class="hidden sm:inline">Cards</span>
            </button>
          </div>
        </div>
      </div>

      <!-- SECONDARY CONTROL BAR: SERP Filter & Search Controls -->
      <div x-show="activeTab === 'serp'" class="px-4 sm:px-6 py-3 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div class="flex flex-wrap items-center gap-1.5">
          <button type="button" @click="serpScope = 'all'"
                  class="px-3 py-1.5 rounded-xl text-xs font-semibold transition cursor-pointer flex items-center space-x-1.5 border"
                  :class="serpScope === 'all' ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100' : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'"
                  :title="'Showing ' + allCombinedPins.length + ' of ' + totalCatalogCount + ' total catalog pins'">
            <span>All Pins</span>
            <span class="px-1.5 py-0.2 rounded-full text-[10px] font-mono tabular-nums"
                  :class="serpScope === 'all' ? 'bg-white/20 text-white dark:bg-slate-900/15 dark:text-slate-900' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400'"
                  x-text="totalCatalogCount > allCombinedPins.length ? (allCombinedPins.length + ' / ' + totalCatalogCount) : totalCatalogCount"></span>
          </button>

          <button type="button" @click="serpScope = 'active'"
                  class="px-3 py-1.5 rounded-xl text-xs font-semibold transition cursor-pointer flex items-center space-x-1.5 border"
                  :class="serpScope === 'active' ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100' : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'">
            <span>Active SERP</span>
            <span class="px-1.5 py-0.2 rounded-full text-[10px] font-mono tabular-nums"
                  :class="serpScope === 'active' ? 'bg-white/20 text-white dark:bg-slate-900/15 dark:text-slate-900' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400'"
                  x-text="(selectedKeywordDetails?.current_pins || []).length"></span>
          </button>

          <button type="button" @click="serpScope = 'displaced'; if(selectedKeyword && displacedVaultPins.length === 0) fetchDisplacedPins()"
                  class="px-3 py-1.5 rounded-xl text-xs font-semibold transition cursor-pointer flex items-center space-x-1.5 border"
                  :class="serpScope === 'displaced' ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100' : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'">
            <span>Displaced Vault</span>
            <span class="px-1.5 py-0.2 rounded-full text-[10px] font-mono tabular-nums"
                  :class="serpScope === 'displaced' ? 'bg-white/20 text-white dark:bg-slate-900/15 dark:text-slate-900' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400'"
                  x-text="totalDisplacedCount > displacedVaultPins.length ? (displacedVaultPins.length + ' / ' + totalDisplacedCount) : totalDisplacedCount"></span>
          </button>

          <button type="button" @click="serpScope = 'breakout'"
                  class="px-3 py-1.5 rounded-xl text-xs font-semibold transition cursor-pointer flex items-center space-x-1.5 border"
                  :class="serpScope === 'breakout' ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100' : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'">
            <span>Breakouts</span>
            <span class="px-1.5 py-0.2 rounded-full text-[10px] font-mono tabular-nums"
                  :class="serpScope === 'breakout' ? 'bg-white/20 text-white dark:bg-slate-900/15 dark:text-slate-900' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400'"
                  x-text="breakoutPins.length"></span>
          </button>

          <button type="button" @click="serpScope = 'velocity'"
                  class="px-3 py-1.5 rounded-xl text-xs font-semibold transition cursor-pointer flex items-center space-x-1.5 border"
                  :class="serpScope === 'velocity' ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100' : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'">
            <span>High Velocity</span>
          </button>

          <template x-if="activeVisualTagFilter">
            <div class="flex items-center space-x-1.5 px-2.5 py-1 rounded-xl bg-slate-200 dark:bg-slate-800 text-slate-800 dark:text-slate-200 border border-slate-300 dark:border-slate-700 text-xs">
              <span class="font-semibold font-mono tabular-nums" x-text="'Tag: #' + decodeText(activeVisualTagFilter)"></span>
              <button type="button" @click="activeVisualTagFilter = ''" aria-label="Clear visual tag filter" class="hover:text-slate-950 dark:hover:text-white cursor-pointer">
                <i data-lucide="x" class="w-3 h-3"></i>
              </button>
            </div>
          </template>

          <template x-if="activeDomainFilter">
            <div class="flex items-center space-x-1.5 px-2.5 py-1 rounded-xl bg-slate-200 dark:bg-slate-800 text-slate-800 dark:text-slate-200 border border-slate-300 dark:border-slate-700 text-xs">
              <span class="font-semibold font-mono tabular-nums" x-text="'Domain: ' + activeDomainFilter"></span>
              <button type="button" @click="activeDomainFilter = ''" aria-label="Clear domain filter" class="hover:text-slate-950 dark:hover:text-white cursor-pointer">
                <i data-lucide="x" class="w-3 h-3"></i>
              </button>
            </div>
          </template>
        </div>

        <!-- Right: Search, Formats, Sorting, Page Size -->
        <div class="flex flex-wrap items-center gap-2">
          <div class="relative">
            <i data-lucide="search" class="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2"></i>
            <input type="text" x-model="pinSearch" aria-label="Filter SERP pins by title, creator, or domain" placeholder="Filter title, creator, domain..."
                   class="w-44 sm:w-52 pl-8 pr-7 py-1.5 text-xs rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-800 dark:text-slate-200 focus:outline-none focus:ring-2 focus:ring-slate-400/40">
            <button type="button" x-show="pinSearch" @click="pinSearch = ''" aria-label="Clear pin filter"
                    class="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 p-0.5 cursor-pointer">
              <i data-lucide="x" class="w-3 h-3"></i>
            </button>
          </div>

          <select x-model="formatFilter" aria-label="Filter pin format"
                  class="px-2.5 py-1.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-700 dark:text-slate-300 focus:outline-none cursor-pointer">
            <option value="ALL">All Formats</option>
            <option value="STANDARD IMAGE">Standard Image</option>
            <option value="VIDEO PIN">Video Pin</option>
            <option value="IDEA PIN">Idea Pin</option>
            <option value="PRODUCT CARD">Product Card</option>
          </select>

          <select x-model="pinSort" aria-label="Sort SERP pins"
                  class="px-2.5 py-1.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-700 dark:text-slate-300 focus:outline-none cursor-pointer">
            <option value="rank" x-text="'Sort: SERP Rank #1-' + (selectedKeyword?.target_pin_count || appSettings.default_serp_top_n || 20)">Sort: SERP Rank</option>
            <option value="velocity">Sort: 24h Velocity</option>
            <option value="saves">Sort: Saves</option>
            <option value="age">Sort: Newest First</option>
          </select>

          <select x-model="pinPageSize" aria-label="Pins per page"
                  class="px-2.5 py-1.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-xs font-mono tabular-nums font-medium text-slate-700 dark:text-slate-300 focus:outline-none cursor-pointer">
            <option :value="25">25 / page</option>
            <option :value="50">50 / page</option>
            <option :value="100">100 / page</option>
            <option value="all">All Pins</option>
          </select>
        </div>
      </div>

      <!-- TAB 1: SERP MATRIX -->
      <div x-show="activeTab === 'serp'" class="space-y-0">

        <template x-if="isDetailsLoading">
          <div class="py-16 text-center space-y-2.5">
            <div class="w-10 h-10 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 mx-auto flex items-center justify-center">
              <i data-lucide="loader-2" class="w-5 h-5 animate-spin"></i>
            </div>
            <p class="text-sm font-semibold text-slate-800 dark:text-slate-200">Loading SERP Report...</p>
            <p class="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">Calculating rank movement and 24h velocity baselines</p>
          </div>
        </template>

        <template x-if="!isDetailsLoading && (!filteredPins || filteredPins.length === 0)">
          <div class="py-16 text-center space-y-3 max-w-md mx-auto p-4">
            <div class="w-10 h-10 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 mx-auto flex items-center justify-center">
              <i data-lucide="search" class="w-5 h-5"></i>
            </div>
            <h3 class="text-sm font-semibold text-slate-900 dark:text-slate-100 capitalize" x-text="'No Snapshots for &quot;' + decodeText(selectedKeyword?.keyword || activeKeywordQuery) + '&quot;'"></h3>
            <p class="text-xs text-slate-500 dark:text-slate-400">Queue a background fleet sync to index organic SERP pins for this keyword.</p>
            <button type="button" @click="rescanActiveKeyword(true)"
                    class="px-4 py-2 rounded-xl text-xs font-semibold bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white transition flex items-center justify-center space-x-2 mx-auto cursor-pointer">
              <i data-lucide="refresh-cw" class="w-3.5 h-3.5"></i>
              <span x-text="'Sync Top ' + (selectedKeyword?.target_pin_count || appSettings.default_serp_top_n || 20) + ' Pins'">Sync Pins</span>
            </button>
          </div>
        </template>

        <!-- VIEW MODE 1: TABLE VIEW -->
        <template x-if="!isDetailsLoading && filteredPins && filteredPins.length > 0 && viewMode === 'table'">
          <div class="overflow-x-auto">
            <table class="w-full text-left border-collapse">
              <thead>
                <tr class="table-sticky-header bg-slate-50 dark:bg-slate-950 border-b border-slate-200 dark:border-slate-800 text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                  <th class="py-3 px-3 w-10 text-center">
                    <input type="checkbox" aria-label="Select all pins on page" @click="toggleSelectAllPins()"
                           :checked="paginatedPins.length > 0 && paginatedPins.every(p => isPinSelected(p.pin_id))"
                           class="w-3.5 h-3.5 rounded text-slate-900 focus:ring-slate-500 border-slate-300 dark:border-slate-700">
                  </th>
                  <th class="py-3 px-3 w-14">Preview</th>
                  <th class="py-3 px-4 min-w-[260px]">Pin Title & ID</th>
                  <th class="py-3 px-3 w-28">Rank</th>
                  <th class="py-3 px-3 w-36">Board</th>
                  <th class="py-3 px-3 w-32">Saves</th>
                  <th class="py-3 px-3 w-28">Repins</th>
                  <th class="py-3 px-2 w-20">Comments</th>
                  <th class="py-3 px-2 w-20">Shares</th>
                  <th class="py-3 px-3 w-28">Velocity</th>
                  <th class="py-3 px-3 w-36">Domain</th>
                  <th class="py-3 px-3 w-28 text-right">Actions</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-200 dark:divide-slate-800 text-xs">
                <template x-for="(pin, idx) in paginatedPins" :key="pin.pin_id">
                  ${renderPinRowTemplate({
                    pinVar: 'pin',
                    indexVar: 'idx',
                    showCheckbox: true,
                    showRank: true,
                    rankPosition: 'afterTitle',
                    showThumb: true,
                    showTitle: true,
                    showBoard: true,
                    boardPosition: 'afterTitle',
                    showDomain: false,
                    showVelocity: true,
                    velocityPosition: 'afterRepins',
                    showSaves: true,
                    showRepins: true,
                    showAge: false,
                    showActions: true,
                    onRowClick: 'openPinInspector(pin)',
                    rowClass: 'hover:bg-slate-50 dark:hover:bg-slate-800/40 transition group cursor-pointer',
                    checkboxHtml: `
                    <td class="py-3 px-3 text-center" @click.stop>
                      <input type="checkbox" aria-label="Select pin" :checked="isPinSelected(pin.pin_id)" @click="togglePinSelection(pin.pin_id)"
                             class="w-3.5 h-3.5 rounded text-slate-900 focus:ring-slate-500 border-slate-300 dark:border-slate-700">
                    </td>`,
                    thumbHtml: `
                    <td class="py-3 px-3">
                      <a :href="getPinDossierUrl(pin)" @click.stop :aria-label="'Open Pin ' + pin.pin_id" class="relative group/img shrink-0 block" title="Open Dedicated Pin Intelligence">
                        <template x-if="pin.image_url">
                          <img :src="safeUrl(pin.image_url)" alt="" class="w-10 h-14 rounded-lg object-cover border border-slate-200 dark:border-slate-800 group-hover/img:scale-105 transition" onerror="if(window.handlePinImgError){window.handlePinImgError(this)}else{this.onerror=null}">
                        </template>
                        <template x-if="!pin.image_url">
                          <div class="w-10 h-14 rounded-lg bg-slate-100 dark:bg-slate-800 flex items-center justify-center">
                            <i data-lucide="image" class="w-3.5 h-3.5 text-slate-400"></i>
                          </div>
                        </template>
                      </a>
                    </td>`,
                    titleHtml: `
                    <td class="py-3 px-4 min-w-[260px]">
                      <div class="space-y-1">
                        <a :href="getPinDossierUrl(pin)" @click.stop
                           class="font-semibold text-slate-900 dark:text-slate-100 hover:underline line-clamp-2 block"
                           x-text="decodeText(pin.title || 'Untitled Pin')"></a>
                        <div class="flex items-center flex-wrap gap-1.5 text-[10px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                          <a :href="getPinDossierUrl(pin)" @click.stop class="hover:underline truncate" x-text="'ID: ' + pin.pin_id"></a>
                          <template x-if="pin.metadata?.pinner || pin.creator_username">
                            <span class="flex items-center space-x-1 truncate max-w-[130px]">
                              <template x-if="pin.metadata?.pinner?.image_small_url">
                                <img :src="safeUrl(pin.metadata.pinner.image_small_url)" alt="" class="w-3 h-3 rounded-full object-cover shrink-0">
                              </template>
                              <span class="truncate" x-text="decodeText(pin.metadata?.pinner?.full_name || ('@' + (pin.metadata?.pinner?.username || pin.creator_username)))"></span>
                            </span>
                          </template>
                          <span class="px-1.5 py-0.2 rounded text-[9px] font-mono tabular-nums font-semibold border shrink-0"
                                :class="getPinMethodBadgeClass(pin)"
                                :title="'Method: ' + formatPinMethodLabel(pin)"
                                x-text="getPinMethod(pin)"></span>
                          <template x-if="getPinCreatedDate(pin)">
                            <span class="inline-flex items-center gap-0.5 text-slate-500 dark:text-slate-400 font-mono tabular-nums text-[9px] truncate shrink-0" :title="'Created: ' + formatPinCreated(pin)">
                              <i data-lucide="calendar" class="w-2.5 h-2.5 shrink-0"></i>
                              <span x-text="formatPinAge(pin) || formatPinCreated(pin)"></span>
                            </span>
                          </template>
                        </div>
                        <template x-if="pin._hasVisualTags || getPinVisualTags(pin).length > 0">
                          <div class="flex flex-wrap items-center gap-1 mt-1">
                            <template x-for="vtag in (pin._cachedVisualTagsSlice || getPinVisualTags(pin).slice(0, 4))" :key="vtag">
                              <button type="button" @click.stop="filterByVisualTag(vtag)"
                                      class="px-1.5 py-0.5 rounded-md text-[9px] font-mono tabular-nums transition cursor-pointer flex items-center gap-1 border"
                                      :class="activeVisualTagFilter === vtag.toLowerCase() ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100 font-semibold' : 'bg-slate-50 dark:bg-slate-950 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-800 hover:border-slate-400'"
                                      :title="'Filter by visual tag: #' + vtag">
                                <span x-text="'#' + decodeText(vtag)"></span>
                                <template x-if="getTagFrequency(vtag) > 1">
                                  <span class="text-[8px] opacity-75" x-text="getTagFrequency(vtag) + 'x'"></span>
                                </template>
                              </button>
                            </template>
                            <template x-if="(pin._extraTagsCount !== undefined ? pin._extraTagsCount : Math.max(0, getPinVisualTags(pin).length - 4)) > 0">
                              <span class="text-[9px] text-slate-500 dark:text-slate-400 font-mono tabular-nums" x-text="'+' + (pin._extraTagsCount !== undefined ? pin._extraTagsCount : (getPinVisualTags(pin).length - 4)) + ' tags'"></span>
                            </template>
                          </div>
                        </template>
                      </div>
                    </td>`,
                    rankHtml: `
                    <td class="py-3 px-3 font-mono tabular-nums font-semibold">
                      <template x-if="!pin.is_displaced">
                        <div class="flex items-center space-x-1.5">
                          <span class="px-2 py-0.5 rounded-lg border"
                                :class="Number(pin.rank_position) <= 10 ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100' : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700'"
                                x-text="'#' + pin.rank_position"></span>
                          <template x-if="pin.metadata?.is_new">
                            <span class="px-1.5 py-0.2 rounded text-[9px] bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700">NEW</span>
                          </template>
                          <template x-if="!pin.metadata?.is_new && Number(pin.metadata?.rank_delta || 0) > 0">
                            <span class="text-[10px] text-emerald-700 dark:text-emerald-400 font-semibold" x-text="'▲ +' + pin.metadata.rank_delta"></span>
                          </template>
                          <template x-if="!pin.metadata?.is_new && Number(pin.metadata?.rank_delta || 0) < 0">
                            <span class="text-[10px] text-slate-500 dark:text-slate-400" x-text="'▼ ' + pin.metadata.rank_delta"></span>
                          </template>
                          <template x-if="!pin.metadata?.is_new && Number(pin.metadata?.rank_delta || 0) === 0">
                            <span class="text-[10px] text-slate-400">=</span>
                          </template>
                        </div>
                      </template>
                      <template x-if="pin.is_displaced">
                        <div class="flex flex-col space-y-1">
                          <div class="flex items-center space-x-1.5 flex-wrap gap-y-0.5">
                            <span class="px-2 py-0.5 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 text-xs"
                                  x-text="'#' + (pin.catalog_rank || ((selectedKeyword?.target_pin_count || appSettings.default_serp_top_n || 20) + (getPinGlobalIndex(idx) + 1)))"></span>
                            <span class="px-1.5 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 text-[10px]"
                                  x-text="'Was #' + (pin.last_known_rank || pin.rank_position || '?')"></span>
                          </div>
                          <span class="text-[9px] text-slate-500 dark:text-slate-400"
                                x-text="(pin.is_deleted || pin.metadata?.is_deleted || pin.metadata?.status === 'archived_404') ? 'Removed (404)' : ('Vault · ' + (pin.status || 'displaced'))"></span>
                        </div>
                      </template>
                    </td>`,
                    boardHtml: `
                    <td class="py-3 px-3">
                      <span class="text-xs text-slate-600 dark:text-slate-300 truncate max-w-[130px] block"
                            :title="decodeText(pin.board_name || pin.metadata?.board_name || 'General Board')"
                            x-text="decodeText(pin.board_name || pin.metadata?.board_name || '—')"></span>
                    </td>`,
                    savesHtml: `
                    <td class="py-3 px-3 space-y-0.5 font-mono tabular-nums">
                      <div class="font-semibold text-slate-900 dark:text-slate-100" x-text="formatNumber(pin.save_count ?? pin.metadata?.raw_saves)"></div>
                      <template x-if="getPaceDelta(pin, 'saves') && getPaceDelta(pin, 'saves') !== '0'">
                        <span class="text-[10px] font-semibold text-emerald-700 dark:text-emerald-400 block" x-text="getPaceDelta(pin, 'saves')"></span>
                      </template>
                    </td>`,
                    repinsHtml: `
                    <td class="py-3 px-3 space-y-0.5 font-mono tabular-nums">
                      <div class="font-semibold text-slate-700 dark:text-slate-300" x-text="formatNumber(pin.repin_count ?? pin.metadata?.repin_count)"></div>
                      <template x-if="getPaceDelta(pin, 'repins') && getPaceDelta(pin, 'repins') !== '0'">
                        <span class="text-[10px] font-semibold text-emerald-700 dark:text-emerald-400 block" x-text="getPaceDelta(pin, 'repins')"></span>
                      </template>
                    </td>`,
                    extraCellsAfterRepins: `
                    <td class="py-3 px-2 font-mono tabular-nums text-slate-600 dark:text-slate-400" x-text="pin.comment_count ?? '—'"></td>
                    <td class="py-3 px-2 font-mono tabular-nums text-slate-600 dark:text-slate-400" x-text="pin.share_count ?? '—'"></td>`,
                    velocityHtml: `
                    <td class="py-3 px-3 font-mono tabular-nums">
                      <span class="px-2 py-0.5 rounded-lg text-xs font-semibold block w-fit"
                            :class="pin.daily_save_velocity !== '' && pin.daily_save_velocity != null && Number.isFinite(Number(pin.daily_save_velocity)) && Number(pin.daily_save_velocity) > 0 ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400'"
                            x-text="formatVelocitySafe(pin.daily_save_velocity)"></span>
                    </td>`,
                    extraCellsBeforeActions: `
                    <td class="py-3 px-3">
                      <span class="text-xs font-mono tabular-nums text-slate-600 dark:text-slate-400 truncate max-w-[130px] block" x-text="pin.domain || '—'"></span>
                    </td>`,
                    actionsHtml: `
                    <td class="py-3 px-3 text-right">
                      <div class="flex items-center justify-end space-x-1" @click.stop>
                        <a :href="getPinDossierUrl(pin)" aria-label="Open pin intelligence page"
                           class="p-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 transition"
                           title="Open Pin Intelligence">
                          <i data-lucide="external-link" class="w-3.5 h-3.5"></i>
                        </a>
                        <button type="button" @click="openPinInspector(pin)" aria-label="Inspect pin dossier"
                                class="p-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 transition cursor-pointer"
                                title="Inspect Dossier">
                          <i data-lucide="eye" class="w-3.5 h-3.5"></i>
                        </button>
                        <button type="button" @click="openVisualLens(pin)" aria-label="Visual similarity lens"
                                class="p-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 transition cursor-pointer"
                                title="Visual Similarity Lens">
                          <i data-lucide="camera" class="w-3.5 h-3.5"></i>
                        </button>
                        <a :href="'https://www.pinterest.com/pin/' + pin.pin_id + '/'" target="_blank" rel="noopener noreferrer" aria-label="Open pin on Pinterest"
                           class="p-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 transition"
                           title="Open on Pinterest">
                          <i data-lucide="arrow-up-right" class="w-3.5 h-3.5"></i>
                        </a>
                      </div>
                    </td>`
                  })}
                </template>
              </tbody>
            </table>
          </div>
        </template>

${renderSerpStudioMatrixCards()}

${renderSerpStudioMatrixFooter()}

      </div>`;
}
