/**
 * src/ui/newborn/index.mjs
 *
 * Calm Slate Monochrome Discovery Studio SSR Entrypoint (`/discover` & `/campaigns/:id/discover`).
 * Unifies Trends Explorer, 4-Source Cluster Builder (with top sticky Keyword Basket bar),
 * Golden Pins Results, and Past Hunts.
 */

import { renderAppSidebar } from '../app-sidebar.mjs';
import { renderCampaignWorkspaceHeader } from '../campaign-workspace-header.mjs';
import { renderSharedDocumentHead, compactHtmlFragment } from '../shared-head.mjs';
import { renderStudioMainOpen, renderStudioTh } from '../shared/ssr-primitives.mjs';
import { getNewbornHeaderAndLaunchpadHtml } from './newborn-header-and-launchpad.mjs';
import { getNewbornTrendsExplorerHtml } from './newborn-trends-explorer.mjs';
import { getNewbornClusterExplorerHtml } from './newborn-cluster-explorer.mjs';
import { getNewbornResultsTableHtml } from './newborn-results-table.mjs';
import { getNewbornSettingsAndModalsHtml } from './newborn-settings-and-modals.mjs';
import { renderClientJsScriptTag, renderPageBootstrapScript } from '../client-assets.mjs';
import { renderIcon } from '../shared/pae-icon.mjs';

function resolveInitialDiscoveryTab(rawRoom, isCampaignScoped) {
  const clean = String(rawRoom || '').trim().toLowerCase();
  if (clean === 'trends') return 'trends';
  if (clean === 'cluster' || clean === 'clusters') return 'cluster';
  if (clean === 'results' || clean === 'candidates' || clean === 'hunt') return 'results';
  if (clean === 'history' || clean === 'runs') return 'history';
  return isCampaignScoped ? 'results' : 'trends';
}

function getNewbornPastHuntsHtml() {
  return `
    <!-- TAB 4: PAST HUNTS -->
    <template x-if="activeView === 'history'">
      <section id="panel-discover-history" role="tabpanel" aria-labelledby="tab-discover-history" class="pae-card overflow-x-auto">
        <div class="flex flex-wrap items-center justify-between gap-2 px-4 py-3 border-b pae-border bg-slate-50 dark:bg-slate-950">
          <div class="flex items-center gap-2 text-xs font-semibold text-slate-800 dark:text-slate-200">
            ${renderIcon('history', 'w-4 h-4 pae-muted')}
            <span>Past Hunts</span>
            <span class="pae-badge pae-num rounded-md bg-white dark:bg-slate-900" x-text="formatNullableCount(runsLoaded ? runsTotal : null)"></span>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <template x-if="selectedRunIds.length > 0">
              <button type="button"
                      @click="deleteSelectedRuns()"
                      :disabled="isBulkDeletingRuns"
                      class="pae-btn-pri px-2.5 py-1 rounded-lg disabled:opacity-50"
                      x-text="isBulkDeletingRuns ? 'Deleting...' : ('Delete Selected (' + selectedRunIds.length + ')')"></button>
            </template>
            <template x-if="failedOrEmptyRunsCount() > 0">
              <button type="button"
                      @click="clearFailedAndEmptyRuns()"
                      :disabled="isClearingRuns"
                      class="pae-btn px-2.5 py-1 rounded-lg font-semibold disabled:opacity-50"
                      x-text="isClearingRuns ? 'Clearing...' : ('Clear Failed & Empty (' + failedOrEmptyRunsCount() + ')')"></button>
            </template>
          </div>
        </div>

        <template x-if="runs.length === 0">
          <div class="p-8 text-center text-xs pae-muted">
            No past hunts recorded yet. Launch a discovery hunt from the omnibar above.
          </div>
        </template>

        <template x-if="runs.length > 0">
          <div>
            <table class="w-full text-left border-collapse">
            <thead>
              <tr class="border-b pae-border">
                <th class="py-3 pl-4 pr-2 w-8">
                  <input type="checkbox" :checked="areAllVisibleRunsSelected()" @change="toggleSelectAllRuns()" aria-label="Select all deletable hunts"
                         class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-500 cursor-pointer" />
                </th>
                ${renderStudioTh({ label: 'Hunt', className: 'py-3 px-4' })}
                ${renderStudioTh({ label: 'Status', className: 'py-3 px-4' })}
                ${renderStudioTh({ label: 'Scrolled / Matched / Qualified', className: 'py-3 px-4' })}
                ${renderStudioTh({ label: 'Started', className: 'py-3 px-4' })}
                ${renderStudioTh({ label: 'Actions', align: 'right', className: 'py-3 px-4' })}
              </tr>
            </thead>
            <tbody class="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
              <template x-for="r in runs" :key="r.id">
                <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 cursor-pointer" tabindex="0" @click="selectPastRun(r)" @keydown.enter.prevent="selectPastRun(r)">
                  <td class="py-3 pl-4 pr-2 w-8" @click.stop>
                    <input type="checkbox" :checked="isRunSelected(r.id)" :disabled="isRunActiveStatus(r.status)"
                           @change="toggleRunSelection(r.id)" :aria-label="'Select hunt #' + r.id"
                           class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-500 cursor-pointer disabled:opacity-40" />
                  </td>
                  <td class="py-3 px-4">
                    <div class="font-semibold pae-text" x-text="'#' + r.id + ' · ' + decodeText(formatRunSeedLabel(r) || r.run_type)"></div>
                    <div class="text-[11px] pae-muted truncate max-w-md" :title="r.progress_detail || r.execution_mode || ''" x-text="r.progress_detail || r.execution_mode || ''"></div>
                  </td>
                  <td class="py-3 px-4">
                    <span class="px-2 py-0.5 rounded-md text-[11px] font-mono font-semibold"
                          :class="getRunStatusBadgeClass(r.status)"
                          x-text="getRunStatusLabel(r.status)"></span>
                  </td>
                  <td class="py-3 px-4 pae-num text-slate-700 dark:text-slate-300">
                    <span x-text="formatNullableCount(getRunFunnel(r).scrolled)"></span>
                    <span class="text-slate-400 mx-1">/</span>
                    <span x-text="formatNullableCount(getRunFunnel(r).matchedRepins)"></span>
                    <span class="text-slate-400 mx-1">/</span>
                    <strong class="pae-text" x-text="formatNullableCount(getRunFunnel(r).verifiedWinners)"></strong>
                  </td>
                  <td class="py-3 px-4 pae-num pae-muted" x-text="formatShortTimestamp(r.started_at)"></td>
                  <td class="py-3 px-4 text-right whitespace-nowrap" @click.stop>
                    <div class="inline-flex items-center gap-1.5">
                      <button type="button" @click="openRunDetails(r.id)" class="pae-btn px-2.5 py-1 rounded-lg bg-slate-50 dark:bg-slate-800 font-semibold">Details</button>
                      <button type="button" @click="selectPastRun(r)" class="pae-btn px-2.5 py-1 rounded-lg font-semibold">Results</button>
                      <template x-if="!isRunActiveStatus(r.status)">
                        <button type="button" @click="deletePastRun(r)" :disabled="deletingRunId === Number(r.id)"
                                aria-label="Delete hunt" title="Delete hunt"
                                class="pae-icon-btn w-7 h-7 rounded-lg disabled:opacity-50">
                          ${renderIcon('trash-2', 'w-3.5 h-3.5')}
                        </button>
                      </template>
                    </div>
                  </td>
                </tr>
              </template>
            </tbody>
          </table>
          <div class="border-t pae-border bg-slate-50 dark:bg-slate-950 px-4 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
            <span class="pae-num pae-muted" x-text="getRunsPageRangeText()"></span>
            <div class="flex items-center gap-1.5 flex-wrap">
              <select :value="runsPageSize" @change="setRunsPageSize($event.target.value)" aria-label="Hunts per page" class="pae-input px-2 py-1 rounded-lg font-mono mr-1">
                <option value="10">10 / page</option>
                <option value="25">25 / page</option>
                <option value="50">50 / page</option>
              </select>
              <button type="button" @click="prevRunsPage()" :disabled="getSafeRunsPage() <= 1" class="pae-btn px-2.5 py-1 rounded-lg font-semibold disabled:opacity-40">Prev</button>
              <template x-for="pg in buildPaginationItems(getSafeRunsPage(), getRunsTotalPages())" :key="'hp-' + pg.key">
                <div class="inline-flex">
                  <template x-if="pg.isEllipsis"><span class="px-1.5 py-1 font-mono text-slate-400 select-none">...</span></template>
                  <template x-if="!pg.isEllipsis">
                    <button type="button" @click="setRunsPage(pg.page)" :aria-current="getSafeRunsPage() === pg.page ? 'page' : null"
                            class="min-w-[28px] px-2 py-1 rounded-lg border pae-num text-xs font-semibold transition-colors cursor-pointer"
                            :class="getSafeRunsPage() === pg.page ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900' : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'"
                            x-text="pg.label"></button>
                  </template>
                </div>
              </template>
              <button type="button" @click="nextRunsPage()" :disabled="getSafeRunsPage() >= getRunsTotalPages()" class="pae-btn px-2.5 py-1 rounded-lg font-semibold disabled:opacity-40">Next</button>
            </div>
          </div>
          </div>
        </template>
      </section>
    </template>
  `;
}

