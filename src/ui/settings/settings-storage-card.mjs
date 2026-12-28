/**
 * src/ui/settings/settings-storage-card.mjs
 *
 * Calm Slate Monochrome SSR Card for Disk Telemetry Alerts & Opt-In History Retention (`/settings`).
 * Strictly zero DOM-XSS sinks, pre-compiled Tailwind utilities only,
 * `<= 418 NL`. Client controller mixin lives in `./settings-storage-client.mjs`.
 */

import { renderIcon } from '../shared/pae-icon.mjs';

const CHIP_BASE = 'pae-btn px-2 py-1 rounded-lg text-[11px] pae-num font-semibold';
const CHIP_ON = 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900';
const CHK = 'rounded border-slate-300 dark:border-slate-700 text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 cursor-pointer';
const TOGGLE_ON = 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-400 dark:border-emerald-800';
const TOGGLE_OFF = 'bg-slate-100 text-slate-500 border-slate-200 dark:bg-slate-800 dark:text-slate-400 dark:border-slate-700';

export function getSettingsStorageCardHtml() {
  return `
      <!-- Card 6: Storage Telemetry & Opt-In History Retention (#storage) -->
      <section id="storage" aria-labelledby="settings-card-storage-title" class="pae-card p-5 space-y-5">
        <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b pae-border pb-3">
          <div class="flex items-center gap-2.5">
            <div class="pae-badge w-8 h-8 p-0 rounded-xl justify-center shrink-0">${renderIcon('activity', 'w-4 h-4')}</div>
            <div>
              <h2 id="settings-card-storage-title" class="text-sm font-semibold pae-text">Storage &amp; History Retention</h2>
              <p class="text-xs pae-muted">Live disk telemetry, top PostgreSQL tables, 100% data-preservation default, and opt-in workspace retention pruning.</p>
            </div>
          </div>
          <div class="flex items-center gap-2 flex-wrap self-start sm:self-auto">
            <span class="px-2.5 py-1 rounded-lg border text-[11px] font-mono font-semibold" :class="diskAlertBadgeClass()" x-text="diskAlertBadgeLabel()">Checking...</span>
            <button type="button" @click="loadStorageTelemetry()" :disabled="isLoadingStorage" class="pae-btn px-2.5 py-1 rounded-lg text-[11px] font-semibold disabled:opacity-40">
              ${renderIcon('refresh-cw', 'w-3.5 h-3.5')}
              <span x-text="isLoadingStorage ? 'Refreshing...' : 'Refresh'">Refresh</span>
            </button>
          </div>
        </div>

        <!-- Honest Disk Usage Threshold Alert Banners (Dynamic Thresholds) -->
        <template x-if="storageDisk.alert_level === 'critical'">
          <div role="alert" class="px-3.5 py-3 rounded-xl border bg-rose-50 dark:bg-rose-950/60 border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 flex items-start gap-2.5 text-xs">
            <span class="shrink-0 mt-0.5">${renderIcon('alert-circle', 'w-4 h-4')}</span>
            <div class="space-y-0.5">
              <p class="font-semibold" x-text="'Critical Disk Usage (' + formatDiskPct(storageDisk.usage_pct) + ' — >= ' + diskCriticalPct() + '% threshold)'"></p>
              <p class="text-[11px]">Disk space is critically low. Run a Dry-Run Preview below to inspect prunable history, enable opt-in retention, or expand server storage.</p>
            </div>
          </div>
        </template>

        <template x-if="storageDisk.alert_level === 'warning'">
          <div role="status" class="px-3.5 py-3 rounded-xl border bg-amber-50 dark:bg-amber-950/60 border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-300 flex items-start gap-2.5 text-xs">
            <span class="shrink-0 mt-0.5">${renderIcon('alert-triangle', 'w-4 h-4')}</span>
            <div class="space-y-0.5">
              <p class="font-semibold" x-text="'Elevated Disk Usage (' + formatDiskPct(storageDisk.usage_pct) + ' — >= ' + diskWarningPct() + '% threshold)'"></p>
              <p class="text-[11px]" x-text="'Disk usage has crossed the ' + diskWarningPct() + '% warning threshold. Consider previewing workspace history retention below.'"></p>
            </div>
          </div>
        </template>

        <template x-if="storageError">
          <div role="alert" class="pae-panel px-3 py-2 text-xs text-slate-700 dark:text-slate-300 font-mono break-words" x-text="storageError"></div>
        </template>

        <!-- Live Disk Capacity & Top-5 PostgreSQL Tables -->
        <div class="grid grid-cols-1 lg:grid-cols-12 gap-4">
          <div class="lg:col-span-5 pae-panel p-4 space-y-3">
            <div class="flex items-center justify-between text-xs">
              <span class="font-semibold pae-text">Host Volume &amp; Database Size</span>
              <span class="pae-num font-semibold pae-text" x-text="storageDisk.available ? formatDiskPct(storageDisk.usage_pct) : 'Unavailable'">—</span>
            </div>

            <div class="w-full h-2 rounded-full overflow-hidden bg-slate-200 dark:bg-slate-800" role="progressbar" aria-label="Disk usage percentage" :aria-valuenow="diskUsageBarPct()" aria-valuemin="0" aria-valuemax="100">
              <div class="h-full rounded-full transition-all duration-300" :style="diskUsageBarStyle()"></div>
            </div>

            <div class="grid grid-cols-2 gap-2.5 text-xs pt-1">
              <div class="p-2.5 rounded-lg bg-white dark:bg-slate-900 border pae-border">
                <span class="block text-[10px] font-mono uppercase pae-muted">Used / Total</span>
                <span class="block mt-0.5 pae-num font-semibold pae-text" x-text="storageDisk.available ? (formatBytes(storageDisk.used_bytes) + ' / ' + formatBytes(storageDisk.total_bytes)) : 'Unavailable'">—</span>
              </div>
              <div class="p-2.5 rounded-lg bg-white dark:bg-slate-900 border pae-border">
                <span class="block text-[10px] font-mono uppercase pae-muted">Free Space</span>
                <span class="block mt-0.5 pae-num font-semibold pae-text" x-text="storageDisk.available ? formatBytes(storageDisk.free_bytes) : 'Unavailable'">—</span>
              </div>
              <div class="p-2.5 rounded-lg bg-white dark:bg-slate-900 border pae-border col-span-2 flex items-center justify-between gap-2">
                <span class="text-[10px] font-mono uppercase pae-muted">Monitored Mount</span>
                <span class="font-mono text-[11px] font-semibold pae-text truncate" x-text="storageDisk.mount_path || '—'">—</span>
              </div>
              <div class="p-2.5 rounded-lg bg-white dark:bg-slate-900 border pae-border col-span-2 flex items-center justify-between gap-2">
                <span class="text-[10px] font-mono uppercase pae-muted">PostgreSQL Database Size</span>
                <span class="pae-num font-semibold pae-text" x-text="storageDisk.database_size_bytes !== null ? formatBytes(storageDisk.database_size_bytes) : '—'">—</span>
              </div>
            </div>
            <div class="flex items-center justify-between gap-2 flex-wrap text-[10px] pae-muted">
              <span x-text="'Warning alert at ' + diskWarningPct() + '% used · Critical alert at ' + diskCriticalPct() + '% used.'">Warning and critical disk thresholds.</span>
              <template x-if="storageDisk.collected_at">
                <span class="pae-num" x-text="'Updated ' + formatCookieCheckedAtUtc(storageDisk.collected_at)"></span>
              </template>
            </div>
          </div>

          <div class="lg:col-span-7 pae-panel p-4 space-y-2.5">
            <div class="flex items-center justify-between gap-2 text-xs">
              <span class="font-semibold pae-text">Top 5 PostgreSQL Tables (Data + TOAST + Indexes)</span>
              <span class="text-[10px] font-mono uppercase pae-muted">Live catalog size</span>
            </div>
            <div class="divide-y divide-slate-100 dark:divide-slate-800 border pae-border rounded-xl overflow-hidden bg-white dark:bg-slate-900/70">
              <template x-if="!isLoadingStorage && (!Array.isArray(storageDisk.top_tables) || storageDisk.top_tables.length === 0)">
                <div class="p-3 text-center text-xs pae-muted">No table telemetry available yet.</div>
              </template>
              <template x-for="tbl in (storageDisk.top_tables || [])" :key="tbl.table_name">
                <div class="px-3 py-2 flex items-center justify-between gap-2 text-xs">
                  <div class="min-w-0">
                    <span class="font-mono font-semibold pae-text truncate block" x-text="tbl.table_name"></span>
                    <span class="text-[10px] pae-num pae-muted" x-text="formatTopTableMeta(tbl)"></span>
                  </div>
                  <span class="pae-num font-semibold pae-text shrink-0" x-text="formatBytes(tbl.total_bytes)"></span>
                </div>
              </template>
            </div>
          </div>
        </div>

        <!-- Opt-In Retention Policy Controls (Instant-Save Operational Manager) -->
        <div class="pt-3 border-t pae-border space-y-4">
          <div class="pae-panel p-3.5 flex items-start justify-between gap-3">
            <div class="space-y-0.5 min-w-0">
              <label for="set-retention-enabled" class="block text-xs font-semibold pae-text cursor-pointer">Automatic History Retention Pruning (Opt-In)</label>
              <p class="text-[11px] pae-muted leading-relaxed">Default is OFF (Keep all history forever). Ephemeral TTL caches auto-clean safely, while workspace history and shared time-series tables are pruned only when opted in — shared rows require every owning workspace to opt in and Day-1 baseline anchors are always preserved.</p>
            </div>
            <div class="flex items-center gap-2 shrink-0 pt-0.5">
              <span class="text-[10px] font-mono uppercase font-semibold px-1.5 py-0.5 rounded border"
                    :class="retentionEnabled ? '${TOGGLE_ON}' : '${TOGGLE_OFF}'"
                    x-text="retentionEnabled ? 'ON · Opt-In' : 'OFF · Keep All'">OFF · Keep All</span>
              <input id="set-retention-enabled" type="checkbox" x-model="retentionEnabled" @change="retentionPolicyError = ''" class="${CHK}" />
            </div>
          </div>

          <div class="grid grid-cols-1 md:grid-cols-2 gap-4 items-start">
            <form @submit.prevent="saveRetentionPolicy()" class="pae-panel p-3.5 space-y-2.5">
              <div class="flex items-center justify-between gap-2 text-xs">
                <label for="set-retention-days" class="font-semibold pae-text">Retention Window (30–3,650 days)</label>
                <span class="pae-num font-semibold pae-text" x-text="formatRetentionWindowBadge()">95d (90+5d)</span>
              </div>
              <div class="flex items-center gap-1.5 flex-wrap">
                <template x-for="days in [30, 60, 95, 180, 365]" :key="'ret-days-' + days">
                  <button type="button" @click="selectRetentionPreset(days)" :aria-pressed="isRetentionChipActive(days) ? 'true' : 'false'" class="${CHIP_BASE}" :class="isRetentionChipActive(days) ? '${CHIP_ON}' : ''" x-text="days === 95 ? '95d (90+5d)' : (days + 'd')"></button>
                </template>
                <input id="set-retention-days" type="number" min="30" max="3650" x-model="retentionDaysInput" @input="retentionPolicyError = ''" aria-label="History retention window in days (30 to 3650)" class="pae-input pae-num w-24 px-2.5 py-1 rounded-lg bg-white dark:bg-slate-900" />
              </div>
              <p class="text-[11px] pae-muted">Preserves full 90-day Pin Dossier charts + 5d UTC buffer.</p>
              <template x-if="retentionPolicyError">
                <div role="alert" class="text-[11px] font-mono text-rose-700 dark:text-rose-300" x-text="retentionPolicyError"></div>
              </template>
              <div class="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-slate-100 dark:border-slate-800">
                <span class="text-[11px] pae-muted" x-text="isRetentionPolicyDirty ? 'Unsaved retention policy changes.' : 'Retention policy saved.'">Retention policy saved.</span>
                <button type="submit" :disabled="isSavingRetentionPolicy || !isRetentionPolicyDirty" class="pae-btn-pri px-3 py-1.5 disabled:opacity-40">
                  ${renderIcon('save', 'w-3.5 h-3.5')}
                  <span x-text="isSavingRetentionPolicy ? 'Saving...' : 'Save Retention Policy'">Save Retention Policy</span>
                </button>
              </div>
            </form>

            <div class="pae-panel p-3.5 space-y-2.5">
              <div class="space-y-0.5">
                <span class="block text-xs font-semibold pae-text">Manual Workspace Prune (Active Workspace Only)</span>
                <p class="text-[11px] pae-muted">Scoped strictly to this workspace (Class A ephemeral SERP cleanup + Class B history + exclusively-owned Class C rows; shared multi-workspace rows and Day-1 anchors are never deleted).</p>
              </div>
              <template x-if="!isRetentionDaysValid || isRetentionPolicyDirty">
                <p class="text-[11px] text-amber-700 dark:text-amber-300" x-text="!isRetentionDaysValid ? 'Enter a valid Retention Window (30–3,650 days) and save the policy before running Manual Prune.' : 'Save Retention Policy changes before running Manual Prune.'"></p>
              </template>
              <div class="flex flex-wrap items-center gap-2">
                <button type="button" @click="previewWorkspacePrune()" :disabled="isManualPruneBlocked" class="pae-btn px-3 py-1.5 font-semibold disabled:opacity-50">
                  ${renderIcon('history', 'w-3.5 h-3.5')}
                  <span x-text="isPruningRetention && retentionPruneAction === 'preview' ? 'Scanning...' : 'Dry-Run Preview'">Dry-Run Preview</span>
                </button>
                <button type="button" @click="executeWorkspacePrune()" :disabled="isManualPruneBlocked" class="pae-btn-pri px-3 py-1.5 disabled:opacity-50">
                  ${renderIcon('trash-2', 'w-3.5 h-3.5')}
                  <span x-text="isPruningRetention && retentionPruneAction === 'prune' ? 'Pruning...' : 'Prune Workspace Now'">Prune Workspace Now</span>
                </button>
              </div>
            </div>
          </div>

          <template x-if="retentionPruneResult">
            <div class="pae-panel p-3.5 space-y-2 text-xs">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <span class="font-semibold pae-text" x-text="retentionPruneResult.dry_run ? ('Dry-Run Preview (' + retentionPruneResult.retention_days + 'd window)') : ('Prune Complete (' + retentionPruneResult.retention_days + 'd window)')"></span>
                <span class="pae-badge pae-num font-semibold" x-text="formatNumberSafe(retentionPruneResult.totals?.total || 0) + (retentionPruneResult.dry_run ? ' rows eligible' : ' rows deleted')"></span>
              </div>
              <div class="grid grid-cols-1 sm:grid-cols-3 gap-2 text-[11px]">
                <div class="p-2.5 rounded-lg bg-white dark:bg-slate-900 border pae-border flex items-center justify-between gap-2">
                  <span class="pae-muted">Class A · Ephemeral SERP Cleanup</span>
                  <span class="pae-num font-semibold pae-text shrink-0" x-text="formatNumberSafe(retentionPruneResult.totals?.class_a || 0) + ' rows'">0 rows</span>
                </div>
                <div class="p-2.5 rounded-lg bg-white dark:bg-slate-900 border pae-border flex items-center justify-between gap-2">
                  <span class="pae-muted">Class B · Workspace History</span>
                  <span class="pae-num font-semibold pae-text shrink-0" x-text="formatNumberSafe(retentionPruneResult.totals?.class_b || 0) + ' rows'">0 rows</span>
                </div>
                <div class="p-2.5 rounded-lg bg-white dark:bg-slate-900 border pae-border flex items-center justify-between gap-2">
                  <span class="pae-muted">Class C · Exclusive Shared History</span>
                  <span class="pae-num font-semibold pae-text shrink-0" x-text="formatNumberSafe(retentionPruneResult.totals?.class_c || 0) + ' rows'">0 rows</span>
                </div>
              </div>
              <p class="text-[11px] font-mono pae-muted break-words" x-text="formatPruneBreakdown(retentionPruneResult)"></p>
              <template x-if="Number(retentionPruneResult.totals?.nullified || 0) > 0">
                <p class="text-[11px] font-mono pae-muted" x-text="formatNumberSafe(retentionPruneResult.totals?.nullified || 0) + (retentionPruneResult.dry_run ? ' newborn last-run references to clear' : ' newborn last-run references cleared') + ' (UPDATE, excluded from deleted row total).'"></p>
              </template>
              <template x-if="retentionPruneResult.budget_exhausted">
                <p class="text-[11px] text-amber-700 dark:text-amber-300">Wall-clock budget reached for this request — run again to process remaining batches.</p>
              </template>
            </div>
          </template>
        </div>

        <!-- Promoted Ads Capture Toggle (Default OFF) & Workspace Reclamation -->
        <div class="pt-3 border-t pae-border space-y-3">
          <div class="pae-panel p-3.5 flex items-start justify-between gap-3">
            <div class="space-y-0.5 min-w-0">
              <label for="set-capture-promoted-ads" class="block text-xs font-semibold pae-text cursor-pointer">Capture Promoted Ads</label>
              <p class="text-[11px] pae-muted leading-relaxed">Default is OFF to keep SERP crawls lean and prevent paid ad storage bloat. Enable only if this workspace needs the Promoted Ads archive.</p>
            </div>
            <div class="flex items-center gap-2 shrink-0 pt-0.5">
              <span class="text-[10px] font-mono uppercase font-semibold px-1.5 py-0.5 rounded border"
                    :class="capturePromotedAds ? '${TOGGLE_ON}' : '${TOGGLE_OFF}'"
                    x-text="capturePromotedAds ? 'ON · Capturing' : 'OFF · Disabled'">OFF · Disabled</span>
              <input id="set-capture-promoted-ads" type="checkbox" x-model="capturePromotedAds" @change="toggleCapturePromotedAds()" :disabled="isSavingCapturePromotedAds" class="${CHK}" />
            </div>
          </div>

          <template x-if="hasResidualPromotedBloat()">
            <div role="status" class="px-3.5 py-3 rounded-xl border bg-amber-50 dark:bg-amber-950/60 border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-300 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
              <div class="flex items-start gap-2.5 min-w-0">
                <span class="shrink-0 mt-0.5">${renderIcon('alert-triangle', 'w-4 h-4')}</span>
                <div class="space-y-0.5 min-w-0">
                  <p class="font-semibold">Residual Promoted Ads Storage Detected</p>
                  <p class="text-[11px] pae-num" x-text="formatResidualPromotedSummary()"></p>
                </div>
              </div>
              <button type="button" @click="clearWorkspacePromotedAds()" :disabled="isClearingPromotedAds || isSavingCapturePromotedAds" class="pae-btn px-3 py-1.5 font-semibold shrink-0 disabled:opacity-50">
                ${renderIcon('trash-2', 'w-3.5 h-3.5')}
                <span x-text="isClearingPromotedAds ? 'Reclaiming...' : 'Reclaim Now'">Reclaim Now</span>
              </button>
            </div>
          </template>

          <div class="pae-panel p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div class="space-y-0.5 min-w-0">
              <span class="block text-xs font-semibold pae-text">Workspace Promoted Ads Reclamation</span>
              <p class="text-[11px] pae-muted">Permanently removes captured promoted ads for the active workspace, resets campaign promoted ad counts, and triggers storage reclamation.</p>
            </div>
            <button type="button" @click="clearWorkspacePromotedAds()" :disabled="isClearingPromotedAds || isSavingCapturePromotedAds" class="pae-btn px-3 py-1.5 font-semibold shrink-0 disabled:opacity-50">
              ${renderIcon('trash-2', 'w-3.5 h-3.5')}
              <span x-text="isClearingPromotedAds ? 'Clearing...' : 'Clear Promoted Ads'">Clear Promoted Ads</span>
            </button>
          </div>

          <template x-if="capturePromotedError">
            <div role="alert" class="text-[11px] font-mono text-rose-700 dark:text-rose-300" x-text="capturePromotedError"></div>
          </template>

          <template x-if="clearPromotedResult">
            <div class="pae-panel p-3.5 space-y-1.5 text-xs">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <span class="font-semibold pae-text">Promoted Ads Cleared</span>
                <span class="pae-badge pae-num font-semibold" x-text="formatNumberSafe(clearPromotedResult.deleted_count || 0) + ' rows deleted'"></span>
              </div>
              <p class="text-[11px] font-mono pae-muted break-words" x-text="'Batches: ' + formatNumberSafe(clearPromotedResult.batches || 0) + ' · Campaign stats reset: ' + formatNumberSafe(clearPromotedResult.folder_stats_reset || 0) + ' · Reclamation: ' + (clearPromotedResult.reclamation_mode || 'skipped') + ' · Vacuum: ' + (clearPromotedResult.vacuum_status || 'skipped')"></p>
              <template x-if="clearPromotedResult.budget_exhausted">
                <p class="text-[11px] text-amber-700 dark:text-amber-300">Batch budget reached for this request — click Clear Promoted Ads again to remove remaining rows.</p>
              </template>
            </div>
          </template>
        </div>
      </section>
  `;
}
