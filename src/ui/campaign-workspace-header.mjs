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

function resolveSsrBootstrapFolder(folder, folderIdStr) {
  if (folder && typeof folder === 'object') return folder;
  const fid = String(folderIdStr || '').trim();
  if (!fid) return null;
  const bootFolders = requestContextStorage?.getStore?.()?.ssrBootstrap?.slices?.folders?.folders;
  if (Array.isArray(bootFolders)) {
    return bootFolders.find((item) => item && String(item.id) === fid) || null;
  }
  return null;
}

function resolveSsrNewbornDisabled(folder, folderIdStr) {
  const matched = resolveSsrBootstrapFolder(folder, folderIdStr);
  return Boolean(matched && typeof matched.newborn_crawl_enabled === 'boolean' && matched.newborn_crawl_enabled === false);
}

const escapeAttrJs = (str) => String(str ?? '')
  .replace(/\\/g, '\\\\')
  .replace(/'/g, "\\'")
  .replace(/"/g, '\\x22')
  .replace(/</g, '\\x3c')
  .replace(/>/g, '\\x3e')
  .replace(/&/g, '\\x26')
  .replace(/\n/g, '\\n')
  .replace(/\r/g, '\\r')
  .replace(/\u2028/g, '\\u2028')
  .replace(/\u2029/g, '\\u2029');

const TAB_BASE = 'flex items-center gap-1.5 px-2.5 py-2.5 text-xs font-medium transition border-b-2 cursor-pointer whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400';
const TAB_INACTIVE = 'border-transparent text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 hover:border-slate-300 dark:hover:border-slate-700';
const TAB_ACTIVE = 'border-slate-900 dark:border-slate-100 pae-text bg-white dark:bg-slate-900 font-semibold';
const ICON_ACTIVE = 'pae-text';
const ICON_INACTIVE = 'text-slate-400 dark:text-slate-500';
const BADGE_BASE = 'px-1.5 py-0.5 rounded pae-num text-[10px]';
const BADGE_ACTIVE = 'font-semibold bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900';
const BADGE_INACTIVE = 'pae-badge rounded px-1.5 py-0.5';

const CAMPAIGN_TABS = [
  {
    key: 'crossover',
    subPath: '',
    spaRoom: 'crossover',
    icon: 'layers',
    label: 'Overview',
    badgeExpr: "typeof crossoverData!=='undefined'&&crossoverData?.summary?.total_unique_pins!=null?crossoverData.summary.total_unique_pins:(typeof activeFolder!=='undefined'?(activeFolder?.header_counts?.unique_pins_count??activeFolder?.unique_pins_count??activeFolder?.pin_count??activeFolder?.total_unique_pins??0):0)"
  },
  {
    key: 'promoted',
    subPath: '/promoted-ads',
    spaRoom: 'promoted',
    icon: 'megaphone',
    label: 'Promoted Ads',
    badgeExpr: "typeof promotedAdsTotal!=='undefined'&&promotedAdsTotal!=null?promotedAdsTotal:(typeof activeFolder!=='undefined'?(activeFolder?.header_counts?.promoted_ads_count??activeFolder?.promoted_ads_count??0):0)"
  },
  {
    key: 'keywords',
    subPath: '/keywords',
    spaRoom: null,
    icon: 'search',
    label: 'Keywords',
    badgeExpr: "typeof activeFolder!=='undefined'?(activeFolder?.header_counts?.keyword_count??activeFolder?.keyword_count??0):0"
  },
  {
    key: 'taxonomy',
    subPath: '/taxonomy',
    spaRoom: 'taxonomy',
    icon: 'network',
    label: 'Taxonomy',
    badgeShowExpr: "(typeof campTaxTotalUniqueSlugs!=='undefined'&&campTaxTotalUniqueSlugs>0)||(typeof activeFolder!=='undefined'&&(activeFolder?.header_counts?.taxonomy_terms_count??activeFolder?.taxonomy_terms_count)>0)",
    badgeExpr: "(typeof campTaxTotalUniqueSlugs!=='undefined'&&campTaxTotalUniqueSlugs>0)?campTaxTotalUniqueSlugs:(typeof activeFolder!=='undefined'?(activeFolder?.header_counts?.taxonomy_terms_count??activeFolder?.taxonomy_terms_count??0):0)"
  },
  {
    key: 'creators',
    subPath: '/creators',
    spaRoom: null,
    icon: 'users',
    label: 'Creators',
    badgeExpr: "typeof activeFolder!=='undefined'?(activeFolder?.header_counts?.discovered_creator_count??activeFolder?.discovered_creator_count??activeFolder?.creator_count??0):0"
  },
  {
    key: 'domains',
    subPath: '/domains',
    spaRoom: null,
    icon: 'globe',
    label: 'Domains',
    badgeExpr: "typeof activeFolder!=='undefined'&&(activeFolder?.header_counts?.domain_count??activeFolder?.domain_count)!=null?((activeFolder?.header_counts?.domain_count??activeFolder?.domain_count)+((activeFolder?.header_counts?.pinned_domain_count??activeFolder?.pinned_domain_count)?' ('+(activeFolder?.header_counts?.pinned_domain_count??activeFolder?.pinned_domain_count)+' pinned)':'')):(typeof totalDomains!=='undefined'&&totalDomains?totalDomains:0)",
    extraClick: "if(typeof closeDossier==='function'&&typeof isDossierOpen!=='undefined'&&isDossierOpen){$event.preventDefault();closeDossier();}"
  },
  {
    key: 'newborn',
    subPath: '/discover',
    spaRoom: null,
    icon: 'compass',
    label: 'Discover'
  }
];

function normalizeHeaderRoom(activeRoom) {
  const r = String(activeRoom || 'crossover').trim().toLowerCase();
  if (r === 'promoted-ads' || r === 'promoted') return 'promoted';
  if (r === 'discover' || r === 'newborn') return 'newborn';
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
  const effectiveFolder = resolveSsrBootstrapFolder(folder, cleanFolderIdRaw);
  const cleanFolderId = escapeHtml(cleanFolderIdRaw);
  const jsCleanFolderId = escapeAttrJs(cleanFolderIdRaw);
  const folderNameRaw = effectiveFolder?.name || 'Campaign Workspace';
  const folderDescRaw = effectiveFolder?.description || 'Campaign cluster for Pinterest search and velocity intelligence';
  const folderName = escapeHtml(folderNameRaw);
  const jsFolderName = escapeAttrJs(folderNameRaw);
  const folderDesc = escapeHtml(folderDescRaw);
  const jsFolderDesc = escapeAttrJs(folderDescRaw);
  const folderDateRaw = effectiveFolder?.created_at ? new Date(effectiveFolder.created_at).toLocaleDateString() : '';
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
    ? `<button type="button" @click="triggerNewbornHuntNow()"${ssrHuntDisabledAttr} :disabled="newbornHuntDispatching || isCampaignNewbornDisabled(${folderIdExpr})" class="pae-btn px-3 py-1.5 font-semibold disabled:opacity-50 disabled:cursor-not-allowed" title="${ssrHuntStaticTitle}" :title="isCampaignNewbornDisabled(${folderIdExpr}) ? '${jsHuntDisabledTitle}' : '${jsHuntEnabledTitle}'">
          <span x-show="!newbornHuntDispatching" class="inline-flex"><i data-lucide="radar" class="w-3.5 h-3.5 text-slate-500 shrink-0" aria-hidden="true"></i></span>
          <span x-show="newbornHuntDispatching" class="inline-flex"><i data-lucide="loader-2" class="w-3.5 h-3.5 animate-spin text-slate-500 shrink-0" aria-hidden="true"></i></span>
          <span x-text="newbornHuntDispatching ? 'Hunting...' : 'Hunt Newborn Now'">Hunt Newborn Now</span>
        </button>
        <button type="button" @click="dispatchFolderDeepAudit()" :disabled="auditDispatching" class="pae-btn-pri px-3.5 py-1.5 disabled:opacity-50" title="Dispatch parallel background fleet audit for this campaign">
          <span x-show="!auditDispatching" class="inline-flex"><i data-lucide="play" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i></span>
          <span x-show="auditDispatching" class="inline-flex"><i data-lucide="loader-2" class="w-3.5 h-3.5 animate-spin shrink-0" aria-hidden="true"></i></span>
          <span x-text="auditDispatching ? 'Dispatching...' : 'Run Fleet Audit'">Run Fleet Audit</span>
        </button>`
    : `<div class="inline-flex items-center gap-2" x-data="{ hdrHunting: false, hdrAuditing: false, nbOff(fid) { return typeof isCampaignNewbornDisabled === 'function' ? isCampaignNewbornDisabled(fid) : (window.PAE?.isCampaignNewbornDisabled ? window.PAE.isCampaignNewbornDisabled(fid, typeof activeFolder !== 'undefined' ? activeFolder : null, typeof foldersList !== 'undefined' ? foldersList : (typeof folders !== 'undefined' ? folders : (typeof allFolders !== 'undefined' ? allFolders : null))) : (typeof activeFolder !== 'undefined' && activeFolder?.newborn_crawl_enabled === false)); }, runHdrAction(kind, fid) { return window.PAE?.runCampaignHeaderAction?.(this, kind, fid, this.nbOff(fid), typeof showToast === 'function' ? showToast : null); } }">
          <button type="button" @click="runHdrAction('hunt', ${folderIdExpr})"${ssrHuntDisabledAttr} :disabled="hdrHunting || nbOff(${folderIdExpr})" class="pae-btn px-3 py-1.5 font-semibold disabled:opacity-50 disabled:cursor-not-allowed" title="${ssrHuntStaticTitle}" :title="nbOff(${folderIdExpr}) ? '${jsHuntDisabledTitle}' : '${jsHuntEnabledTitle}'">
            <span x-show="!hdrHunting" class="inline-flex"><i data-lucide="radar" class="w-3.5 h-3.5 text-slate-500 shrink-0" aria-hidden="true"></i></span>
            <span x-show="hdrHunting" class="inline-flex"><i data-lucide="loader-2" class="w-3.5 h-3.5 animate-spin text-slate-500 shrink-0" aria-hidden="true"></i></span>
            <span x-text="hdrHunting ? 'Hunting...' : 'Hunt Newborn Now'">Hunt Newborn Now</span>
          </button>
          <button type="button" @click="runHdrAction('audit', ${folderIdExpr})" :disabled="hdrAuditing" class="pae-btn-pri px-3.5 py-1.5 disabled:opacity-50" title="Dispatch parallel background fleet audit for this campaign">
            <span x-show="!hdrAuditing" class="inline-flex"><i data-lucide="play" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i></span>
            <span x-show="hdrAuditing" class="inline-flex"><i data-lucide="loader-2" class="w-3.5 h-3.5 animate-spin shrink-0" aria-hidden="true"></i></span>
            <span x-text="hdrAuditing ? 'Dispatching...' : 'Run Fleet Audit'">Run Fleet Audit</span>
          </button>
        </div>`;

  const tabsHtml = CAMPAIGN_TABS.map((tab) => renderTabHtml(tab, { isSpa, activeKey, folderIdExpr, cleanFolderId, hasStaticId })).join('\n        ');
  const settingsBtnBase = 'pae-btn px-3 py-1.5';
  const settingsBtnActive = 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100 font-semibold';
  const settingsBtnInactive = '';
  const settingsHrefAttr = (!isSpa && hasStaticId) ? '' : `:href="'/campaigns/' + ${folderIdExpr} + '/settings'" `;
  const settingsActionHtml = isSpa
    ? `<a ${settingsHrefAttr}href="/campaigns/${cleanFolderId}/settings" :aria-current="currentRoom === 'settings' ? 'page' : null" aria-label="Campaign settings" title="Campaign Settings" class="${settingsBtnBase}" :class="currentRoom === 'settings' ? '${settingsBtnActive}' : ''">
          <i data-lucide="sliders" class="w-3.5 h-3.5" :class="currentRoom === 'settings' ? 'text-white dark:text-slate-900' : 'text-slate-500 dark:text-slate-400'" aria-hidden="true"></i>
          <span>Settings</span>
        </a>`
    : `<a ${settingsHrefAttr}href="/campaigns/${cleanFolderId}/settings"${isSettings ? ' aria-current="page"' : ''} aria-label="Campaign settings" title="Campaign Settings" class="${settingsBtnBase}${isSettings ? ` ${settingsBtnActive}` : settingsBtnInactive}">
          <i data-lucide="sliders" class="w-3.5 h-3.5 ${isSettings ? 'text-white dark:text-slate-900' : 'pae-muted'}" aria-hidden="true"></i>
          <span>Settings</span>
        </a>`;

  return compactHtmlFragment(`
  <!-- Shared Campaign Workspace Header -->
  <div class="pae-card relative z-30 flex flex-col mb-6" @pae:campaign-counts-updated.window="window.PAE?.applyCampaignCountsEvent?.($data, $event?.detail, ${folderIdExpr})">
    <!-- Top Identity Bar -->
    <div class="p-5 rounded-t-2xl border-b pae-border flex items-center justify-between flex-wrap gap-4">
      <div class="flex items-center gap-3.5 min-w-0">
        <a href="/campaigns" aria-label="Back to all campaigns" class="pae-icon-btn p-2 bg-slate-50 dark:bg-slate-950" title="Back to All Campaigns">
          <i data-lucide="arrow-left" class="w-4 h-4" aria-hidden="true"></i>
        </a>

        <div class="pae-badge w-10 h-10 p-0 rounded-xl justify-center shrink-0">
          <i data-lucide="folder-kanban" class="w-5 h-5" aria-hidden="true"></i>
        </div>

        <div class="flex flex-col min-w-0">
          <div class="flex items-center gap-2 flex-wrap">
            <span class="pae-th pae-num text-[10px]">Campaign Workspace</span>
            <span class="text-slate-300 dark:text-slate-700">&middot;</span>
            <span class="text-[10px] pae-num pae-muted" x-text="'#' + ${folderIdExpr}">#${cleanFolderId}</span>
            <template x-if="(typeof activeFolder !== 'undefined' && activeFolder?.created_at) || '${jsFolderDate}'">
              <span class="text-[10px] pae-num pae-muted flex items-center gap-1">
                <span>&middot;</span>
                <span x-text="(typeof activeFolder !== 'undefined' && activeFolder?.created_at) ? new Date(activeFolder.created_at).toLocaleDateString() : '${jsFolderDate}'">${folderDate}</span>
              </span>
            </template>

            <!-- Quick Campaign Switcher Dropdown -->
            <div class="relative inline-block ml-1" x-data="{ folderSwitcherOpen: false }" @click.away="folderSwitcherOpen = false">
              <button @click="folderSwitcherOpen = !folderSwitcherOpen; if (folderSwitcherOpen && typeof ensureFoldersListLoaded === 'function') ensureFoldersListLoaded()"
                      type="button"
                      aria-label="Switch campaign workspace"
                      class="pae-badge rounded-md px-2 py-0.5 text-[10px] pae-num hover:bg-slate-200/70 dark:hover:bg-slate-700 transition-colors cursor-pointer">
                <span>Switch Campaign</span>
                <i data-lucide="chevron-down" class="w-3 h-3 text-slate-400 transition-transform" :class="folderSwitcherOpen ? 'rotate-180' : ''" aria-hidden="true"></i>
              </button>
              <div x-show="folderSwitcherOpen" x-cloak
                   class="pae-surface absolute left-0 z-50 mt-1.5 w-60 rounded-xl shadow-lg py-1 text-xs max-h-64 overflow-y-auto">
                <div class="px-3 py-1.5 text-[10px] pae-num uppercase pae-muted border-b pae-border flex items-center justify-between">
                  <span>Switch Campaign</span>
                  <a href="/campaigns" class="pae-text hover:underline font-semibold">All Campaigns</a>
                </div>
                <template x-for="f in (typeof foldersList!=='undefined'&&foldersList?.length?foldersList:(typeof folders!=='undefined'&&folders?.length?folders:(typeof allFolders!=='undefined'&&allFolders||[])))" :key="f.id">
                  <a :href="'/campaigns/' + f.id + (${switcherSuffix})"
                     class="px-3 py-1.5 hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center justify-between text-slate-700 dark:text-slate-200 transition-colors cursor-pointer"
                     :class="(f.id == '${jsCleanFolderId}') ? 'bg-slate-100 dark:bg-slate-800 text-slate-900 dark:text-white font-semibold' : ''">
                    <div class="flex items-center gap-2 truncate">
                      <i data-lucide="folder" class="w-3.5 h-3.5 pae-muted shrink-0" aria-hidden="true"></i>
                      <span class="truncate" x-text="window.PAE?.decodeHtmlEntities ? window.PAE.decodeHtmlEntities(f.name) : f.name"></span>
                    </div>
                    <span class="text-[10px] pae-num pae-muted shrink-0 ml-1" x-text="'#' + f.id"></span>
                  </a>
                </template>
              </div>
            </div>
          </div>
          <h1 class="text-lg font-bold pae-text tracking-tight truncate" x-text="(typeof activeFolder !== 'undefined' && activeFolder?.name) ? (window.PAE?.decodeHtmlEntities ? window.PAE.decodeHtmlEntities(activeFolder.name) : activeFolder.name) : '${jsFolderName}'">${folderName}</h1>
          <p class="text-xs pae-muted truncate max-w-xl" x-text="(typeof activeFolder !== 'undefined' && activeFolder?.description) ? (window.PAE?.decodeHtmlEntities ? window.PAE.decodeHtmlEntities(activeFolder.description) : activeFolder.description) : '${jsFolderDesc}'">${folderDesc}</p>
        </div>
      </div>

      <!-- Quick Action Group -->
      <div class="flex items-center gap-2 flex-wrap">
        ${campaignActionsHtml}

        <button type="button"
                @click="${refreshClickExpr}"
                aria-label="Refresh workspace data"
                class="pae-btn px-3 py-1.5"
                title="Refresh Workspace Data">
          <i data-lucide="refresh-cw" class="w-3.5 h-3.5 pae-muted" aria-hidden="true"></i>
          <span>Refresh</span>
        </button>

        ${settingsActionHtml}

        <button type="button"
                @click="typeof confirmDeleteFolder === 'function' ? confirmDeleteFolder((typeof activeFolderId !== 'undefined' && activeFolderId) ? activeFolderId : '${jsCleanFolderId}') : window.PAE.confirmDeleteFolder(${folderIdExpr}, typeof executeDeleteFolder === 'function' ? executeDeleteFolder : null)"
                aria-label="Delete campaign"
                class="pae-btn px-3 py-1.5"
                title="Delete Campaign">
          <i data-lucide="trash-2" class="w-3.5 h-3.5 pae-muted" aria-hidden="true"></i>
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
