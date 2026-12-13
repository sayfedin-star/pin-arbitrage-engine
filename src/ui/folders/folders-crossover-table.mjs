/**
 * Campaign Overview — Cluster Telemetry Rollup Bar & Server-Paginated Cluster Pins Table
 */
import { renderPinRowTemplate } from '../pin-row.mjs';

export function getFoldersCrossoverTableHtml() {
  return `      <!-- Active Drill-Down Filter Banner -->
      <div x-show="entityFilter.type" class="bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-3 flex items-center justify-between" x-cloak>
        <div class="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300">
          <i data-lucide="filter" class="w-3.5 h-3.5 text-slate-500 shrink-0" aria-hidden="true"></i>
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
              <i data-lucide="activity" class="w-4 h-4" aria-hidden="true"></i>
            </div>
            <div>
              <h3 class="text-xs font-bold text-slate-900 dark:text-slate-100 tracking-tight uppercase font-mono">Cluster Velocity Rollup</h3>
              <p class="text-[11px] text-slate-500 dark:text-slate-400">Multi-window save trajectory and reach gains across campaign keywords</p>
            </div>
          </div>

          <div class="flex items-center gap-1 p-1 rounded-xl bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800" role="group" aria-label="Velocity window">
            <template x-for="win in ['24h', '3d', 'all']" :key="win">
              <button type="button" @click="setTimeWindow(win)"
                      :aria-pressed="selectedTimeWindow === win ? 'true' : 'false'"
                      class="px-2.5 py-1 rounded-lg text-xs font-mono tabular-nums font-semibold transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400"
                      :class="selectedTimeWindow === win ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'"
                      x-text="win === 'all' ? 'All' : win"></button>
            </template>
          </div>
        </div>

        <div class="grid grid-cols-2 lg:grid-cols-4 gap-3 pt-1">
          <div class="p-3 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 flex flex-col gap-1">
            <span class="text-[10px] uppercase font-mono tabular-nums text-slate-500 dark:text-slate-400" x-text="selectedTimeWindow === 'all' ? 'Total Saves (All-Time)' : ('Saves Gain (' + selectedTimeWindow + ')')">Saves Gain</span>
            <span class="text-base font-bold font-mono tabular-nums" :class="windowDeltaCls(clusterWindowSavesGains)" x-text="clusterWindowSavesGains === null ? '—' : ((selectedTimeWindow === 'all' || clusterWindowSavesGains <= 0 ? '' : '+') + formatNumber(clusterWindowSavesGains))">—</span>
            <span class="text-[10px] text-slate-500 dark:text-slate-400" x-text="clusterWindowSavesGains === null ? ('No ' + selectedTimeWindow + ' history yet') : (selectedTimeWindow === 'all' ? 'Cumulative saves' : 'Gross saves delta')">Gross saves delta</span>
          </div>
          <div class="p-3 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 flex flex-col gap-1">
            <span class="text-[10px] uppercase font-mono tabular-nums text-slate-500 dark:text-slate-400" x-text="selectedTimeWindow === 'all' ? 'Total Repins (All-Time)' : ('Repins Gain (' + selectedTimeWindow + ')')">Repins Gain</span>
            <span class="text-base font-bold font-mono tabular-nums" :class="windowDeltaCls(clusterWindowRepinsGains)" x-text="clusterWindowRepinsGains === null ? '—' : ((selectedTimeWindow === 'all' || clusterWindowRepinsGains <= 0 ? '' : '+') + formatNumber(clusterWindowRepinsGains))">—</span>
            <span class="text-[10px] text-slate-500 dark:text-slate-400" x-text="clusterWindowRepinsGains === null ? ('No ' + selectedTimeWindow + ' history yet') : (selectedTimeWindow === 'all' ? 'Cumulative repins' : 'Gross repins delta')">Gross repins delta</span>
          </div>
          <div class="p-3 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 flex flex-col gap-1">
            <span class="text-[10px] uppercase font-mono tabular-nums text-slate-500 dark:text-slate-400">Avg Daily Velocity</span>
            <span class="text-base font-bold font-mono tabular-nums" :class="windowDeltaCls(clusterAvgVelocity, false)" x-text="clusterAvgVelocity === null ? '—' : ((Number(clusterAvgVelocity) > 0 ? '+' : '') + clusterAvgVelocity + '/d')">—</span>
            <span class="text-[10px] text-slate-500 dark:text-slate-400">Per-pin daily save rate</span>
          </div>
          <div class="p-3 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 flex flex-col gap-1">
            <span class="text-[10px] uppercase font-mono tabular-nums text-slate-500 dark:text-slate-400" x-text="selectedTimeWindow === 'all' ? 'Combined Reach (All-Time)' : ('Creator Reach (' + selectedTimeWindow + ')')">Creator Reach</span>
            <span class="text-base font-bold font-mono tabular-nums" :class="windowDeltaCls(clusterCompetitorAudienceGains)" x-text="clusterCompetitorAudienceGains === null ? '—' : ((selectedTimeWindow === 'all' || clusterCompetitorAudienceGains <= 0 ? '' : '+') + formatNumber(clusterCompetitorAudienceGains))">—</span>
            <span class="text-[10px] text-slate-500 dark:text-slate-400" x-text="clusterCompetitorAudienceGains === null ? 'Tracked on 24h &amp; 3d windows' : (formatNumber(selectedTimeWindow === '3d' ? (crossoverData?.summary?.competitor_audience_gains?.matched_3d_creators_count ?? crossoverData?.summary?.competitor_audience_gains?.matched_creators_count ?? 0) : (crossoverData?.summary?.competitor_audience_gains?.matched_creators_count ?? 0)) + ' matched creators')">Matched creators</span>
          </div>
        </div>
      </div>

      <!-- Taxonomy Pairs & Triplets Single-Source Callout -->
      <div class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl px-4 py-3 shadow-xs flex items-center justify-between flex-wrap gap-3">
        <div class="flex items-center gap-2.5 min-w-0">
          <div class="w-8 h-8 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700 flex items-center justify-center shrink-0">
            <i data-lucide="network" class="w-4 h-4" aria-hidden="true"></i>
          </div>
          <div class="min-w-0">
            <p class="text-xs font-semibold text-slate-900 dark:text-slate-100">Tag Pairs, Triplets &amp; Co-Occurrence Mining</p>
            <p class="text-[11px] text-slate-500 dark:text-slate-400">2-tag pairs, 3-tag triplets, and full visual taxonomy clusters live in Campaign Taxonomy Studio.</p>
          </div>
        </div>
        <a :href="'/campaigns/' + encodeURIComponent(activeFolder?.id || activeFolderId || '') + '/taxonomy?tab=pairs'"
           @click="openTaxonomyPairsTab($event)"
           class="px-3 py-1.5 rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold transition-colors inline-flex items-center gap-1.5 shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400">
          <span>Open Pairs &amp; Triplets</span>
          <i data-lucide="arrow-right" class="w-3.5 h-3.5" aria-hidden="true"></i>
        </a>
      </div>

      <!-- SECTION 1: Unified All Cluster Pins Table -->
      <div id="pins-table-section" class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl overflow-hidden shadow-xs flex flex-col">
        <div class="px-4 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between flex-wrap gap-2.5">
          <div class="flex items-center gap-2 min-w-0">
            <i data-lucide="layers" class="w-4 h-4 text-slate-500 shrink-0" aria-hidden="true"></i>
            <h3 class="text-sm font-semibold text-slate-900 dark:text-slate-100 tracking-tight truncate"
                x-text="scopeFilter === 'super_only' ? 'Multi-Keyword Super-Pins' : (scopeFilter === 'newborn_only' ? 'Newborn Radar Pins' : (scopeFilter === 'related_only' ? 'Related Pins' : (scopeFilter === 'active_only' ? 'Active Search Pins' : (scopeFilter === 'vault_only' ? 'Displaced Vault Pins' : (scopeFilter === 'tracked_only' ? 'Tracked-Only Campaign Pins' : (scopeFilter === 'all' ? 'All Campaign Pins' : 'Keyword: ' + decodeText(scopeFilter)))))))"></h3>
          </div>
          <div class="flex items-center gap-2 flex-wrap shrink-0">
            <button type="button" @click="togglePinGraphSeedsDrawer()" class="px-2.5 py-1 rounded-lg text-xs font-medium border transition cursor-pointer inline-flex items-center gap-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400" :class="pinGraphExpanded ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100' : 'bg-slate-50 dark:bg-slate-950 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800'" title="Manage Related Pins Graph Seeds for this Campaign">
              <i data-lucide="git-branch" class="w-3 h-3" aria-hidden="true"></i>
              <span x-text="'Pin Graph Seeds (' + formatNumber(getPinGraphSeedsBadgeCount()) + ')'"></span>
            </button>
            <span class="text-xs font-mono tabular-nums text-slate-700 dark:text-slate-300 font-semibold" x-text="formatNumber(totalFilteredPins()) + ' pins'"></span>
            <span class="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums" x-text="'Page ' + currentPage + ' / ' + totalPages()"></span>
          </div>
        </div>

        <!-- Collapsible Unified Hydrated Pin Graph Seeds Drawer -->
        <template x-if="pinGraphExpanded">
          <div class="px-4 py-3 bg-slate-50 dark:bg-slate-950 border-b border-slate-200 dark:border-slate-800 space-y-2.5">
            <div class="flex flex-col sm:flex-row sm:items-center gap-2">
              <input type="text" x-model="manualPinGraphSeedInput" @keydown.enter.prevent="queueManualPinGraphSeeds()" aria-label="Seed Pin IDs or URLs" placeholder="Paste Seed Pin ID(s) or URLs (comma-separated)..." class="flex-1 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-xs font-mono text-slate-900 dark:text-slate-100 focus:outline-none focus:border-slate-400">
              <button type="button" @click="queueManualPinGraphSeeds()" :disabled="queueingPinGraphSeeds" class="px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white inline-flex items-center gap-1 cursor-pointer disabled:opacity-50">
                <i data-lucide="plus" class="w-3.5 h-3.5" aria-hidden="true"></i>
                <span x-text="queueingPinGraphSeeds ? 'Queueing...' : 'Queue Seed(s)'"></span>
              </button>
            </div>
            <div x-show="pinGraphSeedsLoading" class="text-xs text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
              <i data-lucide="loader-2" class="w-3.5 h-3.5 animate-spin" aria-hidden="true"></i>
              <span>Loading unified Pin Graph Seeds...</span>
            </div>
            <div x-show="!pinGraphSeedsLoading && !(pinGraphSeeds || []).length" class="text-xs text-slate-500 dark:text-slate-400">No Related Pins seeds queued or crawled yet for this campaign.</div>
            <div x-show="!pinGraphSeedsLoading && (pinGraphSeeds || []).length > 0" class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-2 max-h-64 overflow-y-auto">
              <template x-for="seed in (pinGraphSeeds || [])" :key="seed.seed_pin_id">
                <div class="p-2.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex items-start justify-between gap-2.5">
                  <div class="flex items-start gap-2.5 min-w-0 flex-1">
                    <a :href="pinHref(seed.seed_pin_id)" :aria-label="'Open seed pin ' + seed.seed_pin_id" class="w-9 h-12 rounded-lg bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 overflow-hidden shrink-0 block">
                      <template x-if="safeImg(seed.image_url)">
                        <img :src="resolvePinImageUrl(seed.image_url, '236x')" alt="" class="w-full h-full object-cover" loading="lazy" onerror="window.handlePinImgError&&window.handlePinImgError(this)">
                      </template>
                      <template x-if="!safeImg(seed.image_url)">
                        <div class="w-full h-full flex items-center justify-center"><i data-lucide="image" class="w-3.5 h-3.5 text-slate-400" aria-hidden="true"></i></div>
                      </template>
                    </a>
                    <div class="min-w-0 flex-1 space-y-1">
                      <a :href="pinHref(seed.seed_pin_id)" class="text-xs font-semibold text-slate-900 dark:text-slate-100 hover:underline truncate block" x-text="decodeText(seed.title || ('Seed #' + seed.seed_pin_id))"></a>
                      <div class="flex items-center gap-1.5 flex-wrap text-[10px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                        <span class="px-1.5 py-0.25 rounded border font-semibold" :class="seed.is_manual === false ? 'bg-sky-50 dark:bg-sky-950/60 text-sky-700 dark:text-sky-400 border-sky-200 dark:border-sky-800' : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700'" x-text="seed.is_manual === false ? 'Auto' : 'Manual'"></span>
                        <span class="uppercase px-1.5 py-0.25 rounded border" :class="seed.status === 'crawled' ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-400 border-emerald-200 dark:border-emerald-800' : 'bg-slate-50 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700'" x-text="seed.status || 'queued'"></span>
                        <span class="truncate max-w-[110px]" x-text="isLinklessVacuumDomain(seed.domain) ? 'Linkless' : seed.domain"></span>
                      </div>
                      <div class="flex items-center gap-2 flex-wrap text-[10px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                        <span class="text-slate-800 dark:text-slate-200 font-semibold" x-text="seed.save_count == null ? '—' : (formatNumber(seed.save_count) + 's')"></span>
                        <span :class="campTaxVelCls(seed.daily_save_velocity)" class="px-1 py-0.25 rounded" x-text="formatVelocityPill(seed.daily_save_velocity)"></span>
                        <span x-text="seed.last_crawled_at ? ('Crawled ' + formatRelativeTime(seed.last_crawled_at)) : 'Queued'"></span>
                      </div>
                    </div>
                  </div>
                  <template x-if="seed.is_manual !== false && seed.can_remove !== false">
                    <button type="button" @click="removePinGraphSeed(seed.seed_pin_id)" aria-label="Remove manual seed pin" class="inline-flex items-center justify-center w-7 h-7 rounded-lg text-slate-600 hover:text-slate-900 hover:bg-slate-100 dark:text-slate-300 dark:hover:text-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500" title="Remove Manual Seed">
                      <i data-lucide="x" class="w-3.5 h-3.5" aria-hidden="true"></i>
                    </button>
                  </template>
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
              <button type="button" @click="setScopeFilter('all')" title="All tracked and ranked campaign pins" class="px-2.5 py-1 rounded-lg text-[11px] font-medium transition-colors cursor-pointer border" :class="campTaxPillCls(scopeFilter === 'all')">
                All (<span class="font-mono tabular-nums" x-text="scopePinCount('all')"></span>)
              </button>
              <button type="button" @click="setScopeFilter('active_only')" title="Live non-tombstoned pins currently ranking in campaign search" class="px-2.5 py-1 rounded-lg text-[11px] font-medium transition-colors cursor-pointer border" :class="campTaxPillCls(scopeFilter === 'active_only')">
                Active Search (<span class="font-mono tabular-nums" x-text="scopePinCount('active_only')"></span>)
              </button>
              <button type="button" @click="setScopeFilter('vault_only')" title="Displaced and confirmed removed (404/410) search pins" class="px-2.5 py-1 rounded-lg text-[11px] font-medium transition-colors cursor-pointer border" :class="campTaxPillCls(scopeFilter === 'vault_only')">
                Displaced Vault (<span class="font-mono tabular-nums" x-text="scopePinCount('vault_only')"></span>)
              </button>
              <button type="button" @click="setScopeFilter('tracked_only')" class="px-2.5 py-1 rounded-lg text-[11px] font-medium transition-colors cursor-pointer border" :class="campTaxPillCls(scopeFilter === 'tracked_only')">
                Tracked Only (<span class="font-mono tabular-nums" x-text="scopePinCount('tracked_only')"></span>)
              </button>
              <button type="button" @click="setScopeFilter('super_only')" class="px-2.5 py-1 rounded-lg text-[11px] font-medium transition-colors cursor-pointer border" :class="campTaxPillCls(scopeFilter === 'super_only')">
                Super-Pins (<span class="font-mono tabular-nums" x-text="scopePinCount('super_only')"></span>)
              </button>
              <button type="button" @click="scopeFilter = 'newborn_only'; setScopeFilter('newborn_only')" title="Active Newborn Radar pins discovered for this campaign" class="px-2.5 py-1 rounded-lg text-[11px] font-medium transition-colors cursor-pointer border" :class="campTaxPillCls(scopeFilter === 'newborn_only')">
                Newborn Radar (<span class="font-mono tabular-nums" x-text="scopePinCount('newborn_only')"></span>)
              </button>
              <button type="button" @click="scopeFilter = 'related_only'; setScopeFilter('related_only')" title="Related Pins tracked in this campaign" class="px-2.5 py-1 rounded-lg text-[11px] font-medium transition-colors cursor-pointer border" :class="campTaxPillCls(scopeFilter === 'related_only')">
                Related Pins (<span class="font-mono tabular-nums" x-text="scopePinCount('related_only')"></span>)
              </button>
              <template x-if="getCampaignKeywordOptions().length > 0">
                <select :value="isFixedScope(scopeFilter) ? 'all' : scopeFilter" @change="setScopeFilter($event.target.value)" aria-label="Filter by campaign keyword" class="bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-200 border border-slate-200 dark:border-slate-800 rounded-lg text-[11px] py-1 px-2 font-mono tabular-nums cursor-pointer">
                  <option value="all">Keyword: All</option>
                  <template x-for="item in getCampaignKeywordOptions()" :key="item.keyword">
                    <option :value="item.keyword" x-text="decodeText(item.keyword) + (item.pin_count != null ? (' (' + formatNumber(item.pin_count) + ')') : '')"></option>
                  </template>
                </select>
              </template>
            </div>
          </div>

          <div class="flex items-center justify-between flex-wrap gap-2.5 pt-2 border-t border-slate-200 dark:border-slate-800">
            <div class="flex items-center gap-1.5 flex-wrap">
              <span class="text-[11px] font-medium text-slate-500 dark:text-slate-400 mr-0.5">Signals:</span>
              <button type="button" @click="toggleSignalFilter('surging_24h')" :aria-pressed="onlySurging24h ? 'true' : 'false'" :class="campTaxPillCls(onlySurging24h)" class="px-2.5 py-1 text-xs font-medium rounded-lg border transition-colors flex items-center gap-1.5 cursor-pointer">
                <span>24h Surges</span>
                <span class="font-mono tabular-nums text-[10px] opacity-80" x-text="formatNumber(crossoverData?.summary?.surging_24h_count || 0)"></span>
              </button>
              <button type="button" @click="toggleSignalFilter('fresh')" :aria-pressed="onlyFreshRockets ? 'true' : 'false'" :class="campTaxPillCls(onlyFreshRockets)" class="px-2.5 py-1 text-xs font-medium rounded-lg border transition-colors flex items-center gap-1.5 cursor-pointer">
                <span>Fresh (&le;14d)</span>
                <span class="font-mono tabular-nums text-[10px] opacity-80" x-text="formatNumber(crossoverData?.summary?.rockets_count || 0)"></span>
              </button>
              <button type="button" @click="toggleSignalFilter('young_domains')" :aria-pressed="onlyBreakoutBabyDomains ? 'true' : 'false'" :class="campTaxPillCls(onlyBreakoutBabyDomains)" class="px-2.5 py-1 text-xs font-medium rounded-lg border transition-colors flex items-center gap-1.5 cursor-pointer">
                <span>Young Domains (&lt;2y)</span>
                <span class="font-mono tabular-nums text-[10px] opacity-80" x-text="formatNumber(crossoverData?.summary?.breakout_baby_domains_count || 0)"></span>
              </button>
              <button type="button" @click="toggleSignalFilter('linkless')" :aria-pressed="onlyVacuumPins ? 'true' : 'false'" :class="campTaxPillCls(onlyVacuumPins)" class="px-2.5 py-1 text-xs font-medium rounded-lg border transition-colors flex items-center gap-1.5 cursor-pointer">
                <span>Linkless</span>
                <span class="font-mono tabular-nums text-[10px] opacity-80" x-text="formatNumber(crossoverData?.summary?.vacuum_pins_count || 0)"></span>
              </button>
            </div>

            <div class="flex items-center gap-2.5 flex-wrap">
              <select x-model="sortBy" @change="setSortBy(sortBy)" aria-label="Sort pins" class="bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-200 border border-slate-200 dark:border-slate-800 rounded-lg text-xs py-1.5 px-2.5 font-mono tabular-nums cursor-pointer">
                <option value="velocity_desc">Sort: Daily Velocity</option>
                <option value="repins_24h_desc">Sort: 24h Repins / Window Gain</option>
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
                <input type="text" x-model.debounce.150ms="searchQuery" aria-label="Search campaign pins" placeholder="Filter pins, ID, URL, domain, tag..."
                       class="w-60 pl-8 pr-3 py-1.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg text-xs text-slate-900 dark:text-slate-100 placeholder-slate-400 font-sans focus:outline-none focus:border-slate-400">
                <i data-lucide="search" class="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2 pointer-events-none" aria-hidden="true"></i>
              </div>
            </div>
          </div>
        </div>

        <!-- Active Matrix Pattern Filter Bar -->
        <div x-show="activeMatrixFilter" x-cloak class="px-4 py-2.5 bg-slate-100 dark:bg-slate-950 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between flex-wrap gap-2 text-xs font-mono tabular-nums">
          <div class="flex items-center gap-2 flex-wrap">
            <span class="px-2 py-0.5 rounded bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 text-[10px] font-semibold uppercase" x-text="activeMatrixFilter?.badge || 'Visual Tag'"></span>
            <span class="font-semibold text-slate-900 dark:text-slate-100" x-text="activeMatrixFilter?.label || ''"></span>
            <span class="text-slate-500 dark:text-slate-400 text-[11px]" x-text="'(' + formatNumber(totalFilteredPins()) + ' matching)'"></span>
          </div>
          <button type="button" @click="clearMatrixFilter()" class="px-2.5 py-1 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 font-medium cursor-pointer">
            Clear Pattern
          </button>
        </div>

        <!-- Selection Action Bar -->
        <div x-show="selectedStudioPinIds.length > 0" x-cloak class="px-4 py-2.5 bg-slate-100 dark:bg-slate-950 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between flex-wrap gap-2 text-xs">
          <span class="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100" x-text="selectedStudioPinIds.length + ' pin(s) selected'"></span>
          <div class="flex items-center gap-2 flex-wrap">
            <button type="button" @click="queueSelectedForRelatedPins()" :disabled="queueingPinGraphSeeds" class="px-3 py-1 rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50">
              <i data-lucide="git-branch" class="w-3.5 h-3.5" aria-hidden="true"></i>
              <span x-text="queueingPinGraphSeeds ? 'Queuing...' : 'Extract Related Pins'"></span>
            </button>
            <button type="button" @click="dismissSelectedCampaignPins()" :disabled="dismissingSelectedPins" class="px-3 py-1 rounded-lg bg-white hover:bg-slate-50 dark:bg-slate-900 dark:hover:bg-slate-800 border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-200 font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50">
              <i data-lucide="trash-2" class="w-3.5 h-3.5" aria-hidden="true"></i>
              <span x-text="dismissingSelectedPins ? 'Dismissing...' : 'Dismiss Selected'"></span>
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
                <th class="p-3.5">Domain</th>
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
                  titleHtml: `<td class="p-3.5"><div class="flex items-center gap-3"><a :href="pinHref(sp.pin_id)" :aria-label="'Open Pin ' + sp.pin_id" class="w-10 h-14 rounded bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 overflow-hidden shrink-0 block"><template x-if="safeImg(sp.image_url)"><img :src="resolvePinImageUrl(sp.image_url, '236x')" alt="" class="w-full h-full object-cover" loading="lazy" onerror="window.handlePinImgError&&window.handlePinImgError(this)"></template><template x-if="!safeImg(sp.image_url)"><div class="w-full h-full flex items-center justify-center"><svg class="w-3.5 h-3.5 text-slate-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect width="18" height="18" x="3" y="3" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21"/></svg></div></template></a><div class="flex flex-col gap-1 max-w-xs font-sans"><a :href="pinHref(sp.pin_id)" class="font-semibold text-slate-900 dark:text-slate-100 hover:underline truncate block" x-text="decodeText(sp.title || ('Pin #' + sp.pin_id))"></a><div class="flex items-center gap-1.5 flex-wrap font-mono tabular-nums text-[9px] text-slate-500 dark:text-slate-400"><a :href="externalPinterestPinUrl(sp.pin_id)" target="_blank" rel="noopener noreferrer" class="hover:text-slate-900 dark:hover:text-slate-100 hover:underline" x-text="'#' + sp.pin_id" title="Open on Pinterest"></a><span class="px-1.5 py-0.25 rounded bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300" x-text="formatPinCreationMethod(sp)"></span><template x-if="sp.is_deleted"><span class="px-1.5 py-0.25 rounded bg-slate-200 dark:bg-slate-800 border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-200 font-semibold">Removed &middot; 404</span></template></div><div class="flex items-center gap-1 flex-wrap pt-0.5" x-show="getPinCleanTags(sp).length > 0"><button type="button" @click="applyMatrixFilter({ tag: getPinCleanTags(sp)[0] || '', raw_tag: getPinCleanTags(sp)[0] || '' }, 'anchors')" class="text-[9px] font-mono tabular-nums px-1.5 py-0.5 rounded bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 truncate max-w-[140px] cursor-pointer" x-text="decodeText(getPinCleanTags(sp)[0] || '')"></button><template x-if="getPinCleanTags(sp).length > 1"><button type="button" @click.stop="openPinTagsPopover(sp, $event, 'crossover')" aria-haspopup="dialog" :aria-expanded="pinTagsPopover.open && pinTagsPopover.pinId === String(sp.pin_id)" class="text-[9px] font-mono tabular-nums font-semibold px-1.5 py-0.5 rounded bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 cursor-pointer" :title="'Show ' + (getPinCleanTags(sp).length - 1) + ' more annotations'" x-text="'+' + (getPinCleanTags(sp).length - 1)"></button></template></div></div></div></td>`,
                  extraCellsAfterTitle: `<td class="p-3.5"><div class="flex flex-col gap-1.5"><div class="flex items-center gap-1.5 flex-wrap"><template x-if="sp.is_newborn_tracked"><span class="px-1.5 py-0.5 rounded text-[10px] font-mono border bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-400 border-emerald-200 dark:border-emerald-800" x-text="sp.newborn_seed_query ? ('Newborn · ' + decodeText(sp.newborn_seed_query)) : 'Newborn'"></span></template><template x-if="(sp.tracked_sources || []).includes('related')"><span class="px-1.5 py-0.5 rounded text-[10px] font-mono border bg-sky-50 dark:bg-sky-950/60 text-sky-700 dark:text-sky-400 border-sky-200 dark:border-sky-800">Related</span></template><template x-if="(sp.tracked_sources || []).includes('search') || (sp.tracked_sources || []).includes('manual')"><span class="px-1.5 py-0.5 rounded text-[10px] font-mono border bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700">Manual</span></template><template x-for="rk in (expandedPinRanks[sp.pin_id] ? getSortedPinRankings(sp) : getSortedPinRankings(sp).slice(0, 4))" :key="rk.keyword_id || rk.keyword"><span class="px-1.5 py-0.5 rounded text-[10px] font-mono tabular-nums border bg-slate-50 dark:bg-slate-950 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800 flex items-center gap-1"><span x-text="decodeText(rk.keyword)"></span><span x-show="rk.rank_position != null" class="font-semibold text-slate-900 dark:text-slate-100" x-text="'#' + rk.rank_position"></span><span x-show="rk.is_displaced" class="text-[9px] text-slate-500 dark:text-slate-400">(Vault)</span></span></template><template x-if="(sp.rankings || []).length > 4"><button type="button" @click="expandedPinRanks[sp.pin_id] = !expandedPinRanks[sp.pin_id]" class="px-1.5 py-0.5 rounded text-[10px] font-mono tabular-nums bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 cursor-pointer" x-text="expandedPinRanks[sp.pin_id] ? 'Less' : ('+' + ((sp.rankings || []).length - 4) + ' more')"></button></template></div><span class="text-[10px] text-slate-500 dark:text-slate-400" x-text="(sp.overlap_count > 0) ? (sp.overlap_count + ' keywords · ' + sp.overlap_percentage + '% coverage') : (sp.is_newborn_tracked ? 'Campaign Newborn' : (sp.is_tracked_pin ? 'Campaign Tracked' : '0 keywords'))"></span></div></td>`,
                  domainHtml: `<td class="p-3.5 font-sans"><button type="button" @click="!isLinklessVacuumDomain(sp.domain) ? setEntityFilter('domain', sp.domain) : toggleSignalFilter('linkless', true)" class="text-xs font-mono tabular-nums font-medium text-slate-900 dark:text-slate-100 hover:underline text-left truncate max-w-[150px] cursor-pointer" x-text="isLinklessVacuumDomain(sp.domain) ? 'Linkless' : sp.domain"></button></td>`,
                  ageHtml: `<td class="p-3.5 font-mono tabular-nums"><span class="px-1.5 py-0.5 rounded text-[10px] bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700" x-text="formatUniversalAge(sp.pin_age_days ?? sp.age_days ?? sp.created_at_pinterest)"></span></td>`,
                  savesHtml: `<td class="p-3.5 font-semibold font-mono tabular-nums text-slate-900 dark:text-slate-100" x-text="sp.save_count == null ? '—' : formatNumber(sp.save_count)"></td>`,
                  velocityHtml: `<td class="p-3.5 font-mono tabular-nums"><div class="flex flex-col gap-0.5"><span class="font-semibold" :class="windowDeltaCls(getPinWindowGain(sp))" x-text="formatPinWindowPrimary(sp)"></span><template x-if="(getPinWindowRepins(sp) || 0) > 0"><span class="text-[10px] text-emerald-700 dark:text-emerald-400" x-text="(selectedTimeWindow === 'all' ? '' : '+') + formatNumber(getPinWindowRepins(sp)) + ' repins'"></span></template></div></td>`,
                  actionsHtml: `<td class="p-3.5 text-right font-sans"><div class="flex items-center justify-end gap-1"><button type="button" @click="queueSelectedForRelatedPins([sp.pin_id])" aria-label="Queue pin for Related Pins extraction" class="inline-flex items-center justify-center w-7 h-7 rounded-lg bg-slate-50 hover:bg-slate-100 dark:bg-slate-950 dark:hover:bg-slate-800 text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-slate-100 border border-slate-200 dark:border-slate-800 transition-colors cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500" title="Extract Related Pins"><i data-lucide="git-branch" class="w-3.5 h-3.5" aria-hidden="true"></i></button><template x-if="canRemoveCampaignPin(sp)"><button type="button" @click="removeTrackedPin(sp.pin_id)" aria-label="Remove and dismiss pin from campaign" class="inline-flex items-center justify-center w-7 h-7 rounded-lg bg-slate-50 hover:bg-slate-100 dark:bg-slate-950 dark:hover:bg-slate-800 text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-slate-100 border border-slate-200 dark:border-slate-800 transition-colors cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500" title="Remove / Dismiss Pin"><i data-lucide="x" class="w-3.5 h-3.5" aria-hidden="true"></i></button></template></div></td>`
                })}
              </template>

              <tr x-show="crossoverLoading">
                <td colspan="8" class="p-10 text-center text-slate-500 dark:text-slate-400 font-sans">
                  <div class="flex items-center justify-center gap-2">
                    <i data-lucide="loader-2" class="w-4 h-4 animate-spin text-slate-500 dark:text-slate-400" aria-hidden="true"></i>
                    <span>Loading campaign snapshots and crossover matrix...</span>
                  </div>
                </td>
              </tr>

              <tr x-show="!crossoverLoading && !paginatedPins().length">
                <td colspan="8" class="p-8 text-center text-slate-500 dark:text-slate-400 font-sans">
                  No pins match your current filter settings.
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <!-- Pagination Footer -->
        <div class="flex items-center justify-between p-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-xs font-mono tabular-nums" x-show="totalFilteredPins() > 0">
          <div class="flex items-center gap-2.5">
            <span class="text-slate-500 dark:text-slate-400 hidden sm:inline" x-text="'Showing ' + (totalFilteredPins() ? ((currentPage - 1) * pageSize + 1) : 0) + '–' + Math.min(currentPage * pageSize, totalFilteredPins()) + ' of ' + formatNumber(totalFilteredPins())"></span>
            <select x-model.number="pageSize" @change="setPageSize(pageSize)" aria-label="Rows per page" class="py-0.5 px-1.5 rounded border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-[11px] text-slate-900 dark:text-slate-100 cursor-pointer">
              <option :value="10">10 / page</option>
              <option :value="25">25 / page</option>
              <option :value="50">50 / page</option>
              <option :value="100">100 / page</option>
            </select>
          </div>
          <div class="flex items-center gap-1.5 ml-auto sm:ml-0">
            <button type="button" :disabled="currentPage <= 1 || crossoverLoading" @click="goToPage((parseInt(currentPage, 10) || 1) - 1)" class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 disabled:opacity-40 cursor-pointer hover:bg-slate-100 dark:hover:bg-slate-800">Prev</button>
            <span class="text-slate-600 dark:text-slate-400 px-1" x-text="currentPage + ' / ' + totalPages()"></span>
            <button type="button" :disabled="currentPage >= totalPages() || crossoverLoading" @click="goToPage((parseInt(currentPage, 10) || 1) + 1)" class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 disabled:opacity-40 cursor-pointer hover:bg-slate-100 dark:hover:bg-slate-800">Next</button>
          </div>
        </div>

        <template x-if="pinTagsPopover.open && pinTagsPopover.mode === 'crossover' && pinTagsPopover.tags.length > 0">
          <div @click.outside="closePinTagsPopover()" @keydown.escape.window="closePinTagsPopover()" role="dialog" aria-label="Additional visual annotations" class="fixed z-50 w-64 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-2xl p-3 space-y-2" :style="{ left: pinTagsPopover.x + 'px', top: pinTagsPopover.y + 'px' }">
            <div class="flex items-center justify-between gap-2 pb-1.5 border-b border-slate-200 dark:border-slate-800">
              <span class="text-[10px] font-mono uppercase tracking-wider font-semibold text-slate-600 dark:text-slate-400" x-text="pinTagsPopover.tags.length + ' more annotations'"></span>
              <button type="button" @click="closePinTagsPopover()" aria-label="Close annotations popover" class="inline-flex items-center justify-center w-6 h-6 rounded-lg text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer">&times;</button>
            </div>
            <div class="flex flex-wrap gap-1 max-h-36 overflow-y-auto">
              <template x-for="ptag in pinTagsPopover.tags" :key="ptag">
                <button type="button" @click="applyMatrixFilter({ tag: ptag, raw_tag: ptag }, 'anchors'); closePinTagsPopover()" class="px-2 py-0.5 rounded-md text-[10px] font-mono bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 cursor-pointer" x-text="decodeText(ptag)"></button>
              </template>
            </div>
          </div>
        </template>
      </div>`;
}
