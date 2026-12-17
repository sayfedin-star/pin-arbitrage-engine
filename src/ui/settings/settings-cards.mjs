/**
 * src/ui/settings/settings-cards.mjs
 *
 * Calm Slate Monochrome SSR fragments for Settings Cards 1–3:
 * 1. Global Discovery & SERP Defaults (including Default Capsule Mode & Extraction Targets)
 * 2. Watchlist Full-Sweep Cadence (Every 7 / 14 / 21 / 30 days)
 * 3. Related Pins Graph Rules (All 9 canonical keys)
 */

const LBL = 'block text-[11px] font-mono uppercase pae-muted mb-1';
const NUM_INPUT = 'pae-input pae-num w-full px-3 py-2 bg-slate-50 dark:bg-slate-950';
const SEL_INPUT = 'pae-input w-full px-3 py-2 bg-slate-50 dark:bg-slate-950';
const CHK = 'rounded border-slate-300 dark:border-slate-700 text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 cursor-pointer';
const EXT_NUM = 'pae-input pae-num w-full px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900';
const TOGGLE_ON = 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-400 dark:border-emerald-800';
const TOGGLE_OFF = 'bg-slate-100 text-slate-500 border-slate-200 dark:bg-slate-800 dark:text-slate-400 dark:border-slate-700';

function renderToggleCard({ id, title, desc, model, defaultOn = false, pad = 'p-3' }) {
  return `<div class="${pad} pae-panel flex items-start justify-between gap-3">
    <div class="space-y-0.5 min-w-0">
      <label for="${id}" class="block text-xs font-semibold pae-text cursor-pointer">${title}</label>
      <p class="text-[11px] pae-muted leading-relaxed">${desc}</p>
    </div>
    <div class="flex items-center gap-2 shrink-0 pt-0.5">
      <span class="text-[10px] font-mono uppercase font-semibold px-1.5 py-0.5 rounded border"
            :class="${model} ? '${TOGGLE_ON}' : '${TOGGLE_OFF}'"
            x-text="${model} ? 'ON' : 'OFF'">${defaultOn ? 'ON' : 'OFF'}</span>
      <input id="${id}" type="checkbox" x-model="${model}" class="${CHK}" />
    </div>
  </div>`;
}

function renderExtractionTargetCard({ id, label, checkLabel, checkModel, numModel, min, max, hint, hintExpr = '', numAria = '' }) {
  const header = checkModel
    ? `<div class="flex items-center justify-between gap-1"><label for="${id}" class="text-[11px] font-semibold text-slate-700 dark:text-slate-300">${label}</label><input type="checkbox" aria-label="${checkLabel}" x-model="${checkModel}" class="${CHK}" /></div>`
    : `<label for="${id}" class="block text-[11px] font-semibold text-slate-700 dark:text-slate-300">${label}</label>`;
  return `<div class="p-3 pae-panel space-y-1.5">
    ${header}
    <input id="${id}" type="number" min="${min}" max="${max}" aria-describedby="${id}-hint" x-model.number="${numModel}"${numAria ? ` aria-label="${numAria}"` : ''} class="${EXT_NUM}" />
    <p id="${id}-hint" class="text-[10px] pae-num leading-snug pae-muted"${hintExpr ? ` x-text="${hintExpr}"` : ''}>${hint}</p>
  </div>`;
}

