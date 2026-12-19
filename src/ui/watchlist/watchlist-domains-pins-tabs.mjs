/**
 * Watchlist Domains & Pins Tabs Partial (`src/ui/watchlist/watchlist-domains-pins-tabs.mjs`)
 *
 * Unified high-density visual polish across Domains & Pins (`< 460 LOC`):
 * - Selection checkboxes + contextual Bulk Action Bar (Export CSV, Remove Selected, Clear)
 * - Compact 2-icon Actions cell (primary vector SVG action + `...` overflow menu)
 * - Preserves Daily Auto-Extract toggle & `item.has_dossier !== false` Pin link gating
 * - Zero creator-only sub-tabs or `#Tags` filters on Domains or Pins
 */

import { renderStudioTh, renderEmptyState, renderPaginationBar } from '../shared/ssr-primitives.mjs';
import { renderSvgIcon } from '../shared/svg-icons.mjs';

function renderTabBulkBar(tabKey, selectedExpr, label) {
  const btn = 'pae-btn px-2.5 py-1 rounded-lg text-[11px] font-semibold disabled:opacity-50';
  return `<template x-if="${selectedExpr}.length > 0">
            <div class="px-3.5 py-2 border-b pae-border bg-slate-100 dark:bg-slate-900 flex flex-wrap items-center justify-between gap-2" role="region" aria-label="Bulk ${label} actions">
              <span class="text-xs font-semibold pae-text pae-num" x-text="${selectedExpr}.length + ' selected'"></span>
              <div class="flex flex-wrap items-center gap-1.5">
                <button type="button" @click="exportSelectedWatchlistCsv('${tabKey}')" class="${btn}">Export CSV</button>
                <button type="button" @click="bulkRemoveSelected('${tabKey}')" :disabled="isBulkBusy" class="${btn} text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/60">Remove Selected</button>
                <button type="button" @click="clearTabSelection('${tabKey}')" class="px-2 py-1 text-[11px] font-semibold pae-muted hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer">Clear</button>
              </div>
            </div>
          </template>`;
}