export function getNewbornPageHtml(folderId = '', initialRoom = '') {
  const rawFolderId = String(folderId || '').trim();
  const safeFolderId = rawFolderId.replace(/[^a-zA-Z0-9_-]/g, '');
  const safeInitialTab = resolveInitialDiscoveryTab(initialRoom, Boolean(safeFolderId));

  return `<!DOCTYPE html>
<html lang="en">
<head>
${renderSharedDocumentHead({
  title: 'Discovery Studio — Pin Arbitrage Engine',
  referrerPolicy: 'same-origin',
  includeThemeScript: true
})}
</head>
<body x-cloak class="bg-slate-50 dark:bg-slate-950 pae-text min-h-screen antialiased flex flex-col font-sans transition-colors duration-150" x-data="newbornStudioApp('${safeFolderId}', '${safeInitialTab}')" @keydown.escape.window="handleEscapeKey()">
${renderAppSidebar({
  activeNav: safeFolderId ? 'campaigns' : 'discover',
  refreshHandler: 'refreshWorkspace(true)',
  refreshLoadingExpr: 'isLoading || isPollingRun'
})}
${renderStudioMainOpen('pb-24 space-y-5')}
${safeFolderId ? compactHtmlFragment(renderCampaignWorkspaceHeader({ activeRoom: 'newborn', folderId: safeFolderId })) : ''}
${compactHtmlFragment(getNewbornHeaderAndLaunchpadHtml({ folderId: safeFolderId }))}
${compactHtmlFragment(getNewbornTrendsExplorerHtml())}
${compactHtmlFragment(getNewbornClusterExplorerHtml())}
${compactHtmlFragment(getNewbornResultsTableHtml({ folderId: safeFolderId }))}
${compactHtmlFragment(getNewbornPastHuntsHtml())}
</main>
${compactHtmlFragment(getNewbornSettingsAndModalsHtml())}
${renderPageBootstrapScript({ folderId: safeFolderId, initialMode: safeInitialTab })}
${renderClientJsScriptTag('catalogs')}
${renderClientJsScriptTag('newborn')}
</body>
</html>`;
}
