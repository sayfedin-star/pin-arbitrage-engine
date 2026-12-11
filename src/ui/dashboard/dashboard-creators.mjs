/**
 * Creator Hub & Account Studio Shell (src/ui/dashboard/dashboard-creators.mjs)
 * View A: Calm `/creators` Radar
 * View B: Self-Contained Account Studio (Overview, Account Pins, Conditional Website Links, Boards Intelligence)
 */
import { renderCreatorsLedgerView } from './creators-ledger-view.mjs';
import { renderCreatorsProfileOverview } from './creators-profile-overview.mjs';
import { renderCreatorsProfilePins } from './creators-profile-pins.mjs';
import { renderCreatorsProfileUrls } from './creators-profile-urls.mjs';
import { renderCreatorsProfileBoards } from './creators-profile-boards.mjs';

export function getDashboardCreatorsHtml({ safeFolderId = '' } = {}) {
  return `    <!-- CREATOR HUB & ACCOUNT STUDIO -->
    <div x-show="currentTab === 'creators_archive'" x-cloak class="space-y-6">

${renderCreatorsLedgerView({ safeFolderId })}

      <!-- VIEW B: SELF-CONTAINED ACCOUNT STUDIO -->
      <template x-if="activeCreator">
        <div class="space-y-6">

          <!-- Top Back Navigation & Action Bar -->
          <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
            <button type="button" @click="closeCreatorProfile()"
                    class="inline-flex items-center gap-2 text-xs font-semibold text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 transition cursor-pointer self-start">
              <i data-lucide="arrow-left" class="w-4 h-4" aria-hidden="true"></i>
              <span>Back to Creators</span>
            </button>

            <div class="flex items-center gap-2 flex-wrap self-start sm:self-auto">
              <!-- Watchlist Toggle + Mode Selector (Full Sweep vs Metrics Only) -->
              <div class="inline-flex items-center rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-0.5">
                <button type="button" @click="toggleCreatorWatchlist(activeCreator)"
                        class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                        :class="isCreatorWatchlisted(activeCreator.username)
                          ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                          : 'text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'">
                  <span x-show="isCreatorWatchlisted(activeCreator.username)" class="inline-flex items-center gap-1">
                    <i data-lucide="check" class="w-3.5 h-3.5" aria-hidden="true"></i>
                    <span>Watchlisted</span>
                  </span>
                  <span x-show="!isCreatorWatchlisted(activeCreator.username)" class="inline-flex items-center gap-1">
                    <i data-lucide="plus" class="w-3.5 h-3.5" aria-hidden="true"></i>
                    <span>Watchlist</span>
                  </span>
                </button>
                <template x-if="isCreatorWatchlisted(activeCreator.username)">
                  <select :value="getCreatorWatchlistItem(activeCreator.username)?.sweep_mode || 'metrics_only'"
                          @change="setActiveCreatorWatchlistMode($event.target.value)"
                          aria-label="Watchlist sweep mode"
                          class="h-8 pl-2 pr-2.5 bg-transparent text-xs font-semibold text-slate-700 dark:text-slate-300 focus:outline-none cursor-pointer border-l border-slate-200 dark:border-slate-800 ml-0.5">
                    <option value="metrics_only">Metrics Only</option>
                    <option value="full_sweep">Full Sweep</option>
                  </select>
                </template>
              </div>

              <!-- Show 50 Pins (Live Pidgets Preview) -->
              <button type="button" @click="openCreatorVisualFeed(activeCreator.username)"
                      class="inline-flex h-9 items-center justify-center gap-1.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 text-xs font-semibold text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
                <i data-lucide="grid-2x2" class="w-3.5 h-3.5" aria-hidden="true"></i>
                <span>Show 50 Pins</span>
              </button>

              <!-- View on Pinterest -->
              <a :href="'https://www.pinterest.com/' + encodeURIComponent(cleanHandle(activeCreator.username)) + '/'"
                 target="_blank" rel="noopener noreferrer"
                 class="inline-flex h-9 items-center justify-center gap-1.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 text-xs font-semibold text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
                <span>View on Pinterest</span>
                <i data-lucide="external-link" class="w-3.5 h-3.5" aria-hidden="true"></i>
              </a>

              <!-- Unified 4-Scope [Crawl] Dropdown -->
              <div class="relative" @keydown.escape.window="crawlMenuOpen = false">
                <button type="button" @click="crawlMenuOpen = !crawlMenuOpen" :disabled="isSyncingActiveCreator"
                        aria-haspopup="menu" :aria-expanded="crawlMenuOpen ? 'true' : 'false'"
                        class="inline-flex h-9 items-center justify-center gap-1.5 rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white px-4 text-xs font-semibold transition disabled:opacity-50 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
                  <i data-lucide="refresh-cw" class="w-3.5 h-3.5" :class="isSyncingActiveCreator ? 'animate-spin' : ''" aria-hidden="true"></i>
                  <span x-text="isSyncingActiveCreator ? 'Crawling...' : 'Crawl'">Crawl</span>
                  <i data-lucide="chevron-down" class="w-3.5 h-3.5" aria-hidden="true"></i>
                </button>

                <div x-show="crawlMenuOpen" x-cloak @click.away="crawlMenuOpen = false" role="menu" aria-label="Creator crawl scopes"
                     class="absolute right-0 mt-2 w-72 rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-xl p-1.5 z-40 space-y-0.5">
                  <button type="button" role="menuitem" @click="dispatchCreatorCrawlScope('metrics_only')"
                          class="w-full text-left px-3 py-2 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 transition cursor-pointer">
                    <div class="text-xs font-semibold text-slate-900 dark:text-slate-100">Metrics Only (Pulse)</div>
                    <div class="text-[11px] text-slate-500 dark:text-slate-400">Audience, impressions, followers &amp; website</div>
                  </button>
                  <button type="button" role="menuitem" @click="dispatchCreatorCrawlScope('full_sweep')"
                          class="w-full text-left px-3 py-2 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 transition cursor-pointer">
                    <div class="flex items-center justify-between gap-2">
                      <span class="text-xs font-semibold text-slate-900 dark:text-slate-100">Full Sweep (All Pins)</span>
                      <span x-show="!hasActiveCreatorFullSweep()" class="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-amber-50 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300 border border-amber-200 dark:border-amber-800/60">Upgrade</span>
                    </div>
                    <div class="text-[11px] text-slate-500 dark:text-slate-400">Crawl all boards, pins &amp; outbound domains</div>
                  </button>
                  <button type="button" role="menuitem" @click="dispatchCreatorCrawlScope('single_board')"
                          class="w-full text-left px-3 py-2 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 transition cursor-pointer">
                    <div class="text-xs font-semibold text-slate-900 dark:text-slate-100">Single Board</div>
                    <div class="text-[11px] text-slate-500 dark:text-slate-400">Open Boards Intelligence to crawl one board</div>
                  </button>
                  <button type="button" role="menuitem" @click="dispatchCreatorCrawlScope('selected_boards')"
                          class="w-full text-left px-3 py-2 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 transition cursor-pointer">
                    <div class="flex items-center justify-between gap-2">
                      <span class="text-xs font-semibold text-slate-900 dark:text-slate-100" x-text="'Selected Boards (' + selectedBoardIds.length + ')'">Selected Boards (0)</span>
                    </div>
                    <div class="text-[11px] text-slate-500 dark:text-slate-400">Crawl checked boards via board IDs</div>
                  </button>
                </div>
              </div>
            </div>
          </div>

          <!-- Calm Profile Header Card -->
          <div class="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 sm:p-6">
            <div class="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
              <div class="flex items-start gap-4 min-w-0">
                <template x-if="safeImg(activeCreator.avatar_url)">
                  <img :src="safeImg(activeCreator.avatar_url)" alt="" class="h-14 w-14 rounded-2xl object-cover border border-slate-200 dark:border-slate-800 shrink-0 bg-slate-100 dark:bg-slate-800" />
                </template>
                <template x-if="!safeImg(activeCreator.avatar_url)">
                  <div class="h-14 w-14 rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 flex items-center justify-center font-bold text-lg shrink-0"
                       x-text="cleanHandle(activeCreator.username).slice(0, 1).toUpperCase() || '?'"></div>
                </template>

                <div class="space-y-1 min-w-0">
                  <div class="flex flex-wrap items-center gap-2">
                    <h1 class="text-xl sm:text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100 truncate"
                        x-text="decodeText(activeCreator.display_name || cleanHandle(activeCreator.username))"></h1>
                    <template x-if="activeCreatorDetail?.profile?.website_domain && hasOfficialDomainInStudio()">
                      <a :href="'/domains/' + encodeURIComponent(activeCreatorDetail.profile.website_domain)"
                         class="inline-flex items-center gap-1 rounded-lg bg-slate-100 dark:bg-slate-800 px-2.5 py-0.5 text-[11px] font-mono tabular-nums font-medium text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 hover:bg-slate-200 dark:hover:bg-slate-700 transition">
                        <i data-lucide="globe" class="w-3 h-3 shrink-0" aria-hidden="true"></i>
                        <span x-text="activeCreatorDetail.profile.website_domain"></span>
                        <span x-show="activeCreatorDetail.profile.verified_domain" class="text-slate-500 dark:text-slate-400">· Verified</span>
                      </a>
                    </template>
                    <template x-if="activeCreatorDetail?.profile?.website_domain && !hasOfficialDomainInStudio()">
                      <a :href="safeUrl(activeCreatorDetail?.profile?.website_url || ('https://' + activeCreatorDetail.profile.website_domain))"
                         target="_blank" rel="noopener noreferrer"
                         class="inline-flex items-center gap-1 rounded-lg bg-slate-100 dark:bg-slate-800 px-2.5 py-0.5 text-[11px] font-mono tabular-nums font-medium text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 hover:bg-slate-200 dark:hover:bg-slate-700 transition">
                        <i data-lucide="globe" class="w-3 h-3 shrink-0" aria-hidden="true"></i>
                        <span x-text="activeCreatorDetail.profile.website_domain"></span>
                        <span x-show="activeCreatorDetail.profile.verified_domain" class="text-slate-500 dark:text-slate-400">· Verified</span>
                        <i data-lucide="external-link" class="w-2.5 h-2.5 shrink-0" aria-hidden="true"></i>
                      </a>
                    </template>
                  </div>

                  <div class="flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                    <span class="text-slate-700 dark:text-slate-300" x-text="'@' + cleanHandle(activeCreator.username)"></span>
                    <span>·</span>
                    <span x-text="'Last Pin: ' + (activeCreatorDetail?.profile?.last_pin_date || '—')"></span>
                    <span>·</span>
                    <span x-text="(activeCreatorBoards.length || activeCreator.total_boards || 0) + ' boards'"></span>
                  </div>

                  <template x-if="activeCreatorDetail?.profile?.bio">
                    <p class="text-xs text-slate-500 dark:text-slate-400 pt-0.5 max-w-2xl line-clamp-2"
                       x-text="decodeText(activeCreatorDetail.profile.bio)"></p>
                  </template>
                </div>
              </div>
            </div>
          </div>

          <!-- 7-Cell Bento Telemetry Ribbon (Account Reach + Catalog Totals) -->
          <div class="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
            <div class="grid grid-cols-2 lg:grid-cols-5 divide-y lg:divide-y-0 lg:divide-x divide-slate-200 dark:divide-slate-800">
              <!-- Cell 1: Total audience (+24h) -->
              <div class="p-4 sm:p-5 flex flex-col justify-between gap-2">
                <div class="flex items-center justify-between gap-2">
                  <span class="text-[11px] uppercase tracking-wider text-slate-500 dark:text-slate-400 font-semibold">Total audience</span>
                  <template x-if="Number(activeCreator.delta_reach_24h ?? activeCreatorDetail?.deltas?.reach?.change ?? 0) > 0">
                    <span class="rounded-md px-1.5 py-0.5 text-[10px] font-semibold font-mono tabular-nums bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400"
                          x-text="'+' + formatNumber(activeCreator.delta_reach_24h ?? activeCreatorDetail?.deltas?.reach?.change) + ' 24h'"></span>
                  </template>
                </div>
                <div>
                  <div class="text-xl sm:text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100 font-mono tabular-nums"
                       x-text="formatCeilingMetric(activeCreator.monthly_reach)"></div>
                  <div class="mt-0.5 text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400"
                       x-text="formatDelta(activeCreator.delta_reach_24h ?? activeCreatorDetail?.deltas?.reach?.change, ' vs prev')"></div>
                </div>
              </div>

              <!-- Cell 2: Impressions -->
              <div class="p-4 sm:p-5 flex flex-col justify-between gap-2">
                <div class="flex items-center justify-between gap-2">
                  <span class="text-[11px] uppercase tracking-wider text-slate-500 dark:text-slate-400 font-semibold">Impressions</span>
                  <template x-if="Number(activeCreator.delta_views_24h ?? activeCreatorDetail?.deltas?.views?.change ?? 0) > 0">
                    <span class="rounded-md px-1.5 py-0.5 text-[10px] font-semibold font-mono tabular-nums bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400"
                          x-text="'+' + formatNumber(activeCreator.delta_views_24h ?? activeCreatorDetail?.deltas?.views?.change) + ' 24h'"></span>
                  </template>
                </div>
                <div>
                  <div class="text-xl sm:text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100 font-mono tabular-nums"
                       x-text="formatCeilingMetric(activeCreator.profile_views)"></div>
                  <div class="mt-0.5 text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400"
                       x-text="formatDelta(activeCreator.delta_views_24h ?? activeCreatorDetail?.deltas?.views?.change, ' vs prev')"></div>
                </div>
              </div>

              <!-- Cell 3: Followers -->
              <div class="p-4 sm:p-5 flex flex-col justify-between gap-2">
                <span class="text-[11px] uppercase tracking-wider text-slate-500 dark:text-slate-400 font-semibold">Followers</span>
                <div>
                  <div class="text-xl sm:text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100 font-mono tabular-nums"
                       x-text="formatNumber(activeCreator.follower_count || 0)"></div>
                  <div class="mt-0.5 text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400"
                       x-text="formatDelta(activeCreatorDetail?.deltas?.followers?.change, ' vs prev')"></div>
                </div>
              </div>

              <!-- Cell 4: Total catalog pins -->
              <div class="p-4 sm:p-5 flex flex-col justify-between gap-2">
                <span class="text-[11px] uppercase tracking-wider text-slate-500 dark:text-slate-400 font-semibold">Total catalog pins</span>
                <div>
                  <div class="text-xl sm:text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100 font-mono tabular-nums"
                       x-text="formatNumber(activeCreator.total_pins || (hasActiveCreatorFullSweep() ? activeCreatorCatalogTotal : 0) || 0)"></div>
                  <div class="mt-0.5 text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400"
                       x-text="hasActiveCreatorFullSweep() ? (formatNumber(activeCreatorCatalogTotal || 0) + ' indexed') : 'Profile total'"></div>
                </div>
              </div>

              <!-- Cell 5: Tracked daily pins -->
              <div class="p-4 sm:p-5 flex flex-col justify-between gap-2 col-span-2 lg:col-span-1">
                <span class="text-[11px] uppercase tracking-wider text-slate-500 dark:text-slate-400 font-semibold">Tracked daily pins</span>
                <div>
                  <div class="text-xl sm:text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100 font-mono tabular-nums"
                       x-text="formatNumber(activeCreatorTrackedPinsTotal || 0)"></div>
                  <button type="button" @click="switchCreatorTab('all_pins'); switchAccountPinsMode('tracked')"
                          class="mt-0.5 text-[11px] font-semibold text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:underline cursor-pointer">
                    View tracked list →
                  </button>
                </div>
              </div>
            </div>
            <!-- Row 2: Full-Sweep Catalog Saves & Catalog Repins KPIs (hidden when unswept) -->
            <div x-show="hasActiveCreatorFullSweep()" class="grid grid-cols-1 sm:grid-cols-2 divide-y sm:divide-y-0 sm:divide-x divide-slate-200 dark:divide-slate-800 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60">
              <!-- Cell 6: Total Catalog Saves -->
              <div class="p-4 sm:p-5 flex flex-col justify-between gap-2">
                <div class="flex items-center justify-between gap-2">
                  <span class="text-[11px] uppercase tracking-wider text-slate-500 dark:text-slate-400 font-semibold">Total Catalog Saves</span>
                  <template x-if="Number(activeCreatorDetail?.engagement?.delta_saves_24h || 0) > 0">
                    <span class="rounded-md px-1.5 py-0.5 text-[10px] font-semibold font-mono tabular-nums bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400"
                          x-text="'+' + formatNumber(activeCreatorDetail.engagement.delta_saves_24h) + ' 24h'"></span>
                  </template>
                </div>
                <div>
                  <div class="text-xl sm:text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100 font-mono tabular-nums"
                       x-text="(activeCreatorDetail?.engagement?.total_catalog_saves ?? activeCreatorDetail?.engagement?.total_saves) != null ? formatNumber(activeCreatorDetail?.engagement?.total_catalog_saves ?? activeCreatorDetail?.engagement?.total_saves) : '—'"></div>
                  <div class="mt-0.5 text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400"
                       x-text="activeCreatorDetail?.engagement?.total_shares != null ? (formatNumber(activeCreatorDetail.engagement.total_shares) + ' shares across indexed catalog') : '—'"></div>
                </div>
              </div>

              <!-- Cell 7: Total Catalog Repins -->
              <div class="p-4 sm:p-5 flex flex-col justify-between gap-2">
                <div class="flex items-center justify-between gap-2">
                  <span class="text-[11px] uppercase tracking-wider text-slate-500 dark:text-slate-400 font-semibold">Total Catalog Repins</span>
                  <template x-if="Number(activeCreatorDetail?.engagement?.delta_repins_24h || 0) > 0">
                    <span class="rounded-md px-1.5 py-0.5 text-[10px] font-semibold font-mono tabular-nums bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400"
                          x-text="'+' + formatNumber(activeCreatorDetail.engagement.delta_repins_24h) + ' 24h'"></span>
                  </template>
                </div>
                <div>
                  <div class="text-xl sm:text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100 font-mono tabular-nums"
                       x-text="(activeCreatorDetail?.engagement?.total_catalog_repins ?? activeCreatorDetail?.engagement?.total_repins) != null ? formatNumber(activeCreatorDetail?.engagement?.total_catalog_repins ?? activeCreatorDetail?.engagement?.total_repins) : '—'"></div>
                  <div class="mt-0.5 text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                    Summed across full-sweep indexed catalog
                  </div>
                </div>
              </div>
            </div>
          </div>

          <!-- Account Studio Monochrome Tab Strip (WAI-ARIA Tablist) -->
          <div class="border-b border-slate-200 dark:border-slate-800 pb-3">
            <div role="tablist" aria-label="Creator Studio sections"
                 class="inline-flex items-center gap-1 p-1 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 overflow-x-auto max-w-full">
              <button type="button" id="creator-tab-overview" role="tab" aria-controls="creator-panel-overview"
                      :aria-selected="activeCreatorTab === 'overview' ? 'true' : 'false'" :tabindex="activeCreatorTab === 'overview' ? 0 : -1"
                      @click="switchCreatorTab('overview')" @keydown="onCreatorTabKeydown($event, 'overview')"
                      class="flex items-center gap-2 px-3.5 py-2 text-xs font-semibold rounded-lg transition cursor-pointer whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                      :class="activeCreatorTab === 'overview' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">
                <i data-lucide="line-chart" class="w-3.5 h-3.5" aria-hidden="true"></i>
                <span>Overview</span>
              </button>

              <button type="button" id="creator-tab-all_pins" role="tab" aria-controls="creator-panel-all_pins"
                      :aria-selected="activeCreatorTab === 'all_pins' ? 'true' : 'false'" :tabindex="activeCreatorTab === 'all_pins' ? 0 : -1"
                      @click="switchCreatorTab('all_pins')" @keydown="onCreatorTabKeydown($event, 'all_pins')"
                      class="flex items-center gap-2 px-3.5 py-2 text-xs font-semibold rounded-lg transition cursor-pointer whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                      :class="activeCreatorTab === 'all_pins' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">
                <i data-lucide="list" class="w-3.5 h-3.5" aria-hidden="true"></i>
                <span>Account Pins</span>
                <span class="px-1.5 py-0.5 rounded text-[10px] font-mono tabular-nums"
                      :class="activeCreatorTab === 'all_pins' ? 'bg-white/15 text-white dark:bg-slate-900/15 dark:text-slate-900' : 'bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300'"
                      x-text="formatNumber(activeCreatorCatalogTotal || activeCreatorAllPinsTotal || 0)"></span>
              </button>

              <button type="button" id="creator-tab-top_urls" role="tab" aria-controls="creator-panel-top_urls"
                      :aria-selected="activeCreatorTab === 'top_urls' ? 'true' : 'false'" :tabindex="activeCreatorTab === 'top_urls' ? 0 : -1"
                      x-show="externalUrlsCount > 0" @click="switchCreatorTab('top_urls')" @keydown="onCreatorTabKeydown($event, 'top_urls')"
                      class="flex items-center gap-2 px-3.5 py-2 text-xs font-semibold rounded-lg transition cursor-pointer whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                      :class="activeCreatorTab === 'top_urls' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">
                <i data-lucide="link" class="w-3.5 h-3.5" aria-hidden="true"></i>
                <span>Website Links</span>
                <span class="px-1.5 py-0.5 rounded text-[10px] font-mono tabular-nums"
                      :class="activeCreatorTab === 'top_urls' ? 'bg-white/15 text-white dark:bg-slate-900/15 dark:text-slate-900' : 'bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300'"
                      x-text="formatNumber(externalUrlsCount)"></span>
              </button>

              <button type="button" id="creator-tab-boards" role="tab" aria-controls="creator-panel-boards"
                      :aria-selected="activeCreatorTab === 'boards' ? 'true' : 'false'" :tabindex="activeCreatorTab === 'boards' ? 0 : -1"
                      @click="switchCreatorTab('boards')" @keydown="onCreatorTabKeydown($event, 'boards')"
                      class="flex items-center gap-2 px-3.5 py-2 text-xs font-semibold rounded-lg transition cursor-pointer whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                      :class="activeCreatorTab === 'boards' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">
                <i data-lucide="layout-grid" class="w-3.5 h-3.5" aria-hidden="true"></i>
                <span>Boards Intelligence</span>
                <span class="px-1.5 py-0.5 rounded text-[10px] font-mono tabular-nums"
                      :class="activeCreatorTab === 'boards' ? 'bg-white/15 text-white dark:bg-slate-900/15 dark:text-slate-900' : 'bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300'"
                      x-text="activeCreatorBoards.length || activeCreator.total_boards || 0"></span>
              </button>
            </div>
          </div>

${renderCreatorsProfileOverview()}

${renderCreatorsProfilePins()}

${renderCreatorsProfileUrls()}

${renderCreatorsProfileBoards()}

        </div>
      </template>
    </div>

${renderCreatorsAssignModal()}
`;
}

