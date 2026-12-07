/**
 * SERP Studio — Workspace Tabs, Columns Picker & Secondary SERP Filter Bar (< 200 LOC)
 */
export function renderSerpStudioToolbar() {
  return `      <div class="px-4 sm:px-6 py-3.5 border-b border-slate-200 dark:border-slate-800 flex flex-col md:flex-row md:items-center justify-between gap-3 bg-white dark:bg-slate-900">
        <div class="flex flex-wrap items-center gap-1.5" role="tablist" aria-label="SERP Studio sections">
          <button type="button" role="tab" :aria-selected="activeTab === 'serp'" @click="activeTab = 'serp'"
                  class="px-3.5 py-2 rounded-xl text-xs font-semibold transition flex items-center space-x-2 cursor-pointer"
                  :class="serpTabBtnClass('serp')">
            <i data-lucide="list-ordered" class="w-4 h-4"></i>
            <span>SERP Rankings Matrix</span>
            <span class="px-1.5 py-0.2 rounded-full text-[10px] font-mono tabular-nums font-semibold" :class="serpTabBadgeClass('serp')" x-text="filteredPins.length || 0"></span>
          </button>
          <button type="button" role="tab" :aria-selected="activeTab === 'promoted'" @click="openPromotedTab()"
                  class="px-3.5 py-2 rounded-xl text-xs font-semibold transition flex items-center space-x-2 cursor-pointer"
                  :class="serpTabBtnClass('promoted')">
            <i data-lucide="megaphone" class="w-4 h-4"></i>
            <span>Promoted Ads</span>
            <span class="px-1.5 py-0.2 rounded-full text-[10px] font-mono tabular-nums font-semibold" :class="serpTabBadgeClass('promoted', 'amber')" x-text="promotedTabCount"></span>
          </button>
          <button type="button" role="tab" :aria-selected="activeTab === 'trends'" @click="activeTab = 'trends'"
                  class="px-3.5 py-2 rounded-xl text-xs font-semibold transition flex items-center space-x-2 cursor-pointer"
                  :class="serpTabBtnClass('trends')">
            <i data-lucide="trending-up" class="w-4 h-4"></i>
            <span>Pinterest Trends</span>
            <span class="px-1.5 py-0.2 rounded-full text-[10px] font-mono tabular-nums font-semibold" :class="serpTabBadgeClass('trends')" x-text="trendsData?.current_index != null ? trendsData.current_index + '/100' : '52w'"></span>
          </button>
          <button type="button" role="tab" :aria-selected="activeTab === 'intelligence'" @click="activeTab = 'intelligence'"
                  class="px-3.5 py-2 rounded-xl text-xs font-semibold transition flex items-center space-x-2 cursor-pointer"
                  :class="serpTabBtnClass('intelligence')">
            <i data-lucide="sparkles" class="w-4 h-4"></i>
            <span>SERP Intelligence</span>
          </button>
        </div>

        <div class="flex flex-wrap items-center gap-2 self-start md:self-auto shrink-0" x-show="activeTab === 'serp'">
          <div class="flex items-center p-1 rounded-xl bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 gap-0.5">
            <span class="text-[10px] font-mono tabular-nums font-semibold text-slate-500 uppercase px-1.5 hidden sm:inline">Pace</span>
            <button type="button" @click="growthPaceFilter = '24h'" class="px-2 py-1 rounded-lg text-xs font-semibold transition cursor-pointer font-mono tabular-nums" :class="growthPaceFilter === '24h' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shadow-xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'" title="24h Velocity Delta">24h</button>
            <button type="button" @click="growthPaceFilter = 'all'" class="px-2 py-1 rounded-lg text-xs font-semibold transition cursor-pointer font-mono tabular-nums" :class="growthPaceFilter === 'all' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shadow-xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'" title="All-Time Total Engagement">All</button>
          </div>

          <div x-show="viewMode === 'table'" class="relative" @click.outside="isSerpColumnsOpen = false" @keydown.escape.window="isSerpColumnsOpen = false">
            <button type="button" @click="isSerpColumnsOpen = !isSerpColumnsOpen"
                    aria-haspopup="menu" :aria-expanded="isSerpColumnsOpen" aria-label="Toggle SERP table columns"
                    class="px-2.5 py-1.5 rounded-xl bg-white dark:bg-slate-950 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 text-xs font-semibold flex items-center space-x-1.5 cursor-pointer">
              <i data-lucide="columns-3" class="w-3.5 h-3.5 text-slate-500"></i>
              <span>Columns</span>
              <template x-if="hiddenSerpColumnCount > 0">
                <span class="px-1.5 py-0.2 rounded-full text-[10px] font-mono tabular-nums bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400" x-text="'-' + hiddenSerpColumnCount"></span>
              </template>
            </button>
            <div x-show="isSerpColumnsOpen" x-cloak role="menu" aria-label="SERP Matrix columns"
                 class="absolute right-0 mt-2 w-56 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xl p-2 space-y-0.5 z-40 text-xs">
              <div class="px-2 py-1.5 text-[10px] font-mono uppercase text-slate-600 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
                <span>SERP Columns</span>
                <button type="button" @click="resetSerpColumns()" class="text-slate-900 dark:text-slate-100 underline cursor-pointer">Reset</button>
              </div>
              <template x-for="col in serpColumnDefinitions" :key="col.key">
                <label class="flex items-center justify-between px-2 py-1.5 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer">
                  <span class="flex items-center space-x-2">
                    <input type="checkbox" :checked="Boolean(serpVisibleColumns[col.key])" :disabled="col.required" @change="toggleSerpColumn(col.key)" class="w-3.5 h-3.5 rounded text-slate-900 border-slate-300 dark:border-slate-700">
                    <span class="text-xs text-slate-700 dark:text-slate-300" x-text="col.label"></span>
                  </span>
                  <span x-show="!serpVisibleColumns[col.key]" class="text-[10px] font-mono text-slate-400">Hidden</span>
                </label>
              </template>
            </div>
          </div>

          <div class="flex items-center p-1 rounded-xl bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
            <button type="button" @click="viewMode = 'table'" aria-label="Table view" class="px-2.5 py-1 rounded-lg text-xs font-semibold transition flex items-center space-x-1 cursor-pointer" :class="viewMode === 'table' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shadow-xs' : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'" title="Table View">
              <i data-lucide="table" class="w-3.5 h-3.5"></i>
              <span class="hidden sm:inline">Table</span>
            </button>
            <button type="button" @click="viewMode = 'cards'" aria-label="Cards view" class="px-2.5 py-1 rounded-lg text-xs font-semibold transition flex items-center space-x-1 cursor-pointer" :class="viewMode === 'cards' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shadow-xs' : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'" title="Cards Grid View">
              <i data-lucide="layout-grid" class="w-3.5 h-3.5"></i>
              <span class="hidden sm:inline">Cards</span>
            </button>
          </div>
        </div>
      </div>

      <div x-show="activeTab === 'serp'" class="px-4 sm:px-6 py-3 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div class="flex flex-wrap items-center gap-1.5">
          <button type="button" @click="serpScope = 'all'; pinPage = 1" class="px-3 py-1.5 rounded-xl text-xs font-semibold transition cursor-pointer flex items-center space-x-1.5 border" :class="serpScopeBtnClass('all')" :title="'Showing ' + allCombinedPins.length + ' of ' + totalCatalogCount + ' total catalog pins'">
            <span>All Pins</span>
            <span class="px-1.5 py-0.2 rounded-full text-[10px] font-mono tabular-nums" :class="serpScopeBadgeClass('all')" x-text="totalCatalogCount > allCombinedPins.length ? (allCombinedPins.length + ' / ' + totalCatalogCount) : totalCatalogCount"></span>
          </button>
          <button type="button" @click="serpScope = 'active'; pinPage = 1" class="px-3 py-1.5 rounded-xl text-xs font-semibold transition cursor-pointer flex items-center space-x-1.5 border" :class="serpScopeBtnClass('active')">
            <span>Active SERP</span>
            <span class="px-1.5 py-0.2 rounded-full text-[10px] font-mono tabular-nums" :class="serpScopeBadgeClass('active')" x-text="(selectedKeywordDetails?.current_pins || []).length"></span>
          </button>
          <button type="button" @click="serpScope = 'guest_gems'; pinPage = 1" class="px-3 py-1.5 rounded-xl text-xs font-semibold transition cursor-pointer flex items-center space-x-1.5 border" :class="serpScopeBtnClass('guest_gems', 'sky')" title="Guest-only SERP pins and unresolved Guest image signatures">
            <span>Guest Gems</span>
            <span class="px-1.5 py-0.2 rounded-full text-[10px] font-mono tabular-nums" :class="serpScopeBadgeClass('guest_gems', 'sky')" x-text="guestGemPinsCount"></span>
          </button>
          <button type="button" @click="serpScope = 'displaced'; pinPage = 1; if(selectedKeyword && displacedVaultPins.length === 0) fetchDisplacedPins()" class="px-3 py-1.5 rounded-xl text-xs font-semibold transition cursor-pointer flex items-center space-x-1.5 border" :class="serpScopeBtnClass('displaced')">
            <span>Displaced Vault</span>
            <span class="px-1.5 py-0.2 rounded-full text-[10px] font-mono tabular-nums" :class="serpScopeBadgeClass('displaced')" x-text="totalDisplacedCount > displacedVaultPins.length ? (displacedVaultPins.length + ' / ' + totalDisplacedCount) : totalDisplacedCount"></span>
          </button>
          <button type="button" @click="serpScope = 'breakout'; pinPage = 1" class="px-3 py-1.5 rounded-xl text-xs font-semibold transition cursor-pointer flex items-center space-x-1.5 border" :class="serpScopeBtnClass('breakout')">
            <span>Breakouts</span>
            <span class="px-1.5 py-0.2 rounded-full text-[10px] font-mono tabular-nums" :class="serpScopeBadgeClass('breakout')" x-text="breakoutPins.length"></span>
          </button>
          <button type="button" @click="serpScope = 'velocity'; pinPage = 1" class="px-3 py-1.5 rounded-xl text-xs font-semibold transition cursor-pointer flex items-center space-x-1.5 border" :class="serpScopeBtnClass('velocity')">
            <span>High Velocity</span>
          </button>

          <template x-if="activeVisualTagFilter">
            <div class="flex items-center space-x-1.5 px-2.5 py-1 rounded-xl bg-slate-200 dark:bg-slate-800 text-slate-800 dark:text-slate-200 border border-slate-300 dark:border-slate-700 text-xs">
              <span class="font-semibold font-mono tabular-nums" x-text="'Tag: #' + decodeText(activeVisualTagFilter)"></span>
              <button type="button" @click="activeVisualTagFilter = ''; pinPage = 1" aria-label="Clear visual tag filter" class="hover:text-slate-950 dark:hover:text-white cursor-pointer"><i data-lucide="x" class="w-3 h-3"></i></button>
            </div>
          </template>
          <template x-if="activeDomainFilter">
            <div class="flex items-center space-x-1.5 px-2.5 py-1 rounded-xl bg-slate-200 dark:bg-slate-800 text-slate-800 dark:text-slate-200 border border-slate-300 dark:border-slate-700 text-xs">
              <span class="font-semibold font-mono tabular-nums" x-text="'Domain: ' + activeDomainFilter"></span>
              <button type="button" @click="activeDomainFilter = ''; pinPage = 1" aria-label="Clear domain filter" class="hover:text-slate-950 dark:hover:text-white cursor-pointer"><i data-lucide="x" class="w-3 h-3"></i></button>
            </div>
          </template>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <div class="relative">
            <i data-lucide="search" class="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2"></i>
            <input type="text" x-model="pinSearch" @input="pinPage = 1" aria-label="Filter SERP pins by title, creator, or domain" placeholder="Filter title, creator, domain..." class="w-44 sm:w-52 pl-8 pr-7 py-1.5 text-xs rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-800 dark:text-slate-200 focus:outline-none focus:ring-2 focus:ring-slate-400/40">
            <button type="button" x-show="pinSearch" @click="pinSearch = ''; pinPage = 1" aria-label="Clear pin filter" class="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 p-0.5 cursor-pointer"><i data-lucide="x" class="w-3 h-3"></i></button>
          </div>
          <select x-model="formatFilter" @change="pinPage = 1" aria-label="Filter pin format" class="px-2.5 py-1.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-700 dark:text-slate-300 focus:outline-none cursor-pointer">
            <option value="ALL">All Formats</option>
            <option value="STANDARD IMAGE">Standard Image</option>
            <option value="VIDEO PIN">Video Pin</option>
            <option value="IDEA PIN">Idea Pin</option>
            <option value="PRODUCT CARD">Product Card</option>
          </select>
          <select x-model="pinSort" @change="pinPage = 1" aria-label="Sort SERP pins" class="px-2.5 py-1.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-700 dark:text-slate-300 focus:outline-none cursor-pointer">
            <option value="rank" x-text="'Sort: SERP Rank #1-' + effectiveSerpTopN">Sort: SERP Rank</option>
            <option value="velocity">Sort: 24h Velocity</option>
            <option value="saves">Sort: Saves</option>
            <option value="age">Sort: Newest First</option>
          </select>
          <select x-model="pinPageSize" @change="pinPage = 1" aria-label="Pins per page" class="px-2.5 py-1.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-xs font-mono tabular-nums font-medium text-slate-700 dark:text-slate-300 focus:outline-none cursor-pointer">
            <option :value="25">25 / page</option>
            <option :value="50">50 / page</option>
            <option :value="100">100 / page</option>
            <option value="all">All Pins</option>
          </select>
        </div>
      </div>`;
}
