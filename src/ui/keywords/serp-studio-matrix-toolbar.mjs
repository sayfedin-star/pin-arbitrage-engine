/**
 * SERP Studio Matrix — Toolbar, Scope Filters & Inline Displaced/Newborn Controls
 */
const CHIP_X = 'inline-flex items-center justify-center w-5 h-5 rounded kw-ico kw-rf';
const TAB_BTN = 'px-3 py-2 rounded-xl text-xs font-semibold inline-flex items-center gap-2 cursor-pointer kw-rf';
const SCOPE_BTN = 'px-3 py-1.5 rounded-xl text-xs font-semibold cursor-pointer inline-flex items-center gap-1.5 border kw-rf';
const NB_PILL = 'px-2.5 py-1 rounded-lg text-[11px] font-medium border kw-rf kw-n';
const SEL_CLS = 'px-2.5 py-1.5 rounded-xl kw-s kw-t text-xs font-medium cursor-pointer kw-rf';

export function renderSerpStudioToolbar() {
  return `      <div class="px-4 sm:px-6 py-3.5 border-b kw-b flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div class="flex flex-wrap items-center gap-1.5" role="tablist" aria-label="SERP Studio sections">
          <button type="button" role="tab" :aria-selected="activeTab === 'serp'" @click="setStudioTab('serp')" class="${TAB_BTN}" :class="serpTabBtnClass('serp')">
            <i data-lucide="list-ordered" class="w-4 h-4" aria-hidden="true"></i><span>SERP &amp; Newborn Matrix</span>
            <span class="px-1.5 py-0.2 rounded-full text-[10px] kw-n font-semibold" :class="serpTabBadgeClass('serp')" x-text="filteredPins.length || 0"></span>
          </button>
          <button type="button" role="tab" :aria-selected="activeTab === 'promoted'" @click="setStudioTab('promoted')" class="${TAB_BTN}" :class="serpTabBtnClass('promoted')">
            <i data-lucide="megaphone" class="w-4 h-4" aria-hidden="true"></i><span>Promoted Ads</span>
            <span class="px-1.5 py-0.2 rounded-full text-[10px] kw-n font-semibold" :class="serpTabBadgeClass('promoted', 'amber')" x-text="promotedTabCount"></span>
          </button>
          <button type="button" role="tab" :aria-selected="activeTab === 'intelligence'" @click="setStudioTab('intelligence')" class="${TAB_BTN}" :class="serpTabBtnClass('intelligence')">
            <i data-lucide="sparkles" class="w-4 h-4" aria-hidden="true"></i><span>Taxonomy &amp; Trend Intelligence</span>
            <span class="px-1.5 py-0.2 rounded-full text-[10px] kw-n font-semibold" :class="serpTabBadgeClass('intelligence')" x-text="trendsData?.current_index != null ? trendsData.current_index + '/100' : '52w'"></span>
          </button>
        </div>

        <div class="flex flex-wrap items-center gap-2 self-start md:self-auto shrink-0" x-show="activeTab === 'serp'">
          <div x-show="viewMode === 'table'" class="relative" @click.outside="isSerpColumnsOpen = false" @keydown.escape.window="isSerpColumnsOpen = false">
            <button type="button" @click="isSerpColumnsOpen = !isSerpColumnsOpen" aria-haspopup="menu" :aria-expanded="isSerpColumnsOpen" aria-label="Toggle SERP table columns" class="px-2.5 py-1.5 rounded-xl kw-btn text-xs font-semibold inline-flex items-center gap-1.5 kw-rf">
              <i data-lucide="columns-3" class="w-3.5 h-3.5 kw-m" aria-hidden="true"></i><span>Columns</span>
              <template x-if="hiddenSerpColumnCount > 0"><span class="px-1.5 py-0.2 rounded-full text-[10px] kw-n kw-p" x-text="'-' + hiddenSerpColumnCount"></span></template>
            </button>
            <div x-show="isSerpColumnsOpen" x-cloak role="menu" aria-label="SERP Matrix columns" class="absolute right-0 mt-2 w-56 rounded-xl kw-s shadow-xl p-2 space-y-0.5 z-40 text-xs">
              <div class="px-2 py-1.5 text-[10px] kw-n uppercase kw-m border-b kw-b flex items-center justify-between">
                <span>SERP Columns</span>
                <button type="button" @click="resetSerpColumns()" class="kw-i underline cursor-pointer kw-rf">Reset</button>
              </div>
              <template x-for="col in serpColumnDefinitions" :key="col.key">
                <label class="flex items-center justify-between px-2 py-1.5 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer">
                  <span class="flex items-center gap-2">
                    <input type="checkbox" :checked="Boolean(serpVisibleColumns[col.key])" :disabled="col.required" @change="toggleSerpColumn(col.key)" class="w-3.5 h-3.5 rounded">
                    <span class="text-xs kw-t" x-text="col.label"></span>
                  </span>
                  <span x-show="!serpVisibleColumns[col.key]" class="text-[10px] kw-n kw-m">Hidden</span>
                </label>
              </template>
            </div>
          </div>

          <div class="flex items-center p-1 rounded-xl kw-w">
            <button type="button" @click="viewMode = 'table'" aria-label="Table view" class="px-2.5 py-1 rounded-lg text-xs font-semibold inline-flex items-center gap-1 cursor-pointer kw-rf" :class="viewMode === 'table' ? 'kw-pri' : 'kw-m'" title="Table View">
              <i data-lucide="table" class="w-3.5 h-3.5" aria-hidden="true"></i><span class="hidden sm:inline">Table</span>
            </button>
            <button type="button" @click="viewMode = 'cards'" aria-label="Cards view" class="px-2.5 py-1 rounded-lg text-xs font-semibold inline-flex items-center gap-1 cursor-pointer kw-rf" :class="viewMode === 'cards' ? 'kw-pri' : 'kw-m'" title="Cards Grid View">
              <i data-lucide="layout-grid" class="w-3.5 h-3.5" aria-hidden="true"></i><span class="hidden sm:inline">Cards</span>
            </button>
          </div>
        </div>
      </div>

      <div x-show="activeTab === 'serp'" class="px-4 sm:px-6 py-3 border-b kw-b kw-w flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div class="flex flex-wrap items-center gap-1.5">
          <button type="button" @click="setSerpScope('all')" class="${SCOPE_BTN}" :class="serpScopeBtnClass('all')" :title="'Showing ' + allCombinedPins.length + ' of ' + totalCatalogCount + ' total pins'">
            <span>All Pins</span>
            <span class="px-1.5 py-0.2 rounded-full text-[10px] kw-n" :class="serpScopeBadgeClass('all')" x-text="totalCatalogCount > allCombinedPins.length ? (allCombinedPins.length + ' / ' + totalCatalogCount) : totalCatalogCount"></span>
          </button>
          <button type="button" @click="setSerpScope('active')" class="${SCOPE_BTN}" :class="serpScopeBtnClass('active')">
            <span>Active SERP</span>
            <span class="px-1.5 py-0.2 rounded-full text-[10px] kw-n" :class="serpScopeBadgeClass('active')" x-text="(selectedKeywordDetails?.current_pins || []).length"></span>
          </button>
          <button type="button" @click="setSerpScope('guest_only')" class="${SCOPE_BTN}" :class="serpScopeBtnClass('guest_only', 'sky')" title="Guest-only SERP pins and unresolved Guest image signatures">
            <span>Guest Gems</span>
            <span class="px-1.5 py-0.2 rounded-full text-[10px] kw-n" :class="serpScopeBadgeClass('guest_only', 'sky')" x-text="guestGemPinsCount"></span>
          </button>
          <button type="button" @click="setSerpScope('newborn')" class="${SCOPE_BTN}" :class="serpScopeBtnClass('newborn', 'emerald')" title="Freshly discovered Newborn breakout pins linked to this keyword">
            <span>Newborn</span>
            <span class="px-1.5 py-0.2 rounded-full text-[10px] kw-n" :class="serpScopeBadgeClass('newborn', 'emerald')" x-text="newbornScopedCount"></span>
          </button>
          <button type="button" @click="setSerpScope('displaced')" class="${SCOPE_BTN}" :class="serpScopeBtnClass('displaced')">
            <span>Displaced Vault</span>
            <span class="px-1.5 py-0.2 rounded-full text-[10px] kw-n" :class="serpScopeBadgeClass('displaced')" x-text="totalDisplacedCount > displacedVaultPins.length ? (displacedVaultPins.length + ' / ' + totalDisplacedCount) : totalDisplacedCount"></span>
          </button>

          <template x-if="activeVisualTagFilter">
            <div class="inline-flex items-center gap-1 px-2.5 py-1 rounded-xl kw-p text-xs">
              <span class="font-semibold kw-n" x-text="'Tag: #' + decodeText(activeVisualTagFilter)"></span>
              <button type="button" @click="activeVisualTagFilter = ''; pinPage = 1" aria-label="Clear visual tag filter" class="${CHIP_X}"><i data-lucide="x" class="w-3 h-3" aria-hidden="true"></i></button>
            </div>
          </template>
          <template x-if="activeVisualTagPair">
            <div class="inline-flex items-center gap-1 px-2.5 py-1 rounded-xl kw-p text-xs">
              <span class="font-semibold kw-n" x-text="'Pattern: #' + decodeText(activeVisualTagPair.tagA) + ' + #' + decodeText(activeVisualTagPair.tagB) + (activeVisualTagPair.extraTags?.length ? (' + #' + decodeText(activeVisualTagPair.extraTags[0])) : '')"></span>
              <button type="button" @click="activeVisualTagPair = null; pinPage = 1" aria-label="Clear visual tag pattern filter" class="${CHIP_X}"><i data-lucide="x" class="w-3 h-3" aria-hidden="true"></i></button>
            </div>
          </template>
          <template x-if="activeDomainFilter">
            <div class="inline-flex items-center gap-1 px-2.5 py-1 rounded-xl kw-p text-xs">
              <span class="font-semibold kw-n" x-text="'Domain: ' + activeDomainFilter"></span>
              <button type="button" @click="activeDomainFilter = ''; pinPage = 1" aria-label="Clear domain filter" class="${CHIP_X}"><i data-lucide="x" class="w-3 h-3" aria-hidden="true"></i></button>
            </div>
          </template>
          <template x-if="activeCreatorFilter">
            <div class="inline-flex items-center gap-1 px-2.5 py-1 rounded-xl kw-p text-xs">
              <span class="font-semibold kw-n" x-text="'Creator: @' + activeCreatorFilter"></span>
              <button type="button" @click="activeCreatorFilter = ''; pinPage = 1" aria-label="Clear creator filter" class="${CHIP_X}"><i data-lucide="x" class="w-3 h-3" aria-hidden="true"></i></button>
            </div>
          </template>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <div class="relative">
            <i data-lucide="search" class="w-3.5 h-3.5 kw-m absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" aria-hidden="true"></i>
            <input type="text" x-model="pinSearch" @input="pinPage = 1" aria-label="Filter SERP pins by title, creator, or domain" placeholder="Filter title, creator, domain..." class="w-44 sm:w-52 pl-8 pr-7 py-1.5 text-xs rounded-xl kw-s kw-i kw-rf">
            <button type="button" x-show="pinSearch" @click="pinSearch = ''; pinPage = 1" aria-label="Clear pin filter" class="absolute right-2 top-1/2 -translate-y-1/2 inline-flex items-center justify-center w-6 h-6 rounded kw-ico kw-rf"><i data-lucide="x" class="w-3 h-3" aria-hidden="true"></i></button>
          </div>
          <select x-model="formatFilter" @change="pinPage = 1" aria-label="Filter pin format" class="${SEL_CLS}">
            <option value="ALL">All Formats</option>
            <option value="STANDARD IMAGE">Standard Image</option>
            <option value="VIDEO PIN">Video Pin</option>
            <option value="IDEA PIN">Idea Pin</option>
            <option value="PRODUCT PIN">Product Pin</option>
            <option value="CAROUSEL">Carousel</option>
          </select>
          <select x-model="pinSort" @change="pinPage = 1" aria-label="Sort SERP pins" class="${SEL_CLS}">
            <option value="rank" x-text="'Sort: SERP Rank #1-' + effectiveSerpTopN">Sort: SERP Rank</option>
            <option value="velocity">Sort: 24h Velocity</option>
            <option value="saves">Sort: Saves</option>
            <option value="age">Sort: Newest First</option>
          </select>
          <select x-model.number="pinPageSize" @change="onPinPageSizeChange()" aria-label="Pins per page" class="${SEL_CLS} kw-n">
            <option :value="10">10 / page</option>
            <option :value="25">25 / page</option>
            <option :value="50">50 / page</option>
          </select>
        </div>
      </div>

      <!-- Inline Displaced Vault Filter Pills (Visible when serpScope === 'displaced') -->
      <div x-show="activeTab === 'serp' && serpScope === 'displaced'" x-cloak class="px-4 sm:px-6 py-2.5 border-b kw-b kw-s flex flex-wrap items-center justify-between gap-2.5">
        <div class="flex flex-wrap items-center gap-1.5" role="group" aria-label="Displaced Vault filter">
          <button type="button" @click="setDisplacedFilter('all')" class="${NB_PILL} inline-flex items-center gap-1.5 cursor-pointer" :class="displacedFilter === 'all' ? 'kw-pri font-semibold' : 'kw-btn'">
            <span>All Displaced</span>
            <span class="px-1.5 py-0.2 rounded-full text-[10px]" x-text="displacedAllTotal || totalDisplacedCount">0</span>
          </button>
          <button type="button" @click="setDisplacedFilter('resolved')" class="${NB_PILL} inline-flex items-center gap-1.5 cursor-pointer" :class="displacedFilter === 'resolved' ? 'kw-pri font-semibold' : 'kw-btn'">
            <span>Resolved Pins</span>
            <span class="px-1.5 py-0.2 rounded-full text-[10px]" x-text="displacedResolvedTotal">0</span>
          </button>
          <button type="button" @click="setDisplacedFilter('unresolved')" class="${NB_PILL} inline-flex items-center gap-1.5 cursor-pointer" :class="displacedFilter === 'unresolved' ? 'kw-pri font-semibold' : 'kw-btn'">
            <span>Unresolved Guest</span>
            <span class="px-1.5 py-0.2 rounded-full text-[10px]" x-text="displacedUnresolvedTotal">0</span>
          </button>
        </div>
        <button type="button" @click="fetchDisplacedPins(selectedKeyword?.id, { page: effectivePinPage })" :disabled="isDisplacedLoading || !selectedKeyword?.id" class="px-2.5 py-1.5 rounded-xl text-xs font-semibold kw-btn inline-flex items-center gap-1.5 disabled:opacity-50 kw-rf">
          <i data-lucide="refresh-cw" class="w-3.5 h-3.5" :class="isDisplacedLoading ? 'animate-spin' : ''" aria-hidden="true"></i><span>Refresh Vault</span>
        </button>
      </div>

      <!-- Inline Newborn Controls (Visible when serpScope === 'newborn') -->
      <div x-show="activeTab === 'serp' && serpScope === 'newborn'" x-cloak class="px-4 sm:px-6 py-2.5 border-b kw-b kw-s flex flex-col lg:flex-row lg:items-center justify-between gap-2.5">
        <div class="flex flex-wrap items-center gap-1.5">
          <span class="text-[10px] font-semibold uppercase tracking-wider kw-m kw-n mr-1">Window</span>
          <template x-for="w in [{k:'all',l:'All'},{k:'7d',l:'<=7d'},{k:'14d',l:'<=14d'},{k:'30d',l:'<=30d'},{k:'60d',l:'<=60d'},{k:'90d',l:'<=90d'}]" :key="w.k">
            <button type="button" @click="setNewbornAgeWindow(w.k)" class="${NB_PILL}" :class="newbornAgeWindow === w.k ? 'kw-pri font-semibold' : 'kw-btn'" x-text="w.l"></button>
          </template>
          <span class="h-4 w-px bg-slate-200 dark:bg-slate-800 mx-1 hidden sm:inline-block"></span>
          <span class="text-[10px] font-semibold uppercase tracking-wider kw-m kw-n mr-1">Stage</span>
          <template x-for="st in [{k:'all',l:'All'},{k:'discovered',l:'Discovered'},{k:'tracked',l:'Tracked'}]" :key="st.k">
            <button type="button" @click="setNewbornStageFilter(st.k)" class="${NB_PILL}" :class="newbornStageFilter === st.k ? 'kw-pri font-semibold' : 'kw-btn'" x-text="st.l"></button>
          </template>
        </div>
        <div class="flex flex-wrap items-center gap-2 shrink-0">
          <button type="button" @click="fetchKeywordNewborn({ resetOffset: true, force: true })" :disabled="isNewbornLoading || !selectedKeyword?.id" class="px-2.5 py-1.5 rounded-xl text-xs font-semibold kw-btn inline-flex items-center gap-1.5 disabled:opacity-50 kw-rf">
            <i data-lucide="refresh-cw" class="w-3.5 h-3.5" :class="isNewbornLoading ? 'animate-spin' : ''" aria-hidden="true"></i><span>Refresh</span>
          </button>
          <button type="button" @click="triggerKeywordNewbornExtract()" :disabled="isExtractingNewborn || !selectedKeyword?.id" class="px-3.5 py-1.5 rounded-xl text-xs font-semibold kw-pri inline-flex items-center gap-1.5 disabled:opacity-50 shadow-xs kw-rf">
            <i data-lucide="sprout" class="w-3.5 h-3.5" :class="isExtractingNewborn ? 'animate-spin' : ''" aria-hidden="true"></i>
            <span x-text="isExtractingNewborn ? 'Queueing...' : 'Extract Newborn'">Extract Newborn</span>
          </button>
        </div>
      </div>`;
}
