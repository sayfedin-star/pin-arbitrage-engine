/**
 * Account Studio — Tab 2: Account Pins (`All Account Pins` ⟷ `Tracked Daily`)
 * Consolidates `All Account Pins` power filter table + revived `Tracked Daily` panel
 * (`7D GAIN`, `Auto Top-20` vs `Manual +Track`, bulk untrack, 10|25|50 pagination).
 */
import { renderStudioTh, renderPaginationBar } from '../shared/ssr-primitives.mjs';
import { renderIcon } from '../shared/pae-icon.mjs';

function pinSerpBadgeExpr(v) {
  const actAuth = `(!${v}.is_displaced && !${v}.is_vault_serp && (${v}.rank_position ?? ${v}.active_serp_rank) != null)`;
  const actGuest = `(!${v}.is_displaced && !${v}.is_vault_serp && ${v}.guest_rank_position != null)`;
  const authVal = `(${v}.rank_position ?? ${v}.active_serp_rank)`;
  const vault = `(${v}.last_known_rank != null && ${v}.last_known_guest_rank != null ? ('Was Auth #' + ${v}.last_known_rank + ' · Guest #' + ${v}.last_known_guest_rank) : (${v}.last_known_rank != null ? ('Was Auth #' + ${v}.last_known_rank) : (${v}.last_known_guest_rank != null ? ('Was Guest #' + ${v}.last_known_guest_rank) : (${v}.displaced_origin === 'dual' ? 'Vault · Dual' : (${v}.displaced_origin === 'auth_only' ? 'Vault · Auth' : (${v}.displaced_origin === 'guest_only' ? 'Vault · Guest' : ((${v}.is_displaced || ${v}.is_vault_serp) ? 'Vault' : '')))))))`;
  return `(${actAuth} && ${actGuest} ? ('Auth #' + ${authVal} + ' · Guest #' + ${v}.guest_rank_position) : (${actAuth} ? ('Auth #' + ${authVal}) : (${actGuest} ? ('Guest #' + ${v}.guest_rank_position) : ${vault})))`;
}

function renderNumericFilterInput({ label, model, ariaLabel, inputHandler, step = '' }) {
  const stepAttr = step ? ` step="${step}"` : '';
  return `<div class="pae-panel inline-flex items-center gap-1.5 px-2.5 py-1">
    <span class="text-[11px] font-semibold pae-muted">${label}</span>
    <input type="number" min="0"${stepAttr} x-model="${model}" @input.debounce.350ms="${inputHandler}" aria-label="${ariaLabel}" placeholder="0"
           class="pae-input w-16 rounded-lg px-2 py-0.5 pae-num" />
  </div>`;
}

