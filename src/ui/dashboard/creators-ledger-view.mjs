/**
 * Creator Hub — View A: Calm `/creators` Radar (Slate Monochrome)
 *
 * 3 calm monochrome filters ONLY: All Creators, 24h Surges, Watchlisted.
 * Default sort: 24h Audience Gain descending.
 * 3 calm per-row actions ONLY: Quick Peek 50, Watchlist toggle (Lucide icon), Remove.
 */
import { renderCampaignWorkspaceHeader } from '../campaign-workspace-header.mjs';
import { renderStudioTh, renderPaginationBar } from '../shared/ssr-primitives.mjs';

function renderLedgerMetricTd({ valueExpr, capExpr, deltaExpr, primaryTone = 'pae-text' }) {
  return `<td class="py-3 px-3 text-right">
    <div class="font-semibold ${primaryTone}" x-text="${valueExpr}" :title="${capExpr} ? 'At 10M+ public cap' : ''"></div>
    <div class="mt-0.5">
      <template x-if="${capExpr}">
        <span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-sans font-semibold bg-amber-50 text-amber-800 border border-amber-200 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800/60">At 10M+ cap</span>
      </template>
      <template x-if="!(${capExpr}) && Number(${deltaExpr}) > 0">
        <span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400" x-text="'+' + formatNumber(${deltaExpr}) + ' 24h'"></span>
      </template>
      <template x-if="!(${capExpr}) && !(Number(${deltaExpr}) > 0)">
        <span class="text-[10px] text-slate-400" x-text="formatDelta(${deltaExpr}, ' 24h')"></span>
      </template>
    </div>
  </td>`;
}

