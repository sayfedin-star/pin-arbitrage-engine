/**
 * Pin Details UI — Tab 1: Intelligence Asymmetric Bento
 * (`src/ui/pin-details/view-intelligence.mjs`, <= 320 LOC)
 *
 * Row 1 (xl:grid-cols-12 -> 7 / 5): Creator Summary Card (`data-testid="creator-db-metrics"`) + Domain Summary Card.
 * Row 2 (xl:grid-cols-12 -> 5 / 7): Compact Non-Empty-Only SEO & Signals + Reactions & Visual Signals.
 * Zero duplicate metadata, zero Raw Telemetry JSON, zero affiliate_networks.
 */

export function getPinDetailsIntelligenceHtml() {
  return `
        <!-- TAB 1: INTELLIGENCE ASYMMETRIC BENTO -->
        <div
          id="pin-panel-intelligence"
          role="tabpanel"
          aria-labelledby="pin-tab-intelligence"
          x-show="activeTab === 'intelligence'"
          class="space-y-4"
        >
          <div class="grid grid-cols-1 xl:grid-cols-12 gap-4">

            <!-- ROW 1 LEFT (7/12): CREATOR SUMMARY BENTO CARD -->
            <section
              data-testid="creator-db-metrics"
              class="xl:col-span-7 p-5 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-xs flex flex-col justify-between gap-4 text-xs"
            >
              <div class="flex items-start justify-between gap-3 flex-wrap">
                <div class="flex items-center gap-3 min-w-0">
                  <template x-if="dossier?.creator_summary?.avatar_url">
                    <img
                      :src="safeUrl(dossier.creator_summary.avatar_url)"
                      :alt="decodeText(dossier?.creator_summary?.display_name || getCreatorUsername() || 'Creator')"
                      loading="lazy"
                      class="w-10 h-10 rounded-full object-cover border border-slate-200 dark:border-slate-700 shrink-0 bg-slate-100 dark:bg-slate-800"
                    />
                  </template>
                  <template x-if="!dossier?.creator_summary?.avatar_url">
                    <div class="w-10 h-10 rounded-full border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 font-semibold text-sm flex items-center justify-center shrink-0 uppercase" x-text="(getCreatorUsername() || '?').slice(0, 1)"></div>
                  </template>
                  <div class="min-w-0">
                    <div class="flex items-center gap-1.5 flex-wrap">
                      <span class="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate" x-text="decodeText(dossier?.creator_summary?.display_name || (getCreatorUsername() ? ('@' + getCreatorUsername()) : 'Unattributed Creator'))"></span>
                      <template x-if="dossier?.creator_summary?.is_verified_merchant">
                        <span class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-[10px] font-semibold text-slate-700 dark:text-slate-300">Verified</span>
                      </template>
                      <span
                        class="inline-flex items-center px-2 py-0.5 rounded-md text-[10px] font-mono uppercase tracking-wider border"
                        :class="dossier?.creator_summary?.watchlist_status === 'full_sweep'
                          ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100'
                          : 'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700'"
                        x-text="formatWatchlistStatusLabel(dossier?.creator_summary?.watchlist_status)"
                      ></span>
                    </div>
                    <div class="flex items-center gap-2 mt-0.5 flex-wrap text-[11px] text-slate-500 dark:text-slate-400">
                      <template x-if="getCreatorUsername()">
                        <span class="font-mono" x-text="'@' + getCreatorUsername()"></span>
                      </template>
                      <template x-if="dossier?.creator_summary?.website_url">
                        <a
                          :href="safeUrl(dossier.creator_summary.website_url)"
                          target="_blank"
                          rel="noopener noreferrer"
                          class="font-mono text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white hover:underline inline-flex items-center gap-1 truncate max-w-[200px]"
                          x-text="dossier.creator_summary.website_domain || dossier.creator_summary.website_url.replace(/^https?:\\/\\//i, '')"
                        ></a>
                      </template>
                    </div>
                  </div>
                </div>

                <div class="flex items-center gap-1.5 shrink-0">
                  <template x-if="getCreatorUsername()">
                    <div class="flex items-center gap-1.5">
                      <button
                        type="button"
                        @click="toggleCreatorWatchlist(getCreatorUsername())"
                        :disabled="isCreatorWatchlistBusy"
                        :aria-pressed="isCreatorWatchlisted ? 'true' : 'false'"
                        :class="isCreatorWatchlisted
                          ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100'
                          : 'bg-slate-50 hover:bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-200 dark:border-slate-700'"
                        class="px-2.5 py-1 rounded-lg text-[11px] font-semibold border transition cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                        x-text="isCreatorWatchlistBusy ? 'Saving...' : (isCreatorWatchlisted ? 'Watchlisted' : '+ Watchlist')"
                      ></button>
                      <a
                        :href="getCreatorProfileUrl()"
                        class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 text-[11px] font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                      >
                        <span>Creator Studio</span>
                        <i data-lucide="arrow-up-right" class="w-3 h-3" aria-hidden="true"></i>
                      </a>
                    </div>
                  </template>
                </div>
              </div>

              <template x-if="dossier?.creator_summary?.bio">
                <p class="text-xs text-slate-600 dark:text-slate-300 leading-relaxed line-clamp-2" x-text="decodeText(dossier.creator_summary.bio)"></p>
              </template>

              <template x-if="dossier?.creator_summary?.is_owned">
                <div class="space-y-3">
                  <div class="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 overflow-hidden">
                    <div class="grid grid-cols-2 sm:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-slate-200 dark:divide-slate-800">
                      <div class="p-3">
                        <div class="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Total audience</div>
                        <div class="text-base font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-0.5" x-text="formatCreatorMetric(dossier?.creator_summary?.total_audience)"></div>
                        <div class="text-[10.5px] font-mono tabular-nums mt-0.5" :class="(dossier?.creator_summary?.delta_reach_24h || 0) > 0 ? 'text-emerald-700 dark:text-emerald-400 font-semibold' : 'text-slate-500 dark:text-slate-400'" x-text="formatSignedDelta(dossier?.creator_summary?.delta_reach_24h, ' 24h')"></div>
                      </div>
                      <div class="p-3">
                        <div class="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Impressions</div>
                        <div class="text-base font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-0.5" x-text="formatCreatorMetric(dossier?.creator_summary?.impressions)"></div>
                        <div class="text-[10.5px] font-mono tabular-nums mt-0.5" :class="(dossier?.creator_summary?.delta_views_24h || 0) > 0 ? 'text-emerald-700 dark:text-emerald-400 font-semibold' : 'text-slate-500 dark:text-slate-400'" x-text="formatSignedDelta(dossier?.creator_summary?.delta_views_24h, ' 24h')"></div>
                      </div>
                      <div class="p-3">
                        <div class="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Followers</div>
                        <div class="text-base font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-0.5" x-text="formatCreatorMetric(dossier?.creator_summary?.follower_count)"></div>
                        <div class="text-[10.5px] font-mono tabular-nums mt-0.5" :class="(dossier?.creator_summary?.delta_followers_24h || 0) > 0 ? 'text-emerald-700 dark:text-emerald-400 font-semibold' : 'text-slate-500 dark:text-slate-400'" x-text="formatSignedDelta(dossier?.creator_summary?.delta_followers_24h, ' 24h')"></div>
                      </div>
                      <div class="p-3">
                        <div class="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Total pins</div>
                        <div class="text-base font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-0.5" x-text="formatCreatorMetric(dossier?.creator_summary?.total_pins)"></div>
                        <div class="text-[10.5px] font-mono tabular-nums mt-0.5" :class="(dossier?.creator_summary?.delta_pins_24h || 0) > 0 ? 'text-emerald-700 dark:text-emerald-400 font-semibold' : 'text-slate-500 dark:text-slate-400'" x-text="formatSignedDelta(dossier?.creator_summary?.delta_pins_24h, ' 24h')"></div>
                      </div>
                    </div>
                  </div>

                  <div class="flex items-center justify-between gap-2 flex-wrap text-[11px] font-mono tabular-nums text-slate-600 dark:text-slate-300 pt-1 border-t border-slate-100 dark:border-slate-800">
                    <span>
                      Workspace pins:
                      <strong class="text-slate-900 dark:text-slate-100" x-text="formatNumber(dossier?.creator_summary?.workspace_held_pins ?? 0)"></strong>
                      held ·
                      <strong class="text-slate-900 dark:text-slate-100" x-text="formatNumber(dossier?.creator_summary?.workspace_tracked_pins ?? 0)"></strong>
                      tracked
                    </span>
                    <span class="flex items-center gap-3 flex-wrap">
                      <template x-if="dossier?.creator_summary?.pin_saves_velocity_24h != null">
                        <span>24h Vel: <strong class="text-slate-900 dark:text-slate-100" x-text="formatNumber(dossier.creator_summary.pin_saves_velocity_24h) + '/d'"></strong></span>
                      </template>
                      <template x-if="dossier?.creator_summary?.total_boards != null">
                        <span>Boards: <strong class="text-slate-900 dark:text-slate-100" x-text="formatNumber(dossier.creator_summary.total_boards)"></strong></span>
                      </template>
                      <template x-if="dossier?.creator_summary?.following_count != null">
                        <span>Following: <strong class="text-slate-900 dark:text-slate-100" x-text="formatNumber(dossier.creator_summary.following_count)"></strong></span>
                      </template>
                    </span>
                  </div>
                </div>
              </template>

              <template x-if="!dossier?.creator_summary?.is_owned">
                <div class="rounded-xl border border-dashed border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/50 p-4 flex items-center justify-between gap-3 flex-wrap">
                  <div class="space-y-0.5">
                    <div class="font-semibold text-slate-800 dark:text-slate-200">Creator Not Tracked in Workspace</div>
                    <p class="text-[11px] text-slate-500 dark:text-slate-400">Add this creator to your Watchlist to sync audience, impressions, follower velocity, and catalog metrics.</p>
                  </div>
                  <template x-if="getCreatorUsername()">
                    <button
                      type="button"
                      @click="toggleCreatorWatchlist(getCreatorUsername())"
                      :disabled="isCreatorWatchlistBusy"
                      class="px-3 py-1.5 rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-[11px] font-semibold transition cursor-pointer shrink-0 disabled:opacity-50"
                      x-text="isCreatorWatchlistBusy ? 'Saving...' : 'Watch Creator'"
                    ></button>
                  </template>
                </div>
              </template>
            </section>

            <!-- ROW 1 RIGHT (5/12): DOMAIN SUMMARY BENTO CARD -->
            <section class="xl:col-span-5 p-5 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-xs flex flex-col justify-between gap-4 text-xs">
              <template x-if="dossier?.domain_summary?.is_linkless">
                <div class="h-full flex flex-col justify-between gap-4">
                  <div class="flex items-center justify-between gap-2">
                    <span class="text-[10.5px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Domain Intelligence</span>
                    <span class="px-2 py-0.5 rounded-md text-[10px] font-mono uppercase bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700">Linkless</span>
                  </div>
                  <div class="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 p-4 space-y-1.5">
                    <div class="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-slate-100">
                      <i data-lucide="image" class="w-4 h-4 text-slate-500 dark:text-slate-400" aria-hidden="true"></i>
                      <span>Uploaded by user</span>
                    </div>
                    <p class="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                      Native Pinterest upload with no external destination URL. Domain rollup, WHOIS age, and ad network signals do not apply.
                    </p>
                  </div>
                  <div class="text-[11px] text-slate-500 dark:text-slate-400 font-mono">Outbound domain: None</div>
                </div>
              </template>

              <template x-if="!dossier?.domain_summary?.is_linkless">
                <div class="space-y-3.5">
                  <div class="flex items-start justify-between gap-2">
                    <div class="min-w-0">
                      <div class="text-[10.5px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Domain Intelligence</div>
                      <a
                        :href="getDomainProfileUrl()"
                        class="text-sm font-bold font-mono text-slate-900 dark:text-slate-100 hover:underline block truncate mt-0.5"
                        x-text="dossier?.domain_summary?.clean_domain || getPinDomain()"
                      ></a>
                    </div>
                    <div class="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        @click="toggleDomainWatchlist(getPinDomain())"
                        :disabled="isDomainWatchlistBusy"
                        :aria-pressed="isDomainWatchlisted ? 'true' : 'false'"
                        :class="isDomainWatchlisted
                          ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100'
                          : 'bg-slate-50 hover:bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-200 dark:border-slate-700'"
                        class="px-2 py-1 rounded-lg text-[10.5px] font-semibold border transition cursor-pointer disabled:opacity-50"
                        x-text="isDomainWatchlistBusy ? 'Saving...' : (isDomainWatchlisted ? 'Watchlisted' : '+ Watchlist')"
                      ></button>
                      <a
                        :href="getDomainProfileUrl()"
                        class="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 text-[10.5px] font-semibold transition"
                      >
                        <span>Studio</span>
                        <i data-lucide="arrow-up-right" class="w-3 h-3" aria-hidden="true"></i>
                      </a>
                    </div>
                  </div>

                  <div class="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 overflow-hidden">
                    <div class="grid grid-cols-3 divide-x divide-slate-200 dark:divide-slate-800">
                      <div class="p-2.5">
                        <div class="text-[9.5px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">WS Pins</div>
                        <div class="text-sm font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-0.5" x-text="formatNumber(dossier?.domain_summary?.total_pins)"></div>
                      </div>
                      <div class="p-2.5">
                        <div class="text-[9.5px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Active SERP</div>
                        <div class="text-sm font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-0.5" x-text="formatNumber(dossier?.domain_summary?.active_serp_pins)"></div>
                      </div>
                      <div class="p-2.5">
                        <div class="text-[9.5px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Saves/d</div>
                        <div class="text-sm font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-0.5" x-text="dossier?.domain_summary?.daily_saves_velocity != null ? formatNumber(dossier.domain_summary.daily_saves_velocity) : '—'"></div>
                      </div>
                    </div>
                  </div>

                  <template x-if="dossier?.domain_summary?.facts">
                    <div class="space-y-1.5 pt-1 border-t border-slate-100 dark:border-slate-800 text-[11px]">
                      <div class="flex items-center justify-between gap-2">
                        <span class="text-slate-500 dark:text-slate-400">Domain Age</span>
                        <span class="font-mono tabular-nums font-medium text-slate-800 dark:text-slate-200" x-text="formatDomainAge(dossier.domain_summary.facts)"></span>
                      </div>
                      <div class="flex items-center justify-between gap-2">
                        <span class="text-slate-500 dark:text-slate-400">Ad Network</span>
                        <span class="font-mono font-medium text-slate-800 dark:text-slate-200 truncate" x-text="dossier.domain_summary.facts.ad_network || 'unchecked'"></span>
                      </div>
                      <template x-if="dossier.domain_summary.facts.ad_manager_domain || dossier.domain_summary.facts.ads_txt_status">
                        <div class="flex items-center justify-between gap-2">
                          <span class="text-slate-500 dark:text-slate-400">ads.txt</span>
                          <span class="font-mono text-slate-700 dark:text-slate-300 truncate" x-text="[dossier.domain_summary.facts.ads_txt_status, dossier.domain_summary.facts.ad_manager_domain].filter(Boolean).join(' · ')"></span>
                        </div>
                      </template>
                      <div class="flex justify-end pt-1">
                        <button type="button" @click="enrichPinDomain(true)" :disabled="isEnrichingDomain" class="text-[10.5px] font-semibold text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white hover:underline cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 rounded px-1" x-text="isEnrichingDomain ? 'Enriching...' : 'Refresh WHOIS & ads.txt'"></button>
                      </div>
                    </div>
                  </template>
                  <template x-if="!dossier?.domain_summary?.facts">
                    <div class="flex items-center justify-between gap-2 pt-2 border-t border-slate-100 dark:border-slate-800 text-[11px]">
                      <span class="text-slate-500 dark:text-slate-400">WHOIS and ads.txt enrichment not yet populated for this domain.</span>
                      <button type="button" @click="enrichPinDomain(false)" :disabled="isEnrichingDomain" class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-900 hover:bg-slate-800 text-white dark:bg-slate-100 dark:hover:bg-white dark:text-slate-900 text-[10.5px] font-semibold shrink-0 transition cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500" x-text="isEnrichingDomain ? 'Enriching...' : 'Enrich Domain'"></button>
                    </div>
                  </template>
                </div>
              </template>
            </section>

            <!-- ROW 2 LEFT (5/12): COMPACT NON-EMPTY-ONLY SEO & SIGNALS -->
            <section class="xl:col-span-5 p-5 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-xs space-y-3 text-xs">
              <div class="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-2">
                <span class="text-[10.5px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">SEO &amp; Indexing Signals</span>
                <span
                  class="px-2 py-0.5 rounded-md text-[10px] font-mono uppercase border"
                  :class="dossier?.seo?.is_indexed_google
                    ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-400 dark:border-emerald-900'
                    : 'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700'"
                  x-text="dossier?.seo?.is_indexed_google ? 'Indexed' : ('Noindex: ' + (dossier?.seo?.noindex_reason || 'blocked'))"
                ></span>
              </div>

              <div class="space-y-2 text-[11.5px]">
                <template x-if="dossier?.seo?.seo_title">
                  <div>
                    <div class="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Distinct SEO Title</div>
                    <div class="text-slate-800 dark:text-slate-200 font-medium mt-0.5" x-text="decodeText(dossier.seo.seo_title)"></div>
                  </div>
                </template>
                <template x-if="dossier?.seo?.seo_description">
                  <div>
                    <div class="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Distinct SEO Description</div>
                    <div class="text-slate-700 dark:text-slate-300 mt-0.5 leading-relaxed" x-text="decodeText(dossier.seo.seo_description)"></div>
                  </div>
                </template>
                <template x-if="dossier?.creative?.tracked_link">
                  <div class="flex items-center justify-between gap-2">
                    <span class="text-slate-500 dark:text-slate-400 shrink-0">Tracked Link</span>
                    <a :href="safeUrl(dossier.creative.tracked_link)" target="_blank" rel="noopener noreferrer" class="font-mono text-slate-700 dark:text-slate-300 hover:underline truncate" x-text="dossier.creative.tracked_link.replace(/^https?:\\/\\//i, '')"></a>
                  </div>
                </template>
                <template x-if="dossier?.seo?.canonical_url">
                  <div class="flex items-center justify-between gap-2">
                    <span class="text-slate-500 dark:text-slate-400 shrink-0">Canonical URL</span>
                    <span class="font-mono text-slate-700 dark:text-slate-300 truncate" x-text="dossier.seo.canonical_url"></span>
                  </div>
                </template>
                <template x-if="(dossier?.seo?.category_breadcrumbs || []).length > 0">
                  <div>
                    <div class="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">Category Breadcrumbs</div>
                    <div class="flex flex-wrap gap-1">
                      <template x-for="(crumb, ci) in (dossier?.seo?.category_breadcrumbs || [])" :key="ci">
                        <span class="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-[10.5px] text-slate-700 dark:text-slate-300" x-text="formatCategoryCrumb(crumb)"></span>
                      </template>
                    </div>
                  </div>
                </template>
                <template x-if="(dossier?.seo?.related_interests || []).length > 0">
                  <div>
                    <div class="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">Related Interests</div>
                    <div class="flex flex-wrap gap-1">
                      <template x-for="(rel, ri) in (dossier?.seo?.related_interests || []).slice(0, 8)" :key="ri">
                        <span class="px-2 py-0.5 rounded-md bg-slate-50 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700 text-[10.5px] text-slate-700 dark:text-slate-300" x-text="formatInterestName(rel)"></span>
                      </template>
                    </div>
                  </div>
                </template>
                <template x-if="(dossier?.seo?.visual_objects || []).length > 0">
                  <div>
                    <div class="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">Detected Visual Objects</div>
                    <div class="flex flex-wrap gap-1">
                      <template x-for="(obj, oi) in (dossier?.seo?.visual_objects || []).slice(0, 8)" :key="oi">
                        <span class="px-2 py-0.5 rounded-md bg-slate-50 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700 text-[10.5px] text-slate-700 dark:text-slate-300" x-text="formatVisualObject(obj)"></span>
                      </template>
                    </div>
                  </div>
                </template>
                <template x-if="!hasNonEmptySeo()">
                  <div class="text-[11px] text-slate-500 dark:text-slate-400">
                    No distinct SEO overrides or taxonomy tags recorded beyond the primary creative fields.
                  </div>
                </template>
              </div>
            </section>

            <!-- ROW 2 RIGHT (7/12): REACTIONS & VISUAL TELEMETRY -->
            <section class="xl:col-span-7 p-5 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-xs flex flex-col justify-between gap-4 text-xs">
              <div class="space-y-3">
                <div class="flex items-center justify-between gap-2 border-b border-slate-100 dark:border-slate-800 pb-2">
                  <span class="text-[10.5px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Reactions &amp; Creative Signals</span>
                  <div class="flex items-center gap-2">
                    <span class="font-mono tabular-nums text-[11px] font-semibold text-slate-700 dark:text-slate-300" x-text="formatViralityRatio()"></span>
                    <template x-if="dossier?.creative?.repin_count == null">
                      <button type="button" @click="triggerPidgetsRepinSync()" :disabled="isSyncingRepins" class="px-2 py-0.5 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 hover:bg-slate-100 dark:bg-slate-800 dark:hover:bg-slate-700 text-[10px] font-semibold text-slate-700 dark:text-slate-200 cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500" x-text="isSyncingRepins ? 'Syncing...' : 'Sync Repins'"></button>
                    </template>
                  </div>
                </div>

                <div class="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 overflow-hidden">
                  <div class="grid grid-cols-5 divide-x divide-slate-200 dark:divide-slate-800 text-center">
                    <div class="py-2.5 px-1.5">
                      <i data-lucide="heart" class="w-3.5 h-3.5 mx-auto text-slate-500 dark:text-slate-400" aria-hidden="true"></i>
                      <div class="font-mono tabular-nums font-bold text-slate-900 dark:text-slate-100 text-xs mt-1" x-text="getReactionCount('love')"></div>
                      <div class="text-[9.5px] uppercase tracking-wider text-slate-500 dark:text-slate-400">Love</div>
                    </div>
                    <div class="py-2.5 px-1.5">
                      <i data-lucide="lightbulb" class="w-3.5 h-3.5 mx-auto text-slate-500 dark:text-slate-400" aria-hidden="true"></i>
                      <div class="font-mono tabular-nums font-bold text-slate-900 dark:text-slate-100 text-xs mt-1" x-text="getReactionCount('idea')"></div>
                      <div class="text-[9.5px] uppercase tracking-wider text-slate-500 dark:text-slate-400">Idea</div>
                    </div>
                    <div class="py-2.5 px-1.5">
                      <i data-lucide="smile" class="w-3.5 h-3.5 mx-auto text-slate-500 dark:text-slate-400" aria-hidden="true"></i>
                      <div class="font-mono tabular-nums font-bold text-slate-900 dark:text-slate-100 text-xs mt-1" x-text="getReactionCount('haha')"></div>
                      <div class="text-[9.5px] uppercase tracking-wider text-slate-500 dark:text-slate-400">Haha</div>
                    </div>
                    <div class="py-2.5 px-1.5">
                      <i data-lucide="sparkles" class="w-3.5 h-3.5 mx-auto text-slate-500 dark:text-slate-400" aria-hidden="true"></i>
                      <div class="font-mono tabular-nums font-bold text-slate-900 dark:text-slate-100 text-xs mt-1" x-text="getReactionCount('wow')"></div>
                      <div class="text-[9.5px] uppercase tracking-wider text-slate-500 dark:text-slate-400">Wow</div>
                    </div>
                    <div class="py-2.5 px-1.5">
                      <i data-lucide="check-circle-2" class="w-3.5 h-3.5 mx-auto text-slate-500 dark:text-slate-400" aria-hidden="true"></i>
                      <div class="font-mono tabular-nums font-bold text-slate-900 dark:text-slate-100 text-xs mt-1" x-text="getReactionCount('good_try')"></div>
                      <div class="text-[9.5px] uppercase tracking-wider text-slate-500 dark:text-slate-400">Tried</div>
                    </div>
                  </div>
                </div>
              </div>

              <div class="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-2 border-t border-slate-100 dark:border-slate-800 text-[11px]">
                <div>
                  <div class="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Dominant Color</div>
                  <div class="flex items-center gap-1.5 mt-1 font-mono text-slate-800 dark:text-slate-200">
                    <span class="w-3.5 h-3.5 rounded-sm border border-slate-300 dark:border-slate-600 shrink-0" :style="'background-color: ' + safeColor(dossier?.creative?.dominant_color, '#888888')"></span>
                    <span x-text="safeColor(dossier?.creative?.dominant_color, '#888888')"></span>
                  </div>
                </div>
                <div>
                  <div class="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Origin Pinner</div>
                  <div class="font-mono text-slate-800 dark:text-slate-200 truncate mt-1" x-text="formatOriginPinner()"></div>
                </div>
                <div>
                  <div class="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">First Seen</div>
                  <div class="font-mono tabular-nums text-slate-800 dark:text-slate-200 mt-1" x-text="formatShortDate(dossier?.creative?.first_discovered_at)"></div>
                </div>
                <div>
                  <div class="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Last Synced</div>
                  <div class="font-mono tabular-nums text-slate-800 dark:text-slate-200 mt-1" x-text="formatShortDate(dossier?.creative?.last_scraped_at)"></div>
                </div>
              </div>
            </section>

          </div>
        </div>
  `;
}
