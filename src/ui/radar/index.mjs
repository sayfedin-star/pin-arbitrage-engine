/**
 * src/ui/radar/index.mjs
 *
 * Calm Slate Monochrome Workspace Radar — Rising Pins Studio (`/radar`, `/`, `/pulse`).
 * Dedicated, single-request rising pins radar strictly scoped to the active Workspace (`24h` | `3d`).
 */

import { renderAppSidebar } from '../app-sidebar.mjs';
import { renderSharedDocumentHead, compactHtmlFragment } from '../shared-head.mjs';
import { renderPageBootstrapScript, renderClientJsScriptTag } from '../client-assets.mjs';
import { renderStudioTh } from '../shared/ssr-primitives.mjs';
import { renderIcon } from '../shared/pae-icon.mjs';

const RADAR_TABS = [
  ['breakouts', 'Breakout Pins', 'pulsePins.length'],
  ['fresh_rockets', 'Fresh Rockets', 'freshRocketPins.length'],
  ['vault_surges', 'Vault Surges', 'vaultSurgePins.length']
];

const RADAR_KPIS = [
  ['Active SERP Pins', 'fmtNum(pulseSummary.total_pins)', ":class=\"Number(pulseSummary.total_gain || 0) > 0 ? 'text-emerald-700 dark:text-emerald-400 font-semibold' : 'pae-muted'\"", "pulseSummary.total_gain != null ? (fmtSigned(pulseSummary.total_gain) + ' saves (' + timeframe + ')') : '—'", '—'],
  ['Pins Gaining', 'fmtNum(pulseSummary.hot_pins)', 'class="mt-1 text-xs pae-muted pae-num"', "'Save-only velocity (' + timeframe + ')'", 'Save-only velocity (24h)'],
  ['Fresh Rockets (30d)', 'fmtNum(pulseSummary.fresh_rockets)', 'class="mt-1 text-xs pae-muted pae-num"', "fmtNum(pulseSummary.vault_surges) + ' vault surges'", '0 vault surges'],
  ['Active Domains', 'fmtNum(pulseSummary.active_domains)', 'class="mt-1 text-xs pae-muted pae-num"', "fmtNum(pulseSummary.domainless_viral) + ' linkless rising'", '0 linkless rising']
];

