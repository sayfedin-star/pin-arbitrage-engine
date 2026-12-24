/**
 * Creator Hub — View A: High-Density 8-Column `/creators` Radar (Slate Monochrome)
 *
 * 3 calm monochrome filters ONLY: All Creators, 24h Surges, Watchlisted.
 * Default sort: 24h Audience Gain descending (+ Total Boards descending).
 * 3 inline-SVG per-row actions ONLY: Quick Peek 50 (Eye), Watchlist (Bookmark), Remove (Trash).
 */
import { renderCampaignWorkspaceHeader } from '../campaign-workspace-header.mjs';
import { renderStudioTh, renderPaginationBar } from '../shared/ssr-primitives.mjs';
import { renderIcon } from '../shared/pae-icon.mjs';

const INLINE_VERIFIED_CHECK_SVG = '<svg class="w-2.5 h-2.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"></polyline></svg>';
const INLINE_EXTERNAL_LINK_SVG = '<svg class="w-2.5 h-2.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6"></path><path d="M10 14 21 3"></path><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path></svg>';
const INLINE_EYE_SVG = '<svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"></path><circle cx="12" cy="12" r="3"></circle></svg>';
const INLINE_BOOKMARK_SVG = '<svg class="w-3.5 h-3.5" viewBox="0 0 24 24" :fill="isCreatorWatchlisted(c) ? \'currentColor\' : \'none\'" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z"></path></svg>';
const INLINE_TRASH_SVG = '<svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"></path><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"></path><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"></path><line x1="10" x2="10" y1="11" y2="17"></line><line x1="14" x2="14" y1="11" y2="17"></line></svg>';

function renderLedgerMetricTd({ valueExpr, capExpr, deltaExpr, primaryTone = 'pae-text' }) {
  return `<td class="py-3 px-3 text-right">
    <div class="font-semibold ${primaryTone}" x-text="${valueExpr}"></div>
    <div class="mt-0.5 text-[11px]"
         :class="(${capExpr}) || Number((${deltaExpr}) || 0) === 0 ? 'pae-muted' : (Number((${deltaExpr}) || 0) > 0 ? 'font-semibold text-emerald-700 dark:text-emerald-400' : 'font-semibold text-rose-600 dark:text-rose-400')"
         x-text="(${capExpr}) || Number((${deltaExpr}) || 0) === 0 ? '—' : formatDelta(${deltaExpr})"></div>
  </td>`;
}

