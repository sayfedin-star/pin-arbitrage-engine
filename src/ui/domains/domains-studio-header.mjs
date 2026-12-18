/**
 * Domain Studio Header — Compact Unified Identity Header, Tightened KPI Strip & Merged Content Hub Toolbar
 * (`src/ui/domains/domains-studio-header.mjs`)
 */

const KPI_BTN = 'text-center pae-card p-2 sm:p-2.5 flex flex-col items-center gap-0.5 transition hover:border-slate-400 dark:hover:border-slate-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 cursor-pointer';
const KPI_ON = 'border-slate-900 dark:border-slate-100 ring-1 ring-slate-900/15 dark:ring-slate-100/20';
const KPI_OFF = 'border-slate-200 dark:border-slate-800';
const TAB_BTN = 'px-2.5 py-1 rounded-lg text-xs font-semibold pae-num transition inline-flex items-center gap-1.5 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500';
const TAB_ON = 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shadow-2xs';
const TAB_OFF = 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800';
const HUB_TAB = 'px-2 py-1 rounded-md transition font-semibold inline-flex items-center gap-1 cursor-pointer';
const HUB_ON = 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shadow-2xs';
const HUB_OFF = 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100';
const ST_TAB = 'px-2 py-1 rounded-md transition font-medium cursor-pointer';
const ST_ON = 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-bold';
const ST_OFF = 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100';
const META_CHIP = 'px-2 py-0.5 pae-panel rounded-md text-slate-600 dark:text-slate-300';
const HDR_ACT = 'pae-btn px-2.5 py-1 rounded-lg bg-slate-50 dark:bg-slate-950 font-semibold gap-1 disabled:opacity-60';
const WATCH_BTN = 'px-2.5 py-1 rounded-lg text-xs font-semibold transition inline-flex items-center gap-1 cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500';
const WATCH_ON = 'bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white';
const WATCH_OFF = 'bg-white dark:bg-slate-950 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-800 dark:text-slate-200 border border-slate-300 dark:border-slate-700';

function renderDossierKpiCard({ click, pressed, title, labelHtml, valueExpr, valueClass = 'text-lg sm:text-xl font-bold pae-text leading-tight', valueClassExpr = '', subExpr, subTitle = '' }) {
  return `<button type="button" @click="${click}" :aria-pressed="${pressed}" class="${KPI_BTN}" :class="(${pressed}) ? '${KPI_ON}' : '${KPI_OFF}'" title="${title}">
    ${labelHtml}
    <div class="${valueClass}"${valueClassExpr ? ` :class="${valueClassExpr}"` : ''} x-text="${valueExpr}"></div>
    <div class="text-[10px] pae-muted truncate max-w-full"${subTitle ? ` :title="${subTitle}"` : ''} x-text="${subExpr}"></div>
  </button>`;
}

