/**
 * SERP Studio — Header, Clickable Taxonomy Breadcrumb, Omnibar, Guided Capsules & Inline SERP Movement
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

    <!-- EXECUTIVE CONTROL BAR: KEYWORD OMNIBAR, TAXONOMY & INLINE SERP MOVEMENT -->
    <section class="p-4 sm:p-5 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xs space-y-4">
      <div class="flex flex-col lg:flex-row lg:items-start justify-between gap-4">

        <!-- Left: Active Keyword Title, Leaf Search Volume & Untruncated Taxonomy Breadcrumb -->
        <div class="flex items-start space-x-3.5 min-w-0 flex-1">
          <div class="w-11 h-11 rounded-xl bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 flex items-center justify-center shrink-0 mt-0.5">
            <i data-lucide="search" class="w-5 h-5"></i>
          </div>
          <div class="min-w-0 flex-1 space-y-1.5">
            <div class="flex flex-wrap items-center gap-2">
              <h2 class="text-xl sm:text-2xl font-bold text-slate-900 dark:text-slate-100 capitalize"
                  x-text="decodeText(selectedKeyword?.keyword || activeKeywordQuery || 'Enter Keyword')"></h2>

              <div class="flex items-center space-x-1.5 px-2.5 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 text-xs font-mono tabular-nums font-semibold"
                   :title="leafSearchVolume !== null ? 'Pinterest Leaf Search Volume' : 'Search volume unavailable for this query'">
                <i data-lucide="bar-chart-2" class="w-3.5 h-3.5 text-slate-500"></i>
                <span>Search Vol:</span>
                <span x-text="formattedLeafSearchVolume"></span>
              </div>

              <template x-if="selectedKeyword?.interest_id || trendsData?.annotation_id">
                <span class="px-2.5 py-0.5 rounded-full text-[10px] font-mono tabular-nums bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400"
                      :title="'Pinterest Interest ID: ' + (selectedKeyword?.interest_id || trendsData?.annotation_id)"
                      x-text="'ID: ' + (selectedKeyword?.interest_id || trendsData?.annotation_id)"></span>
              </template>

              <span class="px-2.5 py-0.5 rounded-full text-[10px] font-mono tabular-nums font-semibold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700"
                    x-text="'Top ' + effectiveSerpTopN + ' SERP'">Top 25 SERP</span>

              <template x-if="selectedKeyword?.last_crawled_at">
                <span class="text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums flex items-center space-x-1">
                  <i data-lucide="clock" class="w-3 h-3"></i>
                  <span x-text="'Crawled ' + formatDate(selectedKeyword.last_crawled_at)"></span>
                </span>
              </template>
            </div>

            <!-- Untruncated Clickable Pinterest /ideas/<slug>/<id>/ Taxonomy Breadcrumb -->
            <nav aria-label="Pinterest taxonomy breadcrumb">
              <template x-if="taxonomyBreadcrumbs.length > 0">
                <ol class="flex flex-wrap items-center gap-1">
                  <template x-for="(crumb, cIdx) in taxonomyBreadcrumbs" :key="(crumb.id || crumb.name) + '-' + cIdx">
                    <li class="inline-flex items-center gap-1">
                      <template x-if="cIdx > 0">
                        <i data-lucide="chevron-right" class="w-3 h-3 text-slate-400 shrink-0" aria-hidden="true"></i>
                      </template>
                      <template x-if="crumb.url">
                        <a :href="safeUrl(crumb.url)" target="_blank" rel="noopener noreferrer"
                           class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-medium bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 transition hover:underline whitespace-nowrap"
                           :title="'Open Pinterest Idea page: ' + decodeText(crumb.name)">
                          <span x-text="decodeText(crumb.name)"></span>
                          <i data-lucide="arrow-up-right" class="w-2.5 h-2.5 text-slate-400 shrink-0" aria-hidden="true"></i>
                        </a>
                      </template>
                      <template x-if="!crumb.url">
                        <span class="px-2 py-0.5 rounded-md text-[11px] font-medium bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700 whitespace-nowrap"
                              x-text="decodeText(crumb.name)"></span>
                      </template>
                    </li>
                  </template>
                </ol>
              </template>
              <template x-if="taxonomyBreadcrumbs.length === 0">
                <span class="inline-block px-2.5 py-0.5 rounded-full text-[10px] font-mono tabular-nums font-medium bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300"
                      x-text="decodeText(selectedKeyword?.category || 'Organic Search')"></span>
              </template>
            </nav>
          </div>
        </div>

        <!-- Right: Primary Actions Toolbar -->
        <div class="flex flex-wrap items-center gap-2 shrink-0">
          <button type="button" @click="rescanActiveKeyword(true)"
                  :disabled="isDetailsLoading || syncingKeywordId === selectedKeyword?.id"
                  class="px-4 py-2 rounded-xl text-xs font-semibold bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white transition flex items-center space-x-2 shadow-xs disabled:opacity-50 cursor-pointer">
            <i data-lucide="refresh-cw" class="w-3.5 h-3.5" :class="(isDetailsLoading || syncingKeywordId === selectedKeyword?.id) ? 'animate-spin' : ''"></i>
            <span x-text="'Sync Top ' + effectiveSerpTopN"></span>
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
                  <span class="text-[10px] text-slate-600 dark:text-slate-400 font-mono tabular-nums" x-text="'+ Top ' + (appSettings.default_serp_top_n || 25)"></span>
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

      <!-- COMPACT INLINE SERP MOVEMENT & DUAL-SERP TELEMETRY BAR (25/25) -->
      <div class="pt-3 border-t border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2.5 text-xs">
        <div class="flex flex-wrap items-center gap-2">
          <span class="inline-flex items-center gap-1.5 font-semibold text-slate-700 dark:text-slate-300">
            <i data-lucide="activity" class="w-3.5 h-3.5 text-slate-500"></i>
            <span>SERP Movement</span>
          </span>
          <span class="px-2 py-0.5 rounded-lg bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-mono tabular-nums font-bold"
                x-text="serpMovementRatioLabel">0/25</span>
          <span class="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">tracked</span>
          <span class="h-3.5 w-px bg-slate-200 dark:bg-slate-800 hidden sm:inline-block"></span>
          <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-400 font-mono tabular-nums text-[11px] font-semibold" title="Climbed">
            <i data-lucide="arrow-up" class="w-3 h-3"></i>
            <span x-text="selectedKeywordDetails?.stats?.climbed || 0"></span>
          </span>
          <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 font-mono tabular-nums text-[11px] font-semibold" title="Dropped">
            <i data-lucide="arrow-down" class="w-3 h-3"></i>
            <span x-text="selectedKeywordDetails?.stats?.dropped || 0"></span>
          </span>
          <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 font-mono tabular-nums text-[11px] font-semibold" title="Stable">
            <i data-lucide="minus" class="w-3 h-3"></i>
            <span x-text="selectedKeywordDetails?.stats?.stable || 0"></span>
          </span>
          <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 font-mono tabular-nums text-[11px] font-semibold" title="New Entrants">
            <i data-lucide="plus" class="w-3 h-3"></i>
            <span x-text="selectedKeywordDetails?.stats?.new_entries || 0"></span>
          </span>
        </div>

        <div class="flex flex-wrap items-center gap-1.5 font-mono tabular-nums text-[11px]">
          <span class="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700"
                x-text="'Dual: ' + dualSerpSummary.dual"></span>
          <span class="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700"
                x-text="'Auth Only: ' + dualSerpSummary.authOnly"></span>
          <button type="button" @click="activeTab = 'serp'; serpScope = 'guest_gems'; pinPage = 1"
                  class="px-2 py-0.5 rounded-md bg-sky-50 dark:bg-sky-950/60 text-sky-700 dark:text-sky-300 border border-sky-200 dark:border-sky-800 hover:bg-sky-100 dark:hover:bg-sky-900/50 transition cursor-pointer font-semibold"
                  x-text="'Guest Gems: ' + dualSerpSummary.guestGemsTotal"></button>
          <button type="button" @click="openPromotedTab()"
                  class="px-2 py-0.5 rounded-md bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800 hover:bg-amber-100 dark:hover:bg-amber-900/50 transition cursor-pointer font-semibold"
                  x-text="'Promoted: ' + dualSerpSummary.promotedTotal"></button>
        </div>
      </div>
    </section>`;
}
