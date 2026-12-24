/**
 * src/ui/settings/settings-cards.mjs
 *
 * Calm Slate Monochrome SSR fragments for Settings Cards 1–3:
 * 1. Global Discovery & SERP Defaults (6 user-configurable controls)
 * 2. Watchlist Automation & Full-Sweep Cadence (4 user-configurable controls)
 * 3. Related Pins Graph Rules (5 user-configurable keys)
 */

import { renderIcon } from '../shared/pae-icon.mjs';

const LBL = 'block text-[11px] font-mono uppercase pae-muted mb-1';
const NUM_INPUT = 'pae-input pae-num w-full px-3 py-2 bg-slate-50 dark:bg-slate-950';
const SEL_INPUT = 'pae-input w-full px-3 py-2 bg-slate-50 dark:bg-slate-950';
const CHK = 'rounded border-slate-300 dark:border-slate-700 text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 cursor-pointer';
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

export function getSettingsCoreCardsHtml() {
  return `
      <!-- Card 1: Global Discovery & SERP Defaults -->
      <section aria-labelledby="settings-card-discovery-title" class="pae-card p-5 space-y-5">
        <div class="flex items-center gap-2.5 border-b pae-border pb-3">
          <div class="w-8 h-8 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 flex items-center justify-center shrink-0">
            ${renderIcon('sliders-horizontal', 'w-4 h-4')}
          </div>
          <div>
            <h2 id="settings-card-discovery-title" class="text-sm font-semibold pae-text">Global Discovery &amp; SERP Defaults</h2>
            <p class="text-xs pae-muted">Default qualification thresholds, SERP depth, guest discovery mode, and Newborn re-hunt cadence.</p>
          </div>
        </div>

        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label for="set-max-age" class="${LBL}">Max Pin Age (days)</label>
            <input id="set-max-age" type="number" min="1" max="3650" x-model.number="form.max_pin_age_days" class="${NUM_INPUT}" />
          </div>
          <div>
            <label for="set-min-repins" class="${LBL}">Min Re-pins</label>
            <input id="set-min-repins" type="number" min="0" max="10000000" x-model.number="form.min_repin_count" class="${NUM_INPUT}" />
          </div>
        </div>

        <div class="pt-3 border-t border-slate-100 dark:border-slate-800">
          <div>
            <label for="set-top-n" class="${LBL} mb-1.5">Default SERP Top N (5–50)</label>
            <div class="flex items-center gap-1.5 mb-2 flex-wrap">
              <template x-for="n in [10, 20, 25, 30, 50]" :key="n">
                <button
                  type="button"
                  @click="form.default_serp_top_n = n"
                  :aria-pressed="isStrictIntEqual(form.default_serp_top_n, n) ? 'true' : 'false'"
                  class="px-2.5 py-1 rounded-lg border text-[11px] pae-num font-semibold cursor-pointer transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                  :class="isStrictIntEqual(form.default_serp_top_n, n) ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900' : 'bg-slate-50 dark:bg-slate-950 border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'"
                  x-text="'Top ' + n"></button>
              </template>
            </div>
            <input id="set-top-n" type="number" min="5" max="50" x-model.number="form.default_serp_top_n" class="${NUM_INPUT}" />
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
      </section>

      <!-- Card 2 & Card 3 Grid -->
      <div class="grid grid-cols-1 lg:grid-cols-12 gap-5">

        <!-- Card 2: Workspace Watchlist Automation & Cadence -->
        <section aria-labelledby="settings-card-watchlist-title" class="lg:col-span-5 pae-card p-5 space-y-4">
          <div class="flex items-center gap-2.5 border-b pae-border pb-3">
            <div class="w-8 h-8 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 flex items-center justify-center shrink-0">
              ${renderIcon('calendar-clock', 'w-4 h-4')}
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
          </div>
        </section>

        <!-- Card 3: Related Pins Graph Rules (5 User-Configurable Keys) -->
        <section aria-labelledby="settings-card-graph-title" class="lg:col-span-7 pae-card p-5 space-y-4">
          <div class="flex items-center gap-2.5 border-b pae-border pb-3">
            <div class="w-8 h-8 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 flex items-center justify-center shrink-0">
              ${renderIcon('git-branch', 'w-4 h-4')}
            </div>
            <div>
              <h2 id="settings-card-graph-title" class="text-sm font-semibold pae-text">Related Pins Graph Rules</h2>
              <p class="text-xs pae-muted">Qualification thresholds for on-demand Related Pins extraction, Campaign seeding, and Watchlist Pin sweeps.</p>
            </div>
          </div>

          <div class="flex flex-wrap items-center gap-5">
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

          <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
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
          </div>
        </section>

      </div>
  `;
}
