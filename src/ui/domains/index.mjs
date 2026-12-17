/**
 * Dedicated Domain Intelligence Studio Page Shell (`src/ui/domains/index.mjs`)
 * Consolidates page chrome, studio secondary tabs (Creators & Visual DNA),
 * and the Campaign Picker modal for unscoped `+ Track Creator`.
 */

import { renderAppSidebar } from '../app-sidebar.mjs';
import { renderCampaignWorkspaceHeader } from '../campaign-workspace-header.mjs';
import { getDomainsLeaderboardViewHtml } from './domains-leaderboard-view.mjs';
import { getDomainsStudioHeaderHtml } from './domains-studio-header.mjs';
import { getDomainsStudioHubArticlesHtml } from './domains-studio-hub-articles.mjs';
import { getDomainsStudioHubPinsKeywordsHtml } from './domains-studio-hub-pins-keywords.mjs';
import { renderCreatorVisualFeedModal } from '../shared/creator-visual-feed-modal.mjs';
import { renderClientJsScriptTag, renderPageBootstrapScript } from '../client-assets.mjs';
import { renderSharedDocumentHead, compactHtmlFragment } from '../shared-head.mjs';
import { renderStudioMainOpen, renderStudioSectionHeader } from '../shared/ssr-primitives.mjs';