function renderCreatorsAssignModal() {
  return `  <!-- Modal: Assign Existing Creators to Campaign -->
  <div x-show="isAssignExistingCreatorModalOpen" x-cloak
       class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/60 backdrop-blur-xs"
       @keydown.escape.window="closeAssignExistingCreatorModal()">
    <div class="relative w-full max-w-xl rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-2xl p-5 space-y-4 max-h-[85vh] flex flex-col"
         role="dialog" aria-modal="true" aria-label="Assign Creators to Campaign"
         @click.outside="closeAssignExistingCreatorModal()">
      <div class="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-3 shrink-0">
        <div class="flex items-center gap-2.5">
          <div class="h-9 w-9 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 flex items-center justify-center">
            <i data-lucide="user-check" class="w-4 h-4" aria-hidden="true"></i>
          </div>
          <div>
            <h3 class="text-sm font-semibold text-slate-900 dark:text-slate-100">Assign Creators to Campaign</h3>
            <p class="text-xs text-slate-500 dark:text-slate-400">Link creators from your catalog to monitor in this campaign.</p>
          </div>
        </div>
        <button type="button" @click="closeAssignExistingCreatorModal()" aria-label="Close assign creators modal"
                class="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition cursor-pointer">
          <i data-lucide="x" class="w-4 h-4" aria-hidden="true"></i>
        </button>
      </div>

      <div class="relative shrink-0">
        <i data-lucide="search" class="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" aria-hidden="true"></i>
        <input type="text" x-model="assignCreatorSearch" @input.debounce.250ms="fetchAssignCatalogCreators(assignCreatorSearch)"
               aria-label="Search creators catalog"
               placeholder="Search creators by username or display name..."
               class="w-full pl-9 pr-3 py-2 text-xs rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-500" />
      </div>

      <div class="flex-1 overflow-y-auto space-y-2 pr-1 min-h-[220px]">
        <template x-if="isAssignExistingCreatorModalOpen && isLoadingAssignCatalog">
          <div class="py-8 text-center text-xs text-slate-500 dark:text-slate-400 font-mono">Loading creator catalog...</div>
        </template>
        <template x-if="isAssignExistingCreatorModalOpen && !isLoadingAssignCatalog">
          <div class="space-y-2">
            <template x-for="c in (assignCatalogCreators || []).filter(comp => !assignCreatorSearch.trim() || (comp.username && comp.username.toLowerCase().includes(assignCreatorSearch.toLowerCase().replace('@', ''))) || (comp.display_name && comp.display_name.toLowerCase().includes(assignCreatorSearch.toLowerCase()))).slice(0, 100)" :key="c.id || c.username">
              <div class="p-2.5 rounded-xl border border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3 hover:bg-slate-50 dark:hover:bg-slate-800/50 transition">
                <div class="flex items-center gap-2.5 min-w-0">
                  <template x-if="safeImg(c.avatar_url)">
                    <img :src="safeImg(c.avatar_url)" alt="" class="w-8 h-8 rounded-full object-cover shrink-0 border border-slate-200 dark:border-slate-800" />
                  </template>
                  <template x-if="!safeImg(c.avatar_url)">
                    <div class="w-8 h-8 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 flex items-center justify-center font-semibold text-xs shrink-0">
                      <span x-text="(c.username || '?')[0].toUpperCase()"></span>
                    </div>
                  </template>
                  <div class="min-w-0">
                    <div class="flex items-center gap-1.5 truncate">
                      <span class="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate" x-text="decodeText(c.display_name || c.username)"></span>
                      <span class="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400 truncate" x-text="'@' + cleanHandle(c.username)"></span>
                    </div>
                    <div class="text-[10px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                      <span x-text="formatCeilingMetric(c.monthly_reach) + ' audience'"></span>
                      <span> · </span>
                      <span x-text="formatNumber(c.total_pins || 0) + ' pins'"></span>
                    </div>
                  </div>
                </div>

                <button type="button"
                        @click="assignCreatorToFolder(c.competitor_id || c.id || c.username, scopedFolderId)"
                        class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-semibold transition shrink-0 cursor-pointer"
                        :class="isCreatorInFolder(c.competitor_id || c.id || c.username, scopedFolderId)
                          ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                          : 'bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-800'">
                  <span x-show="isCreatorInFolder(c.competitor_id || c.id || c.username, scopedFolderId)" class="inline-flex items-center gap-1">
                    <i data-lucide="check" class="w-3 h-3" aria-hidden="true"></i>
                    <span>Linked</span>
                  </span>
                  <span x-show="!isCreatorInFolder(c.competitor_id || c.id || c.username, scopedFolderId)" class="inline-flex items-center gap-1">
                    <i data-lucide="plus" class="w-3 h-3" aria-hidden="true"></i>
                    <span>Link</span>
                  </span>
                </button>
              </div>
            </template>
            <div x-show="!assignCatalogCreators || assignCatalogCreators.length === 0" class="py-8 text-center text-xs text-slate-500 dark:text-slate-400">
              No matching creators found in catalog.
            </div>
          </div>
        </template>
      </div>

      <div class="flex items-center justify-between border-t border-slate-200 dark:border-slate-800 pt-3 shrink-0">
        <span class="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums" x-text="((folderCreatorMap[scopedFolderId] ? folderCreatorMap[scopedFolderId].size : (scopedFolderCreatorIds ? scopedFolderCreatorIds.size : 0)) || 0) + ' creators linked'"></span>
        <button type="button" @click="closeAssignExistingCreatorModal()"
                class="px-3.5 py-1.5 rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold transition cursor-pointer">
          Done
        </button>
      </div>
    </div>
  </div>`;
}