export function renderWatchlistDomainsTabHtml() {
  const arrowSvg = renderSvgIcon('arrow-up-right', { className: 'w-3.5 h-3.5' });
  const ellipsisSvg = renderSvgIcon('ellipsis', { className: 'w-3.5 h-3.5' });
  const searchSvg = renderSvgIcon('search', { className: 'w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none' });
  const menuItem = 'w-full text-left px-3 py-1.5 rounded-lg text-xs font-medium pae-text hover:bg-slate-100 dark:hover:bg-slate-800 transition cursor-pointer block';

  return `      <!-- TAB 2: DOMAINS -->
      <template x-if="activeTab === 'domain'">
        <div class="pae-card overflow-visible">
          <div class="px-4 py-3 border-b pae-border bg-slate-50/70 dark:bg-slate-950/40 flex flex-wrap items-center justify-between gap-3 rounded-t-2xl">
            <div class="text-xs pae-muted">
              <span class="font-semibold pae-text pae-num" x-text="filteredDomains.length">0</span>
              <span> watched domains in active workspace</span>
            </div>
            <div class="relative w-56 sm:w-64">
              ${searchSvg}
              <input type="text" x-model="searchQuery" placeholder="Filter watched domains or notes..." aria-label="Filter watched domains" class="pae-input w-full h-8 pl-8 pr-3 bg-white dark:bg-slate-950" />
            </div>
          </div>
          ${renderTabBulkBar('domain', 'selectedDomainIds', 'domain')}
          <div class="overflow-x-auto">
            <table class="w-full text-left border-collapse">
              <thead>
                <tr class="border-b pae-border bg-slate-50 dark:bg-slate-950/60">
                  <th class="pae-th px-3 py-2.5 w-9">
                    <input type="checkbox" :checked="isAllVisibleSelected('domain')" @change="toggleSelectAllVisible('domain')" aria-label="Select all visible domains" class="w-3.5 h-3.5 rounded border-slate-300 dark:border-slate-700 accent-slate-900 dark:accent-slate-100 cursor-pointer" />
                  </th>
                  ${renderStudioTh({ label: 'Domain', className: 'px-3 py-2.5' })}
                  ${renderStudioTh({ label: 'Pins', align: 'right', className: 'px-3 py-2.5' })}
                  ${renderStudioTh({ label: 'Total Saves', align: 'right', className: 'px-3 py-2.5' })}
                  ${renderStudioTh({ label: '24h Velocity', align: 'right', className: 'px-3 py-2.5' })}
                  ${renderStudioTh({ label: 'Ad Network', className: 'px-3 py-2.5' })}
                  ${renderStudioTh({ label: 'Age', align: 'right', className: 'px-3 py-2.5' })}
                  ${renderStudioTh({ label: 'Actions', align: 'right', className: 'px-3 py-2.5 w-24' })}
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                <template x-for="item in paginatedDomains" :key="item.id">
                  <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/50 transition">
                    <td class="px-3 py-2.5">
                      <input type="checkbox" :checked="isRowSelected('domain', item.id)" @change="toggleRowSelection('domain', item.id)" :aria-label="'Select ' + item.entity_key" class="w-3.5 h-3.5 rounded border-slate-300 dark:border-slate-700 accent-slate-900 dark:accent-slate-100 cursor-pointer" />
                    </td>
                    <td class="px-3 py-2.5">
                      <a :href="watchlistDomainHref(item.entity_key)" class="font-mono font-semibold pae-text hover:underline" x-text="item.entity_key"></a>
                      <template x-if="item.notes">
                        <div class="text-[11px] pae-muted truncate max-w-xs mt-0.5" x-text="decodeTitle(item.notes)"></div>
                      </template>
                    </td>
                    <td class="px-3 py-2.5 text-right pae-num pae-text" x-text="item.domain_total_pins == null ? '—' : formatWatchlistMetric(item.domain_total_pins)"></td>
                    <td class="px-3 py-2.5 text-right pae-num font-semibold pae-text" x-text="item.domain_total_saves == null ? '—' : formatWatchlistMetric(item.domain_total_saves)"></td>
                    <td class="px-3 py-2.5 text-right pae-num whitespace-nowrap">
                      <span class="inline-flex items-center px-1.5 py-0.5 rounded text-[11px] font-semibold"
                            :class="item.domain_daily_saves_velocity != null && Number(item.domain_daily_saves_velocity) > 0 ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'pae-muted'"
                            x-text="formatVelocityPill(item.domain_daily_saves_velocity)"></span>
                    </td>
                    <td class="px-3 py-2.5 pae-muted" x-text="item.domain_ad_network || '—'"></td>
                    <td class="px-3 py-2.5 text-right pae-num pae-muted whitespace-nowrap" x-text="item.domain_age_years == null ? '—' : (Number(item.domain_age_years).toFixed(1) + 'y')"></td>
                    <td class="px-3 py-2.5 text-right whitespace-nowrap">
                      <div class="inline-flex items-center justify-end gap-1 relative" @keydown.escape.window="closeRowMenu()">
                        <a :href="watchlistDomainHref(item.entity_key)" class="pae-icon-btn w-7 h-7 rounded-lg" title="Inspect Domain Dossier" :aria-label="'Inspect ' + item.entity_key">
                          ${arrowSvg}
                        </a>
                        <button type="button" @click.stop="toggleRowMenu('domain:' + item.id)"
                          aria-haspopup="menu" :aria-expanded="openMenuKey === ('domain:' + item.id) ? 'true' : 'false'"
                          :aria-label="'More actions for ' + item.entity_key"
                          class="pae-icon-btn w-7 h-7 rounded-lg">
                          ${ellipsisSvg}
                        </button>
                        <template x-if="openMenuKey === ('domain:' + item.id)">
                          <div role="menu" @click.away="closeRowMenu()" class="pae-card absolute right-0 top-full mt-1 w-48 p-1.5 shadow-xl z-40 space-y-0.5 text-left">
                            <a role="menuitem" :href="watchlistDomainHref(item.entity_key)" @click="closeRowMenu()" class="${menuItem}">Inspect Domain Dossier</a>
                            <a role="menuitem" :href="'https://' + encodeURIComponent(item.entity_key)" target="_blank" rel="noopener noreferrer" @click="closeRowMenu()" class="${menuItem}">Open Website</a>
                            <button type="button" role="menuitem" @click="closeRowMenu(); openEditNotesModal(item)" class="${menuItem}">Edit Notes</button>
                            <div class="border-t pae-border my-1"></div>
                            <button type="button" role="menuitem" @click="closeRowMenu(); removeWatchlistItem(item)" :disabled="Boolean(removingIds[item.id])" class="w-full text-left px-3 py-1.5 rounded-lg text-xs font-semibold text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/60 transition cursor-pointer">Remove</button>
                          </div>
                        </template>
                      </div>
                    </td>
                  </tr>
                </template>
              </tbody>
            </table>
          </div>
          ${renderPaginationBar({
            showExpr: 'filteredDomains.length > 0',
            summaryExpr: "'Showing ' + (((domainPage - 1) * domainPageSize) + 1) + '–' + Math.min(domainPage * domainPageSize, filteredDomains.length) + ' of ' + fmtNum(filteredDomains.length)",
            pageExpr: 'domainPage',
            totalPagesExpr: 'totalDomainPages',
            prevClick: 'domainPage = Math.max(1, domainPage - 1)',
            nextClick: 'domainPage = Math.min(totalDomainPages, domainPage + 1)',
            limitModel: 'domainPageSize',
            limitChange: 'domainPage = 1',
            limitAriaLabel: 'Domains rows per page',
            limits: [10, 25, 50],
            className: 'px-4 py-3 border-t pae-border bg-slate-50 dark:bg-slate-950/60 rounded-b-2xl'
          })}
          <template x-if="!isLoading && filteredDomains.length === 0 && (counts.domain || 0) > 0 && searchQuery.trim()">
            ${renderEmptyState({ icon: 'search', title: 'No watched domains match your filter', actionHtml: '<button type="button" @click="searchQuery = \'\'" class="pae-btn px-3 py-1.5 rounded-lg font-semibold">Clear Search</button>' })}
          </template>
          <template x-if="!isLoading && filteredDomains.length === 0 && (counts.domain || 0) === 0">
            ${renderEmptyState({
              icon: 'globe',
              title: 'No watched domains in this workspace yet',
              subtitle: 'Watchlist tracks domains you intentionally monitor, separate from active domains discovered across campaigns in <a href="/radar" class="pae-text font-semibold underline">Radar</a>.',
              actionHtml: '<div class="flex flex-wrap items-center justify-center gap-2"><button type="button" @click="showAddDomainModal = true" class="pae-btn-pri px-3.5 py-2">+ Add Domain</button><button type="button" @click="importTopFromRadar(\'domain\')" :disabled="isImportingFromRadar" class="pae-btn px-3.5 py-2 font-semibold disabled:opacity-50" x-text="isImportingFromRadar ? \'Importing...\' : \'Import Top 10 Domains from Radar\'"></button></div>'
            })}
          </template>
        </div>
      </template>`;
}

