/**
 * Dedicated Campaign Folders & Crossover Studio UI (src/ui/folders/index.mjs)
 */

import { renderAppSidebar } from '../app-sidebar.mjs';
import { renderCampaignWorkspaceHeader } from '../campaign-workspace-header.mjs';
import { getFoldersCrossoverTableHtml } from './folders-crossover-table.mjs';
import { renderTaxonomyStudioHtml } from '../shared/taxonomy-studio-view.mjs';
import { getFoldersSettingsViewHtml } from './folders-settings-view.mjs';
import { getFoldersModalsHtml } from './folders-modals.mjs';
import { renderClientJsScriptTag, renderPageBootstrapScript } from '../client-assets.mjs';
import { renderSharedDocumentHead, compactHtmlFragment } from '../shared-head.mjs';
import {
  renderStudioMainOpen,
  renderStudioSectionHeader,
  renderStudioTh,
  renderEmptyState
} from '../shared/ssr-primitives.mjs';

const FOLDERS_STUDIO_CSS = [
  '.kw-s{background:#fff;border:1px solid #e2e8f0}.dark .kw-s{background:#0f172a;border-color:#1e293b}',
  '.kw-w{background:#f8fafc;border:1px solid #e2e8f0}.dark .kw-w{background:#020617;border-color:#1e293b}',
  '.kw-b{border-color:#e2e8f0}.dark .kw-b{border-color:#1e293b}',
  '.kw-d>:not([hidden])~:not([hidden]){border-color:#e2e8f0}.dark .kw-d>:not([hidden])~:not([hidden]){border-color:#1e293b}',
  '.kw-i{color:#0f172a}.dark .kw-i{color:#f1f5f9}',
  '.kw-t{color:#334155}.dark .kw-t{color:#cbd5e1}',
  '.kw-m{color:#64748b}.dark .kw-m{color:#94a3b8}',
  '.kw-n{font-family:"JetBrains Mono",ui-monospace,monospace;font-variant-numeric:tabular-nums}',
  '.kw-rf:focus-visible{outline:none;box-shadow:0 0 0 2px rgba(148,163,184,.55)}',
  '.kw-btn{background:#fff;border:1px solid #e2e8f0;color:#334155;cursor:pointer;transition:.15s}.kw-btn:hover{background:#f1f5f9;color:#0f172a}',
  '.dark .kw-btn{background:#0f172a;border-color:#1e293b;color:#cbd5e1}.dark .kw-btn:hover{background:#1e293b;color:#f1f5f9}',
  '.kw-pri{background:#0f172a;color:#fff;cursor:pointer;transition:.15s}.kw-pri:hover{background:#1e293b}',
  '.dark .kw-pri{background:#f1f5f9;color:#0f172a}.dark .kw-pri:hover{background:#fff}',
  '.kw-p{background:#f1f5f9;border:1px solid #e2e8f0;color:#475569}.dark .kw-p{background:#1e293b;border-color:#334155;color:#cbd5e1}'
].join('');