function renderRadarPulsePanelHtml() {
  const pillCls = 'pae-badge rounded px-1.5 py-0.5 text-[10px]';
  const tabsHtml = RADAR_TABS.map(([id, label, countExpr]) => `<button type="button" role="tab" :aria-selected="pulseFeedView === '${id}' ? 'true' : 'false'" @click="setPulseFeedView('${id}')" class="px-2.5 py-1 rounded-lg text-[11px] font-semibold transition cursor-pointer inline-flex items-center gap-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500" :class="pulseFeedView === '${id}' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shadow-2xs' : 'pae-muted hover:text-slate-900 dark:hover:text-slate-100'"><span>${label}</span><span class="pae-num text-[10px] opacity-80" x-text="${countExpr}">0</span></button>`).join('');

  return `
      <div class="pae-card overflow-hidden">
        <div class="px-4 py-3 border-b pae-border flex flex-wrap items-center justify-between gap-2 bg-slate-50/70 dark:bg-slate-950/40">
          <div class="inline-flex flex-wrap items-center gap-1 p-1 rounded-xl bg-slate-100 dark:bg-slate-950 border pae-border" role="tablist" aria-label="Pulse feed sections">${tabsHtml}</div>
          <span class="text-[11px] pae-num pae-muted" x-text="filteredActivePulsePins.length + ' pins'">0 pins</span>
        </div>

        <div>
          <div class="overflow-x-auto">
            <table class="w-full text-left border-collapse">
              <thead>
                <tr class="border-b pae-border bg-slate-50 dark:bg-slate-950/60 font-mono">
                  ${renderStudioTh({ label: 'Pin Intelligence', className: 'px-4 py-3' })}
                  ${renderStudioTh({ label: 'Domain &amp; Method', className: 'px-4 py-3' })}
                  ${renderStudioTh({ label: 'Age', align: 'right', className: 'px-4 py-3' })}
                  ${renderStudioTh({ label: 'Saves', align: 'right', className: 'px-4 py-3' })}
                  ${renderStudioTh({ label: 'Save Gain', align: 'right', className: 'px-4 py-3', extraAttrs: `x-text="'Save Gain (' + timeframe + ')'"` })}
                  ${renderStudioTh({ label: 'Actions', align: 'right', className: 'px-4 py-3' })}
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                <template x-for="p in paginatedActivePulsePins" :key="pulseFeedView + ':' + p.pin_id">
                  <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/50 transition">
                    <td class="px-4 py-3 max-w-lg">
                      <div class="flex items-start gap-3">
                        <template x-if="safeImg(p.image_url)">
                          <a :href="pinDossierHref(p)" class="shrink-0 block rounded-lg overflow-hidden border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
                            <img :src="safeImg(p.image_url)" alt="" loading="lazy" referrerpolicy="no-referrer" class="w-10 h-12 object-cover" />
                          </a>
                        </template>
                        <div class="min-w-0 space-y-1">
                          <a :href="pinDossierHref(p)" class="font-semibold pae-text hover:underline line-clamp-2 rounded" x-text="decodeTitle(p.title) || ('Pin #' + p.pin_id)"></a>
                          <div class="flex items-center gap-1.5 flex-wrap text-[11px] pae-num">
                            <template x-if="pinKeywordSlug(p)">
                              <a :href="pinKeywordHref(p)" class="font-medium text-slate-700 dark:text-slate-300 hover:text-slate-900 dark:hover:text-slate-100 hover:underline truncate max-w-[220px] rounded" x-text="pinKeywordLabel(p)"></a>
                            </template>
                            <template x-if="!pinKeywordSlug(p) && pinKeywordLabel(p)">
                              <span class="${pillCls} truncate max-w-[220px]" title="Seed query (not an active workspace keyword)" x-text="pinKeywordLabel(p)"></span>
                            </template>
                            <template x-if="!pinKeywordSlug(p) && !pinKeywordLabel(p)">
                              <span class="pae-muted" x-text="'Pin #' + p.pin_id"></span>
                            </template>
                            <template x-if="pinAuthRank(p) !== null">
                              <span class="px-1.5 py-0.5 rounded bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 text-[10px] font-semibold" title="Authenticated SERP rank" x-text="'Auth #' + pinAuthRank(p)"></span>
                            </template>
                            <template x-if="pinGuestRank(p) !== null">
                              <span class="${pillCls} font-semibold" title="Guest SERP rank" x-text="'Guest #' + pinGuestRank(p)"></span>
                            </template>
                            <template x-if="isPinDisplaced(p)">
                              <span class="px-1.5 py-0.5 rounded bg-amber-50 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300 border border-amber-200 dark:border-amber-800/70 text-[10px] font-semibold" title="Displaced from active organic search ranks">Displaced Vault</span>
                            </template>
                            <template x-if="pinAuthRank(p) === null && pinGuestRank(p) === null && pinLastKnownRankLabel(p)">
                              <span class="${pillCls} font-semibold" title="Last known organic rank before displacement" x-text="pinLastKnownRankLabel(p)"></span>
                            </template>
                            <template x-if="pinRankClimbLabel(p)">
                              <span class="px-1.5 py-0.5 rounded text-[10px] font-semibold" :class="pinRankClimb(p) > 0 ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400'" x-text="pinRankClimbLabel(p)"></span>
                            </template>
                            <template x-if="pinOverlapExtraCount(p) > 0">
                              <span class="${pillCls}" :title="p.overlap_count + ' tracked keywords'" x-text="'+' + pinOverlapExtraCount(p)"></span>
                            </template>
                          </div>
                          <div class="flex items-center gap-1.5 flex-wrap text-[10px]">
                            <template x-if="pinCampaigns(p).length > 0">
                              <span class="inline-flex items-center gap-1">
                                <a :href="pinPrimaryCampaignHref(p)" class="${pillCls} hover:bg-slate-200 dark:hover:bg-slate-700 truncate max-w-[160px] transition" x-text="pinPrimaryCampaignName(p)"></a>
                                <template x-if="pinExtraCampaignsCount(p) > 0">
                                  <button type="button" @click="toggleCampaigns(p.pin_id)" :title="pinExtraCampaignsTooltip(p)" :aria-expanded="isCampaignsExpanded(p.pin_id) ? 'true' : 'false'" :aria-label="isCampaignsExpanded(p.pin_id) ? 'Hide extra campaigns' : ('Show ' + pinExtraCampaignsCount(p) + ' more campaigns')" class="${pillCls} pae-num cursor-pointer" x-text="isCampaignsExpanded(p.pin_id) ? 'Less' : ('+' + pinExtraCampaignsCount(p))"></button>
                                </template>
                              </span>
                            </template>
                            <template x-if="pinSurfaceLabel(p)">
                              <span class="${pillCls} font-mono" x-text="pinSurfaceLabel(p)"></span>
                            </template>
                            <template x-if="pinPrimaryAnnotation(p)">
                              <span class="inline-flex items-center gap-1">
                                <span class="${pillCls} truncate max-w-[140px]" x-text="pinPrimaryAnnotation(p)"></span>
                                <template x-if="pinExtraAnnotationsCount(p) > 0">
                                  <button type="button" @click="toggleAnnotations(p.pin_id)" :aria-expanded="isAnnotationsExpanded(p.pin_id) ? 'true' : 'false'" :aria-label="isAnnotationsExpanded(p.pin_id) ? 'Hide extra visual annotations' : ('Show ' + pinExtraAnnotationsCount(p) + ' more visual annotations')" class="${pillCls} pae-num cursor-pointer" x-text="isAnnotationsExpanded(p.pin_id) ? 'Less' : ('+' + pinExtraAnnotationsCount(p))"></button>
                                </template>
                              </span>
                            </template>
                          </div>
                          <template x-if="isCampaignsExpanded(p.pin_id) && pinExtraCampaigns(p).length > 0">
                            <div class="flex items-center gap-1 flex-wrap pt-0.5">
                              <template x-for="camp in pinExtraCampaigns(p)" :key="p.pin_id + ':camp:' + camp.id">
                                <a :href="'/campaigns/' + encodeURIComponent(camp.id)" class="${pillCls} truncate max-w-[160px] transition" x-text="camp.name"></a>
                              </template>
                            </div>
                          </template>
                          <template x-if="isAnnotationsExpanded(p.pin_id) && pinExtraAnnotations(p).length > 0">
                            <div class="flex items-center gap-1 flex-wrap pt-0.5">
                              <template x-for="ann in pinExtraAnnotations(p)" :key="p.pin_id + ':ann:' + ann">
                                <span class="${pillCls} truncate max-w-[150px]" x-text="ann"></span>
                              </template>
                              <template x-if="pinUnloadedAnnotationsCount(p) > 0">
                                <a :href="pinDossierHref(p)" class="text-[10px] font-mono pae-muted hover:underline" x-text="'+' + pinUnloadedAnnotationsCount(p) + ' more in dossier'"></a>
                              </template>
                            </div>
                          </template>
                        </div>
                      </div>
                    </td>
                    <td class="px-4 py-3 align-top">
                      <div class="flex flex-col gap-1 items-start">
                        <template x-if="pinExternalDomain(p)">
                          <a :href="pinDomainHref(pinExternalDomain(p))" class="font-mono font-medium pae-text hover:underline truncate max-w-[180px] rounded" x-text="pinExternalDomain(p)"></a>
                        </template>
                        <template x-if="!pinExternalDomain(p)">
                          <a :href="pinDomainHref('')" class="font-mono pae-muted hover:underline rounded">Uploaded by user</a>
                        </template>
                        <div class="flex items-center gap-1.5 flex-wrap">
                          <span class="${pillCls} font-mono" title="Creation method" x-text="formatPinCreationMethod(p)"></span>
                          <template x-if="cleanHandle(p.creator_username)">
                            <a :href="pinCreatorHref(p)" :target="window.PAE?.nav?.isExternal?.(pinCreatorHref(p)) ? '_blank' : null" :rel="window.PAE?.nav?.isExternal?.(pinCreatorHref(p)) ? 'noopener noreferrer' : null" class="font-mono text-[10px] pae-muted hover:text-slate-900 dark:hover:text-slate-100 hover:underline truncate max-w-[140px] rounded" x-text="'@' + cleanHandle(p.creator_username)"></a>
                          </template>
                        </div>
                      </div>
                    </td>
                    <td class="px-4 py-3 text-right align-top whitespace-nowrap pae-num">
                      <span class="pae-badge rounded px-1.5" x-text="formatPinAgeLabel(p)"></span>
                    </td>
                    <td class="px-4 py-3 text-right align-top pae-num font-semibold pae-text" x-text="fmtNum(p.save_count ?? p.saves)"></td>
                    <td class="px-4 py-3 text-right align-top pae-num font-semibold">
                      <div class="inline-flex flex-col items-end">
                        <span class="inline-flex items-center px-1.5 py-0.5 rounded-md text-[11px]" :class="pinGain(p) !== null && pinGain(p) > 0 ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'pae-muted'" :title="pinGain(p) === null ? 'Day 1 baseline — velocity appears after 2 daily snapshots' : 'Save-only delta'" x-text="pinGainLabel(p)"></span>
                        <template x-if="pinSurgePctLabel(p)">
                          <span class="mt-0.5 text-[10px] text-emerald-700 dark:text-emerald-400" title="Window save surge percentage" x-text="pinSurgePctLabel(p)"></span>
                        </template>
                      </div>
                    </td>
                    <td class="px-4 py-3 text-right align-top whitespace-nowrap">
                      <button type="button" @click="toggleWatchlist('pin', p.pin_id, decodeTitle(p.title) || ('Pin #' + p.pin_id))" :disabled="isWatchlistBusy('pin', p.pin_id)" class="px-2.5 py-1 rounded-lg text-[11px] font-semibold disabled:opacity-50" :class="isWatched('pin', p.pin_id) ? 'pae-btn-pri' : 'pae-btn'" :aria-pressed="isWatched('pin', p.pin_id) ? 'true' : 'false'" x-text="isWatched('pin', p.pin_id) ? 'Watchlisted' : '+ Watchlist'"></button>
                    </td>
                  </tr>
                </template>
              </tbody>
            </table>
          </div>
          <template x-if="filteredActivePulsePins.length > 0">
            <nav aria-label="Pulse pins pagination" class="px-4 py-3 border-t pae-border bg-slate-50/70 dark:bg-slate-950/50 flex flex-wrap items-center justify-between gap-3 text-xs pae-num">
              <div class="flex items-center gap-3">
                <span class="pae-muted" x-text="paginationRangeText(filteredActivePulsePins.length)"></span>
                <select x-model.number="pageSize" @change="setPageSize($event.target.value)" aria-label="Rows per page" class="pae-input py-1 px-2 rounded-lg text-[11px] cursor-pointer">
                  <option :value="10">10 / page</option><option :value="25">25 / page</option><option :value="50">50 / page</option>
                </select>
              </div>
              <div class="flex items-center gap-2 ml-auto sm:ml-0">
                <button type="button" @click="prevPage()" :disabled="clampedPageFor(filteredActivePulsePins.length) <= 1" class="pae-btn px-2.5 py-1 rounded-lg font-semibold disabled:opacity-40 disabled:cursor-not-allowed">Prev</button>
                <span class="pae-muted px-1" x-text="'Page ' + clampedPageFor(filteredActivePulsePins.length) + ' of ' + totalPagesFor(filteredActivePulsePins.length)"></span>
                <button type="button" @click="nextPage(filteredActivePulsePins.length)" :disabled="clampedPageFor(filteredActivePulsePins.length) >= totalPagesFor(filteredActivePulsePins.length)" class="pae-btn px-2.5 py-1 rounded-lg font-semibold disabled:opacity-40 disabled:cursor-not-allowed">Next</button>
              </div>
            </nav>
          </template>
          <template x-if="!isLoading && filteredActivePulsePins.length === 0">
            <div class="p-10 text-center text-sm pae-muted">
              No pulse signals yet in this feed section. Add keywords to a Campaign or start a hunt in <a href="/discover" class="pae-text font-semibold underline">Discover</a>.
            </div>
          </template>
        </div>
      </div>`;
}

