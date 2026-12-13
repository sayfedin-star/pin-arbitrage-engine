/**
 * Shared Creator & Board Quick Peek 50-Pin Visual Feed Modal
 * Unified single-card layout across `/creators`, `/campaigns`, `/watchlist`, and `/pin/:id`.
 * Calm Slate Monochrome (`bg-slate-950/60`, zero dark-black chrome, zero emojis).
 * Strictly gates `/pin/:id` Dossier links on workspace-owned `p.in_workspace_db === true`
 * and enforces role-safe `+ Track Creator` (with campaign selector) / `+ Track` controls.
 */
import { compactHtmlFragment } from '../shared-head.mjs';

export function renderCreatorVisualFeedModal(_opts = {}) {
  return compactHtmlFragment(`
  <div x-show="isVisualFeedModalOpen" x-cloak class="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4" @click="closeVisualFeedModal()" @keydown.escape.window="closeVisualFeedModal()">
    <div class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl w-full max-w-5xl max-h-[90vh] shadow-2xl flex flex-col overflow-hidden" role="dialog" aria-modal="true" aria-label="Quick Peek 50" @click.stop>
      <div class="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 dark:border-slate-800 p-3.5 bg-slate-50 dark:bg-slate-950/60">
        <div class="flex items-center gap-3 min-w-0">
          <template x-if="safeImg(visualFeedUser?.image_medium_url||visualFeedUser?.image_small_url)">
            <img :src="safeImg(visualFeedUser?.image_medium_url||visualFeedUser?.image_small_url)" alt="Creator avatar" class="w-9 h-9 rounded-full object-cover border border-slate-200 dark:border-slate-800 shrink-0" />
          </template>
          <div class="min-w-0">
            <div class="flex flex-wrap items-center gap-1.5">
              <h3 class="font-semibold text-sm truncate" x-text="decodeText(visualFeedUser?.full_name||('@'+visualFeedUsername))"></h3>
              <span class="px-2 py-0.5 rounded text-[10px] font-mono bg-slate-100 dark:bg-slate-800" x-text="boardFeedModalTitle?'Board Peek 50':'Quick Peek 50'"></span>
              <template x-if="visualFeedMeta?.is_personal_account">
                <span class="px-2 py-0.5 rounded text-[10px] font-semibold bg-amber-50 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300">Personal Account</span>
              </template>
              <template x-if="boardFeedModalTitle">
                <span class="px-2 py-0.5 rounded text-[10px] font-semibold bg-slate-200/80 dark:bg-slate-800 truncate max-w-[180px]" x-text="boardFeedModalTitle"></span>
              </template>
            </div>
            <div class="flex items-center gap-2 text-xs text-slate-500 font-mono tabular-nums">
              <span x-text="'@'+visualFeedUsername+' · '+getVisualFeedVisiblePins().length+' of '+visualFeedPins.length+' pins'"></span>
              <template x-if="visualFeedUser?.follower_count"><span x-text="'· '+formatNumber(visualFeedUser.follower_count)+' followers'"></span></template>
            </div>
          </div>
        </div>
        <div class="flex items-center gap-2">
          <div class="inline-flex rounded-lg border border-slate-200 dark:border-slate-700 p-0.5 text-[11px] font-mono font-semibold" role="group" aria-label="Pin count">
            <template x-for="lim in [10,25,50]" :key="lim">
              <button type="button" @click="setVisualFeedDisplayLimit(lim)" :aria-pressed="visualFeedDisplayLimit===lim" class="px-2 py-0.5 rounded cursor-pointer" :class="visualFeedDisplayLimit===lim?'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900':'text-slate-500'" x-text="lim"></button>
            </template>
          </div>
          <template x-if="!visualFeedMeta?.is_personal_account && visualFeedMeta?.can_track_creator">
            <div class="inline-flex items-center gap-1.5">
              <template x-if="getVisualFeedFolders().length">
                <select x-model="visualFeedTrackFolderId" aria-label="Target campaign" class="h-8 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 text-xs max-w-[140px]">
                  <template x-for="f in getVisualFeedFolders()" :key="f.id"><option :value="String(f.id)" x-text="f.name"></option></template>
                </select>
              </template>
              <button type="button" @click="trackCreatorFromVisualFeed()" :disabled="isVisualFeedEnrollingCreator" class="px-2.5 py-1.5 rounded-lg bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 text-xs font-semibold disabled:opacity-50 cursor-pointer" x-text="isVisualFeedEnrollingCreator?'Tracking...':'+ Track Creator'"></button>
            </div>
          </template>
          <button type="button" @click="closeVisualFeedModal()" aria-label="Close" class="w-8 h-8 rounded-lg text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer text-lg leading-none">&times;</button>
        </div>
      </div>

      <div class="p-4 flex-1 min-h-0 overflow-y-auto">
        <div x-show="isVisualFeedLoading" class="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3 animate-pulse">
          <template x-for="i in 10" :key="i"><div class="rounded-xl bg-slate-200 dark:bg-slate-800 aspect-[2/3]"></div></template>
        </div>
        <div x-show="!isVisualFeedLoading && visualFeedError" class="text-center py-10 text-rose-600 dark:text-rose-400 text-xs" x-text="visualFeedError"></div>
        <div x-show="!isVisualFeedLoading && !visualFeedError && !visualFeedPins.length" class="text-center py-10 text-slate-500 text-xs">No recent pins returned for this preview.</div>

        <div x-show="!isVisualFeedLoading && visualFeedPins.length" class="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
          <template x-for="(p, idx) in getVisualFeedVisiblePins()" :key="(p.id||p.pin_id)+'-'+idx">
            <div class="rounded-xl overflow-hidden border border-slate-200 dark:border-slate-800 flex flex-col">
              <div class="relative aspect-[2/3] bg-slate-100 dark:bg-slate-950">
                <img :src="safeImg(resolveHdImageUrl(p.image_hd_url||p.image_large_url||p.image_url))" :alt="decodeText(p.title || 'Pin')" class="w-full h-full object-cover" loading="lazy" @error="window.handlePinImgError?.($el)" />
                <div class="absolute bottom-0 inset-x-0 bg-gradient-to-t from-slate-950/85 to-transparent p-2 flex items-center gap-1.5 text-[10px] font-mono tabular-nums text-white">
                  <span class="font-semibold" title="Saves" x-text="formatNumber(p.saves??p.save_count)"></span>
                  <template x-if="(p.repins??p.repin_count)>0"><span title="Repins" x-text="'R '+formatCompactNum(p.repins??p.repin_count)"></span></template>
                  <template x-if="p.done_count>0"><span title="Done" x-text="'D '+formatCompactNum(p.done_count)"></span></template>
                  <template x-if="p.created_at_pinterest || p.created_at"><span class="ml-auto shrink-0" x-text="formatUniversalAge(p.created_at_pinterest || p.created_at)"></span></template>
                </div>
              </div>
              <div class="p-2 flex-1 flex flex-col justify-between gap-1">
                <a :href="safeUrl('https://www.pinterest.com/pin/' + encodeURIComponent(p.id || p.pin_id) + '/')" target="_blank" rel="noopener noreferrer" class="text-xs font-semibold hover:underline line-clamp-2" x-text="decodeText(p.title||'Untitled Pin')"></a>
                <template x-if="p.destination_url"><a :href="safeUrl(p.destination_url)" target="_blank" rel="noopener noreferrer" class="truncate text-[10px] font-mono text-slate-500 hover:underline" x-text="p.domain||extractCleanDomain(p.destination_url)"></a></template>
                <div class="flex items-center gap-1 pt-1 text-[10px] font-mono text-slate-500">
                  <template x-if="!visualFeedMeta?.is_personal_account && visualFeedMeta?.can_track_pins">
                    <button type="button" @click="toggleQuickPeekPinTrack(p)" :disabled="visualFeedTrackBusy[p.pin_id||p.id]" class="px-1.5 py-0.5 rounded font-sans font-semibold cursor-pointer disabled:opacity-50" :class="p.is_tracked_daily?'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900':'border border-slate-200 dark:border-slate-700'" x-text="p.is_tracked_daily?'Tracked':'+ Track'"></button>
                  </template>
                  <template x-if="p.in_workspace_db === true"><a :href="'/pin/' + encodeURIComponent(p.id || p.pin_id)" target="_blank" rel="noopener noreferrer" class="ml-auto hover:underline font-semibold">Dossier</a></template>
                  <template x-if="p.in_workspace_db !== true"><span class="ml-auto inline-flex items-center gap-1"><span class="px-1 rounded bg-slate-100 dark:bg-slate-800 text-[9px] font-sans">Live Preview</span><a :href="safeUrl('https://www.pinterest.com/pin/' + encodeURIComponent(p.id || p.pin_id) + '/')" target="_blank" rel="noopener noreferrer" class="hover:underline">Pinterest</a></span></template>
                </div>
              </div>
            </div>
          </template>
        </div>
      </div>

      <div class="px-4 py-2.5 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between text-xs">
        <span class="font-mono text-slate-500 text-[11px]" x-text="boardFeedModalTitle?('Board · '+boardFeedModalTitle):'Public pins preview'"></span>
        <button type="button" @click="closeVisualFeedModal()" class="px-3 py-1 rounded-lg font-semibold border border-slate-200 dark:border-slate-700 cursor-pointer">Close</button>
      </div>
    </div>
  </div>`);
}
