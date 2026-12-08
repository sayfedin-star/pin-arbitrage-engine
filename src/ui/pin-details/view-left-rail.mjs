/**
 * Pin Details UI — Left Visual Asset & Provenance Rail
 * (`src/ui/pin-details/view-left-rail.mjs`, <= 325 LOC)
 */

export function getPinDetailsLeftRailHtml() {
  return `
    <div class="w-full md:w-[300px] lg:w-[340px] max-w-sm mx-auto md:mx-0 shrink-0 space-y-4 md:sticky md:top-20 self-start">

      <!-- Creative Image Canvas -->
      <div class="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden shadow-xs flex flex-col">
        <div class="relative w-full aspect-[2/3] max-h-[500px] overflow-hidden flex items-center justify-center" :style="'background-color: ' + safeColor(dossier?.creative?.dominant_color, '#e2e8f0')">
          <img
            :src="resolveHdImageUrl(dossier?.creative?.image_url)"
            :alt="decodeText(dossier?.creative?.alt_text || dossier?.creative?.title || ('Pin ' + pinId))"
            @load="onImageLoad($event)"
            @error="if (window.handlePinImgError) { window.handlePinImgError($el); } else if ($el.src !== (dossier?.creative?.image_url || '')) { $el.src = (dossier?.creative?.image_url || ''); }"
            loading="lazy"
            class="w-full h-full object-cover transition-transform duration-300 hover:scale-105"
          />
        </div>

        <!-- Media Metadata Strip -->
        <div class="p-3.5 border-t border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/80 space-y-2.5">
          <div class="pb-2 border-b border-slate-200 dark:border-slate-800 space-y-1.5">
            <button
              type="button"
              @click="downloadHdAsset(dossier?.creative?.image_url, pinId)"
              class="w-full py-2 px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100 text-xs font-semibold transition flex items-center justify-center gap-2 shadow-2xs cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
              title="Download high-resolution asset"
            >
              <i data-lucide="download" class="w-3.5 h-3.5" aria-hidden="true"></i>
              <span>Download HD Asset</span>
            </button>
            <button
              type="button"
              @click="triggerPidgetsRepinSync()"
              :disabled="isSyncingRepins"
              class="w-full py-1.5 px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/80 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 text-[11px] font-semibold transition flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
              title="Hydrate live repin count from zero-cookie Pinterest Pidgets"
            >
              <i data-lucide="repeat-2" class="w-3.5 h-3.5" aria-hidden="true"></i>
              <span x-text="isSyncingRepins ? 'Syncing Repins...' : (dossier?.creative?.repin_count == null ? 'Sync Repins (Pidgets)' : 'Refresh Repins')"></span>
            </button>
          </div>

          <div class="flex items-center justify-between text-[11px]">
            <span class="text-slate-500 dark:text-slate-400 font-medium">Creation Method</span>
            <span class="px-2 py-0.5 rounded-md text-[10px] font-semibold border" :class="getCreationMethodBadgeClass()" x-text="formatCreationMethodLabel()"></span>
          </div>

          <div class="flex items-center justify-between text-[11px]">
            <span class="text-slate-500 dark:text-slate-400 font-medium">Media Format</span>
            <span class="font-mono tabular-nums text-slate-800 dark:text-slate-200" x-text="getMediaFormatLabel()"></span>
          </div>

          <div class="flex items-center justify-between text-[11px]">
            <span class="text-slate-500 dark:text-slate-400 font-medium">Resolution &amp; Aspect</span>
            <span class="font-mono tabular-nums text-slate-700 dark:text-slate-300" x-text="getResolutionRatioText()"></span>
          </div>

          <template x-if="dossier?.creative?.image_signature">
            <div class="flex items-center justify-between text-[11px] pt-1.5 border-t border-slate-200/80 dark:border-slate-800">
              <span class="text-slate-500 dark:text-slate-400 font-medium">Perceptual Hash</span>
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
            </div>
          </template>
        </div>
      </div>

      <!-- Provenance Ledger -->
      <div class="p-4 sm:p-5 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-3.5 shadow-xs text-xs">
        <div class="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800 pb-2 flex items-center justify-between">
          <span>Provenance Ledger</span>
          <span class="font-mono tabular-nums text-slate-500 dark:text-slate-400">#<span x-text="pinId"></span></span>
        </div>

        <!-- Creator Attribution & 1-Click Watchlist Toggle (Origin Creator vs Curated By on Repins) -->
        <template x-if="dossier?.creative?.is_repin">
          <div class="space-y-2.5">
            <div class="flex items-start justify-between gap-2">
              <span class="text-slate-500 dark:text-slate-400 shrink-0">Origin Creator</span>
              <div class="text-right min-w-0">
                <template x-if="getOriginCreatorUsername()">
                  <a
                    :href="getCreatorProfileUrlFor(getOriginCreatorUsername())"
                    class="font-mono font-semibold text-slate-900 dark:text-slate-100 hover:underline inline-flex items-center gap-0.5 truncate max-w-[190px]"
                    :title="'Open Creator Studio for @' + getOriginCreatorUsername()"
                  >
                    <span>@</span><span x-text="getOriginCreatorUsername()"></span>
                  </a>
                </template>
                <template x-if="!getOriginCreatorUsername()">
                  <span class="text-slate-500 dark:text-slate-400 font-medium">Unknown (Repin)</span>
                </template>
              </div>
            </div>
            <div class="flex items-start justify-between gap-2 border-t border-slate-100 dark:border-slate-800 pt-2.5">
              <span class="text-slate-500 dark:text-slate-400 shrink-0">Curated By</span>
              <div class="text-right min-w-0">
                <template x-if="getCuratorUsername() || getCreatorUsername()">
                  <div class="flex flex-col items-end gap-1.5">
                    <a
                      :href="getCreatorProfileUrlFor(getCuratorUsername() || getCreatorUsername())"
                      class="font-mono font-semibold text-slate-900 dark:text-slate-100 hover:underline inline-flex items-center gap-0.5 truncate max-w-[190px]"
                      :title="'Open Creator Studio for @' + (getCuratorUsername() || getCreatorUsername())"
                    >
                      <span>@</span><span x-text="getCuratorUsername() || getCreatorUsername()"></span>
                    </a>
                    <button
                      type="button"
                      @click="toggleCreatorWatchlist(getCuratorUsername() || getCreatorUsername())"
                      :disabled="isCreatorWatchlistBusy"
                      :aria-pressed="isCreatorWatchlisted ? 'true' : 'false'"
                      :class="isCreatorWatchlisted
                        ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100'
                        : 'bg-slate-50 hover:bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-200 dark:border-slate-700'"
                      class="px-2 py-0.5 rounded-md text-[10px] font-semibold border transition inline-flex items-center gap-1 cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                      :title="isCreatorWatchlisted ? 'Remove curator from Watchlist' : 'Add curator to Watchlist'"
                    >
                      <span x-text="isCreatorWatchlistBusy ? 'Saving...' : (isCreatorWatchlisted ? 'Watchlisted' : '+ Watchlist')"></span>
                    </button>
                  </div>
                </template>
                <template x-if="!getCuratorUsername() && !getCreatorUsername()">
                  <span class="text-slate-500 dark:text-slate-400">Unattributed</span>
                </template>
              </div>
            </div>
          </div>
        </template>
        <template x-if="!dossier?.creative?.is_repin">
          <div class="flex items-start justify-between gap-2">
            <span class="text-slate-500 dark:text-slate-400 shrink-0">Origin Creator</span>
            <div class="text-right min-w-0">
              <template x-if="getCreatorUsername()">
                <div class="flex flex-col items-end gap-1.5">
                  <div class="flex items-center justify-end gap-1.5 flex-wrap">
                    <a
                      :href="getCreatorProfileUrl()"
                      class="font-mono font-semibold text-slate-900 dark:text-slate-100 hover:underline inline-flex items-center gap-0.5 truncate max-w-[190px]"
                      :title="'Open Creator Studio for @' + getCreatorUsername()"
                    >
                      <span>@</span><span x-text="getCreatorUsername()"></span>
                    </a>
                    <template x-if="dossier?.creator_summary?.is_verified_merchant">
                      <span class="inline-flex items-center text-slate-500 dark:text-slate-400" title="Verified Merchant">
                        <svg class="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/></svg>
                      </span>
                    </template>
                  </div>
                  <button
                    type="button"
                    @click="toggleCreatorWatchlist(getCreatorUsername())"
                    :disabled="isCreatorWatchlistBusy"
                    :aria-pressed="isCreatorWatchlisted ? 'true' : 'false'"
                    :class="isCreatorWatchlisted
                      ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100'
                      : 'bg-slate-50 hover:bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-200 dark:border-slate-700'"
                    class="px-2 py-0.5 rounded-md text-[10px] font-semibold border transition inline-flex items-center gap-1 cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                    :title="isCreatorWatchlisted ? 'Remove creator from Watchlist' : 'Add creator to Watchlist'"
                  >
                    <span x-text="isCreatorWatchlistBusy ? 'Saving...' : (isCreatorWatchlisted ? 'Watchlisted' : '+ Watchlist')"></span>
                  </button>
                </div>
              </template>
              <template x-if="!getCreatorUsername()">
                <span class="text-slate-500 dark:text-slate-400">Unattributed</span>
              </template>
            </div>
          </div>
        </template>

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
              <span class="text-slate-500 dark:text-slate-400 font-mono">—</span>
            </template>
            <template x-if="dossier?.creative?.board_pin_count">
              <div class="text-[10px] text-slate-500 dark:text-slate-400 font-mono tabular-nums" x-text="formatNumber(dossier.creative.board_pin_count) + ' pins in board'"></div>
            </template>
          </div>
        </div>

        <!-- Destination Domain / Authoritative Linkless State & DB-backed Article Saves -->
        <div class="flex items-start justify-between gap-2 border-t border-slate-100 dark:border-slate-800 pt-2.5">
          <span class="text-slate-500 dark:text-slate-400 shrink-0">Destination</span>
          <div class="text-right min-w-0 max-w-[215px] space-y-1">
            <template x-if="dossier?.domain_summary?.is_linkless">
              <span class="inline-flex items-center px-2 py-0.5 rounded-md text-[10.5px] font-medium bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700">Uploaded by user</span>
            </template>
            <template x-if="!dossier?.domain_summary?.is_linkless && getPinDomain()">
              <a
                :href="getDomainProfileUrl()"
                class="font-mono font-semibold text-slate-900 dark:text-slate-100 hover:underline truncate block"
                :title="'Open Domain Studio for ' + getPinDomain()"
                x-text="getPinDomain()"
              ></a>
            </template>
            <template x-if="!dossier?.domain_summary?.is_linkless && dossier?.creative?.destination_url">
              <div class="flex items-center justify-end gap-2">
                <a
                  :href="safeUrl(dossier.creative.destination_url)"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="text-[10.5px] font-mono text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white hover:underline truncate max-w-[140px]"
                  :title="dossier.creative.destination_url"
                  x-text="dossier.creative.destination_url.replace(/^https?:\\/\\//i, '')"
                ></a>
                <button
                  type="button"
                  @click="copyUrl(dossier.creative.destination_url)"
                  class="text-[10.5px] text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white inline-flex items-center gap-1 shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 rounded px-1"
                  aria-label="Copy destination URL"
                  title="Copy destination URL"
                >
                  <span>Copy</span>
                </button>
              </div>
            </template>
            <template x-if="isExternalDomain()">
              <div class="flex justify-end pt-0.5">
                <button
                  type="button"
                  @click="toggleDomainWatchlist(getPinDomain())"
                  :disabled="isDomainWatchlistBusy"
                  :aria-pressed="isDomainWatchlisted ? 'true' : 'false'"
                  :class="isDomainWatchlisted
                    ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100'
                    : 'bg-slate-50 hover:bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-200 dark:border-slate-700'"
                  class="px-2 py-0.5 rounded-md text-[10px] font-semibold border transition inline-flex items-center gap-1 cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                  :title="isDomainWatchlisted ? 'Remove domain from Watchlist' : 'Add domain to Watchlist'"
                >
                  <span x-text="isDomainWatchlistBusy ? 'Saving...' : (isDomainWatchlisted ? 'Domain Watchlisted' : '+ Watchlist Domain')"></span>
                </button>
              </div>
            </template>
            <template x-if="dossier?.creative?.url_global_saves != null">
              <div class="text-[10.5px] text-slate-600 dark:text-slate-300 font-mono tabular-nums font-medium flex items-center justify-end gap-1 pt-0.5">
                <span>Article saves:</span>
                <span class="font-semibold text-slate-900 dark:text-slate-100" x-text="formatNumber(dossier.creative.url_global_saves)"></span>
              </div>
            </template>
            <template x-if="Number(computeViralityRatio()) >= 5.0">
              <div class="pt-0.5">
                <span class="px-1.5 py-0.5 rounded-md text-[9.5px] font-mono tabular-nums font-semibold bg-slate-100 text-slate-700 border border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700 inline-flex items-center"
                      x-text="computeViralityRatio() + 'x URL ratio'"></span>
              </div>
            </template>
          </div>
        </div>

        <!-- Published Age -->
        <div class="flex items-center justify-between gap-2 border-t border-slate-100 dark:border-slate-800 pt-2.5">
          <span class="text-slate-500 dark:text-slate-400 shrink-0">Published Age</span>
          <span class="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100" x-text="formatStrictUniversalAge()"></span>
        </div>

        <!-- Tracked Campaigns & Discovery Provenance -->
        <template x-if="uniqueTrackedCampaigns.length > 0 || dossier?.newborn_context">
          <div class="border-t border-slate-100 dark:border-slate-800 pt-2.5 space-y-2" data-testid="pin-campaign-provenance">
            <div class="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Campaign Provenance</div>
            <template x-if="uniqueTrackedCampaigns.length > 0">
              <div class="flex flex-wrap gap-1.5">
                <template x-for="tc in uniqueTrackedCampaigns" :key="tc.folder_id + '-' + (tc.source_type || 'tracked')">
                  <a
                    :href="'/campaigns/' + tc.folder_id"
                    class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] font-medium border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 transition"
                  >
                    <span class="w-1.5 h-1.5 rounded-full bg-slate-500 dark:bg-slate-400 shrink-0"></span>
                    <span class="truncate max-w-[140px]" x-text="decodeText(tc.folder_name || ('Campaign #' + tc.folder_id))"></span>
                    <span class="font-mono text-[9.5px] uppercase text-slate-500 dark:text-slate-400" x-text="formatCampaignSourceBadge(tc)"></span>
                  </a>
                </template>
              </div>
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
        </template>

        <!-- Related Pins Graph Launch -->
        <div class="pt-2.5 border-t border-slate-100 dark:border-slate-800 space-y-2">
          <div class="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Related Pin Graph</div>
          <button
            type="button"
            @click="launchRelatedFleet()"
            :disabled="isLaunchingRelatedFleet"
            class="w-full py-2 px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100 text-xs font-semibold flex items-center justify-center gap-1.5 transition cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
          >
            <i data-lucide="git-branch" class="w-3.5 h-3.5" aria-hidden="true"></i>
            <span x-text="isLaunchingRelatedFleet ? 'Dispatching Fleet...' : 'Launch Related Pins'"></span>
          </button>
        </div>
      </div>

    </div>
  `;
}
