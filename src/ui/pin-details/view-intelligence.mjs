/**
 * Pin Details UI — Tab 1: Intelligence Asymmetric Bento
 * (`src/ui/pin-details/view-intelligence.mjs`, <= 340 LOC)
 *
 * Row 1 (xl:grid-cols-12 -> 7 / 5): Creator & Dual Attribution Card (`data-testid="creator-db-metrics"`) + Domain Summary Card.
 * Row 2 (xl:grid-cols-12 -> 6 / 6): Untruncated SEO & Signals + Reactions leaf.
 * Single-button-per-intent, Personal Account 50-pin preview hiding, Zero-404 enrollment gating, and `Removed · 404` tombstones.
 */

import { renderPdIcon } from '../shared/svg-icons.mjs';
import { renderCreatorActionBar, renderCreatorAttributionCard } from '../shared/ssr-primitives.mjs';

const REACTION_CELLS = [
  ['heart', 'love', 'Love'],
  ['lightbulb', 'idea', 'Idea'],
  ['smile', 'haha', 'Haha'],
  ['sparkles', 'wow', 'Wow'],
  ['check-circle-2', 'good_try', 'Tried']
];

function renderIntelligenceSeoAndReactionsRow() {
  const reactionCellsHtml = REACTION_CELLS.map(([icon, key, label]) => `
                    <div class="py-2.5 px-1.5">
                      <i data-lucide="${icon}" class="w-3.5 h-3.5 mx-auto pd-m" aria-hidden="true"></i>
                      <div class="font-mono tabular-nums font-bold pd-i text-xs mt-1" x-text="getReactionCount('${key}')"></div>
                      <div class="text-[9.5px] uppercase tracking-wider pd-m">${label}</div>
                    </div>`).join('');

  return `
            <!-- ROW 2 LEFT (6/12): COMPACT NON-EMPTY-ONLY SEO & SIGNALS (Untruncated 100-Tag Fidelity) -->
            <section data-testid="pin-seo-signals" class="xl:col-span-6 p-5 pd-card space-y-3 text-xs">
              <div class="flex items-center justify-between border-b pd-div pb-2">
                <span class="pd-lbl">SEO &amp; Signals</span>
              </div>

              <div class="space-y-2 text-[11.5px]">
                <template x-if="typeof dossier?.seo?.is_indexed_google === 'boolean' || dossier?.seo?.noindex_reason">
                  <div class="flex items-center justify-between gap-2 flex-wrap" data-testid="pin-seo-indexing">
                    <span class="pd-m shrink-0">Search Indexing</span>
                    <div class="flex items-center gap-1.5 flex-wrap justify-end">
                      <template x-if="typeof dossier?.seo?.is_indexed_google === 'boolean'">
                        <span class="pd-pill font-mono" :class="dossier.seo.is_indexed_google ? 'pd-ok' : 'chip-rose text-rose-600 dark:text-rose-400'" x-text="dossier.seo.is_indexed_google ? 'Google Indexed' : 'Noindex'"></span>
                      </template>
                      <template x-if="dossier?.seo?.noindex_reason">
                        <span class="font-mono text-[10.5px] pd-m" x-text="decodeText(dossier.seo.noindex_reason)"></span>
                      </template>
                    </div>
                  </div>
                </template>
                <template x-if="dossier?.seo?.seo_title">
                  <div>
                    <div class="pd-lbl">Distinct SEO Title</div>
                    <div class="pd-i font-medium mt-0.5" x-text="decodeText(dossier.seo.seo_title)"></div>
                  </div>
                </template>
                <template x-if="dossier?.seo?.seo_description">
                  <div>
                    <div class="pd-lbl">Distinct SEO Description</div>
                    <p class="pd-m mt-0.5 leading-relaxed break-words whitespace-pre-line" x-text="decodeText(dossier.seo.seo_description)"></p>
                  </div>
                </template>
                <template x-if="dossier?.creative?.tracked_link">
                  <div class="flex items-center justify-between gap-2">
                    <span class="pd-m shrink-0">Tracked Link</span>
                    <a :href="safeUrl(dossier.creative.tracked_link)" target="_blank" rel="noopener noreferrer" class="font-mono pd-i hover:underline truncate" x-text="dossier.creative.tracked_link.replace(/^https?:\\/\\//i, '')"></a>
                  </div>
                </template>
                <template x-if="dossier?.seo?.canonical_url">
                  <div class="flex items-center justify-between gap-2">
                    <span class="pd-m shrink-0">Canonical URL</span>
                    <span class="font-mono pd-i truncate" x-text="dossier.seo.canonical_url"></span>
                  </div>
                </template>
                <template x-if="(dossier?.seo?.related_interests || []).length > 0">
                  <div>
                    <div class="flex items-center gap-1.5 mb-1">
                      <span class="pd-lbl">Related Interests</span>
                      <span class="pd-pill font-mono tabular-nums text-[9.5px]" x-text="(dossier?.seo?.related_interests || []).length"></span>
                    </div>
                    <div class="flex flex-wrap gap-1 max-h-52 overflow-y-auto pr-0.5">
                      <template x-for="(rel, ri) in (dossier?.seo?.related_interests || [])" :key="ri">
                        <span class="pd-pill" x-text="formatInterestName(rel)"></span>
                      </template>
                    </div>
                  </div>
                </template>
                <template x-if="(dossier?.seo?.visual_objects || []).length > 0">
                  <div>
                    <div class="flex items-center gap-1.5 mb-1">
                      <span class="pd-lbl">Detected Visual Objects</span>
                      <span class="pd-pill font-mono tabular-nums text-[9.5px]" x-text="(dossier?.seo?.visual_objects || []).length"></span>
                    </div>
                    <div class="flex flex-wrap gap-1 max-h-52 overflow-y-auto pr-0.5">
                      <template x-for="(obj, oi) in (dossier?.seo?.visual_objects || [])" :key="oi">
                        <span class="pd-pill" x-text="formatVisualObject(obj)"></span>
                      </template>
                    </div>
                  </div>
                </template>
                <template x-if="!hasNonEmptySeo()">
                  <div class="text-[11px] pd-m">No distinct SEO overrides or visual object signals recorded beyond the primary creative fields.</div>
                </template>
              </div>
            </section>

            <!-- ROW 2 RIGHT (6/12): ENGAGEMENT & REACTIONS (Single-Responsibility) -->
            <section class="xl:col-span-6 p-5 pd-card flex flex-col justify-between gap-4 text-xs">
              <div class="space-y-3">
                <div class="flex items-center justify-between gap-2 border-b pd-div pb-2">
                  <span class="pd-lbl">Engagement &amp; Reactions</span>
                  <template x-if="dossier?.creative?.pin_share_of_article_saves != null">
                    <span class="pd-pill pd-ok font-mono tabular-nums text-[10px]" x-text="formatNon100Pct(dossier.creative.pin_share_of_article_saves, dossier?.creative?.save_count, dossier?.creative?.url_global_saves) + ' Share of Article Saves'"></span>
                  </template>
                </div>

                <div class="pd-well overflow-hidden">
                  <div class="grid grid-cols-5 divide-x divide-slate-200 dark:divide-slate-800 text-center">${reactionCellsHtml}
                  </div>
                </div>

                <template x-if="dossier?.creative?.pin_share_of_article_saves != null">
                  <div class="pd-well px-3 py-2.5 flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums">
                    <span class="pd-m">Pin Share of Article Saves</span>
                    <span class="font-bold pd-i" x-text="formatNon100Pct(dossier.creative.pin_share_of_article_saves, dossier?.creative?.save_count, dossier?.creative?.url_global_saves) + ' (' + formatNumber(dossier?.creative?.save_count) + ' / ' + formatNumber(dossier?.creative?.url_global_saves) + ')'"></span>
                  </div>
                </template>
              </div>
            </section>`;
}

