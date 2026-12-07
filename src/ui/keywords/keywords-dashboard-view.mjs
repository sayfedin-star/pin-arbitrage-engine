/**
 * Keywords Dashboard View (src/ui/keywords/keywords-dashboard-view.mjs)
 * Calm Slate Monochrome header, telemetry strip, filters, table/grid & modular intake modal.
 */
import { getKeywordsDashboardTableHtml } from './keywords-dashboard-table.mjs';
import { getKeywordsIntakeModalHtml } from './keywords-intake-modal.mjs';

export function getKeywordsDashboardViewHtml() {
  return `    <!-- KEYWORDS DASHBOARD VIEW (viewModeLevel === 'dashboard') -->
    <div x-show="viewModeLevel === 'dashboard'" x-cloak class="space-y-6">

      <!-- Global Header -->
      <template x-if="!activeFolderId">
        <section class="p-4 sm:p-5 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xs flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div class="flex items-center space-x-3.5">
            <div class="w-10 h-10 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 flex items-center justify-center shrink-0">
              <i data-lucide="search" class="w-5 h-5"></i>
            </div>
            <div>
              <h2 class="text-lg sm:text-xl font-bold tracking-tight text-slate-900 dark:text-slate-100">Keywords</h2>
              <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">Organic SERP monitoring, 4-source expansion intake, and save velocity tracking</p>
            </div>
          </div>

          <div class="flex flex-wrap items-center gap-2">
            <a href="/discover" class="px-2.5 py-1.5 rounded-lg text-xs font-medium bg-white hover:bg-slate-50 dark:bg-slate-950 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 transition inline-flex items-center space-x-1.5">
              <i data-lucide="compass" class="w-3.5 h-3.5 text-slate-400"></i>
              <span class="hidden sm:inline">Discovery</span>
            </a>
            <a href="/campaigns" class="px-2.5 py-1.5 rounded-lg text-xs font-medium bg-white hover:bg-slate-50 dark:bg-slate-950 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 transition inline-flex items-center space-x-1.5">
              <i data-lucide="folder-kanban" class="w-3.5 h-3.5 text-slate-400"></i>
              <span class="hidden sm:inline">Campaigns</span>
              <span class="px-1.5 py-0.25 rounded text-[10px] bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 font-mono tabular-nums" x-text="folders.length"></span>
            </a>
            <button type="button" @click="fetchKeywords(true)" :disabled="isKeywordsLoading" aria-label="Refresh keywords" class="px-3 py-1.5 rounded-lg text-xs font-medium bg-white hover:bg-slate-50 dark:bg-slate-950 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-800 transition inline-flex items-center space-x-1.5 cursor-pointer">
              <i data-lucide="refresh-cw" class="w-3.5 h-3.5 text-slate-400" :class="isKeywordsLoading ? 'animate-spin' : ''"></i>
              <span class="hidden sm:inline">Refresh</span>
            </button>
            <button type="button" @click="openFleetDispatchModal('')" :disabled="isWorkflowDispatching" class="px-3 py-1.5 rounded-lg text-xs font-medium bg-white hover:bg-slate-50 dark:bg-slate-950 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 transition inline-flex items-center space-x-1.5 disabled:opacity-50 cursor-pointer">
              <i data-lucide="play" class="w-3.5 h-3.5 text-slate-500" :class="isWorkflowDispatching ? 'animate-spin' : ''"></i>
              <span>Run Fleet</span>
            </button>
            <button type="button" @click="openIntakeModal()" class="px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white transition inline-flex items-center space-x-1.5 cursor-pointer">
              <i data-lucide="plus" class="w-3.5 h-3.5"></i>
              <span>Keyword Intake</span>
            </button>
          </div>
        </section>
      </template>

      <!-- Scoped Campaign Action Bar -->
      <template x-if="activeFolderId">
        <section class="p-4 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div class="flex items-center gap-3 min-w-0">
            <div class="w-9 h-9 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 flex items-center justify-center shrink-0">
              <i data-lucide="search" class="w-4 h-4"></i>
            </div>
            <div class="min-w-0">
              <div class="flex items-center gap-2 flex-wrap">
                <h2 class="text-sm sm:text-base font-bold tracking-tight text-slate-900 dark:text-slate-100">Campaign Keywords</h2>
                <span class="px-2 py-0.5 rounded-md text-[10px] font-mono tabular-nums font-medium bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 border border-slate-200 dark:border-slate-700" x-text="keywords.length + ' queries'"></span>
              </div>
              <p class="text-[11px] text-slate-500 dark:text-slate-400 truncate">Scoped SERP monitoring, expansion intake, and daily tracking</p>
            </div>
          </div>
          <div class="flex flex-wrap items-center gap-2 shrink-0">
            <button type="button" @click="openFleetDispatchModal('')" :disabled="isWorkflowDispatching" class="px-3 py-1.5 rounded-lg text-xs font-medium bg-white hover:bg-slate-50 dark:bg-slate-950 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 inline-flex items-center space-x-1.5 disabled:opacity-50 cursor-pointer">
              <i data-lucide="play" class="w-3.5 h-3.5 text-slate-500" :class="isWorkflowDispatching ? 'animate-spin' : ''"></i>
              <span>Run Campaign Fleet</span>
            </button>
            <button type="button" @click="openIntakeModal()" class="px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white inline-flex items-center space-x-1.5 cursor-pointer">
              <i data-lucide="plus" class="w-3.5 h-3.5"></i>
              <span>Add Keywords</span>
            </button>
          </div>
        </section>
      </template>

      <!-- 4-Column Telemetry Strip -->
      <section class="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xs divide-y sm:divide-y-0 sm:divide-x divide-slate-200 dark:divide-slate-800 grid grid-cols-2 lg:grid-cols-4 overflow-hidden">
        <div class="p-4 sm:p-5 flex flex-col justify-between space-y-2">
          <span class="font-medium text-[11px] uppercase tracking-wider font-mono tabular-nums text-slate-500 dark:text-slate-400">Tracked Keywords</span>
          <div>
            <div class="flex items-baseline gap-2">
              <span class="text-2xl font-bold text-slate-900 dark:text-slate-100 font-mono tabular-nums" x-text="keywords.length"></span>
              <span class="text-xs text-slate-500 font-mono">total</span>
            </div>
            <div class="flex items-center gap-2 mt-1 text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
              <span x-text="activeKeywordsCount + ' active'"></span>
              <span>&middot;</span>
              <span x-text="pausedKeywordsCount + ' paused'"></span>
            </div>
          </div>
        </div>

        <div class="p-4 sm:p-5 flex flex-col justify-between space-y-2">
          <span class="font-medium text-[11px] uppercase tracking-wider font-mono tabular-nums text-slate-500 dark:text-slate-400" x-text="activeFolderId ? 'Active SERP Slots' : 'Monitored Pins'"></span>
          <div>
            <div class="flex items-baseline gap-2">
              <span class="text-2xl font-bold text-slate-900 dark:text-slate-100 font-mono tabular-nums" x-text="formatNumber(activeFolderId ? totalActivePinsCount : totalMonitoredPins)"></span>
              <span class="text-xs text-slate-500 font-mono" x-text="activeFolderId ? 'slots' : 'pins'"></span>
            </div>
            <div class="mt-1 text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
              <span x-show="!activeFolderId" x-text="'Default: Top ' + (appSettings.default_serp_top_n || 25) + ' / query'"></span>
              <span x-show="activeFolderId" x-text="'Across ' + keywords.length + ' campaign queries'"></span>
            </div>
          </div>
        </div>

        <div class="p-4 sm:p-5 flex flex-col justify-between space-y-2">
          <span class="font-medium text-[11px] uppercase tracking-wider font-mono tabular-nums text-slate-500 dark:text-slate-400" x-text="activeFolderId ? 'Displaced Vault' : 'Campaigns'"></span>
          <div>
            <div class="flex items-baseline gap-2">
              <span class="text-2xl font-bold text-slate-900 dark:text-slate-100 font-mono tabular-nums" x-text="formatNumber(activeFolderId ? totalDisplacedPinsCount : folders.length)"></span>
              <span class="text-xs text-slate-500 font-mono" x-text="activeFolderId ? 'slots' : 'active'"></span>
            </div>
            <div class="mt-1 text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
              <a x-show="!activeFolderId" href="/campaigns" class="hover:underline text-slate-700 dark:text-slate-300">Manage campaigns</a>
              <span x-show="activeFolderId">Historical displaced pins</span>
            </div>
          </div>
        </div>

        <div class="p-4 sm:p-5 flex flex-col justify-between space-y-2">
          <span class="font-medium text-[11px] uppercase tracking-wider font-mono tabular-nums text-slate-500 dark:text-slate-400" x-text="activeFolderId ? 'Search Volume' : 'Scheduled Sync'"></span>
          <div>
            <template x-if="!activeFolderId">
              <div class="space-y-1">
                <span class="px-2 py-0.5 rounded-md text-[10px] font-mono font-semibold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700">Operational</span>
                <div class="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400 truncate" x-text="nightlySyncCountdown"></div>
              </div>
            </template>
            <template x-if="activeFolderId">
              <div class="space-y-1">
                <div class="flex items-baseline gap-2">
                  <span class="text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100"
                        x-text="campaignSearchVolumeTotal === null ? '—' : formatNumber(campaignSearchVolumeTotal)"></span>
                  <span class="text-xs text-slate-500 font-mono">monthly</span>
                </div>
                <div class="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400"
                     x-text="knownVolumeKeywordsCount + ' / ' + keywords.length + ' volume indexed'"></div>
              </div>
            </template>
          </div>
        </div>
      </section>

      <!-- Filter & Sort Bar -->
      <section class="p-3.5 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xs space-y-2.5">
        <div class="flex flex-col md:flex-row md:items-center justify-between gap-2.5">
          <div class="flex flex-wrap items-center gap-2 flex-1">
            <div class="relative flex-1 min-w-[220px] max-w-sm">
              <i data-lucide="search" class="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2"></i>
              <input type="text" x-model="dashboardSearch" @input="dashboardPage = 1" aria-label="Search keywords, categories, or campaigns" placeholder="Search keywords, categories, or campaigns..."
                     class="w-full pl-8 pr-7 py-1.5 text-xs rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:border-slate-400">
              <button type="button" x-show="dashboardSearch" @click="dashboardSearch = ''; dashboardPage = 1" aria-label="Clear search" class="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 dark:hover:text-slate-100 p-0.5 cursor-pointer">
                <i data-lucide="x" class="w-3 h-3"></i>
              </button>
            </div>

            <template x-if="!activeFolderId">
              <select x-model="dashboardFolderFilter" @change="dashboardPage = 1" aria-label="Filter by campaign" class="px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                <option value="ALL">All Campaigns</option>
                <option value="UNASSIGNED">Unassigned</option>
                <template x-for="f in folders" :key="f.id">
                  <option :value="f.id" x-text="decodeText(f.name) + ' (' + getFolderKeywordCount(f) + ')'"></option>
                </template>
              </select>
            </template>

            <select x-model="dashboardCategoryFilter" @change="dashboardPage = 1" aria-label="Filter by category" class="px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
              <option value="ALL">All Categories</option>
              <template x-for="cat in uniqueCategories" :key="cat">
                <option :value="cat" x-text="cat"></option>
              </template>
            </select>

            <select x-model="dashboardStatusFilter" @change="dashboardPage = 1" aria-label="Filter by status" class="px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
              <option value="ALL">All Statuses</option>
              <option value="ACTIVE">Active Only</option>
              <option value="PAUSED">Paused Only</option>
            </select>

            <select x-model="dashboardSort" @change="dashboardPage = 1" aria-label="Sort keywords" class="px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
              <option value="total_pins">Sort: Total Pins</option>
              <option value="created_desc">Sort: Newest Added</option>
              <option value="created_asc">Sort: Oldest Added</option>
              <option value="crawled">Sort: Recently Crawled</option>
              <option value="name">Sort: A–Z</option>
            </select>
          </div>

          <div class="flex items-center space-x-2 shrink-0">
            <span class="text-xs font-mono tabular-nums text-slate-500 hidden md:inline" x-text="filteredDashboardKeywords.length + ' / ' + keywords.length"></span>

            <div x-show="dashboardViewMode === 'table'" class="relative" @click.outside="isColumnsOpen = false" @keydown.escape.window="isColumnsOpen = false">
              <button type="button" @click="isColumnsOpen = !isColumnsOpen" class="px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-950 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 text-xs font-medium flex items-center space-x-1.5 cursor-pointer">
                <i data-lucide="columns-3" class="w-3.5 h-3.5 text-slate-400"></i>
                <span>Columns</span>
              </button>
              <div x-show="isColumnsOpen" x-cloak class="absolute right-0 mt-2 w-52 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-lg p-2 space-y-0.5 z-40 text-xs">
                <div class="px-2 py-1 text-[10px] font-mono uppercase text-slate-600 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
                  <span>Columns</span>
                  <button type="button" @click="resetColumns()" class="text-slate-900 dark:text-slate-100 underline cursor-pointer">Reset</button>
                </div>
                <template x-for="col in columnDefinitions" :key="col.key">
                  <label class="flex items-center space-x-2 px-2 py-1.5 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer">
                    <input type="checkbox" :checked="visibleColumns[col.key]" :disabled="col.required" @change="toggleColumn(col.key)" class="w-3.5 h-3.5 rounded text-slate-900 border-slate-300 dark:border-slate-700">
                    <span class="text-xs text-slate-700 dark:text-slate-300" x-text="col.label"></span>
                  </label>
                </template>
              </div>
            </div>

            <div class="flex items-center p-0.5 rounded-lg bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
              <button type="button" @click="dashboardViewMode = 'table'" :class="dashboardViewMode === 'table' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold' : 'text-slate-500 hover:text-slate-900 dark:hover:text-slate-100'" class="px-2 py-1 rounded-md text-xs cursor-pointer">Table</button>
              <button type="button" @click="dashboardViewMode = 'grid'" :class="dashboardViewMode === 'grid' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold' : 'text-slate-500 hover:text-slate-900 dark:hover:text-slate-100'" class="px-2 py-1 rounded-md text-xs cursor-pointer">Grid</button>
            </div>
          </div>
        </div>
      </section>

${getKeywordsDashboardTableHtml()}

${getKeywordsDashboardGridHtml()}

${getKeywordsIntakeModalHtml()}

    </div>`;
}

