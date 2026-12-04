/**
 * SERP Studio — Header, Keyword Omnibar, Guided Capsules & 4-Card KPI Ribbon
 */
export function renderSerpStudioHeader() {
  return `      <!-- Studio Return Button -->
      <div class="flex items-center justify-between">
        <button type="button" @click="switchToDashboard()"
                class="px-3.5 py-2 rounded-xl text-xs font-semibold bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 transition flex items-center space-x-2 shadow-xs cursor-pointer">
          <i data-lucide="arrow-left" class="w-4 h-4 text-slate-500"></i>
          <span x-text="activeFolderId ? ('Back to ' + decodeText(activeFolder?.name || ('Campaign #' + activeFolderId)) + ' Keywords') : 'Back to Keywords'">Back to Keywords</span>
        </button>
        <span class="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">SERP Studio</span>
      </div>

    <!-- EXECUTIVE CONTROL BAR: KEYWORD OMNIBAR & DIRECT ACTIONS -->
    <section class="p-4 sm:p-6 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xs space-y-4">
      <div class="flex flex-col lg:flex-row lg:items-center justify-between gap-4">

        <!-- Left: Active Keyword Title, Volume & Metadata -->
        <div class="flex items-start sm:items-center space-x-3.5 min-w-0">
          <div class="w-11 h-11 rounded-xl bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 flex items-center justify-center shrink-0">
            <i data-lucide="search" class="w-5 h-5"></i>
          </div>
          <div class="min-w-0">
            <div class="flex flex-wrap items-center gap-2">
              <h2 class="text-xl sm:text-2xl font-bold text-slate-900 dark:text-slate-100 capitalize truncate"
                  x-text="decodeText(selectedKeyword?.keyword || activeKeywordQuery || 'Enter Keyword')"></h2>

              <div class="flex items-center space-x-1.5 px-2.5 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 text-xs font-mono tabular-nums font-semibold"
                   :title="trendsData?.exact_volume ? 'Pinterest Monthly Search Count' : (trendsData?.estimated_volume ? 'Pinterest Monthly Search Volume' : 'Search volume unavailable for this query')">
                <i data-lucide="bar-chart-2" class="w-3.5 h-3.5 text-slate-500"></i>
                <span>Vol:</span>
                <span x-text="isTrendsLoading ? '...' : ((trendsData?.exact_volume || trendsData?.estimated_volume) ? formatNumber(trendsData.exact_volume || trendsData.estimated_volume) : '—')"></span>
              </div>

              <template x-if="trendsData?.category_tree && trendsData.category_tree.length > 0">
                <span class="px-2.5 py-0.5 rounded-full text-[10px] font-mono tabular-nums font-medium bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700 truncate max-w-[240px]"
                      :title="'Taxonomy: ' + trendsData.category_tree.join(' > ')"
                      x-text="decodeText(trendsData.category_tree.join(' > '))"></span>
              </template>
              <template x-if="!trendsData?.category_tree || trendsData.category_tree.length === 0">
                <span class="px-2.5 py-0.5 rounded-full text-[10px] font-mono tabular-nums font-medium bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300"
                      x-text="decodeText(selectedKeyword?.category || 'Organic Search')"></span>
              </template>

              <template x-if="trendsData?.annotation_id">
                <span class="px-2.5 py-0.5 rounded-full text-[10px] font-mono tabular-nums bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400"
                      :title="'Pinterest Annotation ID: ' + trendsData.annotation_id"
                      x-text="'ID: ' + trendsData.annotation_id"></span>
              </template>

              <span class="px-2.5 py-0.5 rounded-full text-[10px] font-mono tabular-nums font-semibold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700"
                    x-text="'Top ' + (selectedKeyword?.target_pin_count || appSettings.default_serp_top_n || 20) + ' SERP'">
                Top 20 SERP
              </span>

              <template x-if="selectedKeyword?.last_crawled_at">
                <span class="text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums flex items-center space-x-1">
                  <i data-lucide="clock" class="w-3 h-3"></i>
                  <span x-text="'Crawled ' + formatDate(selectedKeyword.last_crawled_at)"></span>
                </span>
              </template>
            </div>
            <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5 truncate">
              Direct URL: <code class="text-slate-700 dark:text-slate-300 font-mono tabular-nums text-[11px]" x-text="activeFolderId ? ('/campaigns/' + activeFolderId + '/keywords?q=' + encodeURIComponent(activeSlug)) : ('/keywords/' + encodeURIComponent(activeSlug))"></code>
            </p>
          </div>
        </div>

        <!-- Right: Primary Actions Toolbar -->
        <div class="flex flex-wrap items-center gap-2 shrink-0">
          <button type="button" @click="rescanActiveKeyword(true)"
                  :disabled="isDetailsLoading || syncingKeywordId === selectedKeyword?.id"
                  class="px-4 py-2 rounded-xl text-xs font-semibold bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white transition flex items-center space-x-2 shadow-xs disabled:opacity-50 cursor-pointer">
            <i data-lucide="refresh-cw" class="w-3.5 h-3.5" :class="(isDetailsLoading || syncingKeywordId === selectedKeyword?.id) ? 'animate-spin' : ''"></i>
            <span x-text="'Sync Top ' + (selectedKeyword?.target_pin_count || appSettings.default_serp_top_n || 20)"></span>
          </button>

          <!-- Campaigns Dropdown Button -->
          <div class="relative" @click.outside="folderDropdownOpen = false">
            <button type="button" @click="folderDropdownOpen = !folderDropdownOpen; if(folderDropdownOpen && selectedKeyword) fetchCurrentKeywordFolders()"
                    class="px-3.5 py-2 rounded-xl text-xs font-semibold bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 transition flex items-center space-x-1.5 cursor-pointer">
              <i data-lucide="folder-plus" class="w-3.5 h-3.5 text-slate-500"></i>
              <span class="hidden sm:inline">Campaign</span>
              <span class="px-1.5 py-0.2 rounded-full text-[10px] bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 font-mono tabular-nums" x-text="currentKeywordFolders.length"></span>
            </button>
            <div x-show="folderDropdownOpen" x-cloak
                 class="absolute right-0 mt-2 w-64 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-xl z-50 p-2 space-y-1">
              <div class="p-2 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
                <span class="text-[11px] font-semibold text-slate-700 dark:text-slate-300">Campaigns</span>
                <button type="button" @click="folderDropdownOpen = false; openCreateFolderModal()" class="text-[10px] text-slate-700 dark:text-slate-300 font-semibold hover:underline cursor-pointer">+ New Campaign</button>
              </div>
              <div class="max-h-52 overflow-y-auto space-y-1">
                <template x-for="f in folders" :key="f.id">
                  <div @click="toggleCurrentKeywordFolder(f.id)"
                       tabindex="0" role="button"
                       @keydown.enter.prevent="toggleCurrentKeywordFolder(f.id)"
                       @keydown.space.prevent="toggleCurrentKeywordFolder(f.id)"
                       class="px-2.5 py-2 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 transition flex items-center justify-between cursor-pointer text-xs">
                    <div class="flex items-center space-x-2 min-w-0">
                      <span class="w-2.5 h-2.5 rounded-full shrink-0" :style="'background-color: ' + safeColor(f.color, '#64748b')"></span>
                      <span class="truncate font-medium text-slate-800 dark:text-slate-200" x-text="decodeText(f.name)"></span>
                    </div>
                    <span x-show="isKeywordInFolder(f.id)" class="inline-flex items-center justify-center text-slate-900 dark:text-slate-100"><i data-lucide="check-circle-2" class="w-3.5 h-3.5"></i></span>
                    <span x-show="!isKeywordInFolder(f.id)" class="inline-flex items-center justify-center text-slate-400"><i data-lucide="plus-circle" class="w-3.5 h-3.5"></i></span>
                  </div>
                </template>
                <template x-if="folders.length === 0">
                  <div class="p-3 text-center text-xs text-slate-500 dark:text-slate-400">No campaigns yet.</div>
                </template>
              </div>
            </div>
          </div>

          <button type="button" @click="openFleetDispatchModal()" :disabled="isWorkflowDispatching"
                  class="px-3.5 py-2 rounded-xl text-xs font-semibold bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 transition flex items-center space-x-1.5 disabled:opacity-50 cursor-pointer"
                  title="Dispatch background fleet sync">
            <i data-lucide="play" class="w-3.5 h-3.5 text-slate-500" :class="isWorkflowDispatching ? 'animate-spin' : ''"></i>
            <span class="hidden sm:inline">Fleet Sync</span>
          </button>

          <button type="button" @click="copySEOFormula()" aria-label="Copy SEO title formula"
                  class="p-2 rounded-xl bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-300 transition cursor-pointer"
                  title="Copy SEO Title Formula">
            <i data-lucide="copy" class="w-4 h-4"></i>
          </button>

          <a :href="'https://www.pinterest.com/search/pins/?q=' + encodeURIComponent(selectedKeyword?.keyword || activeKeywordQuery || '')" target="_blank" rel="noopener noreferrer"
             aria-label="Open keyword on Pinterest"
             class="p-2 rounded-xl bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-300 transition"
             title="Open on Pinterest">
            <i data-lucide="external-link" class="w-4 h-4"></i>
          </a>
        </div>
      </div>

      <!-- Center Omnibar: Instant Switcher & Autocomplete -->
      <div class="relative pt-3 border-t border-slate-200 dark:border-slate-800">
        <div class="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
          <div class="relative flex-1">
            <i data-lucide="search" class="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2"></i>
            <input type="text" x-model="omnibarQuery" aria-label="Switch to tracked keyword or search new query"
                   @input.debounce.300ms="onOmnibarInput()"
                   @keydown.enter="submitOmnibarKeyword()"
                   @focus="isOmnibarDropdownOpen = true"
                   placeholder="Switch to tracked keyword or enter a new query..."
                   class="w-full pl-10 pr-10 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-sm font-medium text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-slate-400/40 transition">
            <div x-show="isTypeaheadLoading" class="absolute right-3.5 top-1/2 -translate-y-1/2">
              <i data-lucide="loader-2" class="w-4 h-4 text-slate-500 animate-spin"></i>
            </div>
          </div>

          <button type="button" @click="submitOmnibarKeyword()" :disabled="!omnibarQuery.trim()"
                  class="px-4 py-2.5 rounded-xl text-xs font-semibold bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white transition flex items-center justify-center space-x-2 shrink-0 disabled:opacity-50 cursor-pointer">
            <i data-lucide="arrow-right" class="w-3.5 h-3.5"></i>
            <span>Load / Track</span>
          </button>
        </div>

        <!-- Dropdown Menu -->
        <div x-show="isOmnibarDropdownOpen && (omnibarTrackedMatches.length > 0 || typeaheadSuggestions.length > 0)" x-cloak
             @click.away="isOmnibarDropdownOpen = false"
             class="absolute left-0 right-0 top-full mt-2 z-50 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-xl overflow-hidden p-2.5 space-y-2 max-h-96 overflow-y-auto">

          <template x-if="omnibarTrackedMatches.length > 0">
            <div class="space-y-1">
              <div class="px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-slate-600 dark:text-slate-400 font-mono tabular-nums flex items-center justify-between">
                <span>Tracked Keywords</span>
                <span>Open</span>
              </div>
              <template x-for="kw in omnibarTrackedMatches" :key="kw.id">
                <div @click="selectKeyword(kw); isOmnibarDropdownOpen = false; omnibarQuery = '';"
                     tabindex="0" role="button"
                     @keydown.enter.prevent="selectKeyword(kw); isOmnibarDropdownOpen = false; omnibarQuery = '';"
                     @keydown.space.prevent="selectKeyword(kw); isOmnibarDropdownOpen = false; omnibarQuery = '';"
                     class="px-2.5 py-2 rounded-xl text-xs font-medium text-slate-800 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer flex items-center justify-between transition">
                  <div class="flex items-center space-x-2">
                    <i data-lucide="check-circle" class="w-3.5 h-3.5 text-slate-500 dark:text-slate-400"></i>
                    <span class="capitalize" x-text="decodeText(kw.keyword)"></span>
                  </div>
                  <span class="text-[10px] text-slate-600 dark:text-slate-400 font-mono tabular-nums" x-text="getKeywordTotalPins(kw) + ' pins'"></span>
                </div>
              </template>
            </div>
          </template>

          <template x-if="typeaheadSuggestions.length > 0">
            <div class="space-y-1 pt-1 border-t border-slate-200 dark:border-slate-800">
              <div class="px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-slate-600 dark:text-slate-400 font-mono tabular-nums flex items-center justify-between">
                <span>Pinterest Autocomplete</span>
                <span>+ Track</span>
              </div>
              <template x-for="sug in typeaheadSuggestions" :key="sug">
                <div @click="trackNewKeyword(sug); isOmnibarDropdownOpen = false; omnibarQuery = '';"
                     tabindex="0" role="button"
                     @keydown.enter.prevent="trackNewKeyword(sug); isOmnibarDropdownOpen = false; omnibarQuery = '';"
                     @keydown.space.prevent="trackNewKeyword(sug); isOmnibarDropdownOpen = false; omnibarQuery = '';"
                     class="px-2.5 py-2 rounded-xl text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer flex items-center justify-between transition">
                  <div class="flex items-center space-x-2">
                    <i data-lucide="trending-up" class="w-3.5 h-3.5 text-slate-500 dark:text-slate-400"></i>
                    <span class="capitalize" x-text="decodeText(sug)"></span>
                  </div>
                  <span class="text-[10px] text-slate-600 dark:text-slate-400 font-mono tabular-nums" x-text="'+ Top ' + (appSettings.default_serp_top_n || 20)"></span>
                </div>
              </template>
            </div>
          </template>
        </div>
      </div>

      <!-- GUIDED CAPSULES RIBBON -->
      <template x-if="selectedKeywordDetails?.guides && selectedKeywordDetails.guides.length > 0">
        <div class="pt-3 border-t border-slate-200 dark:border-slate-800 flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div class="flex items-center space-x-2 text-xs font-medium text-slate-600 dark:text-slate-400 shrink-0">
            <i data-lucide="compass" class="w-4 h-4 text-slate-500"></i>
            <span>Guided Keywords:</span>
          </div>
          <div class="flex-1 flex items-center gap-1.5 overflow-x-auto pb-1 scrollbar-thin">
            <template x-for="g in selectedKeywordDetails.guides" :key="g.id || g.term">
              <button type="button" @click="researchKeywordTag(selectedKeyword.keyword + ' ' + (g.display_label || g.term))"
                      class="px-2.5 py-1 rounded-full text-xs font-medium bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 transition flex items-center space-x-1.5 shrink-0 cursor-pointer"
                      :title="'Score: ' + Number(g.score || 0).toFixed(1)">
                <span class="w-2 h-2 rounded-full shrink-0" :style="'background-color: ' + safeColor(g.dominant_color, '#64748b')"></span>
                <span class="capitalize" x-text="decodeText(g.display_label || g.term)"></span>
              </button>
            </template>
          </div>
          <button type="button" @click="copySEOFormula()"
                  class="px-3 py-1 rounded-xl text-xs font-semibold bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-800 transition flex items-center space-x-1.5 shrink-0 cursor-pointer">
            <i data-lucide="copy" class="w-3.5 h-3.5"></i>
            <span>Copy SEO Formula</span>
          </button>
        </div>
      </template>
    </section>

    <!-- 4-CARD KPI ANALYTICS RIBBON -->
    <section class="grid grid-cols-2 lg:grid-cols-4 gap-4">

      <!-- KPI 1: SERP Movement -->
      <div class="p-4 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-2.5 shadow-xs">
        <div class="flex items-center justify-between">
          <span class="text-xs font-medium text-slate-500 dark:text-slate-400">SERP Movement</span>
          <i data-lucide="activity" class="w-4 h-4 text-slate-400"></i>
        </div>
        <div class="flex items-baseline space-x-2">
          <span class="text-xl font-bold text-slate-900 dark:text-slate-100 font-mono tabular-nums" x-text="selectedKeywordDetails?.current_pins?.length || 0"></span>
          <span class="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums" x-text="'/ ' + (selectedKeyword?.target_pin_count || appSettings.default_serp_top_n || 20) + ' tracked'"></span>
        </div>
        <div class="grid grid-cols-4 gap-1 pt-2 border-t border-slate-200 dark:border-slate-800 text-center">
          <div class="p-1 rounded-lg bg-emerald-50 dark:bg-emerald-950/60 text-[10px] font-mono tabular-nums font-semibold text-emerald-700 dark:text-emerald-400" title="Climbed">
            ▲ <span x-text="selectedKeywordDetails?.stats?.climbed || 0"></span>
          </div>
          <div class="p-1 rounded-lg bg-slate-100 dark:bg-slate-800 text-[10px] font-mono tabular-nums font-semibold text-slate-600 dark:text-slate-400" title="Dropped">
            ▼ <span x-text="selectedKeywordDetails?.stats?.dropped || 0"></span>
          </div>
          <div class="p-1 rounded-lg bg-slate-100 dark:bg-slate-800 text-[10px] font-mono tabular-nums font-semibold text-slate-600 dark:text-slate-400" title="Stable">
            = <span x-text="selectedKeywordDetails?.stats?.stable || 0"></span>
          </div>
          <div class="p-1 rounded-lg bg-slate-100 dark:bg-slate-800 text-[10px] font-mono tabular-nums font-semibold text-slate-700 dark:text-slate-300" title="New Entries">
            + <span x-text="selectedKeywordDetails?.stats?.new_entries || 0"></span>
          </div>
        </div>
      </div>

      <!-- KPI 2: 24h Daily Save Velocity Pulse -->
      <div class="p-4 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-2.5 shadow-xs">
        <div class="flex items-center justify-between">
          <span class="text-xs font-medium text-slate-500 dark:text-slate-400">Save Velocity Pulse</span>
          <i data-lucide="zap" class="w-4 h-4 text-slate-400"></i>
        </div>
        <div class="flex items-baseline space-x-2">
          <span class="text-xl font-bold font-mono tabular-nums"
                :class="(selectedKeywordDetails?.avg_velocity ?? selectedKeyword?.avg_daily_velocity) != null && Number(selectedKeywordDetails?.avg_velocity ?? selectedKeyword?.avg_daily_velocity) > 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-900 dark:text-slate-100'"
                x-text="formatVelocitySafe(selectedKeywordDetails?.avg_velocity ?? selectedKeyword?.avg_daily_velocity)"></span>
        </div>
        <div class="flex items-center justify-between text-[11px] pt-2 border-t border-slate-200 dark:border-slate-800">
          <span class="text-slate-500 dark:text-slate-400 font-mono tabular-nums">High-velocity pins</span>
          <span class="font-semibold text-slate-800 dark:text-slate-200 font-mono tabular-nums" x-text="(selectedKeywordDetails?.velocity_chart?.explosive || 0) + ' (>=50/d)'"></span>
        </div>
      </div>

      <!-- KPI 3: Arbitrage Verdict -->
      <div class="p-4 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-2.5 shadow-xs">
        <div class="flex items-center justify-between">
          <span class="text-xs font-medium text-slate-500 dark:text-slate-400">Arbitrage Verdict</span>
          <i data-lucide="sparkles" class="w-4 h-4 text-slate-400"></i>
        </div>
        <div class="flex items-center space-x-2">
          <template x-if="selectedKeywordDetails?.intelligence?.opportunity">
            <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold font-mono tabular-nums bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-200 border border-slate-200 dark:border-slate-700">
              <span x-text="selectedKeywordDetails.intelligence.opportunity.verdict === 'WIDE_OPEN' ? 'WIDE OPEN' : (selectedKeywordDetails.intelligence.opportunity.verdict === 'COMPETITIVE' ? 'MODERATE' : 'SATURATED')"></span>
            </span>
          </template>
          <template x-if="!selectedKeywordDetails?.intelligence?.opportunity">
            <span class="text-sm font-mono tabular-nums text-slate-400">—</span>
          </template>
        </div>
        <div class="flex items-center justify-between text-[11px] pt-2 border-t border-slate-200 dark:border-slate-800">
          <span class="text-slate-500 dark:text-slate-400 font-mono tabular-nums">Opportunity Score</span>
          <span class="font-semibold text-slate-800 dark:text-slate-200 font-mono tabular-nums" x-text="selectedKeywordDetails?.intelligence?.opportunity ? ((selectedKeywordDetails.intelligence.opportunity.opportunity_score ?? Math.round(((selectedKeywordDetails.intelligence.opportunity.score || 0) / 3) * 100)) + ' / 100') : '—'"></span>
        </div>
      </div>

      <!-- KPI 4: Semantic Modifiers -->
      <div class="p-4 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-2.5 shadow-xs">
        <div class="flex items-center justify-between">
          <span class="text-xs font-medium text-slate-500 dark:text-slate-400">Semantic Modifiers</span>
          <i data-lucide="compass" class="w-4 h-4 text-slate-400"></i>
        </div>
        <div class="flex items-baseline space-x-2">
          <span class="text-xl font-bold text-slate-900 dark:text-slate-100 font-mono tabular-nums" x-text="selectedKeywordDetails?.guides?.length || 0"></span>
          <span class="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">capsules</span>
        </div>
        <div class="flex items-center justify-between text-[11px] pt-2 border-t border-slate-200 dark:border-slate-800 truncate">
          <span class="text-slate-500 dark:text-slate-400 font-mono tabular-nums">Top</span>
          <span class="font-semibold text-slate-800 dark:text-slate-200 font-mono tabular-nums truncate max-w-[150px]"
                x-text="decodeText(selectedKeywordDetails?.guides?.[0]?.display_label || '—')"></span>
        </div>
      </div>

    </section>`;
}
