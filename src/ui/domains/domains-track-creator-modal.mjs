/**
 * Compact Campaign Picker Modal for Unscoped `+ Track Creator`
 * (`src/ui/domains/domains-track-creator-modal.mjs`)
 *
 * Calm Slate Monochrome (`bg-slate-950/60`, zero emojis, WCAG AA focus rings).
 * Consistent with `creator-visual-feed-modal.mjs`: lets operators choose a target
 * workspace campaign when enrolling a non-personal business creator from unscoped
 * `/domains` or `/domains/:domain` without failing HTTP 400 or writing to Watchlist.
 */

export function renderDomainsTrackCreatorModal() {
  return `  <!-- Compact Campaign Picker Modal for Unscoped + Track Creator -->
  <div x-show="trackCreatorPickerOpen"
       x-cloak
       class="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4"
       @click="closeTrackCreatorPicker()">
    <div class="w-full max-w-sm rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-2xl p-5 flex flex-col gap-4"
         role="dialog"
         aria-modal="true"
         aria-labelledby="domains-track-creator-title"
         @click.stop>
      <div class="flex items-start justify-between gap-3">
        <div class="min-w-0">
          <h3 id="domains-track-creator-title" class="text-sm font-bold text-slate-900 dark:text-slate-100 tracking-tight">
            Track Creator in Campaign
          </h3>
          <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5 font-mono tabular-nums truncate"
             x-text="'@' + trackCreatorPickerHandle + (trackCreatorPickerDomain ? (' · ' + trackCreatorPickerDomain) : '')"></p>
        </div>
        <button type="button"
                @click="closeTrackCreatorPicker()"
                aria-label="Close campaign picker"
                class="w-7 h-7 rounded-lg text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 inline-flex items-center justify-center transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
          <i data-lucide="x" class="w-4 h-4" aria-hidden="true"></i>
        </button>
      </div>

      <div class="flex flex-col gap-1.5">
        <label for="domains-track-creator-folder" class="text-[11px] font-semibold text-slate-700 dark:text-slate-300">
          Target Campaign
        </label>
        <select id="domains-track-creator-folder"
                x-model="trackCreatorPickerFolderId"
                class="w-full h-9 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 text-xs font-medium text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-500 cursor-pointer">
          <template x-for="f in getTrackCreatorFolders()" :key="'tcp-f-' + f.id">
            <option :value="String(f.id)" x-text="decodeHtmlEntities(f.name || ('Campaign #' + f.id))"></option>
          </template>
        </select>
        <p class="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
          Enrolls this business creator in the selected campaign and unlocks their workspace profile.
        </p>
      </div>

      <div class="flex items-center justify-end gap-2 pt-1">
        <button type="button"
                @click="closeTrackCreatorPicker()"
                :disabled="trackCreatorSubmitting"
                class="px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 transition cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
          Cancel
        </button>
        <button type="button"
                @click="confirmTrackCreatorPicker()"
                :disabled="trackCreatorSubmitting || !trackCreatorPickerFolderId"
                class="px-3.5 py-1.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold transition inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
          <span x-text="trackCreatorSubmitting ? 'Tracking...' : '+ Track Creator'">+ Track Creator</span>
        </button>
      </div>
    </div>
  </div>
`;
}
