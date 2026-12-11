/**
 * src/ui/settings/settings-taxonomy-card.mjs
 *
 * Calm Slate Monochrome SSR fragment for the Interest Taxonomy Harvester settings card.
 * Controls Zero-Cookie cadence, unmapped cooldown, Active Discovery scope, and batch limits.
 */

export function getSettingsTaxonomyCardHtml() {
  return `
      <!-- Card 4: Interest Taxonomy Harvester (Zero-Cookie) -->
      <section aria-labelledby="settings-card-taxonomy-title" class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 shadow-2xs space-y-5">
        <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-200 dark:border-slate-800 pb-3">
          <div class="flex items-center gap-2.5">
            <div class="w-8 h-8 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 flex items-center justify-center shrink-0">
              <i data-lucide="tags" class="w-4 h-4" aria-hidden="true"></i>
            </div>
            <div>
              <h2 id="settings-card-taxonomy-title" class="text-sm font-semibold text-slate-900 dark:text-slate-100">Interest Taxonomy Harvester</h2>
              <p class="text-xs text-slate-500 dark:text-slate-400">Zero-Cookie Pinterest Ideas taxonomy cadence, unmapped cooldown, Active Discovery scope, and worker batch caps.</p>
            </div>
          </div>
          <span class="self-start sm:self-auto px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-[11px] font-mono font-semibold text-slate-600 dark:text-slate-300">
            Zero-Cookie · 100y Cache
          </span>
        </div>

        <div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
          <div class="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 space-y-2">
            <div class="flex items-center justify-between gap-2 text-xs">
              <span class="font-semibold text-slate-900 dark:text-slate-100">Default Taxonomy Refresh Cadence</span>
              <span class="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100" x-text="formatTaxonomyRefresh(form.default_taxonomy_refresh_days)">Every 7d</span>
            </div>
            <div class="grid grid-cols-2 sm:grid-cols-4 gap-1.5" role="group" aria-label="Default Taxonomy Refresh Cadence">
              <template x-for="days in [0, 7, 14, 30]" :key="days">
                <button
                  type="button"
                  @click="form.default_taxonomy_refresh_days = days"
                  :aria-pressed="Number(form.default_taxonomy_refresh_days) === days ? 'true' : 'false'"
                  class="px-2 py-1.5 rounded-lg border text-[11px] font-mono tabular-nums font-semibold transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                  :class="Number(form.default_taxonomy_refresh_days) === days ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900' : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'"
                  x-text="days === 0 ? 'Manual' : ('Every ' + days + 'd')"></button>
              </template>
            </div>
            <p class="text-[11px] text-slate-500 dark:text-slate-400">
              Refresh cadence for active tracked keywords and pivots. Manual retains cached nodes until forced.
            </p>
          </div>

          <div class="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 space-y-2">
            <label for="set-tax-annotation-cooldown" class="block text-xs font-semibold text-slate-900 dark:text-slate-100">
              Pin Annotation Cooldown
            </label>
            <select
              id="set-tax-annotation-cooldown"
              aria-describedby="set-tax-annotation-cooldown-hint"
              x-model.number="form.taxonomy_annotation_cooldown_days"
              class="w-full px-3 py-2 text-xs rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
              <option value="14">14 Days</option>
              <option value="30">30 Days</option>
              <option value="60">60 Days (Recommended)</option>
              <option value="90">90 Days</option>
            </select>
            <p id="set-tax-annotation-cooldown-hint" class="text-[11px] text-slate-500 dark:text-slate-400">
              Cached term volume cooldown (60d default) before re-querying InterestResource for already-cached tags. Distinct from the 7-Day Empty-Annotation Retry for 0-tag pins below.
            </p>
          </div>

          <div class="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 space-y-2">
            <div class="flex items-center justify-between gap-2 text-xs">
              <span class="font-semibold text-slate-900 dark:text-slate-100">Unmapped Retry Cooldown</span>
              <span class="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100" x-text="formatTaxonomyUnmappedRetry(form.taxonomy_unmapped_retry_days)">Every 30d</span>
            </div>
            <div class="grid grid-cols-2 sm:grid-cols-4 gap-1.5" role="group" aria-label="Unmapped Retry Cooldown">
              <template x-for="days in [14, 30, 60, 90]" :key="days">
                <button
                  type="button"
                  @click="form.taxonomy_unmapped_retry_days = days"
                  :aria-pressed="Number(form.taxonomy_unmapped_retry_days) === days ? 'true' : 'false'"
                  class="px-2 py-1.5 rounded-lg border text-[11px] font-mono tabular-nums font-semibold transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                  :class="Number(form.taxonomy_unmapped_retry_days) === days ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900' : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'"
                  x-text="days + 'd'"></button>
              </template>
            </div>
            <p class="text-[11px] text-slate-500 dark:text-slate-400">
              Minimum wait before re-checking definitively unmapped terms so daily runs stay focused on live ideas.
            </p>
          </div>

          <div class="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 space-y-2">
            <div class="flex items-center justify-between gap-2 text-xs">
              <span class="font-semibold text-slate-900 dark:text-slate-100">Scheduled Min Pin Support</span>
              <span class="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100" x-text="Number(form.taxonomy_min_annotation_pins) === 1 ? '1+ pin' : (form.taxonomy_min_annotation_pins + '+ pins')">1+ pin</span>
            </div>
            <div class="grid grid-cols-2 sm:grid-cols-4 gap-1.5" role="group" aria-label="Scheduled Min Pin Support">
              <template x-for="cnt in [1, 2, 3, 5]" :key="cnt">
                <button
                  type="button"
                  @click="form.taxonomy_min_annotation_pins = cnt"
                  :aria-pressed="Number(form.taxonomy_min_annotation_pins) === cnt ? 'true' : 'false'"
                  class="px-2 py-1.5 rounded-lg border text-[11px] font-mono tabular-nums font-semibold transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                  :class="Number(form.taxonomy_min_annotation_pins) === cnt ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900' : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'"
                  x-text="cnt + '+'"></button>
              </template>
            </div>
            <p class="text-[11px] text-slate-500 dark:text-slate-400">
              Minimum distinct pins for scheduled annotation harvesting. Interactive campaign and keyword syncs always resolve 1-pin tags.
            </p>
          </div>
        </div>

        <div class="grid grid-cols-1 md:grid-cols-3 gap-4 pt-3 border-t border-slate-100 dark:border-slate-800">
          <div>
            <label for="set-tax-daily-limit" class="block text-[11px] font-mono uppercase text-slate-500 dark:text-slate-400 mb-1.5">Daily Scheduled Harvest Limit (100–5,000)</label>
            <input
              id="set-tax-daily-limit"
              type="number"
              min="100"
              max="5000"
              aria-describedby="set-tax-daily-limit-hint"
              x-model.number="form.taxonomy_daily_harvest_limit"
              class="w-full px-3 py-2 text-xs font-mono tabular-nums rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500" />
            <p id="set-tax-daily-limit-hint" class="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
              Max due terms harvested per nightly fleet run (sharded up to 20 parallel workers).
            </p>
          </div>

          <div>
            <label for="set-tax-interactive-limit" class="block text-[11px] font-mono uppercase text-slate-500 dark:text-slate-400 mb-1.5">Interactive Sync Limit (50–5,000)</label>
            <input
              id="set-tax-interactive-limit"
              type="number"
              min="50"
              max="5000"
              aria-describedby="set-tax-interactive-limit-hint"
              x-model.number="form.taxonomy_interactive_sync_limit"
              class="w-full px-3 py-2 text-xs font-mono tabular-nums rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500" />
            <p id="set-tax-interactive-limit-hint" class="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
              Default term cap for manual Fleet and Auto taxonomy syncs (up to 5,000 across 20 shards). Direct mode is capped at 100 terms per request.
            </p>
          </div>

          <div class="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 flex items-start justify-between gap-3">
            <div class="space-y-1 min-w-0">
              <label for="set-tax-scope-related" class="block text-xs font-semibold text-slate-900 dark:text-slate-100 cursor-pointer">
                Include Related Pins in Scope
              </label>
              <p class="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                Harvest annotations from crawled Related Pins alongside SERP, Vault, Newborn, and Tracked pins. Repins and catalog-only board pins stay excluded.
              </p>
            </div>
            <div class="flex items-center gap-2 shrink-0 pt-0.5">
              <span
                class="text-[10px] font-mono uppercase font-semibold px-1.5 py-0.5 rounded border"
                :class="form.taxonomy_scope_include_related ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-400 dark:border-emerald-800' : 'bg-slate-100 text-slate-500 border-slate-200 dark:bg-slate-800 dark:text-slate-400 dark:border-slate-700'"
                x-text="form.taxonomy_scope_include_related ? 'ON' : 'OFF'">ON</span>
              <input
                id="set-tax-scope-related"
                type="checkbox"
                x-model="form.taxonomy_scope_include_related"
                class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 cursor-pointer" />
            </div>
          </div>
        </div>
        <div class="pt-3 border-t border-slate-100 dark:border-slate-800">
          <div class="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
            <div class="flex items-start gap-3 min-w-0">
              <div class="flex items-center gap-2 shrink-0 pt-0.5">
                <input
                  id="set-empty-ann-retry-enabled"
                  type="checkbox"
                  x-model="form.empty_annotation_retry_enabled"
                  aria-describedby="set-empty-ann-retry-hint"
                  class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 cursor-pointer" />
                <span
                  class="text-[10px] font-mono uppercase font-semibold px-1.5 py-0.5 rounded border"
                  :class="form.empty_annotation_retry_enabled ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-400 dark:border-emerald-800' : 'bg-slate-100 text-slate-500 border-slate-200 dark:bg-slate-800 dark:text-slate-400 dark:border-slate-700'"
                  x-text="form.empty_annotation_retry_enabled ? 'ON' : 'OFF'">ON</span>
              </div>
              <div class="space-y-0.5 min-w-0">
                <label for="set-empty-ann-retry-enabled" class="block text-xs font-semibold text-slate-900 dark:text-slate-100 cursor-pointer">
                  7-Day Empty-Annotation Retry (Stage-1 Zero-Cookie PinResource)
                </label>
                <p id="set-empty-ann-retry-hint" class="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                  Pins with 0 visual annotations retry Stage-1 PinResource ONCE after this window (default 7d) to catch newly indexed Pinterest Vision Tags — separate from the 60-Day cached term volume cooldown above.
                </p>
              </div>
            </div>
            <div class="flex items-center gap-1.5 shrink-0 transition-opacity" :class="form.empty_annotation_retry_enabled ? '' : 'opacity-50'" role="group" aria-label="Empty-Annotation Retry Interval">
              <template x-for="days in [3, 7, 10, 14]" :key="'ear-' + days">
                <button
                  type="button"
                  :disabled="!form.empty_annotation_retry_enabled"
                  @click="if (form.empty_annotation_retry_enabled) form.empty_annotation_retry_days = days"
                  :aria-pressed="Number(form.empty_annotation_retry_days) === days ? 'true' : 'false'"
                  class="px-2.5 py-1.5 rounded-lg border text-[11px] font-mono tabular-nums font-semibold transition cursor-pointer disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                  :class="Number(form.empty_annotation_retry_days) === days ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900' : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'"
                  x-text="days + 'd'"></button>
              </template>
            </div>
          </div>
        </div>
      </section>
  `;
}
