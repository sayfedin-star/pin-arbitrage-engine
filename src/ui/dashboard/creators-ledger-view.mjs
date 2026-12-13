/**
 * Creator Hub — View A: Calm `/creators` Radar (Slate Monochrome)
 *
 * 3 calm monochrome filters ONLY: All Creators, 24h Surges, Watchlisted.
 * Default sort: 24h Audience Gain descending.
 * 3 calm per-row actions ONLY: Quick Peek 50, Watchlist toggle (Lucide icon), Remove.
 */
import { renderCampaignWorkspaceHeader } from '../campaign-workspace-header.mjs';

export function renderCreatorsLedgerView({ safeFolderId = '' } = {}) {
  return `      <!-- VIEW A: CALM CREATORS RADAR -->
      <template x-if="!activeCreator && !creatorPreviewState">
        <div class="space-y-6">
          ${safeFolderId ? renderCampaignWorkspaceHeader({ activeRoom: 'creators', folderId: safeFolderId }) : ''}

          <!-- Global Scope Header -->
          <template x-if="!scopedFolderId">
            <div class="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
              <div>
                <h1 class="text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100">Creators Radar</h1>
                <p class="text-sm text-slate-500 dark:text-slate-400 mt-1">Monitor creator audience surges, impressions, catalog volume, and linked websites.</p>
              </div>
              <div class="flex flex-wrap items-center gap-2">
                <a href="/watchlist"
                   class="px-3 py-2 text-xs font-semibold rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 transition inline-flex items-center gap-1.5">
                  <i data-lucide="bookmark" class="w-3.5 h-3.5" aria-hidden="true"></i>
                  <span>Watchlist</span>
                </a>
                <button type="button" @click="exportCompetitorsCsv()"
                        class="px-3 py-2 text-xs font-semibold rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 transition inline-flex items-center gap-1.5 cursor-pointer">
                  <i data-lucide="download" class="w-3.5 h-3.5" aria-hidden="true"></i>
                  <span>Export CSV</span>
                </button>
                <button type="button" @click="openAddCompetitorModal()"
                        class="px-3.5 py-2 text-xs font-semibold rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white transition inline-flex items-center gap-1.5 cursor-pointer">
                  <i data-lucide="user-plus" class="w-3.5 h-3.5" aria-hidden="true"></i>
                  <span>Track Creator</span>
                </button>
              </div>
            </div>
          </template>

          <!-- Campaign Folder Scoped Control Bar -->
          <template x-if="scopedFolderId">
            <div class="space-y-4">
              <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-4 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                <div>
                  <div class="flex items-center gap-2">
                    <h2 class="text-sm font-semibold text-slate-900 dark:text-slate-100">Campaign Creators</h2>
                    <span class="px-2 py-0.5 rounded-md text-[11px] font-mono tabular-nums font-semibold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700" x-text="(filteredCompetitors ? filteredCompetitors.length : 0) + ' creators'"></span>
                  </div>
                  <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">Creators linked manually or discovered from campaign SERPs.</p>
                </div>
                <div class="flex flex-wrap items-center gap-2">
                  <button type="button" @click="openAssignExistingCreatorModal()"
                          class="px-3 py-1.5 text-xs font-semibold rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 transition inline-flex items-center gap-1.5 cursor-pointer">
                    <i data-lucide="user-check" class="w-3.5 h-3.5" aria-hidden="true"></i>
                    <span>Assign Existing</span>
                  </button>
                  <button type="button" @click="openAddCompetitorModal()"
                          class="px-3 py-1.5 text-xs font-semibold rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white transition inline-flex items-center gap-1.5 cursor-pointer">
                    <i data-lucide="user-plus" class="w-3.5 h-3.5" aria-hidden="true"></i>
                    <span>Track Creator</span>
                  </button>
                </div>
              </div>

              <!-- Folder-Wide Summary Totals Ribbon -->
              <div class="grid grid-cols-2 sm:grid-cols-4 gap-3 p-4 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 font-mono tabular-nums folderCompetitorTotals">
                <div class="flex flex-col gap-0.5">
                  <span class="text-[10px] font-sans uppercase tracking-wider text-slate-500 dark:text-slate-400 font-semibold">Combined Audience</span>
                  <span class="text-base font-bold text-slate-900 dark:text-slate-100" x-text="formatNumber(folderCompetitorTotals?.combined_audience || totalAudienceSum || 0)">0</span>
                  <span class="text-[11px] font-semibold"
                        :class="Number(folderCompetitorTotals?.delta_24h || 0) > 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400'"
                        x-text="formatDelta(folderCompetitorTotals?.delta_24h, ' 24h')">—</span>
                </div>
                <div class="flex flex-col gap-0.5">
                  <span class="text-[10px] font-sans uppercase tracking-wider text-slate-500 dark:text-slate-400 font-semibold">Combined Impressions</span>
                  <span class="text-base font-bold text-slate-900 dark:text-slate-100" x-text="formatNumber(folderCompetitorTotals?.combined_impressions || 0)">0</span>
                  <span class="text-[11px] font-sans text-slate-500 dark:text-slate-400">Profile impressions</span>
                </div>
                <div class="flex flex-col gap-0.5">
                  <span class="text-[10px] font-sans uppercase tracking-wider text-slate-500 dark:text-slate-400 font-semibold">Combined Catalog Pins</span>
                  <span class="text-base font-bold text-slate-900 dark:text-slate-100" x-text="formatNumber(folderCompetitorTotals?.combined_pins || 0)">0</span>
                  <span class="text-[11px] text-slate-500 dark:text-slate-400" x-text="(folderCompetitorTotals?.total_creators || 0) + ' creators'"></span>
                </div>
                <div class="flex flex-col gap-0.5">
                  <span class="text-[10px] font-sans uppercase tracking-wider text-slate-500 dark:text-slate-400 font-semibold">Avg Pinning Cadence</span>
                  <span class="text-base font-bold text-slate-900 dark:text-slate-100" x-text="Number(folderCompetitorTotals?.avg_pinning_cadence || 0) > 0 ? (folderCompetitorTotals.avg_pinning_cadence + '/d') : '—'">—</span>
                  <span class="text-[11px] font-sans text-slate-500 dark:text-slate-400">Daily output</span>
                </div>
              </div>
            </div>
          </template>

          <!-- Main Creators Radar Card -->
          <div class="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 overflow-hidden">
            <!-- Filter, Sort & Search Bar -->
            <div class="p-4 border-b border-slate-200 dark:border-slate-800 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
              <!-- Strictly 3 Calm Monochrome Filters -->
              <div class="inline-flex items-center gap-1 p-1 rounded-xl bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs font-semibold self-start">
                <button type="button" @click="competitorFilter = 'all'"
                        class="px-3 py-1.5 rounded-lg transition cursor-pointer"
                        :class="competitorFilter === 'all' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">
                  All Creators
                </button>
                <button type="button" @click="competitorFilter = 'surges'"
                        class="px-3 py-1.5 rounded-lg transition cursor-pointer"
                        :class="competitorFilter === 'surges' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">
                  24h Surges
                </button>
                <button type="button" @click="competitorFilter = 'watchlisted'"
                        class="px-3 py-1.5 rounded-lg transition cursor-pointer"
                        :class="competitorFilter === 'watchlisted' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">
                  Watchlisted
                </button>
              </div>

              <div class="flex flex-wrap items-center gap-2">
                <!-- Campaign Folder Scope Selector (Global View) -->
                <template x-if="!scopedFolderId">
                  <select x-model="folderFilter" @change="onFolderFilterChange()" aria-label="Filter by campaign folder"
                          class="h-9 px-3 text-xs rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-slate-700 dark:text-slate-300 focus:outline-none focus:ring-2 focus:ring-slate-500 cursor-pointer">
                    <option value="">All Campaigns</option>
                    <template x-for="f in foldersList" :key="f.id">
                      <option :value="String(f.id)" x-text="decodeText(f.name) + ' (' + (f.discovered_creator_count ?? f.creator_count ?? 0) + ')'"></option>
                    </template>
                  </select>
                </template>

                <!-- Sort Selector (Default: 24h Audience Gain Desc) -->
                <select x-model="competitorSort" aria-label="Sort creators"
                        class="h-9 px-3 text-xs rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-slate-700 dark:text-slate-300 focus:outline-none focus:ring-2 focus:ring-slate-500 cursor-pointer">
                  <option value="gain_24h_desc">24h Audience Gain ↓</option>
                  <option value="audience_desc">Total Audience ↓</option>
                  <option value="impressions_24h_desc">24h Impressions Delta ↓</option>
                  <option value="impressions_desc">Impressions ↓</option>
                  <option value="pins_desc">Total Pins ↓</option>
                </select>

                <!-- Search Input -->
                <div class="relative w-full sm:w-56">
                  <i data-lucide="search" class="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" aria-hidden="true"></i>
                  <input type="text" x-model.debounce.150ms="competitorSearch" aria-label="Search creators"
                         placeholder="Search handle, name, domain..."
                         class="w-full h-9 pl-8 pr-3 text-xs rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-500" />
                </div>

                <span class="px-2.5 py-1.5 rounded-lg text-xs font-mono tabular-nums font-semibold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 whitespace-nowrap"
                      x-text="formatNumber(filteredCompetitors.length) + ' creators'"></span>
              </div>
            </div>

            <!-- Creators Radar Table -->
            <div class="overflow-x-auto">
              <table class="w-full text-left text-xs">
                <thead>
                  <tr class="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                    <th class="py-3 px-4">Creator</th>
                    <th class="py-3 px-3 text-right">Total audience</th>
                    <th class="py-3 px-3 text-right">Impressions</th>
                    <th class="py-3 px-3 text-right">Total Pins</th>
                    <th class="py-3 px-3">Domain</th>
                    <th class="py-3 px-4 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-slate-100 dark:divide-slate-800/80 font-mono tabular-nums">
                  <template x-for="c in paginatedCompetitors" :key="getCreatorSelectionKey(c) || ('creator_' + (c.username || 'unknown'))">
                    <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition">
                      <!-- Creator Handle -> Account Studio -->
                      <td class="py-3 px-4 font-sans">
                        <a :href="creatorProfileHref(c.username)"
                           @click="onCreatorLinkClick($event, c)"
                           class="flex items-center gap-3 group min-w-0">
                          <template x-if="safeImg(c.avatar_url)">
                            <img :src="safeImg(c.avatar_url)" alt="" loading="lazy"
                                 class="w-8 h-8 rounded-full object-cover border border-slate-200 dark:border-slate-800 shrink-0" />
                          </template>
                          <template x-if="!safeImg(c.avatar_url)">
                            <div class="w-8 h-8 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 flex items-center justify-center font-semibold text-xs shrink-0"
                                 x-text="cleanHandle(c.username).slice(0, 1).toUpperCase() || '?'"></div>
                          </template>
                          <div class="min-w-0">
                            <div class="flex items-center gap-1.5 min-w-0">
                              <span class="font-semibold text-slate-900 dark:text-slate-100 group-hover:underline truncate max-w-[200px]"
                                    x-text="decodeText(c.display_name || cleanHandle(c.username))"></span>
                              <template x-if="c.is_removed_404 === true">
                                <span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold text-rose-600 dark:text-rose-400 border shrink-0"
                                      style="background:rgba(225,29,72,.08);border-color:rgba(225,29,72,.35)"
                                      :title="c.removed_at ? ('Removed ' + formatLocaleDate(c.removed_at)) : 'Account returned 404'"
                                      x-text="c.removed_at ? ('Removed · 404 · ' + formatLocaleDate(c.removed_at)) : 'Removed · 404'"></span>
                              </template>
                            </div>
                            <div class="flex flex-wrap items-center gap-1.5 min-w-0 mt-0.5">
                              <span class="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400 truncate max-w-[150px]"
                                    x-text="'@' + cleanHandle(c.username)"></span>
                              <template x-if="isCreatorWatchlisted(c)">
                                <span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shrink-0">Watchlisted</span>
                              </template>
                              <template x-if="!isCreatorWatchlisted(c) && (c.discovery_source === 'serp_auto' || c.discovery_source === 'discovered' || c.auto_discovered)">
                                <span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold bg-slate-100 text-slate-600 border border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700 shrink-0">SERP Discovered</span>
                              </template>
                              <template x-for="camp in (Array.isArray(c.campaigns) ? c.campaigns.slice(0, 2) : [])" :key="'camp-' + (camp.folder_id || camp.name)">
                                <span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium bg-slate-100 text-slate-700 border border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700 truncate max-w-[120px]"
                                      x-text="decodeText(camp.name)"></span>
                              </template>
                              <template x-if="Array.isArray(c.campaigns) && c.campaigns.length > 2">
                                <span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-mono font-medium bg-slate-100 text-slate-600 border border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700 shrink-0"
                                      :title="c.campaigns.map(x => decodeText(x.name)).join(', ')"
                                      x-text="'+' + (c.campaigns.length - 2)"></span>
                              </template>
                            </div>
                          </div>
                        </a>
                      </td>

                      <!-- Total audience + 24h Gain / 10M+ Cap -->
                      <td class="py-3 px-3 text-right">
                        <div class="font-semibold text-slate-900 dark:text-slate-100"
                             x-text="formatCeilingMetric(c.monthly_reach)"
                             :title="isAtMetricCap(c.monthly_reach, c.at_reach_cap) ? 'At 10M+ public cap' : ''"></div>
                        <div class="mt-0.5">
                          <template x-if="isAtMetricCap(c.monthly_reach, c.at_reach_cap)">
                            <span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-sans font-semibold bg-amber-50 text-amber-800 border border-amber-200 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800/60">At 10M+ cap</span>
                          </template>
                          <template x-if="!isAtMetricCap(c.monthly_reach, c.at_reach_cap) && Number(c.delta_reach_24h ?? c.delta_24h ?? 0) > 0">
                            <span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400"
                                  x-text="'+' + formatNumber(c.delta_reach_24h ?? c.delta_24h) + ' 24h'"></span>
                          </template>
                          <template x-if="!isAtMetricCap(c.monthly_reach, c.at_reach_cap) && !(Number(c.delta_reach_24h ?? c.delta_24h ?? 0) > 0)">
                            <span class="text-[10px] text-slate-400"
                                  x-text="formatDelta(c.delta_reach_24h ?? c.delta_24h, ' 24h')"></span>
                          </template>
                        </div>
                      </td>

                      <!-- Impressions + 24h Delta / 10M+ Cap -->
                      <td class="py-3 px-3 text-right">
                        <div class="font-semibold text-slate-700 dark:text-slate-300"
                             x-text="formatCeilingMetric(c.profile_views)"
                             :title="isAtMetricCap(c.profile_views, c.at_views_cap) ? 'At 10M+ public cap' : ''"></div>
                        <div class="mt-0.5">
                          <template x-if="isAtMetricCap(c.profile_views, c.at_views_cap)">
                            <span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-sans font-semibold bg-amber-50 text-amber-800 border border-amber-200 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800/60">At 10M+ cap</span>
                          </template>
                          <template x-if="!isAtMetricCap(c.profile_views, c.at_views_cap) && Number(c.delta_views_24h ?? 0) > 0">
                            <span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400"
                                  x-text="'+' + formatNumber(c.delta_views_24h) + ' 24h'"></span>
                          </template>
                          <template x-if="!isAtMetricCap(c.profile_views, c.at_views_cap) && !(Number(c.delta_views_24h ?? 0) > 0)">
                            <span class="text-[10px] text-slate-400"
                                  x-text="formatDelta(c.delta_views_24h, ' 24h')"></span>
                          </template>
                        </div>
                      </td>

                      <!-- Total Pins -->
                      <td class="py-3 px-3 text-right font-semibold text-slate-800 dark:text-slate-200"
                          x-text="formatNumber(c.total_pins)"></td>

                      <!-- Domain (Zero-404: internal ONLY when has_domain_dossier === true; Verified ONLY when verified_domain === true) -->
                      <td class="py-3 px-3">
                        <template x-if="extractCreatorDomain(c) && c.has_domain_dossier === true">
                          <div class="inline-flex items-center gap-1.5 max-w-[200px]">
                            <a :href="'/domains/' + encodeURIComponent(extractCreatorDomain(c))"
                               class="text-slate-700 dark:text-slate-300 hover:text-slate-950 dark:hover:text-white hover:underline truncate"
                               x-text="extractCreatorDomain(c)"></a>
                            <template x-if="c.verified_domain === true">
                              <span class="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[9px] font-sans font-semibold bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800/60 shrink-0">
                                <i data-lucide="check" class="w-2.5 h-2.5" aria-hidden="true"></i>
                                <span>Verified</span>
                              </span>
                            </template>
                          </div>
                        </template>
                        <template x-if="extractCreatorDomain(c) && c.has_domain_dossier !== true">
                          <div class="inline-flex items-center gap-1.5 max-w-[200px]">
                            <a :href="safeUrl(c.website_url || ('https://' + extractCreatorDomain(c)))"
                               target="_blank" rel="noopener noreferrer"
                               class="inline-flex items-center gap-1 text-slate-600 dark:text-slate-400 hover:text-slate-950 dark:hover:text-white hover:underline min-w-0"
                               :title="'Visit ' + extractCreatorDomain(c) + ' externally'">
                              <span class="truncate" x-text="extractCreatorDomain(c)"></span>
                              <i data-lucide="external-link" class="w-2.5 h-2.5 shrink-0" aria-hidden="true"></i>
                            </a>
                            <template x-if="c.verified_domain === true">
                              <span class="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[9px] font-sans font-semibold bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800/60 shrink-0">
                                <i data-lucide="check" class="w-2.5 h-2.5" aria-hidden="true"></i>
                                <span>Verified</span>
                              </span>
                            </template>
                          </div>
                        </template>
                        <template x-if="!extractCreatorDomain(c)">
                          <span class="text-slate-400">—</span>
                        </template>
                      </td>

                      <!-- Strictly 3 Calm Per-Row Actions -->
                      <td class="py-3 px-4 text-right font-sans">
                        <div class="inline-flex items-center justify-end gap-1.5">
                          <button type="button" @click.stop="openCreatorVisualFeed(c.username)"
                                  aria-label="Quick Peek 50 pins"
                                  class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-[11px] font-semibold text-slate-700 dark:text-slate-300 transition cursor-pointer whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
                            Quick Peek 50
                          </button>
                          <button type="button" @click.stop="toggleCreatorWatchlist(c)"
                                  class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-semibold transition cursor-pointer whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                                  :class="isCreatorWatchlisted(c)
                                    ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                                    : 'border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300'">
                            <span x-show="isCreatorWatchlisted(c)" class="inline-flex items-center gap-1">
                              <i data-lucide="check" class="w-3 h-3" aria-hidden="true"></i>
                              <span>Watchlisted</span>
                            </span>
                            <span x-show="!isCreatorWatchlisted(c)" class="inline-flex items-center gap-1">
                              <i data-lucide="plus" class="w-3 h-3" aria-hidden="true"></i>
                              <span>Watchlist</span>
                            </span>
                          </button>
                          <button type="button" @click.stop="deleteCompetitor(c)"
                                  :aria-label="(scopedFolderId || folderFilter) ? ('Remove @' + cleanHandle(c.username) + ' from campaign') : ('Remove @' + cleanHandle(c.username))"
                                  class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-[11px] font-semibold text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
                            Remove
                          </button>
                        </div>
                      </td>
                    </tr>
                  </template>
                </tbody>
              </table>
            </div>

            <!-- Empty State -->
            <template x-if="!isLoading && filteredCompetitors.length === 0">
              <div class="py-14 px-6 text-center space-y-2">
                <p class="text-sm font-semibold text-slate-900 dark:text-slate-100">No creators match this filter</p>
                <p class="text-xs text-slate-500 dark:text-slate-400">Adjust your search or filter, or add a creator handle to start monitoring.</p>
                <div class="pt-2">
                  <button type="button" @click="openAddCompetitorModal()"
                          class="px-3.5 py-2 rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold transition cursor-pointer">
                    Track Creator
                  </button>
                </div>
              </div>
            </template>

            <!-- Pagination Footer -->
            <div x-show="filteredCompetitors.length > 0"
                 class="px-4 py-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
              <span class="font-mono tabular-nums"
                    x-text="'Showing ' + (((competitorPage - 1) * competitorPageSize) + 1) + '–' + Math.min(competitorPage * competitorPageSize, filteredCompetitors.length) + ' of ' + formatNumber(filteredCompetitors.length)"></span>
              <div class="flex items-center gap-2">
                <button type="button" @click="competitorPage = Math.max(1, competitorPage - 1)" :disabled="competitorPage <= 1"
                        class="px-3 py-1 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 font-semibold disabled:opacity-40 hover:bg-slate-50 dark:hover:bg-slate-800 transition cursor-pointer">
                  Previous
                </button>
                <span class="font-mono tabular-nums text-slate-700 dark:text-slate-300" x-text="competitorPage + ' / ' + totalCompetitorPages"></span>
                <button type="button" @click="competitorPage = Math.min(totalCompetitorPages, competitorPage + 1)" :disabled="competitorPage >= totalCompetitorPages"
                        class="px-3 py-1 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 font-semibold disabled:opacity-40 hover:bg-slate-50 dark:hover:bg-slate-800 transition cursor-pointer">
                  Next
                </button>
              </div>
            </div>
          </div>
        </div>
      </template>`;
}