export function getCampaignFoldersPageHtml(folderId = '', initialRoom = '') {
  const rawId = String(folderId || '').trim();
  const safeFolderId = rawId.replace(/[^a-zA-Z0-9_-]/g, '');
  const cleanRoom = String(initialRoom || '').trim().toLowerCase();
  const activeRoom = cleanRoom === 'taxonomy'
    ? 'taxonomy'
    : ((cleanRoom === 'promoted' || cleanRoom === 'promoted-ads') ? 'promoted' : 'crossover');

  const pageTitle = activeRoom === 'taxonomy'
    ? 'Campaign Taxonomy & Intelligence | Pin Arbitrage Engine'
    : (activeRoom === 'promoted'
      ? 'Campaign Promoted Ads | Pin Arbitrage Engine'
      : 'Campaigns & Crossover Studio | Pin Arbitrage Engine');

  const initRoomArg = activeRoom !== 'crossover' ? `, '${activeRoom}'` : '';
  const navBtn = 'pae-btn px-3 py-1.5 rounded-lg space-x-1.5';
  const hubHeaderActions = `
          <a href="/keywords" class="${navBtn}"><i data-lucide="search" class="w-3.5 h-3.5 text-slate-400" aria-hidden="true"></i><span>Keywords</span></a>
          <a href="/discover" class="${navBtn}"><i data-lucide="compass" class="w-3.5 h-3.5 text-slate-400" aria-hidden="true"></i><span>Discovery</span></a>
          <a href="/radar" class="${navBtn}" title="24h Pulse Radar"><i data-lucide="activity" class="w-3.5 h-3.5 text-slate-400" aria-hidden="true"></i><span>Pulse Radar</span></a>
          <button type="button" @click="openNewFolderModal = true" class="pae-btn-pri px-3.5 py-1.5 rounded-lg space-x-1.5"><i data-lucide="plus" class="w-3.5 h-3.5" aria-hidden="true"></i><span>New Campaign</span></button>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
${renderSharedDocumentHead({
  title: pageTitle,
  referrerPolicy: 'same-origin',
  extraStyleCss: FOLDERS_STUDIO_CSS
})}
</head>
<body x-cloak class="bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 min-h-screen antialiased flex flex-col font-sans transition-colors duration-150" x-data="foldersApp('${safeFolderId}'${initRoomArg})">

  ${renderAppSidebar({ activeNav: 'folders', refreshHandler: "activeFolderId ? (currentRoom === 'promoted' ? (invalidateBootstrap(), loadPromotedAds(true)) : (currentRoom === 'taxonomy' ? (invalidateBootstrap(), fetchCampaignTaxonomy({ resetPage: false, refresh: true })) : loadActiveFolder(true))) : loadFolders(true)" })}

  <!-- Main View (Offset for Unified Desktop Sidebar) -->
  ${renderStudioMainOpen()}

    <template x-if="!activeFolderId">
      ${renderStudioSectionHeader({
        icon: 'folder-kanban',
        title: 'Campaigns',
        subtitle: 'Multi-keyword topic clusters, crossover intelligence, and newborn breakouts',
        actionsHtml: hubHeaderActions
      })}
    </template>

    ${compactHtmlFragment(getFoldersStudioViewHtml({ activeRoom, safeFolderId }))}

    ${compactHtmlFragment(getFoldersHubViewHtml())}

  </main>

  ${compactHtmlFragment(getFoldersModalsHtml())}

${renderPageBootstrapScript({ folderId: safeFolderId, initialRoom: activeRoom })}
${renderClientJsScriptTag('folders')}
</body>
</html>`;
}