export function getDomainsStudioHeaderHtml() {
  return `      <!-- Unified Compact Domain Identity Header -->
      <div class="pae-card p-3 flex flex-col gap-2">
        <div class="flex items-center justify-between flex-wrap gap-2.5">
          <div class="flex items-center gap-2.5 min-w-0 flex-wrap">
            <a :href="getBaseStudioPath()" href="/domains" @click="onCloseDossierLinkClick($event)" class="pae-btn px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-900 font-semibold gap-1 shrink-0" title="Return to Domain Leaderboard (Esc)">
              <i data-lucide="arrow-left" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i><span>Domains</span>
            </a>
            <template x-if="scopedFolderId && activeFolder && activeFolder.name">
              <span class="pae-badge px-2 py-0.5 rounded-md text-[11px] pae-num shrink-0" x-text="activeFolder.name"></span>
            </template>
            <template x-if="isOrganicDomain(dossierDomain)">
              <span class="w-7 h-7 rounded-lg bg-slate-100 dark:bg-slate-800 border pae-border text-slate-700 dark:text-slate-300 flex items-center justify-center shrink-0"><i data-lucide="layers" class="w-3.5 h-3.5" aria-hidden="true"></i></span>
            </template>
            <template x-if="!isOrganicDomain(dossierDomain)">
              <img :src="'https://www.google.com/s2/favicons?domain=' + encodeURIComponent(dossierDomain) + '&sz=32'" alt="" class="w-7 h-7 rounded-lg bg-slate-100 dark:bg-slate-800 shrink-0" loading="lazy" onerror="this.onerror=null; this.style.display='none'">
            </template>
            <div class="flex items-center gap-2.5 flex-wrap min-w-0">
              <h2 class="text-lg font-bold pae-text pae-num tracking-tight truncate" x-text="dossierDomain"></h2>
              <template x-if="isOrganicDomain(dossierDomain)">
                <span class="inline-flex items-center gap-1 text-xs pae-num text-slate-600 dark:text-slate-300 font-semibold"><span>Linkless Direct Uploads &middot; Organic / Linkless</span></span>
              </template>
              <template x-if="!isOrganicDomain(dossierDomain)">
                <div class="flex items-center gap-1.5 text-[11px] pae-num pae-muted flex-wrap">
                  <a :href="safeUrl('https://' + dossierDomain)" target="_blank" rel="noopener noreferrer" class="pae-text hover:underline font-medium inline-flex items-center gap-0.5"><span>Visit</span><i data-lucide="arrow-up-right" class="w-3 h-3" aria-hidden="true"></i></a>
                  <span aria-hidden="true">&middot;</span>
                  <a :href="safeUrl('https://www.similarweb.com/website/' + dossierDomain)" target="_blank" rel="noopener noreferrer" class="hover:text-slate-900 dark:hover:text-slate-100 hover:underline">Similarweb</a>
                  <span aria-hidden="true">&middot;</span>
                  <a :href="safeUrl('https://web.archive.org/web/*/' + dossierDomain)" target="_blank" rel="noopener noreferrer" class="hover:text-slate-900 dark:hover:text-slate-100 hover:underline">Wayback</a>
                  <span aria-hidden="true">&middot;</span>
                  <a :href="safeUrl('https://www.google.com/search?q=site%3A' + encodeURIComponent(dossierDomain))" target="_blank" rel="noopener noreferrer" class="hover:text-slate-900 dark:hover:text-slate-100 hover:underline">Google Site</a>
                </div>
              </template>
            </div>
          </div>

          <div class="flex items-center gap-1.5 flex-wrap">
            <template x-if="!isOrganicDomain(dossierDomain)">
              <button type="button" @click="refreshDossierFacts()" :disabled="refreshingDossierFacts || enrichingDomains[dossierDomain] || enrichingAds[dossierDomain]" class="${HDR_ACT}">
                <i data-lucide="refresh-cw" class="w-3.5 h-3.5 shrink-0" :class="{ 'animate-spin': refreshingDossierFacts || enrichingDomains[dossierDomain] || enrichingAds[dossierDomain] }" aria-hidden="true"></i>
                <span x-text="refreshingDossierFacts ? 'Refreshing...' : 'Refresh Facts'">Refresh Facts</span>
              </button>
            </template>
            <template x-if="!isOrganicDomain(dossierDomain) && hasCampaignsForPinning()">
              <button type="button" @click="handlePinDossierDomainClick()" :aria-pressed="isDossierDomainPinned()" class="${WATCH_BTN}" :class="isDossierDomainPinned() ? '${WATCH_ON}' : '${WATCH_OFF}'" :title="isDossierDomainPinned() ? 'Unpin domain from active campaign' : 'Pin domain to a campaign'">
                <i data-lucide="pin" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i>
                <span x-text="isDossierDomainPinned() ? 'Pinned' : 'Pin to Campaign'">Pin to Campaign</span>
              </button>
            </template>
            <template x-if="!isOrganicDomain(dossierDomain)">
              <button type="button" @click="toggleWatchlistDomain(dossierDomain)" :disabled="Boolean(watchlistBusy['domain:' + normalizeWatchDomain(dossierDomain)])" :aria-pressed="isDomainWatchlisted(dossierDomain)" class="${WATCH_BTN}" :class="isDomainWatchlisted(dossierDomain) ? '${WATCH_ON}' : '${WATCH_OFF}'">
                <span x-show="isDomainWatchlisted(dossierDomain)" class="inline-flex items-center"><i data-lucide="check" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i></span>
                <span x-show="!isDomainWatchlisted(dossierDomain)" class="inline-flex items-center"><i data-lucide="globe" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i></span>
                <span x-text="isDomainWatchlisted(dossierDomain) ? 'Domain Watchlisted' : '+ Watchlist Domain'">+ Watchlist Domain</span>
              </button>
            </template>
            <template x-if="hasVerifiedOfficialOwner(dossierData)">
              <div class="inline-flex items-center">
                <template x-if="!isCreatorPersonal(getVerifiedOfficialOwner(dossierData).username, dossierData, 'owner')">
                  <button type="button" @click="toggleWatchlistCreator(getVerifiedOfficialOwner(dossierData).username)" :disabled="Boolean(watchlistBusy['creator:' + normalizeWatchCreator(getVerifiedOfficialOwner(dossierData).username)])" :aria-pressed="isCreatorWatchlisted(getVerifiedOfficialOwner(dossierData).username)" class="${WATCH_BTN} pae-num" :class="isCreatorWatchlisted(getVerifiedOfficialOwner(dossierData).username) ? '${WATCH_ON}' : '${WATCH_OFF}'" title="Watch verified domain owner in Metrics Only mode">
                    <span x-show="isCreatorWatchlisted(getVerifiedOfficialOwner(dossierData).username)" class="inline-flex items-center"><i data-lucide="check" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i></span>
                    <span x-show="!isCreatorWatchlisted(getVerifiedOfficialOwner(dossierData).username)" class="inline-flex items-center"><i data-lucide="user" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i></span>
                    <span x-text="isCreatorWatchlisted(getVerifiedOfficialOwner(dossierData).username) ? ('Watching @' + getVerifiedOfficialOwner(dossierData).username) : ('+ Watch @' + getVerifiedOfficialOwner(dossierData).username)"></span>
                  </button>
                </template>
                <template x-if="isCreatorPersonal(getVerifiedOfficialOwner(dossierData).username, dossierData, 'owner')">
                  <span data-testid="dossier-owner-personal-guard" class="pae-badge rounded-lg px-2 py-1 text-[11px] font-sans">Personal Account</span>
                </template>
              </div>
            </template>
          </div>
        </div>

        <!-- Compact Age, Monetization & Verified Owner Badges -->
        <template x-if="dossierData?.summary?.is_organic_vault">
          <div class="flex items-center gap-1.5 flex-wrap pae-num text-[11px] pt-2 border-t border-slate-100 dark:border-slate-800">
            <span class="pae-badge px-2 py-0.5 rounded-md gap-1 text-[11px]"><i data-lucide="target" class="w-3 h-3 shrink-0" aria-hidden="true"></i><span>Organic / Linkless</span></span>
            <span class="pae-badge px-2 py-0.5 rounded-md text-[11px]"><span>0 Outbound Links &middot; Top Search Rankings</span></span>
            <span class="pae-badge px-2 py-0.5 rounded-md gap-1 text-[11px]"><i data-lucide="user" class="w-3 h-3 shrink-0" aria-hidden="true"></i><span x-text="(dossierData?.summary?.accounts_count || 0) + ' Organic Creators'"></span></span>
          </div>
        </template>
        <template x-if="!dossierData?.summary?.is_organic_vault">
          <div class="flex items-center gap-1.5 flex-wrap pae-num text-[11px] pt-2 border-t border-slate-100 dark:border-slate-800">
            <span class="pae-badge px-2 py-0.5 rounded-md gap-1 text-[11px]" :title="(dossierData?.age_info?.domain_created_at || dossierData?.age_info?.registered_at) ? 'Registered: ' + (dossierData.age_info.domain_created_at || dossierData.age_info.registered_at).slice(0, 10) : 'Domain Age'">
              <i data-lucide="sprout" class="w-3 h-3 shrink-0 pae-muted" aria-hidden="true"></i>
              <span x-text="dossierData?.age_info?.age_days != null ? formatDomainAge(dossierData.age_info.age_days) : (dossierData?.age_info?.lookup_status === 'failed' ? 'Registry Privacy Shielded' : 'Unverified Age')"></span>
            </span>
            <template x-if="dossierData?.age_info?.domain_created_at || dossierData?.age_info?.registered_at">
              <span class="${META_CHIP}"><span class="text-slate-400">Reg: </span><span class="font-semibold text-slate-800 dark:text-slate-200" x-text="(dossierData.age_info.domain_created_at || dossierData.age_info.registered_at).slice(0, 10)"></span></span>
            </template>
            <template x-if="dossierData?.age_info?.domain_expires_at || dossierData?.age_info?.expires_at">
              <span class="${META_CHIP}"><span class="text-slate-400">Exp: </span><span class="font-semibold text-slate-800 dark:text-slate-200" x-text="(dossierData.age_info.domain_expires_at || dossierData.age_info.expires_at).slice(0, 10)"></span></span>
            </template>
            <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[11px] font-semibold" :title="getUnifiedMonetizationChip(dossierData?.ad_info).title" :class="getUnifiedMonetizationChip(dossierData?.ad_info).class">
              <span class="w-1.5 h-1.5 rounded-full bg-current opacity-70" aria-hidden="true"></span><span x-text="getUnifiedMonetizationChip(dossierData?.ad_info).label"></span>
            </span>
            <template x-if="dossierData?.ad_info?.ad_manager_domain"><span class="${META_CHIP}"><span class="text-slate-400">Mgr: </span><span class="font-semibold pae-text" x-text="dossierData.ad_info.ad_manager_domain"></span></span></template>
            <template x-if="dossierData?.ad_info?.primary_pub_id"><span class="${META_CHIP}"><span class="text-slate-400">Pub: </span><span class="font-semibold text-slate-800 dark:text-slate-200" x-text="dossierData.ad_info.primary_pub_id"></span></span></template>
            <template x-if="hasValidAdNetworkSwitch(dossierData?.ad_info)">
              <span class="pae-badge px-2 py-0.5 rounded-md text-[11px] gap-1" :title="'Migrated from ' + dossierData.ad_info.previous_ad_network + ' to ' + (dossierData.ad_info.current_ad_network || '')">
                <span x-text="'Ex-' + capitalize(dossierData.ad_info.previous_ad_network)"></span>
                <span class="text-[10px] text-slate-400" x-text="dossierData?.ad_info?.switched_at ? '(' + dossierData.ad_info.switched_at.slice(0, 10) + ')' : ''"></span>
              </span>
            </template>
            <template x-if="hasVerifiedOfficialOwner(dossierData)">
              <span data-testid="dossier-verified-owner" class="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-400 dark:border-emerald-900 font-semibold flex-wrap">
                <span>Verified Owner &middot; Claimed</span>
                <a :href="getCreatorNavHref(getVerifiedOfficialOwner(dossierData).username, dossierData, 'owner')" :target="isCreatorExternalNav(getVerifiedOfficialOwner(dossierData).username, dossierData, 'owner') ? '_blank' : null" :rel="isCreatorExternalNav(getVerifiedOfficialOwner(dossierData).username, dossierData, 'owner') ? 'noopener noreferrer' : null" class="underline font-bold" x-text="'@' + getVerifiedOfficialOwner(dossierData).username"></a>
                <template x-if="isCreatorPersonal(getVerifiedOfficialOwner(dossierData).username, dossierData, 'owner')"><span class="pae-badge text-[10px] font-sans">Personal Account</span></template>
                <template x-if="!isCreatorPersonal(getVerifiedOfficialOwner(dossierData).username, dossierData, 'owner')"><button type="button" @click="openCreatorVisualFeed(getVerifiedOfficialOwner(dossierData).username, { domain: dossierDomain })" :aria-label="'Quick Peek 50 pins for @' + getVerifiedOfficialOwner(dossierData).username" class="px-1.5 py-0.2 rounded bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 border border-emerald-200 dark:border-emerald-900 text-[10px] font-sans font-semibold hover:bg-slate-100 dark:hover:bg-slate-800 transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">Quick Peek 50</button></template>
                <template x-if="canTrackCreatorInline(getVerifiedOfficialOwner(dossierData).username, dossierData, 'owner')"><button type="button" @click="handleTrackCreatorClick(getVerifiedOfficialOwner(dossierData).username, { domain: dossierDomain })" :disabled="Boolean(trackCreatorBusy[cleanHandle(getVerifiedOfficialOwner(dossierData).username).toLowerCase()])" class="px-1.5 py-0.2 rounded bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 text-[10px] font-sans font-semibold hover:opacity-90 transition cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">+ Track Creator</button></template>
              </span>
            </template>
            <template x-if="isSharedHostDomain(dossierData || dossierDomain)">
              <span data-testid="dossier-shared-host-badge" class="pae-badge px-2 py-0.5 rounded-md text-[11px]" title="Multi-tenant platform — no single official domain owner"><span>Shared Platform</span></span>
            </template>
          </div>
        </template>
      </div>

      <!-- 6 Tightened Interactive KPI Navigation Cards -->
      <div class="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2 pae-num">
        ${renderDossierKpiCard({
          click: "navigateDossierView('hub', 'pins', 'velocity')",
          pressed: "dossierTab === 'hub' && dossierSort === 'velocity'",
          title: 'Jump to Pins sorted by Total Daily Velocity',
          labelHtml: '<div class="text-[10px] pae-muted uppercase tracking-wider inline-flex items-center gap-1"><i data-lucide="trending-up" class="w-3 h-3 shrink-0" aria-hidden="true"></i><span>Total Daily Velocity</span></div>',
          valueExpr: 'formatVelocity(getDossierTotalDailyVelocity())',
          valueClass: 'text-lg sm:text-xl font-bold leading-tight',
          valueClassExpr: "(getDossierTotalDailyVelocity() != null && getDossierTotalDailyVelocity() > 0) ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-900 dark:text-slate-100'",
          subExpr: "formatSignedDelta(dossierData?.summary?.total_gains_7d) + ' (7d) · ' + formatSignedDelta(dossierData?.summary?.total_delta_saves_24h) + ' (24h)'"
        })}
        ${renderDossierKpiCard({
          click: "navigateDossierView('hub', 'articles', 'saves')",
          pressed: "dossierTab === 'hub' && dossierSort === 'saves'",
          title: 'Jump to Articles sorted by Total Saves',
          labelHtml: '<div class="text-[10px] pae-muted uppercase tracking-wider">Total Saves</div>',
          valueExpr: 'formatNumber(dossierData?.summary?.total_saves || 0)',
          subExpr: "formatNumber(dossierData?.summary?.total_repins || 0) + ' Repins · ' + formatNumber(dossierData?.summary?.total_shares || 0) + ' Shares'"
        })}
        ${renderDossierKpiCard({
          click: "navigateDossierView('hub', 'articles')",
          pressed: "dossierTab === 'hub' && dossierHubMode === 'articles'",
          title: 'View SERP & Content Hub grouped By Article',
          labelHtml: `<div class="text-[10px] pae-muted uppercase tracking-wider" x-text="dossierData?.summary?.is_organic_vault ? 'Upload Boards' : 'Top Articles'"></div>`,
          valueExpr: 'dossierData?.summary?.is_organic_vault ? formatNumber(dossierData?.summary?.upload_boards_count ?? dossierData?.money_urls?.length ?? 0) : formatNumber(dossierData?.summary?.unique_urls ?? dossierData?.money_urls?.length ?? 0)',
          subExpr: "dossierData?.summary?.is_organic_vault ? ('Niche board groups · ' + formatPinsPerUrl(dossierData?.summary?.pins_per_url, 'x')) : ((dossierData?.summary?.active_unique_urls_count || 0) + ' Active · ' + (dossierData?.summary?.vault_unique_urls_count || 0) + ' Vault · ' + formatPinsPerUrl(dossierData?.summary?.pins_per_url, 'x'))",
          subTitle: "dossierData?.summary?.pins_per_url == null ? 'Uploaded by user — no organic linked URLs' : (dossierData.summary.pins_per_url + 'x pins per URL')"
        })}
        ${renderDossierKpiCard({
          click: "navigateDossierView('hub', 'pins')",
          pressed: "dossierTab === 'hub' && dossierHubMode === 'pins'",
          title: 'View SERP & Content Hub grouped By Pin',
          labelHtml: '<div class="text-[10px] pae-muted uppercase tracking-wider">Domain Pins</div>',
          valueExpr: 'formatNumber(dossierData?.summary?.total_pins || 0)',
          subExpr: "formatNumber(dossierData?.summary?.active_pins_count || 0) + ' Active · ' + formatNumber(dossierData?.summary?.displaced_total_count || 0) + ' Vault'",
          subTitle: "'Age range: ' + formatAgeRange(dossierData?.summary?.min_pin_age_days, dossierData?.summary?.max_pin_age_days)"
        })}
        ${renderDossierKpiCard({
          click: "navigateDossierView('hub', 'keywords')",
          pressed: "dossierTab === 'hub' && dossierHubMode === 'keywords'",
          title: 'View SERP & Content Hub grouped By Keyword',
          labelHtml: '<div class="text-[10px] pae-muted uppercase tracking-wider">Keywords</div>',
          valueExpr: 'formatNumber(dossierData?.summary?.ranked_keywords_count || 0)',
          subExpr: "formatNumber(dossierData?.summary?.active_slots_count || 0) + ' Active · ' + formatNumber(dossierData?.summary?.displaced_slots_count || 0) + ' Vault'"
        })}
        ${renderDossierKpiCard({
          click: "navigateDossierView('accounts')",
          pressed: "dossierTab === 'accounts'",
          title: 'Inspect Associated Creators & Network',
          labelHtml: '<div class="text-[10px] pae-muted uppercase tracking-wider">Creators</div>',
          valueExpr: 'formatNumber(dossierData?.summary?.accounts_count || 0)',
          subExpr: "formatNumber(dossierData?.summary?.accounts_count || 0) + ' active creators'"
        })}
      </div>

      <!-- Unified Single Content Hub Toolbar (Tabs, Group-By, Status, Sort, Search & Copy) -->
      <div data-testid="dossier-unified-toolbar" class="pae-card p-2.5 flex items-center justify-between flex-wrap gap-2">
        <div class="flex items-center gap-2 flex-wrap">
          <div role="tablist" aria-label="Domain studio sections" class="flex items-center gap-1 flex-wrap">
            <button type="button" role="tab" :aria-selected="dossierTab === 'hub'" @click="navigateDossierView('hub')" class="${TAB_BTN}" :class="dossierTab === 'hub' ? '${TAB_ON}' : '${TAB_OFF}'"><i data-lucide="layers" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i><span>SERP &amp; Content Hub</span></button>
            <button type="button" role="tab" :aria-selected="dossierTab === 'accounts'" @click="navigateDossierView('accounts')" class="${TAB_BTN}" :class="dossierTab === 'accounts' ? '${TAB_ON}' : '${TAB_OFF}'">
              <i data-lucide="user" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i><span>Creators</span>
              <span class="px-1.5 py-0.2 rounded-full text-[10px] font-bold" :class="dossierTab === 'accounts' ? 'bg-white/20 text-white dark:bg-slate-900/20 dark:text-slate-900' : 'bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300'" x-text="dossierData?.accounts?.length || 0"></span>
            </button>
            <button type="button" role="tab" :aria-selected="dossierTab === 'visual_dna'" @click="navigateDossierView('visual_dna')" class="${TAB_BTN}" :class="dossierTab === 'visual_dna' ? '${TAB_ON}' : '${TAB_OFF}'"><i data-lucide="dna" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i><span>Visual DNA</span></button>
          </div>

          <template x-if="dossierTab === 'hub'">
            <div class="flex items-center gap-1.5 flex-wrap">
              <span class="h-4 w-px bg-slate-200 dark:bg-slate-800 hidden sm:inline-block" aria-hidden="true"></span>
              <div class="inline-flex pae-panel p-0.5 text-[11px] pae-num">
                <button type="button" @click="dossierHubMode = 'articles'; dossierArticlesPage = 1" class="${HUB_TAB}" :class="dossierHubMode === 'articles' ? '${HUB_ON}' : '${HUB_OFF}'"><i data-lucide="link" class="w-3 h-3 shrink-0" aria-hidden="true"></i><span x-text="(dossierData?.summary?.is_organic_vault ? 'By Board' : 'By Article') + ' (' + filteredDossierArticles().length + ')'"></span></button>
                <button type="button" @click="dossierHubMode = 'pins'; dossierPinsPage = 1" class="${HUB_TAB}" :class="dossierHubMode === 'pins' ? '${HUB_ON}' : '${HUB_OFF}'"><i data-lucide="target" class="w-3 h-3 shrink-0" aria-hidden="true"></i><span x-text="'By Pin (' + filteredDossierPins().length + ')'"></span></button>
                <button type="button" @click="dossierHubMode = 'keywords'; dossierKeywordsPage = 1" class="${HUB_TAB}" :class="dossierHubMode === 'keywords' ? '${HUB_ON}' : '${HUB_OFF}'"><i data-lucide="git-fork" class="w-3 h-3 shrink-0" aria-hidden="true"></i><span x-text="'By Keyword (' + filteredDossierKeywords().length + ')'"></span></button>
              </div>
              <div class="inline-flex rounded-lg border pae-border bg-slate-50 dark:bg-slate-950 p-0.5 text-[11px] pae-num">
                <button type="button" @click="dossierStatusFilter = 'all'; dossierPinsPage = 1; dossierArticlesPage = 1; dossierKeywordsPage = 1" class="${ST_TAB}" :class="dossierStatusFilter === 'all' ? '${ST_ON}' : '${ST_OFF}'">All</button>
                <button type="button" @click="dossierStatusFilter = 'active'; dossierPinsPage = 1; dossierArticlesPage = 1; dossierKeywordsPage = 1" class="${ST_TAB}" :class="dossierStatusFilter === 'active' ? '${ST_ON}' : '${ST_OFF}'">Active SERP</button>
                <button type="button" @click="dossierStatusFilter = 'displaced'; dossierPinsPage = 1; dossierArticlesPage = 1; dossierKeywordsPage = 1" class="${ST_TAB}" :class="dossierStatusFilter === 'displaced' ? '${ST_ON}' : '${ST_OFF}'">Displaced</button>
              </div>
            </div>
          </template>
        </div>

        <div class="flex items-center gap-1.5 flex-wrap min-w-0">
          <template x-if="dossierTab === 'hub'">
            <select x-model="dossierSort" aria-label="Sort dossier items by" class="pae-input pae-num rounded-lg bg-slate-50 dark:bg-slate-950 px-2 py-1 text-[11px] cursor-pointer">
              <option value="saves">Sort: Highest Saves</option>
              <option value="velocity">Sort: Highest Total Daily Velocity</option>
              <option value="gains_7d">Sort: Highest 7d Gains</option>
              <option value="age_asc">Sort: Newest Pin</option>
              <option value="age_desc">Sort: Oldest Pin</option>
              <option value="multiplier">Sort: Highest Multiplier</option>
              <option value="rank">Sort: Best SERP Rank</option>
            </select>
          </template>
          <template x-if="dossierTab === 'hub' && dossierHubMode === 'articles' && paginatedDossierArticles().length > 0">
            <button type="button" @click="toggleAllArticlesExpand()" class="${HDR_ACT} pae-num text-[11px]"><i data-lucide="chevrons-up-down" class="w-3 h-3 shrink-0" aria-hidden="true"></i><span x-text="areAllArticlesExpanded() ? 'Collapse All' : 'Expand All'"></span></button>
          </template>
          <template x-if="dossierTab === 'hub' && dossierHubMode === 'keywords' && paginatedDossierKeywords().length > 0">
            <button type="button" @click="toggleAllKeywordsExpand()" class="${HDR_ACT} pae-num text-[11px]"><i data-lucide="chevrons-up-down" class="w-3 h-3 shrink-0" aria-hidden="true"></i><span x-text="areAllKeywordsExpanded() ? 'Collapse All' : 'Expand All'"></span></button>
          </template>
          <div x-show="dossierTab !== 'visual_dna'" class="relative w-44 sm:w-52">
            <input type="text" x-model="dossierSearch" placeholder="Search studio..." aria-label="Search in domain studio" class="pae-input pae-num w-full rounded-lg bg-slate-50 dark:bg-slate-950 px-2.5 py-1 pr-7 text-[11px]">
            <template x-if="dossierSearch"><button type="button" @click="dossierSearch = ''" aria-label="Clear studio search" class="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"><i data-lucide="x" class="w-3.5 h-3.5" aria-hidden="true"></i></button></template>
          </div>
          <template x-if="!dossierData?.summary?.is_organic_vault">
            <button type="button" @click="copyAllArticleUrls()" class="${HDR_ACT} pae-num text-[11px]" title="Copy all discovered article URLs"><i data-lucide="clipboard-list" class="w-3 h-3 shrink-0" aria-hidden="true"></i><span>Copy URLs</span></button>
          </template>
          <button type="button" @click="copyAllKeywords()" class="${HDR_ACT} pae-num text-[11px]" title="Copy all ranked keywords"><i data-lucide="clipboard-list" class="w-3 h-3 shrink-0" aria-hidden="true"></i><span>Copy Keywords</span></button>
        </div>
      </div>`;
}
