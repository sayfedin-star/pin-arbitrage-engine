/**
 * SERP Studio — Floating Hover Image Preview, #Annotation Overflow Popover & Unresolved Guest Gems Panel
 */
export function renderUnresolvedGuestGemsPanel() {
  return `        <!-- UNRESOLVED GUEST GEMS (e1_* SIGNATURES) -->
        <template x-if="!isDetailsLoading && (serpScope === 'guest_only' || serpScope === 'guest_gems') && filteredUnresolvedGuestPins.length > 0">
          <div class="p-4 sm:p-5 border-t border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/70 space-y-3">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div class="flex items-center gap-2">
                <span class="text-xs font-semibold uppercase tracking-wider text-slate-700 dark:text-slate-300 font-mono">Unresolved Guest Signatures</span>
                <span class="px-2 py-0.5 rounded-full text-[10px] font-mono tabular-nums font-semibold bg-sky-50 dark:bg-sky-950/60 text-sky-700 dark:text-sky-300 border border-sky-200 dark:border-sky-800"
                      x-text="filteredUnresolvedGuestPins.length + ' pending ID'"></span>
              </div>
              <span class="text-[11px] text-slate-500 dark:text-slate-400">Guest-mode pins awaiting numeric Pin ID resolution</span>
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              <template x-for="u in filteredUnresolvedGuestPins" :key="u.image_signature">
                <div class="p-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 flex items-start gap-3">
                  <div class="w-12 h-16 rounded-lg overflow-hidden bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 shrink-0"
                       @mouseenter="openHoverPreview(u.image_url, u.title || 'Guest Gem', u.guest_rank_position != null ? ('Guest #' + u.guest_rank_position) : 'Guest', $event)"
                       @mouseleave="closeHoverPreview()">
                    <template x-if="safeImg(u.image_url)">
                      <img :src="safeImg(u.image_url)" alt="" class="w-full h-full object-cover" onerror="window.handlePinImgError&&window.handlePinImgError(this)">
                    </template>
                    <template x-if="!safeImg(u.image_url)">
                      <div class="w-full h-full flex items-center justify-center"><i data-lucide="image" class="w-3.5 h-3.5 text-slate-400" aria-hidden="true"></i></div>
                    </template>
                  </div>
                  <div class="min-w-0 flex-1 space-y-1">
                    <div class="flex flex-wrap items-center gap-1 font-mono tabular-nums text-[10px]">
                      <span class="px-1.5 py-0.5 rounded bg-sky-50 dark:bg-sky-950/60 text-sky-700 dark:text-sky-300 border border-sky-200 dark:border-sky-800 font-semibold"
                            x-text="u.guest_rank_position != null ? ('Guest #' + u.guest_rank_position) : 'Guest'"></span>
                      <span class="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400"
                            x-text="'Seen ' + (u.guest_seen_count || 1) + 'd'"></span>
                      <span class="px-1.5 py-0.5 rounded bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800">Unresolved</span>
                    </div>
                    <p class="text-xs font-semibold text-slate-900 dark:text-slate-100 line-clamp-2" x-text="decodeText(u.title || 'Untitled Guest Pin')"></p>
                    <div class="flex items-center justify-between gap-2 text-[10px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                      <span class="truncate" x-text="u.clean_domain || u.domain || (u.creator_username ? '@' + u.creator_username : 'Pinterest')"></span>
                      <template x-if="u.destination_url && safeUrl(u.destination_url) !== '#'">
                        <a :href="safeUrl(u.destination_url)" target="_blank" rel="noopener noreferrer" aria-label="Open destination link"
                           class="inline-flex items-center gap-0.5 text-slate-700 dark:text-slate-300 hover:underline shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400 rounded">
                          <span>Link</span>
                          <i data-lucide="external-link" class="w-3 h-3" aria-hidden="true"></i>
                        </a>
                      </template>
                    </div>
                  </div>
                </div>
              </template>
            </div>
          </div>
        </template>`;
}

export function renderSerpStudioOverlays() {
  return `  <!-- FIXED HOVER FULL-IMAGE PREVIEW OVERLAY (UNCLIPPED BY OVERFLOW-X-AUTO) -->
  <template x-if="hoverPreview.open && safeImg(hoverPreview.src)">
    <div @keydown.escape.window="closeHoverPreview()"
         @scroll.window="closeHoverPreview()"
         role="tooltip"
         class="fixed z-50 pointer-events-none w-64 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-2xl p-2 space-y-1.5"
         :style="{ left: hoverPreview.x + 'px', top: hoverPreview.y + 'px' }">
      <div class="w-full rounded-xl overflow-hidden bg-slate-100 dark:bg-slate-950 flex items-center justify-center">
        <img :src="safeImg(hoverPreview.src)" alt="" class="w-full max-h-80 object-contain" onerror="window.handlePinImgError&&window.handlePinImgError(this)">
      </div>
      <div class="px-1 space-y-0.5">
        <p x-show="hoverPreview.title" class="text-[11px] font-semibold text-slate-900 dark:text-slate-100 line-clamp-2 leading-snug" x-text="hoverPreview.title"></p>
        <p x-show="hoverPreview.meta" class="text-[10px] font-mono tabular-nums text-slate-500 dark:text-slate-400 truncate" x-text="hoverPreview.meta"></p>
      </div>
    </div>
  </template>

  <!-- FIXED #ANNOTATION OVERFLOW POPOVER -->
  <template x-if="annotationPopover.open && annotationPopover.tags.length > 0">
    <div @click.outside="closeAnnotationPopover()"
         @keydown.escape.window="closeAnnotationPopover()"
         role="dialog" aria-label="Additional visual annotations"
         class="fixed z-50 w-72 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-2xl p-3 space-y-2"
         :style="{ left: annotationPopover.x + 'px', top: annotationPopover.y + 'px' }">
      <div class="flex items-center justify-between gap-2 pb-1.5 border-b border-slate-200 dark:border-slate-800">
        <span class="text-[10px] font-mono uppercase tracking-wider font-semibold text-slate-600 dark:text-slate-400"
              x-text="annotationPopover.tags.length + ' more annotations'"></span>
        <button type="button" @click="closeAnnotationPopover()" aria-label="Close annotations popover"
                class="inline-flex items-center justify-center w-7 h-7 rounded-lg text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400">
          <i data-lucide="x" class="w-3.5 h-3.5" aria-hidden="true"></i>
        </button>
      </div>
      <div class="flex flex-wrap gap-1 max-h-44 overflow-y-auto">
        <template x-for="vtag in annotationPopover.tags" :key="vtag">
          <button type="button" @click="filterByVisualTag(vtag); closeAnnotationPopover()"
                  class="px-2 py-0.5 rounded-md text-[10px] font-mono tabular-nums transition cursor-pointer inline-flex items-center gap-1 border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400"
                  :class="serpTagBtnClass(vtag)">
            <span x-text="'#' + decodeText(vtag)"></span>
            <template x-if="getTagFrequency(vtag) > 1">
              <span class="text-[9px] opacity-75" x-text="getTagFrequency(vtag) + 'x'"></span>
            </template>
          </button>
        </template>
      </div>
    </div>
  </template>`;
}
