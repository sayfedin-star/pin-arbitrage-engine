/**
 * Domain Radar Leaderboard View (KPI Strip, Control Bar & Domain Table)
 * (`src/ui/domains/domains-leaderboard-view.mjs`)
 */

import { getDomainsLeaderboardControlsHtml } from './domains-leaderboard-controls.mjs';

export function getDomainsLeaderboardViewHtml({ hasInitialDomain = false } = {}) {
  return `    <!-- DOMAIN RADAR LEADERBOARD VIEW -->
    <div x-show="!isDossierOpen" class="flex flex-col gap-6" ${hasInitialDomain ? 'style="display:none;"' : ''}>

${getDomainsLeaderboardControlsHtml()}

    <!-- DOMAINS LEADERBOARD TABLE -->
    <div class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl overflow-hidden shadow-xs flex flex-col">
      <!-- Table Header Bar -->
      <div class="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between flex-wrap gap-2">
        <div class="flex items-center gap-2">
          <i data-lucide="trophy" class="w-4 h-4 text-slate-500 dark:text-slate-400 shrink-0" aria-hidden="true"></i>
          <h2 class="text-sm font-bold text-slate-900 dark:text-slate-100 tracking-tight">Domain Leaderboard</h2>
          <span class="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums" x-text="'(' + formatNumber(totalDomains) + ' matching)'"></span>
        </div>
        <div class="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums" x-text="'Page ' + currentPage + ' of ' + totalPages"></div>
      </div>

      <!-- Global Age Verification Active Banner -->
      <template x-if="globalEnriching">
        <div class="px-5 py-3 bg-slate-50 dark:bg-slate-950 border-b border-slate-200 dark:border-slate-800 flex flex-col gap-2">
          <div class="flex items-center justify-between text-xs font-mono tabular-nums flex-wrap gap-2">
            <div class="flex items-center gap-2">
              <i data-lucide="loader-2" class="w-3.5 h-3.5 animate-spin text-slate-600 dark:text-slate-300 shrink-0" aria-hidden="true"></i>
              <span class="font-bold text-slate-900 dark:text-slate-100">WHOIS Verification In Progress:</span>
              <span class="text-slate-600 dark:text-slate-300" x-text="formatNumber(globalStats.checked_domains) + ' / ' + formatNumber(globalStats.total_domains) + ' (' + (globalStats.percent_complete || 0) + '%)'"></span>
            </div>
            <div class="flex items-center gap-3">
              <span class="text-slate-700 dark:text-slate-300 font-semibold" x-text="formatNumber(globalStats.resolved_domains) + ' resolved'"></span>
              <span class="text-slate-500 dark:text-slate-400" x-text="formatNumber(globalStats.failed_domains) + ' shielded'"></span>
              <span class="text-slate-500 dark:text-slate-400" x-text="formatNumber(globalStats.unchecked_domains) + ' remaining'"></span>
              <button type="button" @click="stopGlobalEnrichment()"
                      class="px-2.5 py-1 rounded-lg bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 text-[11px] font-semibold transition inline-flex items-center gap-1 cursor-pointer">
                <i data-lucide="pause" class="w-3 h-3 shrink-0" aria-hidden="true"></i>
                <span>Pause</span>
              </button>
            </div>
          </div>
          <div class="w-full bg-slate-200 dark:bg-slate-800 h-1.5 rounded-full overflow-hidden">
            <div class="bg-slate-900 dark:bg-slate-100 h-full transition-all duration-500"
                 :style="'width: ' + (globalStats.percent_complete || 0) + '%'"></div>
          </div>
        </div>
      </template>

      <!-- Global Ads Verification Active Banner -->
      <template x-if="globalAdsEnriching">
        <div class="px-5 py-3 bg-slate-50 dark:bg-slate-950 border-b border-slate-200 dark:border-slate-800 flex flex-col gap-2">
          <div class="flex items-center justify-between text-xs font-mono tabular-nums flex-wrap gap-2">
            <div class="flex items-center gap-2">
              <i data-lucide="loader-2" class="w-3.5 h-3.5 animate-spin text-slate-600 dark:text-slate-300 shrink-0" aria-hidden="true"></i>
              <span class="font-bold text-slate-900 dark:text-slate-100">Ads.txt Verification In Progress:</span>
              <span class="text-slate-600 dark:text-slate-300" x-text="formatNumber(globalAdsStats.checked_domains) + ' / ' + formatNumber(globalAdsStats.total_domains) + ' (' + (globalAdsStats.percent_complete || 0) + '%)'"></span>
            </div>
            <div class="flex items-center gap-2.5 flex-wrap text-slate-600 dark:text-slate-300">
              <span x-text="formatNumber(globalAdsStats.raptive_count) + ' Raptive'"></span>
              <span x-text="formatNumber(globalAdsStats.mediavine_count) + ' Mediavine'"></span>
              <span x-text="formatNumber(globalAdsStats.journey_count) + ' Journey'"></span>
              <span x-text="formatNumber(globalAdsStats.adsense_count) + ' AdSense'"></span>
              <span class="text-slate-500 dark:text-slate-400" x-text="formatNumber(globalAdsStats.unchecked_domains) + ' remaining'"></span>
              <button type="button" @click="stopGlobalAdsEnrichment()"
                      class="px-2.5 py-1 rounded-lg bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 text-[11px] font-semibold transition inline-flex items-center gap-1 cursor-pointer">
                <i data-lucide="pause" class="w-3 h-3 shrink-0" aria-hidden="true"></i>
                <span>Pause</span>
              </button>
            </div>
          </div>
          <div class="w-full bg-slate-200 dark:bg-slate-800 h-1.5 rounded-full overflow-hidden">
            <div class="bg-slate-900 dark:bg-slate-100 h-full transition-all duration-500"
                 :style="'width: ' + (globalAdsStats.percent_complete || 0) + '%'"></div>
          </div>
        </div>
      </template>

      <!-- Table Element -->
      <div class="overflow-x-auto">
        <table class="w-full text-left text-xs border-collapse min-w-[1080px]">
          <thead>
            <tr class="bg-slate-50 dark:bg-slate-950/60 text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800 font-mono tabular-nums text-[11px] uppercase select-none">
              <th @click="toggleSortColumn('domain')" role="button" tabindex="0"
                  @keydown.enter.prevent="toggleSortColumn('domain')" @keydown.space.prevent="toggleSortColumn('domain')"
                  class="py-3 px-4 font-semibold cursor-pointer hover:text-slate-900 dark:hover:text-slate-100 transition-colors">
                <span># &amp; Domain</span>
                <span x-show="sortBy === 'domain_asc' || sortBy === 'domain_desc'" class="ml-1" x-text="sortBy === 'domain_asc' ? 'ASC' : 'DESC'"></span>
              </th>
              <th class="py-3 px-4 font-semibold">Ad Network</th>
              <th @click="toggleSortColumn('pins_count')" role="button" tabindex="0"
                  @keydown.enter.prevent="toggleSortColumn('pins_count')" @keydown.space.prevent="toggleSortColumn('pins_count')"
                  class="py-3 px-4 font-semibold cursor-pointer hover:text-slate-900 dark:hover:text-slate-100 transition-colors">
                Pins &amp; Multiplier
              </th>
              <th @click="toggleSortColumn('visibility')" role="button" tabindex="0"
                  @keydown.enter.prevent="toggleSortColumn('visibility')" @keydown.space.prevent="toggleSortColumn('visibility')"
                  class="py-3 px-4 font-semibold cursor-pointer hover:text-slate-900 dark:hover:text-slate-100 transition-colors">
                SERP Distribution
              </th>
              <th @click="toggleSortColumn('saves')" role="button" tabindex="0"
                  @keydown.enter.prevent="toggleSortColumn('saves')" @keydown.space.prevent="toggleSortColumn('saves')"
                  class="py-3 px-4 font-semibold cursor-pointer hover:text-slate-900 dark:hover:text-slate-100 transition-colors">
                Saves &amp; Total Daily Velocity
              </th>
              <th @click="toggleSortColumn('arbitrage_score')" role="button" tabindex="0"
                  @keydown.enter.prevent="toggleSortColumn('arbitrage_score')" @keydown.space.prevent="toggleSortColumn('arbitrage_score')"
                  class="py-3 px-4 font-semibold cursor-pointer hover:text-slate-900 dark:hover:text-slate-100 transition-colors">
                Score &amp; Creators
              </th>
              <th class="py-3 px-4 text-right font-semibold sticky right-0 bg-slate-50/95 dark:bg-slate-950/95 backdrop-blur-xs z-10 select-none">Actions</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-100 dark:divide-slate-800/80 text-slate-700 dark:text-slate-200">
            <!-- Loading Row -->
            <template x-if="loading">
              <tr>
                <td colspan="7" class="py-12 text-center text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                  <div class="inline-flex items-center gap-2">
                    <i data-lucide="loader-2" class="w-4 h-4 animate-spin shrink-0" aria-hidden="true"></i>
                    <span>Loading domain leaderboard...</span>
                  </div>
                </td>
              </tr>
            </template>

            <!-- Error Row -->
            <template x-if="!loading && loadError">
              <tr>
                <td colspan="7" class="py-12 text-center font-mono tabular-nums">
                  <div class="flex flex-col items-center gap-2">
                    <i data-lucide="alert-triangle" class="w-6 h-6 text-slate-500 dark:text-slate-400" aria-hidden="true"></i>
                    <span class="font-semibold text-slate-800 dark:text-slate-200" x-text="loadError"></span>
                    <button type="button" @click="loadDomains(false)"
                            class="px-3.5 py-1.5 rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold font-sans transition mt-1 inline-flex items-center gap-1.5 cursor-pointer">
                      <i data-lucide="refresh-cw" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i>
                      <span>Retry Loading</span>
                    </button>
                  </div>
                </td>
              </tr>
            </template>

            <!-- Empty Row -->
            <template x-if="!loading && !loadError && visibleDomains().length === 0">
              <tr>
                <td colspan="7" class="py-12 text-center text-slate-500 dark:text-slate-400">
                  <div class="flex flex-col items-center gap-2">
                    <i data-lucide="search" class="w-6 h-6 text-slate-400" aria-hidden="true"></i>
                    <span class="font-semibold text-slate-700 dark:text-slate-300">No domains match the selected filters</span>
                    <button type="button" @click="resetFilters()" class="text-xs font-semibold text-slate-900 dark:text-slate-100 underline cursor-pointer">Reset all filters</button>
                  </div>
                </td>
              </tr>
            </template>

            <!-- Data Rows -->
            <template x-for="(d, idx) in visibleDomains()" :key="d.domain">
              <tr @click="openDossier(d.domain)"
                  class="hover:bg-slate-50 dark:hover:bg-slate-800/50 cursor-pointer transition-colors group">
                <!-- 1. Rank & Domain -->
                <td class="py-3 px-4">
                  <div class="flex items-center gap-2.5">
                    <span class="text-slate-400 dark:text-slate-500 font-mono tabular-nums text-[11px] w-6 shrink-0" x-text="((currentPage - 1) * limit) + idx + 1"></span>
                    <template x-if="isOrganicDomain(d.domain)">
                      <span class="w-5 h-5 rounded-md shrink-0 bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 flex items-center justify-center" title="Linkless Organic Uploads">
                        <i data-lucide="layers" class="w-3 h-3" aria-hidden="true"></i>
                      </span>
                    </template>
                    <template x-if="!isOrganicDomain(d.domain)">
                      <img :src="'https://www.google.com/s2/favicons?domain=' + encodeURIComponent(d.domain) + '&sz=32'"
                           alt=""
                           class="w-4 h-4 rounded shrink-0 bg-slate-200 dark:bg-slate-700"
                           loading="lazy"
                           onerror="this.onerror=null; this.style.display='none'">
                    </template>
                    <div class="flex flex-col min-w-0">
                      <div class="flex items-center gap-1.5 flex-wrap">
                        <span class="font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 truncate group-hover:underline" x-text="d.domain"></span>
                        <template x-if="!isOrganicDomain(d.domain)">
                          <a :href="safeUrl('https://' + d.domain)"
                             target="_blank"
                             rel="noopener noreferrer"
                             @click.stop
                             aria-label="Visit website in new tab"
                             class="text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 inline-flex shrink-0"
                             title="Visit website in new tab">
                            <i data-lucide="arrow-up-right" class="w-3.5 h-3.5" aria-hidden="true"></i>
                          </a>
                        </template>
                      </div>
                      <div class="flex items-center gap-1.5 flex-wrap text-[10px] text-slate-500 dark:text-slate-400 font-mono tabular-nums mt-0.5">
                        <template x-if="isOrganicDomain(d.domain)">
                          <span class="font-semibold text-slate-600 dark:text-slate-300">Linkless Direct Uploads</span>
                        </template>
                        <template x-if="!isOrganicDomain(d.domain)">
                          <div class="flex items-center gap-1.5 flex-wrap">
                            <template x-if="d.age_years !== null && d.age_years !== undefined">
                              <span class="inline-flex items-center font-semibold px-1.5 py-0.2 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700"
                                    :title="d.domain_created_at ? 'Registered: ' + d.domain_created_at.slice(0, 10) : 'Domain Age'">
                                <span x-text="formatDomainAge(d.age_days)"></span>
                              </span>
                            </template>
                            <template x-if="(d.age_years === null || d.age_years === undefined) && d.age_status === 'failed'">
                              <span class="inline-flex items-center gap-1 text-slate-500 dark:text-slate-400 font-medium" title="Registry privacy shielded">
                                <span>Shielded</span>
                                <button type="button" @click.stop="enrichAge(d.domain, true)" aria-label="Re-check WHOIS age"
                                        :disabled="enrichingDomains[d.domain]"
                                        class="hover:text-slate-900 dark:hover:text-slate-100 transition cursor-pointer"
                                        title="Re-check WHOIS">
                                  <i data-lucide="refresh-cw" class="w-2.5 h-2.5" :class="{ 'animate-spin': enrichingDomains[d.domain] }" aria-hidden="true"></i>
                                </button>
                              </span>
                            </template>
                            <template x-if="(d.age_years === null || d.age_years === undefined) && d.age_status !== 'failed'">
                              <button type="button" @click.stop="enrichAge(d.domain)"
                                      :disabled="enrichingDomains[d.domain]"
                                      class="hover:text-slate-900 dark:hover:text-slate-100 underline font-medium transition cursor-pointer">
                                <span x-text="enrichingDomains[d.domain] ? 'Checking...' : 'Check WHOIS'"></span>
                              </button>
                            </template>
                            <span class="text-slate-300 dark:text-slate-700" aria-hidden="true">&middot;</span>
                            <span x-text="(d.unique_urls || 0) + ' URLs'"></span>
                          </div>
                        </template>
                      </div>
                    </div>
                  </div>
                </td>

                <!-- 2. Ad Network -->
                <td class="py-3 px-4">
                  <template x-if="isOrganicDomain(d.domain)">
                    <span class="inline-flex items-center gap-1 font-mono tabular-nums text-[11px] font-semibold px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700">
                      <span>Organic / Linkless</span>
                    </span>
                  </template>
                  <template x-if="!isOrganicDomain(d.domain)">
                    <div class="flex flex-col gap-1">
                      <template x-if="d.ad_network && d.ad_network !== 'unchecked'">
                        <div class="flex items-center gap-1.5 flex-wrap">
                          <span class="inline-flex items-center gap-1 font-mono tabular-nums text-[11px] font-semibold px-2 py-0.5 rounded-md w-fit"
                                :class="getAdNetworkBadgeClasses(d.ad_network)"
                                :title="d.ad_manager_domain ? 'Managed by: ' + d.ad_manager_domain : 'Ad Network'">
                            <span x-text="getAdNetworkBadgeText(d.ad_network)"></span>
                          </span>
                          <template x-if="d.previous_ad_network">
                            <span class="px-1.5 py-0.5 rounded text-[9px] font-mono tabular-nums font-semibold bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700 shrink-0"
                                  :title="'Switched from ' + d.previous_ad_network + (d.ad_switched_at ? ' on ' + d.ad_switched_at.slice(0, 10) : '')"
                                  x-text="'Ex-' + capitalize(d.previous_ad_network)"></span>
                          </template>
                          <button type="button" @click.stop="enrichAd(d.domain, true)" aria-label="Re-scan ads.txt"
                                  :disabled="enrichingAds[d.domain]"
                                  class="p-0.5 rounded opacity-0 group-hover:opacity-100 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 transition cursor-pointer"
                                  title="Re-scan ads.txt">
                            <i data-lucide="refresh-cw" class="w-3 h-3" :class="{ 'animate-spin': enrichingAds[d.domain] }" aria-hidden="true"></i>
                          </button>
                        </div>
                      </template>
                      <template x-if="!d.ad_network || d.ad_network === 'unchecked'">
                        <button type="button" @click.stop="enrichAd(d.domain)"
                                :disabled="enrichingAds[d.domain]"
                                class="px-2 py-1 rounded-lg bg-slate-50 hover:bg-slate-100 dark:bg-slate-950 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 text-[10px] font-mono tabular-nums border border-slate-200 dark:border-slate-800 transition inline-flex items-center gap-1 disabled:opacity-60 w-fit cursor-pointer">
                          <i data-lucide="dollar-sign" class="w-3 h-3" :class="{ 'animate-spin': enrichingAds[d.domain] }" aria-hidden="true"></i>
                          <span x-text="enrichingAds[d.domain] ? 'Checking...' : 'Check Ads'">Check Ads</span>
                        </button>
                      </template>
                    </div>
                  </template>
                </td>

                <!-- 3. Pins & Multiplier -->
                <td class="py-3 px-4 font-mono tabular-nums">
                  <div class="flex flex-col gap-0.5">
                    <div class="flex items-center gap-1.5 flex-wrap">
                      <span class="font-bold text-slate-900 dark:text-slate-100" x-text="formatNumber(d.total_pins)"></span>
                      <span class="text-slate-500 dark:text-slate-400 text-[10px]">pins</span>
                    </div>
                    <span class="inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.2 rounded w-fit border"
                          :title="d.pins_per_url == null ? 'Uploaded by user — no organic linked URLs' : (d.pins_per_url + ' pins per unique URL')"
                          :aria-label="d.pins_per_url == null ? 'Uploaded by user — no organic linked URLs' : (d.pins_per_url + ' pins per URL')"
                          :class="(d.pins_per_url != null && d.pins_per_url >= 3.0) ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700'">
                      <i data-lucide="repeat" class="w-3 h-3 shrink-0" aria-hidden="true"></i>
                      <span x-text="formatPinsPerUrl(d.pins_per_url, 'x / URL')"></span>
                    </span>
                  </div>
                </td>

                <!-- 4. SERP Distribution -->
                <td class="py-3 px-4">
                  <template x-if="d.active_serp_pins > 0 || d.displaced_pins > 0">
                    <div class="flex flex-col gap-1 font-mono tabular-nums">
                      <div class="flex items-center gap-2 text-[11px]">
                        <span class="inline-flex items-center gap-0.5 text-slate-900 dark:text-slate-100 font-bold" title="Top 3 Pins"><i data-lucide="award" class="w-3 h-3 shrink-0 text-slate-500 dark:text-slate-400" aria-hidden="true"></i><span x-text="d.top3_pins"></span></span>
                        <span class="inline-flex items-center gap-0.5 text-slate-700 dark:text-slate-300 font-semibold" title="Top 10 Pins"><i data-lucide="target" class="w-3 h-3 shrink-0 text-slate-400" aria-hidden="true"></i><span x-text="d.top10_pins"></span></span>
                        <template x-if="d.displaced_pins > 0">
                          <span class="inline-flex items-center gap-0.5 text-slate-500 dark:text-slate-400 font-semibold" :title="'Displaced: ' + d.decay_rate_pct + '%'"><i data-lucide="trending-down" class="w-3 h-3 shrink-0" aria-hidden="true"></i><span x-text="d.displaced_pins"></span></span>
                        </template>
                      </div>
                      <div class="text-[10px] text-slate-500 dark:text-slate-400 flex items-center gap-2">
                        <span x-text="'Avg #' + (d.avg_rank || '—')"></span>
                        <span class="text-slate-300 dark:text-slate-700" aria-hidden="true">|</span>
                        <span class="text-slate-700 dark:text-slate-300 font-semibold" x-text="'Vis: ' + d.visibility_score"></span>
                      </div>
                    </div>
                  </template>
                  <template x-if="!d.active_serp_pins && !d.displaced_pins">
                    <div class="flex flex-col gap-0.5 font-mono tabular-nums">
                      <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700 w-fit">
                        <i data-lucide="compass" class="w-3 h-3 shrink-0" aria-hidden="true"></i>
                        <span x-text="(d.total_pins || 0) > 0 ? 'Unranked Discovery' : 'Watchlisted'"></span>
                      </span>
                      <span class="text-[9px] text-slate-400">No tracked SERP rank yet</span>
                    </div>
                  </template>
                </td>

                <!-- 5. Saves & Velocity -->
                <td class="py-3 px-4 font-mono tabular-nums">
                  <div class="flex flex-col gap-1">
                    <div class="flex items-center gap-1">
                      <span class="font-bold text-slate-900 dark:text-slate-100" x-text="formatNumber(d.total_saves)"></span>
                      <span class="text-slate-500 dark:text-slate-400 text-[10px]">saves</span>
                    </div>
                    <span class="inline-flex items-center text-[10px] font-semibold px-1.5 py-0.5 rounded w-fit"
                          :class="((d.daily_saves_velocity ?? d.avg_velocity) != null && Number(d.daily_saves_velocity ?? d.avg_velocity) > 0) ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400'"
                          x-text="formatVelocity(d.daily_saves_velocity ?? d.avg_velocity)"></span>
                  </div>
                </td>

                <!-- 6. Score & Creators -->
                <td class="py-3 px-4">
                  <div class="flex flex-col gap-1">
                    <span class="inline-flex items-center gap-1 text-[11px] font-mono tabular-nums font-semibold px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-200 border border-slate-200 dark:border-slate-700 w-fit"
                          :title="'Opportunity Score: ' + d.arbitrage_score">
                      <i data-lucide="zap" class="w-3 h-3 shrink-0 text-slate-500 dark:text-slate-400" aria-hidden="true"></i>
                      <span x-text="d.arbitrage_score"></span>
                    </span>
                    <template x-if="hasVerifiedOfficialOwner(d)">
                      <div data-testid="domain-verified-owner" class="flex items-center gap-1 flex-wrap">
                        <span class="inline-flex items-center px-1.5 py-0.2 rounded text-[9.5px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-400 dark:border-emerald-900">Claimed</span>
                        <a :href="getVerifiedOfficialOwner(d).is_personal_account ? externalPinterestProfileUrl(getVerifiedOfficialOwner(d).username) : getCreatorHref(getVerifiedOfficialOwner(d).username)"
                           :target="getVerifiedOfficialOwner(d).is_personal_account ? '_blank' : null"
                           :rel="getVerifiedOfficialOwner(d).is_personal_account ? 'noopener noreferrer' : null"
                           @click.stop
                           class="text-[10.5px] font-mono font-semibold text-emerald-700 dark:text-emerald-400 hover:underline truncate max-w-[140px]"
                           :title="getVerifiedOfficialOwner(d).full_name || ('Official owner @' + getVerifiedOfficialOwner(d).username)"
                           x-text="'@' + getVerifiedOfficialOwner(d).username"></a>
                        <button type="button"
                                @click.stop="openCreatorVisualFeed(getVerifiedOfficialOwner(d).username, { domain: d.domain })"
                                :aria-label="'Quick Peek 50 pins for @' + getVerifiedOfficialOwner(d).username"
                                class="px-1.5 py-0.2 rounded text-[9.5px] font-sans font-semibold bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">Quick Peek 50</button>
                      </div>
                    </template>
                    <template x-if="isSharedHostDomain(d)">
                      <span data-testid="domain-shared-host-badge" class="inline-flex items-center px-1.5 py-0.2 rounded text-[9.5px] font-medium bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700 w-fit">Shared Platform</span>
                    </template>
                    <div class="flex items-center gap-1 flex-wrap">
                      <template x-for="acc in getLeaderboardSampleAccounts(d)" :key="acc">
                        <a :href="getCreatorHref(acc)" @click.stop class="text-[10px] font-mono tabular-nums text-slate-700 dark:text-slate-300 bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 px-1.5 py-0.2 rounded hover:underline" x-text="'@' + acc"></a>
                      </template>
                      <template x-if="d.accounts_count > 2">
                        <span class="text-[10px] text-slate-500 dark:text-slate-400 font-mono tabular-nums" x-text="'+' + (d.accounts_count - 2)"></span>
                      </template>
                    </div>
                    <template x-if="d.monthly_reach || d.profile_views || d.creator_audience">
                      <div class="flex items-center gap-1.5 text-[10px] font-mono tabular-nums text-slate-500 dark:text-slate-400 pt-0.5"
                           :title="'Total audience: ' + formatNumber(d.monthly_reach || d.creator_audience || 0) + ' | Impressions: ' + formatNumber(d.profile_views || d.creator_impressions || 0)">
                        <span>Total audience: <span class="font-semibold text-slate-700 dark:text-slate-200" x-text="formatNumber(d.monthly_reach || d.creator_audience || 0)"></span></span>
                        <span aria-hidden="true">&middot;</span>
                        <span>Impressions: <span class="font-semibold text-slate-700 dark:text-slate-200" x-text="formatNumber(d.profile_views || d.creator_impressions || 0)"></span></span>
                      </div>
                    </template>
                  </div>
                </td>

                <!-- 7. Actions -->
                <td class="py-3 px-4 text-right sticky right-0 bg-white/95 dark:bg-slate-900/95 backdrop-blur-xs group-hover:bg-slate-50/95 dark:group-hover:bg-slate-800/95 z-10">
                  <div class="flex items-center justify-end gap-1.5 whitespace-nowrap">
                    <template x-if="!isOrganicDomain(d.domain)">
                      <button type="button"
                              @click.stop="toggleWatchlistDomain(d.domain)"
                              :disabled="Boolean(watchlistBusy['domain:' + normalizeWatchDomain(d.domain)])"
                              :aria-pressed="isDomainWatchlisted(d.domain)"
                              class="px-2.5 py-1.5 rounded-lg text-xs font-semibold transition inline-flex items-center gap-1 cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                              :class="isDomainWatchlisted(d.domain) ? 'bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white' : 'bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700'"
                              :title="isDomainWatchlisted(d.domain) ? 'Remove domain from Watchlist' : 'Add domain to Watchlist'">
                        <span x-show="isDomainWatchlisted(d.domain)" class="inline-flex items-center"><i data-lucide="check" class="w-3 h-3 shrink-0" aria-hidden="true"></i></span>
                        <span x-show="!isDomainWatchlisted(d.domain)" class="inline-flex items-center"><i data-lucide="plus" class="w-3 h-3 shrink-0" aria-hidden="true"></i></span>
                        <span x-text="isDomainWatchlisted(d.domain) ? 'Watchlisted' : 'Watchlist'"></span>
                      </button>
                    </template>
                    <button type="button" @click.stop="togglePinDomain(d.domain)"
                            :aria-pressed="pinnedDomains.has((d.domain || '').toLowerCase())"
                            class="px-2 py-1.5 rounded-lg text-xs font-semibold transition inline-flex items-center gap-1 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                            :class="pinnedDomains.has((d.domain || '').toLowerCase()) ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'bg-slate-50 hover:bg-slate-100 dark:bg-slate-950 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-800'"
                            :title="pinnedDomains.has((d.domain || '').toLowerCase()) ? 'Unpin domain from folder' : 'Pin domain to campaign folder'">
                      <i data-lucide="pin" class="w-3 h-3 shrink-0" aria-hidden="true"></i>
                      <span x-text="pinnedDomains.has((d.domain || '').toLowerCase()) ? 'Pinned' : 'Pin'"></span>
                    </button>
                    <button type="button" @click.stop="openDossier(d.domain)"
                            class="px-2.5 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold transition inline-flex items-center gap-1 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
                      <span>Dossier</span>
                      <i data-lucide="arrow-right" class="w-3 h-3 shrink-0" aria-hidden="true"></i>
                    </button>
                  </div>
                </td>
              </tr>
            </template>
          </tbody>
        </table>
      </div>

      <!-- Pagination Footer -->
      <div class="px-5 py-3.5 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between flex-wrap gap-2 text-xs text-slate-500 dark:text-slate-400">
        <div class="flex items-center gap-2 font-mono tabular-nums">
          <span>Showing</span>
          <span class="font-bold text-slate-900 dark:text-slate-100" x-text="(totalDomains > 0 ? Math.min(totalDomains, ((currentPage - 1) * limit) + 1) : 0) + ' - ' + Math.min(totalDomains, currentPage * limit)"></span>
          <span>of</span>
          <span class="font-bold text-slate-900 dark:text-slate-100" x-text="formatNumber(totalDomains)"></span>
        </div>

        <div class="flex items-center gap-2">
          <button type="button" @click="changePage(currentPage - 1)"
                  :disabled="currentPage <= 1 || loading"
                  class="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 text-xs font-semibold disabled:opacity-40 disabled:cursor-not-allowed transition inline-flex items-center gap-1 cursor-pointer">
            <i data-lucide="arrow-left" class="w-3 h-3" aria-hidden="true"></i>
            <span>Previous</span>
          </button>
          <span class="font-mono tabular-nums text-xs text-slate-700 dark:text-slate-300 font-bold px-2" x-text="currentPage + ' / ' + totalPages"></span>
          <button type="button" @click="changePage(currentPage + 1)"
                  :disabled="currentPage >= totalPages || loading"
                  class="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 text-xs font-semibold disabled:opacity-40 disabled:cursor-not-allowed transition inline-flex items-center gap-1 cursor-pointer">
            <span>Next</span>
            <i data-lucide="arrow-right" class="w-3 h-3" aria-hidden="true"></i>
          </button>
        </div>
      </div>
    </div>
    </div>
    <!-- END DOMAIN RADAR LEADERBOARD VIEW -->
`;
}
