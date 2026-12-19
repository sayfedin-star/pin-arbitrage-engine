/**
 * src/ui/settings/settings-vault-and-profiles.mjs
 *
 * Calm Slate Monochrome SSR fragments for Settings Cards 4–6:
 * - Interest Taxonomy Harvester (Zero-Cookie cadence, cooldowns, caps, 7d empty retry)
 * - Write-Only Session Cookie Vault (Honest 5-state health + live Test Cookie)
 * - Workspace Switcher & CRUD (/api/workspaces)
 */

import { renderIcon } from '../shared/pae-icon.mjs';

const CHIP_BASE = 'pae-btn px-2 py-1.5 rounded-lg text-[11px] pae-num font-semibold';
const CHIP_ON = 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900';

function renderCardHeader(id, icon, title, subtitle, rightHtml) {
  return `<div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b pae-border pb-3">
    <div class="flex items-center gap-2.5">
      <div class="pae-badge w-8 h-8 p-0 rounded-xl justify-center shrink-0">${renderIcon(icon, 'w-4 h-4')}</div>
      <div>
        <h2 id="${id}" class="text-sm font-semibold pae-text">${title}</h2>
        <p class="text-xs pae-muted">${subtitle}</p>
      </div>
    </div>
    ${rightHtml}
  </div>`;
}

