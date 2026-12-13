/**
 * src/ui/campaign-workspace-header.mjs
 *
 * Canonical Shared Campaign Workspace Header Component (Calm Slate Monochrome)
 * Single Source of Truth (SSOT) for Campaign Workspace navigation & actions across:
 * - Overview & Crossover: /campaigns/:id
 * - Promoted Ads: /campaigns/:id/promoted-ads
 * - Keywords: /campaigns/:id/keywords
 * - Taxonomy & Intelligence: /campaigns/:id/taxonomy
 * - Creators: /campaigns/:id/creators
 * - Domains: /campaigns/:id/domains
 * - Settings: /campaigns/:id/settings
 */

import { escapeHtml, compactHtmlFragment } from './shared-head.mjs';
import { requestContextStorage } from '../http/security-and-response.mjs';

const HUNT_ENABLED_TITLE = 'Launch an immediate Newborn discovery hunt for active campaign keywords';
const HUNT_DISABLED_TITLE = 'Newborn discovery crawl is disabled for this campaign. Enable it in Campaign Settings to run a hunt.';

function resolveSsrNewbornDisabled(folder, folderIdStr) {
  if (folder && typeof folder === 'object' && typeof folder.newborn_crawl_enabled === 'boolean') {
    return folder.newborn_crawl_enabled === false;
  }
  const fid = String(folderIdStr || '').trim();
  if (!fid) return false;
  const bootFolders = requestContextStorage?.getStore?.()?.ssrBootstrap?.slices?.folders?.folders;
  if (Array.isArray(bootFolders)) {
    const matched = bootFolders.find((item) => item && String(item.id) === fid);
    if (matched && typeof matched.newborn_crawl_enabled === 'boolean') {
      return matched.newborn_crawl_enabled === false;
    }
  }
  return false;
}

