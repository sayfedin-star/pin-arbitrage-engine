/**
 * Watchlist Creators Tab Partial (`src/ui/watchlist/watchlist-creators-tab.mjs`)
 *
 * High-density Creators watchlist ledger (`< 460 LOC`):
 * - Segment pills: All | Watched Domains | Metrics (M) | Full Sweep (F) | Paused
 * - Instant search, All Activity recency dropdown, All #Tags dropdown, # Full exact-integer toggle
 * - Contextual Bulk Action Bar (Sync Selected, Set Mode: M, Set Mode: F, Pause / Resume, Add #Tag, Export CSV, Remove, Clear)
 * - Columns: Checkbox, Profile (avatar, name, @handle, M/F badge, inline SVG Paused badge, #tags, linked watched-domain chip),
 *   sortable Total audience, Impressions, Total Pins, Boards (uncapped > 10M + green/red deltas), Activity pill, 2-icon Actions
 * - Totals (N) footer row aggregating visible filtered accounts
 */

import { renderStudioTh, renderEmptyState, renderPaginationBar } from '../shared/ssr-primitives.mjs';
import { renderSvgIcon } from '../shared/svg-icons.mjs';

function renderSegmentPill(key, label, countExpr) {
  return `<button type="button" @click="setCreatorSegment('${key}')" :aria-pressed="creatorSegment === '${key}' ? 'true' : 'false'"
    class="px-2.5 py-1 rounded-lg text-[11px] font-semibold transition cursor-pointer inline-flex items-center gap-1 whitespace-nowrap"
    :class="creatorSegment === '${key}' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shadow-2xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">
    <span>${label}</span>
    <span class="pae-num text-[10px] opacity-80" x-text="${countExpr}">0</span>
  </button>`;
}

function renderCreatorMetricTd({ valueExpr, deltaExpr, metricRawExpr }) {
  return `<td class="px-3 py-2.5 text-right whitespace-nowrap">
    <div class="pae-num font-semibold pae-text" x-text="${valueExpr}"></div>
    <template x-if="item.creator_is_removed_404 === true">
      <div class="pae-num text-[10px] font-semibold mt-0.5 pae-muted">—</div>
    </template>
    <template x-if="item.creator_is_removed_404 !== true && formatWatchlistDelta(${deltaExpr}, ${metricRawExpr}) !== ''">
      <div class="pae-num text-[10px] font-semibold mt-0.5"
           :class="Number(${deltaExpr}) > 0 ? 'text-emerald-700 dark:text-emerald-400' : (Number(${deltaExpr}) < 0 ? 'text-rose-600 dark:text-rose-400' : 'pae-muted')"
           x-text="formatWatchlistDelta(${deltaExpr}, ${metricRawExpr})"></div>
    </template>
  </td>`;
}

