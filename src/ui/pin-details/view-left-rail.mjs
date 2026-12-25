/**
 * Pin Details UI — Left Visual Asset Canvas, Corner Tech Specs, 50/50 Sync Row & Unified Provenance Passport
 * (`src/ui/pin-details/view-left-rail.mjs`, < 270 LOC)
 */

import { renderPdIcon } from '../shared/svg-icons.mjs';
import { renderIcon } from '../shared/pae-icon.mjs';

export function getPinDetailsLeftRailHtml() {
  const iconBtnCls = 'pae-icon-btn h-7 w-7 rounded-lg disabled:opacity-50';
  const cornerBtnCls = 'pae-icon-btn h-8 w-8 bg-white/95 dark:bg-slate-900/95 backdrop-blur-md shadow-sm';
  return `
    <div class="w-full md:w-[300px] lg:w-[340px] max-w-sm mx-auto md:mx-0 shrink-0 space-y-4 md:sticky md:top-20 self-start">

      <!-- Creative Image Canvas + Compact Corner Controls + 50/50 Sync Row -->
      <div class="pd-card flex flex-col">
        <div class="relative w-full">
          <div class="w-full aspect-[2/3] max-h-[500px] rounded-t-2xl overflow-hidden flex items-center justify-center" :style="'background-color: ' + safeColor(dossier?.creative?.dominant_color, '#e2e8f0')">
            <img :src="resolveHdImageUrl(dossier?.creative?.image_url)" :alt="decodeText(dossier?.creative?.alt_text || dossier?.creative?.title || ('Pin ' + pinId))" @load="onImageLoad($event)" @error="if (window.handlePinImgError) { window.handlePinImgError($el); } else if ($el.src !== (dossier?.creative?.image_url || '')) { $el.src = (dossier?.creative?.image_url || ''); }" loading="lazy" class="w-full h-full object-cover transition-transform duration-300 hover:scale-105" />
          </div>

          <div class="absolute top-2.5 right-2.5 z-20 flex items-center gap-1.5">
            <div class="relative" @mouseenter="openTechSpecsPopover()" @mouseleave="closeTechSpecsPopoverIfNotPinned()" @keydown.escape="closeTechSpecsPopover()" @click.outside="closeTechSpecsPopover()">
              <button type="button" @click="toggleTechSpecsPopover()" @focus="openTechSpecsPopover()" :aria-expanded="techSpecsOpen ? 'true' : 'false'" aria-controls="pin-tech-specs-popover" aria-label="Technical specs" title="Technical specs" class="${cornerBtnCls}">
                ${renderIcon('info', 'w-3.5 h-3.5')}
              </button>
              <div id="pin-tech-specs-popover" role="region" aria-label="Technical specifications" x-show="techSpecsOpen" x-cloak class="absolute right-0 mt-1.5 w-60 z-30 p-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-xl space-y-2 text-[11px]">
                <div class="pd-lbl border-b pd-div pb-1.5">Technical Specs</div>
                <div class="flex items-center justify-between gap-2">
                  <span class="pd-m">Media Format</span>
                  <span class="font-mono tabular-nums text-slate-800 dark:text-slate-200" x-text="getMediaFormatLabel()"></span>
                </div>
                <div class="flex items-center justify-between gap-2">
                  <span class="pd-m">Resolution &amp; Aspect</span>
                  <span class="font-mono tabular-nums text-slate-700 dark:text-slate-300" x-text="getResolutionRatioText()"></span>
                </div>
                <div class="flex items-center justify-between gap-2">
                  <span class="pd-m">Dominant Color</span>
                  <div class="inline-flex items-center gap-1.5 font-mono text-slate-800 dark:text-slate-200">
                    <span class="w-3.5 h-3.5 rounded-sm border border-slate-300 dark:border-slate-600 shrink-0" :style="'background-color: ' + safeColor(dossier?.creative?.dominant_color, '#94a3b8')"></span>
                    <span x-text="safeColor(dossier?.creative?.dominant_color, '#94a3b8')"></span>
                  </div>
                </div>
              </div>
            </div>
            <button type="button" @click="downloadHdAsset(dossier?.creative?.image_url, { pinId, notifyOnError: true })" aria-label="Download HD image" title="Download HD image" class="${cornerBtnCls}">
              ${renderIcon('download', 'w-3.5 h-3.5')}
            </button>
          </div>
        </div>

        <!-- Unified Parallel Sync Live Pin Button (PinResource + Public Preview + URL Global Saves) -->
        <div class="p-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/80 rounded-b-2xl">
          <button type="button" @click="triggerLiveDeepSync()" :disabled="isSyncing || dossier?.creative?.is_deleted === true" class="w-full pae-btn-pri h-9 px-3 shadow-xs disabled:opacity-50" :title="dossier?.creative?.is_deleted ? 'Pin removed on Pinterest (404)' : 'Sync live metrics, annotations, and article saves in parallel'">
            ${renderIcon('refresh-cw', 'w-3.5 h-3.5 shrink-0', `:class="isSyncing ? 'animate-spin' : ''"`)}
            <span class="truncate" x-text="isSyncing ? 'Syncing Live Pin...' : 'Sync Live Pin'">Sync Live Pin</span>
          </button>
        </div>
      </div>

      <!-- Unified Pin Provenance Passport -->
      <div class="p-4 sm:p-5 pd-card space-y-3 text-xs">
        <div class="border-b pd-div pb-2.5 flex items-start justify-between gap-2">
          <div class="min-w-0">
            <div class="text-[11px] font-semibold uppercase tracking-wider pd-m">Pin Provenance</div>
            <div class="flex items-center gap-1 mt-0.5 min-w-0">
              <span class="font-mono tabular-nums text-[11px] font-semibold text-slate-800 dark:text-slate-200 truncate" :title="'#' + pinId">#<span x-text="pinId"></span></span>
              <button type="button" @click="copyPinId()" :aria-label="pinIdCopied ? 'Pin ID copied' : ('Copy Pin ID #' + pinId)" :title="pinIdCopied ? 'Copied!' : 'Copy Pin ID'" class="inline-flex h-5 w-5 items-center justify-center rounded-md text-slate-500 hover:text-slate-900 hover:bg-slate-100 dark:text-slate-400 dark:hover:text-white dark:hover:bg-slate-800 transition cursor-pointer shrink-0 pd-f">
                ${renderPdIcon('copy', 'w-3 h-3', 'x-show="!pinIdCopied"')}
                ${renderPdIcon('check', 'w-3 h-3 text-emerald-600 dark:text-emerald-400', 'x-show="pinIdCopied" x-cloak')}
              </button>
            </div>
          </div>

          <!-- 3 Compact Side-by-Side Icon-Only Actions: Watchlist | Open on Pinterest | Remove -->
          <div class="inline-flex items-center gap-1 shrink-0" role="toolbar" aria-label="Pin quick actions">
            <button type="button" @click="savePinToWatchlist()" :disabled="v4WatchlistBusy" :aria-pressed="isWatchlisted ? 'true' : 'false'" :data-watchlisted="isWatchlisted ? 'true' : 'false'" :aria-label="isWatchlisted ? 'Remove pin from Watchlist' : 'Add pin to Watchlist'" :title="isWatchlisted ? 'Remove pin from Watchlist' : 'Add pin to Watchlist'" :class="isWatchlisted ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100' : ''" class="${iconBtnCls}">
              <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" :fill="isWatchlisted ? 'currentColor' : 'none'" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><use href="#pd-bookmark"/></svg>
            </button>
            <a :href="'https://www.pinterest.com/pin/' + encodeURIComponent(pinId) + '/'" target="_blank" rel="noopener noreferrer" aria-label="Open pin on Pinterest" title="Open pin on Pinterest" class="${iconBtnCls}">
              ${renderPdIcon('ext', 'w-3.5 h-3.5')}
            </a>
            <button type="button" @click="requestPurgePin()" :disabled="isDeleting" aria-label="Remove pin from workspace" title="Remove pin from workspace" class="${iconBtnCls} hover:bg-rose-50 hover:text-rose-700 hover:border-rose-200 dark:hover:bg-rose-950/60 dark:hover:text-rose-400 dark:hover:border-rose-900">
              ${renderPdIcon('trash', 'w-3.5 h-3.5')}
            </button>
          </div>
        </div>

        <div class="flex items-start justify-between gap-2">
          <span class="pd-m shrink-0">Published</span>
          <div class="text-right font-mono tabular-nums min-w-0">
            <div class="font-semibold pd-i" x-text="formatPublishedUtc()"></div>
            <template x-if="dossier?.creative?.created_at_pinterest">
              <div class="text-[10.5px] pd-m" x-text="formatStrictUniversalAge() + ' old'"></div>
            </template>
          </div>
        </div>

        <div class="flex items-center justify-between gap-2">
          <span class="pd-m shrink-0">Creation Method</span>
          <span class="px-2 py-0.5 rounded-md text-[10.5px] font-semibold border" :class="getCreationMethodBadgeClass()" x-text="formatPinCreationMethod(dossier?.creative)"></span>
        </div>

        <div class="flex items-center justify-between gap-2">
          <span class="pd-m shrink-0">Image Signature</span>
          <template x-if="dossier?.creative?.image_signature">
            <button type="button" @click="copyText(dossier.creative.image_signature, 'Image Signature')" class="font-mono tabular-nums text-[11px] text-slate-700 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white inline-flex items-center gap-1 cursor-pointer pd-f rounded px-1" aria-label="Copy image signature hash" :title="dossier.creative.image_signature">
              <span x-text="(dossier.creative.image_signature || '').slice(0, 12) + '...'"></span>
              ${renderPdIcon('copy', 'w-3 h-3 pd-m')}
            </button>
          </template>
          <template x-if="!dossier?.creative?.image_signature"><span class="font-mono pd-m">&mdash;</span></template>
        </div>

        <div class="flex items-center justify-between gap-2 border-t pd-div pt-2.5">
          <span class="pd-m shrink-0">Origin</span>
          <div class="flex items-center gap-1.5 flex-wrap justify-end">
            <span class="pd-pill font-semibold" :class="(!dossier?.creative?.is_repin && dossier?.creative?.is_canonical_root !== false) ? 'pd-ok' : ''" x-text="(!dossier?.creative?.is_repin && dossier?.creative?.is_canonical_root !== false) ? 'Original' : 'Repin'"></span>
            <template x-if="dossier?.creative?.root_pin_id">
              <a :href="dossier?.creative?.canonical_has_dossier === true ? pinDossierHref(dossier.creative.root_pin_id) : externalPinterestPinUrl(dossier.creative.root_pin_id)" :target="dossier?.creative?.canonical_has_dossier === true ? null : '_blank'" :rel="dossier?.creative?.canonical_has_dossier === true ? null : 'noopener noreferrer'" class="font-mono text-[10.5px] text-slate-700 dark:text-slate-300 hover:underline pd-f rounded px-1" x-text="'Root #' + dossier.creative.root_pin_id"></a>
            </template>
            <template x-if="!dossier?.creative?.root_pin_id && dossier?.creative?.earliest_sibling_pin_id">
              <a :href="pinDossierHref(dossier.creative.earliest_sibling_pin_id)" class="font-mono text-[10.5px] text-slate-700 dark:text-slate-300 hover:underline pd-f rounded px-1" x-text="'Earliest Sibling #' + dossier.creative.earliest_sibling_pin_id"></a>
            </template>
          </div>
        </div>

        <div class="flex items-center justify-between gap-2">
          <span class="pd-m shrink-0">Outbound</span>
          <span class="pd-pill font-semibold" :class="(!dossier?.creative?.is_linkless && dossier?.creative?.destination_url) ? 'pd-ok' : ''" x-text="(!dossier?.creative?.is_linkless && dossier?.creative?.destination_url) ? 'Direct Link' : 'Linkless'"></span>
        </div>

        <div class="flex items-center justify-between gap-2">
          <span class="pd-m shrink-0">Verified Root</span>
          <span class="pd-pill font-semibold" :class="dossier?.creative?.root_age_verified ? 'pd-ok' : ''" x-text="dossier?.creative?.root_age_verified ? 'Verified' : 'Unverified'"></span>
        </div>

        <div class="flex items-start justify-between gap-2 border-t pd-div pt-2.5">
          <span class="pd-m shrink-0">Board</span>
          <div class="text-right min-w-0">
            <template x-if="dossier?.creative?.board_name && dossier?.creative?.board_url">
              <a :href="safeUrl(dossier.creative.board_url)" target="_blank" rel="noopener noreferrer" class="font-semibold text-slate-800 dark:text-slate-200 hover:underline block truncate" x-text="decodeText(dossier.creative.board_name)"></a>
            </template>
            <template x-if="dossier?.creative?.board_name && !dossier?.creative?.board_url">
              <span class="font-semibold text-slate-800 dark:text-slate-200 block truncate" x-text="decodeText(dossier.creative.board_name)"></span>
            </template>
            <template x-if="!dossier?.creative?.board_name"><span class="pd-m font-mono">&mdash;</span></template>
            <template x-if="dossier?.creative?.board_pin_count">
              <div class="text-[10px] pd-m font-mono tabular-nums" x-text="formatNumber(dossier.creative.board_pin_count) + ' pins in board'"></div>
            </template>
          </div>
        </div>

        <div class="flex items-center justify-between gap-2 border-t pd-div pt-2.5">
          <span class="pd-m shrink-0">Dominant Color</span>
          <div class="inline-flex items-center gap-1.5 font-mono text-[11px] text-slate-800 dark:text-slate-200">
            <span class="w-3.5 h-3.5 rounded-sm border border-slate-300 dark:border-slate-600 shrink-0" :style="'background-color: ' + safeColor(dossier?.creative?.dominant_color, '#94a3b8')"></span>
            <span x-text="safeColor(dossier?.creative?.dominant_color, '#94a3b8')"></span>
          </div>
        </div>

        <div class="grid grid-cols-2 gap-2.5 border-t pd-div pt-2.5 text-[11px]">
          <div>
            <div class="pd-lbl">Pin Indexed</div>
            <div class="font-mono tabular-nums text-slate-800 dark:text-slate-200 mt-0.5" x-text="formatShortDate(dossier?.creative?.first_discovered_at)"></div>
          </div>
          <div class="text-right">
            <div class="pd-lbl">Last Synced</div>
            <div class="font-mono tabular-nums text-slate-800 dark:text-slate-200 mt-0.5" x-text="formatShortDate(dossier?.creative?.last_scraped_at)"></div>
          </div>
        </div>
        <template x-if="dossier?.dual_serp?.last_crawled_at">
          <div class="flex items-center justify-between gap-2 text-[11px]">
            <span class="pd-lbl">SERP Crawled</span>
            <span class="font-mono tabular-nums text-slate-800 dark:text-slate-200" x-text="formatShortDate(dossier?.dual_serp?.last_crawled_at)"></span>
          </div>
        </template>

        <!-- Full Untruncated Campaign Provenance (All Campaigns, Dual-SERP Keywords, Newborn Surface, Related Seed Parents) -->
        <div class="border-t pd-div pt-2.5 space-y-2.5" data-testid="pin-campaign-provenance">
          <div class="flex items-center justify-between gap-2">
            <div class="flex items-center gap-1.5">
              <span class="pd-lbl">Campaign Provenance</span>
              <template x-if="uniqueTrackedCampaigns.length > 0">
                <span class="pd-pill font-mono tabular-nums text-[9.5px]" x-text="uniqueTrackedCampaigns.length"></span>
              </template>
            </div>
            <button type="button" @click="openV4CampaignModal()" :aria-pressed="isInCampaign ? 'true' : 'false'" :data-in-campaign="isInCampaign ? 'true' : 'false'" :aria-label="uniqueTrackedCampaigns.length > 0 ? 'Manage campaign memberships' : 'Assign pin to campaigns'" title="Assign campaigns or queue graph crawl seeds" class="pd-btn pd-btn-m pd-f">
              ${renderPdIcon('folder', 'w-3 h-3 shrink-0')}
              <span x-text="uniqueTrackedCampaigns.length > 0 ? 'Manage' : 'Assign'"></span>
            </button>
          </div>

          <template x-if="uniqueTrackedCampaigns.length > 0">
            <div class="flex flex-wrap gap-1.5">
              <template x-for="tc in uniqueTrackedCampaigns" :key="tc.folder_id + '-' + (tc.source_type || 'tracked')">
                <a :href="'/campaigns/' + tc.folder_id" class="pd-btn pd-btn-m pd-f font-medium max-w-full flex-wrap text-left">
                  <span class="w-1.5 h-1.5 rounded-full bg-slate-500 dark:bg-slate-400 shrink-0"></span>
                  <span class="break-words" x-text="decodeText(tc.folder_name || ('Campaign #' + tc.folder_id))"></span>
                  <span class="font-mono text-[9.5px] uppercase pd-m shrink-0" x-text="formatCampaignSourceBadge(tc)"></span>
                </a>
              </template>
            </div>
          </template>
          <template x-if="uniqueTrackedCampaigns.length === 0">
            <div class="text-[11px] pd-m">No campaigns assigned</div>
          </template>

          <template x-if="(dossier?.dual_serp?.ranking_keywords || []).length > 0">
            <div class="space-y-1.5">
              <div class="flex items-center justify-between gap-2">
                <div class="pd-lbl" x-text="'Dual-SERP Keywords (' + dossier.dual_serp.ranking_keywords.length + ')'"></div>
                <template x-if="(dossier?.dual_serp?.ranking_keywords || []).length > 2">
                  <button type="button" @click="kwShowAll = !kwShowAll" :aria-expanded="kwShowAll ? 'true' : 'false'" class="text-[10.5px] font-semibold text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white underline cursor-pointer pd-f rounded px-1" x-text="kwShowAll ? 'See less' : 'See more'"></button>
                </template>
              </div>
              <div class="flex flex-wrap gap-1" :class="kwShowAll ? 'max-h-56 overflow-y-auto overscroll-contain pr-1' : ''">
                <template x-for="kw in (kwShowAll ? (dossier?.dual_serp?.ranking_keywords || []) : (dossier?.dual_serp?.ranking_keywords || []).slice(0, 2))" :key="kw.keyword_id || kw.keyword">
                  <a :href="buildKeywordHref(kw.keyword)" :title="getSerpPresenceTooltip(kw)" class="pd-btn pd-f text-[10.5px] font-normal max-w-full flex-wrap text-left" :class="isKeywordInGrace(kw) ? 'pd-hold' : 'pd-btn-m'">
                    <span class="break-words" x-text="decodeText(kw.keyword)"></span>
                    <template x-if="isKeywordDisplacedOrUnranked(kw)">
                      <span class="pd-pill font-mono text-[9.5px] uppercase shrink-0" x-text="formatSerpPresenceLabel(kw)"></span>
                    </template>
                    <template x-if="!isKeywordDisplacedOrUnranked(kw) || formatKeywordWasRank(kw)">
                      <span class="font-mono tabular-nums font-semibold shrink-0" :class="isKeywordInGrace(kw) ? '' : 'pd-i'" x-text="formatKeywordRankBadge(kw)"></span>
                    </template>
                  </a>
                </template>
              </div>
              <button type="button" @click="jumpToSerpRankingsTab()" class="text-[10.5px] font-semibold pd-m hover:underline cursor-pointer pd-f rounded whitespace-nowrap">Open full SERP table &rarr;</button>
            </div>
          </template>

          <template x-if="dossier?.newborn_context">
            <div class="flex items-center justify-between gap-2 text-[11px] pd-well px-2.5 py-1.5">
              <div class="min-w-0">
                <div class="font-medium pd-i break-words" x-text="dossier.newborn_context.seed_query ? ('Newborn · ' + decodeText(dossier.newborn_context.seed_query)) : 'Newborn Discovery'"></div>
                <template x-if="dossier.newborn_context.discovery_surface">
                  <div class="text-[10px] font-mono pd-m break-words" x-text="'Surface: ' + dossier.newborn_context.discovery_surface"></div>
                </template>
              </div>
              <span class="pd-pill font-mono uppercase shrink-0" x-text="dossier.newborn_context.stage || 'discovered'"></span>
            </div>
          </template>

          <template x-if="(dossier?.related_pins?.reverse_edges || []).length > 0">
            <div class="space-y-1">
              <div class="pd-lbl" x-text="'Related Seed Parents (' + dossier.related_pins.reverse_edges.length + ')'"></div>
              <div class="flex flex-wrap gap-1">
                <template x-for="rev in (dossier?.related_pins?.reverse_edges || [])" :key="rev.seed_pin_id">
                  <a :href="rev.has_dossier ? ('/pin/' + encodeURIComponent(rev.seed_pin_id)) : ('https://www.pinterest.com/pin/' + encodeURIComponent(rev.seed_pin_id) + '/')" :target="rev.has_dossier ? null : '_blank'" :rel="rev.has_dossier ? null : 'noopener noreferrer'" class="pd-btn pd-btn-m pd-f text-[10.5px] font-mono" :title="decodeText(rev.seed_title || ('Seed #' + rev.seed_pin_id))">
                    <span x-text="'#' + rev.seed_pin_id"></span>
                  </a>
                </template>
              </div>
            </div>
          </template>
        </div>
      </div>

    </div>
  `;
}
