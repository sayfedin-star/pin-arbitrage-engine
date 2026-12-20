/**
 * Campaign Overview — Cluster Telemetry Rollup Bar & Server-Paginated Cluster Pins Table
 */
import { renderPinRowTemplate } from '../pin-row.mjs';
import { renderSvgIcon } from '../shared/svg-icons.mjs';
import { renderStudioTh } from '../shared/ssr-primitives.mjs';
import { renderIcon } from '../shared/pae-icon.mjs';

const SCOPE_PILL = 'px-2.5 py-1 rounded-lg text-[11px] font-medium transition-colors cursor-pointer border';
const SIGNAL_PILL = 'px-2.5 py-1 text-xs font-medium rounded-lg border transition-colors flex items-center gap-1.5 cursor-pointer';

function renderScopeBtn(key, label, title = '', setBefore = false) {
  const click = setBefore ? `scopeFilter = '${key}'; setScopeFilter('${key}')` : `setScopeFilter('${key}')`;
  return `<button type="button" @click="${click}"${title ? ` title="${title}"` : ''} class="${SCOPE_PILL}" :class="campTaxPillCls(scopeFilter === '${key}')">${label} (<span class="pae-num" x-text="scopePinCount('${key}')"></span>)</button>`;
}

function renderSignalBtn(key, label, stateExpr, countExpr) {
  return `<button type="button" @click="toggleSignalFilter('${key}')" :aria-pressed="${stateExpr} ? 'true' : 'false'" :class="campTaxPillCls(${stateExpr})" class="${SIGNAL_PILL}"><span>${label}</span><span class="pae-num text-[10px] opacity-80" x-text="formatNumber(${countExpr})"></span></button>`;
}

