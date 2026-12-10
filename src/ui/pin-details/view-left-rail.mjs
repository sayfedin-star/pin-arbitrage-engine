/**
 * Pin Details UI — Left Visual Asset Canvas, Corner Tech Specs, 50/50 Sync Row & Unified Provenance Passport
 * (`src/ui/pin-details/view-left-rail.mjs`, < 270 LOC)
 */

export function getPinDetailsLeftRailHtml() {
  const iconBtnCls = 'inline-flex h-7 w-7 items-center justify-center rounded-lg border transition cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500';
  return `
    <div class="w-full md:w-[300px] lg:w-[340px] max-w-sm mx-auto md:mx-0 shrink-0 space-y-4 md:sticky md:top-20 self-start">

      <!-- Creative Image Canvas + Compact Corner Controls + 50/50 Sync Row -->
      <div class="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-xs flex flex-col">
        <div class="relative w-full">
          <div class="w-full aspect-[2/3] max-h-[500px] rounded-t-2xl overflow-hidden flex items-center justify-center" :style="'background-color: ' + safeColor(dossier?.creative?.dominant_color, '#e2e8f0')">
            <img
              :src="resolveHdImageUrl(dossier?.creative?.image_url)"
              :alt="decodeText(dossier?.creative?.alt_text || dossier?.creative?.title || ('Pin ' + pinId))"
              @load="onImageLoad($event)"
              @error="if (window.handlePinImgError) { window.handlePinImgError($el); } else if ($el.src !== (dossier?.creative?.image_url || '')) { $el.src = (dossier?.creative?.image_url || ''); }"
              loading="lazy"
              class="w-full h-full object-cover transition-transform duration-300 hover:scale-105"
            />
          </div>

          <!-- Compact Overlaid Corner Controls: Download HD + Media Technical Specs Popover -->
          <div class="absolute top-2.5 right-2.5 z-20 flex items-center gap-1.5">
            <button
              type="button"
              @click="downloadHdAsset(dossier?.creative?.image_url, pinId)"
              aria-label="Download HD image"
              title="Download HD image"
              class="inline-flex h-8 w-8 items-center justify-center rounded-xl border border-slate-200 dark:border-slate-700 bg-white/95 dark:bg-slate-900/95 backdrop-blur-md hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 shadow-sm transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
            >
              <i data-lucide="download" class="w-3.5 h-3.5" aria-hidden="true"></i>
            </button>

            <div
              class="relative"
              @mouseenter="openTechSpecsPopover()"
              @mouseleave="closeTechSpecsPopoverIfNotPinned()"
              @keydown.escape="closeTechSpecsPopover()"
              @click.outside="closeTechSpecsPopover()"
            >
              <button
                type="button"
                @click="toggleTechSpecsPopover()"
                @focus="openTechSpecsPopover()"
                :aria-expanded="techSpecsOpen ? 'true' : 'false'"
                aria-controls="pin-tech-specs-popover"
                aria-label="Technical specs"
                title="Technical specs"
                class="inline-flex h-8 w-8 items-center justify-center rounded-xl border border-slate-200 dark:border-slate-700 bg-white/95 dark:bg-slate-900/95 backdrop-blur-md hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 shadow-sm transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
              >
                <i data-lucide="info" class="w-3.5 h-3.5" aria-hidden="true"></i>
              </button>

              <div
                id="pin-tech-specs-popover"
                role="region"
                aria-label="Technical specifications"
                x-show="techSpecsOpen"
                x-cloak
                class="absolute right-0 mt-1.5 w-64 z-30 p-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-xl space-y-2 text-[11px]"
              >
                <div class="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 border-b border-slate-100 dark:border-slate-800 pb-1.5">
                  Technical Specs
                </div>

                <div class="flex items-center justify-between gap-2">
                  <span class="text-slate-500 dark:text-slate-400">Media Format</span>
                  <span class="font-mono tabular-nums text-slate-800 dark:text-slate-200" x-text="getMediaFormatLabel()"></span>
                </div>

                <div class="flex items-center justify-between gap-2">
                  <span class="text-slate-500 dark:text-slate-400">Resolution &amp; Aspect</span>
                  <span class="font-mono tabular-nums text-slate-700 dark:text-slate-300" x-text="getResolutionRatioText()"></span>
                </div>

                <div class="flex items-center justify-between gap-2 pt-1.5 border-t border-slate-100 dark:border-slate-800">
                  <span class="text-slate-500 dark:text-slate-400">Perceptual Hash</span>
                  <template x-if="dossier?.creative?.image_signature">
                    <button
                      type="button"
                      @click="copyText(dossier.creative.image_signature, 'Perceptual Hash')"
                      class="font-mono tabular-nums text-slate-700 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white inline-flex items-center gap-1 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 rounded px-1"
                      aria-label="Copy perceptual image hash"
                      title="Copy perceptual hash"
                    >
                      <span x-text="(dossier.creative.image_signature || '').slice(0, 12) + '...'"></span>
                      <svg class="w-3 h-3 text-slate-500 dark:text-slate-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>
                    </button>
                  </template>
                  <template x-if="!dossier?.creative?.image_signature">
                    <span class="font-mono text-slate-500 dark:text-slate-400">&mdash;</span>
                  </template>
                </div>
              </div>
            </div>
          </div>
        </div>

        <!-- 50% / 50% Action Row: [Refresh Repins] | [Sync Pin] -->
        <div class="p-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/80 rounded-b-2xl">
          <div class="grid grid-cols-2 gap-2">
            <button
              type="button"
              @click="triggerRefreshRepins()"
              :disabled="isSyncingRepins || isSyncing"
              class="inline-flex h-9 items-center justify-center gap-1.5 px-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 text-xs font-semibold transition shadow-2xs cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
              title="Refresh repin count via zero-cookie Pidgets"
            >
              <i data-lucide="repeat-2" :class="isSyncingRepins ? 'animate-spin' : ''" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i>
              <span class="truncate" x-text="isSyncingRepins ? 'Refreshing...' : 'Refresh Repins'">Refresh Repins</span>
            </button>
            <button
              type="button"
              @click="triggerLiveDeepSync()"
              :disabled="isSyncing || isSyncingRepins"
              class="inline-flex h-9 items-center justify-center gap-1.5 px-2.5 rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold transition shadow-xs cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
              title="Sync live metrics and metadata for this pin"
            >
              <i data-lucide="refresh-cw" :class="isSyncing ? 'animate-spin' : ''" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i>
              <span class="truncate" x-text="isSyncing ? 'Syncing...' : 'Sync Pin'">Sync Pin</span>
            </button>
          </div>
        </div>
      </div>

      <!-- Unified Pin Provenance Passport -->
      <div class="p-4 sm:p-5 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-3 shadow-xs text-xs">
        <div class="border-b border-slate-200 dark:border-slate-800 pb-2.5 flex items-start justify-between gap-2">
          <div class="min-w-0">
            <div class="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Pin Provenance</div>
            <div class="flex items-center gap-1 mt-0.5 min-w-0">
              <span class="font-mono tabular-nums text-[11px] font-semibold text-slate-800 dark:text-slate-200 truncate" :title="'#' + pinId">#<span x-text="pinId"></span></span>
              <button
                type="button"
                @click="copyPinId()"
                :aria-label="pinIdCopied ? 'Pin ID copied' : ('Copy Pin ID #' + pinId)"
                :title="pinIdCopied ? 'Copied!' : 'Copy Pin ID'"
                class="inline-flex h-5 w-5 items-center justify-center rounded-md text-slate-500 hover:text-slate-900 hover:bg-slate-100 dark:text-slate-400 dark:hover:text-white dark:hover:bg-slate-800 transition cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
              >
                <svg x-show="!pinIdCopied" class="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>
                <svg x-show="pinIdCopied" x-cloak class="w-3 h-3 text-emerald-600 dark:text-emerald-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>
              </button>
            </div>
          </div>

          <!-- 3 Compact Side-by-Side Icon-Only Actions: Watchlist | Open on Pinterest | Remove -->
          <div class="inline-flex items-center gap-1 shrink-0" role="toolbar" aria-label="Pin quick actions">
            <button
              type="button"
              @click="savePinToWatchlist()"
              :disabled="v4WatchlistBusy"
              :aria-pressed="isWatchlisted ? 'true' : 'false'"
              :data-watchlisted="isWatchlisted ? 'true' : 'false'"
              :aria-label="isWatchlisted ? 'Remove pin from Watchlist' : 'Add pin to Watchlist'"
              :title="isWatchlisted ? 'Remove pin from Watchlist' : 'Add pin to Watchlist'"
              :class="isWatchlisted
                ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100'
                : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-white'"
              class="${iconBtnCls}"
            >
              <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" :fill="isWatchlisted ? 'currentColor' : 'none'" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z"/></svg>
            </button>

            <a
              :href="'https://www.pinterest.com/pin/' + encodeURIComponent(pinId) + '/'"
              target="_blank"
              rel="noopener noreferrer"
              aria-label="Open pin on Pinterest"
              title="Open pin on Pinterest"
              class="${iconBtnCls} bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-white"
            >
              <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 17 17 7"/><path d="M7 7h10v10"/></svg>
            </a>

            <button
              type="button"
              @click="requestPurgePin()"
              :disabled="isDeleting"
              aria-label="Remove pin from workspace"
              title="Remove pin from workspace"
              class="${iconBtnCls} bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-rose-50 hover:text-rose-700 hover:border-rose-200 dark:hover:bg-rose-950/60 dark:hover:text-rose-400 dark:hover:border-rose-900"
            >
              <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg>
            </button>
          </div>
        </div>

        <!-- Published Exact UTC Timestamp + Pin Age -->
        <div class="flex items-start justify-between gap-2">
          <span class="text-slate-500 dark:text-slate-400 shrink-0">Published</span>
          <div class="text-right font-mono tabular-nums min-w-0">
            <div class="font-semibold text-slate-900 dark:text-slate-100" x-text="formatPublishedUtc()"></div>
            <template x-if="dossier?.creative?.created_at_pinterest">
              <div class="text-[10.5px] text-slate-500 dark:text-slate-400" x-text="formatStrictUniversalAge() + ' old'"></div>
            </template>
          </div>
        </div>

        <!-- Creation Method (Directly Underneath Published) -->
        <div class="flex items-center justify-between gap-2">
          <span class="text-slate-500 dark:text-slate-400 shrink-0">Creation Method</span>
          <span class="px-2 py-0.5 rounded-md text-[10.5px] font-semibold border" :class="getCreationMethodBadgeClass()" x-text="formatCreationMethodLabel()"></span>
        </div>

        <!-- Board Name & Clickable Board URL -->
        <div class="flex items-start justify-between gap-2 border-t border-slate-100 dark:border-slate-800 pt-2.5">
          <span class="text-slate-500 dark:text-slate-400 shrink-0">Board</span>
          <div class="text-right min-w-0">
            <template x-if="dossier?.creative?.board_name && dossier?.creative?.board_url">
              <a
                :href="safeUrl(dossier.creative.board_url)"
                target="_blank"
                rel="noopener noreferrer"
                class="font-semibold text-slate-800 dark:text-slate-200 hover:underline block truncate"
                x-text="decodeText(dossier.creative.board_name)"
              ></a>
            </template>
            <template x-if="dossier?.creative?.board_name && !dossier?.creative?.board_url">
              <span class="font-semibold text-slate-800 dark:text-slate-200 block truncate" x-text="decodeText(dossier.creative.board_name)"></span>
            </template>
            <template x-if="!dossier?.creative?.board_name">
              <span class="text-slate-500 dark:text-slate-400 font-mono">&mdash;</span>
            </template>
            <template x-if="dossier?.creative?.board_pin_count">
              <div class="text-[10px] text-slate-500 dark:text-slate-400 font-mono tabular-nums" x-text="formatNumber(dossier.creative.board_pin_count) + ' pins in board'"></div>
            </template>
          </div>
        </div>

        <!-- Dominant Color + First Seen / Last Synced (Consolidated Single Source) -->
        <div class="flex items-center justify-between gap-2 border-t border-slate-100 dark:border-slate-800 pt-2.5">
          <span class="text-slate-500 dark:text-slate-400 shrink-0">Dominant Color</span>
          <div class="inline-flex items-center gap-1.5 font-mono text-[11px] text-slate-800 dark:text-slate-200">
            <span class="w-3.5 h-3.5 rounded-sm border border-slate-300 dark:border-slate-600 shrink-0" :style="'background-color: ' + safeColor(dossier?.creative?.dominant_color, '#94a3b8')"></span>
            <span x-text="safeColor(dossier?.creative?.dominant_color, '#94a3b8')"></span>
          </div>
        </div>

        <div class="grid grid-cols-2 gap-2.5 border-t border-slate-100 dark:border-slate-800 pt-2.5 text-[11px]">
          <div>
            <div class="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">First Seen</div>
            <div class="font-mono tabular-nums text-slate-800 dark:text-slate-200 mt-0.5" x-text="formatShortDate(dossier?.creative?.first_discovered_at)"></div>
          </div>
          <div class="text-right">
            <div class="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Last Synced</div>
            <div class="font-mono tabular-nums text-slate-800 dark:text-slate-200 mt-0.5" x-text="formatShortDate(dossier?.creative?.last_scraped_at)"></div>
          </div>
        </div>

        <!-- Unified Campaign Provenance & Membership Control (Always Visible) -->
        <div class="border-t border-slate-100 dark:border-slate-800 pt-2.5 space-y-2" data-testid="pin-campaign-provenance">
          <div class="flex items-center justify-between gap-2">
            <div class="flex items-center gap-1.5">
              <span class="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Campaign Provenance</span>
              <template x-if="uniqueTrackedCampaigns.length > 0">
                <span class="px-1.5 py-0.2 rounded text-[9.5px] font-mono tabular-nums bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700" x-text="uniqueTrackedCampaigns.length"></span>
              </template>
            </div>
            <button
              type="button"
              @click="openV4CampaignModal()"
              :aria-pressed="isInCampaign ? 'true' : 'false'"
              :data-in-campaign="isInCampaign ? 'true' : 'false'"
              :aria-label="uniqueTrackedCampaigns.length > 0 ? 'Manage campaign memberships' : 'Assign pin to campaigns'"
              title="Assign campaigns or queue graph crawl seeds"
              class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10.5px] font-semibold border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
            >
              <svg class="w-3 h-3 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></svg>
              <span x-text="uniqueTrackedCampaigns.length > 0 ? 'Manage' : 'Assign'"></span>
            </button>
          </div>

          <template x-if="uniqueTrackedCampaigns.length > 0">
            <div class="flex flex-wrap gap-1.5">
              <template x-for="tc in uniqueTrackedCampaigns" :key="tc.folder_id + '-' + (tc.source_type || 'tracked')">
                <a
                  :href="'/campaigns/' + tc.folder_id"
                  class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] font-medium border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                >
                  <span class="w-1.5 h-1.5 rounded-full bg-slate-500 dark:bg-slate-400 shrink-0"></span>
                  <span class="truncate max-w-[140px]" x-text="decodeText(tc.folder_name || ('Campaign #' + tc.folder_id))"></span>
                  <span class="font-mono text-[9.5px] uppercase text-slate-500 dark:text-slate-400" x-text="formatCampaignSourceBadge(tc)"></span>
                </a>
              </template>
            </div>
          </template>
          <template x-if="uniqueTrackedCampaigns.length === 0">
            <div class="text-[11px] text-slate-500 dark:text-slate-400">No campaigns assigned</div>
          </template>
          <template x-if="dossier?.newborn_context">
            <div class="flex items-center justify-between gap-2 text-[11px] bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 rounded-lg px-2.5 py-1.5">
              <span class="font-medium text-slate-700 dark:text-slate-200 truncate"
                    x-text="dossier.newborn_context.seed_query ? ('Discovery · ' + decodeText(dossier.newborn_context.seed_query)) : 'Newborn Discovery'"></span>
              <span class="text-[10px] font-mono uppercase px-1.5 py-0.5 rounded bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700 shrink-0"
                    x-text="dossier.newborn_context.stage || 'discovered'"></span>
            </div>
          </template>
        </div>
      </div>

    </div>
  `;
}