export function renderCreatorsLedgerView({ safeFolderId = '' } = {}) {
  const filterBtn = (key, label) =>
    `<button type="button" @click="setCompetitorFilter('${key}')" class="px-3 py-1.5 rounded-lg transition cursor-pointer" :class="competitorFilter === '${key}' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">${label}</button>`;
  const creatorIdentityInner = (external = false) => `<template x-if="safeImg(c.avatar_url)">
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
                            <div class="mt-0.5 flex items-center gap-1 min-w-0 flex-wrap">
                              <span class="text-[11px] pae-num pae-muted truncate block max-w-[180px]" x-text="'@' + cleanHandle(c.username)"></span>
                              ${external ? INLINE_EXTERNAL_LINK_SVG : ''}
                              <template x-if="(scopedFolderId || folderFilter) && c.is_origin_creator">
                                <span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-sans font-semibold bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shrink-0">Origin</span>
                              </template>
                              <template x-if="(scopedFolderId || folderFilter) && c.is_saved_by_pinner">
                                <span class="pae-badge rounded px-1.5 py-0.5 text-[10px] font-sans font-semibold shrink-0">Saved By</span>
                              </template>
                              <template x-if="(scopedFolderId || folderFilter) && c.is_domain_owner">
                                <span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-sans font-semibold bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800/60 shrink-0">Site Owner</span>
                              </template>
                            </div>
                          </div>`;
  const verifiedChip = `<template x-if="c.verified_domain === true"><span class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-sans font-semibold bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800/60 shrink-0">${INLINE_VERIFIED_CHECK_SVG}<span>Verified</span></span></template>`;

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
                <a href="/watchlist" class="pae-btn px-3 py-2 font-semibold">${renderIcon('bookmark', 'w-3.5 h-3.5')}<span>Watchlist</span></a>
                <button type="button" @click="exportCompetitorsCsv()" :disabled="isExportingCreatorsCsv" class="pae-btn px-3 py-2 font-semibold disabled:opacity-50">${renderIcon('download', 'w-3.5 h-3.5')}<span>Export CSV</span></button>
                <button type="button" @click="openAddCompetitorModal()" class="pae-btn-pri px-3.5 py-2">${renderIcon('user-plus', 'w-3.5 h-3.5')}<span>Track Creator</span></button>
              </div>
            </div>
          </template>

          <!-- Campaign Folder Scoped Control Bar -->
          <template x-if="scopedFolderId">
            <div class="space-y-4">
              <div class="pae-card p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <div class="flex items-center gap-2 flex-wrap">
                    <h2 class="text-sm font-semibold pae-text">Campaign Creators</h2>
                    <span class="pae-badge pae-num rounded-md font-semibold" x-text="formatNumber(competitorTotalCount) + ' creators'"></span>
                    <template x-if="folderAutoDiscoverCreators === false">
                      <span class="pae-badge rounded-md text-[10px] font-semibold">Auto-Discovery Off</span>
                    </template>
                  </div>
                  <p class="text-xs pae-muted mt-0.5">Creators linked manually or discovered from campaign SERPs.</p>
                </div>
                <div class="flex flex-wrap items-center gap-2">
                  <button type="button" @click="exportCompetitorsCsv()" :disabled="isExportingCreatorsCsv" class="pae-btn px-3 py-1.5 font-semibold disabled:opacity-50">${renderIcon('download', 'w-3.5 h-3.5')}<span>Export CSV</span></button>
                  <button type="button" @click="openAssignExistingCreatorModal()" class="pae-btn px-3 py-1.5 font-semibold">${renderIcon('user-check', 'w-3.5 h-3.5')}<span>Assign Existing</span></button>
                  <button type="button" @click="openAddCompetitorModal()" class="pae-btn-pri px-3 py-1.5">${renderIcon('user-plus', 'w-3.5 h-3.5')}<span>Track Creator</span></button>
                </div>
              </div>

              <!-- Folder-Wide Summary Totals Ribbon -->
              <div class="pae-card grid grid-cols-2 sm:grid-cols-4 gap-3 p-4 pae-num folderCompetitorTotals">
                <div class="flex flex-col gap-0.5">
                  <span class="text-[10px] font-sans uppercase tracking-wider pae-muted font-semibold">Combined Audience</span>
                  <span class="text-base font-bold pae-text" x-text="formatNumber(folderCompetitorTotals?.combined_audience || 0)">0</span>
                  <span class="text-[11px] font-semibold"
                        :class="Number(folderCompetitorTotals?.delta_24h || 0) > 0 ? 'text-emerald-700 dark:text-emerald-400' : (Number(folderCompetitorTotals?.delta_24h || 0) < 0 ? 'text-rose-600 dark:text-rose-400' : 'pae-muted')"
                        x-text="Number(folderCompetitorTotals?.delta_24h || 0) === 0 ? '—' : formatDelta(folderCompetitorTotals?.delta_24h)">—</span>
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
                <select x-model="competitorSort" @change="setCompetitorSort(competitorSort)" aria-label="Sort creators" class="pae-input h-9 px-3 cursor-pointer">
                  <option value="gain_24h_desc">24h Audience Gain ↓</option>
                  <option value="audience_desc">Total Audience ↓</option>
                  <option value="impressions_24h_desc">24h Impressions Delta ↓</option>
                  <option value="impressions_desc">Impressions ↓</option>
                  <option value="pins_desc">Total Pins ↓</option>
                  <option value="boards_desc">Total Boards ↓</option>
                  <option value="last_pin_desc">Last Pin ↓</option>
                </select>
                <div class="relative w-full sm:w-56">
                  ${renderIcon('search', 'w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2')}
                  <input type="text" x-model="competitorSearch" @input.debounce.200ms="onCompetitorSearchInput()" aria-label="Search creators" placeholder="Search handle, name, domain..." class="pae-input w-full h-9 pl-8 pr-3" />
                </div>
                <span class="pae-badge pae-num px-2.5 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap" x-text="formatNumber(competitorTotalCount) + ' creators'"></span>
              </div>
            </div>

            <template x-if="scopedFolderId || folderFilter">
              <div class="px-4 py-2.5 border-b pae-border bg-slate-50/70 dark:bg-slate-950/40 flex flex-wrap items-center justify-between gap-2.5 text-xs">
                <div class="inline-flex items-center gap-1 p-0.5 rounded-xl bg-white dark:bg-slate-900 border pae-border font-semibold" role="group" aria-label="Filter campaign creators by role">
                  <button type="button" @click="setCampaignCreatorFilter('role', 'all')" class="px-2.5 py-1 rounded-lg transition cursor-pointer" :class="creatorRoleFilter === 'all' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">All Roles</button>
                  <button type="button" @click="setCampaignCreatorFilter('role', 'origin')" class="px-2.5 py-1 rounded-lg transition cursor-pointer" :class="creatorRoleFilter === 'origin' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">Origin</button>
                  <button type="button" @click="setCampaignCreatorFilter('role', 'saved_by')" class="px-2.5 py-1 rounded-lg transition cursor-pointer" :class="creatorRoleFilter === 'saved_by' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">Saved By</button>
                </div>
                <select x-model="creatorSurfaceFilter" @change="setCampaignCreatorFilter('surface', creatorSurfaceFilter)" aria-label="Filter campaign creators by surface" class="pae-input h-8 px-2.5 text-xs font-semibold cursor-pointer">
                  <option value="all">All Surfaces</option>
                  <option value="active_serp">Active SERP</option>
                  <option value="displaced_vault">Displaced Vault</option>
                  <option value="newborn">Newborn</option>
                  <option value="related">Related</option>
                  <option value="tracked">Tracked</option>
                </select>
              </div>
            </template>

            <div class="overflow-x-auto">
              <table class="w-full text-left text-xs">
                <thead>
                  <tr class="border-b pae-border bg-slate-50 dark:bg-slate-950/60">
                    ${renderStudioTh({ label: 'Creator', className: 'py-3 px-4' })}
                    ${renderStudioTh({ label: 'Total audience', align: 'right', className: 'py-3 px-3' })}
                    ${renderStudioTh({ label: 'Impressions', align: 'right', className: 'py-3 px-3' })}
                    ${renderStudioTh({ label: 'Total Pins', align: 'right', className: 'py-3 px-3' })}
                    ${renderStudioTh({ label: 'Total Boards', align: 'right', className: 'py-3 px-3' })}
                    ${renderStudioTh({ label: 'Last Pin', align: 'right', className: 'py-3 px-3' })}
                    ${renderStudioTh({ label: 'Domain', className: 'py-3 px-3' })}
                    ${renderStudioTh({ label: 'Actions', align: 'right', className: 'py-3 px-4' })}
                  </tr>
                </thead>
                <tbody class="divide-y divide-slate-100 dark:divide-slate-800/80 pae-num">
                  <template x-for="c in paginatedCompetitors" :key="getCreatorSelectionKey(c) || ('creator_' + (c.username || 'unknown'))">
                    <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition">
                      <td class="py-3 px-4 font-sans">
                        <template x-if="!isCreatorExternalLink(c)">
                          <a :href="getCreatorActionHref(c)" @click="onCreatorLinkClick($event, c)" class="flex items-center gap-3 group min-w-0">
                            ${creatorIdentityInner(false)}
                          </a>
                        </template>
                        <template x-if="isCreatorExternalLink(c)">
                          <a :href="getCreatorActionHref(c)" target="_blank" rel="noopener noreferrer" class="flex items-center gap-3 group min-w-0">
                            ${creatorIdentityInner(true)}
                          </a>
                        </template>
                      </td>

                      ${renderLedgerMetricTd({ valueExpr: 'formatCeilingMetric(c.monthly_reach)', capExpr: 'isAtMetricCap(c.monthly_reach, c.at_reach_cap)', deltaExpr: 'c.delta_reach_24h ?? c.delta_24h ?? 0', primaryTone: 'pae-text' })}
                      ${renderLedgerMetricTd({ valueExpr: 'formatCeilingMetric(c.profile_views)', capExpr: 'isAtMetricCap(c.profile_views, c.at_views_cap)', deltaExpr: 'c.delta_views_24h ?? 0', primaryTone: 'text-slate-700 dark:text-slate-300' })}

                      <td class="py-3 px-3 text-right">
                        <div class="font-semibold text-slate-800 dark:text-slate-200" x-text="formatNumber(c.total_pins)"></div>
                        <template x-if="(scopedFolderId || folderFilter) && c.campaign_pins_count != null">
                          <div class="mt-0.5 text-[11px] pae-muted" x-text="formatNumber(c.campaign_pins_count) + ' in campaign'"></div>
                        </template>
                      </td>
                      <td class="py-3 px-3 text-right font-semibold text-slate-800 dark:text-slate-200" x-text="formatNumber(c.total_boards)"></td>
                      <td class="py-3 px-3 text-right whitespace-nowrap" :title="formatUtcDateTime(c.last_pin_at)">
                        <template x-if="formatUtcDateTime(c.last_pin_at) !== '—'">
                          <div>
                            <div class="font-semibold text-slate-800 dark:text-slate-200" x-text="formatUtcDateTime(c.last_pin_at).slice(0, 10)"></div>
                            <div class="mt-0.5 text-[11px] pae-muted" x-text="formatUtcDateTime(c.last_pin_at).slice(11)"></div>
                          </div>
                        </template>
                        <template x-if="formatUtcDateTime(c.last_pin_at) === '—'"><span class="text-slate-400">—</span></template>
                      </td>

                      <td class="py-3 px-3">
                        <template x-if="extractCreatorDomain(c) && c.has_domain_dossier === true">
                          <div class="flex flex-col items-start gap-1 max-w-[220px]">
                            <a :href="getDomainActionHref(extractCreatorDomain(c), true)" class="text-slate-700 dark:text-slate-300 hover:text-slate-950 dark:hover:text-white hover:underline truncate max-w-full" x-text="extractCreatorDomain(c)"></a>
                            ${verifiedChip}
                          </div>
                        </template>
                        <template x-if="extractCreatorDomain(c) && c.has_domain_dossier !== true">
                          <div class="flex flex-col items-start gap-1 max-w-[220px]">
                            <a :href="safeUrl(c.website_url || ('https://' + extractCreatorDomain(c)))" target="_blank" rel="noopener noreferrer" class="inline-flex items-center gap-1 pae-muted hover:text-slate-950 dark:hover:text-white hover:underline max-w-full" :title="'Visit ' + extractCreatorDomain(c) + ' externally'">
                              <span class="truncate" x-text="extractCreatorDomain(c)"></span>
                              ${INLINE_EXTERNAL_LINK_SVG}
                            </a>
                            ${verifiedChip}
                          </div>
                        </template>
                        <template x-if="!extractCreatorDomain(c)"><span class="text-slate-400">—</span></template>
                      </td>

                      <td class="py-3 px-4 text-right font-sans">
                        <div class="inline-flex items-center justify-end gap-1.5">
                          <button type="button" @click.stop="openCreatorVisualFeed(c.username)"
                                  aria-label="Quick Peek 50 pins" title="Quick Peek 50"
                                  class="pae-icon-btn w-7 h-7 rounded-lg">
                            ${INLINE_EYE_SVG}
                          </button>
                          <button type="button" @click.stop="toggleCreatorWatchlist(c)"
                                  :aria-label="isCreatorWatchlisted(c) ? ('Remove @' + cleanHandle(c.username) + ' from Watchlist') : ('Add @' + cleanHandle(c.username) + ' to Watchlist')"
                                  :title="isCreatorWatchlisted(c) ? 'Remove from Watchlist' : 'Add to Watchlist (Metrics Only)'"
                                  :aria-pressed="isCreatorWatchlisted(c) ? 'true' : 'false'"
                                  class="inline-flex items-center justify-center w-7 h-7 rounded-lg border transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                                  :class="isCreatorWatchlisted(c) ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-400 dark:border-emerald-800 hover:opacity-80' : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-slate-100'">
                            ${INLINE_BOOKMARK_SVG}
                          </button>
                          <button type="button" @click.stop="deleteCompetitor(c)"
                                  :aria-label="(scopedFolderId || folderFilter) ? ((c.is_linked === false || c.auto_discovered === true) ? ('Dismiss @' + cleanHandle(c.username) + ' from campaign') : ('Remove @' + cleanHandle(c.username) + ' from campaign')) : ('Remove @' + cleanHandle(c.username))"
                                  :title="(scopedFolderId || folderFilter) ? ((c.is_linked === false || c.auto_discovered === true) ? 'Dismiss from campaign' : 'Unlink from campaign') : 'Remove creator'"
                                  class="pae-icon-btn w-7 h-7 rounded-lg hover:bg-rose-50 hover:border-rose-200 hover:text-rose-700 dark:hover:bg-rose-950/60 dark:hover:border-rose-900 dark:hover:text-rose-400">
                            ${INLINE_TRASH_SVG}
                          </button>
                        </div>
                      </td>
                    </tr>
                  </template>
                </tbody>
              </table>
            </div>

            <template x-if="!isLoading && competitors.length === 0">
              <div class="py-14 px-6 text-center space-y-2">
                <p class="text-sm font-semibold pae-text">No creators match this filter</p>
                <p class="text-xs pae-muted">Adjust your search or filter, or add a creator handle to start monitoring.</p>
                <div class="pt-2"><button type="button" @click="openAddCompetitorModal()" class="pae-btn-pri px-3.5 py-2">Track Creator</button></div>
              </div>
            </template>

            ${renderPaginationBar({
              showExpr: 'competitorTotalCount > 0',
              summaryExpr: "'Showing ' + (((competitorPage - 1) * competitorPageSize) + 1) + '–' + Math.min(((competitorPage - 1) * competitorPageSize) + competitors.length, competitorTotalCount) + ' of ' + formatNumber(competitorTotalCount)",
              pageExpr: 'competitorPage',
              totalPagesExpr: 'totalCompetitorPages',
              prevClick: 'setCompetitorPage(competitorPage - 1)',
              nextClick: 'setCompetitorPage(competitorPage + 1)',
              limitModel: 'competitorPageSize',
              limitChange: 'setCompetitorPageSize(competitorPageSize)',
              limitAriaLabel: 'Creators per page',
              className: 'px-4 py-3 border-t pae-border bg-slate-50 dark:bg-slate-950/60'
            })}
          </div>
        </div>
      </template>`;
}
