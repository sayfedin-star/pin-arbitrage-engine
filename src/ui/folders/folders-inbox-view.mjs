/**
 * Campaign Newborn Inbox View (/campaigns/:folderId/inbox)
 * High-density Calm Slate triage table with Gmail-style Select All Filtered (N)
 * bound to GET /api/folders/:id/newborn-inbox, POST .../promote, and POST .../discard.
 */
export function getFoldersInboxViewHtml() {
  return `      <!-- CAMPAIGN NEWBORN INBOX (/campaigns/:folderId/inbox) -->
      <div x-show="currentRoom === 'inbox'" class="flex flex-col gap-5" x-cloak>

        <!-- Inbox Header & Stage Pills -->
        <section class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 shadow-xs space-y-4">
          <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <div class="flex items-center gap-2.5 flex-wrap">
                <h2 class="text-base font-bold text-slate-900 dark:text-slate-100 tracking-tight">Newborn Discovery Inbox</h2>
                <span class="px-2 py-0.5 rounded-md text-[11px] font-mono tabular-nums font-semibold bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900"
                      x-text="formatNumber(inboxCounts.discovered ?? activeFolder?.newborn_inbox_count ?? 0) + ' discovered'"></span>
              </div>
              <p class="text-xs text-slate-500 dark:text-slate-400 mt-1">Review newly discovered high-traction pins staged for this campaign. Promote winners into daily velocity tracking or dismiss noise.</p>
            </div>

            <div class="flex items-center gap-1.5 flex-wrap">
              <button type="button" @click="triggerNewbornHuntNow()" :disabled="newbornHuntDispatching || activeFolder?.newborn_crawl_enabled === false"
                      aria-label="Hunt Newborn Now"
                      class="px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white disabled:opacity-50 disabled:cursor-not-allowed transition-colors cursor-pointer inline-flex items-center gap-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400"
                      title="Launch an immediate Newborn discovery hunt for active campaign keywords">
                <span x-show="!newbornHuntDispatching" class="inline-flex"><i data-lucide="radar" class="w-3.5 h-3.5"></i></span>
                <span x-show="newbornHuntDispatching" class="inline-flex"><i data-lucide="loader-2" class="w-3.5 h-3.5 animate-spin"></i></span>
                <span x-text="newbornHuntDispatching ? 'Hunting...' : 'Hunt Newborn Now'"></span>
              </button>
              <button type="button" @click="setInboxStage('discovered')"
                      class="px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors cursor-pointer"
                      :class="inboxStage === 'discovered' ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100 font-semibold' : 'bg-white dark:bg-slate-950 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800'">
                Discovered (<span class="font-mono tabular-nums" x-text="formatNumber(inboxCounts.discovered ?? activeFolder?.newborn_inbox_count ?? 0)"></span>)
              </button>
              <button type="button" @click="setInboxStage('watchlist')"
                      class="px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors cursor-pointer"
                      :class="inboxStage === 'watchlist' ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100 font-semibold' : 'bg-white dark:bg-slate-950 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800'">
                Watchlist (<span class="font-mono tabular-nums" x-text="formatNumber(inboxCounts.watchlist ?? 0)"></span>)
              </button>
              <button type="button" @click="setInboxStage('promoted')"
                      class="px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors cursor-pointer"
                      :class="inboxStage === 'promoted' ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100 font-semibold' : 'bg-white dark:bg-slate-950 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800'">
                Promoted (<span class="font-mono tabular-nums" x-text="formatNumber(inboxCounts.promoted ?? 0)"></span>)
              </button>
              <button type="button" @click="setInboxStage('discarded')"
                      class="px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors cursor-pointer"
                      :class="inboxStage === 'discarded' ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100 font-semibold' : 'bg-white dark:bg-slate-950 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800'">
                Dismissed (<span class="font-mono tabular-nums" x-text="formatNumber(inboxCounts.discarded ?? 0)"></span>)
              </button>
              <button type="button" @click="setInboxStage('all')"
                      class="px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors cursor-pointer"
                      :class="inboxStage === 'all' ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100 font-semibold' : 'bg-white dark:bg-slate-950 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800'">
                All
              </button>
            </div>
          </div>

          <!-- Filter Bar: Surface, Link Mode, Max Age, Min Saves/Repins, Search, Sort -->
          <div class="pt-3 border-t border-slate-200 dark:border-slate-800 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-7 gap-2.5">
            <div>
              <label for="inbox-filter-surface" class="text-[10px] font-mono uppercase text-slate-500 dark:text-slate-400 block mb-1">Surface</label>
              <select id="inbox-filter-surface" x-model="inboxFilters.surface" @change="loadNewbornInbox(true)" class="w-full px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs text-slate-800 dark:text-slate-200 cursor-pointer">
                <option value="all">All Surfaces</option>
                <option value="search">Search</option>
                <option value="idea_page">Idea Page</option>
                <option value="boards">Boards</option>
                <option value="serp_dual_capture">Daily SERP Catch</option>
                <option value="related_pins">Related Pins</option>
                <option value="home_feed">Home Feed</option>
              </select>
            </div>

            <div>
              <label for="inbox-filter-link" class="text-[10px] font-mono uppercase text-slate-500 dark:text-slate-400 block mb-1">Outbound Link</label>
              <select id="inbox-filter-link" x-model="inboxFilters.linkMode" @change="loadNewbornInbox(true)" class="w-full px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs text-slate-800 dark:text-slate-200 cursor-pointer">
                <option value="all">All</option>
                <option value="has_link">Has Link</option>
                <option value="linkless">Linkless</option>
              </select>
            </div>

            <div>
              <label for="inbox-filter-age" class="text-[10px] font-mono uppercase text-slate-500 dark:text-slate-400 block mb-1">Max Age (d)</label>
              <input id="inbox-filter-age" type="number" min="1" x-model="inboxFilters.max_age_days" @change="loadNewbornInbox(true)" placeholder="e.g. 30" class="w-full px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100">
            </div>

            <div>
              <label for="inbox-filter-saves" class="text-[10px] font-mono uppercase text-slate-500 dark:text-slate-400 block mb-1">Min Saves</label>
              <input id="inbox-filter-saves" type="number" min="0" x-model="inboxFilters.min_saves" @change="loadNewbornInbox(true)" placeholder="0" class="w-full px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100">
            </div>

            <div>
              <label for="inbox-filter-repins" class="text-[10px] font-mono uppercase text-slate-500 dark:text-slate-400 block mb-1">Min Repins</label>
              <input id="inbox-filter-repins" type="number" min="0" x-model="inboxFilters.min_repins" @change="loadNewbornInbox(true)" placeholder="0" class="w-full px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100">
            </div>

            <div>
              <label for="inbox-filter-search" class="text-[10px] font-mono uppercase text-slate-500 dark:text-slate-400 block mb-1">Search</label>
              <input id="inbox-filter-search" type="search" x-model="inboxFilters.q" @input.debounce.250ms="loadNewbornInbox(true)" aria-label="Search newborn inbox pins" placeholder="Title, domain, seed..." class="w-full px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs text-slate-900 dark:text-slate-100">
            </div>

            <div>
              <label for="inbox-filter-sort" class="text-[10px] font-mono uppercase text-slate-500 dark:text-slate-400 block mb-1">Sort</label>
              <select id="inbox-filter-sort" x-model="inboxFilters.sort" @change="loadNewbornInbox(true)" class="w-full px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs font-mono text-slate-800 dark:text-slate-200 cursor-pointer">
                <option value="golden_score">Golden Score</option>
                <option value="saves">Saves (High)</option>
                <option value="repins">Repins (High)</option>
                <option value="fresh">Newest Pin</option>
                <option value="recent">Recently Seen</option>
                <option value="outlier_ratio">Outlier Ratio</option>
              </select>
            </div>
          </div>
        </section>

        <!-- Gmail-Style Selection & Bulk Triage Banner -->
        <section x-show="selectedInboxPinIds.length > 0 || inboxSelectAllFiltered" x-cloak class="bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
          <div class="flex items-center gap-2.5 flex-wrap">
            <span class="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100"
                  x-text="inboxSelectAllFiltered ? ('All ' + formatNumber(inboxTotal) + ' filtered pins selected') : (selectedInboxPinIds.length + ' pin(s) selected on this page')"></span>

            <template x-if="!inboxSelectAllFiltered && inboxTotal > getVisibleInboxItems().length && canUseInboxFilterMode()">
              <button type="button" @click="enableSelectAllFilteredInbox()" class="underline font-semibold text-slate-900 dark:text-slate-100 hover:opacity-80 cursor-pointer">
                Select All Filtered (<span class="font-mono tabular-nums" x-text="formatNumber(inboxTotal)"></span>)
              </button>
            </template>

            <button type="button" @click="clearInboxSelection()" class="text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 underline cursor-pointer">
              Clear
            </button>
          </div>

          <div class="flex items-center gap-2 flex-wrap">
            <button type="button" @click="promoteInboxSelection()" :disabled="inboxSubmitting"
                    class="px-3.5 py-1.5 rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold transition-colors disabled:opacity-50 cursor-pointer inline-flex items-center gap-1.5">
              <i data-lucide="check" class="w-3.5 h-3.5"></i>
              <span x-text="inboxSubmitting ? 'Promoting...' : 'Promote to Campaign'"></span>
            </button>
            <button type="button" @click="discardInboxSelection()" :disabled="inboxSubmitting"
                    class="px-3.5 py-1.5 rounded-lg bg-white hover:bg-slate-50 dark:bg-slate-950 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 text-xs font-medium transition-colors disabled:opacity-50 cursor-pointer inline-flex items-center gap-1.5">
              <i data-lucide="x" class="w-3.5 h-3.5"></i>
              <span x-text="inboxSubmitting ? 'Dismissing...' : 'Dismiss'"></span>
            </button>
          </div>
        </section>

        <!-- High-Density Calm Slate Inbox Table -->
        <section class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl overflow-hidden shadow-xs">
          <div class="overflow-x-auto">
            <table class="w-full text-left text-xs font-mono tabular-nums">
              <thead class="bg-slate-50 dark:bg-slate-950 border-b border-slate-200 dark:border-slate-800 text-[10px] uppercase tracking-wider text-slate-500 dark:text-slate-400">
                <tr>
                  <th class="p-3 w-10 text-center">
                    <input type="checkbox"
                           aria-label="Select all visible inbox pins"
                           :checked="getVisibleInboxItems().length > 0 && getVisibleInboxItems().every(p => selectedInboxPinIds.includes(String(p.pin_id)))"
                           @change="toggleSelectAllVisibleInbox()"
                           class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-400 cursor-pointer" />
                  </th>
                  <th class="p-3">Pin &amp; Seed</th>
                  <th class="p-3">Surface</th>
                  <th class="p-3">Domain</th>
                  <th class="p-3">Age</th>
                  <th class="p-3 text-right">Saves</th>
                  <th class="p-3 text-right">Repins</th>
                  <th class="p-3 text-right">Velocity</th>
                  <th class="p-3 text-right">Score</th>
                  <th class="p-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-200 dark:divide-slate-800 text-slate-700 dark:text-slate-300">
                <template x-for="item in getVisibleInboxItems()" :key="item.pin_id">
                  <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors">
                    <td class="p-3 text-center">
                      <input type="checkbox"
                             :aria-label="'Select pin ' + item.pin_id"
                             :checked="inboxSelectAllFiltered || selectedInboxPinIds.includes(String(item.pin_id))"
                             @change="toggleInboxPinSelection(item.pin_id)"
                             class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-400 cursor-pointer" />
                    </td>
                    <td class="p-3 font-sans">
                      <div class="flex items-center gap-3">
                        <a :href="'/pin/' + item.pin_id + '?folder_id=' + encodeURIComponent(activeFolder?.id || activeFolderId || '')" :aria-label="'Open Pin ' + item.pin_id" class="w-10 h-14 rounded-lg overflow-hidden bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 shrink-0 block">
                          <template x-if="safeImg(item.image_url)">
                            <img :src="safeImg(item.image_url)" alt="" class="w-full h-full object-cover" loading="lazy" onerror="if(window.handlePinImgError){window.handlePinImgError(this)}else{this.onerror=null}">
                          </template>
                          <template x-if="!safeImg(item.image_url)">
                            <div class="w-full h-full flex items-center justify-center"><i data-lucide="image" class="w-3.5 h-3.5 text-slate-400" aria-hidden="true"></i></div>
                          </template>
                        </a>
                        <div class="min-w-0 max-w-xs space-y-1">
                          <a :href="'/pin/' + item.pin_id + '?folder_id=' + encodeURIComponent(activeFolder?.id || activeFolderId || '')" class="font-semibold text-slate-900 dark:text-slate-100 hover:underline truncate block" x-text="decodeText(item.title || ('Pin #' + item.pin_id))"></a>
                          <div class="flex items-center gap-1.5 flex-wrap font-mono tabular-nums text-[10px] text-slate-500 dark:text-slate-400">
                            <span x-text="'#' + item.pin_id"></span>
                            <span class="px-1.5 py-0.25 rounded bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300" x-text="formatPinCreationMethod(item)"></span>
                            <template x-if="item.seed_query">
                              <span class="px-1.5 py-0.25 rounded bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 truncate max-w-[140px]" x-text="decodeText(item.seed_query)"></span>
                            </template>
                            <template x-if="item.is_linkless">
                              <span class="px-1.5 py-0.25 rounded bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400">Linkless</span>
                            </template>
                          </div>
                          <div class="flex items-center gap-1 flex-wrap pt-0.5" x-show="getPinCleanTags(item).length > 0">
                            <button type="button" @click="inboxFilters.q = getPinCleanTags(item)[0] || ''; loadNewbornInbox(true)" class="text-[9px] font-mono tabular-nums px-1.5 py-0.5 rounded bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 truncate max-w-[140px] cursor-pointer" x-text="decodeText(getPinCleanTags(item)[0] || '')"></button>
                            <template x-if="getPinCleanTags(item).length > 1">
                              <button type="button" @click.stop="openPinTagsPopover(item, $event, 'inbox')" aria-haspopup="dialog" :aria-expanded="pinTagsPopover.open && pinTagsPopover.pinId === String(item.pin_id)" class="text-[9px] font-mono tabular-nums font-semibold px-1.5 py-0.5 rounded bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 cursor-pointer" :title="'Show ' + (getPinCleanTags(item).length - 1) + ' more annotations'" x-text="'+' + (getPinCleanTags(item).length - 1)"></button>
                            </template>
                          </div>
                        </div>
                      </div>
                    </td>
                    <td class="p-3">
                      <span class="px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-[10px] text-slate-700 dark:text-slate-300" x-text="formatInboxSurfaceLabel(item.first_surface)"></span>
                    </td>
                    <td class="p-3 font-mono tabular-nums">
                      <span class="text-[11px] text-slate-900 dark:text-slate-100 truncate max-w-[150px] block" x-text="isLinklessVacuumDomain(item.clean_domain || item.domain) ? 'Linkless' : (item.clean_domain || item.domain)"></span>
                    </td>
                    <td class="p-3 text-slate-700 dark:text-slate-300" x-text="formatUniversalAge(item.age_days ?? item.pin_age_days ?? item.created_at_pinterest)"></td>
                    <td class="p-3 text-right font-semibold text-slate-900 dark:text-slate-100" x-text="item.save_count == null ? '—' : formatNumber(item.save_count)"></td>
                    <td class="p-3 text-right text-slate-700 dark:text-slate-300" x-text="item.repin_count == null ? '—' : formatNumber(item.repin_count)"></td>
                    <td class="p-3 text-right">
                      <span :class="item.save_per_day !== '' && item.save_per_day != null && Number.isFinite(Number(item.save_per_day)) && Number(item.save_per_day) > 0 ? 'px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400 font-semibold' : 'text-slate-500 dark:text-slate-400'"
                            x-text="formatVelocityPill(item.save_per_day)"></span>
                    </td>
                    <td class="p-3 text-right font-semibold text-slate-900 dark:text-slate-100" x-text="item.golden_score == null ? '—' : Number(item.golden_score).toFixed(1)"></td>
                    <td class="p-3 text-right font-sans">
                      <div class="flex items-center justify-end gap-1.5">
                        <button type="button" x-show="item.stage !== 'promoted'" @click="promoteInboxSelection([item.pin_id])" :disabled="inboxSubmitting" class="px-2.5 py-1 rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-[11px] font-semibold cursor-pointer disabled:opacity-50">
                          Promote
                        </button>
                        <button type="button" x-show="item.stage !== 'discarded'" @click="discardInboxSelection([item.pin_id])" :disabled="inboxSubmitting" class="px-2 py-1 rounded-lg bg-white hover:bg-slate-50 dark:bg-slate-950 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-300 text-[11px] font-medium cursor-pointer disabled:opacity-50">
                          Dismiss
                        </button>
                      </div>
                    </td>
                  </tr>
                </template>

                <tr x-show="inboxLoading">
                  <td colspan="10" class="p-10 text-center text-slate-500 dark:text-slate-400 font-sans">
                    <div class="flex items-center justify-center gap-2">
                      <i data-lucide="loader-2" class="w-4 h-4 animate-spin text-slate-500 dark:text-slate-400"></i>
                      <span>Loading newborn inbox...</span>
                    </div>
                  </td>
                </tr>

                <tr x-show="!inboxLoading && getVisibleInboxItems().length === 0">
                  <td colspan="10" class="p-10 text-center text-slate-500 dark:text-slate-400 font-sans">
                    <div class="space-y-2">
                      <p class="font-medium text-slate-700 dark:text-slate-300">No pins in this inbox view</p>
                      <button type="button" @click="resetInboxFilters()" class="px-3 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 text-xs font-medium cursor-pointer">
                        Reset Filters
                      </button>
                    </div>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          <!-- Inbox Pagination -->
          <div x-show="inboxTotal > 0" class="flex items-center justify-between p-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-xs font-mono tabular-nums">
            <span class="text-slate-500 dark:text-slate-400" x-text="'Showing ' + (inboxTotal ? (inboxOffset + 1) : 0) + '–' + Math.min(inboxOffset + inboxLimit, inboxTotal) + ' of ' + formatNumber(inboxTotal)"></span>
            <div class="flex items-center gap-1.5">
              <button type="button" :disabled="inboxCurrentPage() <= 1" @click="setInboxPage(inboxCurrentPage() - 1)" class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 disabled:opacity-40 cursor-pointer hover:bg-slate-100 dark:hover:bg-slate-800">Prev</button>
              <span class="px-1 text-slate-600 dark:text-slate-400" x-text="inboxCurrentPage() + ' / ' + inboxTotalPages()"></span>
              <button type="button" :disabled="inboxCurrentPage() >= inboxTotalPages()" @click="setInboxPage(inboxCurrentPage() + 1)" class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 disabled:opacity-40 cursor-pointer hover:bg-slate-100 dark:hover:bg-slate-800">Next</button>
            </div>
          </div>
          <template x-if="pinTagsPopover.open && pinTagsPopover.mode === 'inbox' && pinTagsPopover.tags.length > 0">
            <div @click.outside="closePinTagsPopover()" @keydown.escape.window="closePinTagsPopover()" role="dialog" aria-label="Additional visual annotations" class="fixed z-50 w-64 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-2xl p-3 space-y-2" :style="{ left: pinTagsPopover.x + 'px', top: pinTagsPopover.y + 'px' }">
              <div class="flex items-center justify-between gap-2 pb-1.5 border-b border-slate-200 dark:border-slate-800">
                <span class="text-[10px] font-mono uppercase tracking-wider font-semibold text-slate-600 dark:text-slate-400" x-text="pinTagsPopover.tags.length + ' more annotations'"></span>
                <button type="button" @click="closePinTagsPopover()" aria-label="Close annotations popover" class="inline-flex items-center justify-center w-6 h-6 rounded-lg text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer">&times;</button>
              </div>
              <div class="flex flex-wrap gap-1 max-h-36 overflow-y-auto">
                <template x-for="ptag in pinTagsPopover.tags" :key="ptag">
                  <button type="button" @click="inboxFilters.q = ptag; loadNewbornInbox(true); closePinTagsPopover()" class="px-2 py-0.5 rounded-md text-[10px] font-mono bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 cursor-pointer" x-text="decodeText(ptag)"></button>
                </template>
              </div>
            </div>
          </template>
        </section>

      </div>`;
}
