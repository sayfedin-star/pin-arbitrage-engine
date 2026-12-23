/**
 * src/ui/settings/settings-vault-and-profiles.mjs
 *
 * Calm Slate Monochrome SSR fragments for Settings Cards 4–8:
 * - Card 4: Interest Taxonomy Harvester (Zero-Cookie cadence, cooldowns, Active Discovery scope, reactive empty retry)
 * - Card 5: Write-Only Multi-Cookie Pool Vault (instant-save shard cap + live pool manager)
 * - Card 6: Storage Telemetry & Opt-In History Retention (instant-save policy + safe manual prune)
 * - Card 7: Workspace Switcher & CRUD (/api/workspaces)
 * - Card 8: Global Overnight Pipeline Stages (Stages 2–5 instant-save switches)
 */

import { renderIcon } from '../shared/pae-icon.mjs';
import { getSettingsCookieVaultCardHtml } from './settings-cookie-pool.mjs';
import { getSettingsStorageCardHtml } from './settings-storage-card.mjs';
import { getSettingsOvernightCardHtml } from './settings-overnight-card.mjs';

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
  const chkCls = 'rounded border-slate-300 dark:border-slate-700 text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 cursor-pointer';
  return `
      <!-- Card 4: Interest Taxonomy Harvester (Zero-Cookie) -->
      <section aria-labelledby="settings-card-taxonomy-title" class="pae-card p-5 space-y-5">
        ${renderCardHeader(
          'settings-card-taxonomy-title',
          'tags',
          'Interest Taxonomy Harvester',
          'Zero-Cookie Pinterest Ideas taxonomy cadence, annotation &amp; unmapped cooldowns, Active Discovery scope, and empty-annotation retry.',
          '<span class="pae-panel self-start sm:self-auto px-2.5 py-1 rounded-lg text-[11px] font-mono font-semibold text-slate-600 dark:text-slate-300">Zero-Cookie · Permanent Taxonomy Store</span>'
        )}

        <div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
          <div class="pae-panel p-3.5 space-y-2">
            <div class="flex items-center justify-between gap-2 text-xs">
              <span class="font-semibold pae-text">Default Taxonomy Refresh Cadence</span>
              <span class="pae-num font-semibold pae-text" x-text="formatTaxonomyRefresh(form.taxonomy_refresh_days)">Every 7d</span>
            </div>
            <div class="grid grid-cols-2 sm:grid-cols-4 gap-1.5" role="group" aria-label="Default Taxonomy Refresh Cadence">
              <template x-for="days in [0, 7, 14, 30]" :key="days">
                <button type="button" @click="form.taxonomy_refresh_days = days" :aria-pressed="isStrictIntEqual(form.taxonomy_refresh_days, days) ? 'true' : 'false'" class="${CHIP_BASE}" :class="isStrictIntEqual(form.taxonomy_refresh_days, days) ? '${CHIP_ON}' : ''" x-text="days === 0 ? 'Manual' : ('Every ' + days + 'd')"></button>
              </template>
            </div>
            <p class="text-[11px] pae-muted">Refresh cadence for active tracked keywords and pivots. Manual retains cached nodes until forced.</p>
          </div>

          <div class="pae-panel p-3.5 space-y-2">
            <label for="set-tax-annotation-cooldown" class="block text-xs font-semibold pae-text">Pin Annotation Cooldown</label>
            <select id="set-tax-annotation-cooldown" aria-describedby="set-tax-annotation-cooldown-hint" x-model.number="form.taxonomy_annotation_cooldown_days" class="pae-input w-full px-3 py-2">
              <option value="14">14 Days</option><option value="30">30 Days</option><option value="60">60 Days (Recommended)</option><option value="90">90 Days</option>
            </select>
            <p id="set-tax-annotation-cooldown-hint" class="text-[11px] pae-muted" x-text="'Cached term volume cooldown (' + form.taxonomy_annotation_cooldown_days + 'd) before re-querying InterestResource for already-cached tags. Distinct from the ' + form.empty_annotation_retry_days + '-Day Empty-Annotation Retry for 0-tag pins below.'">Cached term volume cooldown before re-querying InterestResource for already-cached tags.</p>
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

        <div class="grid grid-cols-1 gap-4 pt-3 border-t pae-border">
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
                <label for="set-empty-ann-retry-enabled" class="block text-xs font-semibold pae-text cursor-pointer" x-text="form.empty_annotation_retry_days + '-Day Empty-Annotation Retry (Stage-1 Zero-Cookie PinResource)'">Empty-Annotation Retry (Stage-1 Zero-Cookie PinResource)</label>
                <p id="set-empty-ann-retry-hint" class="text-[11px] pae-muted leading-relaxed" x-text="'Pins with 0 visual annotations retry Stage-1 PinResource ONCE after ' + form.empty_annotation_retry_days + 'd to catch newly indexed Pinterest Vision Tags — separate from the ' + form.taxonomy_annotation_cooldown_days + '-Day cached term volume cooldown above.'">Pins with 0 visual annotations retry Stage-1 PinResource ONCE after the selected window to catch newly indexed Pinterest Vision Tags.</p>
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

${getSettingsCookieVaultCardHtml()}

${getSettingsStorageCardHtml()}

      <!-- Card 7: Workspace Switcher & CRUD (/api/workspaces) -->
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

${getSettingsOvernightCardHtml()}
  `;
}