export function getRadarPageHtml(_initialTab = 'pulse', folderId = '') {
  const rawFolderId = String(folderId || '').trim();
  const safeFolderId = /^\d+$/.test(rawFolderId) ? rawFolderId : '';
  const kpiCardsHtml = RADAR_KPIS.map(([lbl, valExpr, subAttrs, subExpr, subDefault]) => `
        <div class="pae-card p-4">
          <div class="pae-th font-mono">${lbl}</div>
          <div class="mt-1.5 text-2xl font-bold pae-num pae-text" x-text="${valExpr}">0</div>
          <div ${subAttrs.startsWith('class=') ? subAttrs : `class="mt-1 text-xs pae-num" ${subAttrs}`} x-text="${subExpr}">${subDefault}</div>
        </div>`).join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
${renderSharedDocumentHead({
  title: 'Rising Pins Studio — Pin Arbitrage Engine',
  referrerPolicy: 'no-referrer'
})}
</head>
<body class="bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-sans antialiased min-h-screen transition-colors duration-150" x-data="radarApp()" x-cloak>

${renderAppSidebar({
  activeNav: 'radar',
  refreshHandler: 'loadAll(true)',
  refreshLoadingExpr: 'isLoading'
})}

  <main id="main-content" class="transition-all duration-300 ease-in-out md:ml-64 lg:ml-72 min-h-[calc(100vh-56px)]" :class="isSidebarCollapsed ? 'md:!ml-20' : 'md:ml-64 lg:ml-72'">
    <div class="max-w-[1440px] mx-auto px-4 sm:px-6 lg:px-8 py-6 space-y-6">
      <div class="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
        <div>
          <h1 class="text-2xl font-bold tracking-tight pae-text">Rising Pins Studio</h1>
          <p class="text-sm pae-muted mt-1">Workspace-anchored daily save velocity and breakout pin signals across active campaigns.</p>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <a href="/creators" class="pae-btn px-3 py-2 font-semibold">${renderIcon('users', 'w-3.5 h-3.5')}<span>Creators</span></a>
          <a href="/domains" class="pae-btn px-3 py-2 font-semibold">${renderIcon('globe', 'w-3.5 h-3.5')}<span>Domains</span></a>
          <a href="/discover" class="pae-btn-pri px-3.5 py-2 shadow-xs">${renderIcon('sparkles', 'w-3.5 h-3.5')}<span>Discover Trends</span></a>
        </div>
      </div>

      <template x-if="scopedFolderId">
        <div class="pae-card flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs">
          <div class="flex items-center gap-2 text-slate-800 dark:text-slate-200 font-medium">
            ${renderIcon('folder-kanban', 'w-4 h-4 pae-muted shrink-0')}
            <span>Scoped to <strong class="font-mono" x-text="'Campaign #' + scopedFolderId"></strong></span>
          </div>
          <div class="flex items-center gap-3">
            <a :href="'/campaigns/' + encodeURIComponent(scopedFolderId)" class="font-semibold pae-text hover:underline">View Campaign</a>
            <a href="/radar" class="pae-badge rounded-lg px-2.5 py-1 font-semibold hover:bg-slate-200 dark:hover:bg-slate-700 transition">Clear scope</a>
          </div>
        </div>
      </template>

      <div class="grid grid-cols-2 lg:grid-cols-4 gap-4">${kpiCardsHtml}</div>

      <div class="pae-card p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div class="relative flex-1 max-w-md">
          ${renderIcon('search', 'w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none')}
          <input type="text" x-model="searchQuery" @input="currentPage = 1" placeholder="Filter pins, keywords, campaigns, @creators, or domains..." aria-label="Filter Rising Pins" class="pae-input w-full pl-9 pr-3 py-2 bg-slate-50 dark:bg-slate-950" />
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <div class="inline-flex items-center gap-1 p-1 rounded-xl bg-slate-100 dark:bg-slate-950 border pae-border" role="group" aria-label="Pulse time window">
            <template x-for="tf in ['24h', '3d']" :key="tf">
              <button type="button" @click="setTimeframe(tf)" :aria-pressed="timeframe === tf ? 'true' : 'false'" class="px-3 py-1 rounded-lg text-[11px] font-mono font-semibold transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500" :class="timeframe === tf ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shadow-2xs' : 'pae-muted hover:text-slate-900 dark:hover:text-slate-100'" x-text="tf"></button>
            </template>
          </div>
        </div>
      </div>

      <template x-if="errorMessage">
        <div role="alert" class="pae-surface px-4 py-3 rounded-xl border-l-4 border-l-slate-900 dark:border-l-slate-100 text-xs text-slate-800 dark:text-slate-200" x-text="errorMessage"></div>
      </template>

      <template x-if="isPulseDegraded">
        <div role="status" class="flex items-start justify-between gap-3 px-4 py-3 rounded-2xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/70 text-xs text-amber-900 dark:text-amber-200">
          <div class="flex items-start gap-2.5 min-w-0">
            ${renderIcon('alert-triangle', 'w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5')}
            <div>
              <div class="font-semibold">Degraded Pulse Telemetry</div>
              <p class="text-[11px] text-amber-800 dark:text-amber-200 mt-0.5">One or more background pulse queries timed out. Showing partial verified metrics; refresh to retry full telemetry.</p>
            </div>
          </div>
          <button type="button" @click="loadPulse(true)" :disabled="isLoading" class="pae-btn px-2.5 py-1 rounded-lg border-amber-300 dark:border-amber-700 text-[11px] font-semibold text-amber-900 dark:text-amber-200 shrink-0 disabled:opacity-50">Retry</button>
        </div>
      </template>

      <template x-if="isPulseTruncated">
        <div role="status" class="flex items-start gap-2.5 px-4 py-3 rounded-2xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/70 text-xs text-amber-900 dark:text-amber-200">
          ${renderIcon('info', 'w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5')}
          <div class="min-w-0">
            <div class="font-semibold">Pulse Feed Capped</div>
            <p class="text-[11px] text-amber-800 dark:text-amber-200 mt-0.5" x-text="pulseTruncationSummary"></p>
          </div>
        </div>
      </template>

${compactHtmlFragment(renderRadarPulsePanelHtml())}
    </div>
  </main>

${renderPageBootstrapScript({ folderId: safeFolderId })}
${renderClientJsScriptTag('radar')}
</body>
</html>`;
}