function getKeywordsDashboardGridHtml() {
  return `      <section id="keywords-dashboard-grid" x-show="dashboardViewMode === 'grid'" class="space-y-4">
        <template x-if="isKeywordsLoading">
          <div class="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-4 gap-4">
            <template x-for="i in [1, 2, 3, 4]" :key="i">
              <div class="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-3.5 space-y-3 animate-pulse">
                <div class="w-full h-44 bg-slate-200 dark:bg-slate-800 rounded-xl"></div>
                <div class="h-4 w-32 bg-slate-200 dark:bg-slate-800 rounded"></div>
              </div>
            </template>
          </div>
        </template>

        <template x-if="!isKeywordsLoading">
          <div class="space-y-4">
            <template x-if="!filteredDashboardKeywords || filteredDashboardKeywords.length === 0">
              <div class="p-12 text-center rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xs">
                <h3 class="text-sm font-semibold text-slate-900 dark:text-slate-100">No Tracked Keywords Found</h3>
                <p class="text-xs text-slate-500 dark:text-slate-400 mt-1">Adjust your filters or open Keyword Intake to add seeds.</p>
              </div>
            </template>

            <div x-show="filteredDashboardKeywords && filteredDashboardKeywords.length > 0"
                 class="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-4 gap-4">
              <template x-for="kw in paginatedDashboardKeywords" :key="kw.id">
                <div class="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-3.5 shadow-xs hover:border-slate-400 dark:hover:border-slate-600 transition group flex flex-col justify-between cursor-pointer space-y-3"
                     tabindex="0" role="button"
                     @click="switchToSerpStudio(kw)"
                     @keydown.enter.prevent="switchToSerpStudio(kw)"
                     @keydown.space.prevent="switchToSerpStudio(kw)">
                  <div class="w-full h-44 rounded-xl overflow-hidden bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 relative">
                    <template x-if="kw.top_pin_image">
                      <img :src="safeUrl(kw.top_pin_image)" alt="" class="w-full h-full object-cover" onerror="window.handlePinImgError&&window.handlePinImgError(this)">
                    </template>
                    <template x-if="!kw.top_pin_image">
                      <div class="w-full h-full flex items-center justify-center"><i data-lucide="image" class="w-6 h-6 text-slate-400"></i></div>
                    </template>

                    <div class="absolute top-2 left-2 right-2 flex items-center justify-between font-mono tabular-nums text-[10px]">
                      <span class="px-2 py-0.5 rounded-full bg-slate-950/80 text-slate-100 border border-slate-700" x-text="kw.is_active !== false ? 'Active' : 'Paused'"></span>
                      <span class="px-2 py-0.5 rounded-full bg-slate-950/80 text-slate-100 border border-slate-700" x-text="getKeywordTotalPins(kw) + ' pins'"></span>
                    </div>
                  </div>

                  <div class="space-y-2 flex-1">
                    <h3 class="font-semibold text-slate-900 dark:text-slate-100 text-sm capitalize truncate" x-text="decodeText(kw.keyword)"></h3>
                    <div class="flex flex-wrap items-center gap-1">
                      <span class="px-1.5 py-0.5 rounded text-[10px] font-mono tabular-nums bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 border border-slate-200 dark:border-slate-700" x-text="decodeText(kw.category || 'General')"></span>
                      <span class="px-1.5 py-0.5 rounded text-[10px] font-mono tabular-nums bg-slate-50 dark:bg-slate-950 text-slate-600 dark:text-slate-400 border border-slate-200 dark:border-slate-800" x-text="'Vol: ' + formatKeywordSearchVolume(kw)"></span>
                      <template x-for="f in getKeywordFolders(kw)" :key="f.id">
                        <span class="px-1.5 py-0.5 rounded text-[10px] font-mono tabular-nums bg-slate-50 dark:bg-slate-950 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-800 truncate max-w-[110px]" x-text="decodeText(f.name)"></span>
                      </template>
                    </div>
                    <div class="space-y-1 pt-1 font-mono tabular-nums text-[11px]">
                      <div class="flex items-center justify-between text-slate-500">
                        <span x-text="(kw.active_pins_count ?? 0) + ' Act · ' + (kw.displaced_pins_count || 0) + ' Vault'"></span>
                      </div>
                      <div class="w-full h-1.5 bg-slate-200 dark:bg-slate-800 rounded-full overflow-hidden">
                        <div class="bg-slate-900 dark:bg-slate-100 h-full" :style="'width: ' + getActiveSerpPercentage(kw) + '%'"></div>
                      </div>
                    </div>
                  </div>

                  <div class="pt-2 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between text-xs">
                    <span class="text-[10px] font-mono tabular-nums text-slate-500 truncate" x-text="'Crawled: ' + (kw._relativeCrawledAt || formatRelativeTime(kw.last_crawled_at))"></span>
                    <div class="flex items-center space-x-1.5 shrink-0">
                      <button type="button" @click.stop="switchToSerpStudio(kw)" class="px-2.5 py-1 rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white font-semibold text-xs cursor-pointer">Studio</button>
                      <button type="button" @click.stop="activeFolderId ? removeKeywordFromActiveFolder(kw) : deleteKeyword(kw.id)" :aria-label="activeFolderId ? 'Remove keyword from campaign' : 'Delete keyword'" class="p-1 rounded-lg text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer">
                        <span x-show="activeFolderId" class="inline-flex"><i data-lucide="folder-minus" class="w-3.5 h-3.5"></i></span>
                        <span x-show="!activeFolderId" class="inline-flex"><i data-lucide="trash-2" class="w-3.5 h-3.5"></i></span>
                      </button>
                    </div>
                  </div>
                </div>
              </template>
            </div>

            <template x-if="filteredDashboardKeywords && filteredDashboardKeywords.length > 0 && dashboardPageSize !== 'all' && dashboardTotalPages > 1">
              <div class="px-4 py-3 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex items-center justify-between text-xs font-mono tabular-nums">
                <span class="text-slate-500" x-text="'Showing ' + dashboardRangeStart + '–' + dashboardRangeEnd + ' of ' + filteredDashboardKeywords.length"></span>
                <div class="flex items-center space-x-1">
                  <button type="button" @click="setDashboardPage(effectiveDashboardPage - 1)" :disabled="effectiveDashboardPage <= 1" class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 disabled:opacity-40 cursor-pointer">Prev</button>
                  <span class="px-2 text-slate-600 dark:text-slate-400" x-text="effectiveDashboardPage + ' / ' + dashboardTotalPages"></span>
                  <button type="button" @click="setDashboardPage(effectiveDashboardPage + 1)" :disabled="effectiveDashboardPage >= dashboardTotalPages" class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 disabled:opacity-40 cursor-pointer">Next</button>
                </div>
              </div>
            </template>
          </div>
        </template>
      </section>`;
}