export function getDomainsPageHtml(initialDomain = '', folderId = '') {
  const rawDomain = String(initialDomain || '').trim();
  const rawLower = rawDomain.toLowerCase();
  const isOrganicVault = rawLower === 'uploaded by user' || rawLower === 'uploaded-by-user' || rawLower === 'organic';
  const normalizedHost = rawLower
    .replace(/^https?:\/\//, '')
    .split(/[/?#]/)[0]
    .replace(/:\d+$/, '')
    .replace(/\.+$/, '')
    .replace(/^www\./, '');
  const safeInitialDomain = isOrganicVault
    ? 'uploaded by user'
    : normalizedHost.replace(/[^a-z0-9.-]/g, '');
  const hasInitialDomain = Boolean(safeInitialDomain);
  const safeFolderId = String(folderId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
  const navBtn = 'pae-btn px-3 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-950';
  const hdrActions = `
          <a href="/watchlist" class="${navBtn}"><i data-lucide="eye" class="w-3.5 h-3.5 pae-muted" aria-hidden="true"></i><span>Watchlist</span></a>
          <a href="/discover" class="${navBtn}"><i data-lucide="compass" class="w-3.5 h-3.5 pae-muted" aria-hidden="true"></i><span>Discovery</span></a>
          <a href="/campaigns" class="${navBtn}"><i data-lucide="folder-kanban" class="w-3.5 h-3.5 pae-muted" aria-hidden="true"></i><span>Campaigns</span></a>
          <button type="button" @click="downloadDomainsCsv()" :disabled="exportingCsv || loading" class="${navBtn} disabled:opacity-50" title="Export up to 10,000 matching domains to CSV">
            <i data-lucide="download" class="w-3.5 h-3.5 pae-muted" aria-hidden="true"></i>
            <span x-text="exportingCsv ? 'Exporting...' : 'Export CSV'">Export CSV</span>
          </button>
          <button type="button" @click="refreshDomains()" :disabled="refreshingRollup || loading" class="pae-btn-pri px-3.5 py-1.5 rounded-lg disabled:opacity-50">
            <i data-lucide="refresh-cw" class="w-3.5 h-3.5" :class="(refreshingRollup || loading) ? 'animate-spin' : ''" aria-hidden="true"></i>
            <span x-text="refreshingRollup ? 'Refreshing...' : 'Refresh'">Refresh</span>
          </button>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
${renderSharedDocumentHead({
  title: 'Domains — Pin Arbitrage Engine',
  referrerPolicy: 'same-origin'
})}
</head>
<body x-cloak
      class="bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 min-h-screen antialiased flex flex-col font-sans transition-colors duration-150"
      x-data="domainsApp('${safeInitialDomain}'${safeFolderId ? `, '${safeFolderId}'` : ''})"
      @keydown.escape.window="if (pinDomainPickerOpen) closePinDomainPicker(); else if (trackCreatorPickerOpen) closeTrackCreatorPicker(); else if (isVisualFeedModalOpen) closeVisualFeedModal(); else if (isDossierOpen) closeDossier();">

  ${renderAppSidebar({ activeNav: safeFolderId ? 'campaigns' : 'domains', refreshHandler: 'refreshDomains()' })}

  <!-- Main Container (Offset for Unified Desktop Sidebar) -->
  ${renderStudioMainOpen()}

    ${safeFolderId ? compactHtmlFragment(renderCampaignWorkspaceHeader({ activeRoom: 'domains', folderId: safeFolderId })) : ''}

    <template x-if="!scopedFolderId && !isDossierOpen">
      ${renderStudioSectionHeader({
        icon: 'globe',
        title: 'Domain Intelligence',
        subtitle: 'SERP market share, WHOIS age, ad monetization, and pin-to-URL multipliers',
        actionsHtml: hdrActions
      })}
    </template>

    ${compactHtmlFragment(getDomainsLeaderboardViewHtml({ hasInitialDomain }))}

    ${compactHtmlFragment(getDomainsStudioViewHtml({ hasInitialDomain }))}

  </main>

  ${compactHtmlFragment(renderDomainsTrackCreatorModal())}

  ${compactHtmlFragment(renderDomainsPinCampaignModal())}

  ${compactHtmlFragment(renderCreatorVisualFeedModal())}

${renderPageBootstrapScript({ initialDomain: safeInitialDomain, folderId: safeFolderId })}
${renderClientJsScriptTag('domains')}
</body>
</html>`;
}

function getDomainsStudioViewHtml({ hasInitialDomain = false } = {}) {
  return `    <!-- DEDICATED FULL-PAGE DOMAIN INTELLIGENCE STUDIO VIEW -->
    <div x-show="isDossierOpen" x-cloak class="flex flex-col gap-3 w-full" ${hasInitialDomain ? 'style="display:flex;"' : ''}>

${getDomainsStudioHeaderHtml()}

      <!-- Studio Content Body -->
      <div class="flex flex-col gap-3">
        <template x-if="dossierLoading">
          <div class="py-20 text-center pae-muted pae-num flex flex-col items-center justify-center gap-3">
            <i data-lucide="loader-2" class="w-7 h-7 animate-spin text-slate-600 dark:text-slate-300" aria-hidden="true"></i>
            <span class="text-sm">Loading domain dossier...</span>
          </div>
        </template>

        <template x-if="!dossierLoading && !dossierData">
          <div class="py-16 text-center flex flex-col items-center justify-center gap-4 pae-card p-8">
            <div class="w-12 h-12 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 flex items-center justify-center">
              <i data-lucide="alert-triangle" class="w-6 h-6" aria-hidden="true"></i>
            </div>
            <div class="flex flex-col gap-1 max-w-md">
              <span class="text-base font-bold pae-text">Dossier Unavailable</span>
              <span class="text-xs pae-muted">Could not load dossier details for <span class="pae-num font-bold text-slate-800 dark:text-slate-200" x-text="dossierDomain"></span>. Try again in a moment.</span>
            </div>
            <button type="button" @click="openDossier(dossierDomain, false, true)" class="pae-btn-pri px-5 py-2.5 pae-num gap-2">
              <i data-lucide="refresh-cw" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i>
              <span>Retry Loading Dossier</span>
            </button>
          </div>
        </template>

        <template x-if="!dossierLoading && dossierData">
          <div class="flex flex-col gap-3">
            <!-- TAB 1: SERP & CONTENT HUB -->
            <div x-show="dossierTab === 'hub'" class="space-y-2.5">
${getDomainsStudioHubArticlesHtml()}
${getDomainsStudioHubPinsKeywordsHtml()}
            </div>
${getDomainsStudioSecondaryTabsHtml()}
          </div>
        </template>
      </div>
    </div>`;
}

function getDomainsStudioSecondaryTabsHtml() {
  const actBtn = 'pae-btn px-3 py-1.5 font-semibold';
  return `            <!-- TAB 2: ASSOCIATED CREATORS -->
            <div x-show="dossierTab === 'accounts'" class="space-y-3">
              <template x-for="acc in filteredDossierAccounts()" :key="acc.username">
                <div class="pae-card p-4 flex flex-col gap-3">
                  <div class="flex items-center justify-between gap-3 flex-wrap">
                    <div class="flex items-center gap-3.5 min-w-0">
                      <div class="w-10 h-10 rounded-xl flex items-center justify-center font-bold pae-num text-sm shrink-0 border"
                           :class="isDossierAccountVerifiedOwner(acc) ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-400 dark:border-emerald-900' : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700'">
                        <span x-show="isDossierAccountVerifiedOwner(acc)" class="inline-flex"><i data-lucide="crown" class="w-4 h-4" aria-hidden="true"></i></span>
                        <span x-show="!isDossierAccountVerifiedOwner(acc)">@</span>
                      </div>
                      <div class="flex flex-col min-w-0">
                        <div class="flex items-center gap-2 flex-wrap">
                          <a :href="getCreatorNavHref(acc.username, acc, 'account')" :target="isCreatorExternalNav(acc.username, acc, 'account') ? '_blank' : null" :rel="isCreatorExternalNav(acc.username, acc, 'account') ? 'noopener noreferrer' : null" class="text-sm font-bold pae-num pae-text hover:underline truncate" x-text="'@' + acc.username"></a>
                          <span class="inline-flex items-center gap-1 text-[10px] pae-num px-2 py-0.5 rounded-full font-semibold border" :class="isDossierAccountVerifiedOwner(acc) ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-400 dark:border-emerald-900' : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700'">
                            <span x-text="getDossierAccountRoleLabel(acc)"></span>
                          </span>
                          <template x-if="isCreatorPersonal(acc.username, acc, 'account')">
                            <span class="pae-badge rounded-full px-2 text-[10px] font-sans">Personal Account</span>
                          </template>
                        </div>
                        <div class="flex items-center gap-2 text-xs pae-muted pae-num mt-1 flex-wrap">
                          <span x-text="formatNumber(acc.pins_count || 0) + ' pins linked'"></span>
                          <span aria-hidden="true">&middot;</span>
                          <span class="text-slate-800 dark:text-slate-200 font-semibold" x-text="formatNumber(acc.top10_count || 0) + ' top-10 slots'"></span>
                          <span aria-hidden="true">&middot;</span>
                          <span class="font-semibold" :class="(normalizeVelocityVal(acc.daily_velocity) != null && normalizeVelocityVal(acc.daily_velocity) > 0) ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400'" x-text="formatVelocity(normalizeVelocityVal(acc.daily_velocity))"></span>
                          <span aria-hidden="true">&middot;</span>
                          <span x-text="'7d: ' + formatSignedDelta(acc.gains_7d)"></span>
                          <template x-if="acc.monthly_reach || acc.total_audience">
                            <span>&middot; Total audience: <span class="font-semibold text-slate-700 dark:text-slate-200" x-text="formatNumber(acc.monthly_reach || acc.total_audience)"></span></span>
                          </template>
                          <template x-if="acc.profile_views || acc.impressions">
                            <span>&middot; Impressions: <span class="font-semibold text-slate-700 dark:text-slate-200" x-text="formatNumber(acc.profile_views || acc.impressions)"></span></span>
                          </template>
                        </div>
                      </div>
                    </div>

                    <div class="flex items-center gap-2.5 shrink-0 flex-wrap">
                      <div class="text-right pae-num text-xs mr-1">
                        <div class="font-bold pae-text text-sm" x-text="formatNumber(acc.total_saves)"></div>
                        <div class="text-[10px] pae-muted">total saves</div>
                      </div>
                      <template x-if="!isCreatorPersonal(acc.username, acc, 'account')">
                        <button type="button" @click="toggleWatchlistCreator(acc.username)" :disabled="Boolean(watchlistBusy['creator:' + normalizeWatchCreator(acc.username)])" :aria-pressed="isCreatorWatchlisted(acc.username)"
                                class="px-3 py-1.5 rounded-xl text-xs font-semibold transition inline-flex items-center gap-1.5 pae-num cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                                :class="isCreatorWatchlisted(acc.username) ? 'bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white' : 'bg-white dark:bg-slate-950 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-800 dark:text-slate-200 border border-slate-300 dark:border-slate-700'">
                          <span x-show="isCreatorWatchlisted(acc.username)" class="inline-flex items-center"><i data-lucide="check" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i></span>
                          <span x-show="!isCreatorWatchlisted(acc.username)" class="inline-flex items-center"><i data-lucide="plus" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i></span>
                          <span x-text="isCreatorWatchlisted(acc.username) ? 'Watchlisted' : 'Watchlist'"></span>
                        </button>
                      </template>
                      <template x-if="canTrackCreatorInline(acc.username, acc, 'account')">
                        <button type="button" @click="handleTrackCreatorClick(acc.username, { domain: dossierDomain })" :disabled="Boolean(trackCreatorBusy[cleanHandle(acc.username).toLowerCase()])" class="pae-btn-pri px-3 py-1.5 gap-1 disabled:opacity-50">
                          <span x-text="trackCreatorBusy[cleanHandle(acc.username).toLowerCase()] ? 'Tracking...' : '+ Track Creator'">+ Track Creator</span>
                        </button>
                      </template>
                      <template x-if="!isCreatorPersonal(acc.username, acc, 'account')">
                        <button type="button" @click="openCreatorVisualFeed(acc.username, { domain: dossierDomain })" :aria-label="'Quick Peek 50 pins for @' + acc.username" class="${actBtn} bg-slate-50 dark:bg-slate-800 gap-1 focus-visible:ring-2"><span>Quick Peek 50</span></button>
                      </template>
                      <template x-if="!isCreatorExternalNav(acc.username, acc, 'account')">
                        <a :href="getCreatorHref(acc.username)" class="${actBtn} bg-slate-100 dark:bg-slate-800 pae-num gap-1"><span>Profile</span><i data-lucide="arrow-up-right" class="w-3 h-3" aria-hidden="true"></i></a>
                      </template>
                      <template x-if="isCreatorExternalNav(acc.username, acc, 'account')">
                        <a :href="getCreatorNavHref(acc.username, acc, 'account')" target="_blank" rel="noopener noreferrer" class="${actBtn} bg-slate-100 dark:bg-slate-800 pae-num gap-1"><span>Pinterest</span><i data-lucide="arrow-up-right" class="w-3 h-3" aria-hidden="true"></i></a>
                      </template>
                    </div>
                  </div>

                  <template x-if="Array.isArray(acc.sister_domains) && acc.sister_domains.length > 0">
                    <div class="pt-2.5 border-t border-slate-100 dark:border-slate-800 flex items-center gap-1.5 flex-wrap text-xs pae-num">
                      <span class="inline-flex items-center gap-1 text-slate-700 dark:text-slate-300 font-semibold"><i data-lucide="git-fork" class="w-3.5 h-3.5 shrink-0 text-slate-500" aria-hidden="true"></i><span>Sister Domains:</span></span>
                      <template x-for="sd in acc.sister_domains" :key="sd.domain">
                        <a :href="getDomainDossierHref(sd.domain)" @click.stop="onOpenDossierLinkClick($event, sd.domain)" class="pae-badge px-2 text-xs font-normal hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500" x-text="sd.domain + ' (' + sd.pins_count + ' pins)'"></a>
                      </template>
                    </div>
                  </template>
                </div>
              </template>
              <template x-if="filteredDossierAccounts().length === 0">
                <div class="py-12 text-center pae-muted pae-num text-xs pae-card">No associated creators matched your search or filters.</div>
              </template>
            </div>

            <!-- TAB 3: VISUAL DNA -->
            <div x-show="dossierTab === 'visual_dna'" class="space-y-4 font-sans">
              <div class="pae-card p-4 sm:p-5 flex flex-col gap-4">
                <div class="flex items-center gap-2.5">
                  <div class="w-8 h-8 rounded-lg bg-slate-100 dark:bg-slate-800 border pae-border flex items-center justify-center text-slate-600 dark:text-slate-300 shrink-0"><i data-lucide="dna" class="w-4 h-4" aria-hidden="true"></i></div>
                  <div>
                    <h3 class="text-sm font-bold pae-text">Visual DNA</h3>
                    <p class="text-[11px] pae-muted">Visual object annotations, dominant color palette, aspect ratios, and recurring title terms</p>
                  </div>
                </div>

                <div class="pt-3 border-t border-slate-100 dark:border-slate-800">
                  <div class="flex items-center justify-between mb-2">
                    <span class="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider pae-num text-slate-700 dark:text-slate-300"><i data-lucide="tag" class="w-3.5 h-3.5 shrink-0 text-slate-500" aria-hidden="true"></i><span>Top Visual Annotations</span></span>
                    <span class="text-[10px] pae-muted pae-num">Detected visual concepts</span>
                  </div>
                  <div class="flex items-center gap-2 flex-wrap">
                    <template x-for="t in (dossierData?.visual_dna?.visual_tags_cloud || [])" :key="typeof t.tag === 'object' && t.tag !== null ? (t.tag.name || t.tag.tag || '') : t.tag">
                      <span class="pae-badge px-2.5 py-1 rounded-lg text-xs pae-num font-medium gap-1.5">
                        <span x-text="typeof t.tag === 'object' && t.tag !== null ? (t.tag.name || t.tag.tag || '') : t.tag"></span>
                        <span class="px-1.5 py-0.2 rounded-full bg-slate-200 dark:bg-slate-700 text-[9px] font-bold" x-text="t.count + 'x'"></span>
                      </span>
                    </template>
                    <template x-if="!dossierData?.visual_dna?.visual_tags_cloud?.length">
                      <span class="text-xs pae-muted italic">No visual annotations indexed yet for this domain.</span>
                    </template>
                  </div>
                </div>

                <div class="pt-3 border-t border-slate-100 dark:border-slate-800">
                  <div class="flex items-center justify-between mb-2">
                    <span class="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider pae-num text-slate-700 dark:text-slate-300"><i data-lucide="palette" class="w-3.5 h-3.5 shrink-0 text-slate-500" aria-hidden="true"></i><span>Dominant Color Palette</span></span>
                    <span class="text-[10px] pae-muted pae-num">HEX distribution across pins</span>
                  </div>
                  <div class="grid grid-cols-2 sm:grid-cols-4 gap-2.5 pae-num text-xs">
                    <template x-for="col in (dossierData?.visual_dna?.dominant_colors_palette || [])" :key="col.color">
                      <div class="p-2.5 pae-panel flex items-center gap-3">
                        <span class="w-7 h-7 rounded-lg border border-slate-300 dark:border-slate-700 shrink-0" :style="'background-color: ' + safeColor(col.color, '#64748b')"></span>
                        <div class="flex flex-col min-w-0">
                          <span class="font-bold pae-text uppercase truncate" x-text="col.color"></span>
                          <span class="text-[10px] pae-muted" x-text="col.count + ' pins (' + col.percentage + '%)'"></span>
                        </div>
                      </div>
                    </template>
                  </div>
                </div>

                <template x-if="dossierData?.visual_dna?.aspect_ratios && Object.keys(dossierData.visual_dna.aspect_ratios).length > 0">
                  <div class="pt-3 border-t border-slate-100 dark:border-slate-800">
                    <div class="flex items-center justify-between mb-2">
                      <span class="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider pae-num text-slate-700 dark:text-slate-300"><i data-lucide="ratio" class="w-3.5 h-3.5 shrink-0 text-slate-500" aria-hidden="true"></i><span>Creative Aspect Ratios</span></span>
                      <span class="text-[10px] pae-muted pae-num">Canvas proportions across ranked pins</span>
                    </div>
                    <div class="flex items-center gap-2 flex-wrap pae-num text-xs">
                      <template x-for="entry in Object.entries(dossierData.visual_dna.aspect_ratios)" :key="entry[0]">
                        <span class="px-2.5 py-1 pae-panel rounded-lg text-slate-800 dark:text-slate-200 font-semibold">
                          <span x-text="entry[0]"></span><span class="pae-muted ml-1" x-text="'(' + entry[1] + ' pins)'"></span>
                        </span>
                      </template>
                    </div>
                  </div>
                </template>

                <div class="pt-3 border-t border-slate-100 dark:border-slate-800">
                  <div class="flex items-center justify-between mb-2">
                    <span class="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider pae-num text-slate-700 dark:text-slate-300"><i data-lucide="pen-line" class="w-3.5 h-3.5 shrink-0 text-slate-500" aria-hidden="true"></i><span>Top Title Terms</span></span>
                    <span class="text-[10px] pae-muted pae-num">Most frequent title tokens</span>
                  </div>
                  <div class="flex items-center gap-1.5 flex-wrap">
                    <template x-for="w in (dossierData?.visual_dna?.top_title_keywords || [])" :key="w.word">
                      <span class="pae-badge px-2 text-[11px] pae-num"><span x-text="w.word"></span><span class="text-[9px] pae-muted font-normal ml-0.5" x-text="'(' + w.count + ')'"></span></span>
                    </template>
                  </div>
                </div>
              </div>
            </div>`;
}

function renderDomainsTrackCreatorModal() {
  return `  <!-- Compact Campaign Picker Modal for Unscoped + Track Creator -->
  <div x-show="trackCreatorPickerOpen" x-cloak class="pae-backdrop z-50 flex items-center justify-center p-4" @click="closeTrackCreatorPicker()">
    <div class="w-full max-w-sm pae-card shadow-2xl p-5 flex flex-col gap-4" role="dialog" aria-modal="true" aria-labelledby="domains-track-creator-title" @click.stop>
      <div class="flex items-start justify-between gap-3">
        <div class="min-w-0">
          <h3 id="domains-track-creator-title" class="text-sm font-bold pae-text tracking-tight">Track Creator in Campaign</h3>
          <p class="text-xs pae-muted mt-0.5 pae-num truncate" x-text="'@' + trackCreatorPickerHandle + (trackCreatorPickerDomain ? (' · ' + trackCreatorPickerDomain) : '')"></p>
        </div>
        <button type="button" @click="closeTrackCreatorPicker()" aria-label="Close campaign picker" class="pae-icon-btn w-7 h-7 rounded-lg border-transparent bg-transparent">
          <i data-lucide="x" class="w-4 h-4" aria-hidden="true"></i>
        </button>
      </div>
      <div class="flex flex-col gap-1.5">
        <label for="domains-track-creator-folder" class="text-[11px] font-semibold text-slate-700 dark:text-slate-300">Target Campaign</label>
        <select id="domains-track-creator-folder" x-model="trackCreatorPickerFolderId" class="pae-input w-full h-9 px-3 bg-slate-50 dark:bg-slate-950 font-medium cursor-pointer">
          <template x-for="f in getTrackCreatorFolders()" :key="'tcp-f-' + f.id">
            <option :value="String(f.id)" x-text="decodeHtmlEntities(f.name || ('Campaign #' + f.id))"></option>
          </template>
        </select>
        <p class="text-[11px] pae-muted leading-relaxed">Enrolls this business creator in the selected campaign and unlocks their workspace profile.</p>
      </div>
      <div class="flex items-center justify-end gap-2 pt-1">
        <button type="button" @click="closeTrackCreatorPicker()" :disabled="trackCreatorSubmitting" class="pae-btn px-3 py-1.5 font-semibold disabled:opacity-50">Cancel</button>
        <button type="button" @click="confirmTrackCreatorPicker()" :disabled="trackCreatorSubmitting || !trackCreatorPickerFolderId" class="pae-btn-pri px-3.5 py-1.5 disabled:opacity-50">
          <span x-text="trackCreatorSubmitting ? 'Tracking...' : '+ Track Creator'">+ Track Creator</span>
        </button>
      </div>
    </div>
  </div>`;
}

function renderDomainsPinCampaignModal() {
  return `  <!-- Compact Campaign Picker Modal for Unscoped Pin to Campaign -->
  <div x-show="pinDomainPickerOpen" x-cloak class="pae-backdrop z-50 flex items-center justify-center p-4" @click="closePinDomainPicker()">
    <div class="w-full max-w-sm pae-card shadow-2xl p-5 flex flex-col gap-4" role="dialog" aria-modal="true" aria-labelledby="domains-pin-campaign-title" @click.stop>
      <div class="flex items-start justify-between gap-3">
        <div class="min-w-0">
          <h3 id="domains-pin-campaign-title" class="text-sm font-bold pae-text tracking-tight">Pin Domain to Campaign</h3>
          <p class="text-xs pae-muted mt-0.5 pae-num truncate" x-text="pinDomainPickerDomain"></p>
        </div>
        <button type="button" @click="closePinDomainPicker()" aria-label="Close pin domain picker" class="pae-icon-btn w-7 h-7 rounded-lg border-transparent bg-transparent">
          <i data-lucide="x" class="w-4 h-4" aria-hidden="true"></i>
        </button>
      </div>
      <div class="flex flex-col gap-1.5">
        <label for="domains-pin-campaign-folder" class="text-[11px] font-semibold text-slate-700 dark:text-slate-300">Target Campaign</label>
        <select id="domains-pin-campaign-folder" x-model="pinDomainPickerFolderId" class="pae-input w-full h-9 px-3 bg-slate-50 dark:bg-slate-950 font-medium cursor-pointer">
          <template x-for="f in getTrackCreatorFolders()" :key="'pdp-f-' + f.id">
            <option :value="String(f.id)" x-text="decodeHtmlEntities(f.name || ('Campaign #' + f.id))"></option>
          </template>
        </select>
        <p class="text-[11px] pae-muted leading-relaxed">Pins this domain to the selected campaign so it stays tracked in that campaign&apos;s Domains room.</p>
      </div>
      <div class="flex items-center justify-end gap-2 pt-1">
        <button type="button" @click="closePinDomainPicker()" :disabled="pinDomainSubmitting" class="pae-btn px-3 py-1.5 font-semibold disabled:opacity-50">Cancel</button>
        <button type="button" @click="confirmPinDomainPicker()" :disabled="pinDomainSubmitting || !pinDomainPickerFolderId" class="pae-btn-pri px-3.5 py-1.5 disabled:opacity-50">
          <span x-text="pinDomainSubmitting ? 'Pinning...' : 'Pin to Campaign'">Pin to Campaign</span>
        </button>
      </div>
    </div>
  </div>`;
}
