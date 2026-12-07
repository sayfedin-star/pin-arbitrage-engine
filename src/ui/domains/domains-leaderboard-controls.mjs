/**
 * Domain Radar Leaderboard Controls — Executive KPI Strip & 2-Tier Filter Bar
 * (`src/ui/domains/domains-leaderboard-controls.mjs`)
 */

export function getDomainsLeaderboardControlsHtml() {
  return `    <!-- TOP 5 EXECUTIVE KPI CARDS -->
    <div class="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3.5">
      <!-- 1. Total Ranked Domains -->
      <div @click="setPreset('all')" role="button" tabindex="0"
           @keydown.enter.prevent="setPreset('all')" @keydown.space.prevent="setPreset('all')"
           class="bg-white dark:bg-slate-900 border rounded-2xl p-4 flex flex-col gap-1 shadow-xs cursor-pointer transition hover:border-slate-400 dark:hover:border-slate-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
           :class="activePreset === 'all' ? 'border-slate-900 dark:border-slate-100 ring-1 ring-slate-900/15 dark:ring-slate-100/20' : 'border-slate-200 dark:border-slate-800'"
           title="Reset filters and view all domains">
        <div class="flex items-center justify-between text-slate-500 dark:text-slate-400">
          <span class="text-[10px] font-mono tabular-nums uppercase tracking-wider font-semibold">Ranked Domains</span>
          <i data-lucide="globe" class="w-3.5 h-3.5 text-slate-500 dark:text-slate-400 shrink-0" aria-hidden="true"></i>
        </div>
        <span class="text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100" x-text="formatNumber(overview.total_domains)">0</span>
        <span class="text-[11px] text-slate-500 dark:text-slate-400">Indexed domains (click to reset)</span>
      </div>

      <!-- 2. Top-5 SERP Monopoly -->
      <div class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 flex flex-col gap-1 shadow-xs">
        <div class="flex items-center justify-between text-slate-500 dark:text-slate-400">
          <span class="text-[10px] font-mono tabular-nums uppercase tracking-wider font-semibold">Top-5 Share</span>
          <i data-lucide="trophy" class="w-3.5 h-3.5 text-slate-500 dark:text-slate-400 shrink-0" aria-hidden="true"></i>
        </div>
        <span class="text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100" x-text="(overview.top5_monopoly_pct || 0) + '%'">0%</span>
        <div class="w-full bg-slate-100 dark:bg-slate-800 rounded-full h-1.5 mt-1 overflow-hidden">
          <div class="bg-slate-900 dark:bg-slate-100 h-1.5 rounded-full transition-all duration-500" :style="'width: ' + Math.min(100, overview.top5_monopoly_pct || 0) + '%'"></div>
        </div>
      </div>

      <!-- 3. Baby Giants (< 2 Years) -->
      <div @click="setPreset(activePreset === 'baby_giants' ? 'all' : 'baby_giants')" role="button" tabindex="0"
           @keydown.enter.prevent="setPreset(activePreset === 'baby_giants' ? 'all' : 'baby_giants')"
           @keydown.space.prevent="setPreset(activePreset === 'baby_giants' ? 'all' : 'baby_giants')"
           class="bg-white dark:bg-slate-900 border rounded-2xl p-4 flex flex-col gap-1 shadow-xs cursor-pointer transition hover:border-slate-400 dark:hover:border-slate-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
           :class="activePreset === 'baby_giants' ? 'border-slate-900 dark:border-slate-100 ring-1 ring-slate-900/15 dark:ring-slate-100/20' : 'border-slate-200 dark:border-slate-800'">
        <div class="flex items-center justify-between text-slate-500 dark:text-slate-400">
          <span class="text-[10px] font-mono tabular-nums uppercase tracking-wider font-semibold">Young Domains (&lt; 2y)</span>
          <i data-lucide="sprout" class="w-3.5 h-3.5 text-slate-500 dark:text-slate-400 shrink-0" aria-hidden="true"></i>
        </div>
        <span class="text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100" x-text="formatNumber(overview.baby_giants_count)">0</span>
        <span class="text-[11px] text-slate-500 dark:text-slate-400">&lt; 2y with Top 10 or 1k+ saves</span>
      </div>

      <!-- 4. Multi-Account Networks -->
      <div @click="setPreset(activePreset === 'multi_account' ? 'all' : 'multi_account')" role="button" tabindex="0"
           @keydown.enter.prevent="setPreset(activePreset === 'multi_account' ? 'all' : 'multi_account')"
           @keydown.space.prevent="setPreset(activePreset === 'multi_account' ? 'all' : 'multi_account')"
           class="bg-white dark:bg-slate-900 border rounded-2xl p-4 flex flex-col gap-1 shadow-xs cursor-pointer transition hover:border-slate-400 dark:hover:border-slate-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
           :class="activePreset === 'multi_account' ? 'border-slate-900 dark:border-slate-100 ring-1 ring-slate-900/15 dark:ring-slate-100/20' : 'border-slate-200 dark:border-slate-800'">
        <div class="flex items-center justify-between text-slate-500 dark:text-slate-400">
          <span class="text-[10px] font-mono tabular-nums uppercase tracking-wider font-semibold">Multi-Account</span>
          <i data-lucide="git-fork" class="w-3.5 h-3.5 text-slate-500 dark:text-slate-400 shrink-0" aria-hidden="true"></i>
        </div>
        <span class="text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100" x-text="formatNumber(overview.multi_account_count)">0</span>
        <span class="text-[11px] text-slate-500 dark:text-slate-400">2+ creators driving traffic</span>
      </div>

      <!-- 5. Avg Pin-to-URL Multiplier -->
      <div @click="setPreset(activePreset === 'high_multipliers' ? 'all' : 'high_multipliers')" role="button" tabindex="0"
           @keydown.enter.prevent="setPreset(activePreset === 'high_multipliers' ? 'all' : 'high_multipliers')"
           @keydown.space.prevent="setPreset(activePreset === 'high_multipliers' ? 'all' : 'high_multipliers')"
           class="bg-white dark:bg-slate-900 border rounded-2xl p-4 flex flex-col gap-1 shadow-xs cursor-pointer transition hover:border-slate-400 dark:hover:border-slate-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
           :class="activePreset === 'high_multipliers' ? 'border-slate-900 dark:border-slate-100 ring-1 ring-slate-900/15 dark:ring-slate-100/20' : 'border-slate-200 dark:border-slate-800'"
           title="Filter by high multipliers (3.0x+ pins per URL)">
        <div class="flex items-center justify-between text-slate-500 dark:text-slate-400">
          <span class="text-[10px] font-mono tabular-nums uppercase tracking-wider font-semibold">Avg Pins / URL</span>
          <i data-lucide="repeat" class="w-3.5 h-3.5 text-slate-500 dark:text-slate-400 shrink-0" aria-hidden="true"></i>
        </div>
        <span class="text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100" x-text="formatPinsPerUrl(overview.avg_pins_per_url, 'x')">&mdash;</span>
        <span class="text-[11px] text-slate-500 dark:text-slate-400">Click for 3x+ multipliers</span>
      </div>
    </div>

    <!-- 2-TIER CALM SLATE CONTROL BAR -->
    <div class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-3 flex flex-col gap-2.5 shadow-xs">
      <!-- Tier 1: Search, Domain Type Segmented Toggle, Presets & Batch Actions -->
      <div class="flex items-center justify-between flex-wrap gap-2">
        <div class="flex items-center gap-2 flex-wrap">
          <!-- Search Input -->
          <div class="relative w-48 sm:w-56">
            <input type="text"
                   x-model="searchQuery"
                   @input.debounce.400ms="applySearch()"
                   placeholder="Search domain..."
                   aria-label="Search domains"
                   class="w-full bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl pl-8 pr-7 py-1.5 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-slate-500">
            <i data-lucide="search" class="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2 pointer-events-none" aria-hidden="true"></i>
            <button x-show="searchQuery"
                    type="button"
                    aria-label="Clear domain search"
                    @click="searchQuery = ''; applySearch()"
                    class="absolute right-2 top-1.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 p-0.5 cursor-pointer">
              <i data-lucide="x" class="w-3 h-3" aria-hidden="true"></i>
            </button>
          </div>

          <!-- Explicit External Domains vs Linkless Segmented Control -->
          <div role="group" aria-label="Domain source filter" class="inline-flex items-center rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-0.5 text-xs">
            <button type="button"
                    @click="setDomainTypeFilter('all')"
                    :aria-pressed="domainTypeFilter === 'all'"
                    class="px-2.5 py-1 rounded-lg font-medium transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                    :class="domainTypeFilter === 'all' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold shadow-2xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">
              All
            </button>
            <button type="button"
                    @click="setDomainTypeFilter('external')"
                    :aria-pressed="domainTypeFilter === 'external'"
                    class="px-2.5 py-1 rounded-lg font-medium transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                    :class="domainTypeFilter === 'external' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold shadow-2xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'"
                    title="Show all external websites and platforms (excludes organic linkless pins)">
              External Domains
            </button>
            <button type="button"
                    @click="setDomainTypeFilter('linkless')"
                    :aria-pressed="domainTypeFilter === 'linkless'"
                    class="px-2.5 py-1 rounded-lg font-medium transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                    :class="domainTypeFilter === 'linkless' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold shadow-2xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'"
                    title="Show organic direct uploads with no outbound domain link">
              Linkless
            </button>
          </div>
        </div>

        <!-- Presets & Target Domains -->
        <div class="flex items-center gap-1.5 flex-wrap">
          <button type="button" @click="setPreset('all')"
                  class="px-2.5 py-1 rounded-xl text-xs font-medium transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                  :class="activePreset === 'all' && !pinnedOnly ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold shadow-2xs' : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800'">
            All Presets
          </button>
          <button type="button" @click="setPreset(activePreset === 'baby_giants' ? 'all' : 'baby_giants')"
                  class="px-2.5 py-1 rounded-xl text-xs font-medium transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                  :class="activePreset === 'baby_giants' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold shadow-2xs' : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800'">
            Young Giants
          </button>
          <button type="button" @click="setPreset(activePreset === 'easy_arbitrage' ? 'all' : 'easy_arbitrage')"
                  class="px-2.5 py-1 rounded-xl text-xs font-medium transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                  :class="activePreset === 'easy_arbitrage' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold shadow-2xs' : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800'">
            Low Competition
          </button>
          <button type="button" @click="setPreset(activePreset === 'bleeding_giants' ? 'all' : 'bleeding_giants')"
                  class="px-2.5 py-1 rounded-xl text-xs font-medium transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                  :class="activePreset === 'bleeding_giants' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold shadow-2xs' : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800'">
            Decaying
          </button>
          <button type="button" @click="setPreset(activePreset === 'high_multipliers' ? 'all' : 'high_multipliers')"
                  class="px-2.5 py-1 rounded-xl text-xs font-medium transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                  :class="activePreset === 'high_multipliers' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold shadow-2xs' : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800'">
            High Mult
          </button>
          <button type="button" @click="setPreset(activePreset === 'multi_account' ? 'all' : 'multi_account')"
                  class="px-2.5 py-1 rounded-xl text-xs font-medium transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                  :class="activePreset === 'multi_account' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold shadow-2xs' : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800'">
            Multi-Acct
          </button>
          <button type="button" @click="setPreset(activePreset === 'cluster_push_signal' ? 'all' : 'cluster_push_signal')"
                  class="px-2.5 py-1 rounded-xl text-xs font-medium transition cursor-pointer inline-flex items-center gap-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                  :class="activePreset === 'cluster_push_signal' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold shadow-2xs' : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800'"
                  title="Filter young domains (age 2y or less) backed by high-audience creators">
            <i data-lucide="zap" class="w-3 h-3 shrink-0" aria-hidden="true"></i>
            <span>Cluster Push</span>
          </button>
          <button type="button" @click="pinnedOnly = !pinnedOnly; loadDomains(true)"
                  :aria-pressed="pinnedOnly"
                  class="px-2.5 py-1 rounded-xl text-xs font-semibold transition inline-flex items-center gap-1 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                  :class="pinnedOnly ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shadow-2xs' : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800'"
                  title="Toggle pinned campaign targets">
            <span>Target Domains</span>
            <template x-if="pinnedDomains.size > 0">
              <span class="px-1.5 py-0.2 rounded-full text-[10px] font-mono tabular-nums bg-slate-200 dark:bg-slate-700 text-slate-800 dark:text-slate-200" x-text="pinnedDomains.size"></span>
            </template>
          </button>
        </div>

        <!-- Consolidated Actions Dropdown -->
        <div class="flex items-center gap-2" x-data="{ actionsOpen: false }" @click.away="actionsOpen = false">
          <div class="relative">
            <button type="button" @click="actionsOpen = !actionsOpen"
                    :aria-expanded="actionsOpen"
                    class="px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200 transition inline-flex items-center gap-1.5 shadow-2xs cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
              <span>Actions</span>
              <i data-lucide="chevron-down" class="w-3.5 h-3.5 transition-transform duration-150" :class="actionsOpen ? 'rotate-180' : ''" aria-hidden="true"></i>
              <template x-if="globalEnriching || globalAdsEnriching || batchEnriching || batchAdsEnriching">
                <span class="w-2 h-2 rounded-full bg-slate-900 dark:bg-slate-100 animate-pulse" aria-hidden="true"></span>
              </template>
            </button>

            <div x-show="actionsOpen" x-cloak
                 x-transition:enter="transition ease-out duration-100"
                 x-transition:enter-start="transform opacity-0 scale-95"
                 x-transition:enter-end="transform opacity-100 scale-100"
                 x-transition:leave="transition ease-in duration-75"
                 x-transition:leave-start="transform opacity-100 scale-100"
                 x-transition:leave-end="transform opacity-0 scale-95"
                 class="absolute right-0 mt-1.5 w-56 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xl py-1.5 z-40 text-xs flex flex-col font-medium">
              <button type="button" @click="batchEnrichVisible(); actionsOpen = false"
                      :disabled="batchEnriching || globalEnriching"
                      class="px-3.5 py-2 text-left hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 disabled:opacity-40 transition flex items-center justify-between cursor-pointer">
                <span>Verify Page WHOIS</span>
                <span x-show="batchEnriching" class="inline-flex"><i data-lucide="loader-2" class="w-3 h-3 animate-spin" aria-hidden="true"></i></span>
              </button>
              <button type="button" @click="batchEnrichAdsVisible(); actionsOpen = false"
                      :disabled="batchAdsEnriching || globalAdsEnriching"
                      class="px-3.5 py-2 text-left hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 disabled:opacity-40 transition flex items-center justify-between cursor-pointer">
                <span>Scan Page Ads.txt</span>
                <span x-show="batchAdsEnriching" class="inline-flex"><i data-lucide="loader-2" class="w-3 h-3 animate-spin" aria-hidden="true"></i></span>
              </button>
              <div class="h-px bg-slate-100 dark:bg-slate-800 my-1"></div>
              <button type="button" @click="toggleGlobalEnrichment(); actionsOpen = false"
                      class="px-3.5 py-2 text-left hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 transition flex items-center justify-between cursor-pointer">
                <span x-text="globalEnriching ? 'Pause Auto-Age' : 'Auto-Verify All Ages'">Auto-Verify All Ages</span>
                <span x-show="globalEnriching" class="text-[10px] text-slate-500 dark:text-slate-400 font-mono tabular-nums font-bold" x-text="(globalStats.percent_complete || 0) + '%'"></span>
              </button>
              <button type="button" @click="toggleGlobalAdsEnrichment(); actionsOpen = false"
                      class="px-3.5 py-2 text-left hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 transition flex items-center justify-between cursor-pointer">
                <span x-text="globalAdsEnriching ? 'Pause Auto-Ads' : 'Auto-Verify All Ads'">Auto-Verify All Ads</span>
                <span x-show="globalAdsEnriching" class="text-[10px] text-slate-500 dark:text-slate-400 font-mono tabular-nums font-bold" x-text="(globalAdsStats.percent_complete || 0) + '%'"></span>
              </button>
              <div class="h-px bg-slate-100 dark:bg-slate-800 my-1"></div>
              <button type="button" @click="downloadDomainsCsv(); actionsOpen = false"
                      class="px-3.5 py-2 text-left hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 transition flex items-center justify-between cursor-pointer">
                <span>Export CSV</span>
                <span class="text-[10px] text-slate-400 font-mono tabular-nums">.csv</span>
              </button>
            </div>
          </div>
        </div>
      </div>

      <!-- Tier 2: Attribute Selects & Logic Toggle -->
      <div class="grid grid-cols-2 sm:grid-cols-3 gap-2 pt-2 border-t border-slate-100 dark:border-slate-800 items-center" :class="scopedFolderId ? 'lg:grid-cols-6' : 'lg:grid-cols-7'">
        <div>
          <select x-model="selectedAdNetwork" aria-label="Filter by ad network"
                  @change="loadDomains(true)"
                  class="w-full bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg px-2 py-1.5 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-500 font-medium cursor-pointer">
            <option value="all">All Ad Networks</option>
            <option value="raptive">Raptive</option>
            <option value="mediavine">Mediavine</option>
            <option value="journey">Journey</option>
            <option value="ezoic">Ezoic</option>
            <option value="hbagency">HBAgency</option>
            <option value="adsense">AdSense</option>
            <option value="affiliate_only">Affiliate Only</option>
            <option value="switched">Switched Network</option>
            <option value="unchecked">Unchecked</option>
          </select>
        </div>

        <template x-if="!scopedFolderId">
          <div>
            <select x-model="selectedFolderId" aria-label="Filter by campaign folder"
                    @change="loadDomains(true)"
                    class="w-full bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg px-2 py-1.5 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-500 font-medium cursor-pointer">
              <option value="">All Folders</option>
              <template x-for="f in folders" :key="f.id">
                <option :value="String(f.id)" :selected="String(f.id) === String(selectedFolderId)" x-text="f.name + ' (' + (f.item_count || f.keyword_count || 0) + ')'"></option>
              </template>
            </select>
          </div>
        </template>

        <div>
          <select x-model="ageFilter" aria-label="Filter by domain age"
                  @change="applyModularFilter()"
                  class="w-full bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg px-2 py-1.5 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-500 font-medium cursor-pointer"
                  :class="ageFilter !== 'all' ? 'border-slate-900 dark:border-slate-100' : ''">
            <option value="all">Any Age</option>
            <option value="le_0_5">6m or less</option>
            <option value="le_1">1y or less</option>
            <option value="le_2">2y or less (Young)</option>
            <option value="le_3">3y or less</option>
            <option value="le_5">5y or less</option>
            <option value="gt_5">Over 5y</option>
            <option value="verified">Verified Only</option>
            <option value="unchecked">Unchecked</option>
          </select>
        </div>

        <div>
          <select x-model="rankFilter" aria-label="Filter by SERP rank"
                  @change="applyModularFilter()"
                  class="w-full bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg px-2 py-1.5 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-500 font-medium cursor-pointer"
                  :class="rankFilter !== 'all' ? 'border-slate-900 dark:border-slate-100' : ''">
            <option value="all">Any Rank</option>
            <option value="top3">Top 3</option>
            <option value="top5">Top 5</option>
            <option value="top10">Top 10</option>
            <option value="top20">Top 20</option>
            <option value="displaced">Displaced</option>
            <option value="bleeding">Decaying (30%+)</option>
          </select>
        </div>

        <div>
          <select x-model="savesFilter" aria-label="Filter by saves or velocity"
                  @change="applyModularFilter()"
                  class="w-full bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg px-2 py-1.5 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-500 font-medium cursor-pointer"
                  :class="savesFilter !== 'all' ? 'border-slate-900 dark:border-slate-100' : ''">
            <option value="all">Any Saves</option>
            <option value="ge_500">500+ saves</option>
            <option value="ge_1k">1k+ saves</option>
            <option value="ge_5k">5k+ saves</option>
            <option value="ge_10k">10k+ saves</option>
            <option value="ge_50k">50k+ saves</option>
            <option value="vel_5">Velocity +5/d+</option>
            <option value="vel_20">Velocity +20/d+</option>
          </select>
        </div>

        <div>
          <select x-model="sortBy" aria-label="Sort domains by"
                  @change="loadDomains(true)"
                  class="w-full bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg px-2 py-1.5 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-500 font-mono tabular-nums cursor-pointer">
            <option value="visibility">Sort: Visibility</option>
            <option value="arbitrage_score">Sort: Opportunity Score</option>
            <option value="age_asc">Sort: Youngest</option>
            <option value="pins_count">Sort: Pins</option>
            <option value="saves">Sort: Saves</option>
            <option value="velocity">Sort: Velocity</option>
            <option value="avg_rank">Sort: Best Rank</option>
            <option value="multiplier">Sort: Multiplier</option>
            <option value="domain_asc">Sort: Domain (A-Z)</option>
            <option value="domain_desc">Sort: Domain (Z-A)</option>
          </select>
        </div>

        <div class="flex items-center justify-between gap-1.5">
          <button @click="setLogicMode(logicMode === 'and' ? 'or' : 'and')"
                  type="button"
                  class="px-2.5 py-1.5 rounded-lg text-[10px] font-mono tabular-nums font-bold transition border cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                  :class="logicMode === 'and' ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100' : 'bg-slate-100 text-slate-700 border-slate-300 dark:bg-slate-800 dark:text-slate-200 dark:border-slate-700'"
                  :title="'Filter match logic: ' + logicMode.toUpperCase() + '. Click to switch.'">
            <span x-text="logicMode.toUpperCase()">AND</span>
          </button>
          <template x-if="hasActiveFilters()">
            <button type="button" @click="resetFilters()"
                    class="text-xs font-semibold text-slate-700 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white underline font-mono tabular-nums cursor-pointer">
              Reset
            </button>
          </template>
        </div>
      </div>
    </div>`;
}