export function getCampaignSettingsPageHtml(folderId = '') {
  const safeFolderId = String(folderId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
  return `<!DOCTYPE html>
<html lang="en">
<head>
${renderSharedDocumentHead({
  title: 'Campaign Settings & Pruning | Pin Arbitrage Engine',
  referrerPolicy: 'same-origin',
  extraStyleCss: FOLDERS_STUDIO_CSS
})}
</head>
<body x-cloak class="bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 min-h-screen antialiased flex flex-col font-sans transition-colors duration-150" x-data="foldersApp('${safeFolderId}', 'settings')">

  ${renderAppSidebar({ activeNav: 'folders', refreshHandler: 'loadActiveFolder(true)' })}

  ${renderStudioMainOpen()}
    <div class="flex flex-col gap-6">
      ${renderCampaignWorkspaceHeader({ activeRoom: 'settings', folderId: safeFolderId, mode: 'ssr' })}
${compactHtmlFragment(getFoldersSettingsViewHtml())}
    </div>
  </main>

  ${compactHtmlFragment(getFoldersModalsHtml())}

${renderPageBootstrapScript({ folderId: safeFolderId, initialRoom: 'settings' })}
${renderClientJsScriptTag('folders')}
</body>
</html>`;
}

function getFoldersStudioViewHtml({ activeRoom = 'crossover', safeFolderId = '' } = {}) {
  return `    <!-- VIEW A: STUDIO VIEW (/campaigns/:id) -->
    <div x-show="activeFolderId" class="flex flex-col gap-6" x-cloak>

      <!-- Shared Campaign Workspace Header -->
      ${renderCampaignWorkspaceHeader({ activeRoom, folderId: safeFolderId, mode: 'spa' })}

      <!-- Overview Crossover, Promoted Ads & Taxonomy Studio -->
      <div class="flex flex-col gap-6">
        <div x-show="currentRoom !== 'promoted' && currentRoom !== 'taxonomy'" class="flex flex-col gap-6">
${getFoldersCrossoverTableHtml()}
        </div>

${getFoldersPromotedViewHtml()}

        <div x-show="currentRoom === 'taxonomy'" class="space-y-6" x-cloak>
${renderTaxonomyStudioHtml({ context: 'campaign' })}
        </div>
      </div>

    </div>`;
}

function getFoldersPromotedViewHtml() {
  const flbl = 'text-[10px] font-mono uppercase pae-muted block mb-1';
  const finp = 'pae-input w-full px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-950';
  return `      <!-- CAMPAIGN PROMOTED ADS ARCHIVE (/campaigns/:folderId/promoted-ads) -->
      <div x-show="currentRoom === 'promoted'" class="flex flex-col gap-5" x-cloak>

        <!-- Promoted Ads Header & Filters -->
        <section class="pae-card p-5 space-y-4">
          <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <div class="flex items-center gap-2.5 flex-wrap">
                <h2 class="text-base font-bold pae-text tracking-tight">Promoted Ads Archive</h2>
                <span class="px-2 py-0.5 rounded-md text-[11px] pae-num font-semibold bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900" x-text="formatNumber(promotedAdsTotal ?? activeFolder?.header_counts?.promoted_ads_count ?? activeFolder?.promoted_ads_count ?? 0) + ' captured'"></span>
                <span class="px-2 py-0.5 rounded-md text-[11px] pae-num bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800" x-text="formatNumber(promotedAdsActiveCount ?? 0) + ' active latest'"></span>
                <span class="pae-badge px-2 text-[11px] pae-num" x-text="formatNumber(promotedAdsUniqueAdvertisers) + ' advertisers'"></span>
                <span class="pae-badge px-2 text-[11px] pae-num" x-text="formatNumber(promotedAdsKeywordsWithAds) + ' keywords'"></span>
              </div>
              <p class="text-xs pae-muted mt-1">Sponsored creatives captured on Page-1 Auth and Guest SERP passes, isolated from organic rank math.</p>
            </div>
            <div class="flex items-center gap-2 shrink-0">
              <label for="promoted-filter-active" class="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg border pae-border bg-slate-50 dark:bg-slate-950 text-xs font-medium text-slate-700 dark:text-slate-300 cursor-pointer">
                <input id="promoted-filter-active" type="checkbox" x-model="promotedAdsFilter.activeOnly" @change="onPromotedFilterChange()" class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-400 cursor-pointer">
                <span>Active Latest Only</span>
              </label>
              <button type="button" @click="loadPromotedAds(true)" :disabled="promotedAdsLoading" class="pae-btn px-3 py-1.5 rounded-lg disabled:opacity-50">
                <i data-lucide="refresh-cw" class="w-3.5 h-3.5" :class="promotedAdsLoading ? 'animate-spin' : ''"></i>
                <span x-text="promotedAdsLoading ? 'Loading...' : 'Refresh'"></span>
              </button>
            </div>
          </div>

          <div class="pt-3 border-t pae-border grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
            <div>
              <label for="promoted-filter-search" class="${flbl}">Search</label>
              <input id="promoted-filter-search" type="search" x-model="promotedAdsFilter.q" @input.debounce.250ms="onPromotedFilterChange()" placeholder="Ad title, advertiser, domain, keyword..." class="${finp}">
            </div>
            <div>
              <label for="promoted-filter-domain" class="${flbl}">Advertiser Domain</label>
              <select id="promoted-filter-domain" x-model="promotedAdsFilter.domain" @change="onPromotedFilterChange()" class="${finp} font-mono cursor-pointer">
                <option value="all">All Domains</option>
                <template x-for="dom in getPromotedDomainOptions()" :key="dom"><option :value="dom" x-text="dom"></option></template>
              </select>
            </div>
            <div>
              <label for="promoted-filter-keyword" class="${flbl}">Matched Keyword</label>
              <select id="promoted-filter-keyword" x-model="promotedAdsFilter.keyword" @change="onPromotedFilterChange()" class="${finp} cursor-pointer">
                <option value="all">All Keywords</option>
                <template x-for="kw in getPromotedKeywordOptions()" :key="kw"><option :value="String(kw || '').toLowerCase()" x-text="decodeText(kw)"></option></template>
              </select>
            </div>
            <div>
              <label for="promoted-filter-sort" class="${flbl}">Sort</label>
              <select id="promoted-filter-sort" x-model="promotedAdsFilter.sort" @change="onPromotedFilterChange()" class="${finp} font-mono cursor-pointer">
                <option value="seen_desc">Most Seen Days</option>
                <option value="slot_asc">Best SERP Slot</option>
                <option value="recent_desc">Most Recently Seen</option>
              </select>
            </div>
          </div>
        </section>

        <!-- Promoted Ads Table -->
        <section class="pae-card overflow-hidden">
          <div class="overflow-x-auto">
            <table class="w-full text-left text-xs pae-num">
              <thead class="bg-slate-50 dark:bg-slate-950 border-b pae-border">
                <tr>
                  ${renderStudioTh({ label: 'Creative &amp; Ad', className: 'p-3' })}
                  ${renderStudioTh({ label: 'Matched Keyword', className: 'p-3' })}
                  ${renderStudioTh({ label: 'Advertiser &amp; Domain', className: 'p-3' })}
                  ${renderStudioTh({ label: 'SERP Slots', className: 'p-3' })}
                  ${renderStudioTh({ label: 'Dossier Telemetry', align: 'right', className: 'p-3' })}
                  ${renderStudioTh({ label: 'Days Seen', align: 'right', className: 'p-3' })}
                  ${renderStudioTh({ label: 'First / Last Seen', align: 'right', className: 'p-3' })}
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-200 dark:divide-slate-800 text-slate-700 dark:text-slate-300">
                <template x-for="ad in getFilteredPromotedAds()" :key="ad.keyword_id + ':' + ad.ad_identity_key">
                  <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors">
                    <td class="p-3 font-sans">
                      <div class="flex items-center gap-3">
                        <a :href="getPromotedHref(ad)" :target="isPromotedDossier(ad) ? null : '_blank'" :rel="isPromotedDossier(ad) ? null : 'noopener noreferrer'" :aria-label="decodeText(ad.title || ad.advertiser_name || 'Sponsored creative')" class="w-10 h-14 rounded-lg overflow-hidden bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 shrink-0 block">
                          <template x-if="safeImg(ad.image_url)">
                            <img :src="safeImg(ad.image_url)" alt="" class="w-full h-full object-cover" loading="lazy" onerror="if(window.handlePinImgError){window.handlePinImgError(this)}else{this.onerror=null}">
                          </template>
                        </a>
                        <div class="min-w-0 max-w-xs space-y-1">
                          <template x-if="isPromotedDossier(ad)">
                            <a :href="getPromotedHref(ad)" class="font-semibold pae-text hover:underline truncate block" x-text="decodeText(ad.title || ad.advertiser_name || ('Sponsored Ad #' + ad.pin_id))"></a>
                          </template>
                          <template x-if="!isPromotedDossier(ad)">
                            <div class="font-semibold pae-text truncate" x-text="decodeText(ad.title || ad.advertiser_name || ('Sponsored Ad ' + ad.ad_identity_key))"></div>
                          </template>
                          <div class="flex items-center gap-1.5 flex-wrap pae-num text-[10px] pae-muted">
                            <span x-text="ad.pin_id ? ('#' + ad.pin_id) : (ad.image_signature ? ('sig:' + ad.image_signature.slice(0, 8)) : ad.ad_identity_key)"></span>
                            <span class="pae-badge py-0.25 text-[10px]" x-text="ad.ad_match_reason || 'Promoted Ad'"></span>
                            <template x-if="isPromotedDossier(ad)">
                              <a :href="getPromotedHref(ad)" class="px-1.5 py-0.25 rounded bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold hover:opacity-80 inline-flex items-center gap-0.5">
                                <span>Dossier</span><i data-lucide="arrow-up-right" class="w-2.5 h-2.5" aria-hidden="true"></i>
                              </a>
                            </template>
                            <template x-if="!isPromotedDossier(ad) && getPromotedHref(ad) !== '#'">
                              <a :href="getPromotedHref(ad)" target="_blank" rel="noopener noreferrer" class="text-sky-700 dark:text-sky-400 hover:underline inline-flex items-center gap-0.5">
                                <span>External</span><i data-lucide="external-link" class="w-2.5 h-2.5" aria-hidden="true"></i>
                              </a>
                            </template>
                          </div>
                        </div>
                      </div>
                    </td>
                    <td class="p-3 font-sans">
                      <a :href="keywordHref(ad.keyword)" class="pae-badge px-2 text-[11px] font-medium hover:underline max-w-[180px] truncate" x-text="decodeText(ad.keyword || ('Keyword #' + ad.keyword_id))"></a>
                    </td>
                    <td class="p-3 font-sans">
                      <div class="flex flex-col gap-0.5 max-w-[190px]">
                        <span class="font-medium pae-text truncate" x-text="decodeText(ad.advertiser_name || (ad.promoter_username ? '@' + ad.promoter_username : 'Unknown Advertiser'))"></span>
                        <div class="flex items-center gap-1.5 font-mono text-[11px] pae-muted truncate">
                          <a x-show="ad.clean_domain || ad.domain" :href="domainHref(ad)" class="truncate hover:underline" x-text="ad.clean_domain || ad.domain || '—'"></a>
                          <span x-show="!(ad.clean_domain || ad.domain)">&mdash;</span>
                          <template x-if="ad.destination_url && safeUrl(ad.destination_url) !== '#'">
                            <a :href="safeUrl(ad.destination_url)" target="_blank" rel="noopener noreferrer" aria-label="Open advertiser destination URL" class="text-sky-700 dark:text-sky-400 hover:underline shrink-0 inline-flex items-center"><i data-lucide="external-link" class="w-3 h-3" aria-hidden="true"></i></a>
                          </template>
                        </div>
                      </div>
                    </td>
                    <td class="p-3">
                      <div class="flex items-center gap-1 flex-wrap">
                        <span class="px-1.5 py-0.5 rounded text-[10px] font-semibold border" :class="ad.is_active_latest ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-400 dark:border-emerald-800' : 'bg-slate-100 text-slate-600 border-slate-200 dark:bg-slate-800 dark:text-slate-400 dark:border-slate-700'" x-text="ad.is_active_latest ? 'Active' : 'Past'"></span>
                        <template x-if="ad.last_auth_slot != null"><span class="pae-badge text-[10px]" x-text="'Auth #' + ad.last_auth_slot"></span></template>
                        <template x-if="ad.last_guest_slot != null"><span class="px-1.5 py-0.5 rounded bg-sky-50 dark:bg-sky-950/60 border border-sky-200 dark:border-sky-800 text-[10px] text-sky-700 dark:text-sky-400" x-text="'Guest #' + ad.last_guest_slot"></span></template>
                      </div>
                    </td>
                    <td class="p-3 text-right whitespace-nowrap">
                      <template x-if="isPromotedDossier(ad)">
                        <div class="flex flex-col items-end gap-0.5">
                          <span class="inline-flex px-1.5 py-0.25 rounded text-[10px] font-semibold" :class="campTaxVelCls(ad.daily_save_velocity)" x-text="formatVelocityPill(ad.daily_save_velocity)"></span>
                          <div class="text-[10px] pae-muted">
                            <span class="pae-text font-semibold" x-text="(ad.save_count == null ? '—' : formatNumber(ad.save_count)) + 's'"></span>
                            <span>&middot;</span>
                            <span x-text="(ad.repin_count == null ? '—' : formatNumber(ad.repin_count)) + 'r'"></span>
                          </div>
                        </div>
                      </template>
                      <template x-if="!isPromotedDossier(ad)"><span class="text-[11px] text-slate-400 dark:text-slate-500">&mdash;</span></template>
                    </td>
                    <td class="p-3 text-right font-semibold pae-text" x-text="formatNumber(ad.ad_seen_count || 1) + 'd'"></td>
                    <td class="p-3 text-right text-[11px] pae-muted"><span x-text="formatPromotedDate(ad.first_seen_at) + ' / ' + formatPromotedDate(ad.last_seen_at)"></span></td>
                  </tr>
                </template>
                <tr x-show="promotedAdsLoading">
                  <td colspan="7" class="p-10 text-center pae-muted font-sans"><div class="flex items-center justify-center gap-2"><i data-lucide="loader-2" class="w-4 h-4 animate-spin pae-muted"></i><span>Loading promoted ads...</span></div></td>
                </tr>
                <tr x-show="!promotedAdsLoading && getFilteredPromotedAds().length === 0">
                  <td colspan="7" class="p-10 text-center pae-muted font-sans">
                    <div class="space-y-2">
                      <p class="font-medium text-slate-700 dark:text-slate-300" x-text="promotedAds.length ? 'No promoted ads match the current filters' : 'No promoted ads captured for this campaign yet'"></p>
                      <button type="button" x-show="promotedAds.length > 0 || promotedAdsFilter.activeOnly" @click="resetPromotedFilters()" class="pae-btn px-3 py-1 rounded-lg">Reset Filters</button>
                    </div>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <div class="flex items-center justify-between p-3 border-t pae-border bg-slate-50 dark:bg-slate-950 text-xs pae-num" x-show="(promotedAdsPagination?.total_items || getFilteredPromotedAds().length) > 0">
            <div class="flex items-center gap-2.5">
              <span class="pae-muted hidden sm:inline" x-text="'Showing ' + ((promotedAdsPagination?.total_items || getFilteredPromotedAds().length) ? ((promotedAdsPage - 1) * promotedAdsPageSize + 1) : 0) + '–' + Math.min(promotedAdsPage * promotedAdsPageSize, promotedAdsPagination?.total_items || getFilteredPromotedAds().length) + ' of ' + formatNumber(promotedAdsPagination?.total_items || getFilteredPromotedAds().length)"></span>
              <select x-model.number="promotedAdsPageSize" @change="setPromotedPageSize(promotedAdsPageSize)" aria-label="Promoted ads per page" class="pae-input py-0.5 px-1.5 rounded text-[11px] cursor-pointer">
                <option :value="10">10 / page</option><option :value="25">25 / page</option><option :value="50">50 / page</option>
              </select>
            </div>
            <div class="flex items-center gap-1.5 ml-auto sm:ml-0">
              <button type="button" :disabled="promotedAdsPage <= 1 || promotedAdsLoading" @click="goToPromotedPage(promotedAdsPage - 1)" class="pae-btn px-2.5 py-1 rounded-lg disabled:opacity-40">Prev</button>
              <span class="pae-muted px-1" x-text="promotedAdsPage + ' / ' + promotedAdsTotalPages()"></span>
              <button type="button" :disabled="promotedAdsPage >= promotedAdsTotalPages() || promotedAdsLoading" @click="goToPromotedPage(promotedAdsPage + 1)" class="pae-btn px-2.5 py-1 rounded-lg disabled:opacity-40">Next</button>
            </div>
          </div>
        </section>

      </div>`;
}

function getFoldersHubViewHtml() {
  const cardIconLink = 'pae-icon-btn w-7 h-7 rounded-lg border-transparent bg-transparent';
  return `    <!-- VIEW B: HUB VIEW (/campaigns) -->
    <div x-show="!activeFolderId" class="flex flex-col gap-6" x-cloak>

      <!-- Hub Header & Filter Bar -->
      <div class="pae-card p-5 flex items-center justify-between flex-wrap gap-4">
        <div>
          <div class="flex items-center gap-2.5">
            <h1 class="text-base font-bold pae-text tracking-tight">Campaign Directory</h1>
            <span class="pae-badge pae-num px-2 text-[11px]" x-text="foldersList.length + ' campaigns'"></span>
          </div>
          <p class="text-xs pae-muted mt-1">Organize tracked keywords into niche topic clusters, review newborn discoveries, and inspect cross-SERP pin overlap.</p>
        </div>

        <div class="flex items-center gap-3 flex-wrap">
          <div class="relative w-64 sm:w-72">
            <input type="search" x-model="folderHubSearch" placeholder="Filter campaigns or keywords..." aria-label="Filter campaigns" class="pae-input w-full pl-8 pr-3 py-2 bg-slate-50 dark:bg-slate-950" />
            <span class="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400"><i data-lucide="search" class="w-3.5 h-3.5" aria-hidden="true"></i></span>
          </div>
          <button type="button" @click="openNewFolderModal = true" class="pae-btn-pri px-3.5 py-2">
            <i data-lucide="plus" class="w-3.5 h-3.5" aria-hidden="true"></i>
            <span>Create Campaign</span>
          </button>
        </div>
      </div>

      <!-- Summary KPI Strip -->
      <div class="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div class="pae-card rounded-xl p-4 flex flex-col gap-1">
          <span class="text-[11px] pae-num uppercase tracking-wider pae-muted">Total Campaigns</span>
          <span class="text-2xl font-bold pae-num pae-text" x-text="foldersList.length">0</span>
        </div>
        <div class="pae-card rounded-xl p-4 flex flex-col gap-1">
          <span class="text-[11px] pae-num uppercase tracking-wider pae-muted">Tracked Keywords</span>
          <span class="text-2xl font-bold pae-num pae-text" x-text="totalKeywordsCount">0</span>
        </div>
        <div class="pae-card rounded-xl p-4 flex flex-col gap-1">
          <span class="text-[11px] pae-num uppercase tracking-wider pae-muted">Workspace Status</span>
          <span class="text-sm font-semibold pae-num pae-text pt-1">Active</span>
        </div>
      </div>

      <!-- Campaigns Grid -->
      <div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
        <template x-for="f in filteredFoldersList" :key="f.id">
          <div class="pae-card p-5 hover:border-slate-400 dark:hover:border-slate-600 transition-colors flex flex-col justify-between gap-4 group">
            <div class="flex items-center justify-between">
              <div class="w-9 h-9 rounded-xl flex items-center justify-center bg-slate-100 dark:bg-slate-800 border pae-border text-slate-700 dark:text-slate-300">
                <i data-lucide="folder" class="w-4 h-4" aria-hidden="true"></i>
              </div>
              <span class="pae-badge pae-num px-2 text-[10px]" x-text="'#' + f.id"></span>
            </div>

            <div>
              <h3 class="text-sm font-bold pae-text tracking-tight" x-text="decodeText(f.name)"></h3>
              <p class="text-xs pae-muted mt-1 line-clamp-2" x-text="decodeText(f.description || 'Campaign topic cluster')"></p>
            </div>

            <div class="flex items-center gap-1.5 flex-wrap pt-0.5">
              <template x-for="kw in (f.keywords_preview || []).slice(0, 3)" :key="kw.id || kw.keyword">
                <span class="text-[10px] pae-num px-2 py-0.5 rounded bg-slate-50 dark:bg-slate-950 text-slate-700 dark:text-slate-300 border pae-border truncate max-w-[120px]" x-text="decodeText(kw.keyword)"></span>
              </template>
              <template x-if="(f.keywords_preview || []).length > 3">
                <span class="text-[10px] pae-num pae-muted" x-text="'+' + ((f.keywords_preview || []).length - 3) + ' more'"></span>
              </template>
            </div>

            <div class="grid grid-cols-3 gap-2 py-2 px-3 pae-panel pae-num text-center">
              <div class="flex flex-col"><span class="text-[9px] uppercase tracking-wider pae-muted">Keywords</span><span class="text-sm font-bold pae-text" x-text="f.keyword_count || 0">0</span></div>
              <div class="flex flex-col border-x pae-border"><span class="text-[9px] uppercase tracking-wider pae-muted">Creators</span><span class="text-sm font-bold pae-text" x-text="f.creator_count || 0">0</span></div>
              <div class="flex flex-col"><span class="text-[9px] uppercase tracking-wider pae-muted">Domains</span><span class="text-sm font-bold pae-text" x-text="(f.domain_count || 0) + (f.pinned_domain_count ? ' (' + f.pinned_domain_count + ')' : '')">0</span></div>
            </div>

            <div class="pt-3 border-t pae-border flex items-center justify-between">
              <a :href="'/campaigns/' + f.id" class="pae-btn-pri px-3 py-1.5 rounded-lg gap-1">
                <span>Open Workspace</span>
                <i data-lucide="arrow-right" class="w-3 h-3" aria-hidden="true"></i>
              </a>
              <div class="flex items-center gap-1">
                <a :href="'/campaigns/' + f.id + '/keywords'" aria-label="Open Campaign Keywords" class="${cardIconLink}" title="Keywords"><i data-lucide="search" class="w-3.5 h-3.5" aria-hidden="true"></i></a>
                <a :href="'/campaigns/' + f.id + '/creators'" aria-label="Open Campaign Creators" class="${cardIconLink}" title="Creators"><i data-lucide="users" class="w-3.5 h-3.5" aria-hidden="true"></i></a>
                <a :href="'/campaigns/' + f.id + '/domains'" aria-label="Open Campaign Domains" class="${cardIconLink}" title="Domains"><i data-lucide="globe" class="w-3.5 h-3.5" aria-hidden="true"></i></a>
                <button type="button" @click="confirmDeleteFolder(f.id)" aria-label="Delete campaign" class="${cardIconLink}" title="Delete Campaign"><i data-lucide="trash-2" class="w-3.5 h-3.5" aria-hidden="true"></i></button>
              </div>
            </div>
          </div>
        </template>
      </div>

      <!-- Empty State -->
      <div x-show="!foldersList.length && !foldersLoading" class="pae-card" x-cloak>
        ${renderEmptyState({
          icon: 'folder',
          title: 'No Campaigns Yet',
          subtitle: 'Group tracked keywords into campaign clusters to uncover cross-SERP pins, shared visual tags, and newborn discoveries.',
          actionHtml: '<button type="button" @click="openNewFolderModal = true" class="pae-btn-pri px-4 py-2">Create First Campaign</button>'
        })}
      </div>

      <!-- Filtered Empty State -->
      <div x-show="foldersList.length > 0 && !filteredFoldersList.length && !foldersLoading" class="pae-card p-10 text-center flex flex-col items-center justify-center gap-3" x-cloak>
        <h3 class="text-sm font-bold pae-text">No campaigns match "<span x-text="folderHubSearch"></span>"</h3>
        <button type="button" @click="folderHubSearch = ''" class="pae-btn px-3.5 py-1.5 rounded-lg font-semibold">Clear Filter</button>
      </div>

    </div>`;
}
