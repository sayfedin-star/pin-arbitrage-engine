/**
 * src/ui/settings/settings-cards.mjs
 *
 * Calm Slate Monochrome SSR fragments for Settings Cards 1–3:
 * 1. Global Discovery & SERP Defaults (including Default Capsule Mode & Extraction Targets)
 * 2. Watchlist Full-Sweep Cadence (Every 7 / 14 / 21 / 30 days)
 * 3. Related Pins Graph Rules (All 9 canonical keys)
 */

export function getSettingsCoreCardsHtml() {
  return `
      <!-- Card 1: Global Discovery & SERP Defaults -->
      <section aria-labelledby="settings-card-discovery-title" class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 shadow-2xs space-y-5">
        <div class="flex items-center gap-2.5 border-b border-slate-200 dark:border-slate-800 pb-3">
          <div class="w-8 h-8 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 flex items-center justify-center shrink-0">
            <i data-lucide="sliders-horizontal" class="w-4 h-4" aria-hidden="true"></i>
          </div>
          <div>
            <h2 id="settings-card-discovery-title" class="text-sm font-semibold text-slate-900 dark:text-slate-100">Global Discovery &amp; SERP Defaults</h2>
            <p class="text-xs text-slate-500 dark:text-slate-400">Default qualification thresholds, daily SERP depth, capsule mode, and surface extraction budgets.</p>
          </div>
        </div>

        <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div>
            <label for="set-max-age" class="block text-[11px] font-mono uppercase text-slate-500 dark:text-slate-400 mb-1">Max Pin Age (days)</label>
            <input id="set-max-age" type="number" min="1" max="3650" x-model.number="form.max_pin_age_days" class="w-full px-3 py-2 text-xs font-mono tabular-nums rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-500" />
          </div>
          <div>
            <label for="set-min-repins" class="block text-[11px] font-mono uppercase text-slate-500 dark:text-slate-400 mb-1">Min Re-pins</label>
            <input id="set-min-repins" type="number" min="0" max="10000000" x-model.number="form.min_repin_count" class="w-full px-3 py-2 text-xs font-mono tabular-nums rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-500" />
          </div>
          <div>
            <label for="set-min-saves" class="block text-[11px] font-mono uppercase text-slate-500 dark:text-slate-400 mb-1">Min Saves (0 = ignored)</label>
            <input id="set-min-saves" type="number" min="0" max="10000000" x-model.number="form.min_save_count" class="w-full px-3 py-2 text-xs font-mono tabular-nums rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-500" />
          </div>
        </div>

        <div class="grid grid-cols-1 md:grid-cols-3 gap-4 pt-3 border-t border-slate-100 dark:border-slate-800">
          <div>
            <label for="set-top-n" class="block text-[11px] font-mono uppercase text-slate-500 dark:text-slate-400 mb-1.5">Default SERP Top N (5–100)</label>
            <div class="flex items-center gap-1.5 mb-2 flex-wrap">
              <template x-for="n in [10, 20, 25, 30, 50]" :key="n">
                <button
                  type="button"
                  @click="form.default_serp_top_n = n"
                  :aria-pressed="Number(form.default_serp_top_n) === n ? 'true' : 'false'"
                  class="px-2.5 py-1 rounded-lg border text-[11px] font-mono tabular-nums font-semibold cursor-pointer transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                  :class="Number(form.default_serp_top_n) === n ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900' : 'bg-slate-50 dark:bg-slate-950 border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'"
                  x-text="'Top ' + n"></button>
              </template>
            </div>
            <input id="set-top-n" type="number" min="5" max="100" x-model.number="form.default_serp_top_n" class="w-full px-3 py-2 text-xs font-mono tabular-nums rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-500" />
          </div>

          <div>
            <label for="set-exec-mode" class="block text-[11px] font-mono uppercase text-slate-500 dark:text-slate-400 mb-1.5">Execution Mode</label>
            <select id="set-exec-mode" x-model="form.execution_mode" class="w-full px-3 py-2 text-xs rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-500">
              <option value="fleet">Fleet (Default Parallel Workers)</option>
              <option value="auto">Auto (Fleet Taxonomy · Threshold-Routed)</option>
              <option value="direct">Direct (Single Request · 100-Term Taxonomy Cap)</option>
            </select>
            <p class="text-[11px] text-slate-500 dark:text-slate-400 mt-1.5">Fleet &amp; Auto shard taxonomy up to 5,000 terms; Direct caps at 100 terms/request.</p>
          </div>

          <div>
            <span class="block text-[11px] font-mono uppercase text-slate-500 dark:text-slate-400 mb-1.5">Default Capsule Mode</span>
            <div class="inline-flex p-1 rounded-xl bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 w-full" role="group" aria-label="Default capsule mode">
              <button
                type="button"
                @click="setDefaultCapsuleMode('smart_compound')"
                class="flex-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer"
                :class="defaultCapsuleMode === 'smart_compound' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'">
                Smart Compound
              </button>
              <button
                type="button"
                @click="setDefaultCapsuleMode('raw_capsule')"
                class="flex-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer"
                :class="defaultCapsuleMode === 'raw_capsule' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'">
                Raw Capsule
              </button>
            </div>
            <p class="text-[11px] text-slate-500 dark:text-slate-400 mt-1.5">Saved per workspace in database settings for Discovery Studio &amp; Campaign intake.</p>
          </div>
        </div>

        <!-- V6 SERP Auto-Track, Pure Guest Discovery & Newborn Cadence -->
        <div class="grid grid-cols-1 md:grid-cols-3 gap-4 pt-3 border-t border-slate-100 dark:border-slate-800">
          <div class="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 flex items-start justify-between gap-3">
            <div class="space-y-1 min-w-0">
              <label for="set-auto-track-creators" class="block text-xs font-semibold text-slate-900 dark:text-slate-100 cursor-pointer">
                Auto-Track SERP Creators
              </label>
              <p class="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                Automatically link active SERP creators into Campaign Creators for daily metrics-only tracking without adding them to your Watchlist. Dead (0, 0) and (1, 1) accounts are pruned automatically while keeping their pins.
              </p>
            </div>
            <div class="flex items-center gap-2 shrink-0 pt-0.5">
              <span
                class="text-[10px] font-mono uppercase font-semibold px-1.5 py-0.5 rounded border"
                :class="form.auto_track_serp_creators ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-400 dark:border-emerald-800' : 'bg-slate-100 text-slate-500 border-slate-200 dark:bg-slate-800 dark:text-slate-400 dark:border-slate-700'"
                x-text="form.auto_track_serp_creators ? 'ON' : 'OFF'">ON</span>
              <input
                id="set-auto-track-creators"
                type="checkbox"
                x-model="form.auto_track_serp_creators"
                class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-500 cursor-pointer" />
            </div>
          </div>

          <div class="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 flex items-start justify-between gap-3">
            <div class="space-y-1 min-w-0">
              <label for="set-guest-only-discovery" class="block text-xs font-semibold text-slate-900 dark:text-slate-100 cursor-pointer">
                Pure Guest Discovery (Zero-Cookie)
              </label>
              <p class="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                Run Discovery Studio strictly in Zero-Cookie Guest mode with automatic pin ID resolution, keeping your stored Session Cookie Vault intact.
              </p>
            </div>
            <div class="flex items-center gap-2 shrink-0 pt-0.5">
              <span
                class="text-[10px] font-mono uppercase font-semibold px-1.5 py-0.5 rounded border"
                :class="form.guest_only_discovery ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-400 dark:border-emerald-800' : 'bg-slate-100 text-slate-500 border-slate-200 dark:bg-slate-800 dark:text-slate-400 dark:border-slate-700'"
                x-text="form.guest_only_discovery ? 'ON' : 'OFF'">OFF</span>
              <input
                id="set-guest-only-discovery"
                type="checkbox"
                x-model="form.guest_only_discovery"
                class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 cursor-pointer" />
            </div>
          </div>

          <div class="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 space-y-2">
            <div class="flex items-center justify-between gap-2 text-xs">
              <span class="font-semibold text-slate-900 dark:text-slate-100">Default Newborn Re-Hunt Cadence</span>
              <span class="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100" x-text="formatNewbornCadence(form.default_newborn_cadence_days)">Every 10d</span>
            </div>
            <div class="grid grid-cols-5 gap-1.5" role="group" aria-label="Default Newborn Re-Hunt Cadence">
              <template x-for="days in [0, 7, 10, 14, 30]" :key="days">
                <button
                  type="button"
                  @click="form.default_newborn_cadence_days = days"
                  :aria-pressed="Number(form.default_newborn_cadence_days) === days ? 'true' : 'false'"
                  class="px-2 py-1.5 rounded-lg border text-[11px] font-mono tabular-nums font-semibold transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                  :class="Number(form.default_newborn_cadence_days) === days ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900' : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'"
                  x-text="days === 0 ? 'Once' : (days + 'd')"></button>
              </template>
            </div>
            <p class="text-[11px] text-slate-500 dark:text-slate-400">
              Periodic re-hunt schedule inherited by campaigns unless overridden.
            </p>
          </div>
        </div>

        <!-- Default Extraction Targets -->
        <div class="pt-3 border-t border-slate-100 dark:border-slate-800 space-y-3">
          <div class="flex items-center justify-between">
            <h3 class="text-xs font-semibold uppercase tracking-wider text-slate-600 dark:text-slate-300">Default Extraction Targets</h3>
            <span class="text-[11px] font-mono text-slate-500 dark:text-slate-400">Applied across Discovery launches</span>
          </div>
          <div class="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
            <div class="p-3 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 space-y-1.5">
              <div class="flex items-center justify-between gap-1">
                <label for="ext-search" class="text-[11px] font-semibold text-slate-700 dark:text-slate-300">Search</label>
                <input type="checkbox" aria-label="Enable Search extraction" x-model="form.extraction_targets.search.enabled" class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-500 cursor-pointer" />
              </div>
              <input id="ext-search" type="number" min="10" max="1000" aria-describedby="ext-search-hint" x-model.number="form.extraction_targets.search.target_pins" class="w-full px-2.5 py-1.5 text-xs font-mono tabular-nums rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100" />
              <p id="ext-search-hint" class="text-[10px] font-mono tabular-nums leading-snug text-slate-500 dark:text-slate-400">Auth ~820/query · Guest 2 pages + creator lookup</p>
            </div>

            <div class="p-3 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 space-y-1.5">
              <div class="flex items-center justify-between gap-1">
                <label for="ext-boards" class="text-[11px] font-semibold text-slate-700 dark:text-slate-300">Boards</label>
                <input type="checkbox" aria-label="Enable Boards extraction" x-model="form.extraction_targets.boards.enabled" class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-500 cursor-pointer" />
              </div>
              <input id="ext-boards" type="number" min="1" max="50" aria-describedby="ext-boards-hint" x-model.number="form.extraction_targets.boards.max_boards" aria-label="Max boards to scan" class="w-full px-2.5 py-1.5 text-xs font-mono tabular-nums rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100" />
              <p id="ext-boards-hint" class="text-[10px] font-mono tabular-nums leading-snug text-slate-500 dark:text-slate-400">~820 fresh · Zero-cookie (cap 50)</p>
            </div>

            <div class="p-3 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 space-y-1.5">
              <label for="ext-board-pins" class="block text-[11px] font-semibold text-slate-700 dark:text-slate-300">Pins / Board</label>
              <input id="ext-board-pins" type="number" min="10" max="400" aria-describedby="ext-board-pins-hint" x-model.number="form.extraction_targets.boards.target_pins_per_board" class="w-full px-2.5 py-1.5 text-xs font-mono tabular-nums rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100" />
              <p id="ext-board-pins-hint" class="text-[10px] font-mono tabular-nums leading-snug text-slate-500 dark:text-slate-400" x-text="'Auth ~360 · Zero-cookie 250/pg · ' + boardPagesHint()">Auth ~360 · Zero-cookie 250/pg</p>
            </div>

            <div class="p-3 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 space-y-1.5">
              <div class="flex items-center justify-between gap-1">
                <label for="ext-ideas" class="text-[11px] font-semibold text-slate-700 dark:text-slate-300">Idea Page</label>
                <input type="checkbox" aria-label="Enable Idea Page extraction" x-model="form.extraction_targets.idea_page.enabled" class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-500 cursor-pointer" />
              </div>
              <input id="ext-ideas" type="number" min="10" max="1000" aria-describedby="ext-ideas-hint" x-model.number="form.extraction_targets.idea_page.target_pins" class="w-full px-2.5 py-1.5 text-xs font-mono tabular-nums rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100" />
              <p id="ext-ideas-hint" class="text-[10px] font-mono tabular-nums leading-snug text-slate-500 dark:text-slate-400">Auth ~560/topic · Auto-pivots when Search ON</p>
            </div>

            <div class="p-3 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 space-y-1.5">
              <div class="flex items-center justify-between gap-1">
                <label for="ext-related" class="text-[11px] font-semibold text-slate-700 dark:text-slate-300">Related Pins</label>
                <input type="checkbox" aria-label="Enable Related Pins extraction" x-model="form.extraction_targets.related_pins.enabled" class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-500 cursor-pointer" />
              </div>
              <input id="ext-related" type="number" min="10" max="2000" aria-describedby="ext-related-hint" x-model.number="form.extraction_targets.related_pins.target_pins" class="w-full px-2.5 py-1.5 text-xs font-mono tabular-nums rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100" />
              <p id="ext-related-hint" class="text-[10px] font-mono tabular-nums leading-snug text-slate-500 dark:text-slate-400">Auth ~500/seed · Auto-background only (manual 1-click always enabled)</p>
            </div>

            <div class="p-3 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 space-y-1.5">
              <div class="flex items-center justify-between gap-1">
                <label for="ext-home" class="text-[11px] font-semibold text-slate-700 dark:text-slate-300">Home Feed</label>
                <input type="checkbox" aria-label="Enable Home Feed extraction" x-model="form.extraction_targets.home_feed.enabled" class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-500 cursor-pointer" />
              </div>
              <input id="ext-home" type="number" min="10" max="2000" aria-describedby="ext-home-hint" x-model.number="form.extraction_targets.home_feed.target_pins" class="w-full px-2.5 py-1.5 text-xs font-mono tabular-nums rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100" />
              <p id="ext-home-hint" class="text-[10px] font-mono tabular-nums leading-snug text-slate-500 dark:text-slate-400">Auth 1,900+ scroll · Cookie required</p>
            </div>
          </div>
        </div>
      </section>

      <!-- Card 2 & Card 3 Grid -->
      <div class="grid grid-cols-1 lg:grid-cols-12 gap-5">

        <!-- Card 2: Workspace Watchlist Automation & Cadence -->
        <section aria-labelledby="settings-card-watchlist-title" class="lg:col-span-5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 shadow-2xs space-y-4">
          <div class="flex items-center gap-2.5 border-b border-slate-200 dark:border-slate-800 pb-3">
            <div class="w-8 h-8 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 flex items-center justify-center shrink-0">
              <i data-lucide="calendar-clock" class="w-4 h-4" aria-hidden="true"></i>
            </div>
            <div>
              <h2 id="settings-card-watchlist-title" class="text-sm font-semibold text-slate-900 dark:text-slate-100">Workspace Watchlist Automation</h2>
              <p class="text-xs text-slate-500 dark:text-slate-400">Independent controls for daily Watchlist metrics polling and periodic full-catalog sweeps.</p>
            </div>
          </div>

          <div class="space-y-2.5">
            <div class="p-3 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 flex items-start justify-between gap-3">
              <div class="space-y-0.5 min-w-0">
                <label for="set-wl-daily-metrics" class="block text-xs font-semibold text-slate-900 dark:text-slate-100 cursor-pointer">
                  Daily Metrics Polling
                </label>
                <p class="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                  Poll daily metrics for Watchlist creators, pins, and domains. Items in active campaigns remain tracked and all Watchlist entries stay saved.
                </p>
              </div>
              <div class="flex items-center gap-2 shrink-0 pt-0.5">
                <span
                  class="text-[10px] font-mono uppercase font-semibold px-1.5 py-0.5 rounded border"
                  :class="form.watchlist_daily_metrics_enabled ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-400 dark:border-emerald-800' : 'bg-slate-100 text-slate-500 border-slate-200 dark:bg-slate-800 dark:text-slate-400 dark:border-slate-700'"
                  x-text="form.watchlist_daily_metrics_enabled ? 'ON' : 'OFF'">ON</span>
                <input
                  id="set-wl-daily-metrics"
                  type="checkbox"
                  x-model="form.watchlist_daily_metrics_enabled"
                  class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-500 cursor-pointer" />
              </div>
            </div>

            <div class="p-3 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 flex items-start justify-between gap-3">
              <div class="space-y-0.5 min-w-0">
                <label for="set-wl-full-sweep" class="block text-xs font-semibold text-slate-900 dark:text-slate-100 cursor-pointer">
                  Periodic Full-Sweep
                </label>
                <p class="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                  Re-harvest full board catalogs on schedule for Watchlist creators set to full sweep.
                </p>
              </div>
              <div class="flex items-center gap-2 shrink-0 pt-0.5">
                <span
                  class="text-[10px] font-mono uppercase font-semibold px-1.5 py-0.5 rounded border"
                  :class="form.watchlist_full_sweep_enabled ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-400 dark:border-emerald-800' : 'bg-slate-100 text-slate-500 border-slate-200 dark:bg-slate-800 dark:text-slate-400 dark:border-slate-700'"
                  x-text="form.watchlist_full_sweep_enabled ? 'ON' : 'OFF'">ON</span>
                <input
                  id="set-wl-full-sweep"
                  type="checkbox"
                  x-model="form.watchlist_full_sweep_enabled"
                  class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-500 cursor-pointer" />
              </div>
            </div>
          </div>

          <div class="space-y-2.5 pt-2 border-t border-slate-100 dark:border-slate-800 transition-opacity" :class="form.watchlist_full_sweep_enabled ? '' : 'opacity-50'">
            <div class="flex items-center justify-between text-xs">
              <span class="font-semibold text-slate-700 dark:text-slate-300">Watchlist Full-Sweep Interval</span>
              <span class="font-mono tabular-nums text-slate-900 dark:text-slate-100 font-semibold" x-text="form.watchlist_full_sweep_enabled ? ('Every ' + form.watchlist_sweep_interval_days + ' days') : ('Paused · Saved ' + form.watchlist_sweep_interval_days + 'd')">Every 7 days</span>
            </div>
            <div class="grid grid-cols-2 sm:grid-cols-4 gap-2" role="group" aria-label="Watchlist Full-Sweep Interval">
              <template x-for="days in [7, 14, 21, 30]" :key="days">
                <button
                  type="button"
                  :disabled="!form.watchlist_full_sweep_enabled"
                  :aria-pressed="Number(form.watchlist_sweep_interval_days) === days ? 'true' : 'false'"
                  @click="if (form.watchlist_full_sweep_enabled) form.watchlist_sweep_interval_days = days"
                  class="px-3 py-2 rounded-xl border text-xs font-mono tabular-nums font-semibold transition cursor-pointer disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                  :class="Number(form.watchlist_sweep_interval_days) === days ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900' : 'bg-slate-50 dark:bg-slate-950 border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'"
                  x-text="'Every ' + days + 'd'"></button>
              </template>
            </div>
          </div>

          <div class="space-y-2.5 pt-2 border-t border-slate-100 dark:border-slate-800">
            <div class="p-3 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 flex items-start justify-between gap-3">
              <div class="space-y-0.5 min-w-0">
                <label for="set-wl-pins-auto-related" class="block text-xs font-semibold text-slate-900 dark:text-slate-100 cursor-pointer">
                  Watchlist Pins Auto-Related
                </label>
                <p class="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                  Automatically extract related pins during scheduled Watchlist Pin sweeps.
                </p>
              </div>
              <div class="flex items-center gap-2 shrink-0 pt-0.5">
                <span
                  class="text-[10px] font-mono uppercase font-semibold px-1.5 py-0.5 rounded border"
                  :class="form.watchlist_pins_auto_related_enabled ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-400 dark:border-emerald-800' : 'bg-slate-100 text-slate-500 border-slate-200 dark:bg-slate-800 dark:text-slate-400 dark:border-slate-700'"
                  x-text="form.watchlist_pins_auto_related_enabled ? 'ON' : 'OFF'">OFF</span>
                <input
                  id="set-wl-pins-auto-related"
                  type="checkbox"
                  x-model="form.watchlist_pins_auto_related_enabled"
                  class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 cursor-pointer" />
              </div>
            </div>
            <div class="flex items-center justify-between gap-3 transition-opacity" :class="form.watchlist_pins_auto_related_enabled ? '' : 'opacity-50'">
              <label for="set-wl-pins-related-limit" class="text-xs font-semibold text-slate-700 dark:text-slate-300">Watchlist Seed Pins / Run (10–50)</label>
              <input
                id="set-wl-pins-related-limit"
                type="number"
                min="10"
                max="50"
                :disabled="!form.watchlist_pins_auto_related_enabled"
                x-model.number="form.watchlist_pins_related_limit"
                aria-label="Watchlist Seed Pins per Run (10 to 50)"
                class="w-24 px-2.5 py-1.5 text-xs font-mono tabular-nums rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500" />
            </div>
          </div>
        </section>

        <!-- Card 3: Related Pins Graph Rules (All 9 Keys) -->
        <section aria-labelledby="settings-card-graph-title" class="lg:col-span-7 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 shadow-2xs space-y-4">
          <div class="flex items-center gap-2.5 border-b border-slate-200 dark:border-slate-800 pb-3">
            <div class="w-8 h-8 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 flex items-center justify-center shrink-0">
              <i data-lucide="git-branch" class="w-4 h-4" aria-hidden="true"></i>
            </div>
            <div>
              <h2 id="settings-card-graph-title" class="text-sm font-semibold text-slate-900 dark:text-slate-100">Related Pins Graph Rules</h2>
              <p class="text-xs text-slate-500 dark:text-slate-400">Opt-in auto-trigger qualification thresholds for background Discovery and Campaign seeding. On-demand Extract Related and Watchlist Pin sweeps always run regardless of auto-trigger.</p>
            </div>
          </div>

          <div class="flex flex-wrap items-center gap-5">
            <label class="inline-flex items-center gap-2 text-xs font-semibold text-slate-800 dark:text-slate-200 cursor-pointer">
              <input type="checkbox" x-model="form.pin_graph_rules.auto_trigger_enabled" class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-500 cursor-pointer" />
              <span>Enable Related Pins Auto-Trigger</span>
            </label>
            <label class="inline-flex items-center gap-2 text-xs font-semibold text-slate-800 dark:text-slate-200 cursor-pointer">
              <input type="checkbox" x-model="form.pin_graph_rules.linkless_only" class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-500 cursor-pointer" />
              <span>Linkless Pins Only</span>
            </label>
          </div>

          <div>
            <label for="pg-engine-mode" class="block text-[11px] font-mono uppercase text-slate-500 dark:text-slate-400 mb-1">Related Pins Engine</label>
            <select id="pg-engine-mode" aria-describedby="pg-engine-mode-hint" x-model="form.pin_graph_rules.engine_mode" class="w-full px-3 py-2 text-xs rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
              <option value="seo_pure">SEO Pure Match (RelatedPinFeed)</option>
              <option value="personalized">Personalized Graph (RelatedModules)</option>
              <option value="both">Dual Merge (SEO + Personalized)</option>
            </select>
            <p id="pg-engine-mode-hint" class="text-[11px] text-slate-500 dark:text-slate-400 mt-1">SEO Pure Match prioritizes higher external-link density and cleaner topical overlap across Related Pins, Visual Lens, and Deep Graph crawls.</p>
          </div>

          <div class="grid grid-cols-2 sm:grid-cols-3 gap-3">
            <div>
              <label for="pg-min-saves" class="block text-[11px] font-mono uppercase text-slate-500 dark:text-slate-400 mb-1">Min Saves</label>
              <input id="pg-min-saves" type="number" min="0" max="10000000" x-model.number="form.pin_graph_rules.min_saves" class="w-full px-3 py-2 text-xs font-mono tabular-nums rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-500" />
            </div>
            <div>
              <label for="pg-min-repins" class="block text-[11px] font-mono uppercase text-slate-500 dark:text-slate-400 mb-1">Min Re-pins</label>
              <input id="pg-min-repins" type="number" min="0" max="10000000" x-model.number="form.pin_graph_rules.min_repins" class="w-full px-3 py-2 text-xs font-mono tabular-nums rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-500" />
            </div>
            <div>
              <label for="pg-max-age" class="block text-[11px] font-mono uppercase text-slate-500 dark:text-slate-400 mb-1">Max Pin Age (days)</label>
              <input id="pg-max-age" type="number" min="1" max="3650" x-model.number="form.pin_graph_rules.max_pin_age_days" class="w-full px-3 py-2 text-xs font-mono tabular-nums rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100" />
            </div>
            <div>
              <label for="pg-match-mode" class="block text-[11px] font-mono uppercase text-slate-500 dark:text-slate-400 mb-1">Match Mode</label>
              <select id="pg-match-mode" aria-describedby="pg-match-mode-hint" x-model="form.pin_graph_rules.match_mode" class="w-full px-3 py-2 text-xs rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100">
                <option value="all">All Thresholds (AND)</option>
                <option value="any">Any Threshold (OR)</option>
              </select>
              <p id="pg-match-mode-hint" class="text-[10px] text-slate-500 dark:text-slate-400 mt-1">Default AND: Max Pin Age AND Min Saves AND Min Re-pins.</p>
            </div>
            <div>
              <label for="pg-max-pages" class="block text-[11px] font-mono uppercase text-slate-500 dark:text-slate-400 mb-1">Max Graph Pages</label>
              <input id="pg-max-pages" type="number" min="1" max="200" x-model.number="form.pin_graph_rules.max_pages" class="w-full px-3 py-2 text-xs font-mono tabular-nums rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100" />
            </div>
            <div>
              <label for="pg-dedup-days" class="block text-[11px] font-mono uppercase text-slate-500 dark:text-slate-400 mb-1">Seed Dedup (days)</label>
              <input id="pg-dedup-days" type="number" min="1" max="365" x-model.number="form.pin_graph_rules.seed_dedup_days" class="w-full px-3 py-2 text-xs font-mono tabular-nums rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100" />
            </div>
          </div>
        </section>

      </div>
  `;
}
