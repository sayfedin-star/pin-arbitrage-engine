/**
 * Account Studio — Tab 2 Subview: Revived Tracked Daily Pins Panel
 * (`src/ui/dashboard/creators-profile-tracked-pins.mjs`)
 *
 * Renders `7D GAIN` (`gains_7d`), `Auto Top-20` vs `Manual +Track` source badges,
 * `All | Auto Top-20 | Manual +Track` enrollment filter + search + sort,
 * single untrack + checkbox bulk untrack, `Removed · 404` pin badges, and
 * standardized `10 | 25 | 50 | 100` pagination (default 10, no All).
 */
export function renderCreatorsProfileTrackedPins() {
  return `            <!-- TRACKED DAILY PINS PANEL -->
            <div x-show="creatorPinsViewMode === 'tracked'" class="space-y-3">
              <!-- Tracked Daily Filter, Search & Sort Toolbar -->
              <div class="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-3.5 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                <div class="inline-flex items-center gap-1 p-0.5 rounded-xl bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs font-semibold self-start" role="group" aria-label="Tracked Daily enrollment source filter">
                  <button type="button" @click="trackedPinsEnrollmentFilter = 'all'; activeCreatorTrackedPinsPage = 1; fetchCreatorTrackedPins()"
                          class="px-2.5 py-1 rounded-lg transition cursor-pointer"
                          :class="trackedPinsEnrollmentFilter === 'all' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">
                    All
                  </button>
                  <button type="button" @click="trackedPinsEnrollmentFilter = 'auto'; activeCreatorTrackedPinsPage = 1; fetchCreatorTrackedPins()"
                          class="px-2.5 py-1 rounded-lg transition cursor-pointer"
                          :class="trackedPinsEnrollmentFilter === 'auto' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">
                    Auto Top-20
                  </button>
                  <button type="button" @click="trackedPinsEnrollmentFilter = 'manual'; activeCreatorTrackedPinsPage = 1; fetchCreatorTrackedPins()"
                          class="px-2.5 py-1 rounded-lg transition cursor-pointer"
                          :class="trackedPinsEnrollmentFilter === 'manual' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">
                    Manual +Track
                  </button>
                </div>

                <div class="flex flex-wrap items-center gap-2">
                  <div class="relative flex-1 sm:w-56">
                    <i data-lucide="search" class="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" aria-hidden="true"></i>
                    <input type="text" x-model="trackedPinsSearch"
                           @input.debounce.300ms="activeCreatorTrackedPinsPage = 1; fetchCreatorTrackedPins()"
                           aria-label="Search tracked daily pins"
                           placeholder="Search tracked pin or board..."
                           class="w-full h-9 pl-8 pr-3 text-xs rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-500" />
                  </div>

                  <select x-model="trackedPinsSort" @change="activeCreatorTrackedPinsPage = 1; fetchCreatorTrackedPins()"
                          aria-label="Sort tracked daily pins"
                          class="h-9 px-3 text-xs rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-slate-800 dark:text-slate-200 font-semibold cursor-pointer">
                    <option value="velocity_desc">24h Velocity ↓</option>
                    <option value="gains_7d_desc">7d Gain ↓</option>
                    <option value="saves_desc">Highest Saves</option>
                    <option value="newest">Recently Enrolled</option>
                  </select>
                </div>
              </div>

              <!-- Bulk Untrack Selection Bar -->
              <div x-show="selectedTrackedPinIds.length > 0"
                   class="rounded-2xl border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-900 px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
                <div class="flex items-center gap-2 text-slate-800 dark:text-slate-200">
                  <span class="font-mono tabular-nums font-semibold" x-text="selectedTrackedPinIds.length + ' tracked pin(s) selected'"></span>
                  <button type="button" @click="clearSelectedTrackedPins()" class="text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 underline cursor-pointer">Clear</button>
                </div>
                <button type="button" @click="bulkRemoveSelectedTrackedPins()"
                        class="px-3.5 py-1.5 rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold transition inline-flex items-center gap-1.5 cursor-pointer self-start sm:self-auto focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
                  <i data-lucide="trash-2" class="w-3.5 h-3.5" aria-hidden="true"></i>
                  <span x-text="'Untrack Selected (' + selectedTrackedPinIds.length + ')'"></span>
                </button>
              </div>

              <div class="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
                <div x-show="isLoadingTrackedPins" class="py-12 text-center text-xs text-slate-500 dark:text-slate-400 font-mono">Loading tracked daily pins...</div>

                <div x-show="!isLoadingTrackedPins && activeCreatorTrackedPins.length === 0" class="py-12 px-6 text-center space-y-2">
                  <p class="text-sm font-semibold text-slate-900 dark:text-slate-100">No tracked daily pins match this view</p>
                  <p class="text-xs text-slate-500 dark:text-slate-400">Adjust enrollment filters or enroll pins from All Account Pins or Quick Peek 50.</p>
                  <div class="pt-2">
                    <button type="button" @click="switchAccountPinsMode('all')"
                            class="px-3.5 py-2 rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold transition cursor-pointer">
                      Browse All Account Pins
                    </button>
                  </div>
                </div>

                <div x-show="!isLoadingTrackedPins && activeCreatorTrackedPins.length > 0" class="overflow-x-auto">
                  <table class="w-full text-left text-xs">
                    <thead class="bg-slate-50 dark:bg-slate-950/60 border-b border-slate-200 dark:border-slate-800 text-[11px] uppercase tracking-wider text-slate-500 dark:text-slate-400 font-semibold">
                      <tr>
                        <th class="py-3 px-3 w-10 text-center">
                          <input type="checkbox" aria-label="Select all tracked pins on page"
                                 :checked="activeCreatorTrackedPins.length > 0 && activeCreatorTrackedPins.every(tp => isTrackedPinSelected(tp.pin_id))"
                                 @change="toggleSelectAllTrackedPins($event.target.checked)"
                                 class="rounded border-slate-300 dark:border-slate-700 text-slate-900 cursor-pointer" />
                        </th>
                        <th class="py-3 px-3 w-14">Pin</th>
                        <th class="py-3 px-4">Title &amp; Board</th>
                        <th class="py-3 px-3 text-right">Saves</th>
                        <th class="py-3 px-3 text-right">Repins</th>
                        <th class="py-3 px-3 text-right">24h Vel</th>
                        <th class="py-3 px-3 text-right">7D GAIN</th>
                        <th class="py-3 px-3">Source</th>
                        <th class="py-3 px-4 text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody class="divide-y divide-slate-100 dark:divide-slate-800/80 font-mono tabular-nums">
                      <template x-for="tp in activeCreatorTrackedPins" :key="tp.pin_id">
                        <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition"
                            :class="isTrackedPinSelected(tp.pin_id) ? 'bg-slate-100/70 dark:bg-slate-800/60' : ''">
                          <td class="py-2.5 px-3 text-center">
                            <input type="checkbox" :aria-label="'Select tracked pin ' + tp.pin_id"
                                   :checked="isTrackedPinSelected(tp.pin_id)"
                                   @change="toggleTrackedPinSelection(tp.pin_id)"
                                   class="rounded border-slate-300 dark:border-slate-700 text-slate-900 cursor-pointer" />
                          </td>
                          <td class="py-2.5 px-3 w-14">
                            <a :href="getPinActionHref(tp)" :target="hasPinDossier(tp) ? null : '_blank'" :rel="hasPinDossier(tp) ? null : 'noopener noreferrer'" @click="onPinDossierLinkClick($event, tp)" :aria-label="'Inspect Pin ' + tp.pin_id" class="block w-10 h-14 rounded-lg overflow-hidden border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
                              <template x-if="safeImg(tp.image_url)">
                                <img :src="safeImg(tp.image_url)" alt="" loading="lazy" class="w-full h-full object-cover" onerror="if(window.handlePinImgError){window.handlePinImgError(this)}else{this.onerror=null}" />
                              </template>
                            </a>
                          </td>
                          <td class="py-2.5 px-4 font-sans max-w-md">
                            <div class="flex items-start gap-1.5">
                              <a :href="getPinActionHref(tp)" :target="hasPinDossier(tp) ? null : '_blank'" :rel="hasPinDossier(tp) ? null : 'noopener noreferrer'" @click="onPinDossierLinkClick($event, tp)"
                                 class="font-semibold text-slate-900 dark:text-slate-100 hover:underline line-clamp-2"
                                 x-text="decodeText(tp.title || ('Pin #' + tp.pin_id))"></a>
                              <template x-if="tp.is_removed_404 === true">
                                <span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold text-rose-600 dark:text-rose-400 border shrink-0"
                                      style="background:rgba(225,29,72,.08);border-color:rgba(225,29,72,.35)">Removed · 404</span>
                              </template>
                            </div>
                            <div class="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 truncate" x-text="decodeText(tp.board_name || 'General')"></div>
                          </td>
                          <td class="py-2.5 px-3 text-right font-semibold text-slate-900 dark:text-slate-100" x-text="tp.save_count != null ? formatNumber(tp.save_count) : '—'"></td>
                          <td class="py-2.5 px-3 text-right text-slate-700 dark:text-slate-300" x-text="tp.repin_count != null ? formatNumber(tp.repin_count) : '—'"></td>
                          <td class="py-2.5 px-3 text-right">
                            <template x-if="Number(tp.delta_saves_24h ?? tp.daily_save_velocity ?? 0) > 0">
                              <span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400"
                                    x-text="formatVelocity(tp.delta_saves_24h ?? tp.daily_save_velocity)"></span>
                            </template>
                            <template x-if="!(Number(tp.delta_saves_24h ?? tp.daily_save_velocity ?? 0) > 0)">
                              <span class="text-slate-500 dark:text-slate-400" x-text="formatVelocity(tp.delta_saves_24h ?? tp.daily_save_velocity)"></span>
                            </template>
                          </td>
                          <td class="py-2.5 px-3 text-right">
                            <span :class="Number(tp.gains_7d || 0) > 0 ? 'text-emerald-700 dark:text-emerald-400 font-semibold' : 'text-slate-500 dark:text-slate-400'"
                                  x-text="formatDelta(tp.gains_7d)"></span>
                          </td>
                          <td class="py-2.5 px-3 font-sans">
                            <span class="inline-flex items-center px-2 py-0.5 rounded-md text-[10px] font-semibold border whitespace-nowrap"
                                  :class="(tp.enrollment_source === 'auto_serp' || tp.enrollment_source === 'auto_newborn' || tp.enrollment_source === 'auto')
                                    ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100'
                                    : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700'"
                                  x-text="formatEnrollmentSourceBadge(tp.enrollment_source)"></span>
                          </td>
                          <td class="py-2.5 px-4 text-right font-sans">
                            <button type="button" @click="removeTrackedPins([tp.pin_id])"
                                    class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-[11px] font-semibold text-slate-600 dark:text-slate-300 transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
                              Stop Tracking
                            </button>
                          </td>
                        </tr>
                      </template>
                    </tbody>
                  </table>
                </div>

                <!-- Tracked Daily Standardized Pagination Bar (10 | 25 | 50 | 100) -->
                <div x-show="!isLoadingTrackedPins && activeCreatorTrackedPinsTotal > 0"
                     class="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 dark:border-slate-800 px-5 py-3 bg-slate-50 dark:bg-slate-950/60 text-xs text-slate-500 dark:text-slate-400">
                  <span class="font-mono tabular-nums"
                        x-text="'Showing ' + (((activeCreatorTrackedPinsPage - 1) * activeCreatorTrackedPinsLimit) + 1) + '–' + Math.min(activeCreatorTrackedPinsPage * activeCreatorTrackedPinsLimit, activeCreatorTrackedPinsTotal) + ' of ' + formatNumber(activeCreatorTrackedPinsTotal) + ' tracked pins'"></span>
                  <div class="flex items-center gap-2">
                    <select x-model.number="activeCreatorTrackedPinsLimit" @change="activeCreatorTrackedPinsPage = 1; fetchCreatorTrackedPins()" aria-label="Tracked pins rows per page"
                            class="h-7 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-2 text-xs font-semibold text-slate-700 dark:text-slate-300 cursor-pointer">
                      <option value="10">10 / page</option>
                      <option value="25">25 / page</option>
                      <option value="50">50 / page</option>
                      <option value="100">100 / page</option>
                    </select>
                    <button type="button" @click="activeCreatorTrackedPinsPage = Math.max(1, activeCreatorTrackedPinsPage - 1); fetchCreatorTrackedPins()" :disabled="activeCreatorTrackedPinsPage <= 1"
                            class="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-1 text-xs font-semibold text-slate-700 dark:text-slate-300 disabled:opacity-40 cursor-pointer">Previous</button>
                    <span class="font-mono tabular-nums text-slate-700 dark:text-slate-300" x-text="'Page ' + activeCreatorTrackedPinsPage + ' / ' + Math.max(1, activeCreatorTrackedPinsTotalPages)"></span>
                    <button type="button" @click="activeCreatorTrackedPinsPage = activeCreatorTrackedPinsPage + 1; fetchCreatorTrackedPins()" :disabled="activeCreatorTrackedPinsPage >= activeCreatorTrackedPinsTotalPages"
                            class="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-1 text-xs font-semibold text-slate-700 dark:text-slate-300 disabled:opacity-40 cursor-pointer">Next</button>
                  </div>
                </div>
              </div>
            </div>`;
}
