/**
 * src/ui/campaign-workspace-header.mjs
 *
 * Canonical Shared Campaign Workspace Header Component (Calm Slate Monochrome)
 * Single Source of Truth (SSOT) for Campaign Workspace navigation across:
 * - Overview & Crossover: /campaigns/:id
 * - Newborn Inbox: /campaigns/:id/inbox
 * - Promoted Ads: /campaigns/:id/promoted-ads
 * - Keywords: /campaigns/:id/keywords
 * - Creators: /campaigns/:id/creators
 * - Domains: /campaigns/:id/domains
 * - Settings: /campaigns/:id/settings
 */

const escapeHtml = (str) => String(str ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

const escapeAttrJs = (str) => String(str ?? '')
  .replace(/\\/g, '\\\\')
  .replace(/'/g, "\\'")
  .replace(/"/g, '\\x22')
  .replace(/</g, '\\x3c')
  .replace(/>/g, '\\x3e')
  .replace(/&/g, '\\x26')
  .replace(/\n/g, '\\n')
  .replace(/\r/g, '\\r');

export function renderCampaignWorkspaceHeader({
  activeRoom = 'crossover', // 'crossover' | 'inbox' | 'promoted' | 'keywords' | 'creators' | 'domains' | 'newborn' | 'settings' | 'pulse' | '24h'
  folderId = '',
  folder = null
} = {}) {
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

  const tabBase = 'flex items-center gap-2 px-3.5 py-2.5 text-xs font-medium transition-colors border-b-2 pointer-events-auto relative z-10 cursor-pointer select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400';
  const tabInactive = `${tabBase} border-transparent text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 hover:border-slate-300 dark:hover:border-slate-700`;
  const tabActive = `${tabBase} border-slate-900 dark:border-slate-100 text-slate-900 dark:text-slate-100 bg-white dark:bg-slate-900 font-semibold`;

  const isCrossover = activeRoom === 'crossover' || activeRoom === 'pulse' || activeRoom === '24h';
  const isInbox = activeRoom === 'inbox';
  const isPromoted = activeRoom === 'promoted' || activeRoom === 'promoted-ads';
  const isKeywords = activeRoom === 'keywords';
  const isCreators = activeRoom === 'creators';
  const isDomains = activeRoom === 'domains';
  const isNewborn = activeRoom === 'newborn';
  const isPulse = activeRoom === 'pulse' || activeRoom === '24h';
  const isSettings = activeRoom === 'settings';

  const iconActive = 'text-slate-900 dark:text-slate-100 shrink-0';
  const iconInactive = 'text-slate-400 dark:text-slate-500 shrink-0';

  const badgeActive = 'px-1.5 py-0.5 rounded-md font-mono tabular-nums text-[10px] font-semibold bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900';
  const badgeInactive = 'px-1.5 py-0.5 rounded-md font-mono tabular-nums text-[10px] font-medium bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 border border-slate-200 dark:border-slate-700';

  const folderIdExpr = `((typeof activeFolderId !== 'undefined' && activeFolderId) ? activeFolderId : ((typeof scopedFolderId !== 'undefined' && scopedFolderId) ? scopedFolderId : '${jsCleanFolderId}'))`;

  const switcherSuffix = isInbox
    ? "'/inbox'"
    : (isPromoted
      ? "'/promoted-ads'"
      : (isKeywords
        ? "'/keywords'"
        : (isCreators
          ? "'/creators'"
          : (isDomains
            ? "'/domains'"
            : (isNewborn
              ? "'/discover'"
              : (isSettings ? "'/settings'" : "''"))))));

  const refreshClickExpr = isInbox
    ? "typeof loadNewbornInbox === 'function' ? loadNewbornInbox(false) : window.location.reload()"
    : isPromoted
      ? "typeof loadPromotedAds === 'function' ? loadPromotedAds(true) : window.location.reload()"
      : isNewborn
        ? "typeof refreshWorkspace === 'function' ? refreshWorkspace(true) : window.location.reload()"
        : isKeywords
          ? "typeof refreshWorkspace === 'function' ? refreshWorkspace(true) : (typeof fetchKeywords === 'function' ? fetchKeywords(true) : window.location.reload())"
          : isCreators
            ? "typeof refreshAll === 'function' ? refreshAll() : window.location.reload()"
            : isDomains
              ? "typeof refreshDomains === 'function' ? refreshDomains() : window.location.reload()"
              : isPulse
                ? "typeof refreshPulse === 'function' ? refreshPulse(true) : window.location.reload()"
                : "typeof loadActiveFolder === 'function' ? loadActiveFolder(true) : (typeof runCrossoverAnalysis === 'function' ? runCrossoverAnalysis(true) : (typeof loadFolders === 'function' ? loadFolders() : window.location.reload()))";

  return `
  <!-- Shared Campaign Workspace Header -->
  <div class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-xs relative z-30 flex flex-col mb-6">
    <!-- Top Identity Bar -->
    <div class="p-5 rounded-t-2xl border-b border-slate-200 dark:border-slate-800 flex items-center justify-between flex-wrap gap-4">
      <div class="flex items-center gap-3.5 min-w-0">
        <a href="/campaigns" aria-label="Back to all campaigns" class="p-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 hover:bg-slate-100 dark:bg-slate-950 dark:hover:bg-slate-800 text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400 cursor-pointer" title="Back to All Campaigns">
          <i data-lucide="arrow-left" class="w-4 h-4"></i>
        </a>

        <div class="w-10 h-10 rounded-xl flex items-center justify-center bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 shrink-0">
          <i data-lucide="folder-kanban" class="w-5 h-5"></i>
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
              <button @click="folderSwitcherOpen = !folderSwitcherOpen"
                      type="button"
                      aria-label="Switch campaign workspace"
                      class="px-2 py-0.5 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 hover:bg-slate-100 dark:bg-slate-800 dark:hover:bg-slate-700 text-[10px] font-mono tabular-nums text-slate-700 dark:text-slate-300 flex items-center gap-1 transition-colors cursor-pointer">
                <span>Switch Campaign</span>
                <i data-lucide="chevron-down" class="w-3 h-3 text-slate-400 transition-transform" :class="folderSwitcherOpen ? 'rotate-180' : ''"></i>
              </button>
              <div x-show="folderSwitcherOpen" x-cloak
                   class="absolute left-0 z-50 mt-1.5 w-60 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-lg py-1 text-xs max-h-64 overflow-y-auto">
                <div class="px-3 py-1.5 text-[10px] font-mono tabular-nums uppercase text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
                  <span>Switch Campaign</span>
                  <a href="/campaigns" class="text-slate-900 dark:text-slate-100 hover:underline font-semibold">All Campaigns</a>
                </div>
                <template x-for="f in (typeof foldersList !== 'undefined' && foldersList && foldersList.length ? foldersList : ((typeof folders !== 'undefined' && folders && folders.length) ? folders : ((typeof allFolders !== 'undefined' && allFolders) ? allFolders : [])))" :key="f.id">
                  <a :href="${isPulse ? "'/radar?folder_id=' + encodeURIComponent(f.id)" : `'/campaigns/' + f.id + (${switcherSuffix})`}"
                     class="px-3 py-1.5 hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center justify-between text-slate-700 dark:text-slate-200 transition-colors cursor-pointer"
                     :class="(f.id == '${jsCleanFolderId}') ? 'bg-slate-100 dark:bg-slate-800 text-slate-900 dark:text-white font-semibold' : ''">
                    <div class="flex items-center gap-2 truncate">
                      <i data-lucide="folder" class="w-3.5 h-3.5 text-slate-500 dark:text-slate-400 shrink-0"></i>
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
        <button type="button"
                @click="${refreshClickExpr}"
                aria-label="Refresh workspace data"
                class="px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-medium text-slate-700 dark:text-slate-300 transition-colors flex items-center gap-1.5 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400"
                title="Refresh Workspace Data">
          <i data-lucide="refresh-cw" class="w-3.5 h-3.5 text-slate-500 dark:text-slate-400"></i>
          <span>Refresh</span>
        </button>

        <button type="button"
                @click="typeof confirmDeleteFolder === 'function' ? confirmDeleteFolder((typeof activeFolderId !== 'undefined' && activeFolderId) ? activeFolderId : '${jsCleanFolderId}') : window.PAE.confirmDeleteFolder(${folderIdExpr}, typeof executeDeleteFolder === 'function' ? executeDeleteFolder : null)"
                aria-label="Delete campaign"
                class="px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-medium text-slate-700 dark:text-slate-300 transition-colors flex items-center gap-1.5 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400"
                title="Delete Campaign">
          <i data-lucide="trash-2" class="w-3.5 h-3.5 text-slate-500 dark:text-slate-400"></i>
          <span>Delete</span>
        </button>
      </div>
    </div>

    <!-- SSR Navigation Tabs & Live Telemetry Counters -->
    <div class="flex items-center justify-between px-3 bg-slate-50 dark:bg-slate-950 rounded-b-2xl overflow-x-auto">
      <nav class="flex items-center space-x-1 shrink-0" aria-label="Campaign rooms">
        <a :href="'/campaigns/' + ${folderIdExpr}"
           href="/campaigns/${cleanFolderId}" class="${isCrossover ? tabActive : tabInactive}">
          <i data-lucide="layers" class="w-4 h-4 ${isCrossover ? iconActive : iconInactive}"></i>
          <span>Overview &amp; Crossover</span>
          <span class="${isCrossover ? badgeActive : badgeInactive}"
                x-text="(typeof crossoverData !== 'undefined' && crossoverData?.summary?.total_unique_pins != null) ? crossoverData.summary.total_unique_pins : ((typeof activeFolder !== 'undefined' && activeFolder && (activeFolder?.unique_pins_count != null || activeFolder?.pin_count != null || activeFolder?.total_unique_pins != null)) ? (activeFolder.unique_pins_count ?? activeFolder.pin_count ?? activeFolder.total_unique_pins) : '0')"></span>
        </a>

        <a :href="'/campaigns/' + ${folderIdExpr} + '/inbox'"
           href="/campaigns/${cleanFolderId}/inbox" class="${isInbox ? tabActive : tabInactive}">
          <i data-lucide="inbox" class="w-4 h-4 ${isInbox ? iconActive : iconInactive}"></i>
          <span>Newborn Inbox</span>
          <span class="${isInbox ? badgeActive : badgeInactive}"
                x-text="(typeof inboxCounts !== 'undefined' && (typeof inboxCountsLoaded === 'undefined' || inboxCountsLoaded) && inboxCounts?.discovered != null) ? inboxCounts.discovered : ((typeof activeFolder !== 'undefined' && activeFolder?.newborn_inbox_count != null) ? activeFolder.newborn_inbox_count : '0')"></span>
        </a>

        <a :href="'/campaigns/' + ${folderIdExpr} + '/promoted-ads'"
           href="/campaigns/${cleanFolderId}/promoted-ads" class="${isPromoted ? tabActive : tabInactive}">
          <i data-lucide="megaphone" class="w-4 h-4 ${isPromoted ? iconActive : iconInactive}"></i>
          <span>Promoted Ads</span>
          <span class="${isPromoted ? badgeActive : badgeInactive}"
                x-text="(typeof promotedAdsTotal !== 'undefined' && promotedAdsTotal != null) ? promotedAdsTotal : ((typeof activeFolder !== 'undefined' && activeFolder?.promoted_ads_count != null) ? activeFolder.promoted_ads_count : '0')"></span>
        </a>

        <a :href="'/campaigns/' + ${folderIdExpr} + '/keywords'"
           href="/campaigns/${cleanFolderId}/keywords" class="${isKeywords ? tabActive : tabInactive}">
          <i data-lucide="search" class="w-4 h-4 ${isKeywords ? iconActive : iconInactive}"></i>
          <span>Keywords</span>
          <span class="${isKeywords ? badgeActive : badgeInactive}"
                x-text="(typeof activeFolder !== 'undefined' && activeFolder?.keyword_count != null) ? activeFolder.keyword_count : '0'"></span>
        </a>

        <a :href="'/campaigns/' + ${folderIdExpr} + '/creators'"
           href="/campaigns/${cleanFolderId}/creators" class="${isCreators ? tabActive : tabInactive}">
          <i data-lucide="users" class="w-4 h-4 ${isCreators ? iconActive : iconInactive}"></i>
          <span>Creators</span>
          <span class="${isCreators ? badgeActive : badgeInactive}"
                x-text="(typeof activeFolder !== 'undefined' && activeFolder && (activeFolder.discovered_creator_count != null || activeFolder.creator_count != null)) ? (activeFolder.discovered_creator_count ?? activeFolder.creator_count ?? '0') : '0'"></span>
        </a>

        <a :href="'/campaigns/' + ${folderIdExpr} + '/domains'"
           href="/campaigns/${cleanFolderId}/domains"
           @click="if (typeof closeDossier === 'function' && typeof isDossierOpen !== 'undefined' && isDossierOpen) { $event.preventDefault(); closeDossier(); }"
           class="${isDomains ? tabActive : tabInactive}">
          <i data-lucide="globe" class="w-4 h-4 ${isDomains ? iconActive : iconInactive}"></i>
          <span>Domains</span>
          <span class="${isDomains ? badgeActive : badgeInactive}"
                x-text="(typeof activeFolder !== 'undefined' && activeFolder?.domain_count != null) ? (activeFolder.domain_count + (activeFolder.pinned_domain_count ? ' (' + activeFolder.pinned_domain_count + ' pinned)' : '')) : (typeof totalDomains !== 'undefined' && totalDomains ? totalDomains : '0')"></span>
        </a>

        <a :href="'/campaigns/' + ${folderIdExpr} + '/settings'"
           href="/campaigns/${cleanFolderId}/settings" class="${isSettings ? tabActive : tabInactive}">
          <i data-lucide="sliders" class="w-4 h-4 ${isSettings ? iconActive : iconInactive}"></i>
          <span>Settings</span>
        </a>
      </nav>

      <div class="hidden lg:flex items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums pr-2">
        <span class="w-1.5 h-1.5 rounded-full bg-slate-400 dark:bg-slate-500"></span>
        <span x-text="'Campaign #' + ((typeof activeFolder !== 'undefined' && activeFolder?.id) ? activeFolder.id : ((typeof activeFolderId !== 'undefined' && activeFolderId) ? activeFolderId : '${jsCleanFolderId}'))">Campaign #${cleanFolderId}</span>
      </div>
    </div>
  </div>
  `;
}
