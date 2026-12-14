/**
 * Domain Studio Header — Breadcrumb, Identity + Watchlist CTA, Metadata, KPIs & Tabs
 * (`src/ui/domains/domains-studio-header.mjs`)
 */

const KPI_BTN = 'text-center pae-card p-3.5 flex flex-col items-center gap-1 transition hover:border-slate-400 dark:hover:border-slate-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 cursor-pointer';
const KPI_ON = 'border-slate-900 dark:border-slate-100 ring-1 ring-slate-900/15 dark:ring-slate-100/20';
const KPI_OFF = 'border-slate-200 dark:border-slate-800';
const TAB_BTN = 'px-3.5 py-1.5 rounded-xl text-xs font-semibold pae-num transition inline-flex items-center gap-1.5 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500';
const TAB_ON = 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shadow-2xs';
const TAB_OFF = 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800';
const META_CHIP = 'px-2.5 py-1 pae-panel rounded-lg text-slate-600 dark:text-slate-300';
const HDR_ACT = 'pae-btn px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-950 font-semibold gap-1 disabled:opacity-60';

function renderDossierKpiCard({ click, pressed, title, labelHtml, valueExpr, valueClass = 'text-2xl font-bold pae-text', valueClassExpr = '', subExpr, subTitle = '' }) {
  return `<button type="button" @click="${click}" :aria-pressed="${pressed}" class="${KPI_BTN}" :class="(${pressed}) ? '${KPI_ON}' : '${KPI_OFF}'" title="${title}">
    ${labelHtml}
    <div class="${valueClass}"${valueClassExpr ? ` :class="${valueClassExpr}"` : ''} x-text="${valueExpr}"></div>
    <div class="text-[11px] pae-muted truncate max-w-full"${subTitle ? ` :title="${subTitle}"` : ''} x-text="${subExpr}"></div>
  </button>`;
}