export function getPinDetailsIntelligenceHtml() {
  const redBadge = 'pd-pill chip-rose text-rose-600 dark:text-rose-400 shrink-0';
  const shieldIc = renderPdIcon('shield', 'w-3 h-3 shrink-0');
  const metricCells = [
    ['Total audience', 'total_audience', 'delta_reach_24h'],
    ['Impressions', 'impressions', 'delta_views_24h'],
    ['Followers', 'follower_count', 'delta_followers_24h'],
    ['Total pins', 'total_pins', 'delta_pins_24h']
  ].map(([lbl, key, dk]) => `<div class="p-3"><div class="pd-lbl">${lbl}</div><div class="text-base font-bold font-mono tabular-nums pd-i mt-0.5" x-text="formatCreatorMetric(dossier?.creator_summary?.${key})"></div><div class="text-[10.5px] font-mono tabular-nums mt-0.5" :class="(dossier?.creator_summary?.${dk}||0)>0?'pd-pos':'pd-m'" x-text="formatSignedDelta(dossier?.creator_summary?.${dk},' 24h')"></div></div>`).join('');

  const savedByCardHtml = renderCreatorAttributionCard({
    roleLabel: 'Saved by',
    roleBadgeClass: 'pd-lbl',
    avatarExpr: 'getSavedByAvatarUrl()',
    displayNameExpr: 'getSavedByDisplayName()',
    handleExpr: 'getSavedByUsername()',
    containerClass: 'space-y-2 text-xs',
    badgesHtml: `<template x-if="isSavedByPersonalAccount()"><span data-testid="personal-account-badge" class="pd-pill">Personal Account</span></template>
      <template x-if="isSavedByRemoved404()"><span data-testid="saved-by-removed-404-badge" class="${redBadge}" :title="getSavedByRemovedAt() ? ('Removed ' + formatShortDate(getSavedByRemovedAt())) : 'Account returned 404'" x-text="formatRemoved404Badge(getSavedByRemovedAt())"></span></template>
      <template x-if="getOfficialDomainOwner() && !hasDistinctOfficialDomainOwner()"><span class="pd-pill pd-ok">${shieldIc}<span>Official Domain Owner · Claimed</span></span></template>
      <template x-if="!isSavedByPersonalAccount() && _creatorSummaryMatchesSaver() && dossier?.creator_summary?.is_verified_merchant"><span class="pd-pill">Verified</span></template>
      <template x-if="!isSavedByPersonalAccount() || isCreatorWatchlisted"><span class="pd-pill font-mono uppercase tracking-wider" :class="dossier?.creator_summary?.watchlist_status === 'full_sweep' ? 'pd-pri' : ''" x-text="formatWatchlistStatusLabel(dossier?.creator_summary?.watchlist_status)"></span></template>`,
    metaHtml: `<template x-if="dossier?.creative?.is_repin && getCuratorUsername() && getCuratorUsername() !== getOriginCreatorUsername() && getCuratorUsername() !== getSavedByUsername()">
        <span class="font-mono pd-m">Curated by <a :href="canOpenCreatorStudioFor(getCuratorUsername()) ? getCreatorProfileUrlFor(getCuratorUsername()) : externalPinterestProfileUrl(getCuratorUsername())" :target="canOpenCreatorStudioFor(getCuratorUsername()) ? null : '_blank'" :rel="canOpenCreatorStudioFor(getCuratorUsername()) ? null : 'noopener noreferrer'" class="pd-i hover:underline" x-text="'@' + getCuratorUsername()"></a></span>
      </template>
      <template x-if="_creatorSummaryMatchesSaver() && dossier?.creator_summary?.website_url">
        <a :href="safeUrl(dossier.creator_summary.website_url)" target="_blank" rel="noopener noreferrer" class="font-mono pd-m hover:underline inline-flex items-center gap-1 truncate max-w-[200px]" x-text="dossier.creator_summary.website_domain || dossier.creator_summary.website_url.replace(/^https?:\\/\\//i, '')"></a>
      </template>`,
    actionBarHtml: `<template x-if="getSavedByUsername()">${renderCreatorActionBar({
      handleExpr: 'getSavedByUsername()',
      isPersonalExpr: 'isSavedByPersonalAccount()',
      isTrackedExpr: 'isSavedByTracked()',
      canStudioExpr: 'canOpenCreatorStudioFor(getSavedByUsername())',
      isWatchlistedExpr: 'isCreatorWatchlisted',
      watchlistBusyExpr: 'isHandleWatchlistBusy(getSavedByUsername())',
      quickPeekClick: 'openCreatorVisualFeed(getSavedByUsername(), { pinId: pinId, domain: getPinDomain() })',
      trackClick: 'openTrackCreatorModal(getSavedByUsername(), { domain: getPinDomain() })',
      watchlistClick: 'toggleCreatorWatchlist(getSavedByUsername())',
      studioHrefExpr: 'getCreatorProfileUrlFor(getSavedByUsername())',
      externalHrefExpr: 'externalPinterestProfileUrl(getSavedByUsername())',
      btnClass: 'pd-btn pd-btn-m pd-f',
      primaryBtnClass: 'pd-btn pd-pri pd-f',
      trackTestId: 'saved-by-track-creator-btn',
      watchlistTestId: 'saved-by-watchlist-btn'
    })}</template>`
  });

  const originCardHtml = renderCreatorAttributionCard({
    roleLabel: 'Origin Creator',
    roleBadgeClass: 'pd-pill font-semibold',
    testId: 'origin-creator-card',
    containerClass: 'pd-well p-3 space-y-2 text-xs',
    displayNameExpr: "getDistinctOriginCreator()?.full_name || ('@' + getDistinctOriginCreator()?.username)",
    handleExpr: 'getDistinctOriginCreator()?.username',
    badgesHtml: `<template x-if="!getDistinctOriginCreator()?.is_personal_account && getDistinctOriginCreator()?.is_verified_merchant"><span class="pd-pill">Verified Merchant</span></template>
      <template x-if="getDistinctOriginCreator()?.is_personal_account"><span data-testid="origin-creator-personal-badge" class="pd-pill">Personal Account</span></template>
      <template x-if="getDistinctOriginCreator()?.is_removed_404"><span data-testid="origin-creator-removed-404-badge" class="${redBadge}" :title="getDistinctOriginCreator()?.removed_at ? ('Removed ' + formatShortDate(getDistinctOriginCreator().removed_at)) : 'Account returned 404'" x-text="formatRemoved404Badge(getDistinctOriginCreator()?.removed_at)"></span></template>`,
    metaHtml: `<template x-if="getDistinctOriginCreator()?.follower_count != null"><span class="font-mono tabular-nums pd-m" x-text="formatNumber(getDistinctOriginCreator().follower_count) + ' followers'"></span></template>`,
    actionBarHtml: renderCreatorActionBar({
      handleExpr: 'getDistinctOriginCreator()?.username',
      isPersonalExpr: 'getDistinctOriginCreator()?.is_personal_account',
      isTrackedExpr: 'canOpenCreatorStudioFor(getDistinctOriginCreator()?.username)',
      canStudioExpr: 'canOpenCreatorStudioFor(getDistinctOriginCreator()?.username)',
      isWatchlistedExpr: 'isHandleWatchlisted(getDistinctOriginCreator()?.username)',
      watchlistBusyExpr: 'isHandleWatchlistBusy(getDistinctOriginCreator()?.username)',
      quickPeekClick: 'openCreatorVisualFeed(getDistinctOriginCreator().username, { pinId: pinId, domain: getPinDomain() })',
      trackClick: 'openTrackCreatorModal(getDistinctOriginCreator().username, { domain: getPinDomain() })',
      watchlistClick: 'toggleCreatorWatchlist(getDistinctOriginCreator().username)',
      studioHrefExpr: 'getCreatorProfileUrlFor(getDistinctOriginCreator().username)',
      externalHrefExpr: 'externalPinterestProfileUrl(getDistinctOriginCreator().username)',
      btnClass: 'pd-btn pd-btn-m pd-f',
      primaryBtnClass: 'pd-btn pd-pri pd-f',
      trackTestId: 'origin-creator-track-creator-btn'
    })
  });

  const ownerCardHtml = renderCreatorAttributionCard({
    roleLabel: 'Official Domain Owner · Claimed',
    roleBadgeClass: 'pd-pill pd-ok',
    testId: 'official-domain-owner-card',
    containerClass: 'pd-em p-3 space-y-2 text-xs',
    displayNameExpr: "getOfficialDomainOwner()?.full_name || ('@' + getOfficialDomainOwner()?.username)",
    handleExpr: 'getOfficialDomainOwner()?.username',
    badgesHtml: `<template x-if="!getOfficialDomainOwner()?.is_personal_account && getOfficialDomainOwner()?.is_verified_merchant"><span class="pd-pill">Verified Merchant</span></template>
      <template x-if="getOfficialDomainOwner()?.is_personal_account"><span data-testid="official-owner-personal-badge" class="pd-pill">Personal Account</span></template>
      <template x-if="isOfficialDomainOwnerRemoved404()"><span data-testid="official-owner-removed-404-badge" class="${redBadge}" :title="getOfficialDomainOwnerRemovedAt() ? ('Removed ' + formatShortDate(getOfficialDomainOwnerRemovedAt())) : 'Account returned 404'" x-text="formatRemoved404Badge(getOfficialDomainOwnerRemovedAt())"></span></template>`,
    metaHtml: `<template x-if="getOfficialDomainOwner()?.follower_count != null"><span class="font-mono tabular-nums pd-m" x-text="formatNumber(getOfficialDomainOwner().follower_count) + ' followers'"></span></template>
      <template x-if="getPinDomain()"><span class="font-mono pd-pos truncate" x-text="getPinDomain()"></span></template>`,
    actionBarHtml: renderCreatorActionBar({
      handleExpr: 'getOfficialDomainOwner()?.username',
      isPersonalExpr: 'getOfficialDomainOwner()?.is_personal_account',
      isTrackedExpr: 'canOpenCreatorStudioFor(getOfficialDomainOwner().username)',
      canStudioExpr: 'canOpenCreatorStudioFor(getOfficialDomainOwner().username)',
      isWatchlistedExpr: 'isHandleWatchlisted(getOfficialDomainOwner().username)',
      watchlistBusyExpr: 'isHandleWatchlistBusy(getOfficialDomainOwner().username)',
      quickPeekClick: 'openCreatorVisualFeed(getOfficialDomainOwner().username, { pinId: pinId, domain: getPinDomain() })',
      trackClick: 'openTrackCreatorModal(getOfficialDomainOwner().username, { domain: getPinDomain() })',
      watchlistClick: 'toggleCreatorWatchlist(getOfficialDomainOwner().username)',
      studioHrefExpr: 'getCreatorProfileUrlFor(getOfficialDomainOwner().username)',
      externalHrefExpr: 'externalPinterestProfileUrl(getOfficialDomainOwner().username)',
      btnClass: 'pd-btn pd-btn-m pd-f',
      primaryBtnClass: 'pd-btn pd-pri pd-f',
      trackTestId: 'official-owner-track-creator-btn',
      watchlistTestId: 'official-owner-watchlist-btn'
    })
  });

  return `
        <!-- TAB 1: INTELLIGENCE ASYMMETRIC BENTO -->
        <div id="pin-panel-intelligence" role="tabpanel" aria-labelledby="pin-tab-intelligence" x-show="activeTab === 'intelligence'" class="space-y-4">
          <div class="grid grid-cols-1 xl:grid-cols-12 gap-4">

            <!-- ROW 1 LEFT (7/12): CREATOR & DUAL ATTRIBUTION BENTO CARD -->
            <section data-testid="creator-db-metrics" class="xl:col-span-7 p-5 pd-card flex flex-col justify-between gap-4 text-xs">
              <div class="space-y-3">
                ${savedByCardHtml}
                <template x-if="hasDistinctOriginCreator()">${originCardHtml}</template>
                <template x-if="hasDistinctOfficialDomainOwner()">${ownerCardHtml}</template>
              </div>

              <template x-if="_creatorSummaryMatchesSaver() && dossier?.creator_summary?.bio">
                <p class="text-xs pd-m leading-relaxed line-clamp-2" x-text="decodeText(dossier.creator_summary.bio)"></p>
              </template>

              <template x-if="isSavedByTracked() && !isSavedByPersonalAccount()">
                <div class="space-y-3">
                  <div class="pd-well overflow-hidden"><div class="grid grid-cols-2 sm:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-slate-200 dark:divide-slate-800">${metricCells}</div></div>
                  <div class="flex items-center justify-between gap-2 flex-wrap text-[11px] font-mono tabular-nums pd-m pt-1 border-t pd-div">
                    <span>Workspace pins: <strong class="pd-i" x-text="formatNumber(dossier?.creator_summary?.workspace_held_pins ?? 0)"></strong> held · <strong class="pd-i" x-text="formatNumber(dossier?.creator_summary?.workspace_tracked_pins ?? 0)"></strong> tracked</span>
                    <span class="flex items-center gap-3 flex-wrap">
                      <template x-if="dossier?.creator_summary?.pin_saves_velocity_24h != null"><span>24h Vel: <strong class="pd-i" x-text="formatNumber(dossier.creator_summary.pin_saves_velocity_24h) + '/d'"></strong></span></template>
                      <template x-if="dossier?.creator_summary?.total_boards != null"><span>Boards: <strong class="pd-i" x-text="formatNumber(dossier.creator_summary.total_boards)"></strong></span></template>
                      <template x-if="dossier?.creator_summary?.following_count != null"><span>Following: <strong class="pd-i" x-text="formatNumber(dossier.creator_summary.following_count)"></strong></span></template>
                    </span>
                  </div>
                </div>
              </template>

              <template x-if="!isSavedByTracked() && isSavedByPersonalAccount()">
                <div class="pd-well p-3.5 text-[11px] pd-m"><span class="font-semibold pd-i">Personal Account</span> — Personal Pinterest profiles are excluded from commercial tracking and 50-pin preview; open directly on Pinterest.</div>
              </template>

              <template x-if="!isSavedByTracked() && !isSavedByPersonalAccount()">
                <div class="rounded-xl border border-dashed pd-div bg-slate-50/70 dark:bg-slate-950/50 p-3.5 text-[11px] pd-m"><span class="font-semibold pd-i">Creator Not Tracked in Workspace</span> — Use + Track Creator to enroll in a campaign or + Watchlist to monitor metrics.</div>
              </template>
            </section>

            <!-- ROW 1 RIGHT (5/12): DOMAIN SUMMARY BENTO CARD -->
            <section class="xl:col-span-5 p-5 pd-card flex flex-col justify-between gap-4 text-xs">
              <template x-if="dossier?.domain_summary?.is_linkless">
                <div class="h-full flex flex-col justify-between gap-4">
                  <div class="flex items-center justify-between gap-2"><span class="pd-lbl">Domain Intelligence</span><span class="pd-pill font-mono uppercase">Linkless</span></div>
                  <div class="pd-well p-4 space-y-1.5">
                    <div class="flex items-center gap-2 text-sm font-semibold pd-i"><i data-lucide="image" class="w-4 h-4 pd-m" aria-hidden="true"></i><span>Uploaded by user</span></div>
                    <p class="text-[11px] pd-m leading-relaxed">Native Pinterest upload with no external destination URL. Domain rollup, WHOIS age, and ad network signals do not apply.</p>
                  </div>
                  <div class="text-[11px] pd-m font-mono">Outbound domain: None</div>
                </div>
              </template>

              <template x-if="!dossier?.domain_summary?.is_linkless">
                <div class="space-y-3.5">
                  <div class="flex items-start justify-between gap-2 flex-wrap">
                    <div class="min-w-0">
                      <div class="flex items-center gap-1.5 flex-wrap">
                        <span class="pd-lbl">Domain Intelligence</span>
                        <template x-if="getOfficialDomainOwner()"><span class="pd-pill pd-ok">Claimed</span></template>
                        <template x-if="isPinDomainSharedHost()"><span class="pd-pill">Shared Platform</span></template>
                      </div>
                      <a :href="getDomainProfileUrl()" :target="hasDomainDossier() ? null : '_blank'" :rel="hasDomainDossier() ? null : 'noopener noreferrer'" class="text-sm font-bold font-mono pd-i hover:underline block truncate mt-0.5" :title="hasDomainDossier() ? ('Open Domain Studio for ' + getPinDomain()) : ('Visit ' + getPinDomain())" x-text="dossier?.domain_summary?.clean_domain || getPinDomain()"></a>
                    </div>
                    <div class="flex items-center gap-1.5 shrink-0 flex-wrap">
                      <button type="button" data-testid="domain-enrich-action" @click="enrichPinDomain(Boolean(dossier?.domain_summary?.facts))" :disabled="isEnrichingDomain" :title="dossier?.domain_summary?.facts ? 'Refresh WHOIS and ads.txt facts' : 'Enrich domain WHOIS and ads.txt facts'" class="pd-btn pd-btn-m pd-f disabled:opacity-50" x-text="isEnrichingDomain ? 'Enriching...' : (dossier?.domain_summary?.facts ? 'Refresh' : 'Enrich')"></button>
                      <button type="button" @click="toggleDomainWatchlist(getPinDomain())" :disabled="isDomainWatchlistBusy" :aria-pressed="isDomainWatchlisted ? 'true' : 'false'" :class="isDomainWatchlisted ? 'pd-pri' : 'pd-btn-m'" class="pd-btn pd-f disabled:opacity-50" x-text="isDomainWatchlistBusy ? 'Saving...' : (isDomainWatchlisted ? 'Watching' : '+ Watchlist')"></button>
                      <template x-if="hasDomainDossier()"><a :href="getDomainProfileUrl()" class="pd-btn pd-f"><span>Studio</span><i data-lucide="external-link" class="w-3 h-3 shrink-0" aria-hidden="true"></i></a></template>
                      <template x-if="!hasDomainDossier()"><a :href="getExternalDomainUrl()" target="_blank" rel="noopener noreferrer" class="pd-btn pd-f" title="Visit external destination"><span>Visit</span><i data-lucide="external-link" class="w-3 h-3 shrink-0" aria-hidden="true"></i></a></template>
                    </div>
                  </div>

                  <template x-if="dossier?.creative?.destination_url || dossier?.creative?.url_global_saves != null">
                    <div class="space-y-1 text-[11px] pd-well px-3 py-2">
                      <template x-if="dossier?.creative?.destination_url">
                        <div class="flex items-center justify-between gap-2">
                          <a :href="safeUrl(dossier.creative.destination_url)" target="_blank" rel="noopener noreferrer" class="font-mono pd-i hover:underline truncate" :title="dossier.creative.destination_url" x-text="dossier.creative.destination_url.replace(/^https?:\\/\\//i, '')"></a>
                          <button type="button" @click="copyUrl(dossier.creative.destination_url)" class="text-[10.5px] font-semibold pd-m hover:underline shrink-0 cursor-pointer pd-f rounded px-1" aria-label="Copy destination URL">Copy</button>
                        </div>
                      </template>
                      <template x-if="dossier?.creative?.url_global_saves != null">
                        <div class="flex items-center justify-between gap-2 font-mono tabular-nums text-[10.5px] pd-m">
                          <span>Article saves: <strong class="pd-i" x-text="formatNumber(dossier.creative.url_global_saves)"></strong></span>
                          <template x-if="Number(computeViralityRatio()) >= 5.0"><span class="pd-pill" x-text="computeViralityRatio() + 'x URL ratio'"></span></template>
                        </div>
                      </template>
                    </div>
                  </template>

                  <div class="pd-well overflow-hidden">
                    <div class="grid grid-cols-3 divide-x divide-slate-200 dark:divide-slate-800">
                      <div class="p-2.5"><div class="pd-lbl">WS Pins</div><div class="text-sm font-bold font-mono tabular-nums pd-i mt-0.5" x-text="formatNumber(dossier?.domain_summary?.total_pins)"></div></div>
                      <div class="p-2.5"><div class="pd-lbl">Active SERP</div><div class="text-sm font-bold font-mono tabular-nums pd-i mt-0.5" x-text="formatNumber(dossier?.domain_summary?.active_serp_pins)"></div></div>
                      <div class="p-2.5"><div class="pd-lbl">Saves/d</div><div class="text-sm font-bold font-mono tabular-nums pd-i mt-0.5" x-text="dossier?.domain_summary?.daily_saves_velocity != null ? formatNumber(dossier.domain_summary.daily_saves_velocity) : '—'"></div></div>
                    </div>
                  </div>

                  <template x-if="dossier?.domain_summary?.facts">
                    <div class="space-y-1.5 pt-1 border-t pd-div text-[11px]">
                      <div class="flex items-center justify-between gap-2"><span class="pd-m">Domain Age</span><span class="font-mono tabular-nums font-medium pd-i" x-text="formatDomainAge(dossier.domain_summary.facts)"></span></div>
                      <div class="flex items-center justify-between gap-2"><span class="pd-m">Ad Network</span><span class="font-mono font-medium pd-i truncate" x-text="dossier.domain_summary.facts.ad_network || 'unchecked'"></span></div>
                      <template x-if="dossier.domain_summary.facts.ad_manager_domain || dossier.domain_summary.facts.ads_txt_status">
                        <div class="flex items-center justify-between gap-2"><span class="pd-m">ads.txt</span><span class="font-mono pd-m truncate" x-text="[dossier.domain_summary.facts.ads_txt_status, dossier.domain_summary.facts.ad_manager_domain].filter(Boolean).join(' · ')"></span></div>
                      </template>
                    </div>
                  </template>
                  <template x-if="!dossier?.domain_summary?.facts">
                    <div class="pt-2 border-t pd-div text-[11px] pd-m">WHOIS and ads.txt facts not yet enriched. Use Enrich above to populate.</div>
                  </template>
                </div>
              </template>
            </section>
            ${renderIntelligenceSeoAndReactionsRow()}
          </div>
        </div>
  `;
}
