/**
 * Account Studio — Inline Official Website & Multi-Domain Breakdown Bento Card
 * (`src/ui/dashboard/creators-profile-domains-card.mjs`, rendered inside Tab 1 Overview)
 *
 * - Official website header with `Verified` badge, `+ Watchlist Domain` (enabled in both
 *   `metrics_only` and `full_sweep`), and zero-404 Domain Studio link guard (`pin_count > 0`).
 * - External `domains[]` breakdown table (`100%` external websites visible) + linkless footer.
 * - Honest `metrics_only` callout with `Quick Peek 50` & `Upgrade to Full Sweep`.
 * - Deduplicates header vs row actions when the official domain appears in `domains[]`.
 * - Clickable `Uploaded by user (Linkless)` row jumping to `Account Pins` filtered to `Linkless`.
 */
export function renderCreatorsProfileDomainsCard() {
  return `            <!-- Linked Websites & Outbound Domains Bento Card -->
            <div class="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
              <!-- Card Header & Official Website Strip -->
              <div class="px-5 py-4 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
                <div class="space-y-1 min-w-0">
                  <div class="flex flex-wrap items-center gap-2">
                    <h2 class="text-sm font-semibold text-slate-900 dark:text-slate-100">Linked Websites &amp; Outbound Domains</h2>
                    <template x-if="(activeCreatorDetail?.domains || []).length > 0">
                      <span class="px-2 py-0.5 rounded-md text-[11px] font-mono tabular-nums font-semibold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700"
                            x-text="(activeCreatorDetail?.domains || []).length + ' domains'"></span>
                    </template>
                    <span class="px-2 py-0.5 rounded-md text-[10px] font-semibold border"
                          :class="hasActiveCreatorFullSweep()
                            ? 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700'
                            : 'bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-800/60'"
                          x-text="hasActiveCreatorFullSweep() ? 'Full Sweep' : 'Metrics Only'"></span>
                  </div>

                  <!-- Official Website Metadata Row -->
                  <template x-if="activeCreatorMeta.domain || activeCreatorMeta.website_url">
                    <div class="flex flex-wrap items-center gap-2 text-xs">
                      <a :href="safeUrl(activeCreatorMeta.website_url)"
                         target="_blank" rel="noopener noreferrer"
                         class="inline-flex items-center gap-1.5 font-mono tabular-nums font-semibold text-slate-800 dark:text-slate-200 hover:underline truncate max-w-xs">
                        <i data-lucide="globe" class="w-3.5 h-3.5 text-slate-500 dark:text-slate-400 shrink-0" aria-hidden="true"></i>
                        <span class="truncate" x-text="activeCreatorMeta.domain || activeCreatorMeta.website_url"></span>
                        <i data-lucide="external-link" class="w-3 h-3 text-slate-500 dark:text-slate-400 shrink-0" aria-hidden="true"></i>
                      </a>
                      <template x-if="activeCreatorMeta.verified_domain">
                        <span class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[10px] font-semibold bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800/60">
                          <i data-lucide="check" class="w-2.5 h-2.5" aria-hidden="true"></i>
                          <span>Verified</span>
                        </span>
                      </template>
                      <template x-if="!hasOfficialDomainInStudio() && !hasActiveCreatorFullSweep()">
                        <span class="text-[11px] text-slate-500 dark:text-slate-400">Run Full Sweep to inspect this domain in Domain Studio</span>
                      </template>
                      <template x-if="!hasOfficialDomainInStudio() && hasActiveCreatorFullSweep()">
                        <span class="text-[11px] text-slate-500 dark:text-slate-400">Watchlist domain or discover via Keywords to open Domain Studio</span>
                      </template>
                    </div>
                  </template>
                </div>

                <!-- Scope Toggle & Deduplicated Official Website Actions -->
                <div class="flex flex-wrap items-center gap-2 shrink-0">
                  <template x-if="hasVerifiedDomains()">
                    <div class="inline-flex items-center p-0.5 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-[11px] font-semibold" role="group" aria-label="Domain attribution scope">
                      <button type="button" @click="setIncludeCurators(false)"
                              class="px-2.5 py-1 rounded-lg transition cursor-pointer"
                              :class="!includeCurators ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">
                        Creator's Own Pins
                      </button>
                      <button type="button" @click="setIncludeCurators(true)"
                              class="px-2.5 py-1 rounded-lg transition cursor-pointer font-mono tabular-nums"
                              :class="includeCurators ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'"
                              x-text="'+ Third-Party Curators (' + formatNumber(curatorDomainPinsCount) + ')'"></button>
                    </div>
                  </template>

                  <!-- Official Website Header Actions (rendered ONLY when not duplicated in domains[] table below) -->
                  <template x-if="activeCreatorMeta.domain && !isOfficialDomainInDomainsTable()">
                    <div class="flex flex-wrap items-center gap-2 shrink-0">
                      <button type="button"
                              @click="toggleDomainWatchlist(activeCreatorMeta.domain)"
                              class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                              :class="isDomainWatchlisted(activeCreatorMeta.domain)
                                ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                                : 'border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'">
                        <span x-show="isDomainWatchlisted(activeCreatorMeta.domain)" class="inline-flex items-center gap-1">
                          <i data-lucide="check" class="w-3.5 h-3.5" aria-hidden="true"></i>
                          <span>Watchlisted</span>
                        </span>
                        <span x-show="!isDomainWatchlisted(activeCreatorMeta.domain)" class="inline-flex items-center gap-1">
                          <i data-lucide="plus" class="w-3.5 h-3.5" aria-hidden="true"></i>
                          <span>Watchlist Domain</span>
                        </span>
                      </button>

                      <template x-if="hasOfficialDomainInStudio()">
                        <a :href="'/domains/' + encodeURIComponent(activeCreatorMeta.domain)"
                           class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
                          <span>Domain Studio</span>
                          <i data-lucide="arrow-right" class="w-3.5 h-3.5" aria-hidden="true"></i>
                        </a>
                      </template>

                      <template x-if="!hasOfficialDomainInStudio()">
                        <a :href="safeUrl(activeCreatorMeta.website_url)"
                           target="_blank" rel="noopener noreferrer"
                           class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200 transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
                          <span>Visit website</span>
                          <i data-lucide="arrow-up-right" class="w-3.5 h-3.5" aria-hidden="true"></i>
                        </a>
                      </template>
                    </div>
                  </template>
                </div>
              </div>

              <!-- Honest Metrics Only Callout (when has_full_sweep === false and 0 indexed domains) -->
              <template x-if="activeCreatorDetail?.has_full_sweep === false && (activeCreatorDetail?.domains || []).length === 0">
                <div class="p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4 bg-white dark:bg-slate-900">
                  <div class="flex items-start gap-3 max-w-2xl">
                    <div class="w-9 h-9 rounded-xl bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 flex items-center justify-center shrink-0 mt-0.5">
                      <i data-lucide="info" class="w-4 h-4" aria-hidden="true"></i>
                    </div>
                    <p class="text-xs leading-relaxed text-slate-600 dark:text-slate-300">
                      Metrics Only mode tracks profile audience and impressions without indexing boards or outbound domains. Preview recent pins live or upgrade to Full Sweep to unlock full domain and pin analytics.
                    </p>
                  </div>
                  <div class="flex flex-wrap items-center gap-2 shrink-0">
                    <button type="button" @click="openCreatorVisualFeed(activeCreator.username)"
                            class="inline-flex h-9 items-center gap-1.5 px-3.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200 transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
                      <i data-lucide="grid-2x2" class="w-3.5 h-3.5" aria-hidden="true"></i>
                      <span>Quick Peek 50</span>
                    </button>
                    <button type="button" @click="dispatchCreatorCrawlScope('full_sweep')" :disabled="isSyncingActiveCreator"
                            class="inline-flex h-9 items-center gap-1.5 px-3.5 rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold transition disabled:opacity-50 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
                      <i data-lucide="layers" class="w-3.5 h-3.5" aria-hidden="true"></i>
                      <span>Upgrade to Full Sweep</span>
                    </button>
                  </div>
                </div>
              </template>

              <!-- Multi-Domain Breakdown Table (when domains[] populated) -->
              <template x-if="(activeCreatorDetail?.domains || []).length > 0">
                <div class="overflow-x-auto">
                  <table class="w-full text-left text-xs border-collapse">
                    <thead class="bg-slate-50 dark:bg-slate-950/60 border-b border-slate-200 dark:border-slate-800 text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                      <tr>
                        <th class="py-2.5 px-5">Domain</th>
                        <th class="py-2.5 px-3 text-right">Pins</th>
                        <th class="py-2.5 px-3 w-44">Share %</th>
                        <th class="py-2.5 px-3 text-right">24h Saves Vel</th>
                        <th class="py-2.5 px-5 text-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody class="divide-y divide-slate-100 dark:divide-slate-800/80 font-mono tabular-nums">
                      <template x-for="d in (activeCreatorDetail?.domains || [])" :key="d.domain">
                        <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition">
                          <td class="py-2.5 px-5 font-sans">
                            <div class="flex items-center gap-2 min-w-0">
                              <span class="font-mono font-semibold text-slate-900 dark:text-slate-100 truncate max-w-[220px]" x-text="d.domain"></span>
                              <template x-if="d.is_primary">
                                <span class="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shrink-0">Primary</span>
                              </template>
                            </div>
                          </td>
                          <td class="py-2.5 px-3 text-right font-semibold text-slate-900 dark:text-slate-100" x-text="formatNumber(d.pin_count || 0)"></td>
                          <td class="py-2.5 px-3">
                            <div class="flex items-center gap-2">
                              <div class="flex-1 h-1.5 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                                <div class="h-full rounded-full bg-slate-800 dark:bg-slate-300" :style="'width: ' + Math.min(100, Math.max(2, Number(d.share_pct || 0))) + '%'"></div>
                              </div>
                              <span class="w-11 text-right text-[11px] text-slate-600 dark:text-slate-300" x-text="Number(d.share_pct || 0).toFixed(1) + '%'"></span>
                            </div>
                          </td>
                          <td class="py-2.5 px-3 text-right">
                            <template x-if="Number(d.daily_saves_velocity || 0) > 0">
                              <span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400"
                                    x-text="formatVelocity(d.daily_saves_velocity)"></span>
                            </template>
                            <template x-if="!(Number(d.daily_saves_velocity || 0) > 0)">
                              <span class="text-slate-500 dark:text-slate-400" x-text="formatVelocity(d.daily_saves_velocity)"></span>
                            </template>
                          </td>
                          <td class="py-2.5 px-5 text-right font-sans">
                            <div class="inline-flex items-center justify-end gap-1.5">
                              <button type="button" @click="filterCreatorPinsByDomain(d.domain)"
                                      class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-[11px] font-semibold text-slate-700 dark:text-slate-300 transition cursor-pointer whitespace-nowrap">
                                Filter Pins
                              </button>
                              <button type="button" @click="toggleDomainWatchlist(d)"
                                      class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-semibold transition cursor-pointer whitespace-nowrap"
                                      :class="(d.is_watchlisted || isDomainWatchlisted(d.domain))
                                        ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                                        : 'border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'">
                                <span x-show="d.is_watchlisted || isDomainWatchlisted(d.domain)" class="inline-flex items-center gap-1">
                                  <i data-lucide="check" class="w-3 h-3" aria-hidden="true"></i>
                                  <span>Watchlisted</span>
                                </span>
                                <span x-show="!(d.is_watchlisted || isDomainWatchlisted(d.domain))" class="inline-flex items-center gap-1">
                                  <i data-lucide="plus" class="w-3 h-3" aria-hidden="true"></i>
                                  <span>Watchlist</span>
                                </span>
                              </button>
                              <template x-if="d.has_domain_dossier === true || d.is_watchlisted || isDomainWatchlisted(d.domain)">
                                <a :href="'/domains/' + encodeURIComponent(d.domain)"
                                   class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-[11px] font-semibold text-slate-700 dark:text-slate-300 transition whitespace-nowrap">
                                  <span>Inspect</span>
                                  <i data-lucide="arrow-right" class="w-3 h-3" aria-hidden="true"></i>
                                </a>
                              </template>
                              <template x-if="!(d.has_domain_dossier === true || d.is_watchlisted || isDomainWatchlisted(d.domain))">
                                <a :href="safeUrl('https://' + d.domain)"
                                   target="_blank" rel="noopener noreferrer"
                                   class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-[11px] font-semibold text-slate-700 dark:text-slate-300 transition whitespace-nowrap">
                                  <span>Visit</span>
                                  <i data-lucide="arrow-up-right" class="w-3 h-3" aria-hidden="true"></i>
                                </a>
                              </template>
                            </div>
                          </td>
                        </tr>
                      </template>
                    </tbody>
                  </table>
                </div>
              </template>

              <!-- Clickable Linkless Footer Row ("Uploaded by user (Linkless)" -> Account Pins Linkless filter) -->
              <template x-if="((activeCreatorDetail?.domains || []).length > 0 || Number(activeCreatorDetail?.linkless_summary?.pin_count || 0) > 0)">
                <button type="button" @click="filterCreatorPinsLinkless()"
                        class="w-full text-left px-5 py-2.5 border-t border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/50 hover:bg-slate-100 dark:hover:bg-slate-800/60 flex flex-wrap items-center justify-between gap-2 text-xs transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
                  <span class="font-medium text-slate-700 dark:text-slate-200 inline-flex items-center gap-1.5">
                    <span>Uploaded by user (Linkless)</span>
                    <span class="text-[10px] font-semibold text-slate-500 dark:text-slate-400">· Filter Pins →</span>
                  </span>
                  <div class="flex items-center gap-3 font-mono tabular-nums text-slate-600 dark:text-slate-300">
                    <span x-text="formatNumber(activeCreatorDetail?.linkless_summary?.pin_count || 0) + ' pins'"></span>
                    <span>·</span>
                    <span x-text="Number(activeCreatorDetail?.linkless_summary?.share_pct || 0).toFixed(1) + '% share'"></span>
                  </div>
                </button>
              </template>

              <!-- Empty Full-Sweep State -->
              <template x-if="activeCreatorDetail?.has_full_sweep !== false && (activeCreatorDetail?.domains || []).length === 0 && Number(activeCreatorDetail?.linkless_summary?.pin_count || 0) === 0">
                <div class="px-5 py-6 text-center text-xs text-slate-500 dark:text-slate-400">
                  No outbound domains indexed yet. Run a Full Sweep crawl to populate domain analytics.
                </div>
              </template>
            </div>`;
}