export function getDomainsStudioHeaderHtml() {
  return `      <!-- Compact Studio Breadcrumb & Escape Bar -->
      <div class="flex items-center justify-between flex-wrap gap-3 pb-2 border-b pae-border">
        <div class="flex items-center gap-2.5 text-xs pae-num">
          <button type="button" @click="closeDossier()" class="pae-btn px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-900 font-semibold" title="Return to Domain Leaderboard (Esc)">
            <i data-lucide="arrow-left" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i><span>Back to Leaderboard</span>
          </button>
          <span class="text-slate-300 dark:text-slate-700" aria-hidden="true">|</span>
          <nav aria-label="Domain studio breadcrumb" class="flex items-center gap-1.5 pae-muted">
            <a :href="getBaseStudioPath()" href="/domains" @click="onCloseDossierLinkClick($event)" class="hover:text-slate-900 dark:hover:text-slate-100 inline-flex items-center gap-1 transition"><i data-lucide="globe" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i><span>Domains</span></a>
            <template x-if="scopedFolderId && activeFolder && activeFolder.name">
              <span class="inline-flex items-center gap-1.5"><span class="text-slate-300 dark:text-slate-700" aria-hidden="true">/</span><span class="text-slate-700 dark:text-slate-300 font-semibold" x-text="activeFolder.name"></span></span>
            </template>
          </nav>
        </div>
        <button type="button" @click="closeDossier()" class="pae-btn px-2.5 py-1.5 rounded-lg bg-slate-100 dark:bg-slate-900 font-semibold gap-1" title="Close Studio (Esc)" aria-label="Close Studio"><span>Esc</span><i data-lucide="x" class="w-3.5 h-3.5" aria-hidden="true"></i></button>
      </div>

      <!-- Domain Identity & Action Strip -->
      <div class="pae-card p-4 sm:p-5 flex flex-col gap-3.5">
        <div class="flex items-center justify-between flex-wrap gap-4">
          <div class="flex items-center gap-3.5 min-w-0">
            <template x-if="isOrganicDomain(dossierDomain)">
              <span class="w-9 h-9 rounded-xl bg-slate-100 dark:bg-slate-800 border pae-border text-slate-700 dark:text-slate-300 flex items-center justify-center shrink-0"><i data-lucide="layers" class="w-4 h-4" aria-hidden="true"></i></span>
            </template>
            <template x-if="!isOrganicDomain(dossierDomain)">
              <img :src="'https://www.google.com/s2/favicons?domain=' + encodeURIComponent(dossierDomain) + '&sz=32'" alt="" class="w-9 h-9 rounded-xl bg-slate-100 dark:bg-slate-800 shrink-0" loading="lazy" onerror="this.onerror=null; this.style.display='none'">
            </template>
            <div class="flex items-center gap-3 flex-wrap min-w-0">
              <h2 class="text-xl font-bold pae-text pae-num tracking-tight truncate" x-text="dossierDomain"></h2>
              <template x-if="isOrganicDomain(dossierDomain)">
                <span class="inline-flex items-center gap-1 text-xs pae-num text-slate-600 dark:text-slate-300 font-semibold"><span>Linkless Direct Uploads &middot; Organic / Linkless</span></span>
              </template>
              <template x-if="!isOrganicDomain(dossierDomain)">
                <div class="flex items-center gap-2 text-xs pae-num pae-muted flex-wrap">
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

          <div class="flex items-center gap-2 flex-wrap">
            <template x-if="!isOrganicDomain(dossierDomain)">
              <button type="button" @click="toggleWatchlistDomain(dossierDomain)" :disabled="Boolean(watchlistBusy['domain:' + normalizeWatchDomain(dossierDomain)])" :aria-pressed="isDomainWatchlisted(dossierDomain)"
                      class="px-3 py-1.5 rounded-lg text-xs font-semibold transition inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                      :class="isDomainWatchlisted(dossierDomain) ? 'bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white' : 'bg-white dark:bg-slate-950 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-800 dark:text-slate-200 border border-slate-300 dark:border-slate-700'">
                <span x-show="isDomainWatchlisted(dossierDomain)" class="inline-flex items-center"><i data-lucide="check" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i></span>
                <span x-show="!isDomainWatchlisted(dossierDomain)" class="inline-flex items-center"><i data-lucide="plus" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i></span>
                <span x-text="isDomainWatchlisted(dossierDomain) ? 'Watchlisted' : 'Watchlist'"></span>
              </button>
            </template>
            <template x-if="!isOrganicDomain(dossierDomain)">
              <div class="flex items-center gap-2">
                <button type="button" @click="recheckAgeForDossier()" :disabled="enrichingDomains[dossierDomain]" class="${HDR_ACT}"><i data-lucide="refresh-cw" class="w-3.5 h-3.5 shrink-0" :class="{ 'animate-spin': enrichingDomains[dossierDomain] }" aria-hidden="true"></i><span x-text="enrichingDomains[dossierDomain] ? 'Checking...' : 'Re-check Age'">Re-check Age</span></button>
                <button type="button" @click="recheckAdsForDossier()" :disabled="enrichingAds[dossierDomain]" class="${HDR_ACT}"><i data-lucide="refresh-cw" class="w-3.5 h-3.5 shrink-0" :class="{ 'animate-spin': enrichingAds[dossierDomain] }" aria-hidden="true"></i><span x-text="enrichingAds[dossierDomain] ? 'Scanning...' : 'Re-scan ads.txt'">Re-scan ads.txt</span></button>
              </div>
            </template>
          </div>
        </div>

        <!-- Metadata Chips Row -->
        <template x-if="dossierData?.summary?.is_organic_vault">
          <div class="flex items-center gap-2 flex-wrap pae-num text-xs pt-3 border-t border-slate-100 dark:border-slate-800">
            <span class="pae-badge px-2.5 py-1 rounded-lg gap-1.5 text-xs"><i data-lucide="target" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i><span>Organic / Linkless</span></span>
            <span class="pae-badge px-2.5 py-1 rounded-lg text-xs"><span>0 Outbound Links &middot; Top Search Rankings</span></span>
            <span class="pae-badge px-2.5 py-1 rounded-lg gap-1.5 text-xs"><i data-lucide="user" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i><span x-text="(dossierData?.summary?.accounts_count || 0) + ' Organic Creators'"></span></span>
          </div>
        </template>
        <template x-if="!dossierData?.summary?.is_organic_vault">
          <div class="flex items-center gap-2 flex-wrap pae-num text-xs pt-3 border-t border-slate-100 dark:border-slate-800">
            <span class="pae-badge px-2.5 py-1 rounded-lg gap-1.5 text-xs" :title="(dossierData?.age_info?.domain_created_at || dossierData?.age_info?.registered_at) ? 'Registered: ' + (dossierData.age_info.domain_created_at || dossierData.age_info.registered_at).slice(0, 10) : 'Domain Age'">
              <i data-lucide="sprout" class="w-3.5 h-3.5 shrink-0 pae-muted" aria-hidden="true"></i>
              <span x-text="dossierData?.age_info?.age_days != null ? formatDomainAge(dossierData.age_info.age_days) : (dossierData?.age_info?.lookup_status === 'failed' ? 'Registry Privacy Shielded' : 'Unverified Age')"></span>
            </span>
            <template x-if="dossierData?.age_info?.domain_created_at || dossierData?.age_info?.registered_at">
              <span class="${META_CHIP}"><span class="text-slate-400">Reg: </span><span class="font-semibold text-slate-800 dark:text-slate-200" x-text="(dossierData.age_info.domain_created_at || dossierData.age_info.registered_at).slice(0, 10)"></span></span>
            </template>
            <template x-if="dossierData?.age_info?.domain_expires_at || dossierData?.age_info?.expires_at">
              <span class="${META_CHIP}"><span class="text-slate-400">Expires: </span><span class="font-semibold text-slate-800 dark:text-slate-200" x-text="(dossierData.age_info.domain_expires_at || dossierData.age_info.expires_at).slice(0, 10)"></span></span>
            </template>
            <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-xs font-semibold" :title="getUnifiedMonetizationChip(dossierData?.ad_info).title" :class="getUnifiedMonetizationChip(dossierData?.ad_info).class">
              <span class="w-1.5 h-1.5 rounded-full bg-current opacity-70" aria-hidden="true"></span><span x-text="getUnifiedMonetizationChip(dossierData?.ad_info).label"></span>
            </span>
            <template x-if="dossierData?.ad_info?.ad_manager_domain"><span class="${META_CHIP}"><span class="text-slate-400">Manager: </span><span class="font-semibold pae-text" x-text="dossierData.ad_info.ad_manager_domain"></span></span></template>
            <template x-if="dossierData?.ad_info?.primary_pub_id"><span class="${META_CHIP}"><span class="text-slate-400">Pub ID: </span><span class="font-semibold text-slate-800 dark:text-slate-200" x-text="dossierData.ad_info.primary_pub_id"></span></span></template>
            <template x-if="hasValidAdNetworkSwitch(dossierData?.ad_info)">
              <span class="pae-badge px-2.5 py-1 rounded-lg text-xs gap-1" :title="'Migrated from ' + dossierData.ad_info.previous_ad_network + ' to ' + (dossierData.ad_info.current_ad_network || '')">
                <span x-text="'Ex-' + capitalize(dossierData.ad_info.previous_ad_network)"></span>
                <span class="text-[10px] text-slate-400" x-text="dossierData?.ad_info?.switched_at ? '(' + dossierData.ad_info.switched_at.slice(0, 10) + ')' : ''"></span>
              </span>
            </template>

            <template x-if="hasVerifiedOfficialOwner(dossierData)">
              <span data-testid="dossier-verified-owner" class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-400 dark:border-emerald-900 font-semibold flex-wrap">
                <span>Verified Owner &middot; Claimed</span>
                <a :href="getCreatorNavHref(getVerifiedOfficialOwner(dossierData).username, dossierData, 'owner')" :target="isCreatorExternalNav(getVerifiedOfficialOwner(dossierData).username, dossierData, 'owner') ? '_blank' : null" :rel="isCreatorExternalNav(getVerifiedOfficialOwner(dossierData).username, dossierData, 'owner') ? 'noopener noreferrer' : null" class="underline font-bold" x-text="'@' + getVerifiedOfficialOwner(dossierData).username"></a>
                <template x-if="isCreatorPersonal(getVerifiedOfficialOwner(dossierData).username, dossierData, 'owner')"><span class="pae-badge text-[10px] font-sans">Personal Account</span></template>
                <template x-if="!isCreatorPersonal(getVerifiedOfficialOwner(dossierData).username, dossierData, 'owner')"><button type="button" @click="openCreatorVisualFeed(getVerifiedOfficialOwner(dossierData).username, { domain: dossierDomain })" :aria-label="'Quick Peek 50 pins for @' + getVerifiedOfficialOwner(dossierData).username" class="px-1.5 py-0.5 rounded bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 border border-emerald-200 dark:border-emerald-900 text-[10px] font-sans font-semibold hover:bg-slate-100 dark:hover:bg-slate-800 transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">Quick Peek 50</button></template>
                <template x-if="!isCreatorPersonal(getVerifiedOfficialOwner(dossierData).username, dossierData, 'owner')">
                  <button type="button" @click="toggleWatchlistCreator(getVerifiedOfficialOwner(dossierData).username)" :disabled="Boolean(watchlistBusy['creator:' + normalizeWatchCreator(getVerifiedOfficialOwner(dossierData).username)])" :aria-pressed="isCreatorWatchlisted(getVerifiedOfficialOwner(dossierData).username)" class="px-1.5 py-0.5 rounded border text-[10px] font-sans font-semibold transition cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500" :class="isCreatorWatchlisted(getVerifiedOfficialOwner(dossierData).username) ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100' : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 border-emerald-200 dark:border-emerald-900 hover:bg-slate-100 dark:hover:bg-slate-800'" x-text="isCreatorWatchlisted(getVerifiedOfficialOwner(dossierData).username) ? 'Watchlisted' : '+ Watchlist'"></button>
                </template>
                <template x-if="canTrackCreatorInline(getVerifiedOfficialOwner(dossierData).username, dossierData, 'owner')"><button type="button" @click="handleTrackCreatorClick(getVerifiedOfficialOwner(dossierData).username, { domain: dossierDomain })" :disabled="Boolean(trackCreatorBusy[cleanHandle(getVerifiedOfficialOwner(dossierData).username).toLowerCase()])" class="px-1.5 py-0.5 rounded bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 text-[10px] font-sans font-semibold hover:opacity-90 transition cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">+ Track Creator</button></template>
              </span>
            </template>

            <template x-if="isSharedHostDomain(dossierData || dossierDomain)">
              <span data-testid="dossier-shared-host-badge" class="pae-badge px-2.5 py-1 rounded-lg text-xs" title="Multi-tenant platform — no single official domain owner"><span>Shared Platform</span></span>
            </template>
          </div>
        </template>
      </div>

      <!-- 6 Smart Interactive KPI Navigation Cards -->
      <div class="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 pae-num">
        ${renderDossierKpiCard({
          click: "navigateDossierView('hub', 'pins', 'velocity')",
          pressed: "dossierTab === 'hub' && dossierSort === 'velocity'",
          title: 'Jump to Pins sorted by Total Daily Velocity',
          labelHtml: '<div class="text-[10px] pae-muted uppercase tracking-wider inline-flex items-center gap-1"><i data-lucide="trending-up" class="w-3 h-3 shrink-0" aria-hidden="true"></i><span>Total Daily Velocity</span></div>',
          valueExpr: 'formatVelocity(getDossierTotalDailyVelocity())',
          valueClass: 'text-2xl font-bold',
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

      <!-- 3-Tab Studio Navigation & Global Search/Copy Bar -->
      <div class="pae-card p-3.5 flex items-center justify-between flex-wrap gap-3">
        <div role="tablist" aria-label="Domain studio sections" class="flex items-center gap-1.5 flex-wrap">
          <button type="button" role="tab" :aria-selected="dossierTab === 'hub'" @click="navigateDossierView('hub')" class="${TAB_BTN}" :class="dossierTab === 'hub' ? '${TAB_ON}' : '${TAB_OFF}'"><i data-lucide="layers" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i><span>SERP &amp; Content Hub</span></button>
          <button type="button" role="tab" :aria-selected="dossierTab === 'accounts'" @click="navigateDossierView('accounts')" class="${TAB_BTN}" :class="dossierTab === 'accounts' ? '${TAB_ON}' : '${TAB_OFF}'">
            <i data-lucide="user" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i><span>Creators</span>
            <span class="px-1.5 py-0.2 rounded-full text-[10px] font-bold" :class="dossierTab === 'accounts' ? 'bg-white/20 text-white dark:bg-slate-900/20 dark:text-slate-900' : 'bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300'" x-text="dossierData?.accounts?.length || 0"></span>
          </button>
          <button type="button" role="tab" :aria-selected="dossierTab === 'visual_dna'" @click="navigateDossierView('visual_dna')" class="${TAB_BTN}" :class="dossierTab === 'visual_dna' ? '${TAB_ON}' : '${TAB_OFF}'"><i data-lucide="dna" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i><span>Visual DNA</span></button>
        </div>

        <div class="flex items-center gap-2 flex-wrap min-w-0">
          <div x-show="dossierTab !== 'visual_dna'" class="relative min-w-[200px] max-w-xs">
            <input type="text" x-model="dossierSearch" placeholder="Search articles, pins, keywords, creators..." aria-label="Search in domain studio" class="pae-input pae-num w-full rounded-lg bg-slate-50 dark:bg-slate-950 px-3 py-1.5 pr-7">
            <template x-if="dossierSearch"><button type="button" @click="dossierSearch = ''" aria-label="Clear studio search" class="absolute right-2 top-1.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"><i data-lucide="x" class="w-3.5 h-3.5" aria-hidden="true"></i></button></template>
          </div>
          <template x-if="!dossierData?.summary?.is_organic_vault">
            <button type="button" @click="copyAllArticleUrls()" class="${HDR_ACT} pae-num" title="Copy all discovered article URLs"><i data-lucide="clipboard-list" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i><span>Copy URLs</span></button>
          </template>
          <button type="button" @click="copyAllKeywords()" class="${HDR_ACT} pae-num" title="Copy all ranked keywords"><i data-lucide="clipboard-list" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i><span>Copy Keywords</span></button>
        </div>
      </div>`;
}