export function getSettingsCoreCardsHtml() {
  const extractionCards = [
    renderExtractionTargetCard({ id: 'ext-search', label: 'Search', checkLabel: 'Enable Search extraction', checkModel: 'form.extraction_targets.search.enabled', numModel: 'form.extraction_targets.search.target_pins', min: 10, max: 1000, hint: 'Auth ~820/query · Guest 2 pages + creator lookup' }),
    renderExtractionTargetCard({ id: 'ext-boards', label: 'Boards', checkLabel: 'Enable Boards extraction', checkModel: 'form.extraction_targets.boards.enabled', numModel: 'form.extraction_targets.boards.max_boards', min: 1, max: 50, numAria: 'Max boards to scan', hint: '~820 fresh · Zero-cookie (cap 50)' }),
    renderExtractionTargetCard({ id: 'ext-board-pins', label: 'Pins / Board', numModel: 'form.extraction_targets.boards.target_pins_per_board', min: 10, max: 400, hint: 'Auth ~360 · Zero-cookie 250/pg', hintExpr: "'Auth ~360 · Zero-cookie 250/pg · ' + boardPagesHint()" }),
    renderExtractionTargetCard({ id: 'ext-ideas', label: 'Idea Page', checkLabel: 'Enable Idea Page extraction', checkModel: 'form.extraction_targets.idea_page.enabled', numModel: 'form.extraction_targets.idea_page.target_pins', min: 10, max: 1000, hint: 'Auth ~560/topic · Auto-pivots when Search ON' }),
    renderExtractionTargetCard({ id: 'ext-related', label: 'Related Pins', checkLabel: 'Enable Related Pins extraction', checkModel: 'form.extraction_targets.related_pins.enabled', numModel: 'form.extraction_targets.related_pins.target_pins', min: 10, max: 2000, hint: 'Auth ~500/seed · Auto-background only (manual 1-click always enabled)' }),
    renderExtractionTargetCard({ id: 'ext-home', label: 'Home Feed', checkLabel: 'Enable Home Feed extraction', checkModel: 'form.extraction_targets.home_feed.enabled', numModel: 'form.extraction_targets.home_feed.target_pins', min: 10, max: 2000, hint: 'Auth 1,900+ scroll · Cookie required' })
  ].join('');

  return `
      <!-- Card 1: Global Discovery & SERP Defaults -->
      <section aria-labelledby="settings-card-discovery-title" class="pae-card p-5 space-y-5">
        <div class="flex items-center gap-2.5 border-b pae-border pb-3">
          <div class="w-8 h-8 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 flex items-center justify-center shrink-0">
            <i data-lucide="sliders-horizontal" class="w-4 h-4" aria-hidden="true"></i>
          </div>
          <div>
            <h2 id="settings-card-discovery-title" class="text-sm font-semibold pae-text">Global Discovery &amp; SERP Defaults</h2>
            <p class="text-xs pae-muted">Default qualification thresholds, SERP depth, capsule mode, and surface extraction targets.</p>
          </div>
        </div>

        <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div>
            <label for="set-max-age" class="${LBL}">Max Pin Age (days)</label>
            <input id="set-max-age" type="number" min="1" max="3650" x-model.number="form.max_pin_age_days" class="${NUM_INPUT}" />
          </div>
          <div>
            <label for="set-min-repins" class="${LBL}">Min Re-pins</label>
            <input id="set-min-repins" type="number" min="0" max="10000000" x-model.number="form.min_repin_count" class="${NUM_INPUT}" />
          </div>
          <div>
            <label for="set-min-saves" class="${LBL}">Min Saves (0 = ignored)</label>
            <input id="set-min-saves" type="number" min="0" max="10000000" x-model.number="form.min_save_count" class="${NUM_INPUT}" />
          </div>
        </div>

        <div class="grid grid-cols-1 md:grid-cols-3 gap-4 pt-3 border-t border-slate-100 dark:border-slate-800">
          <div>
            <label for="set-top-n" class="${LBL} mb-1.5">Default SERP Top N (5–100)</label>
            <div class="flex items-center gap-1.5 mb-2 flex-wrap">
              <template x-for="n in [10, 20, 25, 30, 50]" :key="n">
                <button
                  type="button"
                  @click="form.default_serp_top_n = n"
                  :aria-pressed="Number(form.default_serp_top_n) === n ? 'true' : 'false'"
                  class="px-2.5 py-1 rounded-lg border text-[11px] pae-num font-semibold cursor-pointer transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                  :class="Number(form.default_serp_top_n) === n ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900' : 'bg-slate-50 dark:bg-slate-950 border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'"
                  x-text="'Top ' + n"></button>
              </template>
            </div>
            <input id="set-top-n" type="number" min="5" max="100" x-model.number="form.default_serp_top_n" class="${NUM_INPUT}" />
          </div>

          <div>
            <label for="set-exec-mode" class="${LBL} mb-1.5">Execution Mode</label>
            <select id="set-exec-mode" x-model="form.execution_mode" class="${SEL_INPUT}">
              <option value="fleet">Fleet (Default Parallel Workers)</option>
              <option value="auto">Auto (Fleet Taxonomy · Threshold-Routed)</option>
              <option value="direct">Direct (Single Request · 100-Term Taxonomy Cap)</option>
            </select>
            <p class="text-[11px] pae-muted mt-1.5">Fleet &amp; Auto shard taxonomy up to 5,000 terms; Direct caps at 100 terms/request.</p>
          </div>

          <div>
            <span class="${LBL} mb-1.5">Default Capsule Mode</span>
            <div class="inline-flex p-1 rounded-xl bg-slate-100 dark:bg-slate-950 border pae-border w-full" role="group" aria-label="Default capsule mode">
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
            <p class="text-[11px] pae-muted mt-1.5">Saved per workspace in database settings for Discovery Studio &amp; Campaign intake.</p>
          </div>
        </div>

        <!-- V6 SERP Auto-Track, Pure Guest Discovery & Newborn Cadence -->
        <div class="grid grid-cols-1 md:grid-cols-3 gap-4 pt-3 border-t border-slate-100 dark:border-slate-800">
          ${renderToggleCard({
            id: 'set-auto-track-creators',
            title: 'Auto-Track SERP Creators',
            desc: 'Automatically link active SERP creators into Campaign Creators for daily metrics-only tracking without adding them to Watchlist. Personal accounts and (0, 0) / (1, 1) shells are gated before insert while retaining their pins; tracked 404 accounts are preserved as Removed · 404 tombstones.',
            model: 'form.auto_track_serp_creators',
            defaultOn: true,
            pad: 'p-3.5'
          })}
          ${renderToggleCard({
            id: 'set-guest-only-discovery',
            title: 'Pure Guest Discovery (Zero-Cookie)',
            desc: 'Run Discovery Studio strictly in Zero-Cookie Guest mode with automatic pin ID resolution, keeping your stored Session Cookie Vault intact.',
            model: 'form.guest_only_discovery',
            defaultOn: false,
            pad: 'p-3.5'
          })}
          <div class="p-3.5 pae-panel space-y-2">
            <div class="flex items-center justify-between gap-2 text-xs">
              <span class="font-semibold pae-text">Default Newborn Re-Hunt Cadence</span>
              <span class="pae-num font-semibold pae-text" x-text="formatNewbornCadence(form.default_newborn_cadence_days)">Every 10d</span>
            </div>
            <div class="grid grid-cols-5 gap-1.5" role="group" aria-label="Default Newborn Re-Hunt Cadence">
              <template x-for="days in [0, 7, 10, 14, 30]" :key="days">
                <button
                  type="button"
                  @click="form.default_newborn_cadence_days = days"
                  :aria-pressed="Number(form.default_newborn_cadence_days) === days ? 'true' : 'false'"
                  class="px-2 py-1.5 rounded-lg border text-[11px] pae-num font-semibold transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                  :class="Number(form.default_newborn_cadence_days) === days ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900' : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'"
                  x-text="days === 0 ? 'Once' : (days + 'd')"></button>
              </template>
            </div>
            <p class="text-[11px] pae-muted">Default re-hunt schedule inherited by campaigns unless overridden.</p>
          </div>
        </div>

        <!-- Default Extraction Targets -->
        <div class="pt-3 border-t border-slate-100 dark:border-slate-800 space-y-3">
          <div class="flex items-center justify-between">
            <h3 class="text-xs font-semibold uppercase tracking-wider text-slate-600 dark:text-slate-300">Default Extraction Targets</h3>
            <span class="text-[11px] font-mono pae-muted">Applied across Discovery launches</span>
          </div>
          <div class="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">${extractionCards}</div>
        </div>
      </section>

      <!-- Card 2 & Card 3 Grid -->
      <div class="grid grid-cols-1 lg:grid-cols-12 gap-5">

        <!-- Card 2: Workspace Watchlist Automation & Cadence -->
        <section aria-labelledby="settings-card-watchlist-title" class="lg:col-span-5 pae-card p-5 space-y-4">
          <div class="flex items-center gap-2.5 border-b pae-border pb-3">
            <div class="w-8 h-8 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 flex items-center justify-center shrink-0">
              <i data-lucide="calendar-clock" class="w-4 h-4" aria-hidden="true"></i>
            </div>
            <div>
              <h2 id="settings-card-watchlist-title" class="text-sm font-semibold pae-text">Workspace Watchlist Automation</h2>
              <p class="text-xs pae-muted">Independent controls for daily Watchlist metrics polling and periodic full-catalog sweeps.</p>
            </div>
          </div>

          <div class="space-y-2.5">
            ${renderToggleCard({
              id: 'set-wl-daily-metrics',
              title: 'Daily Metrics Polling',
              desc: 'Poll daily metrics for Watchlist creators, pins, and domains. Campaign items remain tracked and all Watchlist entries stay saved.',
              model: 'form.watchlist_daily_metrics_enabled',
              defaultOn: true
            })}
            ${renderToggleCard({
              id: 'set-wl-full-sweep',
              title: 'Periodic Full-Sweep',
              desc: 'Re-harvest full board catalogs on schedule for Watchlist creators set to full sweep.',
              model: 'form.watchlist_full_sweep_enabled',
              defaultOn: true
            })}
          </div>

          <div class="space-y-2.5 pt-2 border-t border-slate-100 dark:border-slate-800 transition-opacity" :class="form.watchlist_full_sweep_enabled ? '' : 'opacity-50'">
            <div class="flex items-center justify-between text-xs">
              <span class="font-semibold text-slate-700 dark:text-slate-300">Watchlist Full-Sweep Interval</span>
              <span class="pae-num pae-text font-semibold" x-text="form.watchlist_full_sweep_enabled ? ('Every ' + form.watchlist_sweep_interval_days + ' days') : ('Paused · Saved ' + form.watchlist_sweep_interval_days + 'd')">Every 7 days</span>
            </div>
            <div class="grid grid-cols-2 sm:grid-cols-4 gap-2" role="group" aria-label="Watchlist Full-Sweep Interval">
              <template x-for="days in [7, 14, 21, 30]" :key="days">
                <button
                  type="button"
                  :disabled="!form.watchlist_full_sweep_enabled"
                  :aria-pressed="Number(form.watchlist_sweep_interval_days) === days ? 'true' : 'false'"
                  @click="if (form.watchlist_full_sweep_enabled) form.watchlist_sweep_interval_days = days"
                  class="px-3 py-2 rounded-xl border text-xs pae-num font-semibold transition cursor-pointer disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                  :class="Number(form.watchlist_sweep_interval_days) === days ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900' : 'bg-slate-50 dark:bg-slate-950 border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'"
                  x-text="'Every ' + days + 'd'"></button>
              </template>
            </div>
          </div>

          <div class="space-y-2.5 pt-2 border-t border-slate-100 dark:border-slate-800">
            ${renderToggleCard({
              id: 'set-wl-pins-auto-related',
              title: 'Watchlist Pins Auto-Related',
              desc: 'Automatically extract related pins during scheduled Watchlist Pin sweeps.',
              model: 'form.watchlist_pins_auto_related_enabled',
              defaultOn: false
            })}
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
                class="pae-input pae-num w-24 px-2.5 py-1.5 bg-slate-50 dark:bg-slate-950 disabled:cursor-not-allowed" />
            </div>
          </div>
        </section>

        <!-- Card 3: Related Pins Graph Rules (All 9 Keys) -->
        <section aria-labelledby="settings-card-graph-title" class="lg:col-span-7 pae-card p-5 space-y-4">
          <div class="flex items-center gap-2.5 border-b pae-border pb-3">
            <div class="w-8 h-8 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 flex items-center justify-center shrink-0">
              <i data-lucide="git-branch" class="w-4 h-4" aria-hidden="true"></i>
            </div>
            <div>
              <h2 id="settings-card-graph-title" class="text-sm font-semibold pae-text">Related Pins Graph Rules</h2>
              <p class="text-xs pae-muted">Opt-in auto-trigger qualification thresholds for background Discovery and Campaign seeding. On-demand Extract Related and Watchlist Pin sweeps always run regardless of auto-trigger.</p>
            </div>
          </div>

          <div class="flex flex-wrap items-center gap-5">
            <label class="inline-flex items-center gap-2 text-xs font-semibold text-slate-800 dark:text-slate-200 cursor-pointer">
              <input type="checkbox" x-model="form.pin_graph_rules.auto_trigger_enabled" class="${CHK}" />
              <span>Enable Related Pins Auto-Trigger</span>
            </label>
            <label class="inline-flex items-center gap-2 text-xs font-semibold text-slate-800 dark:text-slate-200 cursor-pointer">
              <input type="checkbox" x-model="form.pin_graph_rules.linkless_only" class="${CHK}" />
              <span>Linkless Pins Only</span>
            </label>
          </div>

          <div>
            <label for="pg-engine-mode" class="${LBL}">Related Pins Engine</label>
            <select id="pg-engine-mode" aria-describedby="pg-engine-mode-hint" x-model="form.pin_graph_rules.engine_mode" class="${SEL_INPUT}">
              <option value="seo_pure">SEO Pure Match (RelatedPinFeed)</option>
              <option value="personalized">Personalized Graph (RelatedModules)</option>
              <option value="both">Dual Merge (SEO + Personalized)</option>
            </select>
            <p id="pg-engine-mode-hint" class="text-[11px] pae-muted mt-1">SEO Pure Match prioritizes higher external-link density and cleaner topical overlap across Related Pins and Deep Graph crawls.</p>
          </div>

          <div class="grid grid-cols-2 sm:grid-cols-3 gap-3">
            <div>
              <label for="pg-min-saves" class="${LBL}">Min Saves</label>
              <input id="pg-min-saves" type="number" min="0" max="10000000" x-model.number="form.pin_graph_rules.min_saves" class="${NUM_INPUT}" />
            </div>
            <div>
              <label for="pg-min-repins" class="${LBL}">Min Re-pins</label>
              <input id="pg-min-repins" type="number" min="0" max="10000000" x-model.number="form.pin_graph_rules.min_repins" class="${NUM_INPUT}" />
            </div>
            <div>
              <label for="pg-max-age" class="${LBL}">Max Pin Age (days)</label>
              <input id="pg-max-age" type="number" min="1" max="3650" x-model.number="form.pin_graph_rules.max_pin_age_days" class="${NUM_INPUT}" />
            </div>
            <div>
              <label for="pg-match-mode" class="${LBL}">Match Mode</label>
              <select id="pg-match-mode" aria-describedby="pg-match-mode-hint" x-model="form.pin_graph_rules.match_mode" class="${SEL_INPUT}">
                <option value="all">All Thresholds (AND)</option>
                <option value="any">Any Threshold (OR)</option>
              </select>
              <p id="pg-match-mode-hint" class="text-[10px] pae-muted mt-1" x-text="form.pin_graph_rules.match_mode === 'any' ? 'Requires EITHER Min Saves OR Min Re-pins (Max Pin Age &amp; Linkless gates always apply).' : 'Requires BOTH Min Saves AND Min Re-pins (within Max Pin Age &amp; Linkless gates).'">Requires BOTH Min Saves AND Min Re-pins (within Max Pin Age &amp; Linkless gates).</p>
            </div>
            <div>
              <label for="pg-max-pages" class="${LBL}">Max Graph Pages</label>
              <input id="pg-max-pages" type="number" min="1" max="200" x-model.number="form.pin_graph_rules.max_pages" class="${NUM_INPUT}" />
            </div>
            <div>
              <label for="pg-dedup-days" class="${LBL}">Seed Dedup (days)</label>
              <input id="pg-dedup-days" type="number" min="1" max="365" x-model.number="form.pin_graph_rules.seed_dedup_days" class="${NUM_INPUT}" />
            </div>
          </div>
        </section>

      </div>
  `;
}
