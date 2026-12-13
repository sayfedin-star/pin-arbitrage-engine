/**
 * Pin Details UI — Tab 1: Intelligence Asymmetric Bento
 * (`src/ui/pin-details/view-intelligence.mjs`, <= 320 LOC)
 *
 * Row 1 (xl:grid-cols-12 -> 7 / 5): Creator Summary Card (`data-testid="creator-db-metrics"`) + Domain Summary Card.
 * Row 2 (xl:grid-cols-12 -> 5 / 7): Compact Non-Empty-Only SEO & Signals + Reactions & Visual Signals.
 * Zero duplicate metadata, zero Raw Telemetry JSON, zero affiliate_networks.
 */

const REACTION_CELLS = [
  ['heart', 'love', 'Love'],
  ['lightbulb', 'idea', 'Idea'],
  ['smile', 'haha', 'Haha'],
  ['sparkles', 'wow', 'Wow'],
  ['check-circle-2', 'good_try', 'Tried']
];

export function getPinDetailsIntelligenceHtml() {
  const reactionCellsHtml = REACTION_CELLS.map(([icon, key, label]) => `
                    <div class="py-2.5 px-1.5">
                      <i data-lucide="${icon}" class="w-3.5 h-3.5 mx-auto pd-m" aria-hidden="true"></i>
                      <div class="font-mono tabular-nums font-bold pd-i text-xs mt-1" x-text="getReactionCount('${key}')"></div>
                      <div class="text-[9.5px] uppercase tracking-wider pd-m">${label}</div>
                    </div>`).join('');
  return `
        <!-- TAB 1: INTELLIGENCE ASYMMETRIC BENTO -->
        <div id="pin-panel-intelligence" role="tabpanel" aria-labelledby="pin-tab-intelligence" x-show="activeTab === 'intelligence'" class="space-y-4">
          <div class="grid grid-cols-1 xl:grid-cols-12 gap-4">

            <!-- ROW 1 LEFT (7/12): CREATOR & DUAL ATTRIBUTION BENTO CARD -->
            <section data-testid="creator-db-metrics" class="xl:col-span-7 p-5 pd-card flex flex-col justify-between gap-4 text-xs">
              <div class="space-y-3">
                <div class="flex items-start justify-between gap-3 flex-wrap">
                  <div class="flex items-center gap-3 min-w-0">
                    <template x-if="dossier?.creator_summary?.avatar_url">
                      <img :src="safeUrl(dossier.creator_summary.avatar_url)" :alt="getSavedByDisplayName()" loading="lazy" class="w-10 h-10 rounded-full object-cover border pd-div shrink-0 bg-slate-100 dark:bg-slate-800" />
                    </template>
                    <template x-if="!dossier?.creator_summary?.avatar_url">
                      <div class="w-10 h-10 rounded-full border pd-div bg-slate-100 dark:bg-slate-800 pd-m font-semibold text-sm flex items-center justify-center shrink-0 uppercase" x-text="(getSavedByUsername() || '?').slice(0, 1)"></div>
                    </template>
                    <div class="min-w-0">
                      <div class="pd-lbl">Saved by</div>
                      <div class="flex items-center gap-1.5 flex-wrap">
                        <span class="text-sm font-semibold pd-i truncate" x-text="getSavedByDisplayName()"></span>
                        <template x-if="isSavedByPersonalAccount()">
                          <span data-testid="personal-account-badge" class="pd-pill">Personal Account</span>
                        </template>
                        <template x-if="!isSavedByPersonalAccount() && dossier?.creator_summary?.is_verified_merchant">
                          <span class="pd-pill">Verified</span>
                        </template>
                        <template x-if="!isSavedByPersonalAccount() || isCreatorWatchlisted">
                          <span class="pd-pill font-mono uppercase tracking-wider" :class="dossier?.creator_summary?.watchlist_status === 'full_sweep' ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100' : ''" x-text="formatWatchlistStatusLabel(dossier?.creator_summary?.watchlist_status)"></span>
                        </template>
                      </div>
                      <div class="flex items-center gap-2 mt-0.5 flex-wrap text-[11px] pd-m">
                        <template x-if="getSavedByUsername()">
                          <span class="font-mono" x-text="'@' + getSavedByUsername()"></span>
                        </template>
                        <template x-if="dossier?.creative?.is_repin && getCuratorUsername() && getCuratorUsername() !== getOriginCreatorUsername() && getCuratorUsername() !== getSavedByUsername()">
                          <span class="font-mono pd-m">
                            Curated by
                            <a :href="canOpenCreatorStudioFor(getCuratorUsername()) ? getCreatorProfileUrlFor(getCuratorUsername()) : externalPinterestProfileUrl(getCuratorUsername())" :target="canOpenCreatorStudioFor(getCuratorUsername()) ? null : '_blank'" :rel="canOpenCreatorStudioFor(getCuratorUsername()) ? null : 'noopener noreferrer'" class="pd-i hover:underline" x-text="'@' + getCuratorUsername()"></a>
                          </span>
                        </template>
                        <template x-if="dossier?.creator_summary?.website_url">
                          <a :href="safeUrl(dossier.creator_summary.website_url)" target="_blank" rel="noopener noreferrer" class="font-mono pd-m hover:underline inline-flex items-center gap-1 truncate max-w-[200px]" x-text="dossier.creator_summary.website_domain || dossier.creator_summary.website_url.replace(/^https?:\\/\\//i, '')"></a>
                        </template>
                      </div>
                    </div>
                  </div>

                  <div class="flex items-center gap-1.5 shrink-0">
                    <template x-if="getSavedByUsername()">
                      <div class="flex items-center gap-1.5 flex-wrap justify-end">
                        <button type="button" @click="openCreatorVisualFeed(getSavedByUsername(), { pinId: pinId, domain: getPinDomain() })" aria-label="Quick Peek 50 latest pins for saver" title="Quick Peek 50 latest pins" class="pd-btn pd-btn-m pd-f">
                          <svg class="w-3 h-3 shrink-0 pd-ic" aria-hidden="true"><use href="#pd-grid"/></svg>
                          <span>Quick Peek 50</span>
                        </button>
                        <a :href="externalPinterestProfileUrl(getSavedByUsername())" target="_blank" rel="noopener noreferrer" aria-label="Open saver profile on Pinterest" title="Open profile on Pinterest" class="pd-btn pd-f">
                          <span>Pinterest</span>
                          <svg class="w-3 h-3 shrink-0 pd-ic" aria-hidden="true"><use href="#pd-ext"/></svg>
                        </a>
                        <template x-if="!isSavedByPersonalAccount() || isCreatorWatchlisted">
                          <button type="button" @click="toggleCreatorWatchlist(getSavedByUsername())" :disabled="isCreatorWatchlistBusy" :aria-pressed="isCreatorWatchlisted ? 'true' : 'false'" :class="isCreatorWatchlisted ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100' : 'pd-btn-m'" class="pd-btn pd-f disabled:opacity-50" x-text="isCreatorWatchlistBusy ? 'Saving...' : (isCreatorWatchlisted ? 'Watchlisted' : '+ Watchlist')"></button>
                        </template>
                        <template x-if="canOpenCreatorStudioFor(getSavedByUsername())">
                          <a :href="getCreatorProfileUrlFor(getSavedByUsername())" class="pd-btn pd-f">
                            <span>Creator Studio</span>
                            <svg class="w-3 h-3 shrink-0 pd-ic" aria-hidden="true"><use href="#pd-ext"/></svg>
                          </a>
                        </template>
                      </div>
                    </template>
                  </div>
                </div>

                <!-- Distinct Official Domain Owner (Claimed Independent Domain) -->
                <template x-if="hasDistinctOfficialDomainOwner()">
                  <div data-testid="official-domain-owner-card" class="rounded-xl border border-emerald-200 dark:border-emerald-900 bg-emerald-50 dark:bg-emerald-950/60 p-3 flex items-center justify-between gap-3 flex-wrap">
                    <div class="min-w-0 space-y-1">
                      <div class="flex items-center gap-1.5 flex-wrap">
                        <span class="pd-pill pd-ok"><svg class="w-3 h-3 shrink-0 pd-ic" aria-hidden="true"><use href="#pd-shield"/></svg><span>Official Domain Owner · Claimed</span></span>
                        <template x-if="getOfficialDomainOwner()?.is_verified_merchant"><span class="pd-pill">Verified Merchant</span></template>
                        <template x-if="getOfficialDomainOwner()?.is_personal_account"><span class="pd-pill">Personal Account</span></template>
                      </div>
                      <div class="flex items-center gap-2 flex-wrap text-[11px]">
                        <span class="font-semibold pd-i truncate" x-text="getOfficialDomainOwner()?.full_name || ('@' + getOfficialDomainOwner()?.username)"></span>
                        <span class="font-mono pd-m" x-text="'@' + getOfficialDomainOwner()?.username"></span>
                        <template x-if="getOfficialDomainOwner()?.follower_count != null">
                          <span class="font-mono tabular-nums pd-m" x-text="formatNumber(getOfficialDomainOwner().follower_count) + ' followers'"></span>
                        </template>
                        <template x-if="getPinDomain()">
                          <span class="font-mono text-emerald-700 dark:text-emerald-400 truncate" x-text="getPinDomain()"></span>
                        </template>
                      </div>
                    </div>
                    <div class="flex items-center gap-1.5 flex-wrap shrink-0">
                      <button type="button" @click="openCreatorVisualFeed(getOfficialDomainOwner().username, { pinId: pinId, domain: getPinDomain() })" aria-label="Quick Peek 50 latest pins for official domain owner" class="pd-btn pd-btn-m pd-f">
                        <svg class="w-3 h-3 shrink-0 pd-ic" aria-hidden="true"><use href="#pd-grid"/></svg>
                        <span>Quick Peek 50</span>
                      </button>
                      <a :href="externalPinterestProfileUrl(getOfficialDomainOwner().username)" target="_blank" rel="noopener noreferrer" aria-label="Open official domain owner on Pinterest" class="pd-btn pd-f">
                        <span>Pinterest</span>
                        <svg class="w-3 h-3 shrink-0 pd-ic" aria-hidden="true"><use href="#pd-ext"/></svg>
                      </a>
                      <template x-if="canOpenCreatorStudioFor(getOfficialDomainOwner().username)">
                        <a :href="getCreatorProfileUrlFor(getOfficialDomainOwner().username)" class="pd-btn pd-f">
                          <span>Creator Studio</span>
                          <svg class="w-3 h-3 shrink-0 pd-ic" aria-hidden="true"><use href="#pd-ext"/></svg>
                        </a>
                      </template>
                    </div>
                  </div>
                </template>
              </div>

              <template x-if="dossier?.creator_summary?.bio">
                <p class="text-xs pd-m leading-relaxed line-clamp-2" x-text="decodeText(dossier.creator_summary.bio)"></p>
              </template>

              <template x-if="isSavedByTracked()">
                <div class="space-y-3">
                  <div class="pd-well overflow-hidden">
                    <div class="grid grid-cols-2 sm:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-slate-200 dark:divide-slate-800">
                      <div class="p-3">
                        <div class="pd-lbl">Total audience</div>
                        <div class="text-base font-bold font-mono tabular-nums pd-i mt-0.5" x-text="formatCreatorMetric(dossier?.creator_summary?.total_audience)"></div>
                        <div class="text-[10.5px] font-mono tabular-nums mt-0.5" :class="(dossier?.creator_summary?.delta_reach_24h || 0) > 0 ? 'text-emerald-700 dark:text-emerald-400 font-semibold' : 'pd-m'" x-text="formatSignedDelta(dossier?.creator_summary?.delta_reach_24h, ' 24h')"></div>
                      </div>
                      <div class="p-3">
                        <div class="pd-lbl">Impressions</div>
                        <div class="text-base font-bold font-mono tabular-nums pd-i mt-0.5" x-text="formatCreatorMetric(dossier?.creator_summary?.impressions)"></div>
                        <div class="text-[10.5px] font-mono tabular-nums mt-0.5" :class="(dossier?.creator_summary?.delta_views_24h || 0) > 0 ? 'text-emerald-700 dark:text-emerald-400 font-semibold' : 'pd-m'" x-text="formatSignedDelta(dossier?.creator_summary?.delta_views_24h, ' 24h')"></div>
                      </div>
                      <div class="p-3">
                        <div class="pd-lbl">Followers</div>
                        <div class="text-base font-bold font-mono tabular-nums pd-i mt-0.5" x-text="formatCreatorMetric(dossier?.creator_summary?.follower_count)"></div>
                        <div class="text-[10.5px] font-mono tabular-nums mt-0.5" :class="(dossier?.creator_summary?.delta_followers_24h || 0) > 0 ? 'text-emerald-700 dark:text-emerald-400 font-semibold' : 'pd-m'" x-text="formatSignedDelta(dossier?.creator_summary?.delta_followers_24h, ' 24h')"></div>
                      </div>
                      <div class="p-3">
                        <div class="pd-lbl">Total pins</div>
                        <div class="text-base font-bold font-mono tabular-nums pd-i mt-0.5" x-text="formatCreatorMetric(dossier?.creator_summary?.total_pins)"></div>
                        <div class="text-[10.5px] font-mono tabular-nums mt-0.5" :class="(dossier?.creator_summary?.delta_pins_24h || 0) > 0 ? 'text-emerald-700 dark:text-emerald-400 font-semibold' : 'pd-m'" x-text="formatSignedDelta(dossier?.creator_summary?.delta_pins_24h, ' 24h')"></div>
                      </div>
                    </div>
                  </div>

                  <div class="flex items-center justify-between gap-2 flex-wrap text-[11px] font-mono tabular-nums pd-m pt-1 border-t pd-div">
                    <span>
                      Workspace pins:
                      <strong class="pd-i" x-text="formatNumber(dossier?.creator_summary?.workspace_held_pins ?? 0)"></strong> held ·
                      <strong class="pd-i" x-text="formatNumber(dossier?.creator_summary?.workspace_tracked_pins ?? 0)"></strong> tracked
                    </span>
                    <span class="flex items-center gap-3 flex-wrap">
                      <template x-if="dossier?.creator_summary?.pin_saves_velocity_24h != null">
                        <span>24h Vel: <strong class="pd-i" x-text="formatNumber(dossier.creator_summary.pin_saves_velocity_24h) + '/d'"></strong></span>
                      </template>
                      <template x-if="dossier?.creator_summary?.total_boards != null">
                        <span>Boards: <strong class="pd-i" x-text="formatNumber(dossier.creator_summary.total_boards)"></strong></span>
                      </template>
                      <template x-if="dossier?.creator_summary?.following_count != null">
                        <span>Following: <strong class="pd-i" x-text="formatNumber(dossier.creator_summary.following_count)"></strong></span>
                      </template>
                    </span>
                  </div>
                </div>
              </template>

              <template x-if="!isSavedByTracked() && isSavedByPersonalAccount()">
                <div class="pd-well p-3.5 text-[11px] pd-m">
                  <span class="font-semibold pd-i">Personal Account</span> — Public pins are available via Quick Peek 50 or Pinterest; business audience metrics do not apply.
                </div>
              </template>

              <template x-if="!isSavedByTracked() && !isSavedByPersonalAccount()">
                <div class="rounded-xl border border-dashed pd-div bg-slate-50/70 dark:bg-slate-950/50 p-4 flex items-center justify-between gap-3 flex-wrap">
                  <div class="space-y-0.5">
                    <div class="font-semibold pd-i">Creator Not Tracked in Workspace</div>
                    <p class="text-[11px] pd-m">Add this creator to your Watchlist to sync audience, impressions, follower velocity, and catalog metrics.</p>
                  </div>
                  <template x-if="getSavedByUsername()">
                    <button type="button" @click="toggleCreatorWatchlist(getSavedByUsername())" :disabled="isCreatorWatchlistBusy" class="px-3 py-1.5 rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-[11px] font-semibold transition cursor-pointer shrink-0 disabled:opacity-50 pd-f" x-text="isCreatorWatchlistBusy ? 'Saving...' : 'Watch Creator'"></button>
                  </template>
                </div>
              </template>
            </section>

            <!-- ROW 1 RIGHT (5/12): DOMAIN SUMMARY BENTO CARD -->
            <section class="xl:col-span-5 p-5 pd-card flex flex-col justify-between gap-4 text-xs">
              <template x-if="dossier?.domain_summary?.is_linkless">
                <div class="h-full flex flex-col justify-between gap-4">
                  <div class="flex items-center justify-between gap-2">
                    <span class="pd-lbl">Domain Intelligence</span>
                    <span class="pd-pill font-mono uppercase">Linkless</span>
                  </div>
                  <div class="pd-well p-4 space-y-1.5">
                    <div class="flex items-center gap-2 text-sm font-semibold pd-i">
                      <i data-lucide="image" class="w-4 h-4 pd-m" aria-hidden="true"></i>
                      <span>Uploaded by user</span>
                    </div>
                    <p class="text-[11px] pd-m leading-relaxed">Native Pinterest upload with no external destination URL. Domain rollup, WHOIS age, and ad network signals do not apply.</p>
                  </div>
                  <div class="text-[11px] pd-m font-mono">Outbound domain: None</div>
                </div>
              </template>

              <template x-if="!dossier?.domain_summary?.is_linkless">
                <div class="space-y-3.5">
                  <div class="flex items-start justify-between gap-2">
                    <div class="min-w-0">
                      <div class="flex items-center gap-1.5 flex-wrap">
                        <span class="pd-lbl">Domain Intelligence</span>
                        <template x-if="getOfficialDomainOwner()">
                          <span class="pd-pill pd-ok">Claimed</span>
                        </template>
                        <template x-if="isPinDomainSharedHost()">
                          <span class="pd-pill">Shared Platform</span>
                        </template>
                      </div>
                      <a :href="getDomainProfileUrl()" :target="hasDomainDossier() ? null : '_blank'" :rel="hasDomainDossier() ? null : 'noopener noreferrer'" class="text-sm font-bold font-mono pd-i hover:underline block truncate mt-0.5" :title="hasDomainDossier() ? ('Open Domain Studio for ' + getPinDomain()) : ('Visit ' + getPinDomain())" x-text="dossier?.domain_summary?.clean_domain || getPinDomain()"></a>
                    </div>
                    <div class="flex items-center gap-1.5 shrink-0">
                      <button type="button" @click="toggleDomainWatchlist(getPinDomain())" :disabled="isDomainWatchlistBusy" :aria-pressed="isDomainWatchlisted ? 'true' : 'false'" :class="isDomainWatchlisted ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100' : 'pd-btn-m'" class="pd-btn pd-f disabled:opacity-50" x-text="isDomainWatchlistBusy ? 'Saving...' : (isDomainWatchlisted ? 'Watchlisted' : '+ Watchlist')"></button>
                      <template x-if="hasDomainDossier()">
                        <a :href="getDomainProfileUrl()" class="pd-btn pd-f"><span>Studio</span><svg class="w-3 h-3 shrink-0 pd-ic" aria-hidden="true"><use href="#pd-ext"/></svg></a>
                      </template>
                      <template x-if="!hasDomainDossier()">
                        <a :href="getExternalDomainUrl()" target="_blank" rel="noopener noreferrer" class="pd-btn pd-f" title="Visit external destination"><span>Visit</span><svg class="w-3 h-3 shrink-0 pd-ic" aria-hidden="true"><use href="#pd-ext"/></svg></a>
                      </template>
                    </div>
                  </div>

                  <template x-if="getOfficialDomainOwner()">
                    <div data-testid="domain-official-owner-strip" class="flex items-center justify-between gap-2 flex-wrap rounded-xl border border-emerald-200 dark:border-emerald-900 bg-emerald-50 dark:bg-emerald-950/60 px-3 py-2 text-[11px]">
                      <div class="flex items-center gap-1.5 min-w-0 flex-wrap">
                        <span class="text-emerald-700 dark:text-emerald-400 font-semibold">Official Owner:</span>
                        <span class="font-mono font-semibold pd-i truncate" x-text="'@' + getOfficialDomainOwner().username"></span>
                      </div>
                      <button type="button" @click="openCreatorVisualFeed(getOfficialDomainOwner().username, { pinId: pinId, domain: getPinDomain() })" class="pd-btn pd-btn-m pd-f">
                        <svg class="w-3 h-3 shrink-0 pd-ic" aria-hidden="true"><use href="#pd-grid"/></svg>
                        <span>Quick Peek 50</span>
                      </button>
                    </div>
                  </template>

                  <template x-if="dossier?.creative?.destination_url || dossier?.creative?.url_global_saves != null">
                    <div class="space-y-1 text-[11px] pd-well px-3 py-2">
                      <template x-if="dossier?.creative?.destination_url">
                        <div class="flex items-center justify-between gap-2">
                          <a :href="safeUrl(dossier.creative.destination_url)" target="_blank" rel="noopener noreferrer" class="font-mono pd-i hover:underline truncate" :title="dossier.creative.destination_url" x-text="dossier.creative.destination_url.replace(/^https?:\\/\\//i, '')"></a>
                          <button type="button" @click="copyUrl(dossier.creative.destination_url)" class="text-[10.5px] font-semibold pd-m hover:underline shrink-0 cursor-pointer pd-f rounded px-1" aria-label="Copy destination URL">Copy</button>
                        </div>
                      </template>
                      <template x-if="dossier?.creative?.url_global_saves != null">
                        <div class="flex items-center justify-between gap-2 font-mono tabular-nums text-[10.5px] pd-m">
                          <span>Article saves: <strong class="pd-i" x-text="formatNumber(dossier.creative.url_global_saves)"></strong></span>
                          <template x-if="Number(computeViralityRatio()) >= 5.0">
                            <span class="pd-pill" x-text="computeViralityRatio() + 'x URL ratio'"></span>
                          </template>
                        </div>
                      </template>
                    </div>
                  </template>

                  <div class="pd-well overflow-hidden">
                    <div class="grid grid-cols-3 divide-x divide-slate-200 dark:divide-slate-800">
                      <div class="p-2.5">
                        <div class="pd-lbl">WS Pins</div>
                        <div class="text-sm font-bold font-mono tabular-nums pd-i mt-0.5" x-text="formatNumber(dossier?.domain_summary?.total_pins)"></div>
                      </div>
                      <div class="p-2.5">
                        <div class="pd-lbl">Active SERP</div>
                        <div class="text-sm font-bold font-mono tabular-nums pd-i mt-0.5" x-text="formatNumber(dossier?.domain_summary?.active_serp_pins)"></div>
                      </div>
                      <div class="p-2.5">
                        <div class="pd-lbl">Saves/d</div>
                        <div class="text-sm font-bold font-mono tabular-nums pd-i mt-0.5" x-text="dossier?.domain_summary?.daily_saves_velocity != null ? formatNumber(dossier.domain_summary.daily_saves_velocity) : '—'"></div>
                      </div>
                    </div>
                  </div>

                  <template x-if="dossier?.domain_summary?.facts">
                    <div class="space-y-1.5 pt-1 border-t pd-div text-[11px]">
                      <div class="flex items-center justify-between gap-2">
                        <span class="pd-m">Domain Age</span>
                        <span class="font-mono tabular-nums font-medium pd-i" x-text="formatDomainAge(dossier.domain_summary.facts)"></span>
                      </div>
                      <div class="flex items-center justify-between gap-2">
                        <span class="pd-m">Ad Network</span>
                        <span class="font-mono font-medium pd-i truncate" x-text="dossier.domain_summary.facts.ad_network || 'unchecked'"></span>
                      </div>
                      <template x-if="dossier.domain_summary.facts.ad_manager_domain || dossier.domain_summary.facts.ads_txt_status">
                        <div class="flex items-center justify-between gap-2">
                          <span class="pd-m">ads.txt</span>
                          <span class="font-mono pd-m truncate" x-text="[dossier.domain_summary.facts.ads_txt_status, dossier.domain_summary.facts.ad_manager_domain].filter(Boolean).join(' · ')"></span>
                        </div>
                      </template>
                      <div class="flex justify-end pt-1">
                        <button type="button" @click="enrichPinDomain(true)" :disabled="isEnrichingDomain" class="text-[10.5px] font-semibold pd-m hover:underline cursor-pointer disabled:opacity-50 pd-f rounded px-1" x-text="isEnrichingDomain ? 'Enriching...' : 'Refresh WHOIS & ads.txt'"></button>
                      </div>
                    </div>
                  </template>
                  <template x-if="!dossier?.domain_summary?.facts">
                    <div class="flex items-center justify-between gap-2 pt-2 border-t pd-div text-[11px]">
                      <span class="pd-m">WHOIS and ads.txt enrichment not yet populated for this domain.</span>
                      <button type="button" @click="enrichPinDomain(false)" :disabled="isEnrichingDomain" class="px-2.5 py-1 rounded-lg bg-slate-900 hover:bg-slate-800 text-white dark:bg-slate-100 dark:hover:bg-white dark:text-slate-900 text-[10.5px] font-semibold shrink-0 transition cursor-pointer disabled:opacity-50 pd-f" x-text="isEnrichingDomain ? 'Enriching...' : 'Enrich Domain'"></button>
                    </div>
                  </template>
                </div>
              </template>
            </section>

            <!-- ROW 2 LEFT (5/12): COMPACT NON-EMPTY-ONLY SEO & SIGNALS (Deduplicated) -->
            <section class="xl:col-span-5 p-5 pd-card space-y-3 text-xs">
              <div class="flex items-center justify-between border-b pd-div pb-2">
                <span class="pd-lbl">SEO &amp; Signals</span>
              </div>

              <div class="space-y-2 text-[11.5px]">
                <template x-if="dossier?.seo?.seo_title">
                  <div>
                    <div class="pd-lbl">Distinct SEO Title</div>
                    <div class="pd-i font-medium mt-0.5" x-text="decodeText(dossier.seo.seo_title)"></div>
                  </div>
                </template>
                <template x-if="dossier?.seo?.seo_description">
                  <div>
                    <div class="pd-lbl">Distinct SEO Description</div>
                    <p class="pd-m mt-0.5 leading-relaxed break-words whitespace-pre-line" x-text="decodeText(dossier.seo.seo_description)"></p>
                  </div>
                </template>
                <template x-if="dossier?.creative?.tracked_link">
                  <div class="flex items-center justify-between gap-2">
                    <span class="pd-m shrink-0">Tracked Link</span>
                    <a :href="safeUrl(dossier.creative.tracked_link)" target="_blank" rel="noopener noreferrer" class="font-mono pd-i hover:underline truncate" x-text="dossier.creative.tracked_link.replace(/^https?:\\/\\//i, '')"></a>
                  </div>
                </template>
                <template x-if="dossier?.seo?.canonical_url">
                  <div class="flex items-center justify-between gap-2">
                    <span class="pd-m shrink-0">Canonical URL</span>
                    <span class="font-mono pd-i truncate" x-text="dossier.seo.canonical_url"></span>
                  </div>
                </template>
                <template x-if="(dossier?.seo?.related_interests || []).length > 0">
                  <div>
                    <div class="pd-lbl mb-1">Related Interests</div>
                    <div class="flex flex-wrap gap-1">
                      <template x-for="(rel, ri) in (dossier?.seo?.related_interests || []).slice(0, 8)" :key="ri">
                        <span class="pd-pill" x-text="formatInterestName(rel)"></span>
                      </template>
                    </div>
                  </div>
                </template>
                <template x-if="(dossier?.seo?.visual_objects || []).length > 0">
                  <div>
                    <div class="pd-lbl mb-1">Detected Visual Objects</div>
                    <div class="flex flex-wrap gap-1">
                      <template x-for="(obj, oi) in (dossier?.seo?.visual_objects || []).slice(0, 8)" :key="oi">
                        <span class="pd-pill" x-text="formatVisualObject(obj)"></span>
                      </template>
                    </div>
                  </div>
                </template>
                <template x-if="!hasNonEmptySeo()">
                  <div class="text-[11px] pd-m">No distinct SEO overrides or visual object signals recorded beyond the primary creative fields.</div>
                </template>
              </div>
            </section>

            <!-- ROW 2 RIGHT (7/12): REACTIONS & CREATIVE SIGNALS (Single-Responsibility) -->
            <section class="xl:col-span-7 p-5 pd-card flex flex-col justify-between gap-4 text-xs">
              <div class="space-y-3">
                <div class="flex items-center justify-between gap-2 border-b pd-div pb-2">
                  <span class="pd-lbl">Reactions &amp; Creative Signals</span>
                </div>

                <div class="pd-well overflow-hidden">
                  <div class="grid grid-cols-5 divide-x divide-slate-200 dark:divide-slate-800 text-center">${reactionCellsHtml}
                  </div>
                </div>
              </div>
            </section>

          </div>
        </div>
  `;
}
