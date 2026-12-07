/**
 * Shared Creator & Board Quick Peek 50-Pin Visual Feed Modal
 * Calm Slate Monochrome (`bg-slate-950/60`, zero dark-black chrome, zero emojis).
 * Strictly gates `/pin/:id` Dossier links on workspace-owned `p.in_workspace_db === true`.
 */
export function renderCreatorVisualFeedModal({ variant = 'dashboard' } = {}) {
  const isFolders = variant === 'folders';

  const emptyStateHtml = isFolders
    ? 'No recent pins available for @<span x-text="visualFeedUsername"></span> yet.'
    : 'No recent pins returned for this preview.';

  const pinActionFooterHtml = `                  <template x-if="p.in_workspace_db === true">
                    <a :href="'/pin/' + encodeURIComponent(p.id || p.pin_id)" target="_blank" rel="noopener noreferrer"
                       class="text-slate-700 dark:text-slate-300 hover:underline inline-flex items-center gap-0.5 font-semibold">
                      <span>Dossier</span>
                      <i data-lucide="arrow-up-right" class="w-3 h-3" aria-hidden="true"></i>
                    </a>
                  </template>
                  <template x-if="p.in_workspace_db !== true">
                    <span class="inline-flex items-center gap-1.5">
                      <span class="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-[9px] font-sans font-medium text-slate-500 dark:text-slate-400">Live Preview</span>
                      <a :href="safeUrl(p.link || ('https://www.pinterest.com/pin/' + encodeURIComponent(p.id || p.pin_id) + '/'))" target="_blank" rel="noopener noreferrer"
                         class="text-slate-700 dark:text-slate-300 hover:underline inline-flex items-center gap-0.5">
                        <span>Pinterest</span>
                        <i data-lucide="external-link" class="w-2.5 h-2.5" aria-hidden="true"></i>
                      </a>
                    </span>
                  </template>`;

  const pinCardHtml = isFolders
    ? `<div class="group relative rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden flex flex-col justify-between hover:border-slate-400 dark:hover:border-slate-600 transition">
              <div class="relative aspect-[2/3] bg-slate-100 dark:bg-slate-950 overflow-hidden">
                <img :src="safeImg(p.images?.['1200x']?.url || p.image_url)"
                     :alt="decodeText(p.title || 'Pin')"
                     onerror="if(window.handlePinImgError){window.handlePinImgError(this)}else{this.onerror=null}"
                     class="w-full h-full object-cover group-hover:scale-105 transition duration-300"
                     loading="lazy" />
                <div class="absolute inset-0 bg-gradient-to-t from-slate-950/80 via-transparent to-transparent opacity-0 group-hover:opacity-100 transition duration-200 flex flex-col justify-between p-2">
                  <div class="flex justify-end">
                    <a :href="safeUrl(p.link || ('https://www.pinterest.com/pin/' + encodeURIComponent(p.id || p.pin_id) + '/'))" target="_blank" rel="noopener noreferrer" aria-label="Open pin on Pinterest" class="p-1 rounded bg-slate-950/70 text-white hover:bg-slate-900 transition">
                      <i data-lucide="external-link" class="w-3.5 h-3.5" aria-hidden="true"></i>
                    </a>
                  </div>
                  <div class="text-[11px] text-white line-clamp-2" x-text="decodeText(p.title || p.description || 'Pinterest Pin')"></div>
                </div>
              </div>
              <div class="p-2 border-t border-slate-100 dark:border-slate-800 space-y-1 text-[11px] font-mono tabular-nums text-slate-600 dark:text-slate-300">
                <div class="flex items-center justify-between">
                  <span class="flex items-center gap-1 font-semibold">
                    <i data-lucide="bookmark" class="w-3 h-3" aria-hidden="true"></i>
                    <span x-text="formatNumber(p.save_count ?? p.saves ?? 0)"></span>
                  </span>
                  <span class="text-[10px] text-slate-500 dark:text-slate-400" x-text="(p.published_at || p.created_at_pinterest || p.created_at) ? new Date(p.published_at || p.created_at_pinterest || p.created_at).toLocaleDateString() : 'Live'"></span>
                </div>
                <div class="flex items-center justify-end text-[10px]">
${pinActionFooterHtml}
                </div>
              </div>
            </div>`
    : `<div class="group relative rounded-xl overflow-hidden border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900 flex flex-col justify-between hover:border-slate-400 dark:hover:border-slate-600 transition">
              <div class="relative aspect-[2/3] overflow-hidden bg-slate-100 dark:bg-slate-950">
                <img :src="safeImg(resolveHdImageUrl(p.image_hd_url || p.image_large_url || p.image_url))"
                     :alt="decodeText(p.title || 'Pin')"
                     class="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                     loading="lazy"
                     @error="window.handlePinImgError && window.handlePinImgError($el)" />
                <div class="absolute bottom-0 inset-x-0 bg-gradient-to-t from-slate-950/85 via-slate-950/35 to-transparent p-2 flex items-center justify-between text-[10px] font-mono tabular-nums text-white">
                  <span class="font-semibold inline-flex items-center gap-1">
                    <i data-lucide="bookmark" class="w-3 h-3 shrink-0" aria-hidden="true"></i>
                    <span x-text="formatNumber(p.saves ?? p.save_count ?? 0)"></span>
                  </span>
                  <template x-if="p.created_at_pinterest || p.created_at">
                    <span class="text-slate-200 text-[10px]" x-text="formatUniversalAge(p.created_at_pinterest || p.created_at)"></span>
                  </template>
                </div>
              </div>

              <div class="p-2.5 space-y-1 bg-white dark:bg-slate-900">
                <a :href="'https://www.pinterest.com/pin/' + encodeURIComponent(p.id || p.pin_id) + '/'" target="_blank" rel="noopener noreferrer"
                   class="text-[11px] font-semibold text-slate-900 dark:text-slate-100 hover:underline line-clamp-1 block leading-snug"
                   x-text="decodeText(p.title || 'Untitled Pin')"></a>
                <div class="flex items-center justify-between gap-1 text-[10px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                  <span class="truncate" x-text="String(p.id || p.pin_id || '')"></span>
${pinActionFooterHtml}
                </div>
              </div>
            </div>`;

  return `  <!-- Creator & Board Quick Peek 50-Pin Visual Feed Modal -->
  <div x-show="isVisualFeedModalOpen" x-cloak
       class="fixed inset-0 z-50 overflow-y-auto bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-3 sm:p-6"
       @keydown.escape.window="isVisualFeedModalOpen = false">
    <div class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl w-full max-w-5xl max-h-[90vh] shadow-2xl flex flex-col text-slate-900 dark:text-slate-100 overflow-hidden"
         role="dialog" aria-modal="true" aria-label="Quick Peek 50 Visual Feed"
         @click.away="isVisualFeedModalOpen = false">

      <div class="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 p-4 bg-slate-50 dark:bg-slate-950/60 shrink-0">
        <div class="flex items-center gap-3 min-w-0">
          <template x-if="safeImg(visualFeedUser?.image_xlarge_url || visualFeedUser?.image_medium_url || visualFeedUser?.image_small_url)">
            <img :src="safeImg(visualFeedUser?.image_xlarge_url || visualFeedUser?.image_medium_url || visualFeedUser?.image_small_url)" alt="Creator avatar" class="w-10 h-10 rounded-full object-cover border border-slate-200 dark:border-slate-800 shrink-0" />
          </template>
          <div class="min-w-0">
            <div class="flex flex-wrap items-center gap-2">
              <h3 class="font-semibold text-sm sm:text-base text-slate-900 dark:text-slate-100 truncate" x-text="decodeText(visualFeedUser?.full_name || ('@' + visualFeedUsername))"></h3>
              <span class="inline-flex items-center px-2 py-0.5 rounded-md text-[10px] font-mono tabular-nums font-medium bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 shrink-0"
                    x-text="boardFeedModalTitle ? 'Board Peek 50' : 'Quick Peek 50'">Quick Peek 50</span>
              <template x-if="boardFeedModalTitle">
                <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-sans font-semibold bg-slate-200/80 dark:bg-slate-800 text-slate-800 dark:text-slate-200 border border-slate-300/70 dark:border-slate-700 truncate max-w-[220px]">
                  <i data-lucide="layout-grid" class="w-3 h-3 shrink-0" aria-hidden="true"></i>
                  <span class="truncate" x-text="boardFeedModalTitle"></span>
                </span>
              </template>
            </div>
            <div class="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums mt-0.5">
              <span x-text="'@' + visualFeedUsername"></span>
              <span>·</span>
              <span x-text="visualFeedPins.length + ' latest pins'"></span>
              <template x-if="visualFeedUser?.follower_count">
                <span class="inline-flex items-center gap-2">
                  <span>·</span>
                  <span x-text="formatNumber(visualFeedUser.follower_count) + ' followers'"></span>
                </span>
              </template>
            </div>
          </div>
        </div>
        <button type="button" @click="isVisualFeedModalOpen = false" aria-label="Close visual feed modal"
                class="text-slate-500 hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-200 p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 transition cursor-pointer">
          <i data-lucide="x" class="w-4 h-4" aria-hidden="true"></i>
        </button>
      </div>

      <div class="p-4 overflow-y-auto flex-1">
        <div x-show="isVisualFeedLoading" class="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3 animate-pulse">
          <template x-for="i in 10" :key="i">
            <div class="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-950 aspect-[2/3] p-2">
              <div class="h-full bg-slate-200 dark:bg-slate-800 rounded-lg"></div>
            </div>
          </template>
        </div>

        <div x-show="!isVisualFeedLoading && visualFeedPins.length === 0" class="text-center py-12 text-slate-500 dark:text-slate-400 text-xs">
          ${emptyStateHtml}
        </div>

        <div x-show="!isVisualFeedLoading && visualFeedPins.length > 0" class="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3">
          <template x-for="p in visualFeedPins" :key="p.id || p.pin_id">
            ${pinCardHtml}
          </template>
        </div>
      </div>

      <div class="p-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 flex items-center justify-between text-xs shrink-0">
        <span class="font-mono tabular-nums text-slate-500 dark:text-slate-400 text-[11px]"
              x-text="boardFeedModalTitle ? ('Live board pins preview · ' + boardFeedModalTitle) : 'Latest public creator pins preview'"></span>
        <button type="button" @click="isVisualFeedModalOpen = false"
                class="px-4 py-1.5 rounded-xl text-xs font-semibold border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 transition cursor-pointer">
          Close
        </button>
      </div>
    </div>
  </div>`;
}