export function renderWatchlistCreatorsTabHtml() {
  const eyeSvg = renderSvgIcon('eye', { className: 'w-3.5 h-3.5' });
  const ellipsisSvg = renderSvgIcon('ellipsis', { className: 'w-3.5 h-3.5' });
  const pauseSvg = renderSvgIcon('pause', { className: 'w-2.5 h-2.5 shrink-0' });
  const linkSvg = renderSvgIcon('link', { className: 'w-2.5 h-2.5 shrink-0' });
  const searchSvg = renderSvgIcon('search', { className: 'w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none' });
  const bulkBtn = 'pae-btn px-2.5 py-1 rounded-lg text-[11px] font-semibold disabled:opacity-50';
  const menuItem = 'w-full text-left px-3 py-1.5 rounded-lg text-xs font-medium pae-text hover:bg-slate-100 dark:hover:bg-slate-800 transition cursor-pointer flex items-center justify-between gap-2';

  return `      <!-- TAB 1: CREATORS -->
      <template x-if="activeTab === 'creator'">
        <div class="pae-card overflow-visible">
          <!-- Creators Filter Toolbar -->
          <div class="p-3.5 border-b pae-border bg-slate-50/70 dark:bg-slate-950/40 flex flex-col gap-3 rounded-t-2xl">
            <div class="flex flex-wrap items-center justify-between gap-2.5">
              <div class="inline-flex flex-wrap items-center gap-1 p-1 rounded-xl bg-slate-100 dark:bg-slate-950 border pae-border" role="group" aria-label="Creator segment filters">
                ${renderSegmentPill('all', 'All', 'creatorSegmentCounts.all')}
                ${renderSegmentPill('watched_domains', 'Watched Domains', 'creatorSegmentCounts.watched_domains')}
                ${renderSegmentPill('metrics_only', 'Metrics (M)', 'creatorSegmentCounts.metrics_only')}
                ${renderSegmentPill('full_sweep', 'Full Sweep (F)', 'creatorSegmentCounts.full_sweep')}
                ${renderSegmentPill('paused', 'Paused', 'creatorSegmentCounts.paused')}
              </div>
              <div class="flex flex-wrap items-center gap-2">
                <div class="relative w-52 sm:w-60">
                  ${searchSvg}
                  <input type="text" x-model="searchQuery" placeholder="Search @handle, name, domain, #tag..." aria-label="Search watched creators" class="pae-input w-full h-8 pl-8 pr-3 bg-white dark:bg-slate-950" />
                </div>
                <select x-model="creatorActivityFilter" aria-label="Filter by publishing activity" class="pae-input h-8 px-2.5 font-medium cursor-pointer bg-white dark:bg-slate-950">
                  <option value="all">All Activity</option>
                  <option value="active_7d">Active (&lt;= 7d)</option>
                  <option value="recent_30d">Recent (8-30d)</option>
                  <option value="stale_90d">Quiet (31-90d)</option>
                  <option value="dormant">Dormant (&gt; 90d)</option>
                  <option value="unknown">Unknown</option>
                </select>
                <select x-model="creatorTagFilter" aria-label="Filter by hashtag" class="pae-input h-8 px-2.5 font-medium cursor-pointer bg-white dark:bg-slate-950">
                  <option value="all">All #Tags</option>
                  <template x-for="tagEntry in availableCreatorTags" :key="tagEntry.tag">
                    <option :value="tagEntry.tag" x-text="'#' + tagEntry.tag + ' (' + tagEntry.count + ')'"></option>
                  </template>
                </select>
                <button type="button" @click="showExactNumbers = !showExactNumbers" :aria-pressed="showExactNumbers ? 'true' : 'false'"
                  title="Toggle exact integers vs compact numbers"
                  class="h-8 px-2.5 rounded-xl border text-xs font-mono font-semibold transition cursor-pointer whitespace-nowrap"
                  :class="showExactNumbers ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100' : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'">
                  # Full
                </button>
              </div>
            </div>

            <!-- Contextual Bulk Action Bar -->
            <template x-if="selectedCreatorIds.length > 0">
              <div class="px-3 py-2 rounded-xl border pae-border bg-slate-100 dark:bg-slate-900 flex flex-wrap items-center justify-between gap-2" role="region" aria-label="Bulk creator actions">
                <span class="text-xs font-semibold pae-text pae-num" x-text="selectedCreatorIds.length + ' selected'"></span>
                <div class="flex flex-wrap items-center gap-1.5">
                  <button type="button" @click="bulkSyncSelectedCreators()" :disabled="isBulkBusy" class="pae-btn-pri px-2.5 py-1 rounded-lg text-[11px] disabled:opacity-50" x-text="isBulkBusy ? 'Working...' : 'Sync Selected'"></button>
                  <button type="button" @click="bulkSetCreatorMode('metrics_only')" :disabled="isBulkBusy" class="${bulkBtn}">Set Mode: M</button>
                  <button type="button" @click="bulkSetCreatorMode('full_sweep')" :disabled="isBulkBusy" class="${bulkBtn}">Set Mode: F</button>
                  <button type="button" @click="bulkTogglePauseCreators()" :disabled="isBulkBusy" class="${bulkBtn}" x-text="allSelectedCreatorsPaused ? 'Resume' : 'Pause / Resume'"></button>
                  <button type="button" @click="openBulkTagModal()" :disabled="isBulkBusy" class="${bulkBtn}">Add #Tag</button>
                  <button type="button" @click="exportSelectedWatchlistCsv('creator')" class="${bulkBtn}">Export CSV</button>
                  <button type="button" @click="bulkRemoveSelected('creator')" :disabled="isBulkBusy" class="${bulkBtn} text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/60">Remove</button>
                  <button type="button" @click="clearTabSelection('creator')" class="px-2 py-1 text-[11px] font-semibold pae-muted hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer">Clear</button>
                </div>
              </div>
            </template>
          </div>

          <div class="overflow-x-auto">
            <table class="w-full text-left border-collapse">
              <thead>
                <tr class="border-b pae-border bg-slate-50 dark:bg-slate-950/60">
                  <th class="pae-th px-3 py-2.5 w-9">
                    <input type="checkbox" :checked="isAllVisibleSelected('creator')" @change="toggleSelectAllVisible('creator')" aria-label="Select all visible creators" class="w-3.5 h-3.5 rounded border-slate-300 dark:border-slate-700 accent-slate-900 dark:accent-slate-100 cursor-pointer" />
                  </th>
                  ${renderStudioTh({ label: 'Profile', className: 'px-3 py-2.5' })}
                  ${renderStudioTh({ label: 'Total audience', align: 'right', className: 'px-3 py-2.5', clickExpr: "toggleCreatorSort('monthly_reach')", sortIconExpr: "paeGetSortIndicator(creatorSortBy, creatorSortDir, 'monthly_reach')" })}
                  ${renderStudioTh({ label: 'Impressions', align: 'right', className: 'px-3 py-2.5', clickExpr: "toggleCreatorSort('profile_views')", sortIconExpr: "paeGetSortIndicator(creatorSortBy, creatorSortDir, 'profile_views')" })}
                  ${renderStudioTh({ label: 'Total Pins', align: 'right', className: 'px-3 py-2.5', clickExpr: "toggleCreatorSort('total_pins')", sortIconExpr: "paeGetSortIndicator(creatorSortBy, creatorSortDir, 'total_pins')" })}
                  ${renderStudioTh({ label: 'Boards', align: 'right', className: 'px-3 py-2.5', clickExpr: "toggleCreatorSort('total_boards')", sortIconExpr: "paeGetSortIndicator(creatorSortBy, creatorSortDir, 'total_boards')" })}
                  ${renderStudioTh({ label: 'Activity', align: 'center', className: 'px-3 py-2.5', clickExpr: "toggleCreatorSort('activity')", sortIconExpr: "paeGetSortIndicator(creatorSortBy, creatorSortDir, 'activity')" })}
                  ${renderStudioTh({ label: 'Actions', align: 'right', className: 'px-3 py-2.5 w-24' })}
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                <template x-for="item in paginatedCreators" :key="item.id">
                  <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/50 transition" :class="item.is_paused ? 'opacity-70' : ''">
                    <td class="px-3 py-2.5 align-top">
                      <input type="checkbox" :checked="isRowSelected('creator', item.id)" @change="toggleRowSelection('creator', item.id)" :aria-label="'Select @' + item.entity_key" class="mt-1 w-3.5 h-3.5 rounded border-slate-300 dark:border-slate-700 accent-slate-900 dark:accent-slate-100 cursor-pointer" />
                    </td>
                    <td class="px-3 py-2.5 max-w-xs">
                      <div class="flex items-start gap-2.5 min-w-0">
                        <template x-if="safeImg(item.creator_avatar_url)">
                          <img :src="safeImg(item.creator_avatar_url)" alt="" loading="lazy" referrerpolicy="no-referrer" class="w-8 h-8 rounded-full object-cover border border-slate-200 dark:border-slate-700 shrink-0 mt-0.5" />
                        </template>
                        <template x-if="!safeImg(item.creator_avatar_url)">
                          <div class="w-8 h-8 rounded-full bg-slate-100 dark:bg-slate-800 border pae-border flex items-center justify-center text-[11px] font-bold pae-muted shrink-0 mt-0.5" x-text="String(item.entity_key || '?').slice(0, 1).toUpperCase()"></div>
                        </template>
                        <div class="min-w-0 space-y-1">
                          <div class="flex items-center gap-1.5 flex-wrap">
                            <a :href="watchlistCreatorMeta(item).href" :target="watchlistCreatorMeta(item).target" :rel="watchlistCreatorMeta(item).rel" class="font-semibold pae-text hover:underline truncate max-w-[180px]" x-text="decodeTitle(item.creator_display_name || item.entity_key)"></a>
                            <span class="inline-flex items-center justify-center px-1.5 py-0.5 rounded text-[10px] font-mono font-bold leading-none shrink-0"
                                  :class="isFullSweep(item) ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300 border border-slate-200 dark:border-slate-700'"
                                  :title="isFullSweep(item) ? 'Full Sweep (F)' : 'Metrics Only (M)'"
                                  x-text="isFullSweep(item) ? 'F' : 'M'"></span>
                            <template x-if="item.creator_is_removed_404 === true">
                              <span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold text-rose-600 dark:text-rose-400 border shrink-0"
                                    style="background:rgba(225,29,72,.08);border-color:rgba(225,29,72,.35)"
                                    :title="item.creator_deleted_at ? ('Removed ' + formatShortDate(item.creator_deleted_at)) : 'Account returned 404'"
                                    x-text="item.creator_deleted_at ? ('Removed · 404 · ' + formatShortDate(item.creator_deleted_at)) : 'Removed · 404'"></span>
                            </template>
                            <template x-if="item.is_paused">
                              <span class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-amber-50 text-amber-800 border border-amber-200 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800/60 shrink-0" title="Scheduled sweeps paused">
                                ${pauseSvg}
                                <span>Paused</span>
                              </span>
                            </template>
                          </div>
                          <div class="flex items-center gap-1.5 flex-wrap text-[11px]">
                            <a :href="watchlistCreatorMeta(item).href" :target="watchlistCreatorMeta(item).target" :rel="watchlistCreatorMeta(item).rel" class="font-mono pae-muted hover:underline truncate max-w-[160px]" x-text="'@' + item.entity_key"></a>
                            <template x-for="tag in getItemTags(item)" :key="item.id + '-t-' + tag">
                              <button type="button" @click="toggleCreatorTagFilter(tag)" class="px-1.5 py-0.5 rounded text-[10px] font-mono bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700 transition cursor-pointer" x-text="'#' + tag"></button>
                            </template>
                          </div>
                          <template x-if="Array.isArray(item.linked_watched_domains) && item.linked_watched_domains.length > 0">
                            <div class="flex flex-wrap items-center gap-1 pt-0.5">
                              <template x-for="dom in item.linked_watched_domains" :key="item.id + '-d-' + dom">
                                <a :href="watchlistDomainHref(dom)" class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[10px] font-mono font-semibold bg-sky-50 text-sky-700 border border-sky-200 dark:bg-sky-950/60 dark:text-sky-300 dark:border-sky-800/70 hover:underline truncate max-w-[200px]" :title="'Linked watched domain: ' + dom">
                                  ${linkSvg}
                                  <span class="truncate" x-text="dom"></span>
                                </a>
                              </template>
                            </div>
                          </template>
                        </div>
                      </div>
                    </td>
                    ${renderCreatorMetricTd({ valueExpr: 'formatWatchlistMetric(item.creator_monthly_reach)', deltaExpr: 'creatorGrowth24h(item)', metricRawExpr: 'item.creator_monthly_reach' })}
                    ${renderCreatorMetricTd({ valueExpr: 'formatWatchlistMetric(item.creator_profile_views)', deltaExpr: 'item.creator_delta_views_24h', metricRawExpr: 'item.creator_profile_views' })}
                    ${renderCreatorMetricTd({ valueExpr: 'formatWatchlistMetric(item.creator_total_pins)', deltaExpr: 'item.creator_delta_pins_24h', metricRawExpr: 'item.creator_total_pins' })}
                    ${renderCreatorMetricTd({ valueExpr: 'formatWatchlistMetric(item.creator_total_boards)', deltaExpr: 'item.creator_delta_boards_24h', metricRawExpr: 'item.creator_total_boards' })}
                    <td class="px-3 py-2.5 text-center whitespace-nowrap">
                      <span class="inline-flex items-center px-2 py-0.5 rounded-full border text-[10px] font-semibold pae-num"
                            :class="activityBadgeClass(item)"
                            :title="item.creator_last_pin_at ? ('Last pin: ' + formatUtcDateTime(item.creator_last_pin_at)) : 'No recorded pin date'"
                            x-text="activityBadgeLabel(item)"></span>
                    </td>
                    <td class="px-3 py-2.5 text-right whitespace-nowrap">
                      <div class="inline-flex items-center justify-end gap-1 relative" @keydown.escape.window="closeRowMenu()">
                        <button type="button" @click="openCreatorVisualFeed(item.entity_key, item.creator_display_name || item.notes || '')"
                          class="pae-icon-btn w-7 h-7 rounded-lg" title="Quick Peek 50" :aria-label="'Quick Peek 50 latest pins for @' + item.entity_key">
                          ${eyeSvg}
                        </button>
                        <button type="button" @click.stop="toggleRowMenu('creator:' + item.id)"
                          aria-haspopup="menu" :aria-expanded="openMenuKey === ('creator:' + item.id) ? 'true' : 'false'"
                          :aria-label="'More actions for @' + item.entity_key"
                          class="pae-icon-btn w-7 h-7 rounded-lg">
                          ${ellipsisSvg}
                        </button>
                        <template x-if="openMenuKey === ('creator:' + item.id)">
                          <div role="menu" @click.away="closeRowMenu()" class="pae-card absolute right-0 top-full mt-1 w-52 p-1.5 shadow-xl z-40 space-y-0.5 text-left">
                            <button type="button" role="menuitem" @click="closeRowMenu(); syncCreatorFullCatalog(item)" :disabled="Boolean(syncingCreatorKeys[item.entity_key])" class="${menuItem}">
                              <span x-text="syncingCreatorKeys[item.entity_key] ? 'Syncing...' : 'Sync Now'"></span>
                              <span class="text-[10px] font-mono pae-muted" x-text="isFullSweep(item) ? 'F' : 'M'"></span>
                            </button>
                            <button type="button" role="menuitem" @click="closeRowMenu(); toggleCreatorMode(item)" :disabled="Boolean(togglingModeIds[item.id])" class="${menuItem}">
                              <span x-text="isFullSweep(item) ? 'Switch to Metrics Only (M)' : 'Switch to Full Sweep (F)'"></span>
                            </button>
                            <button type="button" role="menuitem" @click="closeRowMenu(); openEditNotesModal(item)" class="${menuItem}">
                              <span>Edit #Tags / Notes</span>
                            </button>
                            <button type="button" role="menuitem" @click="closeRowMenu(); togglePauseCreator(item)" :disabled="Boolean(togglingPauseIds[item.id])" class="${menuItem}">
                              <span x-text="item.is_paused ? 'Resume' : 'Pause'"></span>
                            </button>
                            <template x-if="!watchlistCreatorMeta(item).isExternal">
                              <a role="menuitem" :href="watchlistCreatorMeta(item).href" @click="closeRowMenu()" class="${menuItem}">
                                <span>Open Account Studio</span>
                              </a>
                            </template>
                            <a role="menuitem" :href="watchlistCreatorExternalHref(item.entity_key)" target="_blank" rel="noopener noreferrer" @click="closeRowMenu()" class="${menuItem}">
                              <span>Open on Pinterest</span>
                            </a>
                            <div class="border-t pae-border my-1"></div>
                            <button type="button" role="menuitem" @click="closeRowMenu(); removeWatchlistItem(item)" :disabled="Boolean(removingIds[item.id])" class="w-full text-left px-3 py-1.5 rounded-lg text-xs font-semibold text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/60 transition cursor-pointer">
                              <span>Remove</span>
                            </button>
                          </div>
                        </template>
                      </div>
                    </td>
                  </tr>
                </template>
              </tbody>
              <template x-if="filteredCreators.length > 0">
                <tfoot class="border-t pae-border bg-slate-50 dark:bg-slate-950/60 text-xs font-semibold">
                  <tr>
                    <td class="px-3 py-2.5"></td>
                    <td class="px-3 py-2.5 pae-text" x-text="'Totals (' + filteredCreators.length + ')'">Totals (0)</td>
                    <td class="px-3 py-2.5 text-right pae-num pae-text whitespace-nowrap">
                      <div x-text="formatWatchlistMetric(creatorTotals.monthly_reach)">0</div>
                      <template x-if="formatWatchlistDelta(creatorTotals.delta_reach_24h, creatorTotals.monthly_reach) !== ''">
                        <div class="text-[10px]" :class="creatorTotals.delta_reach_24h > 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'" x-text="formatWatchlistDelta(creatorTotals.delta_reach_24h, creatorTotals.monthly_reach)"></div>
                      </template>
                    </td>
                    <td class="px-3 py-2.5 text-right pae-num pae-text whitespace-nowrap">
                      <div x-text="formatWatchlistMetric(creatorTotals.profile_views)">0</div>
                      <template x-if="formatWatchlistDelta(creatorTotals.delta_views_24h, creatorTotals.profile_views) !== ''">
                        <div class="text-[10px]" :class="creatorTotals.delta_views_24h > 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'" x-text="formatWatchlistDelta(creatorTotals.delta_views_24h, creatorTotals.profile_views)"></div>
                      </template>
                    </td>
                    <td class="px-3 py-2.5 text-right pae-num pae-text whitespace-nowrap" x-text="formatWatchlistMetric(creatorTotals.total_pins)">0</td>
                    <td class="px-3 py-2.5 text-right pae-num pae-text whitespace-nowrap" x-text="formatWatchlistMetric(creatorTotals.total_boards)">0</td>
                    <td class="px-3 py-2.5 text-center text-[11px] pae-num pae-muted whitespace-nowrap" x-text="creatorTotals.active_7d_count + ' active'">0 active</td>
                    <td class="px-3 py-2.5"></td>
                  </tr>
                </tfoot>
              </template>
            </table>
          </div>

          ${renderPaginationBar({
            showExpr: 'filteredCreators.length > 0',
            summaryExpr: "'Showing ' + (((creatorPage - 1) * creatorPageSize) + 1) + '–' + Math.min(creatorPage * creatorPageSize, filteredCreators.length) + ' of ' + fmtNum(filteredCreators.length)",
            pageExpr: 'creatorPage',
            totalPagesExpr: 'totalCreatorPages',
            prevClick: 'creatorPage = Math.max(1, creatorPage - 1)',
            nextClick: 'creatorPage = Math.min(totalCreatorPages, creatorPage + 1)',
            limitModel: 'creatorPageSize',
            limitChange: 'creatorPage = 1',
            limitAriaLabel: 'Creators rows per page',
            limits: [10, 25, 50],
            className: 'px-4 py-3 border-t pae-border bg-slate-50 dark:bg-slate-950/60 rounded-b-2xl'
          })}

          <template x-if="!isLoading && filteredCreators.length === 0 && (counts.creator || 0) > 0">
            ${renderEmptyState({ icon: 'search', title: 'No watched creators match your filters', actionHtml: '<button type="button" @click="resetCreatorFilters()" class="pae-btn px-3 py-1.5 rounded-lg font-semibold">Reset Filters</button>' })}
          </template>
          <template x-if="!isLoading && filteredCreators.length === 0 && (counts.creator || 0) === 0">
            ${renderEmptyState({
              icon: 'users',
              title: 'No watched creators in this workspace yet',
              subtitle: 'Workspace Watchlist holds creators you explicitly monitor, separate from campaign-discovered profiles shown in <a href="/radar" class="pae-text font-semibold underline">Radar</a>.',
              actionHtml: '<div class="flex flex-wrap items-center justify-center gap-2"><button type="button" @click="showAddCreatorModal = true" class="pae-btn-pri px-3.5 py-2">+ Add Creator</button><button type="button" @click="importTopFromRadar(\'creator\')" :disabled="isImportingFromRadar" class="pae-btn px-3.5 py-2 font-semibold disabled:opacity-50" x-text="isImportingFromRadar ? \'Importing...\' : \'Import Top 10 Creators from Radar\'"></button></div>'
            })}
          </template>
        </div>
      </template>`;
}
