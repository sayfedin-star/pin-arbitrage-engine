/**
 * src/ui/settings/settings-overnight-card.mjs
 *
 * Calm Slate Monochrome SSR Card 8 for Global Overnight Pipeline Stages (`/settings`, `<= 100 NL`).
 * Instant-save toggles for Stages 2–5 across all workspaces; zero DOM-XSS sinks, reused utilities only.
 */

import { renderIcon } from '../shared/pae-icon.mjs';

const CHK = 'rounded border-slate-300 dark:border-slate-700 text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed';
const TOGGLE_ON = 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-400 dark:border-emerald-800';
const TOGGLE_OFF = 'bg-slate-100 text-slate-500 border-slate-200 dark:bg-slate-800 dark:text-slate-400 dark:border-slate-700';

const OVERNIGHT_STAGE_ROWS = Object.freeze([
  {
    key: 'stage2_creator_sync',
    id: 'set-overnight-stage2',
    title: 'Stage 2 · Creator Catalog Sync',
    desc: 'Harvests creator boards and catalog pins across active campaigns and Watchlist full-sweep creators.'
  },
  {
    key: 'stage3_taxonomy',
    id: 'set-overnight-stage3',
    title: 'Stage 3 · Interest Taxonomy Harvester',
    desc: 'Resolves unmapped Pinterest Ideas search volumes and visual annotation tags (Pass 1 &amp; Pass 2).'
  },
  {
    key: 'stage4_creator_metrics',
    id: 'set-overnight-stage4',
    title: 'Stage 4 · Creator Profile Metrics',
    desc: 'Polls daily creator audience metrics, follower counts, and total pins for tracked creators.'
  },
  {
    key: 'stage5_domain_intel',
    id: 'set-overnight-stage5',
    title: 'Stage 5 · Domain WHOIS &amp; ads.txt Intel',
    desc: 'Runs external WHOIS age and ads.txt network enrichment. When OFF, Stage 6 keeps /domains rollups fresh.'
  }
]);

function renderStageRow(stage) {
  return `<div class="pae-panel p-3.5 flex items-start justify-between gap-3">
    <div class="space-y-0.5 min-w-0">
      <label for="${stage.id}" class="block text-xs font-semibold pae-text cursor-pointer">${stage.title}</label>
      <p class="text-[11px] pae-muted leading-relaxed">${stage.desc}</p>
    </div>
    <div class="flex items-center gap-2 shrink-0 pt-0.5">
      <span class="text-[10px] font-mono uppercase font-semibold px-1.5 py-0.5 rounded border" :class="overnightStages.${stage.key} ? '${TOGGLE_ON}' : '${TOGGLE_OFF}'" x-text="savingOvernightStage === '${stage.key}' ? 'Saving...' : (overnightStages.${stage.key} ? 'ON' : 'OFF')">ON</span>
      <input id="${stage.id}" type="checkbox" :checked="Boolean(overnightStages.${stage.key})" :disabled="isLoadingSystemSettings || Boolean(savingOvernightStage) || savingFreshnessCap" @change="toggleOvernightStage('${stage.key}', $event.target.checked, $event.target)" class="${CHK}" />
    </div>
  </div>`;
}

export function getSettingsOvernightCardHtml() {
  return `
      <!-- Card 8: Global Overnight Pipeline Stages (Stages 2–5) -->
      <section id="overnight-stages" aria-labelledby="settings-card-overnight-title" class="pae-card p-5 space-y-4">
        <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b pae-border pb-3">
          <div class="flex items-center gap-2.5">
            <div class="pae-badge w-8 h-8 p-0 rounded-xl justify-center shrink-0">${renderIcon('clock', 'w-4 h-4')}</div>
            <div>
              <h2 id="settings-card-overnight-title" class="text-sm font-semibold pae-text">Global Overnight Pipeline Stages (Stages 2–5)</h2>
              <p class="text-xs pae-muted">Instant-save stage switches for the nightly orchestrator across every workspace.</p>
            </div>
          </div>
          <div class="flex items-center gap-2 flex-wrap self-start sm:self-auto">
            <span class="px-2.5 py-1 rounded-lg border text-[11px] font-mono font-semibold bg-amber-50 dark:bg-amber-950/60 border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-300">GLOBAL · ALL WORKSPACES</span>
            <span class="pae-badge rounded-lg text-[11px] pae-num font-semibold" x-text="overnightEnabledCount() + '/4 active'">4/4 active</span>
            <button type="button" @click="loadSystemSettings()" :disabled="isLoadingSystemSettings || Boolean(savingOvernightStage) || savingFreshnessCap" class="pae-btn px-2.5 py-1 rounded-lg text-[11px] font-semibold disabled:opacity-40">
              ${renderIcon('refresh-cw', 'w-3.5 h-3.5')}
              <span x-text="isLoadingSystemSettings ? 'Refreshing...' : 'Refresh'">Refresh</span>
            </button>
          </div>
        </div>

        <div class="pae-panel p-3.5 text-[11px] pae-muted leading-relaxed">
          <span class="font-semibold pae-text">Always-on core &amp; safety stages:</span> Stages 0 (Preflight), 1 (Daily Pulse), 6 (Maintenance, Retention &amp; Rollup), 7 (Overnight Tail Drain), and 8 (Audit Digest) remain active automatically. Disabling Stage 5 pauses external WHOIS/ads.txt enrichment while Stage 6 keeps /domains rollups fresh.
        </div>

        <template x-if="systemSettingsError">
          <div role="alert" class="pae-panel px-3 py-2 text-xs text-rose-700 dark:text-rose-300 font-mono break-words" x-text="systemSettingsError"></div>
        </template>

        <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
          ${OVERNIGHT_STAGE_ROWS.map(renderStageRow).join('\n          ')}
        </div>

        <div class="pae-panel p-3.5 flex items-start justify-between gap-3">
          <div class="space-y-0.5 min-w-0">
            <label for="set-overnight-enforce-freshness-cap" class="block text-xs font-semibold pae-text cursor-pointer">Enforce Daily Freshness Cap</label>
            <p class="text-[11px] pae-muted leading-relaxed">When ON, Stage 1B, Stage 2 Phase-2, and Stage 4 enforce daily freshness caps even on manual runs or retries. Default OFF lets manual/catch-up runs re-process eligible items.</p>
          </div>
          <div class="flex items-center gap-2 shrink-0 pt-0.5">
            <span class="text-[10px] font-mono uppercase font-semibold px-1.5 py-0.5 rounded border" :class="enforceDailyFreshnessCap ? '${TOGGLE_ON}' : '${TOGGLE_OFF}'" x-text="savingFreshnessCap ? 'Saving...' : (enforceDailyFreshnessCap ? 'ON' : 'OFF')">OFF</span>
            <input id="set-overnight-enforce-freshness-cap" type="checkbox" :checked="Boolean(enforceDailyFreshnessCap)" :disabled="isLoadingSystemSettings || Boolean(savingOvernightStage) || savingFreshnessCap" @change="toggleEnforceDailyFreshnessCap($event.target.checked, $event.target)" class="${CHK}" />
          </div>
        </div>

        <div class="flex flex-wrap items-center justify-between gap-2 pt-2 border-t pae-border text-[11px] pae-muted">
          <span>Changes save immediately and apply globally to the next overnight run.</span>
          <template x-if="systemSettingsUpdatedAt">
            <span class="pae-num" x-text="'Last updated ' + formatSystemSettingsUpdatedAtUtc(systemSettingsUpdatedAt)"></span>
          </template>
        </div>
      </section>
  `;
}