export function getFoldersCrossoverTableHtml() {
  const imgFallback = renderSvgIcon('image', { className: 'w-3.5 h-3.5 text-slate-400' });
  const rowIconBtn = 'pae-icon-btn w-7 h-7 rounded-lg bg-slate-50 dark:bg-slate-950 shrink-0';

  return `      <!-- Active Drill-Down Filter Banner -->
      <div x-show="entityFilter.type" class="bg-slate-100 dark:bg-slate-900 border pae-border rounded-xl p-3 flex items-center justify-between" x-cloak>
        <div class="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300">
          ${renderIcon('filter', 'w-3.5 h-3.5 text-slate-500 shrink-0')}
          <span class="font-semibold">Drill-Down Filter:</span>
          <span class="pae-num uppercase text-[10px] px-1.5 py-0.5 rounded bg-white dark:bg-slate-800 border pae-border text-slate-700 dark:text-slate-300" x-text="entityFilter.type"></span>
          <span class="pae-num font-semibold pae-text" x-text="entityFilter.value"></span>
        </div>
        <button type="button" @click="clearEntityFilter()" class="pae-btn px-2.5 py-1 rounded-lg">Clear Filter</button>
      </div>

      <!-- Cluster Performance & Velocity Rollup Bar -->
      <div class="cluster-performance-rollup pae-card p-4 flex flex-col gap-3">
        <div class="flex items-center justify-between flex-wrap gap-3">
          <div class="flex items-center gap-2.5">
            <div class="w-8 h-8 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border pae-border flex items-center justify-center">
              ${renderIcon('activity', 'w-4 h-4')}
            </div>
            <div>
              <h3 class="text-xs font-bold pae-text tracking-tight uppercase font-mono">Cluster Velocity Rollup</h3>
              <p class="text-[11px] pae-muted">Multi-window save trajectory and reach gains across campaign keywords</p>
            </div>
          </div>

          <div class="flex items-center gap-1 p-1 rounded-xl bg-slate-100 dark:bg-slate-950 border pae-border" role="group" aria-label="Velocity window">
            <template x-for="win in ['24h', '3d', 'all']" :key="win">
              <button type="button" @click="setTimeWindow(win)" :aria-pressed="selectedTimeWindow === win ? 'true' : 'false'"
                      class="px-2.5 py-1 rounded-lg text-xs pae-num font-semibold transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400"
                      :class="selectedTimeWindow === win ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'"
                      x-text="win === 'all' ? 'All' : win"></button>
            </template>
          </div>
        </div>

        <div class="grid grid-cols-2 lg:grid-cols-4 gap-3 pt-1">
          <div class="p-3 pae-panel flex flex-col gap-1">
            <span class="text-[10px] uppercase pae-num pae-muted" x-text="selectedTimeWindow === 'all' ? 'Total Saves (All-Time)' : ('Saves Gain (' + selectedTimeWindow + ')')">Saves Gain</span>
            <span class="text-base font-bold pae-num" :class="windowDeltaCls(clusterWindowSavesGains)" x-text="clusterWindowSavesGains === null ? '—' : ((selectedTimeWindow === 'all' || clusterWindowSavesGains <= 0 ? '' : '+') + formatNumber(clusterWindowSavesGains))">—</span>
            <span class="text-[10px] pae-muted" x-text="clusterWindowSavesGains === null ? ('No ' + selectedTimeWindow + ' history yet') : (selectedTimeWindow === 'all' ? 'Cumulative saves' : 'Gross saves delta')">Gross saves delta</span>
          </div>
          <div class="p-3 pae-panel flex flex-col gap-1">
            <span class="text-[10px] uppercase pae-num pae-muted" x-text="selectedTimeWindow === 'all' ? 'Total Repins (All-Time)' : ('Repins Gain (' + selectedTimeWindow + ')')">Repins Gain</span>
            <span class="text-base font-bold pae-num" :class="windowDeltaCls(clusterWindowRepinsGains)" x-text="clusterWindowRepinsGains === null ? '—' : ((selectedTimeWindow === 'all' || clusterWindowRepinsGains <= 0 ? '' : '+') + formatNumber(clusterWindowRepinsGains))">—</span>
            <span class="text-[10px] pae-muted" x-text="clusterWindowRepinsGains === null ? ('No ' + selectedTimeWindow + ' history yet') : (selectedTimeWindow === 'all' ? 'Cumulative repins' : 'Gross repins delta')">Gross repins delta</span>
          </div>
          <div class="p-3 pae-panel flex flex-col gap-1">
            <span class="text-[10px] uppercase pae-num pae-muted">Avg Daily Velocity</span>
            <span class="text-base font-bold pae-num" :class="windowDeltaCls(clusterAvgVelocity, false)" x-text="clusterAvgVelocity === null ? '—' : ((Number(clusterAvgVelocity) > 0 ? '+' : '') + clusterAvgVelocity + '/d')">—</span>
            <span class="text-[10px] pae-muted">Per-pin daily save rate</span>
          </div>
          <div class="p-3 pae-panel flex flex-col gap-1">
            <span class="text-[10px] uppercase pae-num pae-muted" x-text="selectedTimeWindow === 'all' ? 'Combined Reach (All-Time)' : ('Creator Reach (' + selectedTimeWindow + ')')">Creator Reach</span>
            <span class="text-base font-bold pae-num" :class="windowDeltaCls(clusterCompetitorAudienceGains)" x-text="clusterCompetitorAudienceGains === null ? '—' : ((selectedTimeWindow === 'all' || clusterCompetitorAudienceGains <= 0 ? '' : '+') + formatNumber(clusterCompetitorAudienceGains))">—</span>
            <span class="text-[10px] pae-muted" x-text="clusterCompetitorAudienceGains === null ? 'Tracked on 24h &amp; 3d windows' : (formatNumber(selectedTimeWindow === '3d' ? (crossoverData?.summary?.competitor_audience_gains?.matched_3d_creators_count ?? crossoverData?.summary?.competitor_audience_gains?.matched_creators_count ?? 0) : (crossoverData?.summary?.competitor_audience_gains?.matched_creators_count ?? 0)) + ' matched creators')">Matched creators</span>
          </div>
        </div>
      </div>

      <!-- SECTION 1: Unified All Cluster Pins Table -->
      <div id="pins-table-section" class="pae-card overflow-hidden flex flex-col">
        <div class="px-4 py-3.5 border-b pae-border flex items-center justify-between flex-wrap gap-2.5">
          <div class="flex items-center gap-2 min-w-0">
            ${renderIcon('layers', 'w-4 h-4 text-slate-500 shrink-0')}
            <h3 class="text-sm font-semibold pae-text tracking-tight truncate"
                x-text="scopeFilter === 'super_only' ? 'Multi-Keyword Super-Pins' : (scopeFilter === 'newborn_only' ? 'Newborn Radar Pins' : (scopeFilter === 'related_only' ? 'Related Pins' : (scopeFilter === 'active_only' ? 'Active Search Pins' : (scopeFilter === 'vault_only' ? 'Displaced Vault Pins' : (scopeFilter === 'tracked_only' ? 'Tracked-Only Campaign Pins' : (scopeFilter === 'all' ? 'All Campaign Pins' : 'Keyword: ' + decodeText(scopeFilter)))))))"></h3>
          </div>
          <div class="flex items-center gap-2 flex-wrap shrink-0">
            <button type="button" @click="togglePinGraphSeedsDrawer()" class="px-2.5 py-1 rounded-lg text-xs font-medium border transition cursor-pointer inline-flex items-center gap-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400" :class="pinGraphExpanded ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100' : 'bg-slate-50 dark:bg-slate-950 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800'" title="Manage Related Pins Graph Seeds for this Campaign">
              ${renderIcon('git-branch', 'w-3 h-3')}
              <span x-text="'Pin Graph Seeds (' + formatNumber(getPinGraphSeedsBadgeCount()) + ')'"></span>
            </button>
            <span class="text-xs pae-num text-slate-700 dark:text-slate-300 font-semibold" x-text="formatNumber(totalFilteredPins()) + ' pins'"></span>
            <span class="text-xs pae-muted pae-num" x-text="'Page ' + currentPage + ' / ' + totalPages()"></span>
          </div>
        </div>

        <!-- Collapsible Unified Hydrated Pin Graph Seeds Drawer -->
        <template x-if="pinGraphExpanded">
          <div class="px-4 py-3 bg-slate-50 dark:bg-slate-950 border-b pae-border space-y-2.5">
            <div class="flex flex-col sm:flex-row sm:items-center gap-2">
              <input type="text" x-model="manualPinGraphSeedInput" @keydown.enter.prevent="queueManualPinGraphSeeds()" aria-label="Seed Pin IDs or URLs" placeholder="Paste Seed Pin ID(s) or URLs (comma-separated)..." class="pae-input flex-1 px-3 py-1.5 rounded-lg font-mono">
              <button type="button" @click="queueManualPinGraphSeeds()" :disabled="queueingPinGraphSeeds" class="pae-btn-pri px-3 py-1.5 rounded-lg gap-1 disabled:opacity-50">
                ${renderIcon('plus', 'w-3.5 h-3.5')}
                <span x-text="queueingPinGraphSeeds ? 'Queueing...' : 'Queue Seed(s)'"></span>
              </button>
            </div>
            <div x-show="pinGraphSeedsLoading" class="text-xs pae-muted flex items-center gap-1.5">
              ${renderIcon('loader-2', 'w-3.5 h-3.5 animate-spin')}
              <span>Loading unified Pin Graph Seeds...</span>
            </div>
            <div x-show="!pinGraphSeedsLoading && !(pinGraphSeeds || []).length" class="text-xs pae-muted">No Related Pins seeds queued or crawled yet for this campaign.</div>
            <div x-show="!pinGraphSeedsLoading && (pinGraphSeeds || []).length > 0" class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-2 max-h-64 overflow-y-auto">
              <template x-for="seed in (pinGraphSeeds || [])" :key="seed.seed_pin_id">
                <div class="p-2.5 rounded-xl border pae-border bg-white dark:bg-slate-900 flex items-start justify-between gap-2.5">
                  <div class="flex items-start gap-2.5 min-w-0 flex-1">
                    <a :href="pinHref(seed.seed_pin_id)" :aria-label="'Open seed pin ' + seed.seed_pin_id" class="w-9 h-12 rounded-lg bg-slate-100 dark:bg-slate-800 border pae-border overflow-hidden shrink-0 block">
                      <template x-if="safeImg(seed.image_url)">
                        <img :src="resolvePinImageUrl(seed.image_url, '236x')" alt="" class="w-full h-full object-cover" loading="lazy" onerror="window.handlePinImgError&&window.handlePinImgError(this)">
                      </template>
                      <template x-if="!safeImg(seed.image_url)">
                        <div class="w-full h-full flex items-center justify-center">${renderIcon('image', 'w-3.5 h-3.5 text-slate-400')}</div>
                      </template>
                    </a>
                    <div class="min-w-0 flex-1 space-y-1">
                      <a :href="pinHref(seed.seed_pin_id)" class="text-xs font-semibold pae-text hover:underline truncate block" x-text="decodeText(seed.title || ('Seed #' + seed.seed_pin_id))"></a>
                      <div class="flex items-center gap-1.5 flex-wrap text-[10px] pae-num pae-muted">
                        <span class="px-1.5 py-0.25 rounded border font-semibold" :class="seed.is_manual === false ? 'bg-sky-50 dark:bg-sky-950/60 text-sky-700 dark:text-sky-400 border-sky-200 dark:border-sky-800' : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700'" x-text="seed.is_manual === false ? 'Auto' : 'Manual'"></span>
                        <span class="uppercase px-1.5 py-0.25 rounded border" :class="seed.status === 'crawled' ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-400 border-emerald-200 dark:border-emerald-800' : 'bg-slate-50 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700'" x-text="seed.status || 'queued'"></span>
                        <template x-if="isLinklessVacuumDomain(seed.domain) || !seed.domain">
                          <span class="truncate max-w-[110px]">Uploaded by user</span>
                        </template>
                        <template x-if="!isLinklessVacuumDomain(seed.domain) && seed.domain">
                          <a :href="domainHref(seed)" class="truncate max-w-[110px] hover:underline" x-text="seed.domain"></a>
                        </template>
                      </div>
                      <div class="flex items-center gap-2 flex-wrap text-[10px] pae-num pae-muted">
                        <span class="text-slate-800 dark:text-slate-200 font-semibold" x-text="seed.save_count == null ? '—' : (formatNumber(seed.save_count) + 's')"></span>
                        <span :class="campTaxVelCls(seed.daily_save_velocity)" class="px-1 py-0.25 rounded" x-text="formatVelocityPill(seed.daily_save_velocity)"></span>
                        <span x-text="seed.last_crawled_at ? ('Crawled ' + formatRelativeTime(seed.last_crawled_at)) : 'Queued'"></span>
                      </div>
                    </div>
                  </div>
                  <template x-if="seed.is_manual !== false && seed.can_remove !== false">
                    <button type="button" @click="removePinGraphSeed(seed.seed_pin_id)" aria-label="Remove manual seed pin" class="pae-icon-btn w-7 h-7 rounded-lg border-transparent bg-transparent shrink-0" title="Remove Manual Seed">
                      ${renderIcon('x', 'w-3.5 h-3.5')}
                    </button>
                  </template>
                </div>
              </template>
            </div>
          </div>
        </template>

        <!-- Integrated Calm Slate Toolbar -->
        <div class="p-3.5 bg-slate-50 dark:bg-slate-950 border-b pae-border flex flex-col gap-2.5">
          <div class="flex items-center justify-between flex-wrap gap-2">
            <div class="flex items-center gap-1.5 flex-wrap">
              <span class="text-[11px] font-medium pae-muted mr-0.5">Scope:</span>
              ${renderScopeBtn('all', 'All', 'All tracked and ranked campaign pins')}
              ${renderScopeBtn('active_only', 'Active Search', 'Live non-tombstoned pins currently ranking in campaign search')}
              ${renderScopeBtn('vault_only', 'Displaced Vault', 'Displaced and confirmed removed (404/410) search pins')}
              ${renderScopeBtn('tracked_only', 'Tracked Only')}
              ${renderScopeBtn('super_only', 'Super-Pins')}
              ${renderScopeBtn('newborn_only', 'Newborn Radar', 'Active Newborn Radar pins discovered for this campaign', true)}
              ${renderScopeBtn('related_only', 'Related Pins', 'Related Pins tracked in this campaign', true)}
              <template x-if="hasCampaignKeywordFilter()">
                <select :value="isFixedScope(scopeFilter) ? 'all' : scopeFilter" @focus="ensureCampaignKeywordOptionsLoaded()" @mousedown="ensureCampaignKeywordOptionsLoaded()" @change="setScopeFilter($event.target.value)" aria-label="Filter by campaign keyword" class="pae-input rounded-lg text-[11px] py-1 px-2 pae-num cursor-pointer">
                  <option value="all" x-text="pruneKeywordsLoading && getCampaignKeywordOptions().length === 0 ? 'Loading keywords...' : 'Keyword: All'"></option>
                  <template x-for="item in getCampaignKeywordOptions()" :key="item.keyword">
                    <option :value="item.keyword" x-text="decodeText(item.keyword) + (item.pin_count != null ? (' (' + formatNumber(item.pin_count) + ')') : '')"></option>
                  </template>
                </select>
              </template>
            </div>
          </div>

          <div class="flex items-center justify-between flex-wrap gap-2.5 pt-2 border-t pae-border">
            <div class="flex items-center gap-1.5 flex-wrap">
              <span class="text-[11px] font-medium pae-muted mr-0.5">Signals:</span>
              ${renderSignalBtn('surging_24h', '24h Surges', 'onlySurging24h', 'crossoverData?.summary?.surging_24h_count || 0')}
              ${renderSignalBtn('fresh', 'Fresh (&le;14d)', 'onlyFreshRockets', 'crossoverData?.summary?.rockets_count || 0')}
              ${renderSignalBtn('young_domains', 'Young Domains (&lt;2y)', 'onlyBreakoutBabyDomains', 'crossoverData?.summary?.breakout_baby_domains_count || 0')}
              ${renderSignalBtn('linkless', 'Linkless', 'onlyVacuumPins', 'crossoverData?.summary?.vacuum_pins_count || 0')}
            </div>

            <div class="flex items-center gap-2.5 flex-wrap">
              <select x-model="sortBy" @change="setSortBy(sortBy)" aria-label="Sort pins" class="pae-input rounded-lg py-1.5 px-2.5 pae-num cursor-pointer">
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
                <input type="text" x-model.debounce.150ms="searchQuery" aria-label="Search campaign pins" placeholder="Filter pins, ID, URL, domain, tag..." class="pae-input w-60 pl-8 pr-3 py-1.5 rounded-lg font-sans">
                ${renderIcon('search', 'w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2 pointer-events-none')}
              </div>
            </div>
          </div>
        </div>

        <!-- Active Matrix Pattern Filter Bar -->
        <div x-show="activeMatrixFilter" x-cloak class="px-4 py-2.5 bg-slate-100 dark:bg-slate-950 border-b pae-border flex items-center justify-between flex-wrap gap-2 text-xs pae-num">
          <div class="flex items-center gap-2 flex-wrap">
            <span class="px-2 py-0.5 rounded bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 text-[10px] font-semibold uppercase" x-text="activeMatrixFilter?.badge || 'Visual Tag'"></span>
            <span class="font-semibold pae-text" x-text="activeMatrixFilter?.label || ''"></span>
            <span class="pae-muted text-[11px]" x-text="'(' + formatNumber(totalFilteredPins()) + ' matching)'"></span>
          </div>
          <button type="button" @click="clearMatrixFilter()" class="pae-btn px-2.5 py-1 rounded-lg">Clear Pattern</button>
        </div>

        <!-- Selection Action Bar -->
        <div x-show="selectedStudioPinIds.length > 0" x-cloak class="px-4 py-2.5 bg-slate-100 dark:bg-slate-950 border-b pae-border flex items-center justify-between flex-wrap gap-2 text-xs">
          <span class="pae-num font-semibold pae-text" x-text="selectedStudioPinIds.length + ' pin(s) selected'"></span>
          <div class="flex items-center gap-2 flex-wrap">
            <button type="button" @click="queueSelectedForRelatedPins()" :disabled="queueingPinGraphSeeds" class="pae-btn-pri px-3 py-1 rounded-lg disabled:opacity-50">
              ${renderIcon('git-branch', 'w-3.5 h-3.5')}
              <span x-text="queueingPinGraphSeeds ? 'Queuing...' : 'Extract Related Pins'"></span>
            </button>
            <button type="button" @click="dismissSelectedCampaignPins()" :disabled="dismissingSelectedPins" class="pae-btn px-3 py-1 rounded-lg font-semibold disabled:opacity-50">
              ${renderIcon('trash-2', 'w-3.5 h-3.5')}
              <span x-text="dismissingSelectedPins ? 'Dismissing...' : 'Dismiss Selected'"></span>
            </button>
            <button type="button" @click="clearStudioPinSelection()" class="pae-btn px-2.5 py-1 rounded-lg">Clear</button>
          </div>
        </div>

        <div class="overflow-x-auto">
          <table class="w-full text-left text-xs pae-num">
            <thead class="bg-slate-50 dark:bg-slate-950 border-b pae-border">
              <tr>
                ${renderStudioTh({ label: '#', align: 'center', className: 'p-3.5 w-16' })}
                ${renderStudioTh({ label: 'Pin &amp; Visual Tags', className: 'p-3.5' })}
                ${renderStudioTh({ label: 'Overlap &amp; Ranks', className: 'p-3.5' })}
                ${renderStudioTh({ label: 'Domain', className: 'p-3.5' })}
                ${renderStudioTh({ label: 'Age', className: 'p-3.5 cursor-pointer hover:text-slate-900 dark:hover:text-slate-100', extraAttrs: '@click="toggleSort(\'pin_age\')"' })}
                ${renderStudioTh({ label: 'Saves', className: 'p-3.5 cursor-pointer hover:text-slate-900 dark:hover:text-slate-100', extraAttrs: '@click="toggleSort(\'saves\')"' })}
                ${renderStudioTh({ label: 'Velocity', className: 'p-3.5 cursor-pointer hover:text-slate-900 dark:hover:text-slate-100', extraAttrs: '@click="toggleSort(\'velocity\')" x-text="getSelectedWindowLabel()"' })}
                ${renderStudioTh({ label: 'Actions', align: 'right', className: 'p-3.5' })}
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
                  rankHtml: `<td class="p-3.5 text-center pae-num pae-muted text-[11px]"><div class="inline-flex items-center justify-center gap-1.5"><input type="checkbox" :checked="selectedStudioPinIds.includes(String(sp.pin_id))" @change="toggleSelectStudioPin(sp.pin_id)" :aria-label="'Select pin ' + sp.pin_id" class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-400 cursor-pointer" /><span x-text="(currentPage - 1) * pageSize + idx + 1"></span></div></td>`,
                  titleHtml: `<td class="p-3.5"><div class="flex items-center gap-3"><a :href="pinHref(sp)" :aria-label="'Open Pin ' + sp.pin_id" class="w-10 h-14 rounded bg-slate-100 dark:bg-slate-800 border pae-border overflow-hidden shrink-0 block"><template x-if="safeImg(sp.image_url)"><img :src="resolvePinImageUrl(sp.image_url, '236x')" alt="" class="w-full h-full object-cover" loading="lazy" onerror="window.handlePinImgError&&window.handlePinImgError(this)"></template><template x-if="!safeImg(sp.image_url)"><div class="w-full h-full flex items-center justify-center">${imgFallback}</div></template></a><div class="flex flex-col gap-1 max-w-xs font-sans"><a :href="pinHref(sp)" class="font-semibold pae-text hover:underline truncate block" x-text="decodeText(sp.title || ('Pin #' + sp.pin_id))"></a><div class="flex items-center gap-1.5 flex-wrap pae-num text-[9px] pae-muted"><a :href="pinHref(sp.pin_id, { mode: 'badge' })" target="_blank" rel="noopener noreferrer" class="hover:text-slate-900 dark:hover:text-slate-100 hover:underline" x-text="'#' + sp.pin_id" title="Open on Pinterest"></a><span class="pae-badge py-0.25 text-[9px]" x-text="formatPinCreationMethod(sp)"></span><template x-if="sp.creator_username && !isLinklessVacuumDomain(sp.creator_username)"><a :href="creatorHref(sp)" :target="isExternalHref(creatorHref(sp)) ? '_blank' : null" :rel="isExternalHref(creatorHref(sp)) ? 'noopener noreferrer' : null" :title="isExternalHref(creatorHref(sp)) ? 'Open creator on Pinterest' : 'Open Creator Studio'" class="hover:text-slate-900 dark:hover:text-slate-100 hover:underline truncate max-w-[120px]" x-text="'@' + cleanHandle(sp.creator_username)"></a></template><template x-if="sp.is_deleted"><span class="px-1.5 py-0.25 rounded bg-slate-200 dark:bg-slate-800 border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-200 font-semibold">Removed &middot; 404</span></template></div><div class="flex items-center gap-1 flex-wrap pt-0.5" x-show="getPinCleanTags(sp).length > 0"><button type="button" @click="applyMatrixFilter({ tag: getPinCleanTags(sp)[0] || '', raw_tag: getPinCleanTags(sp)[0] || '' }, 'anchors')" class="pae-badge text-[9px] pae-num hover:bg-slate-200 dark:hover:bg-slate-700 truncate max-w-[140px] cursor-pointer" x-text="decodeText(getPinCleanTags(sp)[0] || '')"></button><template x-if="getPinCleanTags(sp).length > 1"><button type="button" @click.stop="openPinTagsPopover(sp, $event, 'crossover')" aria-haspopup="dialog" :aria-expanded="pinTagsPopover.open && pinTagsPopover.pinId === String(sp.pin_id)" class="pae-badge text-[9px] pae-num font-semibold hover:bg-slate-200 dark:hover:bg-slate-700 cursor-pointer" :title="'Show ' + (getPinCleanTags(sp).length - 1) + ' more annotations'" x-text="'+' + (getPinCleanTags(sp).length - 1)"></button></template></div></div></div></td>`,
                  extraCellsAfterTitle: `<td class="p-3.5"><div class="flex flex-col gap-1.5"><div class="flex items-center gap-1.5 flex-wrap"><template x-for="sb in getPinSurfaceBadges(sp)" :key="sb.key"><span class="px-1.5 py-0.5 rounded text-[10px] font-mono border" :class="sb.cls" x-text="sb.label"></span></template><template x-for="rk in (expandedPinRanks[sp.pin_id] ? getSortedPinRankings(sp) : getSortedPinRankings(sp).slice(0, 4))" :key="rk.keyword_id || rk.keyword"><span class="px-1.5 py-0.5 rounded text-[10px] pae-num border bg-slate-50 dark:bg-slate-950 text-slate-700 dark:text-slate-300 pae-border inline-flex items-center gap-1"><a :href="keywordHref(rk)" class="hover:underline" x-text="decodeText(rk.keyword)"></a><span x-show="!rk.is_displaced && (rk.rank_position != null || rk.guest_rank_position != null)" class="font-semibold pae-text" x-text="rk.rank_position != null && rk.guest_rank_position != null && rk.rank_position !== rk.guest_rank_position ? ('#' + rk.rank_position + ' · G#' + rk.guest_rank_position) : (rk.rank_position != null ? ('#' + rk.rank_position) : ('Guest #' + rk.guest_rank_position))"></span><span x-show="rk.is_displaced" class="text-[9px] pae-muted" x-text="rk.last_known_rank != null && rk.last_known_guest_rank != null ? ('Was Auth #' + rk.last_known_rank + ' · Guest #' + rk.last_known_guest_rank) : (rk.last_known_rank != null ? ('Was Auth #' + rk.last_known_rank) : (rk.last_known_guest_rank != null ? ('Was Guest #' + rk.last_known_guest_rank) : (rk.displaced_origin === 'dual' ? 'Vault · Dual' : (rk.displaced_origin === 'auth_only' ? 'Vault · Auth' : (rk.displaced_origin === 'guest_only' ? 'Vault · Guest' : 'Vault')))))"></span></span></template><template x-if="(sp.rankings || []).length > 4"><button type="button" @click="expandedPinRanks[sp.pin_id] = !expandedPinRanks[sp.pin_id]" class="pae-badge text-[10px] pae-num cursor-pointer" x-text="expandedPinRanks[sp.pin_id] ? 'Less' : ('+' + ((sp.rankings || []).length - 4) + ' more')"></button></template></div><span class="text-[10px] pae-muted" x-text="(sp.overlap_count > 0) ? (sp.overlap_count + ' keywords · ' + sp.overlap_percentage + '% coverage') : (sp.is_newborn_tracked ? 'Campaign Newborn' : (sp.is_tracked_pin ? 'Campaign Tracked' : '0 keywords'))"></span></div></td>`,
                  domainHtml: `<td class="p-3.5 font-sans"><div class="flex items-center gap-1.5"><template x-if="isLinklessVacuumDomain(sp.domain) || sp.is_linkless"><button type="button" @click="toggleSignalFilter('linkless', true)" class="text-xs pae-num font-medium pae-muted hover:text-slate-900 dark:hover:text-slate-100 text-left truncate max-w-[140px] cursor-pointer" title="Organic linkless pin — filter linkless">Uploaded by user</button></template><template x-if="!isLinklessVacuumDomain(sp.domain) && !sp.is_linkless && sp.domain"><div class="flex items-center gap-1.5 min-w-0"><button type="button" @click="setEntityFilter('domain', sp.domain)" class="text-xs pae-num font-medium pae-text hover:underline text-left truncate max-w-[140px] cursor-pointer" x-text="sp.domain"></button><a :href="domainHref(sp)" aria-label="Open domain dossier" title="Open domain dossier" class="pae-muted hover:text-slate-900 dark:hover:text-slate-100 shrink-0">${renderIcon('arrow-up-right', 'w-3 h-3')}</a><template x-if="extractCleanDomain(sp.domain)"><a :href="safeUrl('https://' + extractCleanDomain(sp.domain))" target="_blank" rel="noopener noreferrer" aria-label="Open external domain" title="Open external domain" class="pae-muted hover:text-slate-900 dark:hover:text-slate-100 shrink-0">${renderIcon('external-link', 'w-3 h-3')}</a></template></div></template></div></td>`,
                  ageHtml: `<td class="p-3.5 pae-num"><span class="pae-badge text-[10px]" x-text="formatUniversalAge(sp.pin_age_days ?? sp.age_days ?? sp.created_at_pinterest)"></span></td>`,
                  savesHtml: `<td class="p-3.5 font-semibold pae-num pae-text" x-text="sp.save_count == null ? '—' : formatNumber(sp.save_count)"></td>`,
                  velocityHtml: `<td class="p-3.5 pae-num"><div class="flex flex-col gap-0.5"><span class="font-semibold" :class="windowDeltaCls(getPinWindowGain(sp))" x-text="formatPinWindowPrimary(sp)"></span><template x-if="(getPinWindowRepins(sp) || 0) > 0"><span class="text-[10px] text-emerald-700 dark:text-emerald-400" x-text="(selectedTimeWindow === 'all' ? '' : '+') + formatNumber(getPinWindowRepins(sp)) + ' repins'"></span></template></div></td>`,
                  actionsHtml: `<td class="p-3.5 text-right font-sans"><div class="flex items-center justify-end gap-1"><button type="button" @click="queueSelectedForRelatedPins([sp.pin_id])" aria-label="Queue pin for Related Pins extraction" class="${rowIconBtn}" title="Extract Related Pins">${renderIcon('git-branch', 'w-3.5 h-3.5')}</button><template x-if="canRemoveCampaignPin(sp)"><button type="button" @click="removeTrackedPin(sp.pin_id)" aria-label="Remove and dismiss pin from campaign" class="${rowIconBtn}" title="Remove / Dismiss Pin">${renderIcon('x', 'w-3.5 h-3.5')}</button></template></div></td>`
                })}
              </template>

              <tr x-show="crossoverLoading">
                <td colspan="8" class="p-10 text-center pae-muted font-sans"><div class="flex items-center justify-center gap-2">${renderIcon('loader-2', 'w-4 h-4 animate-spin pae-muted')}<span>Loading campaign snapshots and crossover matrix...</span></div></td>
              </tr>
              <tr x-show="!crossoverLoading && !paginatedPins().length">
                <td colspan="8" class="p-8 text-center pae-muted font-sans">No pins match your current filter settings.</td>
              </tr>
            </tbody>
          </table>
        </div>

        <!-- Pagination Footer -->
        <div class="flex items-center justify-between p-3 border-t pae-border bg-slate-50 dark:bg-slate-950 text-xs pae-num" x-show="totalFilteredPins() > 0">
          <div class="flex items-center gap-2.5">
            <span class="pae-muted hidden sm:inline" x-text="'Showing ' + (totalFilteredPins() ? ((currentPage - 1) * pageSize + 1) : 0) + '–' + Math.min(currentPage * pageSize, totalFilteredPins()) + ' of ' + formatNumber(totalFilteredPins())"></span>
            <select x-model.number="pageSize" @change="setPageSize(pageSize)" aria-label="Rows per page" class="pae-input py-0.5 px-1.5 rounded text-[11px] cursor-pointer">
              <option :value="10">10 / page</option><option :value="25">25 / page</option><option :value="50">50 / page</option>
            </select>
          </div>
          <div class="flex items-center gap-1.5 ml-auto sm:ml-0">
            <button type="button" :disabled="currentPage <= 1 || crossoverLoading" @click="goToPage((parseInt(currentPage, 10) || 1) - 1)" class="pae-btn px-2.5 py-1 rounded-lg disabled:opacity-40">Prev</button>
            <span class="pae-muted px-1" x-text="currentPage + ' / ' + totalPages()"></span>
            <button type="button" :disabled="currentPage >= totalPages() || crossoverLoading" @click="goToPage((parseInt(currentPage, 10) || 1) + 1)" class="pae-btn px-2.5 py-1 rounded-lg disabled:opacity-40">Next</button>
          </div>
        </div>

        <template x-if="pinTagsPopover.open && pinTagsPopover.mode === 'crossover' && pinTagsPopover.tags.length > 0">
          <div @click.outside="closePinTagsPopover()" @keydown.escape.window="closePinTagsPopover()" role="dialog" aria-label="Additional visual annotations" class="fixed z-50 w-64 rounded-xl pae-card shadow-2xl p-3 space-y-2" :style="{ left: pinTagsPopover.x + 'px', top: pinTagsPopover.y + 'px' }">
            <div class="flex items-center justify-between gap-2 pb-1.5 border-b pae-border">
              <span class="text-[10px] font-mono uppercase tracking-wider font-semibold pae-muted" x-text="pinTagsPopover.tags.length + ' more annotations'"></span>
              <button type="button" @click="closePinTagsPopover()" aria-label="Close annotations popover" class="pae-icon-btn w-6 h-6 rounded-lg border-transparent bg-transparent">&times;</button>
            </div>
            <div class="flex flex-wrap gap-1 max-h-36 overflow-y-auto">
              <template x-for="ptag in pinTagsPopover.tags" :key="ptag">
                <button type="button" @click="applyMatrixFilter({ tag: ptag, raw_tag: ptag }, 'anchors'); closePinTagsPopover()" class="pae-badge text-[10px] font-mono hover:bg-slate-200 dark:hover:bg-slate-700 cursor-pointer" x-text="decodeText(ptag)"></button>
              </template>
            </div>
          </div>
        </template>
      </div>`;
}
