/**
 * src/ui/settings/settings-cookie-pool.mjs
 *
 * Calm Slate Multi-Cookie Pool Vault Manager SSR card (`<= 200 NL`, zero DOM-XSS sinks,
 * lazy `/api/workspaces/cookies` hydration). Client methods live in `./settings-cookie-pool-client.mjs`.
 */

import { renderIcon } from '../shared/pae-icon.mjs';
import { formatCookieAimdRps } from './settings-cookie-pool-helpers.mjs';
export { getSettingsCookiePoolClientMembersJs } from './settings-cookie-pool-client.mjs';

const CHIP_BASE = 'pae-btn px-2 py-1 rounded-lg text-[11px] pae-num font-semibold';
const CHIP_ON = 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900';

export function getSettingsCookieVaultCardHtml() {
  return `
      <!-- Card 5: Write-Only Multi-Cookie Pool Vault (#cookie) -->
      <section id="cookie" aria-labelledby="settings-card-cookie-title" class="pae-card p-5 space-y-4">
        <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b pae-border pb-3">
          <div class="flex items-center gap-2.5">
            <div class="pae-badge w-8 h-8 p-0 rounded-xl justify-center shrink-0">${renderIcon('key-round', 'w-4 h-4')}</div>
            <div>
              <h2 id="settings-card-cookie-title" class="text-sm font-semibold pae-text">Session Cookie Pool Vault (Write-Only)</h2>
              <p class="text-xs pae-muted">AES-256-GCM encrypted at rest (never displayed again). Add 1..N cookies to shard Zone-A bursts with anti-stampede failover.</p>
            </div>
          </div>
          <div class="flex items-center gap-1.5 flex-wrap self-start sm:self-auto">
            <span class="px-2.5 py-1 rounded-lg border text-[11px] font-mono font-semibold" :class="cookieHealthBadgeClass(cookieHealth)" x-text="cookieHealthLabel(cookieHealth)"></span>
            <template x-if="isSummaryCookieCheckStale()">
              <span data-cookie-stale-summary="true" class="px-2 py-1 rounded-lg border text-[11px] font-mono font-semibold bg-amber-50 dark:bg-amber-950/60 border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-300" title="Last live or authenticated check was over 24 hours ago. Click Test to re-verify." x-text="formatSummaryCookieStaleBadge()"></span>
            </template>
            <span class="pae-badge rounded-lg text-[11px] pae-num font-semibold" x-text="(poolSummary.healthy_count || 0) + '/' + (poolSummary.pool_size || 0) + ' healthy'"></span>
            <template x-if="(poolSummary.cooling_count || 0) > 0">
              <span class="px-2 py-1 rounded-lg border text-[11px] font-mono font-semibold bg-amber-50 dark:bg-amber-950/60 border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-300" x-text="poolSummary.cooling_count + ' cooling'"></span>
            </template>
            <template x-if="(poolSummary.expired_count || 0) > 0">
              <span class="px-2 py-1 rounded-lg border text-[11px] font-mono font-semibold bg-slate-900 dark:bg-slate-100 border-slate-900 dark:border-slate-100 text-white dark:text-slate-900" x-text="poolSummary.expired_count + ' expired'"></span>
            </template>
          </div>
        </div>

        <template x-if="cookieError || cookieLastError || cookieCheckedAt">
          <div class="space-y-1.5">
            <template x-if="cookieError">
              <div role="alert" class="pae-panel px-3 py-2 text-xs text-slate-800 dark:text-slate-200 font-mono break-words" x-text="cookieError"></div>
            </template>
            <template x-if="cookieLastError">
              <div class="pae-panel px-3 py-2 text-xs text-slate-800 dark:text-slate-200 font-mono break-words" x-text="'Status detail: ' + cookieLastError"></div>
            </template>
            <template x-if="cookieCheckedAt">
              <div class="text-[11px] pae-num pae-muted" x-text="'Last checked: ' + formatCookieCheckedAtUtc(cookieCheckedAt)"></div>
            </template>
          </div>
        </template>

        <div class="pae-panel px-3 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs" role="status" aria-label="Zone-A Guard telemetry">
          <div class="flex items-center gap-2 flex-wrap">
            <span class="font-semibold pae-text">Zone-A Guard</span>
            <span class="pae-muted">Pool Requests Today (UTC):</span>
            <span class="pae-num font-semibold pae-text" x-text="formatNumberSafe(zoneAGuard.daily_requests || 0)">0</span>
            <template x-if="zoneAGuard.daily_date">
              <span class="text-[11px] pae-num pae-muted" x-text="'(' + formatZoneADailyDate(zoneAGuard.daily_date) + ')'"></span>
            </template>
            <template x-if="zoneAGuard.parallel_mode">
              <span class="px-1.5 py-0.5 rounded border border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/60 text-[10px] font-mono font-semibold text-emerald-700 dark:text-emerald-400">Lock-Free Parallel Pool</span>
            </template>
          </div>
          <template x-if="zoneAGuard.is_cooling_down">
            <span class="px-2 py-0.5 rounded-md border text-[11px] font-mono font-semibold bg-amber-50 dark:bg-amber-950/60 border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-300" x-text="formatZoneACooldownStatus()"></span>
          </template>
        </div>

        <!-- Shard Concurrency Control (Instant-Save) + Live 20-Worker Topology Preview -->
        <div class="pae-panel p-3.5 space-y-3">
          <div class="flex flex-col md:flex-row md:items-center justify-between gap-3">
            <div class="space-y-0.5">
              <label for="set-auth-max-shards-per-cookie" class="block text-xs font-semibold pae-text">Zone-A Worker Concurrency / Cookie (Auto Adaptive or Manual 1–20)</label>
              <p class="text-[11px] pae-muted" x-text="poolShardSplitSummary()"></p>
            </div>
            <form @submit.prevent="saveShardCap()" class="flex items-center gap-1.5 flex-wrap">
              <button type="button" @click="applyShardCap(null)" :disabled="isSavingShardCap" :aria-pressed="isShardCapAutoAdaptive ? 'true' : 'false'" class="${CHIP_BASE} disabled:opacity-50" :class="isShardCapAutoAdaptive ? '${CHIP_ON}' : ''">Auto Adaptive</button>
              <template x-for="cap in [1, 2, 4, 6, 8, 12, 20]" :key="'shard-cap-' + cap">
                <button type="button" @click="applyShardCap(cap)" :disabled="isSavingShardCap" :aria-pressed="isShardCapChipActive(cap) ? 'true' : 'false'" class="${CHIP_BASE} disabled:opacity-50" :class="isShardCapChipActive(cap) ? '${CHIP_ON}' : ''" x-text="cap + '/ck'"></button>
              </template>
              <input id="set-auth-max-shards-per-cookie" type="number" min="1" max="20" placeholder="Auto" x-model="shardCapInput" @input="shardCapError = ''" aria-label="Manual override max concurrent workers per cookie (1 to 20)" class="pae-input pae-num w-16 px-2 py-1 rounded-lg bg-white dark:bg-slate-900" />
              <button type="submit" :disabled="isSavingShardCap || !isShardCapDirty" class="pae-btn-pri px-2.5 py-1 rounded-lg text-[11px] disabled:opacity-40" x-text="isSavingShardCap ? 'Saving...' : 'Apply'">Apply</button>
            </form>
          </div>
          <template x-if="isShardCapAntiBanWarning">
            <div role="status" data-cookie-antiban-warning="true" class="px-3.5 py-3 rounded-xl border bg-amber-50 dark:bg-amber-950/60 border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-300 flex items-start gap-2.5 text-xs">
              <span class="shrink-0 mt-0.5">${renderIcon('alert-triangle', 'w-4 h-4')}</span>
              <div class="space-y-0.5">
                <p class="font-semibold">Elevated Anti-Ban Risk (&gt; 4 Simultaneous Datacenter IPs / Cookie)</p>
                <p class="text-[11px]">Running more than 4 simultaneous datacenter IPs on one Pinterest session cookie elevates soft-block and account ban risk. Use Auto Adaptive or keep manual overrides at &lt;= 4/cookie.</p>
              </div>
            </div>
          </template>
          <template x-if="shardCapError">
            <div role="alert" class="text-[11px] font-mono text-rose-700 dark:text-rose-300" x-text="shardCapError"></div>
          </template>

          <div class="space-y-1.5">
            <div class="flex items-center justify-between text-[10px] font-mono uppercase pae-muted">
              <span>Live 20-Worker Zone-A Topology (Work-Stealing Affinity)</span>
              <span x-text="'Active Zone-A Workers: ' + poolEffectiveAuthShards() + '/20'"></span>
            </div>
            <div class="grid grid-cols-5 sm:grid-cols-10 gap-1" role="list" aria-label="20-worker Zone-A cookie topology preview">
              <template x-for="slot in cookiePoolShardPreview()" :key="slot.shard">
                <div role="listitem" class="px-1.5 py-1 rounded-md border text-[10px] font-mono truncate text-center" :class="slot.active ? (slot.capped ? 'bg-amber-50 dark:bg-amber-950/40 border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-300' : 'bg-emerald-50 dark:bg-emerald-950/50 border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300') : 'bg-slate-100 dark:bg-slate-900 border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400'" :title="slot.title">
                  <span class="font-semibold" x-text="'W' + slot.shard"></span>
                  <span class="block text-[9px] truncate opacity-85" x-text="slot.shortLabel"></span>
                </div>
              </template>
            </div>
          </div>
        </div>

        <!-- Stored Cookie Pool Table (Lazily fetched from /api/workspaces/cookies) -->
        <div class="space-y-2">
          <div class="flex items-center justify-between gap-2">
            <h3 class="text-xs font-semibold uppercase tracking-wider text-slate-600 dark:text-slate-300">Workspace Cookie Pool</h3>
            <div class="flex items-center gap-1.5">
              <button type="button" @click="loadCookiePool()" :disabled="isLoadingCookiePool" class="pae-btn px-2.5 py-1 rounded-lg text-[11px] font-semibold disabled:opacity-40" x-text="isLoadingCookiePool ? 'Refreshing...' : 'Refresh Pool'">Refresh Pool</button>
              <button type="button" @click="testZoneACookie()" :disabled="isTestingCookie || isSavingCookie || cookiePool.length === 0" class="pae-btn px-2.5 py-1 rounded-lg text-[11px] font-semibold disabled:opacity-40" x-text="isTestingCookie ? 'Testing All...' : 'Test All Enabled'">Test All Enabled</button>
            </div>
          </div>

          <div class="divide-y divide-slate-100 dark:divide-slate-800 border pae-border rounded-xl overflow-hidden bg-slate-50/50 dark:bg-slate-950/40">
            <template x-if="isLoadingCookiePool && cookiePool.length === 0">
              <div class="p-4 text-center text-xs pae-muted">Loading workspace cookie pool...</div>
            </template>
            <template x-if="!isLoadingCookiePool && cookiePool.length === 0">
              <div class="p-4 text-center text-xs pae-muted">No session cookies stored in this workspace pool. Crawlers run in Zero-Cookie Guest Mode until at least one cookie is added.</div>
            </template>
            <template x-for="item in cookiePool" :key="item.id">
              <div class="p-3 flex flex-col lg:flex-row lg:items-center justify-between gap-2.5 text-xs bg-white dark:bg-slate-900/70">
                <div class="min-w-0 flex-1 space-y-1">
                  <template x-if="editingCookieId === item.id">
                    <form @submit.prevent="saveCookieLabel(item.id)" class="flex items-center gap-1.5">
                      <input type="text" maxlength="64" x-model="editingCookieLabel" aria-label="Cookie label" placeholder="Label (e.g. Account #1)" class="pae-input flex-1 px-2.5 py-1 rounded-lg bg-slate-50 dark:bg-slate-950" />
                      <button type="submit" :disabled="mutatingCookieId === item.id" class="pae-btn-pri px-2.5 py-1 rounded-lg text-[11px]">Save</button>
                      <button type="button" @click="cancelEditCookieLabel()" class="pae-btn px-2 py-1 rounded-lg text-[11px]">Cancel</button>
                    </form>
                  </template>
                  <template x-if="editingCookieId !== item.id">
                    <div class="flex items-center gap-1.5 flex-wrap">
                      <span class="font-semibold pae-text truncate" x-text="item.label || ('Cookie #' + item.id)"></span>
                      <span class="pae-num text-[10px] pae-muted" x-text="'#' + item.id"></span>
                      <span class="px-1.5 py-0.5 rounded border text-[10px] font-mono font-semibold" :class="item.is_enabled ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-400 dark:border-emerald-800' : 'bg-slate-100 text-slate-500 border-slate-200 dark:bg-slate-800 dark:text-slate-400 dark:border-slate-700'" x-text="item.is_enabled ? 'Enabled' : 'Disabled'"></span>
                      <span class="px-1.5 py-0.5 rounded border text-[10px] font-mono font-semibold" :class="cookieHealthBadgeClass(item.cookie_health)" x-text="cookieHealthLabel(item.cookie_health)"></span>
                      <template x-if="isCookieCheckStale(item.cookie_health, item.cookie_checked_at)">
                        <span data-cookie-stale-row="true" class="px-1.5 py-0.5 rounded border text-[10px] font-mono font-semibold bg-amber-50 dark:bg-amber-950/60 border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-300" title="Last live or authenticated check was over 24 hours ago. Click Test to re-verify." x-text="formatCookieStaleBadge(item.cookie_checked_at)"></span>
                      </template>
                      <span class="pae-badge rounded px-1.5 py-0.5 text-[10px] pae-num" x-text="formatNumberSafe(item.auth_daily_requests || 0) + ' req today'"></span>
                      <span class="pae-badge rounded px-1.5 py-0.5 text-[10px] pae-num" title="Live shared AIMD pace (default ${formatCookieAimdRps(2.0)})" x-text="formatCookieAimdRps(item.aimd_target_rps)">${formatCookieAimdRps(2.0)}</span>
                      <span class="text-[10px] font-mono pae-muted" x-text="formatCookieAssignedShards(item)"></span>
                      <template x-if="item.is_cooling_down">
                        <span class="px-1.5 py-0.5 rounded border text-[10px] font-mono font-semibold bg-amber-50 dark:bg-amber-950/60 border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-300" x-text="formatCookieCooldown(item)"></span>
                      </template>
                    </div>
                  </template>
                  <div class="flex items-center gap-3 flex-wrap text-[11px] pae-muted">
                    <template x-if="item.cookie_checked_at">
                      <span class="pae-num" x-text="'Checked: ' + formatCookieCheckedAtUtc(item.cookie_checked_at)"></span>
                    </template>
                    <template x-if="item.cookie_last_error">
                      <span class="font-mono text-slate-700 dark:text-slate-300 truncate" x-text="'Detail: ' + item.cookie_last_error"></span>
                    </template>
                  </div>
                </div>
                <div class="flex items-center gap-1.5 shrink-0 flex-wrap">
                  <button type="button" @click="toggleCookieEnabled(item)" :disabled="mutatingCookieId === item.id" class="pae-btn px-2.5 py-1 rounded-lg text-[11px] font-semibold disabled:opacity-40" x-text="item.is_enabled ? 'Disable' : 'Enable'"></button>
                  <button type="button" @click="startEditCookieLabel(item)" :disabled="mutatingCookieId === item.id" class="pae-btn px-2.5 py-1 rounded-lg text-[11px] font-semibold disabled:opacity-40">Label</button>
                  <button type="button" @click="testPoolCookie(item.id)" :disabled="testingCookieId === item.id || isTestingCookie" class="pae-btn px-2.5 py-1 rounded-lg text-[11px] font-semibold disabled:opacity-40" x-text="testingCookieId === item.id ? 'Testing...' : 'Test'"></button>
                  <button type="button" @click="deletePoolCookie(item)" :disabled="mutatingCookieId === item.id" class="pae-btn px-2.5 py-1 rounded-lg text-[11px] font-semibold disabled:opacity-40">Delete</button>
                </div>
              </div>
            </template>
          </div>
        </div>

        <!-- Add New Cookie to Pool -->
        <div class="space-y-2.5 pt-2 border-t border-slate-100 dark:border-slate-800">
          <div class="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <div>
              <label for="zone-a-cookie-label" class="block text-[11px] font-mono uppercase pae-muted mb-1">Cookie Label (Optional)</label>
              <input id="zone-a-cookie-label" type="text" maxlength="64" x-model="cookieLabelInput" autocomplete="off" placeholder="e.g. Account #1, Niche US" class="pae-input w-full px-3 py-2 bg-slate-50 dark:bg-slate-950" />
            </div>
            <div class="sm:col-span-2">
              <label for="zone-a-cookie-input" class="block text-[11px] font-mono uppercase pae-muted mb-1">Paste Pinterest Session Cookie (_pinterest_sess or full Cookie header)</label>
              <textarea id="zone-a-cookie-input" rows="2" x-model="cookieInput" autocomplete="off" spellcheck="false" placeholder="Paste raw Pinterest session cookie to encrypt and append to this workspace pool..." class="pae-input w-full px-3 py-2 font-mono bg-slate-50 dark:bg-slate-950"></textarea>
            </div>
          </div>

          <div class="flex flex-wrap items-center gap-2">
            <button type="button" @click="saveZoneACookie()" :disabled="isSavingCookie || isTestingCookie" class="pae-btn-pri px-4 py-2 disabled:opacity-50" x-text="isSavingCookie ? 'Saving...' : 'Add Cookie to Pool'"></button>
            <button type="button" @click="clearZoneACookie()" :disabled="isSavingCookie || isTestingCookie || (poolSummary.pool_size || 0) === 0" class="pae-btn px-3.5 py-2 font-semibold disabled:opacity-40">Clear All Cookies</button>
          </div>
        </div>
      </section>
  `;
}
