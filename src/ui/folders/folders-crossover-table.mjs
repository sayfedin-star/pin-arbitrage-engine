/**
 * Campaign Overview — Cluster Telemetry Rollup Bar & Unified Cluster Pins Table
 */
import { renderPinRowTemplate } from '../pin-row.mjs';

export function getFoldersCrossoverTableHtml() {
  return `      <!-- Studio Action Shortcuts -->
      <div class="flex items-center justify-between flex-wrap gap-3 -mt-2 mb-1">
        <div class="flex items-center gap-2">
          <span class="text-xs font-semibold text-slate-800 dark:text-slate-200">Overview &amp; Crossover</span>
          <span class="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums" x-text="'(' + (activeFolder?.items?.length || crossoverData?.summary?.total_keywords || 0) + ' keywords)'"></span>
        </div>
        <div class="flex items-center gap-2 flex-wrap">
          <button type="button" @click="scrollToSection('visual-crossover-hub')" class="px-3 py-1.5 rounded-xl bg-white hover:bg-slate-50 dark:bg-slate-900 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-800 text-xs font-medium transition-colors flex items-center gap-1.5 cursor-pointer" title="Jump to Visual Annotations, Triplets, Guided Capsules &amp; Color Swatches">
            <i data-lucide="sparkles" class="w-3.5 h-3.5 text-slate-500 shrink-0"></i>
            <span>Visual &amp; Intent Matrix</span>
            <span class="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-[10px] font-mono tabular-nums text-slate-600 dark:text-slate-400" x-text="formatNumber(crossoverData?.summary?.universal_tags_count || 0) + ' Bridges · ' + formatNumber(crossoverData?.summary?.shared_pivots_count || 0) + ' Pivots'"></span>
          </button>
          <button type="button" @click="triggerNewbornHuntNow()" :disabled="newbornHuntDispatching || activeFolder?.newborn_crawl_enabled === false" class="px-3 py-1.5 rounded-xl bg-white hover:bg-slate-50 dark:bg-slate-900 dark:hover:bg-slate-800 text-slate-800 dark:text-slate-200 border border-slate-200 dark:border-slate-800 disabled:opacity-50 disabled:cursor-not-allowed text-xs font-semibold transition-colors flex items-center gap-1.5 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400" title="Launch an immediate Newborn discovery hunt for active campaign keywords">
            <span x-show="!newbornHuntDispatching" class="inline-flex"><i data-lucide="radar" class="w-3.5 h-3.5 text-slate-500 shrink-0"></i></span>
            <span x-show="newbornHuntDispatching" class="inline-flex"><i data-lucide="loader-2" class="w-3.5 h-3.5 animate-spin text-slate-500 shrink-0"></i></span>
            <span x-text="newbornHuntDispatching ? 'Hunting...' : 'Hunt Newborn Now'"></span>
          </button>
          <button type="button" @click="dispatchFolderDeepAudit()" :disabled="auditDispatching" class="px-3.5 py-1.5 rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white disabled:opacity-50 text-xs font-semibold transition-colors flex items-center gap-1.5 cursor-pointer" title="Dispatch parallel background fleet audit for this campaign">
            <span x-show="!auditDispatching" class="inline-flex"><i data-lucide="play" class="w-3.5 h-3.5"></i></span>
            <span x-show="auditDispatching" class="inline-flex"><i data-lucide="loader-2" class="w-3.5 h-3.5 animate-spin"></i></span>
            <span x-text="auditDispatching ? 'Dispatching Fleet...' : 'Run Fleet Audit'"></span>
          </button>
        </div>
      </div>

      <!-- Active Drill-Down Filter Banner -->
      <div x-show="entityFilter.type" class="bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-3 flex items-center justify-between" x-cloak>
        <div class="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300">
          <i data-lucide="filter" class="w-3.5 h-3.5 text-slate-500 shrink-0"></i>
          <span class="font-semibold">Drill-Down Filter:</span>
          <span class="font-mono tabular-nums uppercase text-[10px] px-1.5 py-0.5 rounded bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300" x-text="entityFilter.type"></span>
          <span class="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100" x-text="entityFilter.value"></span>
        </div>
        <button type="button" @click="clearEntityFilter()" class="text-xs px-2.5 py-1 rounded-lg bg-white hover:bg-slate-50 dark:bg-slate-800 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 transition-colors cursor-pointer">
          Clear Filter
        </button>
      </div>

      <!-- Cluster Performance & Velocity Rollup Bar -->
      <div class="cluster-performance-rollup bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 shadow-xs flex flex-col gap-3">
        <div class="flex items-center justify-between flex-wrap gap-3">
          <div class="flex items-center gap-2.5">
            <div class="w-8 h-8 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 flex items-center justify-center">
              <i data-lucide="activity" class="w-4 h-4"></i>
            </div>
            <div>
              <h3 class="text-xs font-bold text-slate-900 dark:text-slate-100 tracking-tight uppercase font-mono">Cluster Velocity Rollup</h3>
              <p class="text-[11px] text-slate-500 dark:text-slate-400">Multi-window save trajectory and reach gains across campaign keywords</p>
            </div>
          </div>

          <div class="flex items-center gap-1 p-1 rounded-xl bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
            <template x-for="win in ['24h', '5d', '7d', '10d', '15d', 'all']" :key="win">
              <button type="button" @click="selectedTimeWindow = win"
                      class="px-2.5 py-1 rounded-lg text-xs font-mono tabular-nums font-semibold transition-colors cursor-pointer"
                      :class="selectedTimeWindow === win ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'"
                      x-text="win === 'all' ? 'All' : win"></button>
            </template>
          </div>
        </div>

        <div class="grid grid-cols-2 lg:grid-cols-4 gap-3 pt-1">
          <div class="p-3 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 flex flex-col gap-1">
            <span class="text-[10px] uppercase font-mono tabular-nums text-slate-500 dark:text-slate-400" x-text="selectedTimeWindow === 'all' ? 'Total Saves (All-Time)' : ('Saves Gain (' + selectedTimeWindow + ')')">Saves Gain</span>
            <span class="text-base font-bold font-mono tabular-nums" :class="clusterWindowSavesGains === null ? 'text-slate-500 dark:text-slate-400' : (selectedTimeWindow !== 'all' && clusterWindowSavesGains > 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-900 dark:text-slate-100')" x-text="clusterWindowSavesGains === null ? '—' : ((selectedTimeWindow === 'all' || clusterWindowSavesGains <= 0 ? '' : '+') + formatNumber(clusterWindowSavesGains))">—</span>
            <span class="text-[10px] text-slate-500 dark:text-slate-400" x-text="clusterWindowSavesGains === null ? ('No ' + selectedTimeWindow + ' history yet') : (selectedTimeWindow === 'all' ? 'Cumulative saves' : 'Gross saves delta')">Gross saves delta</span>
          </div>
          <div class="p-3 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 flex flex-col gap-1">
            <span class="text-[10px] uppercase font-mono tabular-nums text-slate-500 dark:text-slate-400" x-text="selectedTimeWindow === 'all' ? 'Total Repins (All-Time)' : ('Repins Gain (' + selectedTimeWindow + ')')">Repins Gain</span>
            <span class="text-base font-bold font-mono tabular-nums" :class="clusterWindowRepinsGains === null ? 'text-slate-500 dark:text-slate-400' : (selectedTimeWindow !== 'all' && clusterWindowRepinsGains > 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-900 dark:text-slate-100')" x-text="clusterWindowRepinsGains === null ? '—' : ((selectedTimeWindow === 'all' || clusterWindowRepinsGains <= 0 ? '' : '+') + formatNumber(clusterWindowRepinsGains))">—</span>
            <span class="text-[10px] text-slate-500 dark:text-slate-400" x-text="clusterWindowRepinsGains === null ? ('No ' + selectedTimeWindow + ' history yet') : (selectedTimeWindow === 'all' ? 'Cumulative repins' : 'Gross repins delta')">Gross repins delta</span>
          </div>
          <div class="p-3 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 flex flex-col gap-1">
            <span class="text-[10px] uppercase font-mono tabular-nums text-slate-500 dark:text-slate-400">Avg Daily Velocity</span>
            <span class="text-base font-bold font-mono tabular-nums" :class="clusterAvgVelocity === null ? 'text-slate-500 dark:text-slate-400' : (Number(clusterAvgVelocity) > 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-900 dark:text-slate-100')" x-text="clusterAvgVelocity === null ? '—' : ((Number(clusterAvgVelocity) > 0 ? '+' : '') + clusterAvgVelocity + '/d')">—</span>
            <span class="text-[10px] text-slate-500 dark:text-slate-400">Per-pin daily save rate</span>
          </div>
          <div class="p-3 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 flex flex-col gap-1">
            <span class="text-[10px] uppercase font-mono tabular-nums text-slate-500 dark:text-slate-400" x-text="selectedTimeWindow === 'all' ? 'Combined Reach (All-Time)' : ('Creator Reach (' + selectedTimeWindow + ')')">Creator Reach</span>
            <span class="text-base font-bold font-mono tabular-nums" :class="clusterCompetitorAudienceGains === null ? 'text-slate-500 dark:text-slate-400' : (selectedTimeWindow !== 'all' && clusterCompetitorAudienceGains > 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-900 dark:text-slate-100')" x-text="clusterCompetitorAudienceGains === null ? '—' : ((selectedTimeWindow === 'all' || clusterCompetitorAudienceGains <= 0 ? '' : '+') + formatNumber(clusterCompetitorAudienceGains))">—</span>
            <span class="text-[10px] text-slate-500 dark:text-slate-400" x-text="clusterCompetitorAudienceGains === null ? 'Tracked on 24h &amp; 7d windows' : (formatNumber(crossoverData?.summary?.competitor_audience_gains?.matched_creators_count ?? 0) + ' matched creators')">Matched creators</span>
          </div>
        </div>
      </div>

      <!-- SECTION 1: Unified All Cluster Pins Table -->
      <div id="pins-table-section" class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl overflow-hidden shadow-xs flex flex-col">
        <div class="px-4 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between flex-wrap gap-2.5">
          <div class="flex items-center gap-2 min-w-0">
            <i data-lucide="layers" class="w-4 h-4 text-slate-500 shrink-0"></i>
            <h3 class="text-sm font-semibold text-slate-900 dark:text-slate-100 tracking-tight truncate"
                x-text="scopeFilter === 'super_only' ? 'Multi-Ranking Super-Pins' : (scopeFilter === 'newborn_only' ? 'Newborn Tracked Pins' : (scopeFilter === 'related_only' ? 'Related Pins Tracked' : (scopeFilter === 'active_only' ? 'Active SERP Pins' : (scopeFilter === 'vault_only' ? 'Displaced Vault Pins' : (scopeFilter === 'tracked_only' ? 'Tracked-Only Campaign Pins' : (scopeFilter === 'all' ? 'All Cluster Pins' : 'Pins: ' + scopeFilter))))))"></h3>
          </div>
          <div class="flex items-center gap-2 flex-wrap shrink-0">
            <button type="button" @click="syncTopNSerpPins()" :disabled="syncingTopN" class="px-2.5 py-1 rounded-lg text-xs font-semibold bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white inline-flex items-center gap-1 cursor-pointer disabled:opacity-50" title="Sync Top-N ranking SERP pins into daily velocity tracking">
              <i data-lucide="refresh-cw" class="w-3 h-3" :class="syncingTopN ? 'animate-spin' : ''"></i>
              <span x-text="syncingTopN ? 'Syncing...' : ('Sync Top ' + getEffectiveSerpTopN())"></span>
            </button>
            <button type="button" @click="pinGraphExpanded = !pinGraphExpanded; if (pinGraphExpanded) loadPinGraphSeeds()" class="px-2.5 py-1 rounded-lg text-xs font-medium border transition cursor-pointer inline-flex items-center gap-1" :class="pinGraphExpanded ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100' : 'bg-slate-50 dark:bg-slate-950 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800'" title="Manage Related Pins Graph Seeds for this Campaign">
              <i data-lucide="git-branch" class="w-3 h-3"></i>
              <span x-text="'Pin Graph Seeds (' + formatNumber(pinGraphSeeds.length) + ')'"></span>
            </button>
            <span class="text-xs font-mono tabular-nums text-slate-700 dark:text-slate-300 font-semibold" x-text="formatNumber(filteredPinsList().length) + ' pins'"></span>
            <span class="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums" x-text="'Page ' + currentPage + ' / ' + totalPages()"></span>
          </div>
        </div>

        <!-- Collapsible Pin Graph Seeds Drawer -->
        <template x-if="pinGraphExpanded">
          <div class="px-4 py-3 bg-slate-50 dark:bg-slate-950 border-b border-slate-200 dark:border-slate-800 space-y-2.5">
            <div class="flex flex-col sm:flex-row sm:items-center gap-2">
              <input type="text" x-model="manualPinGraphSeedInput" @keydown.enter.prevent="queueManualPinGraphSeeds()" aria-label="Seed Pin IDs or URLs" placeholder="Paste Seed Pin ID(s) or URLs (comma-separated)..." class="flex-1 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-xs font-mono text-slate-900 dark:text-slate-100 focus:outline-none focus:border-slate-400">
              <button type="button" @click="queueManualPinGraphSeeds()" :disabled="queueingPinGraphSeeds" class="px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white inline-flex items-center gap-1 cursor-pointer disabled:opacity-50">
                <i data-lucide="plus" class="w-3.5 h-3.5"></i>
                <span x-text="queueingPinGraphSeeds ? 'Queueing...' : 'Queue Seed(s)'"></span>
              </button>
            </div>
            <div x-show="!(pinGraphSeeds || []).length" class="text-xs text-slate-500 dark:text-slate-400">No Related Pins seeds queued yet for this campaign.</div>
            <div x-show="(pinGraphSeeds || []).length > 0" class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-2 max-h-52 overflow-y-auto">
              <template x-for="seed in (pinGraphSeeds || [])" :key="seed.seed_pin_id">
                <div class="p-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex items-center justify-between gap-2">
                  <div class="min-w-0">
                    <a :href="'/pin/' + seed.seed_pin_id + '?folder_id=' + encodeURIComponent(activeFolder?.id || activeFolderId || '')" class="text-xs font-semibold text-slate-900 dark:text-slate-100 hover:underline truncate block" x-text="decodeText(seed.title || ('Seed #' + seed.seed_pin_id))"></a>
                    <div class="flex items-center gap-1.5 mt-0.5 text-[10px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                      <span class="uppercase px-1.5 py-0.25 rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-700 dark:text-slate-300" x-text="seed.status || 'queued'"></span>
                      <span x-text="seed.source_type || 'manual'"></span>
                    </div>
                  </div>
                  <button type="button" @click="removePinGraphSeed(seed.seed_pin_id)" aria-label="Remove seed pin" class="inline-flex items-center justify-center w-7 h-7 rounded-lg text-slate-600 hover:text-slate-900 hover:bg-slate-100 dark:text-slate-300 dark:hover:text-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500" title="Remove Seed">
                    <i data-lucide="x" class="w-3.5 h-3.5" aria-hidden="true"></i>
                  </button>
                </div>
              </template>
            </div>
          </div>
        </template>

        <!-- Integrated Calm Slate Toolbar -->
        <div class="p-3.5 bg-slate-50 dark:bg-slate-950 border-b border-slate-200 dark:border-slate-800 flex flex-col gap-2.5">
          <div class="flex items-center justify-between flex-wrap gap-2">
            <div class="flex items-center gap-1.5 flex-wrap">
              <span class="text-[11px] font-medium text-slate-500 dark:text-slate-400 mr-0.5">Scope:</span>
              <button type="button" @click="scopeFilter = 'all'; currentPage = 1" class="px-2.5 py-1 rounded-lg text-[11px] font-medium transition-colors cursor-pointer border" :class="scopeFilter === 'all' ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100 font-semibold' : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800'">
                All (<span class="font-mono tabular-nums" x-text="formatNumber(crossoverData?.summary?.total_unique_pins ?? (crossoverData?.all_pins?.length || 0))"></span>)
              </button>
              <button type="button" @click="scopeFilter = 'active_only'; currentPage = 1" class="px-2.5 py-1 rounded-lg text-[11px] font-medium transition-colors cursor-pointer border" :class="scopeFilter === 'active_only' ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100 font-semibold' : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800'">
                Active SERP (<span class="font-mono tabular-nums" x-text="formatNumber(crossoverData?.summary?.active_pins_count ?? (crossoverData?.all_pins?.filter(p => p.has_active_rank)?.length || 0))"></span>)
              </button>
              <button type="button" @click="scopeFilter = 'vault_only'; currentPage = 1" class="px-2.5 py-1 rounded-lg text-[11px] font-medium transition-colors cursor-pointer border" :class="scopeFilter === 'vault_only' ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100 font-semibold' : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800'">
                Vault (<span class="font-mono tabular-nums" x-text="formatNumber(crossoverData?.summary?.vault_pins_count ?? (crossoverData?.all_pins?.filter(p => !p.has_active_rank && p.has_vault_rank)?.length || 0))"></span>)
              </button>
              <button type="button" @click="scopeFilter = 'tracked_only'; currentPage = 1" class="px-2.5 py-1 rounded-lg text-[11px] font-medium transition-colors cursor-pointer border" :class="scopeFilter === 'tracked_only' ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100 font-semibold' : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800'">
                Tracked-Only (<span class="font-mono tabular-nums" x-text="formatNumber(crossoverData?.summary?.tracked_only_pins_count ?? (crossoverData?.all_pins?.filter(p => !p.has_active_rank && !p.has_vault_rank && p.is_tracked_pin)?.length || 0))"></span>)
              </button>
              <button type="button" @click="scopeFilter = 'super_only'; currentPage = 1" class="px-2.5 py-1 rounded-lg text-[11px] font-medium transition-colors cursor-pointer border" :class="scopeFilter === 'super_only' ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100 font-semibold' : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800'">
                Super-Pins (<span class="font-mono tabular-nums" x-text="formatNumber(crossoverData?.summary?.super_pins_count ?? (crossoverData?.all_pins?.filter(p => p.is_super_pin || (p.overlap_count || 0) >= 2)?.length || 0))"></span>)
              </button>
              <button type="button" @click="scopeFilter = 'newborn_only'; currentPage = 1" class="px-2.5 py-1 rounded-lg text-[11px] font-medium transition-colors cursor-pointer border" :class="scopeFilter === 'newborn_only' ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100 font-semibold' : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800'">
                Newborn (<span class="font-mono tabular-nums" x-text="formatNumber(crossoverData?.summary?.newborn_pins_count ?? (crossoverData?.all_pins?.filter(p => p.is_newborn_tracked)?.length || 0))"></span>)
              </button>
              <button type="button" @click="scopeFilter = 'related_only'; currentPage = 1" class="px-2.5 py-1 rounded-lg text-[11px] font-medium transition-colors cursor-pointer border" :class="scopeFilter === 'related_only' ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100 font-semibold' : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800'">
                Related (<span class="font-mono tabular-nums" x-text="formatNumber(crossoverData?.summary?.related_pins_count ?? (crossoverData?.all_pins?.filter(p => (p.tracked_sources || []).includes('related'))?.length || 0))"></span>)
              </button>
              <template x-if="activeFolder?.items?.length">
                <select x-model="scopeFilter" @change="currentPage = 1" aria-label="Filter by keyword" class="bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-200 border border-slate-200 dark:border-slate-800 rounded-lg text-[11px] py-1 px-2 font-mono tabular-nums cursor-pointer">
                  <option value="all">Keyword: All</option>
                  <template x-for="item in activeFolder.items" :key="item.keyword">
                    <option :value="item.keyword" x-text="decodeText(item.keyword)"></option>
                  </template>
                </select>
              </template>
            </div>
          </div>

          <div class="flex items-center justify-between flex-wrap gap-2.5 pt-2 border-t border-slate-200 dark:border-slate-800">
            <div class="flex items-center gap-1.5 flex-wrap">
              <span class="text-[11px] font-medium text-slate-500 dark:text-slate-400 mr-0.5">Signals:</span>
              <button type="button" @click="onlySurging24h = !onlySurging24h; currentPage = 1" :class="onlySurging24h ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100' : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800'" class="px-2.5 py-1 text-xs font-medium rounded-lg border transition-colors flex items-center gap-1.5 cursor-pointer">
                <span>24h Surges</span>
                <span class="font-mono tabular-nums text-[10px] opacity-80" x-text="formatNumber(crossoverData?.summary?.surging_24h_count || 0)"></span>
              </button>
              <button type="button" @click="onlyFreshRockets = !onlyFreshRockets; currentPage = 1" :class="onlyFreshRockets ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100' : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800'" class="px-2.5 py-1 text-xs font-medium rounded-lg border transition-colors flex items-center gap-1.5 cursor-pointer">
                <span>Fresh (&le;14d)</span>
                <span class="font-mono tabular-nums text-[10px] opacity-80" x-text="formatNumber(crossoverData?.summary?.rockets_count || 0)"></span>
              </button>
              <button type="button" @click="onlyBreakoutBabyDomains = !onlyBreakoutBabyDomains; currentPage = 1" :class="onlyBreakoutBabyDomains ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100' : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800'" class="px-2.5 py-1 text-xs font-medium rounded-lg border transition-colors flex items-center gap-1.5 cursor-pointer">
                <span>Young Domains (&lt;2y)</span>
                <span class="font-mono tabular-nums text-[10px] opacity-80" x-text="formatNumber(crossoverData?.summary?.breakout_baby_domains_count || 0)"></span>
              </button>
              <button type="button" @click="onlyVacuumPins = !onlyVacuumPins; currentPage = 1" :class="onlyVacuumPins ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100' : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800'" class="px-2.5 py-1 text-xs font-medium rounded-lg border transition-colors flex items-center gap-1.5 cursor-pointer">
                <span>Linkless</span>
                <span class="font-mono tabular-nums text-[10px] opacity-80" x-text="formatNumber(crossoverData?.summary?.vacuum_pins_count || 0)"></span>
              </button>
            </div>

            <div class="flex items-center gap-2.5 flex-wrap">
              <select x-model="sortBy" @change="currentPage = 1" aria-label="Sort pins" class="bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-200 border border-slate-200 dark:border-slate-800 rounded-lg text-xs py-1.5 px-2.5 font-mono tabular-nums cursor-pointer">
                <option value="velocity_desc">Sort: Daily Velocity</option>
                <option value="repins_24h_desc">Sort: 24h Repins</option>
                <option value="saves_desc">Sort: Saves (High-Low)</option>
                <option value="saves_asc">Sort: Saves (Low-High)</option>
                <option value="pin_age_asc">Sort: Pin Age (Youngest)</option>
                <option value="pin_age_desc">Sort: Pin Age (Oldest)</option>
                <option value="folder_age_desc">Sort: Days Tracked</option>
                <option value="rank_asc">Sort: Best Rank</option>
                <option value="overlap_desc">Sort: Keyword Overlap</option>
                <option value="title_asc">Sort: Title (A-Z)</option>
              </select>

              <div class="relative">
                <input type="text" x-model.debounce.150ms="searchQuery" aria-label="Search cluster pins" placeholder="Filter pins, domain, or tag..."
                       class="w-60 pl-8 pr-3 py-1.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg text-xs text-slate-900 dark:text-slate-100 placeholder-slate-400 font-sans focus:outline-none focus:border-slate-400">
                <i data-lucide="search" class="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2 pointer-events-none"></i>
              </div>
            </div>
          </div>
        </div>

        <!-- Active Matrix Pattern Filter Bar -->
        <div x-show="activeMatrixFilter" x-cloak class="px-4 py-2.5 bg-slate-100 dark:bg-slate-950 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between flex-wrap gap-2 text-xs font-mono tabular-nums">
          <div class="flex items-center gap-2 flex-wrap">
            <span class="px-2 py-0.5 rounded bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 text-[10px] font-semibold uppercase" x-text="activeMatrixFilter?.badge || 'Pattern'"></span>
            <span class="font-semibold text-slate-900 dark:text-slate-100" x-text="activeMatrixFilter?.label || ''"></span>
            <span class="text-slate-500 dark:text-slate-400 text-[11px]" x-text="'(' + formatNumber(filteredPinsList().length) + ' matching)'"></span>
          </div>
          <button type="button" @click="clearMatrixFilter()" class="px-2.5 py-1 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 font-medium cursor-pointer">
            Clear Pattern
          </button>
        </div>

        <!-- Selection Action Bar -->
        <div x-show="selectedStudioPinIds.length > 0" x-cloak class="px-4 py-2.5 bg-slate-100 dark:bg-slate-950 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between flex-wrap gap-2 text-xs">
          <span class="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100" x-text="selectedStudioPinIds.length + ' pin(s) selected'"></span>
          <div class="flex items-center gap-2">
            <button type="button" @click="queueSelectedForRelatedPins()" :disabled="queueingPinGraphSeeds" class="px-3 py-1 rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50">
              <i data-lucide="git-branch" class="w-3.5 h-3.5"></i>
              <span x-text="queueingPinGraphSeeds ? 'Queuing...' : 'Extract Related Pins'"></span>
            </button>
            <button type="button" @click="clearStudioPinSelection()" class="px-2.5 py-1 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 font-medium cursor-pointer">
              Clear
            </button>
          </div>
        </div>

        <div class="overflow-x-auto">
          <table class="w-full text-left text-xs font-mono tabular-nums">
            <thead class="bg-slate-50 dark:bg-slate-950 border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400 uppercase text-[10px]">
              <tr>
                <th class="p-3.5 w-16 text-center">#</th>
                <th class="p-3.5">Pin &amp; Visual Tags</th>
                <th class="p-3.5">Overlap &amp; Ranks</th>
                <th class="p-3.5">Domain &amp; Creator</th>
                <th class="p-3.5 cursor-pointer hover:text-slate-900 dark:hover:text-slate-100" @click="toggleSort('pin_age')">Age</th>
                <th class="p-3.5 cursor-pointer hover:text-slate-900 dark:hover:text-slate-100" @click="toggleSort('saves')">Saves</th>
                <th class="p-3.5 cursor-pointer hover:text-slate-900 dark:hover:text-slate-100" @click="toggleSort('velocity')" x-text="getSelectedWindowLabel()">Velocity</th>
                <th class="p-3.5 text-right">Actions</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-slate-200 dark:divide-slate-800 text-slate-700 dark:text-slate-300">
              <template x-for="(sp, idx) in paginatedPins()" :key="sp.pin_id">
                ${renderPinRowTemplate({
                  pinVar: 'sp',
                  indexVar: 'idx',
                  showCheckbox: false,
                  showRank: true,
                  rankPosition: 'beforeThumb',
                  showThumb: false,
                  showTitle: true,
                  showDomain: true,
                  agePosition: 'afterDomain',
                  showSaves: true,
                  showRepins: false,
                  showVelocity: true,
                  velocityPosition: 'afterRepins',
                  showAge: true,
                  showActions: true,
                  rowClass: 'hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors',
                  rankHtml: `<td class="p-3.5 text-center font-mono tabular-nums text-slate-500 dark:text-slate-400 text-[11px]"><div class="inline-flex items-center justify-center gap-1.5"><input type="checkbox" :checked="selectedStudioPinIds.includes(String(sp.pin_id))" @change="toggleSelectStudioPin(sp.pin_id)" :aria-label="'Select pin ' + sp.pin_id" class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-400 cursor-pointer" /><span x-text="(currentPage - 1) * pageSize + idx + 1"></span></div></td>`,
                  titleHtml: `<td class="p-3.5"><div class="flex items-center gap-3"><a :href="'/pin/' + sp.pin_id + '?folder_id=' + encodeURIComponent(activeFolder?.id || activeFolderId || '')" :aria-label="'Open Pin ' + sp.pin_id" class="w-10 h-14 rounded bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 overflow-hidden shrink-0 block"><template x-if="safeImg(sp.image_url)"><img :src="safeImg(sp.image_url)" alt="" class="w-full h-full object-cover" loading="lazy" onerror="if(window.handlePinImgError){window.handlePinImgError(this)}else{this.onerror=null}"></template><template x-if="!safeImg(sp.image_url)"><div class="w-full h-full flex items-center justify-center"><i data-lucide="image" class="w-3.5 h-3.5 text-slate-400" aria-hidden="true"></i></div></template></a><div class="flex flex-col gap-1 max-w-xs font-sans"><a :href="'/pin/' + sp.pin_id + '?folder_id=' + encodeURIComponent(activeFolder?.id || activeFolderId || '')" class="font-semibold text-slate-900 dark:text-slate-100 hover:underline truncate block" x-text="decodeText(sp.title || ('Pin #' + sp.pin_id))"></a><div class="flex items-center gap-1.5 flex-wrap font-mono tabular-nums text-[9px] text-slate-500 dark:text-slate-400"><span class="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300" x-text="sp.format || 'Standard Image'"></span><span x-text="sp.aspect_ratio || '2:3'"></span></div><div class="flex items-center gap-1 flex-wrap pt-0.5" x-show="sp.visual_annotations?.length"><template x-for="va in (sp.visual_annotations || []).slice(0, 3)" :key="typeof va === 'object' && va !== null ? (va.name || va.tag || va.label || va.term || '') : va"><button type="button" @click="applyMatrixFilter({ tag: (typeof va === 'object' && va !== null ? (va.name || va.tag || va.label || va.term || '') : va), raw_tag: (typeof va === 'object' && va !== null ? (va.name || va.tag || va.label || va.term || '') : va) }, 'anchors')" class="text-[9px] font-mono tabular-nums px-1.5 py-0.5 rounded bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 truncate max-w-[120px] cursor-pointer" x-text="decodeText(typeof va === 'object' && va !== null ? (va.name || va.tag || va.label || va.term || '') : va)"></button></template></div></div></div></td>`,
                  extraCellsAfterTitle: `<td class="p-3.5"><div class="flex flex-col gap-1.5"><div class="flex items-center gap-1.5 flex-wrap"><template x-if="sp.is_newborn_tracked"><span class="px-1.5 py-0.5 rounded text-[10px] font-mono border bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700" x-text="sp.newborn_seed_query ? ('Newborn · ' + decodeText(sp.newborn_seed_query)) : 'Newborn'"></span></template><template x-if="(sp.tracked_sources || []).includes('related')"><span class="px-1.5 py-0.5 rounded text-[10px] font-mono border bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700">Related</span></template><template x-for="rk in (expandedPinRanks[sp.pin_id] ? getSortedPinRankings(sp) : getSortedPinRankings(sp).slice(0, 4))" :key="rk.keyword_id || rk.keyword"><span class="px-1.5 py-0.5 rounded text-[10px] font-mono tabular-nums border bg-slate-50 dark:bg-slate-950 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800 flex items-center gap-1"><span x-text="decodeText(rk.keyword)"></span><span x-show="rk.rank_position != null" class="font-semibold text-slate-900 dark:text-slate-100" x-text="'#' + rk.rank_position"></span><span x-show="rk.is_displaced" class="text-[9px] text-slate-500 dark:text-slate-400">(Vault)</span></span></template><template x-if="(sp.rankings || []).length > 4"><button type="button" @click="expandedPinRanks[sp.pin_id] = !expandedPinRanks[sp.pin_id]" class="px-1.5 py-0.5 rounded text-[10px] font-mono tabular-nums bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 cursor-pointer" x-text="expandedPinRanks[sp.pin_id] ? 'Less' : ('+' + ((sp.rankings || []).length - 4) + ' more')"></button></template></div><span class="text-[10px] text-slate-500 dark:text-slate-400" x-text="(sp.overlap_count > 0) ? (sp.overlap_count + ' keywords · ' + sp.overlap_percentage + '% coverage') : (sp.is_tracked_pin ? 'Campaign Tracked' : '0 keywords')"></span></div></td>`,
                  domainHtml: `<td class="p-3.5 font-sans"><div class="flex flex-col gap-0.5"><button type="button" @click="sp.domain ? setEntityFilter('domain', sp.domain) : (onlyVacuumPins = true, currentPage = 1)" class="text-xs font-mono tabular-nums font-medium text-slate-900 dark:text-slate-100 hover:underline text-left truncate max-w-[140px] cursor-pointer" x-text="sp.domain || 'Uploaded by user'"></button><div class="flex items-center gap-1.5"><button type="button" @click="setEntityFilter('creator', sp.creator_username)" class="text-[11px] text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 text-left truncate max-w-[120px] cursor-pointer" x-text="'@' + (sp.creator_username || 'anonymous')"></button><template x-if="sp.creator_username"><div class="inline-flex items-center gap-0.5"><button type="button" @click.stop="openCreatorVisualFeed(sp.creator_username)" aria-label="View creator visual feed" class="inline-flex items-center justify-center w-6 h-6 rounded-md text-slate-600 hover:text-slate-900 hover:bg-slate-100 dark:text-slate-300 dark:hover:text-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500" title="Creator Visual Feed"><i data-lucide="layout-grid" class="w-3 h-3" aria-hidden="true"></i></button><button type="button" @click.stop="sendCreatorToWatchlist(sp.creator_username, sp.creator_name || sp.creator_username)" aria-label="Add creator to watchlist" class="inline-flex items-center justify-center w-6 h-6 rounded-md text-slate-600 hover:text-slate-900 hover:bg-slate-100 dark:text-slate-300 dark:hover:text-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500" title="Add to Watchlist"><i data-lucide="bookmark-plus" class="w-3 h-3" aria-hidden="true"></i></button></div></template></div></div></td>`,
                  ageHtml: `<td class="p-3.5 font-mono tabular-nums"><span class="px-1.5 py-0.5 rounded text-[10px] bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700" x-text="formatUniversalAge(sp.pin_age_days)"></span></td>`,
                  savesHtml: `<td class="p-3.5 font-semibold font-mono tabular-nums text-slate-900 dark:text-slate-100" x-text="sp.save_count == null ? '—' : formatNumber(sp.save_count)"></td>`,
                  velocityHtml: `<td class="p-3.5 font-mono tabular-nums"><div class="flex flex-col gap-0.5"><span class="font-semibold" :class="getPinWindowGain(sp) === null ? 'text-slate-500 dark:text-slate-400' : (selectedTimeWindow !== 'all' && getPinWindowGain(sp) > 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-700 dark:text-slate-300')" x-text="formatPinWindowPrimary(sp)"></span><template x-if="(getPinWindowRepins(sp) || 0) > 0"><span class="text-[10px] text-emerald-700 dark:text-emerald-400" x-text="(selectedTimeWindow === 'all' ? '' : '+') + formatNumber(getPinWindowRepins(sp)) + ' repins'"></span></template></div></td>`,
                  actionsHtml: `<td class="p-3.5 text-right font-sans"><div class="flex items-center justify-end gap-1"><button type="button" @click="queueSelectedForRelatedPins([sp.pin_id])" aria-label="Queue pin for Related Pins extraction" class="inline-flex items-center justify-center w-7 h-7 rounded-lg bg-slate-50 hover:bg-slate-100 dark:bg-slate-950 dark:hover:bg-slate-800 text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-slate-100 border border-slate-200 dark:border-slate-800 transition-colors cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500" title="Extract Related Pins"><i data-lucide="git-branch" class="w-3.5 h-3.5" aria-hidden="true"></i></button><button type="button" @click="copyPinBlueprint(sp)" class="px-2 py-1 rounded-lg bg-slate-50 hover:bg-slate-100 dark:bg-slate-950 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 text-xs font-medium border border-slate-200 dark:border-slate-800 cursor-pointer" title="Copy Pin Blueprint">Blueprint</button><template x-if="sp.is_tracked_pin"><button type="button" @click="removeTrackedPin(sp.pin_id)" aria-label="Remove tracked pin" class="inline-flex items-center justify-center w-7 h-7 rounded-lg bg-slate-50 hover:bg-slate-100 dark:bg-slate-950 dark:hover:bg-slate-800 text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-slate-100 border border-slate-200 dark:border-slate-800 transition-colors cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500" title="Remove from Daily Tracking"><i data-lucide="x" class="w-3.5 h-3.5" aria-hidden="true"></i></button></template><a :href="'/pin/' + sp.pin_id + '?folder_id=' + encodeURIComponent(activeFolder?.id || activeFolderId || '')" aria-label="Open Pin Dossier" class="px-2 py-1 rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-medium">Open</a></div></td>`
                })}
              </template>

              <tr x-show="crossoverLoading">
                <td colspan="8" class="p-10 text-center text-slate-500 dark:text-slate-400 font-sans">
                  <div class="flex items-center justify-center gap-2">
                    <i data-lucide="loader-2" class="w-4 h-4 animate-spin text-slate-500 dark:text-slate-400"></i>
                    <span>Loading campaign snapshots and crossover matrix...</span>
                  </div>
                </td>
              </tr>

              <tr x-show="!crossoverLoading && !filteredPinsList().length">
                <td colspan="8" class="p-8 text-center text-slate-500 dark:text-slate-400 font-sans">
                  No pins match your current filter settings.
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <!-- Pagination Footer -->
        <div class="flex items-center justify-between p-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-xs font-mono tabular-nums" x-show="filteredPinsList().length > 0">
          <div class="flex items-center gap-2.5">
            <span class="text-slate-500 dark:text-slate-400 hidden sm:inline" x-text="'Showing ' + (filteredPinsList().length ? ((currentPage - 1) * pageSize + 1) : 0) + '–' + Math.min(currentPage * pageSize, filteredPinsList().length) + ' of ' + formatNumber(filteredPinsList().length)"></span>
            <select x-model.number="pageSize" @change="currentPage = 1" aria-label="Rows per page" class="py-0.5 px-1.5 rounded border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-[11px] text-slate-900 dark:text-slate-100 cursor-pointer">
              <option :value="10">10 / page</option>
              <option :value="25">25 / page</option>
              <option :value="50">50 / page</option>
              <option :value="100">100 / page</option>
            </select>
          </div>
          <div class="flex items-center gap-1.5 ml-auto sm:ml-0">
            <button type="button" :disabled="currentPage <= 1" @click="currentPage = Math.max(1, (parseInt(currentPage, 10) || 1) - 1)" class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 disabled:opacity-40 cursor-pointer hover:bg-slate-100 dark:hover:bg-slate-800">Prev</button>
            <span class="text-slate-600 dark:text-slate-400 px-1" x-text="currentPage + ' / ' + totalPages()"></span>
            <button type="button" :disabled="currentPage >= totalPages()" @click="currentPage = Math.min(totalPages(), (parseInt(currentPage, 10) || 1) + 1)" class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 disabled:opacity-40 cursor-pointer hover:bg-slate-100 dark:hover:bg-slate-800">Next</button>
          </div>
        </div>
      </div>`;
}