export function renderWatchlistPinsTabHtml() {
  const branchSvg = renderSvgIcon('git-branch', { className: 'w-3.5 h-3.5' });
  const ellipsisSvg = renderSvgIcon('ellipsis', { className: 'w-3.5 h-3.5' });
  const arrowSvg = renderSvgIcon('arrow-up-right', { className: 'w-3 h-3' });
  const searchSvg = renderSvgIcon('search', { className: 'w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none' });
  const menuItem = 'w-full text-left px-3 py-1.5 rounded-lg text-xs font-medium pae-text hover:bg-slate-100 dark:hover:bg-slate-800 transition cursor-pointer block';

  return `      <!-- TAB 3: PINS -->
      <template x-if="activeTab === 'pin'">
        <div class="pae-card overflow-visible">
          <div class="px-4 py-3 border-b pae-border bg-slate-50/80 dark:bg-slate-950/40 flex flex-wrap items-center justify-between gap-3 rounded-t-2xl">
            <div class="flex items-center gap-2.5">
              <button type="button" role="switch" :aria-checked="watchlistPinsAutoRelatedEnabled ? 'true' : 'false'" aria-label="Daily Auto-Extract related pins for Watchlist Pins"
                @click="toggleWatchlistPinsAutoRelated()" :disabled="isSavingPinsAutoRelated"
                class="relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                :class="watchlistPinsAutoRelatedEnabled ? 'bg-slate-900 border-slate-900 dark:bg-slate-100 dark:border-slate-100' : 'bg-slate-200 border-slate-300 dark:bg-slate-800 dark:border-slate-700'">
                <span class="inline-block h-3.5 w-3.5 rounded-full transition-transform" :class="watchlistPinsAutoRelatedEnabled ? 'translate-x-4 bg-white dark:bg-slate-900' : 'translate-x-0.5 bg-white dark:bg-slate-400'"></span>
              </button>
              <div class="text-xs">
                <span class="font-semibold pae-text">Daily Auto-Extract</span>
                <span class="pae-muted ml-1.5 pae-num text-[11px]" x-text="'(opt-in · up to ' + watchlistPinsRelatedLimit + ' pins/day)'"></span>
              </div>
            </div>
            <div class="flex flex-wrap items-center gap-2">
              <div class="relative w-48 sm:w-56">
                ${searchSvg}
                <input type="text" x-model="searchQuery" placeholder="Filter saved pins..." aria-label="Filter saved pins" class="pae-input w-full h-8 pl-8 pr-3 bg-white dark:bg-slate-950" />
              </div>
              <button type="button" @click="extractAllWatchlistPinsRelated()" :disabled="isBulkExtractingPins || (counts.pin || 0) === 0" class="pae-btn-pri h-8 px-3 disabled:opacity-50">
                ${branchSvg}
                <span x-text="isBulkExtractingPins ? 'Dispatching...' : 'Extract All Watchlist Pins'"></span>
              </button>
            </div>
          </div>
          ${renderTabBulkBar('pin', 'selectedPinIds', 'pin')}
          <div class="overflow-x-auto">
            <table class="w-full text-left border-collapse">
              <thead>
                <tr class="border-b pae-border bg-slate-50 dark:bg-slate-950/60">
                  <th class="pae-th px-3 py-2.5 w-9">
                    <input type="checkbox" :checked="isAllVisibleSelected('pin')" @change="toggleSelectAllVisible('pin')" aria-label="Select all visible pins" class="w-3.5 h-3.5 rounded border-slate-300 dark:border-slate-700 accent-slate-900 dark:accent-slate-100 cursor-pointer" />
                  </th>
                  ${renderStudioTh({ label: 'Pin', className: 'px-3 py-2.5' })}
                  ${renderStudioTh({ label: 'Domain', className: 'px-3 py-2.5' })}
                  ${renderStudioTh({ label: 'Saves', align: 'right', className: 'px-3 py-2.5' })}
                  ${renderStudioTh({ label: 'Re-pins', align: 'right', className: 'px-3 py-2.5' })}
                  ${renderStudioTh({ label: '24h Velocity', align: 'right', className: 'px-3 py-2.5' })}
                  ${renderStudioTh({ label: 'Related', align: 'right', className: 'px-3 py-2.5' })}
                  ${renderStudioTh({ label: 'Campaign', className: 'px-3 py-2.5' })}
                  ${renderStudioTh({ label: 'Actions', align: 'right', className: 'px-3 py-2.5 w-24' })}
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                <template x-for="item in paginatedPins" :key="item.id">
                  <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/50 transition">
                    <td class="px-3 py-2.5 align-top">
                      <input type="checkbox" :checked="isRowSelected('pin', item.id)" @change="toggleRowSelection('pin', item.id)" :aria-label="'Select Pin ' + item.entity_key" class="mt-2 w-3.5 h-3.5 rounded border-slate-300 dark:border-slate-700 accent-slate-900 dark:accent-slate-100 cursor-pointer" />
                    </td>
                    <td class="px-3 py-2.5 max-w-md">
                      <div class="flex items-center gap-3">
                        <a :href="watchlistPinHref(item)" :target="watchlistPinIsExternal(item) ? '_blank' : null" :rel="watchlistPinIsExternal(item) ? 'noopener noreferrer' : null" class="shrink-0 block hover:opacity-90 transition" :aria-label="!watchlistPinIsExternal(item) ? ('Inspect Pin ' + item.entity_key) : ('Open Pin ' + item.entity_key + ' on Pinterest')">
                          <template x-if="safeImg(item.pin_image_url)">
                            <img :src="safeImg(item.pin_image_url)" alt="" loading="lazy" referrerpolicy="no-referrer" class="w-10 h-12 rounded-lg object-cover border border-slate-200 dark:border-slate-700" />
                          </template>
                          <template x-if="!safeImg(item.pin_image_url)">
                            <div class="w-10 h-12 rounded-lg bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 flex items-center justify-center text-slate-400 text-[10px] font-mono">PIN</div>
                          </template>
                        </a>
                        <div class="min-w-0">
                          <div class="flex items-start gap-1.5 flex-wrap">
                            <a :href="watchlistPinHref(item)" :target="watchlistPinIsExternal(item) ? '_blank' : null" :rel="watchlistPinIsExternal(item) ? 'noopener noreferrer' : null" class="font-semibold pae-text hover:underline line-clamp-2" x-text="decodeTitle(item.pin_title) || ('Pin #' + item.entity_key)"></a>
                            <template x-if="item.pin_is_removed_404 === true">
                              <span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold text-rose-600 dark:text-rose-400 border shrink-0"
                                    style="background:rgba(225,29,72,.08);border-color:rgba(225,29,72,.35)"
                                    :title="item.pin_deleted_at ? ('Removed ' + formatShortDate(item.pin_deleted_at)) : 'Pin returned 404'"
                                    x-text="item.pin_deleted_at ? ('Removed · 404 · ' + formatShortDate(item.pin_deleted_at)) : 'Removed · 404'"></span>
                            </template>
                          </div>
                          <div class="flex items-center gap-1.5 flex-wrap text-[11px] font-mono pae-muted">
                            <span x-text="item.entity_key"></span>
                            <template x-if="item.pin_creation_method || item.creation_method">
                              <span class="pae-badge py-0.25 text-[9px] font-sans" x-text="formatPinCreationMethod(item.pin_creation_method || item.creation_method)"></span>
                            </template>
                          </div>
                        </div>
                      </div>
                    </td>
                    <td class="px-3 py-2.5 font-mono">
                      <template x-if="!isOrganicDomain(item.pin_domain) && item.pin_is_removed_404 !== true">
                        <a :href="watchlistDomainHref(item.pin_domain)" class="pae-text hover:underline" x-text="item.pin_domain"></a>
                      </template>
                      <template x-if="!isOrganicDomain(item.pin_domain) && item.pin_is_removed_404 === true">
                        <span class="pae-muted" title="Pin removed on Pinterest (404)" x-text="item.pin_domain"></span>
                      </template>
                      <template x-if="isOrganicDomain(item.pin_domain)">
                        <span class="pae-muted">Uploaded by user</span>
                      </template>
                    </td>
                    <td class="px-3 py-2.5 text-right pae-num font-semibold pae-text" x-text="item.pin_save_count == null ? '—' : formatWatchlistMetric(item.pin_save_count)"></td>
                    <td class="px-3 py-2.5 text-right pae-num text-slate-700 dark:text-slate-300" x-text="item.pin_repin_count == null ? '—' : formatWatchlistMetric(item.pin_repin_count)"></td>
                    <td class="px-3 py-2.5 text-right whitespace-nowrap">
                      <div class="inline-flex flex-col items-end">
                        <span class="inline-flex items-center px-2 py-0.5 rounded-md pae-num text-[11px] font-semibold"
                              :class="savedPinVelocity(item) !== null && savedPinVelocity(item) > 0 ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400'"
                              x-text="formatVelocityPill(savedPinVelocity(item))"></span>
                        <template x-if="savedPinRepinDelta(item) !== null && savedPinRepinDelta(item) !== 0">
                          <span class="text-[10px] pae-num pae-muted mt-0.5" x-text="(savedPinRepinDelta(item) > 0 ? '+' : '') + fmtNum(savedPinRepinDelta(item)) + ' repins 24h'"></span>
                        </template>
                      </div>
                    </td>
                    <td class="px-3 py-2.5 text-right pae-num whitespace-nowrap">
                      <template x-if="(item.related_count || 0) > 0">
                        <a :href="watchlistPinHref(item, { tab: 'related' })" :target="watchlistPinIsExternal(item) ? '_blank' : null" :rel="watchlistPinIsExternal(item) ? 'noopener noreferrer' : null" class="pae-badge gap-1 px-2 text-[11px] pae-text hover:bg-slate-200 dark:hover:bg-slate-700 transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500" :aria-label="'Inspect ' + item.related_count + ' related pins for Pin ' + item.entity_key">
                          <span x-text="fmtNum(item.related_count)"></span>
                          ${arrowSvg}
                        </a>
                      </template>
                      <template x-if="!(item.related_count > 0)">
                        <span class="text-slate-400 dark:text-slate-500">0</span>
                      </template>
                    </td>
                    <td class="px-3 py-2.5">
                      <div class="flex flex-wrap items-center gap-1.5">
                        <template x-for="c in (item.campaigns || [])" :key="c.folder_id">
                          <a :href="'/campaigns/' + c.folder_id" class="pae-badge gap-1.5 px-2 text-[11px] hover:bg-slate-200 dark:hover:bg-slate-700 transition">
                            <span class="w-1.5 h-1.5 rounded-full shrink-0" :style="'background-color:' + safeColor(c.folder_color, '#64748b')"></span>
                            <span class="truncate max-w-[120px]" x-text="decodeTitle(c.folder_name) || ('Campaign #' + c.folder_id)"></span>
                          </a>
                        </template>
                        <button type="button" @click="openPinCampaignModal(item)" class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-dashed border-slate-300 dark:border-slate-700 text-[11px] font-semibold pae-muted hover:border-slate-500 hover:text-slate-900 dark:hover:text-slate-100 transition cursor-pointer" :title="(item.campaigns && item.campaigns.length > 0) ? 'Manage campaign folders' : 'Assign this pin to a campaign folder'" x-text="(item.campaigns && item.campaigns.length > 0) ? '+' : '+ Campaign'"></button>
                      </div>
                    </td>
                    <td class="px-3 py-2.5 text-right whitespace-nowrap">
                      <div class="inline-flex items-center justify-end gap-1 relative" @keydown.escape.window="closeRowMenu()">
                        <button type="button" @click="extractWatchlistPinRelated(item)" :disabled="Boolean(extractingPinKeys[item.entity_key]) || item.pin_is_removed_404 === true"
                          class="pae-icon-btn w-7 h-7 rounded-lg disabled:opacity-50" :title="item.pin_is_removed_404 === true ? 'Pin removed on Pinterest (404)' : 'Extract Related Pins'" :aria-label="'Extract Related pins for Pin ' + item.entity_key">
                          ${branchSvg}
                        </button>
                        <button type="button" @click.stop="toggleRowMenu('pin:' + item.id)"
                          aria-haspopup="menu" :aria-expanded="openMenuKey === ('pin:' + item.id) ? 'true' : 'false'"
                          :aria-label="'More actions for Pin ' + item.entity_key"
                          class="pae-icon-btn w-7 h-7 rounded-lg">
                          ${ellipsisSvg}
                        </button>
                        <template x-if="openMenuKey === ('pin:' + item.id)">
                          <div role="menu" @click.away="closeRowMenu()" class="pae-card absolute right-0 top-full mt-1 w-48 p-1.5 shadow-xl z-40 space-y-0.5 text-left">
                            <button type="button" role="menuitem" @click="closeRowMenu(); extractWatchlistPinRelated(item)" :disabled="Boolean(extractingPinKeys[item.entity_key]) || item.pin_is_removed_404 === true" class="${menuItem} disabled:opacity-50" x-text="extractingPinKeys[item.entity_key] ? 'Extracting...' : 'Extract Related Pins'"></button>
                            <button type="button" role="menuitem" @click="closeRowMenu(); openPinCampaignModal(item)" class="${menuItem}">Assign to Campaign</button>
                            <a role="menuitem" :href="watchlistPinHref(item)" :target="watchlistPinIsExternal(item) ? '_blank' : null" :rel="watchlistPinIsExternal(item) ? 'noopener noreferrer' : null" @click="closeRowMenu()" class="${menuItem}" x-text="watchlistPinIsExternal(item) ? 'Open on Pinterest' : 'Open Pin Dossier'"></a>
                            <div class="border-t pae-border my-1"></div>
                            <button type="button" role="menuitem" @click="closeRowMenu(); removeWatchlistItem(item)" :disabled="Boolean(removingIds[item.id])" class="w-full text-left px-3 py-1.5 rounded-lg text-xs font-semibold text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/60 transition cursor-pointer">Remove</button>
                          </div>
                        </template>
                      </div>
                    </td>
                  </tr>
                </template>
              </tbody>
            </table>
          </div>
          ${renderPaginationBar({
            showExpr: 'filteredPins.length > 0',
            summaryExpr: "'Showing ' + (((pinPage - 1) * pinPageSize) + 1) + '–' + Math.min(pinPage * pinPageSize, filteredPins.length) + ' of ' + fmtNum(filteredPins.length)",
            pageExpr: 'pinPage',
            totalPagesExpr: 'totalPinPages',
            prevClick: 'pinPage = Math.max(1, pinPage - 1)',
            nextClick: 'pinPage = Math.min(totalPinPages, pinPage + 1)',
            limitModel: 'pinPageSize',
            limitChange: 'pinPage = 1',
            limitAriaLabel: 'Pins rows per page',
            limits: [10, 25, 50],
            className: 'px-4 py-3 border-t pae-border bg-slate-50 dark:bg-slate-950/60 rounded-b-2xl'
          })}
          <template x-if="!isLoading && filteredPins.length === 0">
            ${renderEmptyState({ icon: 'bookmark', title: 'No saved pins yet in this workspace', subtitle: 'Watchlist breakout pins from <a href="/radar" class="pae-text font-semibold underline">Radar</a> or <a href="/discover" class="pae-text font-semibold underline">Discover</a>.' })}
          </template>
        </div>
      </template>`;
}