const escapeAttrJs = (str) => String(str ?? '')
  .replace(/\\/g, '\\\\')
  .replace(/'/g, "\\'")
  .replace(/"/g, '\\x22')
  .replace(/</g, '\\x3c')
  .replace(/>/g, '\\x3e')
  .replace(/&/g, '\\x26')
  .replace(/\n/g, '\\n')
  .replace(/\r/g, '\\r');

const TAB_BASE = 'flex items-center gap-1.5 px-2.5 py-2.5 text-xs font-medium transition border-b-2 cursor-pointer whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400';
const TAB_INACTIVE = 'border-transparent text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 hover:border-slate-300 dark:hover:border-slate-700';
const TAB_ACTIVE = 'border-slate-900 dark:border-slate-100 text-slate-900 dark:text-slate-100 bg-white dark:bg-slate-900 font-semibold';
const ICON_ACTIVE = 'text-slate-900 dark:text-slate-100';
const ICON_INACTIVE = 'text-slate-400 dark:text-slate-500';
const BADGE_BASE = 'px-1.5 py-0.5 rounded font-mono tabular-nums text-[10px]';
const BADGE_ACTIVE = 'font-semibold bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900';
const BADGE_INACTIVE = 'font-medium bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 border border-slate-200 dark:border-slate-700';

const CAMPAIGN_TABS = [
  {
    key: 'crossover',
    subPath: '',
    spaRoom: 'crossover',
    icon: 'layers',
    label: 'Overview',
    badgeExpr: "typeof crossoverData!=='undefined'&&crossoverData?.summary?.total_unique_pins!=null?crossoverData.summary.total_unique_pins:(typeof activeFolder!=='undefined'?(activeFolder?.unique_pins_count??activeFolder?.pin_count??activeFolder?.total_unique_pins??0):0)"
  },
  {
    key: 'promoted',
    subPath: '/promoted-ads',
    spaRoom: 'promoted',
    icon: 'megaphone',
    label: 'Promoted Ads',
    badgeExpr: "typeof promotedAdsTotal!=='undefined'&&promotedAdsTotal!=null?promotedAdsTotal:(typeof activeFolder!=='undefined'&&activeFolder?.promoted_ads_count!=null?activeFolder.promoted_ads_count:0)"
  },
  {
    key: 'keywords',
    subPath: '/keywords',
    spaRoom: null,
    icon: 'search',
    label: 'Keywords',
    badgeExpr: "typeof activeFolder!=='undefined'&&activeFolder?.keyword_count!=null?activeFolder.keyword_count:0"
  },
  {
    key: 'taxonomy',
    subPath: '/taxonomy',
    spaRoom: 'taxonomy',
    icon: 'network',
    label: 'Taxonomy',
    badgeShowExpr: "(typeof campTaxTotalUniqueSlugs!=='undefined'&&campTaxTotalUniqueSlugs>0)||(typeof activeFolder!=='undefined'&&activeFolder?.taxonomy_terms_count>0)",
    badgeExpr: "(typeof campTaxTotalUniqueSlugs!=='undefined'&&campTaxTotalUniqueSlugs>0)?campTaxTotalUniqueSlugs:(typeof activeFolder!=='undefined'&&activeFolder?.taxonomy_terms_count!=null?activeFolder.taxonomy_terms_count:0)"
  },
  {
    key: 'creators',
    subPath: '/creators',
    spaRoom: null,
    icon: 'users',
    label: 'Creators',
    badgeExpr: "typeof activeFolder!=='undefined'?(activeFolder?.discovered_creator_count??activeFolder?.creator_count??0):0"
  },
  {
    key: 'domains',
    subPath: '/domains',
    spaRoom: null,
    icon: 'globe',
    label: 'Domains',
    badgeExpr: "typeof activeFolder!=='undefined'&&activeFolder?.domain_count!=null?(activeFolder.domain_count+(activeFolder.pinned_domain_count?' ('+activeFolder.pinned_domain_count+' pinned)':'')):(typeof totalDomains!=='undefined'&&totalDomains?totalDomains:0)",
    extraClick: "if(typeof closeDossier==='function'&&typeof isDossierOpen!=='undefined'&&isDossierOpen){$event.preventDefault();closeDossier();}"
  }
];

function normalizeHeaderRoom(activeRoom) {
  const r = String(activeRoom || 'crossover').trim().toLowerCase();
  if (r === 'promoted-ads' || r === 'promoted') return 'promoted';
  return r || 'crossover';
}

function renderTabHtml(tab, { isSpa, activeKey, folderIdExpr, cleanFolderId, hasStaticId }) {
  const isActive = activeKey === tab.key;
  const hrefExpr = tab.subPath ? `'/campaigns/' + ${folderIdExpr} + '${tab.subPath}'` : `'/campaigns/' + ${folderIdExpr}`;
  const staticHref = `/campaigns/${cleanFolderId}${tab.subPath}`;
  const dynHrefAttr = (!isSpa && hasStaticId) ? '' : `:href="${hrefExpr}" `;
  const showAttr = tab.badgeShowExpr ? ` x-show="${tab.badgeShowExpr}"` : '';

  if (isSpa && tab.spaRoom) {
    const badgeHtml = tab.badgeExpr
      ? `<span${showAttr} class="${BADGE_BASE}" :class="headerBadgeCls('${tab.spaRoom}')" x-text="${tab.badgeExpr}"></span>`
      : '';
    return `<a ${dynHrefAttr}href="${staticHref}" @click="onHeaderTabClick($event, '${tab.spaRoom}')" :aria-current="currentRoom === '${tab.spaRoom}' ? 'page' : null" class="${TAB_BASE}" :class="headerTabCls('${tab.spaRoom}')">
          <i data-lucide="${tab.icon}" class="w-3.5 h-3.5 shrink-0" :class="headerIconCls('${tab.spaRoom}')" aria-hidden="true"></i>
          <span>${tab.label}</span>
          ${badgeHtml}
        </a>`;
  }

  const clickAttr = tab.extraClick ? ` @click="${tab.extraClick}"` : '';
  const ariaAttr = isActive ? ' aria-current="page"' : '';
  const badgeHtml = tab.badgeExpr
    ? `<span${showAttr} class="${BADGE_BASE} ${isActive ? BADGE_ACTIVE : BADGE_INACTIVE}" x-text="${tab.badgeExpr}"></span>`
    : '';
  return `<a ${dynHrefAttr}href="${staticHref}"${clickAttr}${ariaAttr} class="${TAB_BASE} ${isActive ? TAB_ACTIVE : TAB_INACTIVE}">
          <i data-lucide="${tab.icon}" class="w-3.5 h-3.5 shrink-0 ${isActive ? ICON_ACTIVE : ICON_INACTIVE}" aria-hidden="true"></i>
          <span>${tab.label}</span>
          ${badgeHtml}
        </a>`;
}

export function renderCampaignWorkspaceHeader({
  activeRoom = 'crossover', // 'crossover' | 'promoted' | 'keywords' | 'taxonomy' | 'creators' | 'domains' | 'newborn' | 'settings'
  folderId = '',
  folder = null,
  mode = 'ssr' // 'ssr' | 'spa'
} = {}) {
  const isSpa = String(mode || 'ssr').trim().toLowerCase() === 'spa';
  const cleanFolderIdRaw = String(folderId || '').trim();
  const cleanFolderId = escapeHtml(cleanFolderIdRaw);
  const jsCleanFolderId = escapeAttrJs(cleanFolderIdRaw);
  const folderNameRaw = folder?.name || 'Campaign Workspace';
  const folderDescRaw = folder?.description || 'Campaign cluster for Pinterest search and velocity intelligence';
  const folderName = escapeHtml(folderNameRaw);
  const jsFolderName = escapeAttrJs(folderNameRaw);
  const folderDesc = escapeHtml(folderDescRaw);
  const jsFolderDesc = escapeAttrJs(folderDescRaw);
  const folderDateRaw = folder?.created_at ? new Date(folder.created_at).toLocaleDateString() : '';
  const folderDate = escapeHtml(folderDateRaw);
  const jsFolderDate = escapeAttrJs(folderDateRaw);

  const activeKey = normalizeHeaderRoom(activeRoom);
  const isPromoted = activeKey === 'promoted';
  const isKeywords = activeKey === 'keywords';
  const isTaxonomy = activeKey === 'taxonomy';
  const isCreators = activeKey === 'creators';
  const isDomains = activeKey === 'domains';
  const isNewborn = activeKey === 'newborn';
  const isSettings = activeKey === 'settings';

  const hasStaticId = Boolean(cleanFolderIdRaw);
  const ssrNewbornDisabled = resolveSsrNewbornDisabled(folder, cleanFolderIdRaw);
  const ssrHuntDisabledAttr = ssrNewbornDisabled ? ' disabled' : '';
  const ssrHuntStaticTitle = escapeHtml(ssrNewbornDisabled ? HUNT_DISABLED_TITLE : HUNT_ENABLED_TITLE);
  const jsHuntEnabledTitle = escapeAttrJs(HUNT_ENABLED_TITLE);
  const jsHuntDisabledTitle = escapeAttrJs(HUNT_DISABLED_TITLE);
  const folderIdExpr = isSpa
    ? `(activeFolderId||'${jsCleanFolderId}')`
    : (hasStaticId ? `'${jsCleanFolderId}'` : `(typeof activeFolderId!=='undefined'&&activeFolderId||typeof scopedFolderId!=='undefined'&&scopedFolderId||'')`);
  const ssrNewbornDisabledExpr = `(typeof isCampaignNewbornDisabled==='function'?isCampaignNewbornDisabled(${folderIdExpr}):(window.PAE?.isCampaignNewbornDisabled?window.PAE.isCampaignNewbornDisabled(${folderIdExpr},typeof activeFolder!=='undefined'?activeFolder:null,typeof foldersList!=='undefined'?foldersList:(typeof folders!=='undefined'?folders:(typeof allFolders!=='undefined'?allFolders:null))):(typeof activeFolder!=='undefined'&&activeFolder?.newborn_crawl_enabled===false)))`;

  const switcherSuffix = isSpa
    ? "(currentRoom === 'promoted' ? '/promoted-ads' : (currentRoom === 'taxonomy' ? '/taxonomy' : (currentRoom === 'settings' ? '/settings' : '')))"
    : (isPromoted
      ? "'/promoted-ads'"
      : (isKeywords
        ? "'/keywords'"
        : (isTaxonomy
          ? "'/taxonomy'"
          : (isCreators
            ? "'/creators'"
            : (isDomains
              ? "'/domains'"
              : (isNewborn
                ? "'/discover'"
                : (isSettings ? "'/settings'" : "''")))))));

  const refreshClickExpr = isSpa
    ? "currentRoom === 'promoted' ? (invalidateBootstrap(), loadPromotedAds(true)) : (currentRoom === 'taxonomy' ? (invalidateBootstrap(), fetchCampaignTaxonomy({ resetPage: false, refresh: true })) : loadActiveFolder(true))"
    : (isPromoted
      ? "typeof loadPromotedAds === 'function' ? loadPromotedAds(true) : window.location.reload()"
      : isTaxonomy
        ? "typeof fetchCampaignTaxonomy === 'function' ? fetchCampaignTaxonomy({ resetPage: false }) : window.location.reload()"
        : isNewborn
          ? "typeof refreshWorkspace === 'function' ? refreshWorkspace(true) : window.location.reload()"
          : isKeywords
            ? "typeof refreshWorkspace === 'function' ? refreshWorkspace(true) : (typeof fetchKeywords === 'function' ? fetchKeywords(true) : window.location.reload())"
            : isCreators
              ? "typeof refreshAll === 'function' ? refreshAll() : window.location.reload()"
              : isDomains
                ? "typeof refreshDomains === 'function' ? refreshDomains() : window.location.reload()"
                : "typeof loadActiveFolder === 'function' ? loadActiveFolder(true) : (typeof runCrossoverAnalysis === 'function' ? runCrossoverAnalysis(true) : (typeof loadFolders === 'function' ? loadFolders() : window.location.reload()))");

  const campaignActionsHtml = isSpa
    ? `<button type="button" @click="triggerNewbornHuntNow()"${ssrHuntDisabledAttr} :disabled="newbornHuntDispatching || isCampaignNewbornDisabled(${folderIdExpr})" class="px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-semibold text-slate-800 dark:text-slate-200 disabled:opacity-50 disabled:cursor-not-allowed transition-colors inline-flex items-center gap-1.5 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400" title="${ssrHuntStaticTitle}" :title="isCampaignNewbornDisabled(${folderIdExpr}) ? '${jsHuntDisabledTitle}' : '${jsHuntEnabledTitle}'">
          <span x-show="!newbornHuntDispatching" class="inline-flex"><i data-lucide="radar" class="w-3.5 h-3.5 text-slate-500 shrink-0" aria-hidden="true"></i></span>
          <span x-show="newbornHuntDispatching" class="inline-flex"><i data-lucide="loader-2" class="w-3.5 h-3.5 animate-spin text-slate-500 shrink-0" aria-hidden="true"></i></span>
          <span x-text="newbornHuntDispatching ? 'Hunting...' : 'Hunt Newborn Now'">Hunt Newborn Now</span>
        </button>
        <button type="button" @click="dispatchFolderDeepAudit()" :disabled="auditDispatching" class="px-3.5 py-1.5 rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white disabled:opacity-50 text-xs font-semibold transition-colors inline-flex items-center gap-1.5 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400" title="Dispatch parallel background fleet audit for this campaign">
          <span x-show="!auditDispatching" class="inline-flex"><i data-lucide="play" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i></span>
          <span x-show="auditDispatching" class="inline-flex"><i data-lucide="loader-2" class="w-3.5 h-3.5 animate-spin shrink-0" aria-hidden="true"></i></span>
          <span x-text="auditDispatching ? 'Dispatching...' : 'Run Fleet Audit'">Run Fleet Audit</span>
        </button>`
    : `<div class="inline-flex items-center gap-2" x-data="{ hdrHunting: false, hdrAuditing: false, async runHdrAction(kind, fid) { if (!fid) return; const isHunt = kind === 'hunt'; const toast = (m, t) => { if (typeof showToast === 'function') showToast(m, t); else if (window.PAE?.showToast) window.PAE.showToast(m, t); }; if (isHunt && ${ssrNewbornDisabledExpr}) { toast('${jsHuntDisabledTitle}', 'warning'); return; } if ((isHunt && this.hdrHunting) || (!isHunt && this.hdrAuditing)) return; if (isHunt) this.hdrHunting = true; else this.hdrAuditing = true; try { const url = '/api/folders/' + encodeURIComponent(fid) + (isHunt ? '/newborn-hunt' : '/dispatch-audit'); const res = await (window.safeApiFetch || window.apiFetch || fetch)(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) }); const d = await res.json().catch(() => ({})); if (res.ok || res.status === 202) { toast(d.message || (isHunt ? 'Newborn hunt queued for this campaign' : 'Fleet audit dispatched for this campaign'), 'success'); } else { toast(d.message || d.error || ('Request failed (HTTP ' + res.status + ')'), res.status === 409 ? 'warning' : 'error'); } } catch (e) { toast('Network error: ' + e.message, 'error'); } finally { if (isHunt) this.hdrHunting = false; else this.hdrAuditing = false; } } }">
          <button type="button" @click="runHdrAction('hunt', ${folderIdExpr})"${ssrHuntDisabledAttr} :disabled="hdrHunting || ${ssrNewbornDisabledExpr}" class="px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-semibold text-slate-800 dark:text-slate-200 disabled:opacity-50 disabled:cursor-not-allowed transition-colors inline-flex items-center gap-1.5 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400" title="${ssrHuntStaticTitle}" :title="${ssrNewbornDisabledExpr} ? '${jsHuntDisabledTitle}' : '${jsHuntEnabledTitle}'">
            <span x-show="!hdrHunting" class="inline-flex"><i data-lucide="radar" class="w-3.5 h-3.5 text-slate-500 shrink-0" aria-hidden="true"></i></span>
            <span x-show="hdrHunting" class="inline-flex"><i data-lucide="loader-2" class="w-3.5 h-3.5 animate-spin text-slate-500 shrink-0" aria-hidden="true"></i></span>
            <span x-text="hdrHunting ? 'Hunting...' : 'Hunt Newborn Now'">Hunt Newborn Now</span>
          </button>
          <button type="button" @click="runHdrAction('audit', ${folderIdExpr})" :disabled="hdrAuditing" class="px-3.5 py-1.5 rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white disabled:opacity-50 text-xs font-semibold transition-colors inline-flex items-center gap-1.5 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400" title="Dispatch parallel background fleet audit for this campaign">
            <span x-show="!hdrAuditing" class="inline-flex"><i data-lucide="play" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i></span>
            <span x-show="hdrAuditing" class="inline-flex"><i data-lucide="loader-2" class="w-3.5 h-3.5 animate-spin shrink-0" aria-hidden="true"></i></span>
            <span x-text="hdrAuditing ? 'Dispatching...' : 'Run Fleet Audit'">Run Fleet Audit</span>
          </button>
        </div>`;

  const tabsHtml = CAMPAIGN_TABS.map((tab) => renderTabHtml(tab, { isSpa, activeKey, folderIdExpr, cleanFolderId, hasStaticId })).join('\n        ');
  const settingsBtnBase = 'px-3 py-1.5 rounded-xl border text-xs font-medium transition flex items-center gap-1.5 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400';
  const settingsBtnActive = 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100 font-semibold';
  const settingsBtnInactive = 'border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300';
  const settingsHrefAttr = (!isSpa && hasStaticId) ? '' : `:href="'/campaigns/' + ${folderIdExpr} + '/settings'" `;
  const settingsActionHtml = isSpa
    ? `<button type="button" @click="onHeaderTabClick($event, 'settings')" :aria-current="currentRoom === 'settings' ? 'page' : null" aria-label="Campaign settings" title="Campaign Settings" class="${settingsBtnBase}" :class="currentRoom === 'settings' ? '${settingsBtnActive}' : '${settingsBtnInactive}'">
          <i data-lucide="sliders" class="w-3.5 h-3.5" :class="currentRoom === 'settings' ? 'text-white dark:text-slate-900' : 'text-slate-500 dark:text-slate-400'" aria-hidden="true"></i>
          <span>Settings</span>
        </button>`
    : `<a ${settingsHrefAttr}href="/campaigns/${cleanFolderId}/settings"${isSettings ? ' aria-current="page"' : ''} aria-label="Campaign settings" title="Campaign Settings" class="${settingsBtnBase} ${isSettings ? settingsBtnActive : settingsBtnInactive}">
          <i data-lucide="sliders" class="w-3.5 h-3.5 ${isSettings ? 'text-white dark:text-slate-900' : 'text-slate-500 dark:text-slate-400'}" aria-hidden="true"></i>
          <span>Settings</span>
        </a>`;

  return compactHtmlFragment(`
  <!-- Shared Campaign Workspace Header -->
  <div class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-xs relative z-30 flex flex-col mb-6">
    <!-- Top Identity Bar -->
    <div class="p-5 rounded-t-2xl border-b border-slate-200 dark:border-slate-800 flex items-center justify-between flex-wrap gap-4">
      <div class="flex items-center gap-3.5 min-w-0">
        <a href="/campaigns" aria-label="Back to all campaigns" class="p-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 hover:bg-slate-100 dark:bg-slate-950 dark:hover:bg-slate-800 text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400 cursor-pointer" title="Back to All Campaigns">
          <i data-lucide="arrow-left" class="w-4 h-4" aria-hidden="true"></i>
        </a>

        <div class="w-10 h-10 rounded-xl flex items-center justify-center bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 shrink-0">
          <i data-lucide="folder-kanban" class="w-5 h-5" aria-hidden="true"></i>
        </div>

        <div class="flex flex-col min-w-0">
          <div class="flex items-center gap-2 flex-wrap">
            <span class="text-[10px] font-mono tabular-nums uppercase tracking-wider text-slate-600 dark:text-slate-400 font-semibold">Campaign Workspace</span>
            <span class="text-slate-300 dark:text-slate-700">&middot;</span>
            <span class="text-[10px] font-mono tabular-nums text-slate-500 dark:text-slate-400" x-text="'#' + ${folderIdExpr}">#${cleanFolderId}</span>
            <template x-if="(typeof activeFolder !== 'undefined' && activeFolder?.created_at) || '${jsFolderDate}'">
              <span class="text-[10px] font-mono tabular-nums text-slate-500 dark:text-slate-400 flex items-center gap-1">
                <span>&middot;</span>
                <span x-text="(typeof activeFolder !== 'undefined' && activeFolder?.created_at) ? new Date(activeFolder.created_at).toLocaleDateString() : '${jsFolderDate}'">${folderDate}</span>
              </span>
            </template>

            <!-- Quick Campaign Switcher Dropdown -->
            <div class="relative inline-block ml-1" x-data="{ folderSwitcherOpen: false }" @click.away="folderSwitcherOpen = false">
              <button @click="folderSwitcherOpen = !folderSwitcherOpen; if (folderSwitcherOpen && typeof ensureFoldersListLoaded === 'function') ensureFoldersListLoaded()"
                      type="button"
                      aria-label="Switch campaign workspace"
                      class="px-2 py-0.5 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 hover:bg-slate-100 dark:bg-slate-800 dark:hover:bg-slate-700 text-[10px] font-mono tabular-nums text-slate-700 dark:text-slate-300 flex items-center gap-1 transition-colors cursor-pointer">
                <span>Switch Campaign</span>
                <i data-lucide="chevron-down" class="w-3 h-3 text-slate-400 transition-transform" :class="folderSwitcherOpen ? 'rotate-180' : ''" aria-hidden="true"></i>
              </button>
              <div x-show="folderSwitcherOpen" x-cloak
                   class="absolute left-0 z-50 mt-1.5 w-60 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-lg py-1 text-xs max-h-64 overflow-y-auto">
                <div class="px-3 py-1.5 text-[10px] font-mono tabular-nums uppercase text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
                  <span>Switch Campaign</span>
                  <a href="/campaigns" class="text-slate-900 dark:text-slate-100 hover:underline font-semibold">All Campaigns</a>
                </div>
                <template x-for="f in (typeof foldersList!=='undefined'&&foldersList?.length?foldersList:(typeof folders!=='undefined'&&folders?.length?folders:(typeof allFolders!=='undefined'&&allFolders||[])))" :key="f.id">
                  <a :href="'/campaigns/' + f.id + (${switcherSuffix})"
                     class="px-3 py-1.5 hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center justify-between text-slate-700 dark:text-slate-200 transition-colors cursor-pointer"
                     :class="(f.id == '${jsCleanFolderId}') ? 'bg-slate-100 dark:bg-slate-800 text-slate-900 dark:text-white font-semibold' : ''">
                    <div class="flex items-center gap-2 truncate">
                      <i data-lucide="folder" class="w-3.5 h-3.5 text-slate-500 dark:text-slate-400 shrink-0" aria-hidden="true"></i>
                      <span class="truncate" x-text="window.PAE?.decodeHtmlEntities ? window.PAE.decodeHtmlEntities(f.name) : f.name"></span>
                    </div>
                    <span class="text-[10px] font-mono tabular-nums text-slate-500 dark:text-slate-400 shrink-0 ml-1" x-text="'#' + f.id"></span>
                  </a>
                </template>
              </div>
            </div>
          </div>
          <h1 class="text-lg font-bold text-slate-900 dark:text-slate-100 tracking-tight truncate" x-text="(typeof activeFolder !== 'undefined' && activeFolder?.name) ? (window.PAE?.decodeHtmlEntities ? window.PAE.decodeHtmlEntities(activeFolder.name) : activeFolder.name) : '${jsFolderName}'">${folderName}</h1>
          <p class="text-xs text-slate-500 dark:text-slate-400 truncate max-w-xl" x-text="(typeof activeFolder !== 'undefined' && activeFolder?.description) ? (window.PAE?.decodeHtmlEntities ? window.PAE.decodeHtmlEntities(activeFolder.description) : activeFolder.description) : '${jsFolderDesc}'">${folderDesc}</p>
        </div>
      </div>

      <!-- Quick Action Group -->
      <div class="flex items-center gap-2 flex-wrap">
        ${campaignActionsHtml}

        <button type="button"
                @click="${refreshClickExpr}"
                aria-label="Refresh workspace data"
                class="px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-medium text-slate-700 dark:text-slate-300 transition-colors flex items-center gap-1.5 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400"
                title="Refresh Workspace Data">
          <i data-lucide="refresh-cw" class="w-3.5 h-3.5 text-slate-500 dark:text-slate-400" aria-hidden="true"></i>
          <span>Refresh</span>
        </button>

        ${settingsActionHtml}

        <button type="button"
                @click="typeof confirmDeleteFolder === 'function' ? confirmDeleteFolder((typeof activeFolderId !== 'undefined' && activeFolderId) ? activeFolderId : '${jsCleanFolderId}') : window.PAE.confirmDeleteFolder(${folderIdExpr}, typeof executeDeleteFolder === 'function' ? executeDeleteFolder : null)"
                aria-label="Delete campaign"
                class="px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-medium text-slate-700 dark:text-slate-300 transition-colors flex items-center gap-1.5 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400"
                title="Delete Campaign">
          <i data-lucide="trash-2" class="w-3.5 h-3.5 text-slate-500 dark:text-slate-400" aria-hidden="true"></i>
          <span>Delete</span>
        </button>
      </div>
    </div>

    <!-- Navigation Tabs & Live Telemetry Counters -->
    <div class="flex items-center px-3 bg-slate-50 dark:bg-slate-950 rounded-b-2xl overflow-visible">
      <nav class="flex items-center gap-1 flex-wrap" aria-label="Campaign rooms">
        ${tabsHtml}
      </nav>
    </div>
  </div>
  `);
}