function renderTrackedDailyPanelHtml() {
  const enrollBtn = (key, label) =>
    `<button type="button" @click="trackedPinsEnrollmentFilter = '${key}'; activeCreatorTrackedPinsPage = 1; fetchCreatorTrackedPins()" class="px-2.5 py-1 rounded-lg transition cursor-pointer" :class="trackedPinsEnrollmentFilter === '${key}' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">${label}</button>`;

  return `            <!-- TRACKED DAILY PINS PANEL -->
            <div x-show="creatorPinsViewMode === 'tracked'" class="space-y-3">
              <div class="pae-card p-3.5 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                <div class="inline-flex items-center gap-1 p-0.5 rounded-xl bg-slate-100 dark:bg-slate-950 border pae-border text-xs font-semibold self-start" role="group" aria-label="Tracked Daily enrollment source filter">
                  ${enrollBtn('all', 'All')}
                  ${enrollBtn('auto', 'Auto Top-20')}
                  ${enrollBtn('manual', 'Manual +Track')}
                </div>
                <div class="flex flex-wrap items-center gap-2">
                  <div class="relative flex-1 sm:w-56">
                    ${renderIcon('search', 'w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2')}
                    <input type="text" x-model="trackedPinsSearch" @input.debounce.300ms="activeCreatorTrackedPinsPage = 1; fetchCreatorTrackedPins()"
                           aria-label="Search tracked daily pins" placeholder="Search tracked pin or board..." class="pae-input w-full h-9 pl-8 pr-3" />
                  </div>
                  <select x-model="trackedPinsSort" @change="activeCreatorTrackedPinsPage = 1; fetchCreatorTrackedPins()" aria-label="Sort tracked daily pins" class="pae-input h-9 px-3 font-semibold cursor-pointer">
                    <option value="velocity_desc">24h Velocity ↓</option>
                    <option value="gains_7d_desc">7d Gain ↓</option>
                    <option value="saves_desc">Highest Saves</option>
                    <option value="newest">Recently Enrolled</option>
                  </select>
                </div>
              </div>

              <div x-show="selectedTrackedPinIds.length > 0" class="rounded-2xl border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-900 px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
                <div class="flex items-center gap-2 text-slate-800 dark:text-slate-200">
                  <span class="pae-num font-semibold" x-text="selectedTrackedPinIds.length + ' tracked pin(s) selected'"></span>
                  <button type="button" @click="clearSelectedTrackedPins()" class="pae-muted hover:text-slate-900 dark:hover:text-slate-100 underline cursor-pointer">Clear</button>
                </div>
                <button type="button" @click="bulkRemoveSelectedTrackedPins()" class="pae-btn-pri px-3.5 py-1.5 self-start sm:self-auto">
                  ${renderIcon('trash-2', 'w-3.5 h-3.5')}
                  <span x-text="'Untrack Selected (' + selectedTrackedPinIds.length + ')'"></span>
                </button>
              </div>

              <div class="pae-card overflow-hidden">
                <div x-show="isLoadingTrackedPins" class="py-12 text-center text-xs pae-muted font-mono">Loading tracked daily pins...</div>

                <div x-show="!isLoadingTrackedPins && activeCreatorTrackedPins.length === 0" class="py-12 px-6 text-center space-y-2">
                  <p class="text-sm font-semibold pae-text">No tracked daily pins match this view</p>
                  <p class="text-xs pae-muted">Adjust enrollment filters or enroll pins from All Account Pins or Quick Peek 50.</p>
                  <div class="pt-2"><button type="button" @click="switchAccountPinsMode('all')" class="pae-btn-pri px-3.5 py-2">Browse All Account Pins</button></div>
                </div>

                <div x-show="!isLoadingTrackedPins && activeCreatorTrackedPins.length > 0" class="overflow-x-auto">
                  <table class="w-full text-left text-xs">
                    <thead class="bg-slate-50 dark:bg-slate-950/60 border-b pae-border">
                      <tr>
                        <th class="py-3 px-3 w-10 text-center">
                          <input type="checkbox" aria-label="Select all tracked pins on page" :checked="activeCreatorTrackedPins.length > 0 && activeCreatorTrackedPins.every(tp => isTrackedPinSelected(tp.pin_id))"
                                 @change="toggleSelectAllTrackedPins($event.target.checked)" class="rounded border-slate-300 dark:border-slate-700 text-slate-900 cursor-pointer" />
                        </th>
                        ${renderStudioTh({ label: 'Pin', className: 'py-3 px-3 w-14' })}
                        ${renderStudioTh({ label: 'Title &amp; Board', className: 'py-3 px-4' })}
                        ${renderStudioTh({ label: 'Saves', align: 'right', className: 'py-3 px-3' })}
                        ${renderStudioTh({ label: 'Repins', align: 'right', className: 'py-3 px-3' })}
                        ${renderStudioTh({ label: '24h Vel', align: 'right', className: 'py-3 px-3' })}
                        ${renderStudioTh({ label: '7D GAIN', align: 'right', className: 'py-3 px-3' })}
                        ${renderStudioTh({ label: 'Source', className: 'py-3 px-3' })}
                        ${renderStudioTh({ label: 'Action', align: 'right', className: 'py-3 px-4' })}
                      </tr>
                    </thead>
                    <tbody class="divide-y divide-slate-100 dark:divide-slate-800/80 pae-num">
                      <template x-for="tp in activeCreatorTrackedPins" :key="tp.pin_id">
                        <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition" :class="isTrackedPinSelected(tp.pin_id) ? 'bg-slate-100/70 dark:bg-slate-800/60' : ''">
                          <td class="py-2.5 px-3 text-center">
                            <input type="checkbox" :aria-label="'Select tracked pin ' + tp.pin_id" :checked="isTrackedPinSelected(tp.pin_id)" @change="toggleTrackedPinSelection(tp.pin_id)" class="rounded border-slate-300 dark:border-slate-700 text-slate-900 cursor-pointer" />
                          </td>
                          <td class="py-2.5 px-3 w-14">
                            <a :href="getPinActionHref(tp)" :target="hasPinDossier(tp) ? null : '_blank'" :rel="hasPinDossier(tp) ? null : 'noopener noreferrer'" @click="onPinDossierLinkClick($event, tp)" :aria-label="'Inspect Pin ' + tp.pin_id" class="block w-10 h-14 rounded-lg overflow-hidden border pae-border bg-slate-100 dark:bg-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
                              <template x-if="safeImg(tp.image_url)">
                                <img :src="safeImg(tp.image_url)" alt="" loading="lazy" class="w-full h-full object-cover" onerror="if(window.handlePinImgError){window.handlePinImgError(this)}else{this.onerror=null}" />
                              </template>
                            </a>
                          </td>
                          <td class="py-2.5 px-4 font-sans max-w-md">
                            <div class="flex items-start gap-1.5">
                              <a :href="getPinActionHref(tp)" :target="hasPinDossier(tp) ? null : '_blank'" :rel="hasPinDossier(tp) ? null : 'noopener noreferrer'" @click="onPinDossierLinkClick($event, tp)"
                                 class="font-semibold pae-text hover:underline line-clamp-2" x-text="decodeText(tp.title || ('Pin #' + tp.pin_id))"></a>
                              <template x-if="tp.is_removed_404 === true">
                                <span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold text-rose-600 dark:text-rose-400 border shrink-0" style="background:rgba(225,29,72,.08);border-color:rgba(225,29,72,.35)">Removed · 404</span>
                              </template>
                            </div>
                            <div class="text-[11px] pae-muted mt-0.5 truncate" x-text="decodeText(tp.board_name || 'General')"></div>
                          </td>
                          <td class="py-2.5 px-3 text-right font-semibold pae-text" x-text="tp.save_count != null ? formatNumber(tp.save_count) : '—'"></td>
                          <td class="py-2.5 px-3 text-right text-slate-700 dark:text-slate-300" x-text="tp.repin_count != null ? formatNumber(tp.repin_count) : '—'"></td>
                          <td class="py-2.5 px-3 text-right">
                            <template x-if="Number(tp.delta_saves_24h ?? tp.daily_save_velocity ?? 0) > 0">
                              <span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400" x-text="formatVelocity(tp.delta_saves_24h ?? tp.daily_save_velocity)"></span>
                            </template>
                            <template x-if="!(Number(tp.delta_saves_24h ?? tp.daily_save_velocity ?? 0) > 0)">
                              <span class="pae-muted" x-text="formatVelocity(tp.delta_saves_24h ?? tp.daily_save_velocity)"></span>
                            </template>
                          </td>
                          <td class="py-2.5 px-3 text-right">
                            <span :class="Number(tp.gains_7d || 0) > 0 ? 'text-emerald-700 dark:text-emerald-400 font-semibold' : 'pae-muted'" x-text="formatDelta(tp.gains_7d)"></span>
                          </td>
                          <td class="py-2.5 px-3 font-sans">
                            <span class="inline-flex items-center px-2 py-0.5 rounded-md text-[10px] font-semibold border whitespace-nowrap"
                                  :class="(tp.enrollment_source === 'auto_serp' || tp.enrollment_source === 'auto_newborn' || tp.enrollment_source === 'auto') ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100' : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700'"
                                  x-text="formatEnrollmentSourceBadge(tp.enrollment_source)"></span>
                          </td>
                          <td class="py-2.5 px-4 text-right font-sans">
                            <button type="button" @click="removeTrackedPins([tp.pin_id])" class="pae-btn px-2.5 py-1 rounded-lg text-[11px] font-semibold">Stop Tracking</button>
                          </td>
                        </tr>
                      </template>
                    </tbody>
                  </table>
                </div>

                ${renderPaginationBar({
                  showExpr: '!isLoadingTrackedPins && activeCreatorTrackedPinsTotal > 0',
                  summaryExpr: "'Showing ' + (((activeCreatorTrackedPinsPage - 1) * activeCreatorTrackedPinsLimit) + 1) + '–' + Math.min(activeCreatorTrackedPinsPage * activeCreatorTrackedPinsLimit, activeCreatorTrackedPinsTotal) + ' of ' + formatNumber(activeCreatorTrackedPinsTotal) + ' tracked pins'",
                  pageExpr: 'activeCreatorTrackedPinsPage',
                  totalPagesExpr: 'Math.max(1, activeCreatorTrackedPinsTotalPages)',
                  pagePrefix: 'Page ',
                  prevClick: 'activeCreatorTrackedPinsPage = Math.max(1, activeCreatorTrackedPinsPage - 1); fetchCreatorTrackedPins()',
                  nextClick: 'activeCreatorTrackedPinsPage = activeCreatorTrackedPinsPage + 1; fetchCreatorTrackedPins()',
                  limitModel: 'activeCreatorTrackedPinsLimit',
                  limitChange: 'activeCreatorTrackedPinsPage = 1; fetchCreatorTrackedPins()',
                  limitAriaLabel: 'Tracked pins rows per page'
                })}
              </div>
            </div>`;
}

