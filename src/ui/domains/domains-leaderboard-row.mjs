/**
 * Domain Radar Leaderboard — 6-Column Data Row Template
 * (`src/ui/domains/domains-leaderboard-row.mjs`)
 *
 * Extracted leaf module keeping `domains-leaderboard-view.mjs` strictly < 300 LOC.
 * Enforces 6 columns, honest `—` velocity & linkless multiplier rendering, zero
 * opportunity-score / dead-traffic clutter, and deterministic Zero-404 creator routing.
 */

export function getDomainsLeaderboardRowHtml() {
  return `            <!-- Data Rows (6 Columns) -->
            <template x-for="(d, idx) in visibleDomains()" :key="d.domain">
              <tr @click="openDossier(d.domain)"
                  class="hover:bg-slate-50 dark:hover:bg-slate-800/50 cursor-pointer transition-colors group">
                <!-- 1. Rank & Domain -->
                <td class="py-3 px-4 align-top">
                  <div class="flex items-start gap-2.5">
                    <span class="text-slate-400 dark:text-slate-500 font-mono tabular-nums text-[11px] w-6 shrink-0 pt-0.5" x-text="((currentPage - 1) * limit) + idx + 1"></span>
                    <template x-if="isOrganicDomain(d.domain)">
                      <span class="w-5 h-5 rounded-md shrink-0 bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 flex items-center justify-center mt-0.5" title="Linkless Organic Uploads">
                        <i data-lucide="layers" class="w-3 h-3" aria-hidden="true"></i>
                      </span>
                    </template>
                    <template x-if="!isOrganicDomain(d.domain)">
                      <img :src="'https://www.google.com/s2/favicons?domain=' + encodeURIComponent(d.domain) + '&sz=32'"
                           alt=""
                           class="w-4 h-4 rounded shrink-0 bg-slate-200 dark:bg-slate-700 mt-0.5"
                           loading="lazy"
                           onerror="this.onerror=null; this.style.display='none'">
                    </template>
                    <div class="flex flex-col min-w-0">
                      <div class="flex items-center gap-1.5 flex-wrap">
                        <a :href="getDomainDossierHref(d.domain)"
                           @click.stop="onOpenDossierLinkClick($event, d.domain)"
                           class="font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 truncate max-w-[200px] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 rounded"
                           x-text="d.domain"></a>
                        <template x-if="!isOrganicDomain(d.domain)">
                          <a :href="safeUrl('https://' + d.domain)"
                             target="_blank"
                             rel="noopener noreferrer"
                             @click.stop
                             aria-label="Visit website in new tab"
                             class="text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 inline-flex shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 rounded"
                             title="Visit website in new tab">
                            <i data-lucide="arrow-up-right" class="w-3.5 h-3.5" aria-hidden="true"></i>
                          </a>
                        </template>
                      </div>
                      <div class="flex items-center gap-1.5 flex-wrap text-[10px] text-slate-500 dark:text-slate-400 font-mono tabular-nums mt-0.5">
                        <template x-if="isOrganicDomain(d.domain)">
                          <span class="font-semibold text-slate-600 dark:text-slate-300">Organic / Linkless</span>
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
                                        class="hover:text-slate-900 dark:hover:text-slate-100 transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 rounded"
                                        title="Re-check WHOIS">
                                  <i data-lucide="refresh-cw" class="w-2.5 h-2.5" :class="{ 'animate-spin': enrichingDomains[d.domain] }" aria-hidden="true"></i>
                                </button>
                              </span>
                            </template>
                            <template x-if="(d.age_years === null || d.age_years === undefined) && d.age_status !== 'failed'">
                              <button type="button" @click.stop="enrichAge(d.domain)"
                                      :disabled="enrichingDomains[d.domain]"
                                      class="hover:text-slate-900 dark:hover:text-slate-100 underline font-medium transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 rounded">
                                <span x-text="enrichingDomains[d.domain] ? 'Checking...' : 'Check WHOIS'"></span>
                              </button>
                            </template>
                            <span class="text-slate-300 dark:text-slate-700" aria-hidden="true">&middot;</span>
                            <span x-text="formatNumber(d.unique_urls || 0) + ' URLs'"></span>
                          </div>
                        </template>
                      </div>
                    </div>
                  </div>
                </td>

                <!-- 2. Ad Network -->
                <td class="py-3 px-4 align-top">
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
                          <template x-if="hasValidAdNetworkSwitch(d)">
                            <span class="px-1.5 py-0.5 rounded text-[9px] font-mono tabular-nums font-semibold bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700 shrink-0"
                                  :title="'Switched from ' + d.previous_ad_network + (d.ad_switched_at ? ' on ' + d.ad_switched_at.slice(0, 10) : '')"
                                  x-text="'Ex-' + capitalize(d.previous_ad_network)"></span>
                          </template>
                          <button type="button" @click.stop="enrichAd(d.domain, true)" aria-label="Re-scan ads.txt"
                                  :disabled="enrichingAds[d.domain]"
                                  class="p-0.5 rounded opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                                  title="Re-scan ads.txt">
                            <i data-lucide="refresh-cw" class="w-3 h-3" :class="{ 'animate-spin': enrichingAds[d.domain] }" aria-hidden="true"></i>
                          </button>
                        </div>
                      </template>
                      <template x-if="!d.ad_network || d.ad_network === 'unchecked'">
                        <button type="button" @click.stop="enrichAd(d.domain)"
                                :disabled="enrichingAds[d.domain]"
                                class="px-2 py-1 rounded-lg bg-slate-50 hover:bg-slate-100 dark:bg-slate-950 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 text-[10px] font-mono tabular-nums border border-slate-200 dark:border-slate-800 transition inline-flex items-center gap-1 disabled:opacity-60 w-fit cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
                          <i data-lucide="dollar-sign" class="w-3 h-3" :class="{ 'animate-spin': enrichingAds[d.domain] }" aria-hidden="true"></i>
                          <span x-text="enrichingAds[d.domain] ? 'Checking...' : 'Check Ads'">Check Ads</span>
                        </button>
                      </template>
                    </div>
                  </template>
                </td>

                <!-- 3. Pins & Multiplier -->
                <td class="py-3 px-4 align-top font-mono tabular-nums">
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
                <td class="py-3 px-4 align-top">
                  <template x-if="d.active_serp_pins > 0 || d.displaced_pins > 0">
                    <div class="flex flex-col gap-1 font-mono tabular-nums">
                      <div class="flex items-center gap-2 text-[11px] flex-wrap">
                        <span class="text-slate-700 dark:text-slate-300 font-semibold" title="Deduplicated Dual-SERP Active Pins (Auth + Guest)" x-text="formatNumber(d.active_serp_pins || 0) + ' active'"></span>
                        <span class="inline-flex items-center gap-0.5 text-slate-900 dark:text-slate-100 font-bold" title="Top 3 Pins"><i data-lucide="award" class="w-3 h-3 shrink-0 text-slate-500 dark:text-slate-400" aria-hidden="true"></i><span x-text="d.top3_pins"></span></span>
                        <span class="inline-flex items-center gap-0.5 text-slate-700 dark:text-slate-300 font-semibold" title="Top 10 Pins"><i data-lucide="target" class="w-3 h-3 shrink-0 text-slate-400" aria-hidden="true"></i><span x-text="d.top10_pins"></span></span>
                        <template x-if="d.displaced_pins > 0">
                          <span class="inline-flex items-center gap-0.5 text-slate-500 dark:text-slate-400 font-semibold" :title="'Displaced Vault: ' + d.decay_rate_pct + '%'"><i data-lucide="trending-down" class="w-3 h-3 shrink-0" aria-hidden="true"></i><span x-text="d.displaced_pins"></span></span>
                        </template>
                      </div>
                      <div class="text-[10px] text-slate-500 dark:text-slate-400 flex items-center gap-2">
                        <span x-text="'Avg #' + (d.avg_rank || '—')"></span>
                        <span class="text-slate-300 dark:text-slate-700" aria-hidden="true">|</span>
                        <span class="text-slate-700 dark:text-slate-300 font-semibold" x-text="'Vis: ' + formatNumber(d.visibility_score || 0)"></span>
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

                <!-- 5. Saves & Total Daily Velocity -->
                <td class="py-3 px-4 align-top font-mono tabular-nums">
                  <div class="flex flex-col gap-1">
                    <div class="flex items-center gap-1">
                      <span class="font-bold text-slate-900 dark:text-slate-100" x-text="formatNumber(d.total_saves)"></span>
                      <span class="text-slate-500 dark:text-slate-400 text-[10px]">saves</span>
                    </div>
                    <span class="inline-flex items-center text-[10px] font-semibold px-1.5 py-0.5 rounded w-fit"
                          :class="(getRowDailyVelocity(d) != null && getRowDailyVelocity(d) > 0) ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400'"
                          :title="getRowDailyVelocity(d) == null ? 'Daily save velocity pending post-anchor measurement' : 'Workspace-anchored Total Daily Velocity'"
                          x-text="formatVelocity(getRowDailyVelocity(d))"></span>
                  </div>
                </td>

                <!-- 6. Creators & Actions -->
                <td class="py-3 px-4 align-top">
                  <div class="flex flex-col gap-2 min-w-[260px]">
                    <div class="flex flex-col gap-1">
                      <!-- Surface 1: Verified Official Owner -->
                      <template x-if="hasVerifiedOfficialOwner(d)">
                        <div data-testid="domain-verified-owner" class="flex items-center gap-1 flex-wrap">
                          <span class="inline-flex items-center px-1.5 py-0.2 rounded text-[9.5px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-400 dark:border-emerald-900">Verified Owner &middot; Claimed</span>
                          <a :href="getCreatorNavHref(getVerifiedOfficialOwner(d).username, d, 'owner')"
                             :target="isCreatorExternalNav(getVerifiedOfficialOwner(d).username, d, 'owner') ? '_blank' : null"
                             :rel="isCreatorExternalNav(getVerifiedOfficialOwner(d).username, d, 'owner') ? 'noopener noreferrer' : null"
                             @click.stop
                             class="text-[10.5px] font-mono font-semibold text-emerald-700 dark:text-emerald-400 hover:underline truncate max-w-[130px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 rounded"
                             :title="getVerifiedOfficialOwner(d).full_name || ('Official owner @' + getVerifiedOfficialOwner(d).username)"
                             x-text="'@' + getVerifiedOfficialOwner(d).username"></a>
                          <template x-if="isCreatorPersonal(getVerifiedOfficialOwner(d).username, d, 'owner')">
                            <span class="inline-flex items-center px-1.5 py-0.2 rounded text-[9px] font-sans font-semibold bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700">Personal Account</span>
                          </template>
                          <template x-if="!isCreatorPersonal(getVerifiedOfficialOwner(d).username, d, 'owner')">
                            <button type="button"
                                    @click.stop="openCreatorVisualFeed(getVerifiedOfficialOwner(d).username, { domain: d.domain })"
                                    :aria-label="'Quick Peek 50 pins for @' + getVerifiedOfficialOwner(d).username"
                                    class="px-1.5 py-0.2 rounded text-[9.5px] font-sans font-semibold bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">Quick Peek 50</button>
                          </template>
                          <template x-if="!isCreatorPersonal(getVerifiedOfficialOwner(d).username, d, 'owner')">
                            <button type="button"
                                    @click.stop="toggleWatchlistCreator(getVerifiedOfficialOwner(d).username)"
                                    :disabled="Boolean(watchlistBusy['creator:' + normalizeWatchCreator(getVerifiedOfficialOwner(d).username)])"
                                    :aria-pressed="isCreatorWatchlisted(getVerifiedOfficialOwner(d).username)"
                                    class="px-1.5 py-0.2 rounded text-[9.5px] font-sans font-semibold border transition cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                                    :class="isCreatorWatchlisted(getVerifiedOfficialOwner(d).username) ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100' : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 border-emerald-200 dark:border-emerald-900 hover:bg-slate-100 dark:hover:bg-slate-800'"
                                    x-text="isCreatorWatchlisted(getVerifiedOfficialOwner(d).username) ? 'Watchlisted' : '+ Watchlist'"></button>
                          </template>
                          <template x-if="canTrackCreatorInline(getVerifiedOfficialOwner(d).username, d, 'owner')">
                            <button type="button"
                                    @click.stop="handleTrackCreatorClick(getVerifiedOfficialOwner(d).username, { domain: d.domain })"
                                    :disabled="Boolean(trackCreatorBusy[cleanHandle(getVerifiedOfficialOwner(d).username).toLowerCase()])"
                                    class="px-1.5 py-0.2 rounded text-[9.5px] font-sans font-semibold bg-slate-900 hover:bg-slate-800 text-white dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white transition cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">+ Track Creator</button>
                          </template>
                        </div>
                      </template>

                      <!-- Shared Multi-Tenant Platform Indicator -->
                      <template x-if="isSharedHostDomain(d)">
                        <span data-testid="domain-shared-host-badge" class="inline-flex items-center px-1.5 py-0.2 rounded text-[9.5px] font-medium bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700 w-fit">Shared Platform</span>
                      </template>

                      <!-- Surface 2: Non-Owner Contributing Creators -->
                      <div class="flex items-center gap-1 flex-wrap">
                        <template x-for="acc in getLeaderboardSampleAccounts(d)" :key="acc">
                          <span class="inline-flex items-center gap-1 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded px-1.5 py-0.2">
                            <a :href="getCreatorNavHref(acc, d, 'sample')"
                               :target="isCreatorExternalNav(acc, d, 'sample') ? '_blank' : null"
                               :rel="isCreatorExternalNav(acc, d, 'sample') ? 'noopener noreferrer' : null"
                               @click.stop
                               class="text-[10px] font-mono tabular-nums text-slate-700 dark:text-slate-300 hover:underline truncate max-w-[110px]"
                               x-text="'@' + acc"></a>
                            <template x-if="isCreatorPersonal(acc, d, 'sample')">
                              <span class="text-[9px] font-sans font-semibold text-slate-500 dark:text-slate-400">Personal Account</span>
                            </template>
                            <template x-if="!isCreatorPersonal(acc, d, 'sample')">
                              <button type="button"
                                      @click.stop="openCreatorVisualFeed(acc, { domain: d.domain })"
                                      :aria-label="'Quick Peek 50 pins for @' + acc"
                                      title="Quick Peek 50"
                                      class="text-[9px] font-sans font-semibold text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white px-1 rounded bg-slate-100 dark:bg-slate-800 transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">Peek 50</button>
                            </template>
                            <template x-if="canTrackCreatorInline(acc, d, 'sample')">
                              <button type="button"
                                      @click.stop="handleTrackCreatorClick(acc, { domain: d.domain })"
                                      :disabled="Boolean(trackCreatorBusy[cleanHandle(acc).toLowerCase()])"
                                      :aria-label="'Track creator @' + acc"
                                      title="Track Creator"
                                      class="text-[9px] font-sans font-semibold px-1 rounded bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 hover:opacity-90 transition cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">+ Track</button>
                            </template>
                          </span>
                        </template>
                        <template x-if="getRemainingSampleAccountsCount(d) > 0">
                          <span class="text-[10px] text-slate-500 dark:text-slate-400 font-mono tabular-nums" x-text="'+' + getRemainingSampleAccountsCount(d)"></span>
                        </template>
                      </div>
                    </div>

                    <!-- Domain Actions Row -->
                    <div class="flex items-center justify-end gap-1.5 flex-wrap">
                      <template x-if="!isOrganicDomain(d.domain)">
                        <button type="button"
                                @click.stop="toggleWatchlistDomain(d.domain)"
                                :disabled="Boolean(watchlistBusy['domain:' + normalizeWatchDomain(d.domain)])"
                                :aria-pressed="isDomainWatchlisted(d.domain)"
                                class="px-2 py-1 rounded-lg text-[11px] font-semibold transition inline-flex items-center gap-1 cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                                :class="isDomainWatchlisted(d.domain) ? 'bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white' : 'bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700'"
                                :title="isDomainWatchlisted(d.domain) ? 'Remove domain from Watchlist' : 'Add domain to Watchlist'">
                          <span x-show="isDomainWatchlisted(d.domain)" class="inline-flex items-center"><i data-lucide="check" class="w-3 h-3 shrink-0" aria-hidden="true"></i></span>
                          <span x-show="!isDomainWatchlisted(d.domain)" class="inline-flex items-center"><i data-lucide="plus" class="w-3 h-3 shrink-0" aria-hidden="true"></i></span>
                          <span x-text="isDomainWatchlisted(d.domain) ? 'Watchlisted' : 'Watchlist'"></span>
                        </button>
                      </template>
                      <template x-if="!isOrganicDomain(d.domain) && (scopedFolderId || selectedFolderId)">
                        <button type="button" @click.stop="togglePinDomain(d.domain)"
                                :aria-pressed="pinnedDomains.has((d.domain || '').toLowerCase())"
                                class="px-2 py-1 rounded-lg text-[11px] font-semibold transition inline-flex items-center gap-1 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                                :class="pinnedDomains.has((d.domain || '').toLowerCase()) ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'bg-slate-50 hover:bg-slate-100 dark:bg-slate-950 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-800'"
                                :title="pinnedDomains.has((d.domain || '').toLowerCase()) ? 'Unpin domain from campaign' : 'Pin domain to campaign'">
                          <i data-lucide="pin" class="w-3 h-3 shrink-0" aria-hidden="true"></i>
                          <span x-text="pinnedDomains.has((d.domain || '').toLowerCase()) ? 'Pinned' : 'Pin'"></span>
                        </button>
                      </template>
                      <a :href="getDomainDossierHref(d.domain)"
                         @click.stop="onOpenDossierLinkClick($event, d.domain)"
                         class="px-2.5 py-1 rounded-lg bg-slate-900 hover:bg-slate-800 text-white dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-[11px] font-semibold transition inline-flex items-center gap-1 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
                        <span>Dossier</span>
                        <i data-lucide="arrow-right" class="w-3 h-3 shrink-0" aria-hidden="true"></i>
                      </a>
                    </div>
                  </div>
                </td>
              </tr>
            </template>`;
}