export function renderCreatorsLedgerView({ safeFolderId = '' } = {}) {
  const filterBtn = (key, label) =>
    `<button type="button" @click="competitorFilter = '${key}'" class="px-3 py-1.5 rounded-lg transition cursor-pointer" :class="competitorFilter === '${key}' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">${label}</button>`;
  const verifiedChip = `<template x-if="c.verified_domain === true"><span class="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[9px] font-sans font-semibold bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800/60 shrink-0"><i data-lucide="check" class="w-2.5 h-2.5" aria-hidden="true"></i><span>Verified</span></span></template>`;

  return `      <!-- VIEW A: CALM CREATORS RADAR -->
      <template x-if="!activeCreator && !creatorPreviewState">
        <div class="space-y-6">
          ${safeFolderId ? renderCampaignWorkspaceHeader({ activeRoom: 'creators', folderId: safeFolderId }) : ''}

          <!-- Global Scope Header -->
          <template x-if="!scopedFolderId">
            <div class="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
              <div>
                <h1 class="text-2xl font-bold tracking-tight pae-text">Creators Radar</h1>
                <p class="text-sm pae-muted mt-1">Monitor creator audience surges, impressions, catalog volume, and linked websites.</p>
              </div>
              <div class="flex flex-wrap items-center gap-2">
                <a href="/watchlist" class="pae-btn px-3 py-2 font-semibold"><i data-lucide="bookmark" class="w-3.5 h-3.5" aria-hidden="true"></i><span>Watchlist</span></a>
                <button type="button" @click="exportCompetitorsCsv()" class="pae-btn px-3 py-2 font-semibold"><i data-lucide="download" class="w-3.5 h-3.5" aria-hidden="true"></i><span>Export CSV</span></button>
                <button type="button" @click="openAddCompetitorModal()" class="pae-btn-pri px-3.5 py-2"><i data-lucide="user-plus" class="w-3.5 h-3.5" aria-hidden="true"></i><span>Track Creator</span></button>
              </div>
            </div>
          </template>

          <!-- Campaign Folder Scoped Control Bar -->
          <template x-if="scopedFolderId">
            <div class="space-y-4">
              <div class="pae-card p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <div class="flex items-center gap-2">
                    <h2 class="text-sm font-semibold pae-text">Campaign Creators</h2>
                    <span class="pae-badge pae-num rounded-md font-semibold" x-text="(filteredCompetitors ? filteredCompetitors.length : 0) + ' creators'"></span>
                  </div>
                  <p class="text-xs pae-muted mt-0.5">Creators linked manually or discovered from campaign SERPs.</p>
                </div>
                <div class="flex flex-wrap items-center gap-2">
                  <button type="button" @click="openAssignExistingCreatorModal()" class="pae-btn px-3 py-1.5 font-semibold"><i data-lucide="user-check" class="w-3.5 h-3.5" aria-hidden="true"></i><span>Assign Existing</span></button>
                  <button type="button" @click="openAddCompetitorModal()" class="pae-btn-pri px-3 py-1.5"><i data-lucide="user-plus" class="w-3.5 h-3.5" aria-hidden="true"></i><span>Track Creator</span></button>
                </div>
              </div>

              <!-- Folder-Wide Summary Totals Ribbon -->
              <div class="pae-card grid grid-cols-2 sm:grid-cols-4 gap-3 p-4 pae-num folderCompetitorTotals">
                <div class="flex flex-col gap-0.5">
                  <span class="text-[10px] font-sans uppercase tracking-wider pae-muted font-semibold">Combined Audience</span>
                  <span class="text-base font-bold pae-text" x-text="formatNumber(folderCompetitorTotals?.combined_audience || totalAudienceSum || 0)">0</span>
                  <span class="text-[11px] font-semibold" :class="Number(folderCompetitorTotals?.delta_24h || 0) > 0 ? 'text-emerald-700 dark:text-emerald-400' : 'pae-muted'" x-text="formatDelta(folderCompetitorTotals?.delta_24h, ' 24h')">—</span>
                </div>
                <div class="flex flex-col gap-0.5">
                  <span class="text-[10px] font-sans uppercase tracking-wider pae-muted font-semibold">Combined Impressions</span>
                  <span class="text-base font-bold pae-text" x-text="formatNumber(folderCompetitorTotals?.combined_impressions || 0)">0</span>
                  <span class="text-[11px] font-sans pae-muted">Profile impressions</span>
                </div>
                <div class="flex flex-col gap-0.5">
                  <span class="text-[10px] font-sans uppercase tracking-wider pae-muted font-semibold">Combined Catalog Pins</span>
                  <span class="text-base font-bold pae-text" x-text="formatNumber(folderCompetitorTotals?.combined_pins || 0)">0</span>
                  <span class="text-[11px] pae-muted" x-text="(folderCompetitorTotals?.total_creators || 0) + ' creators'"></span>
                </div>
                <div class="flex flex-col gap-0.5">
                  <span class="text-[10px] font-sans uppercase tracking-wider pae-muted font-semibold">Avg Pinning Cadence</span>
                  <span class="text-base font-bold pae-text" x-text="Number(folderCompetitorTotals?.avg_pinning_cadence || 0) > 0 ? (folderCompetitorTotals.avg_pinning_cadence + '/d') : '—'">—</span>
                  <span class="text-[11px] font-sans pae-muted">Daily output</span>
                </div>
              </div>
            </div>
          </template>

          <!-- Main Creators Radar Card -->
          <div class="pae-card overflow-hidden">
            <div class="p-4 border-b pae-border flex flex-col lg:flex-row lg:items-center justify-between gap-3">
              <div class="inline-flex items-center gap-1 p-1 rounded-xl bg-slate-100 dark:bg-slate-950 border pae-border text-xs font-semibold self-start">
                ${filterBtn('all', 'All Creators')}
                ${filterBtn('surges', '24h Surges')}
                ${filterBtn('watchlisted', 'Watchlisted')}
              </div>

              <div class="flex flex-wrap items-center gap-2">
                <template x-if="!scopedFolderId">
                  <select x-model="folderFilter" @change="onFolderFilterChange()" aria-label="Filter by campaign folder" class="pae-input h-9 px-3 cursor-pointer">
                    <option value="">All Campaigns</option>
                    <template x-for="f in foldersList" :key="f.id">
                      <option :value="String(f.id)" x-text="decodeText(f.name) + ' (' + (f.discovered_creator_count ?? f.creator_count ?? 0) + ')'"></option>
                    </template>
                  </select>
                </template>
                <select x-model="competitorSort" aria-label="Sort creators" class="pae-input h-9 px-3 cursor-pointer">
                  <option value="gain_24h_desc">24h Audience Gain ↓</option>
                  <option value="audience_desc">Total Audience ↓</option>
                  <option value="impressions_24h_desc">24h Impressions Delta ↓</option>
                  <option value="impressions_desc">Impressions ↓</option>
                  <option value="pins_desc">Total Pins ↓</option>
                </select>
                <div class="relative w-full sm:w-56">
                  <i data-lucide="search" class="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" aria-hidden="true"></i>
                  <input type="text" x-model.debounce.150ms="competitorSearch" aria-label="Search creators" placeholder="Search handle, name, domain..." class="pae-input w-full h-9 pl-8 pr-3" />
                </div>
                <span class="pae-badge pae-num px-2.5 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap" x-text="formatNumber(filteredCompetitors.length) + ' creators'"></span>
              </div>
            </div>

            <div class="overflow-x-auto">
              <table class="w-full text-left text-xs">
                <thead>
                  <tr class="border-b pae-border bg-slate-50 dark:bg-slate-950/60">
                    ${renderStudioTh({ label: 'Creator', className: 'py-3 px-4' })}
                    ${renderStudioTh({ label: 'Total audience', align: 'right', className: 'py-3 px-3' })}
                    ${renderStudioTh({ label: 'Impressions', align: 'right', className: 'py-3 px-3' })}
                    ${renderStudioTh({ label: 'Total Pins', align: 'right', className: 'py-3 px-3' })}
                    ${renderStudioTh({ label: 'Domain', className: 'py-3 px-3' })}
                    ${renderStudioTh({ label: 'Actions', align: 'right', className: 'py-3 px-4' })}
                  </tr>
                </thead>
                <tbody class="divide-y divide-slate-100 dark:divide-slate-800/80 pae-num">
                  <template x-for="c in paginatedCompetitors" :key="getCreatorSelectionKey(c) || ('creator_' + (c.username || 'unknown'))">
                    <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition">
                      <td class="py-3 px-4 font-sans">
                        <a :href="creatorProfileHref(c.username)" @click="onCreatorLinkClick($event, c)" class="flex items-center gap-3 group min-w-0">
                          <template x-if="safeImg(c.avatar_url)">
                            <img :src="safeImg(c.avatar_url)" alt="" loading="lazy" class="w-8 h-8 rounded-full object-cover border pae-border shrink-0" />
                          </template>
                          <template x-if="!safeImg(c.avatar_url)">
                            <div class="w-8 h-8 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border pae-border flex items-center justify-center font-semibold text-xs shrink-0" x-text="cleanHandle(c.username).slice(0, 1).toUpperCase() || '?'"></div>
                          </template>
                          <div class="min-w-0">
                            <div class="flex items-center gap-1.5 min-w-0">
                              <span class="font-semibold pae-text group-hover:underline truncate max-w-[200px]" x-text="decodeText(c.display_name || cleanHandle(c.username))"></span>
                              <template x-if="c.is_removed_404 === true">
                                <span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold text-rose-600 dark:text-rose-400 border shrink-0"
                                      style="background:rgba(225,29,72,.08);border-color:rgba(225,29,72,.35)"
                                      :title="c.removed_at ? ('Removed ' + formatLocaleDate(c.removed_at)) : 'Account returned 404'"
                                      x-text="c.removed_at ? ('Removed · 404 · ' + formatLocaleDate(c.removed_at)) : 'Removed · 404'"></span>
                              </template>
                            </div>
                            <div class="flex flex-wrap items-center gap-1.5 min-w-0 mt-0.5">
                              <span class="text-[11px] pae-num pae-muted truncate max-w-[150px]" x-text="'@' + cleanHandle(c.username)"></span>
                              <template x-if="isCreatorWatchlisted(c)">
                                <span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shrink-0">Watchlisted</span>
                              </template>
                              <template x-if="!isCreatorWatchlisted(c) && (c.discovery_source === 'serp_auto' || c.discovery_source === 'discovered' || c.auto_discovered)">
                                <span class="pae-badge rounded text-[10px] font-semibold shrink-0">SERP Discovered</span>
                              </template>
                              <template x-for="camp in (Array.isArray(c.campaigns) ? c.campaigns.slice(0, 2) : [])" :key="'camp-' + (camp.folder_id || camp.name)">
                                <span class="pae-badge rounded text-[10px] truncate max-w-[120px]" x-text="decodeText(camp.name)"></span>
                              </template>
                              <template x-if="Array.isArray(c.campaigns) && c.campaigns.length > 2">
                                <span class="pae-badge rounded text-[10px] font-mono shrink-0" :title="c.campaigns.map(x => decodeText(x.name)).join(', ')" x-text="'+' + (c.campaigns.length - 2)"></span>
                              </template>
                            </div>
                          </div>
                        </a>
                      </td>

                      ${renderLedgerMetricTd({ valueExpr: 'formatCeilingMetric(c.monthly_reach)', capExpr: 'isAtMetricCap(c.monthly_reach, c.at_reach_cap)', deltaExpr: 'c.delta_reach_24h ?? c.delta_24h ?? 0', primaryTone: 'pae-text' })}
                      ${renderLedgerMetricTd({ valueExpr: 'formatCeilingMetric(c.profile_views)', capExpr: 'isAtMetricCap(c.profile_views, c.at_views_cap)', deltaExpr: 'c.delta_views_24h ?? 0', primaryTone: 'text-slate-700 dark:text-slate-300' })}

                      <td class="py-3 px-3 text-right font-semibold text-slate-800 dark:text-slate-200" x-text="formatNumber(c.total_pins)"></td>

                      <td class="py-3 px-3">
                        <template x-if="extractCreatorDomain(c) && c.has_domain_dossier === true">
                          <div class="inline-flex items-center gap-1.5 max-w-[200px]">
                            <a :href="'/domains/' + encodeURIComponent(extractCreatorDomain(c))" class="text-slate-700 dark:text-slate-300 hover:text-slate-950 dark:hover:text-white hover:underline truncate" x-text="extractCreatorDomain(c)"></a>
                            ${verifiedChip}
                          </div>
                        </template>
                        <template x-if="extractCreatorDomain(c) && c.has_domain_dossier !== true">
                          <div class="inline-flex items-center gap-1.5 max-w-[200px]">
                            <a :href="safeUrl(c.website_url || ('https://' + extractCreatorDomain(c)))" target="_blank" rel="noopener noreferrer" class="inline-flex items-center gap-1 pae-muted hover:text-slate-950 dark:hover:text-white hover:underline min-w-0" :title="'Visit ' + extractCreatorDomain(c) + ' externally'">
                              <span class="truncate" x-text="extractCreatorDomain(c)"></span>
                              <i data-lucide="external-link" class="w-2.5 h-2.5 shrink-0" aria-hidden="true"></i>
                            </a>
                            ${verifiedChip}
                          </div>
                        </template>
                        <template x-if="!extractCreatorDomain(c)"><span class="text-slate-400">—</span></template>
                      </td>

                      <td class="py-3 px-4 text-right font-sans">
                        <div class="inline-flex items-center justify-end gap-1.5">
                          <button type="button" @click.stop="openCreatorVisualFeed(c.username)" aria-label="Quick Peek 50 pins" class="pae-btn px-2.5 py-1 rounded-lg text-[11px] font-semibold whitespace-nowrap">Quick Peek 50</button>
                          <button type="button" @click.stop="toggleCreatorWatchlist(c)"
                                  class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-semibold transition cursor-pointer whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                                  :class="isCreatorWatchlisted(c) ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300'">
                            <span x-show="isCreatorWatchlisted(c)" class="inline-flex items-center gap-1"><i data-lucide="check" class="w-3 h-3" aria-hidden="true"></i><span>Watchlisted</span></span>
                            <span x-show="!isCreatorWatchlisted(c)" class="inline-flex items-center gap-1"><i data-lucide="plus" class="w-3 h-3" aria-hidden="true"></i><span>Watchlist</span></span>
                          </button>
                          <button type="button" @click.stop="deleteCompetitor(c)" :aria-label="(scopedFolderId || folderFilter) ? ('Remove @' + cleanHandle(c.username) + ' from campaign') : ('Remove @' + cleanHandle(c.username))" class="pae-btn px-2.5 py-1 rounded-lg text-[11px] font-semibold">Remove</button>
                        </div>
                      </td>
                    </tr>
                  </template>
                </tbody>
              </table>
            </div>

            <template x-if="!isLoading && filteredCompetitors.length === 0">
              <div class="py-14 px-6 text-center space-y-2">
                <p class="text-sm font-semibold pae-text">No creators match this filter</p>
                <p class="text-xs pae-muted">Adjust your search or filter, or add a creator handle to start monitoring.</p>
                <div class="pt-2"><button type="button" @click="openAddCompetitorModal()" class="pae-btn-pri px-3.5 py-2">Track Creator</button></div>
              </div>
            </template>

            ${renderPaginationBar({
              showExpr: 'filteredCompetitors.length > 0',
              summaryExpr: "'Showing ' + (((competitorPage - 1) * competitorPageSize) + 1) + '–' + Math.min(competitorPage * competitorPageSize, filteredCompetitors.length) + ' of ' + formatNumber(filteredCompetitors.length)",
              pageExpr: 'competitorPage',
              totalPagesExpr: 'totalCompetitorPages',
              prevClick: 'competitorPage = Math.max(1, competitorPage - 1)',
              nextClick: 'competitorPage = Math.min(totalCompetitorPages, competitorPage + 1)',
              className: 'px-4 py-3 border-t pae-border bg-slate-50 dark:bg-slate-950/60'
            })}
          </div>
        </div>
      </template>`;
}