export function getSettingsSecondaryCardsHtml() {
  const numInputCls = 'pae-input w-full px-3 py-2 pae-num bg-slate-50 dark:bg-slate-950';
  const chkCls = 'rounded border-slate-300 dark:border-slate-700 text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 cursor-pointer';
  return `
      <!-- Card 4: Interest Taxonomy Harvester (Zero-Cookie) -->
      <section aria-labelledby="settings-card-taxonomy-title" class="pae-card p-5 space-y-5">
        ${renderCardHeader(
          'settings-card-taxonomy-title',
          'tags',
          'Interest Taxonomy Harvester',
          'Zero-Cookie Pinterest Ideas taxonomy cadence, unmapped cooldown, Active Discovery scope, and worker batch caps.',
          '<span class="pae-panel self-start sm:self-auto px-2.5 py-1 rounded-lg text-[11px] font-mono font-semibold text-slate-600 dark:text-slate-300">Zero-Cookie · 100y Cache</span>'
        )}

        <div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
          <div class="pae-panel p-3.5 space-y-2">
            <div class="flex items-center justify-between gap-2 text-xs">
              <span class="font-semibold pae-text">Default Taxonomy Refresh Cadence</span>
              <span class="pae-num font-semibold pae-text" x-text="formatTaxonomyRefresh(form.default_taxonomy_refresh_days)">Every 7d</span>
            </div>
            <div class="grid grid-cols-2 sm:grid-cols-4 gap-1.5" role="group" aria-label="Default Taxonomy Refresh Cadence">
              <template x-for="days in [0, 7, 14, 30]" :key="days">
                <button type="button" @click="form.default_taxonomy_refresh_days = days" :aria-pressed="Number(form.default_taxonomy_refresh_days) === days ? 'true' : 'false'" class="${CHIP_BASE}" :class="Number(form.default_taxonomy_refresh_days) === days ? '${CHIP_ON}' : ''" x-text="days === 0 ? 'Manual' : ('Every ' + days + 'd')"></button>
              </template>
            </div>
            <p class="text-[11px] pae-muted">Refresh cadence for active tracked keywords and pivots. Manual retains cached nodes until forced.</p>
          </div>

          <div class="pae-panel p-3.5 space-y-2">
            <label for="set-tax-annotation-cooldown" class="block text-xs font-semibold pae-text">Pin Annotation Cooldown</label>
            <select id="set-tax-annotation-cooldown" aria-describedby="set-tax-annotation-cooldown-hint" x-model.number="form.taxonomy_annotation_cooldown_days" class="pae-input w-full px-3 py-2">
              <option value="14">14 Days</option><option value="30">30 Days</option><option value="60">60 Days (Recommended)</option><option value="90">90 Days</option>
            </select>
            <p id="set-tax-annotation-cooldown-hint" class="text-[11px] pae-muted">Cached term volume cooldown (60d default) before re-querying InterestResource for already-cached tags. Distinct from the 7-Day Empty-Annotation Retry for 0-tag pins below.</p>
          </div>

          <div class="pae-panel p-3.5 space-y-2">
            <div class="flex items-center justify-between gap-2 text-xs">
              <span class="font-semibold pae-text">Unmapped Retry Cooldown</span>
              <span class="pae-num font-semibold pae-text" x-text="formatTaxonomyUnmappedRetry(form.taxonomy_unmapped_retry_days)">Every 30d</span>
            </div>
            <div class="grid grid-cols-2 sm:grid-cols-4 gap-1.5" role="group" aria-label="Unmapped Retry Cooldown">
              <template x-for="days in [14, 30, 60, 90]" :key="days">
                <button type="button" @click="form.taxonomy_unmapped_retry_days = days" :aria-pressed="Number(form.taxonomy_unmapped_retry_days) === days ? 'true' : 'false'" class="${CHIP_BASE}" :class="Number(form.taxonomy_unmapped_retry_days) === days ? '${CHIP_ON}' : ''" x-text="days + 'd'"></button>
              </template>
            </div>
            <p class="text-[11px] pae-muted">Minimum wait before re-checking definitively unmapped terms so daily runs stay focused on live ideas.</p>
          </div>

          <div class="pae-panel p-3.5 space-y-2">
            <div class="flex items-center justify-between gap-2 text-xs">
              <span class="font-semibold pae-text">Scheduled Min Pin Support</span>
              <span class="pae-num font-semibold pae-text" x-text="Number(form.taxonomy_min_annotation_pins) === 1 ? '1+ pin' : (form.taxonomy_min_annotation_pins + '+ pins')">1+ pin</span>
            </div>
            <div class="grid grid-cols-2 sm:grid-cols-4 gap-1.5" role="group" aria-label="Scheduled Min Pin Support">
              <template x-for="cnt in [1, 2, 3, 5]" :key="cnt">
                <button type="button" @click="form.taxonomy_min_annotation_pins = cnt" :aria-pressed="Number(form.taxonomy_min_annotation_pins) === cnt ? 'true' : 'false'" class="${CHIP_BASE}" :class="Number(form.taxonomy_min_annotation_pins) === cnt ? '${CHIP_ON}' : ''" x-text="cnt + '+'"></button>
              </template>
            </div>
            <p class="text-[11px] pae-muted">Minimum distinct pins for scheduled annotation harvesting. Interactive campaign and keyword syncs always resolve 1-pin tags.</p>
          </div>
        </div>

        <div class="grid grid-cols-1 md:grid-cols-3 gap-4 pt-3 border-t pae-border">
          <div>
            <label for="set-tax-daily-limit" class="pae-th font-mono block mb-1.5">Daily Scheduled Harvest Limit (100–5,000)</label>
            <input id="set-tax-daily-limit" type="number" min="100" max="5000" aria-describedby="set-tax-daily-limit-hint" x-model.number="form.taxonomy_daily_harvest_limit" class="${numInputCls}" />
            <p id="set-tax-daily-limit-hint" class="text-[11px] pae-muted mt-1">Max due terms harvested per nightly fleet run (sharded up to 20 parallel workers).</p>
          </div>
          <div>
            <label for="set-tax-interactive-limit" class="pae-th font-mono block mb-1.5">Interactive Sync Limit (50–5,000)</label>
            <input id="set-tax-interactive-limit" type="number" min="50" max="5000" aria-describedby="set-tax-interactive-limit-hint" x-model.number="form.taxonomy_interactive_sync_limit" class="${numInputCls}" />
            <p id="set-tax-interactive-limit-hint" class="text-[11px] pae-muted mt-1">Default term cap for manual Fleet and Auto taxonomy syncs (up to 5,000 across 20 shards). Direct mode is capped at 100 terms per request.</p>
          </div>
          <div class="pae-panel p-3.5 flex items-start justify-between gap-3">
            <div class="space-y-1 min-w-0">
              <label for="set-tax-scope-related" class="block text-xs font-semibold pae-text cursor-pointer">Include Related Pins in Scope</label>
              <p class="text-[11px] pae-muted leading-relaxed">Harvest annotations from crawled Related Pins alongside Search, Vault, Newborn, and Tracked pins. Competitor catalog-only board pins and Personal Watchlist pins stay excluded.</p>
            </div>
            <div class="flex items-center gap-2 shrink-0 pt-0.5">
              <span class="text-[10px] font-mono uppercase font-semibold px-1.5 py-0.5 rounded border" :class="form.taxonomy_scope_include_related ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-400 dark:border-emerald-800' : 'bg-slate-100 text-slate-500 border-slate-200 dark:bg-slate-800 dark:text-slate-400 dark:border-slate-700'" x-text="form.taxonomy_scope_include_related ? 'ON' : 'OFF'">ON</span>
              <input id="set-tax-scope-related" type="checkbox" x-model="form.taxonomy_scope_include_related" class="${chkCls}" />
            </div>
          </div>
        </div>

        <div class="pt-3 border-t pae-border">
          <div class="pae-panel p-3.5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
            <div class="flex items-start gap-3 min-w-0">
              <div class="flex items-center gap-2 shrink-0 pt-0.5">
                <input id="set-empty-ann-retry-enabled" type="checkbox" x-model="form.empty_annotation_retry_enabled" aria-describedby="set-empty-ann-retry-hint" class="${chkCls}" />
                <span class="text-[10px] font-mono uppercase font-semibold px-1.5 py-0.5 rounded border" :class="form.empty_annotation_retry_enabled ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-400 dark:border-emerald-800' : 'bg-slate-100 text-slate-500 border-slate-200 dark:bg-slate-800 dark:text-slate-400 dark:border-slate-700'" x-text="form.empty_annotation_retry_enabled ? 'ON' : 'OFF'">ON</span>
              </div>
              <div class="space-y-0.5 min-w-0">
                <label for="set-empty-ann-retry-enabled" class="block text-xs font-semibold pae-text cursor-pointer">7-Day Empty-Annotation Retry (Stage-1 Zero-Cookie PinResource)</label>
                <p id="set-empty-ann-retry-hint" class="text-[11px] pae-muted leading-relaxed">Pins with 0 visual annotations retry Stage-1 PinResource ONCE after this window (default 7d) to catch newly indexed Pinterest Vision Tags — separate from the 60-Day cached term volume cooldown above.</p>
              </div>
            </div>
            <div class="flex items-center gap-1.5 shrink-0 transition-opacity" :class="form.empty_annotation_retry_enabled ? '' : 'opacity-50'" role="group" aria-label="Empty-Annotation Retry Interval">
              <template x-for="days in [3, 7, 10, 14]" :key="'ear-' + days">
                <button type="button" :disabled="!form.empty_annotation_retry_enabled" @click="if (form.empty_annotation_retry_enabled) form.empty_annotation_retry_days = days" :aria-pressed="Number(form.empty_annotation_retry_days) === days ? 'true' : 'false'" class="${CHIP_BASE} px-2.5 disabled:cursor-not-allowed" :class="Number(form.empty_annotation_retry_days) === days ? '${CHIP_ON}' : ''" x-text="days + 'd'"></button>
              </template>
            </div>
          </div>
        </div>
      </section>

      <!-- Card 5: Write-Only Session Cookie Vault (#cookie) -->
      <section id="cookie" aria-labelledby="settings-card-cookie-title" class="pae-card p-5 space-y-4">
        ${renderCardHeader(
          'settings-card-cookie-title',
          'key-round',
          'Session Cookie Vault (Write-Only)',
          'Encrypted at rest and never displayed again. Enables authenticated deep-scroll surfaces when valid.',
          `<span class="self-start sm:self-auto px-2.5 py-1 rounded-lg border text-[11px] font-mono font-semibold" :class="cookieHealth === 'valid' ? 'bg-emerald-50 dark:bg-emerald-950/60 border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-400' : (cookieHealth === 'untested' ? 'bg-slate-100 dark:bg-slate-800 border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300' : ((cookieHealth === 'expired' || cookieHealth === 'decrypt_failed') ? 'bg-slate-900 dark:bg-slate-100 border-slate-900 dark:border-slate-100 text-white dark:text-slate-900' : 'bg-slate-50 dark:bg-slate-950 border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400'))" x-text="cookieHealth === 'valid' ? 'Valid (Verified Active)' : (cookieHealth === 'untested' ? 'Saved — Untested' : (cookieHealth === 'expired' ? 'Expired / Rejected' : (cookieHealth === 'decrypt_failed' ? 'Decrypt Failed' : 'Missing (Guest Mode)')))"></span>`
        )}

        <template x-if="cookieError || cookieLastError || cookieCheckedAt">
          <div class="space-y-2">
            <template x-if="cookieError">
              <div role="alert" class="pae-panel px-3 py-2 text-xs text-slate-800 dark:text-slate-200 font-mono break-words" x-text="cookieError"></div>
            </template>
            <template x-if="cookieLastError">
              <div class="pae-panel px-3 py-2 text-xs text-slate-800 dark:text-slate-200 font-mono break-words" x-text="'Status detail: ' + cookieLastError"></div>
            </template>
            <template x-if="cookieCheckedAt">
              <div class="text-[11px] pae-num pae-muted" x-text="'Last checked: ' + formatCookieCheckedAt(cookieCheckedAt)"></div>
            </template>
          </div>
        </template>

        <div class="pae-panel px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs" role="status" aria-label="Zone-A Guard telemetry">
          <div class="flex items-center gap-2 flex-wrap">
            <span class="font-semibold pae-text">Zone-A Guard</span>
            <span class="pae-num pae-muted" x-text="formatNumberSafe(zoneAGuard.daily_requests || 0) + ' / ' + formatNumberSafe(zoneAGuard.daily_cap || 1200) + ' daily requests'">0 / 1,200 daily requests</span>
            <template x-if="zoneAGuard.lease_active">
              <span class="px-1.5 py-0.5 rounded border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 text-[10px] font-mono text-slate-700 dark:text-slate-300">Lease active</span>
            </template>
          </div>
          <span class="px-2 py-0.5 rounded-md border text-[11px] font-mono font-semibold"
                :class="zoneAGuard.is_cooling_down ? 'bg-amber-50 dark:bg-amber-950/60 border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-300' : 'bg-emerald-50 dark:bg-emerald-950/60 border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-400'"
                x-text="zoneAGuard.is_cooling_down ? ('Cooling down until ' + formatZoneACooldownUntil(zoneAGuard.cooldown_until)) : 'Ready'">Ready</span>
        </div>

        <div class="space-y-3">
          <label for="zone-a-cookie-input" class="block text-xs font-semibold text-slate-700 dark:text-slate-200">Paste Pinterest Session Cookie (_pinterest_sess or full Cookie header)</label>
          <textarea id="zone-a-cookie-input" rows="3" x-model="cookieInput" autocomplete="off" spellcheck="false" placeholder="Paste raw Pinterest session cookie to store or rotate. Stored values are never displayed..." class="pae-input w-full px-3 py-2 font-mono bg-slate-50 dark:bg-slate-950"></textarea>

          <div class="flex flex-wrap items-center gap-2">
            <button type="button" @click="saveZoneACookie()" :disabled="isSavingCookie || isTestingCookie" class="pae-btn-pri px-4 py-2 disabled:opacity-50" x-text="isSavingCookie ? 'Saving...' : 'Save Cookie'"></button>
            <button type="button" @click="testZoneACookie()" :disabled="isTestingCookie || isSavingCookie || cookieHealth === 'missing'" class="pae-btn px-3.5 py-2 font-semibold disabled:opacity-40" x-text="isTestingCookie ? 'Testing...' : 'Test Cookie'">Test Cookie</button>
            <button type="button" @click="clearZoneACookie()" :disabled="isSavingCookie || isTestingCookie || cookieHealth === 'missing'" class="pae-btn px-3.5 py-2 font-semibold disabled:opacity-40">Clear Cookie</button>
          </div>
        </div>
      </section>

      <!-- Card 6: Workspace Switcher & CRUD (/api/workspaces) -->
      <section aria-labelledby="settings-card-workspaces-title" class="pae-card p-5 space-y-4">
        ${renderCardHeader(
          'settings-card-workspaces-title',
          'layers',
          'Workspaces',
          'Switch active tenant workspace, create new isolated workspaces, or rename existing ones.',
          '<span class="pae-badge rounded-md pae-num" x-text="workspaces.length + \' total\'"></span>'
        )}

        <form @submit.prevent="createWorkspace()" class="flex items-center gap-2">
          <label for="new-workspace-name" class="sr-only">New workspace name</label>
          <input id="new-workspace-name" type="text" required x-model="newWorkspaceName" placeholder="Create new workspace (e.g. Home Decor Brand)..." class="pae-input flex-1 px-3 py-2 bg-slate-50 dark:bg-slate-950" />
          <button type="submit" :disabled="isSavingWorkspace || !newWorkspaceName.trim()" class="pae-btn-pri px-3.5 py-2 disabled:opacity-50" x-text="isSavingWorkspace ? 'Creating...' : 'Create'"></button>
        </form>

        <div class="divide-y divide-slate-100 dark:divide-slate-800">
          <template x-for="ws in workspaces" :key="ws.id">
            <div class="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
              <div class="min-w-0 flex-1">
                <template x-if="editingWorkspaceId === ws.id">
                  <form @submit.prevent="saveWorkspaceRename(ws.id)" class="flex items-center gap-1.5">
                    <input type="text" required x-model="editingWorkspaceName" aria-label="Rename workspace" class="pae-input flex-1 px-2.5 py-1 rounded-lg bg-slate-50 dark:bg-slate-950" />
                    <button type="submit" :disabled="isSavingWorkspace" class="pae-btn-pri px-2.5 py-1 rounded-lg text-[11px]">Save</button>
                    <button type="button" @click="editingWorkspaceId = null" class="pae-btn px-2 py-1 rounded-lg text-[11px]">Cancel</button>
                  </form>
                </template>
                <template x-if="editingWorkspaceId !== ws.id">
                  <div class="flex items-center gap-2 flex-wrap">
                    <span class="font-semibold pae-text truncate" x-text="decodeText(ws.name)"></span>
                    <span class="pae-num text-[10px] pae-muted" x-text="'#' + ws.id"></span>
                    <template x-if="Number(ws.id) === Number(workspaceId)"><span class="px-2 py-0.5 rounded bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 text-[10px] font-mono font-semibold uppercase">Active</span></template>
                    <template x-if="ws.is_default"><span class="pae-badge rounded px-1.5 text-[10px] font-mono">Default</span></template>
                    <span class="text-[11px] pae-num pae-muted" x-text="Number(ws.campaign_count || 0) === 1 ? '1 campaign' : (Number(ws.campaign_count || 0) + ' campaigns')"></span>
                    <template x-if="ws.created_at">
                      <span class="text-[11px] pae-num pae-muted" x-text="formatWorkspaceCreatedAt(ws.created_at)"></span>
                    </template>
                  </div>
                </template>
              </div>
              <div class="flex items-center gap-1.5 shrink-0">
                <template x-if="Number(ws.id) !== Number(workspaceId)">
                  <button type="button" @click="switchActiveWorkspace(ws.id)" :disabled="isSwitchingWorkspace" class="pae-btn-pri px-2.5 py-1 rounded-lg text-[11px] disabled:opacity-50">Switch</button>
                </template>
                <button type="button" @click="startRenameWorkspace(ws)" class="pae-btn px-2.5 py-1 rounded-lg text-[11px] font-semibold">Rename</button>
                <button type="button" @click="deleteWorkspaceItem(ws)" :disabled="isWorkspaceDeleteDisabled(ws)" :title="workspaceDeleteTooltip(ws)" class="pae-btn px-2.5 py-1 rounded-lg text-[11px] font-semibold disabled:opacity-40 disabled:cursor-not-allowed">Delete</button>
              </div>
            </div>
          </template>
          <template x-if="!isLoading && workspaces.length === 0">
            <div class="py-6 text-center text-xs pae-muted">No workspaces loaded.</div>
          </template>
        </div>
      </section>
  `;
}
