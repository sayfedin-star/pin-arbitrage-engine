/**
 * Keywords Dashboard View (src/ui/keywords/keywords-dashboard-view.mjs)
 * Calm Slate Monochrome header, telemetry strip, filters, table & modular intake modal.
 */
import { getKeywordsDashboardTableHtml } from './keywords-dashboard-table.mjs';
import { getKeywordsIntakeModalHtml } from './keywords-intake-modal.mjs';

const SEC_BTN = 'px-3 py-1.5 rounded-lg text-xs font-medium kw-btn inline-flex items-center gap-1.5 kw-rf';
const FILTER_SEL = 'px-2.5 py-1.5 rounded-lg kw-inp kw-t text-xs cursor-pointer kw-rf';

export function getKeywordsDashboardViewHtml() {
  return `    <div x-show="viewModeLevel === 'dashboard'" x-cloak class="space-y-6">

      <section class="p-4 sm:p-5 rounded-2xl kw-s shadow-xs flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div class="flex items-center gap-3.5 min-w-0">
          <div class="w-10 h-10 rounded-xl kw-p flex items-center justify-center shrink-0">
            <i data-lucide="search" class="w-5 h-5" aria-hidden="true"></i>
          </div>
          <div class="min-w-0">
            <div class="flex items-center gap-2 flex-wrap">
              <h2 class="text-lg sm:text-xl font-bold tracking-tight kw-i" x-text="activeFolderId ? 'Campaign Keywords' : 'Keywords'">Keywords</h2>
              <template x-if="activeFolderId">
                <span class="px-2 py-0.5 rounded-md text-[10px] kw-n font-medium kw-p" x-text="keywords.length + ' queries'"></span>
              </template>
            </div>
            <p class="text-xs kw-m mt-0.5 truncate" x-text="activeFolderId ? 'Scoped SERP monitoring, expansion intake, and daily tracking' : 'Organic SERP monitoring, 4-source expansion intake, and save velocity tracking'"></p>
          </div>
        </div>

        <div class="flex flex-wrap items-center gap-2 shrink-0">
          <a x-show="!activeFolderId" href="/discover" class="${SEC_BTN}"><i data-lucide="compass" class="w-3.5 h-3.5 kw-m" aria-hidden="true"></i><span class="hidden sm:inline">Discovery</span></a>
          <a x-show="!activeFolderId" href="/campaigns" class="${SEC_BTN}"><i data-lucide="folder-kanban" class="w-3.5 h-3.5 kw-m" aria-hidden="true"></i><span class="hidden sm:inline">Campaigns</span><span class="px-1.5 py-0.25 rounded text-[10px] kw-p kw-n" x-text="folders.length"></span></a>
          <button x-show="!activeFolderId" type="button" @click="fetchKeywords(true)" :disabled="isKeywordsLoading" aria-label="Refresh keywords" class="${SEC_BTN}"><i data-lucide="refresh-cw" class="w-3.5 h-3.5 kw-m" :class="isKeywordsLoading ? 'animate-spin' : ''" aria-hidden="true"></i><span class="hidden sm:inline">Refresh</span></button>
          <button type="button" @click="openFleetDispatchModal('')" :disabled="isWorkflowDispatching" class="${SEC_BTN} disabled:opacity-50"><i data-lucide="play" class="w-3.5 h-3.5 kw-m" :class="isWorkflowDispatching ? 'animate-spin' : ''" aria-hidden="true"></i><span x-text="activeFolderId ? 'Run Campaign Fleet' : 'Run Fleet'">Run Fleet</span></button>
          <button type="button" @click="openIntakeModal()" class="px-3.5 py-1.5 rounded-lg text-xs font-semibold kw-pri inline-flex items-center gap-1.5 kw-rf"><i data-lucide="plus" class="w-3.5 h-3.5" aria-hidden="true"></i><span x-text="activeFolderId ? 'Add Keywords' : 'Keyword Intake'">Keyword Intake</span></button>
        </div>
      </section>

      <section class="rounded-2xl kw-s shadow-xs divide-y sm:divide-y-0 sm:divide-x kw-d grid grid-cols-2 lg:grid-cols-4 overflow-hidden">
        <div class="p-4 sm:p-5 flex flex-col justify-between space-y-2">
          <span class="font-medium text-[11px] uppercase tracking-wider kw-n kw-m">Tracked Keywords</span>
          <div>
            <div class="flex items-baseline gap-2"><span class="text-2xl font-bold kw-i kw-n" x-text="keywords.length"></span><span class="text-xs kw-m kw-n">total</span></div>
            <div class="flex items-center gap-2 mt-1 text-[11px] kw-n kw-m"><span x-text="activeKeywordsCount + ' active'"></span><span>&middot;</span><span x-text="pausedKeywordsCount + ' paused'"></span></div>
          </div>
        </div>
        <div class="p-4 sm:p-5 flex flex-col justify-between space-y-2">
          <span class="font-medium text-[11px] uppercase tracking-wider kw-n kw-m" x-text="activeFolderId ? 'Active SERP Slots' : 'Monitored Pins'"></span>
          <div>
            <div class="flex items-baseline gap-2"><span class="text-2xl font-bold kw-i kw-n" x-text="formatNumber(activeFolderId ? totalActivePinsCount : totalMonitoredPins)"></span><span class="text-xs kw-m kw-n" x-text="activeFolderId ? 'slots' : 'pins'"></span></div>
            <div class="mt-1 text-[11px] kw-n kw-m" x-text="activeFolderId ? ('Across ' + keywords.length + ' campaign queries') : ('Default: Top ' + (appSettings.default_serp_top_n || 25) + ' / query')"></div>
          </div>
        </div>
        <div class="p-4 sm:p-5 flex flex-col justify-between space-y-2">
          <span class="font-medium text-[11px] uppercase tracking-wider kw-n kw-m" x-text="activeFolderId ? 'Displaced Vault' : 'Campaigns'"></span>
          <div>
            <div class="flex items-baseline gap-2"><span class="text-2xl font-bold kw-i kw-n" x-text="formatNumber(activeFolderId ? totalDisplacedPinsCount : folders.length)"></span><span class="text-xs kw-m kw-n" x-text="activeFolderId ? 'slots' : 'active'"></span></div>
            <div class="mt-1 text-[11px] kw-n kw-m"><a x-show="!activeFolderId" href="/campaigns" class="hover:underline kw-t">Manage campaigns</a><span x-show="activeFolderId">Historical displaced pins</span></div>
          </div>
        </div>
        <div class="p-4 sm:p-5 flex flex-col justify-between space-y-2">
          <span class="font-medium text-[11px] uppercase tracking-wider kw-n kw-m" x-text="activeFolderId ? 'Search Volume' : 'Scheduled Sync'"></span>
          <div>
            <template x-if="!activeFolderId">
              <div class="space-y-1"><span class="px-2 py-0.5 rounded-md text-[10px] kw-n font-semibold kw-p">Operational</span><div class="text-[11px] kw-n kw-m truncate" x-text="nightlySyncCountdown"></div></div>
            </template>
            <template x-if="activeFolderId">
              <div class="space-y-1">
                <div class="flex items-baseline gap-2"><span class="text-2xl font-bold kw-n kw-i" x-text="campaignSearchVolumeTotal === null ? '—' : formatNumber(campaignSearchVolumeTotal)"></span><span class="text-xs kw-m kw-n">monthly</span></div>
                <div class="text-[11px] kw-n kw-m" x-text="knownVolumeKeywordsCount + ' / ' + keywords.length + ' volume indexed'"></div>
              </div>
            </template>
          </div>
        </div>
      </section>

      <section class="p-3.5 rounded-2xl kw-s shadow-xs">
        <div class="flex flex-col md:flex-row md:items-center justify-between gap-2.5">
          <div class="flex flex-wrap items-center gap-2 flex-1">
            <div class="relative flex-1 min-w-[220px] max-w-sm">
              <i data-lucide="search" class="w-3.5 h-3.5 kw-m absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" aria-hidden="true"></i>
              <input type="text" x-model="dashboardSearch" @input="dashboardPage = 1" aria-label="Search keywords, categories, or campaigns" placeholder="Search keywords, categories, or campaigns..." class="w-full pl-8 pr-7 py-1.5 text-xs rounded-lg kw-inp placeholder:text-slate-400 kw-rf">
              <button type="button" x-show="dashboardSearch" @click="dashboardSearch = ''; dashboardPage = 1" aria-label="Clear search" class="absolute right-2 top-1/2 -translate-y-1/2 inline-flex items-center justify-center w-6 h-6 rounded kw-ico kw-rf"><i data-lucide="x" class="w-3 h-3" aria-hidden="true"></i></button>
            </div>
            <template x-if="!activeFolderId">
              <select x-model="dashboardFolderFilter" @change="dashboardPage = 1" aria-label="Filter by campaign" class="${FILTER_SEL}">
                <option value="ALL">All Campaigns</option>
                <option value="UNASSIGNED">Unassigned</option>
                <template x-for="f in folders" :key="f.id"><option :value="f.id" x-text="decodeText(f.name) + ' (' + getFolderKeywordCount(f) + ')'"></option></template>
              </select>
            </template>
            <select x-model="dashboardCategoryFilter" @change="dashboardPage = 1" aria-label="Filter by category" class="${FILTER_SEL}">
              <option value="ALL">All Categories</option>
              <template x-for="cat in uniqueCategories" :key="cat"><option :value="cat" x-text="cat"></option></template>
            </select>
            <select x-model="dashboardStatusFilter" @change="dashboardPage = 1" aria-label="Filter by status" class="${FILTER_SEL}">
              <option value="ALL">All Statuses</option><option value="ACTIVE">Active Only</option><option value="PAUSED">Paused Only</option>
            </select>
            <select x-model="dashboardSort" @change="dashboardPage = 1" aria-label="Sort keywords" class="${FILTER_SEL}">
              <option value="total_pins">Sort: Total Pins</option><option value="created_desc">Sort: Newest Added</option><option value="created_asc">Sort: Oldest Added</option><option value="crawled">Sort: Recently Crawled</option><option value="name">Sort: A–Z</option>
            </select>
          </div>
          <div class="flex items-center gap-2 shrink-0">
            <span class="text-xs kw-n kw-m hidden md:inline" x-text="filteredDashboardKeywords.length + ' / ' + keywords.length"></span>
            <div class="relative" @click.outside="isColumnsOpen = false" @keydown.escape.window="isColumnsOpen = false">
              <button type="button" @click="isColumnsOpen = !isColumnsOpen" class="${SEC_BTN}"><i data-lucide="columns-3" class="w-3.5 h-3.5 kw-m" aria-hidden="true"></i><span>Columns</span></button>
              <div x-show="isColumnsOpen" x-cloak class="absolute right-0 mt-2 w-52 rounded-xl kw-s shadow-lg p-2 space-y-0.5 z-40 text-xs">
                <div class="px-2 py-1 text-[10px] kw-n uppercase kw-m border-b kw-b flex items-center justify-between"><span>Columns</span><button type="button" @click="resetColumns()" class="kw-i underline cursor-pointer kw-rf">Reset</button></div>
                <template x-for="col in columnDefinitions" :key="col.key">
                  <label class="flex items-center gap-2 px-2 py-1.5 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"><input type="checkbox" :checked="visibleColumns[col.key]" :disabled="col.required" @change="toggleColumn(col.key)" class="w-3.5 h-3.5 rounded text-slate-900 border-slate-300 dark:border-slate-700"><span class="text-xs kw-t" x-text="col.label"></span></label>
                </template>
              </div>
            </div>
          </div>
        </div>
      </section>

${getKeywordsDashboardTableHtml()}

${getKeywordsIntakeModalHtml()}

    </div>`;
}