export function renderCreatorsProfilePins() {
  const modeBtn = (key, label, countExpr) =>
    `<button type="button" @click="switchAccountPinsMode('${key}')" class="px-3.5 py-1.5 rounded-lg transition cursor-pointer inline-flex items-center gap-2" :class="creatorPinsViewMode === '${key}' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'"><span>${label}</span><span class="px-1.5 py-0.5 rounded text-[10px] pae-num" :class="creatorPinsViewMode === '${key}' ? 'bg-white/15 text-white dark:bg-slate-900/15 dark:text-slate-900' : 'bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300'" x-text="${countExpr}"></span></button>`;
  const linkBtn = (key, label) =>
    `<button type="button" @click="pinFilterLinkState = '${key}'; activeCreatorAllPinsPage = 1; selectAllFilteredMode = false; fetchCreatorAllPins()" class="px-2.5 py-1 rounded-lg transition cursor-pointer" :class="pinFilterLinkState === '${key}' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400'">${label}</button>`;
  const agePresetBtn = (days) =>
    `<button type="button" @click="applyPinAgePreset(${days})" class="px-1.5 py-0.5 rounded font-mono text-[10px] font-semibold transition cursor-pointer" :class="String(pinFilterMaxAge) === '${days}' && !pinFilterMinAge ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:bg-slate-200 dark:hover:bg-slate-800'">≤${days}d</button>`;

  return `          <!-- TAB 2: ACCOUNT PINS -->
          <div id="creator-panel-all_pins" role="tabpanel" aria-labelledby="creator-tab-all_pins" x-show="activeCreatorTab === 'all_pins'" class="space-y-4">

            <div class="pae-card p-4 space-y-3.5">
              <div class="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                <div class="flex flex-wrap items-center gap-2.5">
                  <div class="inline-flex items-center gap-1 p-1 rounded-xl bg-slate-100 dark:bg-slate-950 border pae-border text-xs font-semibold">
                    ${modeBtn('all', 'All Account Pins', 'formatNumber(activeCreatorCatalogTotal || activeCreatorAllPinsTotal || 0)')}
                    ${modeBtn('tracked', 'Tracked Daily', 'formatNumber(activeCreatorTrackedPinsTotal || 0)')}
                  </div>

                  <span class="pae-badge pae-num gap-1.5 px-2.5 py-1 rounded-lg">
                    ${renderIcon('activity', 'w-3 h-3 shrink-0')}
                    <span x-text="'Daily Velocity Pool: ' + formatNumber(activeCreatorTrackedPinsTotal || 0) + ' active pins · 24h velocity refresh'"></span>
                  </span>
                  <span class="px-2 py-0.5 rounded-md text-[10px] font-semibold border"
                        :class="hasActiveCreatorFullSweep() ? 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700' : 'bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-800/60'"
                        x-text="hasActiveCreatorFullSweep() ? 'Full Sweep Catalog' : 'Metrics Only — SERP/Manual Pins Only'"></span>
                  <template x-if="creatorPinsViewMode === 'all' && hasVerifiedDomains()">
                    <div class="inline-flex items-center p-0.5 rounded-xl bg-slate-100 dark:bg-slate-950 border pae-border text-[11px] font-semibold" role="group" aria-label="Account pins attribution scope">
                      <button type="button" @click="setIncludeCurators(false)" class="px-2.5 py-1 rounded-lg transition cursor-pointer" :class="!includeCurators ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">Creator's Own Pins</button>
                      <button type="button" @click="setIncludeCurators(true)" class="px-2.5 py-1 rounded-lg transition cursor-pointer pae-num" :class="includeCurators ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'" x-text="'+ Third-Party Curators (' + formatNumber(curatorDomainPinsCount) + ')'"></button>
                    </div>
                  </template>
                </div>

                <div class="flex items-center gap-2">
                  <button type="button" x-show="creatorPinsViewMode === 'tracked' && activeCreatorTrackedPins.length > 0" @click="clearAllTrackedPins()" class="pae-btn px-3 py-1.5 font-semibold">Clear All Tracked</button>
                  <button type="button" @click="creatorPinsViewMode === 'tracked' ? fetchCreatorTrackedPins() : fetchCreatorAllPins()" class="pae-btn px-3 py-1.5 font-semibold">
                    ${renderIcon('refresh-cw', 'w-3.5 h-3.5', `:class="(isLoadingAllPins || isLoadingTrackedPins) ? 'animate-spin' : ''"`)}
                    <span>Refresh</span>
                  </button>
                </div>
              </div>

              <!-- Compact 2-Row Power Filter Bar -->
              <div x-show="creatorPinsViewMode === 'all'" class="space-y-2.5 pt-3 border-t pae-border">
                <div class="flex flex-wrap items-center gap-2">
                  <div class="relative flex-1 min-w-[200px]">
                    ${renderIcon('search', 'w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2')}
                    <input type="text" x-model="creatorAllPinSearch" @input.debounce.350ms="activeCreatorAllPinsPage = 1; selectAllFilteredMode = false; fetchCreatorAllPins()"
                           aria-label="Search account pins" placeholder="Search pin title, description, or domain..." class="pae-input w-full h-9 pl-8 pr-3" />
                  </div>
                  <select x-model="creatorAllPinBoard" @change="activeCreatorAllPinsPage = 1; selectAllFilteredMode = false; fetchCreatorAllPins()" aria-label="Filter by board" class="pae-input h-9 px-3 cursor-pointer max-w-[180px]">
                    <option value="">All Boards</option>
                    <template x-for="b in activeCreatorAllPinsBoards" :key="typeof b === 'object' && b !== null ? b.board_name : b">
                      <option :value="typeof b === 'object' && b !== null ? b.board_name : b" x-text="typeof b === 'object' && b !== null ? (decodeText(b.board_name) + ' (' + (b.count || 0) + ')') : decodeText(b)"></option>
                    </template>
                  </select>
                  <div class="inline-flex items-center p-0.5 rounded-xl bg-slate-100 dark:bg-slate-950 border pae-border text-xs font-semibold">
                    ${linkBtn('all', 'All')}
                    ${linkBtn('linked', 'Has Link')}
                    ${linkBtn('linkless', 'Linkless')}
                  </div>
                  <select x-model="creatorAllPinSort" @change="activeCreatorAllPinsPage = 1; fetchCreatorAllPins()" aria-label="Sort pins" class="pae-input h-9 px-3 cursor-pointer">
                    <option value="saves_desc">Highest Saves</option>
                    <option value="velocity_desc">24h Velocity ↓</option>
                    <option value="repins_desc">Highest Repins</option>
                    <option value="created_desc">Newest Pin</option>
                    <option value="created_asc">Oldest Pin</option>
                  </select>
                  <button type="button" @click="resetAccountPinFilters()" class="pae-btn h-9 px-3 font-semibold">Reset</button>
                </div>

                <div class="flex flex-wrap items-center gap-2 text-xs">
                  <div class="pae-panel inline-flex items-center gap-1.5 px-2.5 py-1">
                    <span class="text-[11px] font-semibold pae-muted">Pin Age (d)</span>
                    <input type="number" min="0" x-model="pinFilterMinAge" @input.debounce.350ms="activeCreatorAllPinsPage = 1; selectAllFilteredMode = false; fetchCreatorAllPins()" aria-label="Minimum pin age in days" placeholder="Min" class="pae-input w-14 rounded-lg px-2 py-0.5 pae-num" />
                    <span class="text-slate-400">–</span>
                    <input type="number" min="0" x-model="pinFilterMaxAge" @input.debounce.350ms="activeCreatorAllPinsPage = 1; selectAllFilteredMode = false; fetchCreatorAllPins()" aria-label="Maximum pin age in days" placeholder="Max" class="pae-input w-14 rounded-lg px-2 py-0.5 pae-num" />
                    <div class="inline-flex items-center gap-1 pl-1 border-l pae-border">${agePresetBtn(7)}${agePresetBtn(30)}${agePresetBtn(90)}</div>
                  </div>
                  ${renderNumericFilterInput({ label: 'Saves ≥', model: 'pinFilterMinSaves', ariaLabel: 'Minimum saves', inputHandler: 'creatorAllPinMinSaves = Number(pinFilterMinSaves || 0); activeCreatorAllPinsPage = 1; selectAllFilteredMode = false; fetchCreatorAllPins()' })}
                  ${renderNumericFilterInput({ label: 'Repins ≥', model: 'pinFilterMinRepins', ariaLabel: 'Minimum repins', inputHandler: 'activeCreatorAllPinsPage = 1; selectAllFilteredMode = false; fetchCreatorAllPins()' })}
                  ${renderNumericFilterInput({ label: '24h Vel ≥', model: 'pinFilterMinVelocity', ariaLabel: 'Minimum 24h velocity', inputHandler: 'activeCreatorAllPinsPage = 1; selectAllFilteredMode = false; fetchCreatorAllPins()', step: '0.5' })}
                  <button type="button" @click="selectAllFilteredPins()" x-show="activeCreatorAllPinsTotal > 0" :disabled="!hasActiveCreatorFullSweep()"
                          :title="hasActiveCreatorFullSweep() ? 'Enroll all filtered catalog pins' : 'Upgrade to Full Sweep to enroll all filtered catalog pins'"
                          class="pae-btn ml-auto px-3 py-1.5 font-semibold disabled:opacity-45 disabled:cursor-not-allowed">
                    <span x-text="'Select All Filtered (' + formatNumber(activeCreatorAllPinsTotal) + ' pins)'"></span>
                  </button>
                </div>
              </div>
            </div>

            <!-- Gmail-Style Select All Filtered Banner -->
            <div x-show="creatorPinsViewMode === 'all' && (selectedCreatorPinIds.length > 0 || selectAllFilteredMode)"
                 class="rounded-2xl border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-900 px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
              <div class="flex flex-wrap items-center gap-2 text-slate-800 dark:text-slate-200">
                <template x-if="!selectAllFilteredMode">
                  <span class="inline-flex flex-wrap items-center gap-2">
                    <span class="pae-num font-semibold" x-text="selectedCreatorPinIds.length + ' pin(s) selected on this page.'"></span>
                    <button type="button" x-show="activeCreatorAllPinsTotal > selectedCreatorPinIds.length" :disabled="!hasActiveCreatorFullSweep()" @click="selectAllFilteredPins()"
                            class="font-semibold underline pae-text disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer"
                            x-text="'Select All Filtered (' + formatNumber(activeCreatorAllPinsTotal) + ' pins)'"></button>
                  </span>
                </template>
                <template x-if="selectAllFilteredMode">
                  <span class="pae-num font-semibold" x-text="'All filtered pins matching current criteria selected (' + formatNumber(activeCreatorAllPinsTotal) + ' pins).'"></span>
                </template>
                <button type="button" @click="clearSelectedCreatorPins()" class="pae-muted hover:text-slate-900 dark:hover:text-slate-100 underline cursor-pointer">Clear</button>
              </div>
              <button type="button" @click="bulkTrackCreatorPins()" :disabled="isBulkTrackingPins" class="pae-btn-pri px-3.5 py-1.5 disabled:opacity-50 self-start sm:self-auto">
                ${renderIcon('activity', 'w-3.5 h-3.5')}
                <span x-text="isBulkTrackingPins ? 'Enrolling...' : (selectAllFilteredMode ? ('Track All Filtered (' + formatNumber(activeCreatorAllPinsTotal) + ')') : ('Track Daily (' + selectedCreatorPinIds.length + ')'))"></span>
              </button>
            </div>

            <!-- ALL ACCOUNT PINS TABLE -->
            <div x-show="creatorPinsViewMode === 'all'" class="pae-card overflow-hidden">
              <div x-show="isLoadingAllPins" class="py-12 text-center text-xs pae-muted font-mono">Loading account pins...</div>

              <div x-show="!isLoadingAllPins && activeCreatorDetail?.has_full_sweep === false && activeCreatorAllPinsTotal === 0" class="p-6 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                <div class="space-y-1 max-w-xl">
                  <p class="text-sm font-semibold pae-text">Metrics Only — Catalog Pins Not Indexed</p>
                  <p class="text-xs pae-muted">This creator is tracked in Metrics Only mode with no SERP or manually enrolled pins yet. Preview recent pins live or upgrade to Full Sweep to index the full catalog.</p>
                </div>
                <div class="flex flex-wrap items-center gap-2 shrink-0">
                  <button type="button" @click="openCreatorVisualFeed(activeCreator.username)" class="pae-btn h-9 px-3.5 font-semibold">${renderIcon('grid-2x2', 'w-3.5 h-3.5')}<span>Quick Peek 50</span></button>
                  <button type="button" @click="dispatchCreatorCrawlScope('full_sweep')" :disabled="isSyncingActiveCreator" class="pae-btn-pri h-9 px-3.5 disabled:opacity-50">${renderIcon('layers', 'w-3.5 h-3.5')}<span>Upgrade to Full Sweep</span></button>
                </div>
              </div>

              <div x-show="!isLoadingAllPins && !(activeCreatorDetail?.has_full_sweep === false && activeCreatorAllPinsTotal === 0) && filteredAccountPins.length === 0" class="py-12 px-6 text-center space-y-2">
                <p class="text-sm font-semibold pae-text">No pins match these filters</p>
                <p class="text-xs pae-muted">Reset filters or run a Full Sweep crawl to refresh this creator catalog.</p>
              </div>

              <div x-show="!isLoadingAllPins && filteredAccountPins.length > 0" class="overflow-x-auto">
                <table class="w-full text-left text-xs">
                  <thead class="bg-slate-50 dark:bg-slate-950/60 border-b pae-border">
                    <tr>
                      <th class="py-3 px-3 w-10 text-center">
                        <input type="checkbox" aria-label="Select all pins on page" :checked="filteredAccountPins.length > 0 && filteredAccountPins.every(p => isPinSelected(p.pin_id))"
                               @change="toggleSelectAllVisiblePins($event.target.checked)" class="rounded border-slate-300 dark:border-slate-700 text-slate-900 cursor-pointer" />
                      </th>
                      ${renderStudioTh({ label: 'Pin', className: 'py-3 px-3 w-14' })}
                      ${renderStudioTh({ label: 'Title &amp; Destination', className: 'py-3 px-4' })}
                      ${renderStudioTh({ label: 'Board', className: 'py-3 px-3' })}
                      ${renderStudioTh({ label: 'Saves', align: 'right', className: 'py-3 px-3' })}
                      ${renderStudioTh({ label: 'Repins', align: 'right', className: 'py-3 px-3' })}
                      ${renderStudioTh({ label: '24h Vel', align: 'right', className: 'py-3 px-3' })}
                      ${renderStudioTh({ label: 'Age', align: 'right', className: 'py-3 px-3' })}
                      ${renderStudioTh({ label: 'Daily Track', align: 'right', className: 'py-3 px-4' })}
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-slate-100 dark:divide-slate-800/80 pae-num">
                    <template x-for="p in filteredAccountPins" :key="p.pin_id">
                      <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition" :class="isPinSelected(p.pin_id) ? 'bg-slate-100/70 dark:bg-slate-800/60' : ''">
                        <td class="py-2.5 px-3 text-center">
                          <input type="checkbox" :aria-label="'Select pin ' + p.pin_id" :checked="selectAllFilteredMode || isPinSelected(p.pin_id)" @change="togglePinSelection(p.pin_id)" class="rounded border-slate-300 dark:border-slate-700 text-slate-900 cursor-pointer" />
                        </td>
                        <td class="py-2.5 px-3 w-14">
                          <a :href="getPinActionHref(p)" :target="hasPinDossier(p) ? null : '_blank'" :rel="hasPinDossier(p) ? null : 'noopener noreferrer'" @click="onPinDossierLinkClick($event, p)" :aria-label="'Inspect Pin ' + p.pin_id" class="block w-10 h-14 rounded-lg overflow-hidden border pae-border bg-slate-100 dark:bg-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
                            <template x-if="safeImg(p.image_url)">
                              <img :src="safeImg(p.image_url)" alt="" loading="lazy" class="w-full h-full object-cover" onerror="if(window.handlePinImgError){window.handlePinImgError(this)}else{this.onerror=null}" />
                            </template>
                          </a>
                        </td>
                        <td class="py-2.5 px-4 font-sans max-w-md">
                          <div class="flex items-start gap-1.5">
                            <a :href="getPinActionHref(p)" :target="hasPinDossier(p) ? null : '_blank'" :rel="hasPinDossier(p) ? null : 'noopener noreferrer'" @click="onPinDossierLinkClick($event, p)"
                               class="font-semibold pae-text hover:underline line-clamp-2" x-text="decodeText(p.title || 'Untitled Pin')"></a>
                            <template x-if="p.is_removed_404 === true">
                              <span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold text-rose-600 dark:text-rose-400 border shrink-0" style="background:rgba(225,29,72,.08);border-color:rgba(225,29,72,.35)">Removed · 404</span>
                            </template>
                          </div>
                          <div class="flex items-center gap-2 mt-1 text-[10px] pae-num pae-muted flex-wrap">
                            <span x-text="p.pin_id"></span>
                            <template x-if="p.destination_url">
                              <a :href="safeUrl(p.destination_url)" target="_blank" rel="noopener noreferrer" class="text-slate-600 dark:text-slate-300 hover:underline truncate max-w-[180px]" x-text="p.clean_domain || p.link_domain || p.domain || 'Link'"></a>
                            </template>
                            <template x-if="${pinSerpBadgeExpr('p')} && p.active_keyword">
                              <a :href="getKeywordHref({ keyword: p.active_keyword, keyword_slug: p.active_keyword_slug })" class="pae-badge rounded px-1.5 hover:underline truncate max-w-[220px]" x-text="${pinSerpBadgeExpr('p')} + ' · ' + decodeText(p.active_keyword)"></a>
                            </template>
                            <template x-if="${pinSerpBadgeExpr('p')} && !p.active_keyword">
                              <span class="pae-badge rounded px-1.5" x-text="${pinSerpBadgeExpr('p')}"></span>
                            </template>
                          </div>
                        </td>
                        <td class="py-2.5 px-3 font-sans">
                          <button type="button" @click="filterPinsByBoard(p.board_name)" class="pae-badge rounded-lg hover:bg-slate-200 dark:hover:bg-slate-700 transition truncate max-w-[140px] cursor-pointer" x-text="decodeText(p.board_name || 'General')"></button>
                        </td>
                        <td class="py-2.5 px-3 text-right font-semibold pae-text" x-text="formatNumber(p.saves ?? p.save_count ?? 0)"></td>
                        <td class="py-2.5 px-3 text-right text-slate-700 dark:text-slate-300" x-text="(p.repins ?? p.repin_count) != null ? formatNumber(p.repins ?? p.repin_count) : '—'"></td>
                        <td class="py-2.5 px-3 text-right">
                          <template x-if="Number(p.delta_saves_24h ?? p.velocity ?? 0) > 0">
                            <span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400" x-text="formatVelocity(p.delta_saves_24h ?? p.velocity)"></span>
                          </template>
                          <template x-if="!(Number(p.delta_saves_24h ?? p.velocity ?? 0) > 0)">
                            <span class="pae-muted" x-text="formatVelocity(p.delta_saves_24h ?? p.velocity)"></span>
                          </template>
                        </td>
                        <td class="py-2.5 px-3 text-right pae-muted" x-text="formatAgeDays(p.age_days)"></td>
                        <td class="py-2.5 px-4 text-right font-sans">
                          <button type="button" @click="toggleSingleTrackedPin(p)"
                                  class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-semibold transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                                  :class="p.is_tracked ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'">
                            <span x-show="p.is_tracked" class="inline-flex items-center gap-1">${renderIcon('check', 'w-3 h-3')}<span>Tracked</span></span>
                            <span x-show="!p.is_tracked" class="inline-flex items-center gap-1">${renderIcon('plus', 'w-3 h-3')}<span>Track</span></span>
                          </button>
                        </td>
                      </tr>
                    </template>
                  </tbody>
                </table>
              </div>

              ${renderPaginationBar({
                showExpr: 'activeCreatorAllPinsTotal > 0',
                summaryExpr: "'Showing ' + (((activeCreatorAllPinsPage - 1) * activeCreatorAllPinsLimit) + 1) + '–' + Math.min(activeCreatorAllPinsPage * activeCreatorAllPinsLimit, activeCreatorAllPinsTotal) + ' of ' + formatNumber(activeCreatorAllPinsTotal) + ' pins'",
                pageExpr: 'activeCreatorAllPinsPage',
                totalPagesExpr: 'Math.max(1, activeCreatorAllPinsTotalPages)',
                pagePrefix: 'Page ',
                prevClick: 'activeCreatorAllPinsPage = Math.max(1, activeCreatorAllPinsPage - 1); fetchCreatorAllPins()',
                nextClick: 'activeCreatorAllPinsPage = activeCreatorAllPinsPage + 1; fetchCreatorAllPins()',
                limitModel: 'activeCreatorAllPinsLimit',
                limitChange: 'activeCreatorAllPinsPage = 1; fetchCreatorAllPins()',
                limitAriaLabel: 'Account pins rows per page'
              })}
            </div>

${renderTrackedDailyPanelHtml()}
          </div>`;
}
