/**
 * Shared Creator & Board Quick Peek 50-Pin Visual Feed Modal
 * Unified single-card layout across `/creators`, `/campaigns`, `/watchlist`, and `/pin/:id`.
 * Calm Slate Monochrome (`bg-slate-950/60`, zero dark-black chrome, zero emojis).
 * Strictly gates `/pin/:id` Dossier links on workspace-owned `p.in_workspace_db === true`
 * and enforces role-safe `+ Track Creator` / `+ Track` controls (omitted on Personal accounts).
 */
import { compactHtmlFragment } from '../shared-head.mjs';

export function renderCreatorVisualFeedModal(_opts = {}) {
  return compactHtmlFragment(`
  <div x-show="isVisualFeedModalOpen" x-cloak class="fixed inset-0 z-50 overflow-y-auto bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-3 sm:p-6" @click="closeVisualFeedModal()" @keydown.escape.window="closeVisualFeedModal()">
    <div class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl w-full max-w-5xl max-h-[90vh] shadow-2xl flex flex-col text-slate-900 dark:text-slate-100 overflow-hidden" role="dialog" aria-modal="true" aria-label="Quick Peek 50 Visual Feed" @click.stop>
      <div class="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 dark:border-slate-800 p-4 bg-slate-50 dark:bg-slate-950/60 shrink-0">
        <div class="flex items-center gap-3 min-w-0">
          <template x-if="safeImg(visualFeedUser?.image_xlarge_url || visualFeedUser?.image_medium_url || visualFeedUser?.image_small_url || visualFeedUser?.avatar_url)">
            <img :src="safeImg(visualFeedUser?.image_xlarge_url || visualFeedUser?.image_medium_url || visualFeedUser?.image_small_url || visualFeedUser?.avatar_url)" alt="Creator avatar" class="w-10 h-10 rounded-full object-cover border border-slate-200 dark:border-slate-800 shrink-0" />
          </template>
          <div class="min-w-0">
            <div class="flex flex-wrap items-center gap-1.5">
              <h3 class="font-semibold text-sm sm:text-base truncate" x-text="decodeText(visualFeedUser?.full_name || ('@' + visualFeedUsername))"></h3>
              <span class="px-2 py-0.5 rounded-md text-[10px] font-mono tabular-nums font-medium bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 shrink-0" x-text="boardFeedModalTitle ? 'Board Peek 50' : 'Quick Peek 50'">Quick Peek 50</span>
              <template x-if="visualFeedMeta?.is_personal_account">
                <span class="px-2 py-0.5 rounded-md text-[10px] font-semibold bg-amber-50 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-800/60 shrink-0">Personal Account</span>
              </template>
              <template x-if="boardFeedModalTitle">
                <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-semibold bg-slate-200/80 dark:bg-slate-800 border border-slate-300/70 dark:border-slate-700 truncate max-w-[200px]"><i data-lucide="layout-grid" class="w-3 h-3 shrink-0" aria-hidden="true"></i><span class="truncate" x-text="boardFeedModalTitle"></span></span>
              </template>
            </div>
            <div class="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums mt-0.5">
              <span x-text="'@' + visualFeedUsername"></span><span>·</span>
              <span x-text="getVisualFeedVisiblePins().length + ' of ' + visualFeedPins.length + ' pins'"></span>
              <template x-if="visualFeedUser?.follower_count"><span class="inline-flex items-center gap-2"><span>·</span><span x-text="formatNumber(visualFeedUser.follower_count) + ' followers'"></span></span></template>
            </div>
          </div>
        </div>
        <div class="flex items-center gap-2 shrink-0">
          <div class="inline-flex items-center rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-0.5 text-[11px] font-mono tabular-nums font-semibold" role="group" aria-label="Quick Peek pin display count">
            <template x-for="lim in [10, 25, 50]" :key="'vf-' + lim">
              <button type="button" @click="setVisualFeedDisplayLimit(lim)" :aria-pressed="visualFeedDisplayLimit === lim ? 'true' : 'false'" class="px-2 py-1 rounded-lg cursor-pointer" :class="visualFeedDisplayLimit === lim ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400'" x-text="lim"></button>
            </template>
          </div>
          <template x-if="!visualFeedMeta?.is_personal_account && visualFeedMeta?.can_track_creator">
            <button type="button" @click="trackCreatorFromVisualFeed()" :disabled="isVisualFeedEnrollingCreator" class="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 text-xs font-semibold disabled:opacity-50 cursor-pointer"><i data-lucide="user-plus" class="w-3.5 h-3.5" aria-hidden="true"></i><span x-text="isVisualFeedEnrollingCreator ? 'Tracking...' : '+ Track Creator'">+ Track Creator</span></button>
          </template>
          <button type="button" @click="closeVisualFeedModal()" aria-label="Close visual feed modal" class="inline-flex items-center justify-center w-8 h-8 text-slate-500 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"><i data-lucide="x" class="w-4 h-4" aria-hidden="true"></i></button>
        </div>
      </div>

      <div class="p-4 flex-1 min-h-0 overflow-y-auto">
        <div x-show="isVisualFeedLoading" class="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3 animate-pulse">
          <template x-for="i in 10" :key="i"><div class="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-950 aspect-[2/3] p-2"><div class="h-full bg-slate-200 dark:bg-slate-800 rounded-lg"></div></div></template>
        </div>
        <div x-show="!isVisualFeedLoading && visualFeedError" class="text-center py-12 text-rose-600 dark:text-rose-400 text-xs font-medium" x-text="visualFeedError"></div>
        <div x-show="!isVisualFeedLoading && !visualFeedError && visualFeedPins.length === 0" class="text-center py-12 text-slate-500 text-xs">No recent pins returned for this preview.</div>

        <div x-show="!isVisualFeedLoading && visualFeedPins.length > 0" class="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3">
          <template x-for="(p, idx) in getVisualFeedVisiblePins()" :key="(p.id || p.pin_id || 'pin') + '-' + idx">
            <div class="group relative rounded-xl overflow-hidden border border-slate-200 dark:border-slate-800 flex flex-col hover:border-slate-400 transition">
              <div class="relative w-full aspect-[2/3] shrink-0 overflow-hidden bg-slate-100 dark:bg-slate-950">
                <img :src="safeImg(resolveHdImageUrl(p.image_hd_url || p.image_large_url || p.image_url))" :alt="decodeText(p.title || 'Pin')" class="w-full h-full object-cover" loading="lazy" @error="window.handlePinImgError && window.handlePinImgError($el)" />
                <div class="absolute bottom-0 inset-x-0 bg-gradient-to-t from-slate-950/90 to-transparent p-2 flex items-center justify-between gap-1 text-[10px] font-mono tabular-nums text-white">
                  <div class="flex items-center gap-1.5 min-w-0">
                    <span class="font-semibold inline-flex items-center gap-0.5" title="Saves"><i data-lucide="bookmark" class="w-2.5 h-2.5 shrink-0" aria-hidden="true"></i><span x-text="formatNumber(p.saves ?? p.save_count)"></span></span>
                    <template x-if="Number(p.repins ?? p.repin_count ?? 0) > 0"><span class="text-slate-200" title="Repins" x-text="'R ' + formatCompactNum(p.repins ?? p.repin_count)"></span></template>
                    <template x-if="Number(p.done_count ?? 0) > 0"><span class="text-slate-200" title="Done" x-text="'D ' + formatCompactNum(p.done_count)"></span></template>
                  </div>
                  <template x-if="p.created_at_pinterest || p.created_at"><span class="text-slate-200 shrink-0" x-text="formatUniversalAge(p.created_at_pinterest || p.created_at)"></span></template>
                </div>
              </div>
              <div class="p-2 flex-1 flex flex-col justify-between gap-1.5">
                <div class="space-y-1">
                  <a :href="safeUrl('https://www.pinterest.com/pin/' + encodeURIComponent(p.id || p.pin_id) + '/')" target="_blank" rel="noopener noreferrer" class="text-xs font-semibold hover:underline line-clamp-2 leading-snug" x-text="decodeText(p.title || 'Untitled Pin')"></a>
                  <template x-if="p.destination_url"><a :href="safeUrl(p.destination_url)" target="_blank" rel="noopener noreferrer" class="inline-flex items-center gap-1 text-[10px] font-mono text-slate-500 hover:underline max-w-full"><span class="truncate" x-text="p.domain || extractCleanDomain(p.destination_url)"></span><i data-lucide="external-link" class="w-2.5 h-2.5 shrink-0" aria-hidden="true"></i></a></template>
                </div>
                <div class="flex items-center justify-between gap-1 pt-1 text-[10px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                  <template x-if="!visualFeedMeta?.is_personal_account && visualFeedMeta?.can_track_pins">
                    <button type="button" @click="toggleQuickPeekPinTrack(p)" :disabled="Boolean(visualFeedTrackBusy[String(p.pin_id || p.id || '')])" class="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-md text-[10px] font-sans font-semibold cursor-pointer disabled:opacity-50" :class="p.is_tracked_daily ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800'">
                      <span x-show="p.is_tracked_daily" class="inline-flex items-center gap-0.5"><i data-lucide="check" class="w-2.5 h-2.5" aria-hidden="true"></i><span>Tracked</span></span>
                      <span x-show="!p.is_tracked_daily" class="inline-flex items-center gap-0.5"><i data-lucide="plus" class="w-2.5 h-2.5" aria-hidden="true"></i><span>Track</span></span>
                    </button>
                  </template>
                  <div class="flex items-center gap-1.5 ml-auto">
                    <template x-if="p.in_workspace_db === true"><a :href="'/pin/' + encodeURIComponent(p.id || p.pin_id)" target="_blank" rel="noopener noreferrer" class="text-slate-700 dark:text-slate-300 hover:underline inline-flex items-center gap-0.5 font-semibold"><span>Dossier</span><i data-lucide="arrow-up-right" class="w-3 h-3" aria-hidden="true"></i></a></template>
                    <template x-if="p.in_workspace_db !== true"><span class="inline-flex items-center gap-1"><span class="px-1 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-[9px] font-sans">Live Preview</span><a :href="safeUrl('https://www.pinterest.com/pin/' + encodeURIComponent(p.id || p.pin_id) + '/')" target="_blank" rel="noopener noreferrer" class="text-slate-700 dark:text-slate-300 hover:underline inline-flex items-center gap-0.5"><span>Pinterest</span><i data-lucide="external-link" class="w-2.5 h-2.5" aria-hidden="true"></i></a></span></template>
                  </div>
                </div>
              </div>
            </div>
          </template>
        </div>
      </div>

      <div class="p-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 flex items-center justify-between text-xs shrink-0">
        <span class="font-mono tabular-nums text-slate-500 text-[11px]" x-text="boardFeedModalTitle ? ('Live board pins preview · ' + boardFeedModalTitle) : 'Latest public creator pins preview'"></span>
        <button type="button" @click="closeVisualFeedModal()" class="px-4 py-1.5 rounded-xl text-xs font-semibold border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer">Close</button>
      </div>
    </div>
  </div>`);
}
