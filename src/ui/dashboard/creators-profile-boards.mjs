/**
 * Account Studio — Tab 4: Boards Intelligence (`GET /api/creators/boards`)
 * Clicking Board Name switches to Account Pins filtered to that board.
 */
export function renderCreatorsProfileBoards() {
  return `          <!-- TAB 4: BOARDS INTELLIGENCE -->
          <div x-show="activeCreatorTab === 'boards'" class="space-y-4">

            <!-- Toolbar -->
            <div class="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
              <div>
                <div class="flex items-center gap-2">
                  <h2 class="text-sm font-semibold text-slate-900 dark:text-slate-100">Boards Intelligence</h2>
                  <span class="px-2 py-0.5 rounded-md text-[11px] font-mono tabular-nums font-semibold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700"
                        x-text="filteredCreatorBoards.length + ' boards'"></span>
                </div>
                <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">Click any board name to filter Account Pins, or inspect subsections and growth deltas.</p>
              </div>

              <div class="flex flex-wrap items-center gap-2">
                <div class="relative">
                  <i data-lucide="search" class="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" aria-hidden="true"></i>
                  <input type="text" x-model="creatorBoardSearch" @input="creatorBoardPage = 1"
                         aria-label="Search boards"
                         placeholder="Filter boards by name..."
                         class="h-9 w-48 sm:w-56 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 pl-8 pr-3 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-500" />
                </div>

                <select x-model="creatorBoardSort" @change="onCreatorBoardSortChange()" aria-label="Sort boards"
                        class="h-9 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 px-3 text-xs font-semibold text-slate-700 dark:text-slate-300 cursor-pointer">
                  <option value="pins_desc">Most Pins</option>
                  <option value="growing_7d">Weekly Gain ↓</option>
                  <option value="saves_desc">Total Saves ↓</option>
                  <option value="repins_desc">Total Repins ↓</option>
                  <option value="age_asc">Newest Boards</option>
                </select>

                <button type="button" @click="syncCompetitorBoardsAction(activeCreator)" :disabled="isSyncingBoards"
                        class="inline-flex h-9 items-center gap-1.5 rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white px-3.5 text-xs font-semibold transition disabled:opacity-50 cursor-pointer">
                  <i data-lucide="refresh-cw" class="w-3.5 h-3.5" :class="isSyncingBoards ? 'animate-spin' : ''" aria-hidden="true"></i>
                  <span x-text="isSyncingBoards ? 'Syncing...' : 'Sync Boards'">Sync Boards</span>
                </button>
              </div>
            </div>

            <!-- Boards Intelligence Table -->
            <div class="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
              <div x-show="isLoadingBoards" class="py-12 text-center text-xs text-slate-500 dark:text-slate-400 font-mono">Loading boards intelligence...</div>

              <div x-show="!isLoadingBoards && filteredCreatorBoards.length === 0" class="py-12 px-6 text-center space-y-2">
                <p class="text-sm font-semibold text-slate-900 dark:text-slate-100">No boards match your filter</p>
                <p class="text-xs text-slate-500 dark:text-slate-400">Clear search or sync boards to refresh this creator catalog.</p>
              </div>

              <div x-show="!isLoadingBoards && filteredCreatorBoards.length > 0" class="overflow-x-auto">
                <table class="w-full text-left text-xs border-collapse">
                  <thead class="bg-slate-50 dark:bg-slate-950/60 border-b border-slate-200 dark:border-slate-800 text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                    <tr>
                      <th class="py-3 px-4">Board Name</th>
                      <th class="py-3 px-3">Created &amp; Age</th>
                      <th class="py-3 px-3">Last Pinned</th>
                      <th class="py-3 px-3 text-right">Pin Count</th>
                      <th class="py-3 px-3 text-right">Followers</th>
                      <th class="py-3 px-3 text-center">Sections</th>
                      <th class="py-3 px-3 text-right">Total Saves</th>
                      <th class="py-3 px-3 text-right">Total Repins</th>
                      <th class="py-3 px-4 text-right">24h / Weekly Gain</th>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-slate-100 dark:divide-slate-800/80 font-mono tabular-nums">
                    <template x-for="b in paginatedCreatorBoards" :key="b.board_id || b.id || b.name">
                      <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition">
                        <!-- Board Name -> Filters Account Pins -->
                        <td class="py-3 px-4 font-sans">
                          <div class="flex items-center gap-3 min-w-0">
                            <div class="w-10 h-10 rounded-xl overflow-hidden bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 shrink-0">
                              <template x-if="safeImg(b.image_cover_url)">
                                <img :src="safeImg(b.image_cover_url)" alt="" loading="lazy" class="w-full h-full object-cover" />
                              </template>
                              <template x-if="!safeImg(b.image_cover_url)">
                                <div class="w-full h-full flex items-center justify-center text-slate-400">
                                  <i data-lucide="layout-grid" class="w-4 h-4" aria-hidden="true"></i>
                                </div>
                              </template>
                            </div>
                            <div class="min-w-0">
                              <div class="flex items-center gap-1.5">
                                <button type="button" @click="filterPinsByBoard(b.name)"
                                        class="font-semibold text-slate-900 dark:text-slate-100 hover:underline text-left truncate max-w-[200px] cursor-pointer"
                                        :title="'Filter Account Pins by ' + decodeText(b.name)"
                                        x-text="decodeText(b.name)"></button>
                                <button type="button" @click="openBoardPage(b, activeCreator)"
                                        aria-label="Open dedicated board view"
                                        class="text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 transition cursor-pointer shrink-0">
                                  <i data-lucide="arrow-up-right" class="w-3.5 h-3.5" aria-hidden="true"></i>
                                </button>
                              </div>
                              <div class="text-[11px] text-slate-500 dark:text-slate-400 truncate max-w-[220px]"
                                   x-text="decodeText(b.description || '')"></div>
                            </div>
                          </div>
                        </td>

                        <!-- Created & Age -->
                        <td class="py-3 px-3 text-slate-600 dark:text-slate-300">
                          <div x-text="b.board_created_at ? new Date(b.board_created_at).toLocaleDateString() : '—'"></div>
                          <div class="text-[10px] text-slate-400" x-text="formatAgeDays(b.board_age_days)"></div>
                        </td>

                        <!-- Last Pinned -->
                        <td class="py-3 px-3 text-slate-600 dark:text-slate-300"
                            x-text="b.last_pinned_at ? new Date(b.last_pinned_at).toLocaleDateString() : '—'"></td>

                        <!-- Pin Count -->
                        <td class="py-3 px-3 text-right font-semibold text-slate-900 dark:text-slate-100"
                            x-text="formatNumber(b.pin_count || 0)"></td>

                        <!-- Follower Count -->
                        <td class="py-3 px-3 text-right text-slate-700 dark:text-slate-300"
                            x-text="formatNumber(b.follower_count || 0)"></td>

                        <!-- Sections -->
                        <td class="py-3 px-3 text-center">
                          <button type="button" @click="openBoardSectionsModal(b.board_id || b.id, b.name)"
                                  aria-label="Inspect board sections"
                                  class="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-[11px] font-semibold text-slate-700 dark:text-slate-300 transition cursor-pointer">
                            <i data-lucide="folder" class="w-3 h-3" aria-hidden="true"></i>
                            <span x-text="formatNumber(b.section_count || 0)"></span>
                          </button>
                        </td>

                        <!-- Total Saves -->
                        <td class="py-3 px-3 text-right font-semibold text-slate-900 dark:text-slate-100"
                            x-text="formatNumber(b.total_saves || 0)"></td>

                        <!-- Total Repins -->
                        <td class="py-3 px-3 text-right text-slate-700 dark:text-slate-300"
                            x-text="formatNumber(b.total_repins || 0)"></td>

                        <!-- 24h / Weekly Gain -->
                        <td class="py-3 px-4 text-right">
                          <div class="flex flex-col items-end gap-0.5">
                            <template x-if="b.gain_24h != null && Number(b.gain_24h) > 0">
                              <span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400"
                                    x-text="'+' + formatNumber(b.gain_24h) + ' 24h'"></span>
                            </template>
                            <template x-if="b.gain_24h == null || Number(b.gain_24h) <= 0">
                              <span class="text-[10px] text-slate-400"
                                    x-text="b.gain_24h == null ? '—' : (formatDelta(b.gain_24h, ' 24h'))"></span>
                            </template>
                            <template x-if="b.saves_gain_last_sweep != null && Number(b.saves_gain_last_sweep) > 0">
                              <span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400"
                                    x-text="'+' + formatNumber(b.saves_gain_last_sweep) + ' wk'"></span>
                            </template>
                            <template x-if="b.saves_gain_last_sweep == null || Number(b.saves_gain_last_sweep) <= 0">
                              <span class="text-[10px] text-slate-400"
                                    x-text="b.last_swept_at ? formatDelta(b.saves_gain_last_sweep, ' wk') : '—'"></span>
                            </template>
                          </div>
                        </td>
                      </tr>
                    </template>
                  </tbody>
                </table>
              </div>

              <!-- Pagination -->
              <div x-show="!isLoadingBoards && filteredCreatorBoards.length > 0"
                   class="flex items-center justify-between border-t border-slate-200 dark:border-slate-800 px-5 py-3 bg-slate-50 dark:bg-slate-950/60 text-xs text-slate-500 dark:text-slate-400">
                <span class="font-mono tabular-nums"
                      x-text="'Showing ' + ((creatorBoardPage - 1) * (creatorBoardPageSize || 20) + 1) + '–' + Math.min(creatorBoardPage * (creatorBoardPageSize || 20), filteredCreatorBoards.length) + ' of ' + filteredCreatorBoards.length + ' boards'"></span>
                <div class="flex items-center gap-2">
                  <button type="button" @click="creatorBoardPage = Math.max(1, creatorBoardPage - 1)" :disabled="creatorBoardPage <= 1"
                          class="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-1 text-xs font-semibold text-slate-700 dark:text-slate-300 disabled:opacity-40 cursor-pointer">Previous</button>
                  <span class="font-mono tabular-nums text-slate-700 dark:text-slate-300"
                        x-text="'Page ' + creatorBoardPage + ' / ' + Math.max(1, Math.ceil(filteredCreatorBoards.length / (creatorBoardPageSize || 20)))"></span>
                  <button type="button" @click="creatorBoardPage = creatorBoardPage + 1"
                          :disabled="creatorBoardPage >= Math.ceil(filteredCreatorBoards.length / (creatorBoardPageSize || 20))"
                          class="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-1 text-xs font-semibold text-slate-700 dark:text-slate-300 disabled:opacity-40 cursor-pointer">Next</button>
                </div>
              </div>
            </div>
          </div>`;
}
