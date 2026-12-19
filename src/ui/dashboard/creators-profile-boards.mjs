/**
 * Account Studio — Tab 3 (Website Links) & Tab 4 (Boards Intelligence)
 * (`src/ui/dashboard/creators-profile-boards.mjs`)
 */
import { renderStudioTh, renderPaginationBar } from '../shared/ssr-primitives.mjs';
import { renderIcon } from '../shared/pae-icon.mjs';

function kwRankBadgeExpr(v) {
  const actAuth = `(!${v}.is_displaced && ${v}.rank_position != null)`;
  const actGuest = `(!${v}.is_displaced && ${v}.guest_rank_position != null)`;
  const vault = `(${v}.last_known_rank != null && ${v}.last_known_guest_rank != null ? ('Was Auth #' + ${v}.last_known_rank + ' · Guest #' + ${v}.last_known_guest_rank) : (${v}.last_known_rank != null ? ('Was Auth #' + ${v}.last_known_rank) : (${v}.last_known_guest_rank != null ? ('Was Guest #' + ${v}.last_known_guest_rank) : (${v}.displaced_origin === 'dual' ? 'Vault · Dual' : (${v}.displaced_origin === 'auth_only' ? 'Vault · Auth' : (${v}.displaced_origin === 'guest_only' ? 'Vault · Guest' : (${v}.is_displaced ? 'Vault' : '')))))))`;
  return `(${actAuth} && ${actGuest} ? ('Auth #' + ${v}.rank_position + ' · Guest #' + ${v}.guest_rank_position) : (${actAuth} ? ('Auth #' + ${v}.rank_position) : (${actGuest} ? ('Guest #' + ${v}.guest_rank_position) : ${vault})))`;
}

export function renderCreatorsProfileUrls() {
  return `          <!-- TAB 3: WEBSITE LINKS -->
          <div id="creator-panel-top_urls" role="tabpanel" aria-labelledby="creator-tab-top_urls" x-show="activeCreatorTab === 'top_urls'" class="space-y-4">
            <div class="pae-card p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
              <div class="flex flex-wrap items-center gap-2.5">
                <div>
                  <h2 class="text-sm font-semibold pae-text">Website Links Intelligence</h2>
                  <p class="text-xs pae-muted">Aggregated external article performance, ranked keywords, and inline driving pins.</p>
                </div>
                <template x-if="hasVerifiedDomains()">
                  <div class="inline-flex items-center p-0.5 rounded-xl bg-slate-100 dark:bg-slate-950 border pae-border text-[11px] font-semibold" role="group" aria-label="Website links attribution scope">
                    <button type="button" @click="setIncludeCurators(false)" class="px-2.5 py-1 rounded-lg transition cursor-pointer" :class="!includeCurators ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">Creator's Own Pins</button>
                    <button type="button" @click="setIncludeCurators(true)" class="px-2.5 py-1 rounded-lg transition cursor-pointer pae-num" :class="includeCurators ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'" x-text="'+ Third-Party Curators (' + formatNumber(curatorDomainPinsCount) + ')'"></button>
                  </div>
                </template>
              </div>

              <div class="flex flex-wrap items-center gap-2">
                <div class="relative">
                  ${renderIcon('search', 'w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2')}
                  <input type="text" x-model="creatorTopUrlSearch" @keyup.enter="creatorTopUrlsPage = 1; fetchCreatorTopUrls()" aria-label="Search destination URLs" placeholder="Search article slug or domain..." class="pae-input h-9 w-52 sm:w-60 pl-8 pr-3" />
                </div>
                <select x-model="creatorTopUrlSort" @change="creatorTopUrlsPage = 1; fetchCreatorTopUrls()" aria-label="Sort website links" class="pae-input h-9 px-3 font-semibold cursor-pointer">
                  <option value="saves_desc">Highest Saves</option>
                  <option value="pins_desc">Most Pins</option>
                  <option value="repins_desc">Highest Repins</option>
                  <option value="newest">Most Recent Pin</option>
                </select>
                <button type="button" @click="fetchCreatorTopUrls()" class="pae-btn h-9 px-3 font-semibold">
                  ${renderIcon('refresh-cw', 'w-3.5 h-3.5', `:class="isLoadingTopUrls ? 'animate-spin' : ''"`)}
                  <span>Refresh</span>
                </button>
              </div>
            </div>

            <div class="pae-card overflow-hidden">
              <div x-show="isLoadingTopUrls" class="py-12 text-center text-xs pae-muted font-mono">Loading website links...</div>

              <div x-show="!isLoadingTopUrls && activeCreatorTopUrls.length > 0" class="overflow-x-auto">
                <table class="w-full text-left text-xs">
                  <thead class="bg-slate-50 dark:bg-slate-950/60 border-b pae-border">
                    <tr>
                      ${renderStudioTh({ label: 'URL / Article', className: 'py-3 px-4' })}
                      ${renderStudioTh({ label: 'Pins', align: 'right', className: 'py-3 px-3' })}
                      ${renderStudioTh({ label: 'Total Saves', align: 'right', className: 'py-3 px-3' })}
                      ${renderStudioTh({ label: 'Total Repins', align: 'right', className: 'py-3 px-3' })}
                      ${renderStudioTh({ label: '24h Velocity', align: 'right', className: 'py-3 px-3' })}
                      ${renderStudioTh({ label: 'Ranked Keywords', className: 'py-3 px-3' })}
                      ${renderStudioTh({ label: 'Pin Age', align: 'right', className: 'py-3 px-3' })}
                      ${renderStudioTh({ label: 'Actions', align: 'right', className: 'py-3 px-4' })}
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-slate-100 dark:divide-slate-800/80 pae-num">
                    <template x-for="item in activeCreatorTopUrls" :key="(item.domain || '') + ':' + item.clean_slug">
                      <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition">
                        <td class="py-3 px-4 font-sans max-w-sm">
                          <div class="flex items-start gap-2">
                            <button type="button" @click="toggleUrlPinsPreview(item)" :aria-label="'Preview pins for ' + item.clean_slug" class="pae-icon-btn mt-0.5 p-1 rounded-md bg-slate-50 dark:bg-slate-950 shrink-0">
                              ${renderIcon('chevron-right', 'w-3 h-3 transition-transform', `:class="expandedUrlSlug === item.clean_slug ? 'rotate-90' : ''"`)}
                            </button>
                            <div class="min-w-0">
                              <button type="button" @click="toggleUrlPinsPreview(item)" class="font-semibold pae-text hover:underline truncate max-w-[260px] block text-left cursor-pointer" :title="item.sample_url || item.clean_slug" x-text="item.clean_slug"></button>
                              <div class="flex items-center gap-2 mt-0.5 text-[11px] pae-num pae-muted">
                                <template x-if="item.domain && (item.has_domain_dossier === true || item.is_domain_watchlisted || isDomainWatchlisted(item.domain))">
                                  <a :href="getDomainActionHref(item.domain, true)" class="hover:text-slate-900 dark:hover:text-slate-100 hover:underline" x-text="item.domain"></a>
                                </template>
                                <template x-if="item.domain && !(item.has_domain_dossier === true || item.is_domain_watchlisted || isDomainWatchlisted(item.domain))">
                                  <a :href="getDomainActionHref(item.domain, false)" target="_blank" rel="noopener noreferrer" class="hover:text-slate-900 dark:hover:text-slate-100 hover:underline" x-text="item.domain"></a>
                                </template>
                                <template x-if="item.sample_url">
                                  <a :href="safeUrl(item.sample_url)" target="_blank" rel="noopener noreferrer" aria-label="Open article URL" class="hover:text-slate-900 dark:hover:text-slate-100 inline-flex items-center">${renderIcon('external-link', 'w-3 h-3')}</a>
                                </template>
                              </div>
                            </div>
                          </div>
                        </td>
                        <td class="py-3 px-3 text-right font-semibold pae-text" x-text="formatNumber(item.pin_count)"></td>
                        <td class="py-3 px-3 text-right font-semibold pae-text" x-text="formatNumber(item.total_saves)"></td>
                        <td class="py-3 px-3 text-right text-slate-700 dark:text-slate-300" x-text="formatNumber(item.total_repins)"></td>
                        <td class="py-3 px-3 text-right">
                          <template x-if="Number(item.velocity_24h || 0) > 0"><span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400" x-text="formatVelocity(item.velocity_24h)"></span></template>
                          <template x-if="!(Number(item.velocity_24h || 0) > 0)"><span class="pae-muted" x-text="formatVelocity(item.velocity_24h)"></span></template>
                        </td>
                        <td class="py-3 px-3 font-sans">
                          <template x-if="Array.isArray(item.ranked_keywords) && item.ranked_keywords.length > 0">
                            <div class="flex flex-wrap gap-1 max-w-[220px]">
                              <template x-for="kw in item.ranked_keywords.slice(0, 3)" :key="kw.keyword">
                                <a :href="getKeywordHref(kw)" class="pae-badge rounded px-1.5 text-[10px] hover:bg-slate-200 dark:hover:bg-slate-700 hover:underline transition">
                                  <span class="truncate max-w-[110px]" x-text="decodeText(kw.keyword)"></span>
                                  <template x-if="${kwRankBadgeExpr('kw')}"><span class="pae-num pae-muted" x-text="${kwRankBadgeExpr('kw')}"></span></template>
                                </a>
                              </template>
                            </div>
                          </template>
                          <template x-if="!Array.isArray(item.ranked_keywords) || item.ranked_keywords.length === 0"><span class="text-slate-400 font-mono">—</span></template>
                        </td>
                        <td class="py-3 px-3 text-right text-slate-600 dark:text-slate-300 whitespace-nowrap" x-text="formatUrlPinAgeLabel(item)"></td>
                        <td class="py-3 px-4 text-right font-sans">
                          <div class="inline-flex items-center justify-end gap-1.5">
                            <button type="button" x-show="item.domain" @click="toggleDomainWatchlist(item)"
                                    class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-semibold transition cursor-pointer whitespace-nowrap"
                                    :class="(item.is_domain_watchlisted || isDomainWatchlisted(item.domain)) ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'">
                              <span x-show="item.is_domain_watchlisted || isDomainWatchlisted(item.domain)" class="inline-flex items-center gap-1">${renderIcon('check', 'w-3 h-3')}<span>Watchlisted</span></span>
                              <span x-show="!(item.is_domain_watchlisted || isDomainWatchlisted(item.domain))" class="inline-flex items-center gap-1">${renderIcon('plus', 'w-3 h-3')}<span>Watchlist Domain</span></span>
                            </button>
                            <template x-if="item.domain && (item.has_domain_dossier === true || item.is_domain_watchlisted || isDomainWatchlisted(item.domain))">
                              <a :href="getDomainActionHref(item.domain, true)" class="pae-btn gap-1 px-2.5 py-1 rounded-lg text-[11px] font-semibold whitespace-nowrap"><span>Domain</span>${renderIcon('arrow-right', 'w-3 h-3')}</a>
                            </template>
                            <template x-if="item.domain && !(item.has_domain_dossier === true || item.is_domain_watchlisted || isDomainWatchlisted(item.domain))">
                              <a :href="getDomainActionHref(item.domain, false)" target="_blank" rel="noopener noreferrer" class="pae-btn gap-1 px-2.5 py-1 rounded-lg text-[11px] font-semibold whitespace-nowrap"><span>Visit</span>${renderIcon('arrow-up-right', 'w-3 h-3')}</a>
                            </template>
                          </div>
                        </td>
                      </tr>
                    </template>
                  </tbody>
                </table>
              </div>

              <template x-if="expandedUrlSlug">
                <div class="border-t pae-border bg-slate-50 dark:bg-slate-950/70 p-4 space-y-3">
                  <div class="flex items-center justify-between gap-2">
                    <div class="text-xs font-semibold pae-text font-mono truncate" x-text="'Driving Pins for ' + expandedUrlSlug + ' (' + expandedUrlPins.length + ')'"></div>
                    <button type="button" @click="expandedUrlSlug = ''; expandedUrlPins = []" class="text-xs font-semibold pae-muted hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer">Close Preview</button>
                  </div>
                  <div x-show="isLoadingUrlPins" class="py-6 text-center text-xs pae-muted font-mono">Loading driving pins...</div>
                  <div x-show="!isLoadingUrlPins && expandedUrlPins.length === 0" class="py-4 text-xs pae-muted">No pins returned for this destination URL.</div>
                  <div x-show="!isLoadingUrlPins && expandedUrlPins.length > 0" class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                    <template x-for="up in expandedUrlPins" :key="up.pin_id">
                      <a :href="getPinActionHref(up)" :target="hasPinDossier(up) ? null : '_blank'" :rel="hasPinDossier(up) ? null : 'noopener noreferrer'" @click="onPinDossierLinkClick($event, up)"
                         class="pae-surface flex items-center gap-3 p-2.5 rounded-xl hover:border-slate-400 dark:hover:border-slate-600 transition">
                        <template x-if="safeImg(up.image_url)">
                          <img :src="safeImg(up.image_url)" alt="" loading="lazy" class="w-11 h-14 rounded-lg object-cover border pae-border shrink-0" onerror="if(window.handlePinImgError){window.handlePinImgError(this)}else{this.onerror=null}" />
                        </template>
                        <div class="min-w-0 flex-1 space-y-1">
                          <div class="text-xs font-semibold pae-text line-clamp-2" x-text="decodeText(up.title || ('Pin #' + up.pin_id))"></div>
                          <div class="flex items-center gap-2 text-[10px] pae-num pae-muted flex-wrap">
                            <span x-text="formatNumber(up.save_count) + ' saves'"></span><span>·</span><span x-text="formatNumber(up.repin_count) + ' repins'"></span>
                            <template x-if="Number(up.velocity_24h || 0) > 0"><span class="px-1 rounded bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400 font-semibold" x-text="formatVelocity(up.velocity_24h)"></span></template>
                            <template x-if="${kwRankBadgeExpr('up')}"><span class="pae-badge rounded px-1 text-[9.5px]" x-text="${kwRankBadgeExpr('up')}"></span></template>
                          </div>
                        </div>
                      </a>
                    </template>
                  </div>
                </div>
              </template>

              <template x-if="!isLoadingTopUrls && activeCreatorTopUrls.length === 0">
                <div class="py-12 px-6 text-center space-y-2">
                  <p class="text-sm font-semibold pae-text" x-text="creatorTopUrlSearch ? 'No website links match your current search' : 'No external website links indexed yet'"></p>
                  <p class="text-xs pae-muted" x-text="creatorTopUrlSearch ? 'Clear your search filter to see all external URLs.' : (hasActiveCreatorFullSweep() ? 'This creator has no external outbound article URLs in the current pin scope.' : 'Metrics Only mode does not index outbound links. Upgrade to Full Sweep to unlock Website Links analytics.')"></p>
                  <template x-if="!creatorTopUrlSearch && !hasActiveCreatorFullSweep()">
                    <div class="pt-2 flex items-center justify-center gap-2">
                      <button type="button" @click="openCreatorVisualFeed(activeCreator.username)" class="pae-btn h-9 px-3.5 font-semibold">${renderIcon('grid-2x2', 'w-3.5 h-3.5')}<span>Quick Peek 50</span></button>
                      <button type="button" @click="dispatchCreatorCrawlScope('full_sweep')" :disabled="isSyncingActiveCreator" class="pae-btn-pri h-9 px-3.5 disabled:opacity-50">${renderIcon('layers', 'w-3.5 h-3.5')}<span>Upgrade to Full Sweep</span></button>
                    </div>
                  </template>
                </div>
              </template>

              ${renderPaginationBar({
                showExpr: 'creatorTopUrlsTotal > 0',
                summaryExpr: "'Showing ' + (((creatorTopUrlsPage - 1) * creatorTopUrlsLimit) + 1) + '–' + Math.min(creatorTopUrlsPage * creatorTopUrlsLimit, creatorTopUrlsTotal) + ' of ' + formatNumber(creatorTopUrlsTotal) + ' URLs'",
                pageExpr: 'creatorTopUrlsPage',
                totalPagesExpr: 'Math.max(1, creatorTopUrlsTotalPages)',
                prevClick: 'if (creatorTopUrlsPage > 1) { creatorTopUrlsPage--; fetchCreatorTopUrls(); }',
                nextClick: 'if (creatorTopUrlsPage < creatorTopUrlsTotalPages) { creatorTopUrlsPage++; fetchCreatorTopUrls(); }',
                limitModel: 'creatorTopUrlsLimit',
                limitChange: 'creatorTopUrlsPage = 1; fetchCreatorTopUrls()',
                limitAriaLabel: 'Website links rows per page',
                className: 'p-4 border-t pae-border bg-slate-50 dark:bg-slate-950/60'
              })}
            </div>
          </div>`;
}

export function renderCreatorsProfileBoards() {
  return `          <!-- TAB 4: BOARDS INTELLIGENCE -->
          <div id="creator-panel-boards" role="tabpanel" aria-labelledby="creator-tab-boards" x-show="activeCreatorTab === 'boards'" class="space-y-4">
            <div class="pae-card p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
              <div>
                <div class="flex items-center gap-2">
                  <h2 class="text-sm font-semibold pae-text">Boards Intelligence</h2>
                  <span class="pae-badge pae-num rounded-md font-semibold" x-text="filteredCreatorBoards.length + ' boards'"></span>
                </div>
                <p class="text-xs pae-muted mt-0.5">Click any board name to filter Account Pins, or inspect subsections and growth deltas.</p>
              </div>
              <div class="flex flex-wrap items-center gap-2">
                <div class="relative">
                  ${renderIcon('search', 'w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2')}
                  <input type="text" x-model="creatorBoardSearch" @input="creatorBoardPage = 1" aria-label="Search boards" placeholder="Filter boards by name..." class="pae-input h-9 w-48 sm:w-56 pl-8 pr-3" />
                </div>
                <select x-model="creatorBoardSort" @change="onCreatorBoardSortChange()" aria-label="Sort boards" class="pae-input h-9 px-3 font-semibold cursor-pointer">
                  <option value="pins_desc">Most Pins</option>
                  <option value="growing_7d">Weekly Gain ↓</option>
                  <option value="saves_desc">Total Saves ↓</option>
                  <option value="repins_desc">Total Repins ↓</option>
                  <option value="age_asc">Newest Boards</option>
                </select>
                <button type="button" @click="syncCompetitorBoardsAction(activeCreator)" :disabled="isSyncingBoards || isSyncingActiveCreator" class="pae-btn-pri h-9 px-3.5 disabled:opacity-50">
                  ${renderIcon('refresh-cw', 'w-3.5 h-3.5', `:class="(isSyncingBoards || isSyncingActiveCreator) ? 'animate-spin' : ''"`)}
                  <span x-text="(isSyncingBoards || isSyncingActiveCreator) ? 'Syncing...' : 'Sync Boards'">Sync Boards</span>
                </button>
              </div>
            </div>

            <div x-show="selectedBoardIds.length > 0" class="sticky top-3 z-20 rounded-2xl border border-slate-300 dark:border-slate-700 bg-slate-100/95 dark:bg-slate-900/95 backdrop-blur-xs px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs shadow-sm">
              <div class="flex items-center gap-2.5 text-slate-800 dark:text-slate-200">
                <span class="pae-num font-semibold" x-text="selectedBoardIds.length + ' board(s) selected'"></span>
                <span class="text-slate-400">·</span>
                <button type="button" @click="clearSelectedBoards()" class="text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-slate-100 underline font-semibold cursor-pointer">Clear</button>
              </div>
              <button type="button" @click="dispatchCreatorCrawlScope('selected_boards')" :disabled="isSyncingActiveCreator" class="pae-btn-pri px-3.5 py-1.5 disabled:opacity-50 self-start sm:self-auto">
                ${renderIcon('refresh-cw', 'w-3.5 h-3.5', `:class="isSyncingActiveCreator ? 'animate-spin' : ''"`)}
                <span x-text="'Crawl Selected Boards (' + selectedBoardIds.length + ')'"></span>
              </button>
            </div>

            <div class="pae-card overflow-hidden">
              <div x-show="isLoadingBoards" class="py-12 text-center text-xs pae-muted font-mono">Loading boards intelligence...</div>

              <div x-show="!isLoadingBoards && activeCreatorDetail?.has_full_sweep === false && filteredCreatorBoards.length === 0" class="p-6 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                <div class="space-y-1 max-w-xl">
                  <p class="text-sm font-semibold pae-text">No boards indexed yet</p>
                  <p class="text-xs pae-muted">Click Sync Boards to index this creator's public boards and daily pin deltas via zero-cookie metadata, or upgrade to Full Sweep for cumulative saves and sections.</p>
                </div>
                <div class="flex flex-wrap items-center gap-2 shrink-0">
                  <button type="button" @click="syncCompetitorBoardsAction(activeCreator)" :disabled="isSyncingBoards || isSyncingActiveCreator" class="pae-btn h-9 px-3.5 font-semibold disabled:opacity-50">${renderIcon('refresh-cw', 'w-3.5 h-3.5', `:class="isSyncingBoards ? 'animate-spin' : ''"`)}<span>Sync Boards</span></button>
                  <button type="button" @click="openCreatorVisualFeed(activeCreator.username)" class="pae-btn h-9 px-3.5 font-semibold">${renderIcon('grid-2x2', 'w-3.5 h-3.5')}<span>Quick Peek 50</span></button>
                  <button type="button" @click="dispatchCreatorCrawlScope('full_sweep')" :disabled="isSyncingActiveCreator" class="pae-btn-pri h-9 px-3.5 disabled:opacity-50">${renderIcon('layers', 'w-3.5 h-3.5')}<span>Upgrade to Full Sweep</span></button>
                </div>
              </div>

              <div x-show="!isLoadingBoards && activeCreatorDetail?.has_full_sweep !== false && filteredCreatorBoards.length === 0" class="py-12 px-6 text-center space-y-2">
                <p class="text-sm font-semibold pae-text">No boards match your filter</p>
                <p class="text-xs pae-muted">Clear search or sync boards to refresh this creator catalog.</p>
              </div>

              <div x-show="!isLoadingBoards && filteredCreatorBoards.length > 0" class="overflow-x-auto">
                <table class="w-full text-left text-xs border-collapse">
                  <thead class="bg-slate-50 dark:bg-slate-950/60 border-b pae-border">
                    <tr>
                      <th class="py-3 px-3 w-10 text-center">
                        <input type="checkbox" aria-label="Select all boards on page" :checked="areAllPageBoardsSelected()" @change="toggleSelectAllPageBoards($event.target.checked)" class="rounded border-slate-300 dark:border-slate-700 text-slate-900 cursor-pointer" />
                      </th>
                      ${renderStudioTh({ label: 'Board Name', className: 'py-3 px-4' })}
                      ${renderStudioTh({ label: 'Created &amp; Age', className: 'py-3 px-3' })}
                      ${renderStudioTh({ label: 'Last Pinned', className: 'py-3 px-3' })}
                      ${renderStudioTh({ label: 'Pin Count', align: 'right', className: 'py-3 px-3' })}
                      ${renderStudioTh({ label: 'Followers', align: 'right', className: 'py-3 px-3' })}
                      ${renderStudioTh({ label: 'Sections', align: 'center', className: 'py-3 px-3' })}
                      ${renderStudioTh({ label: 'Total Saves', align: 'right', className: 'py-3 px-3' })}
                      ${renderStudioTh({ label: 'Total Repins', align: 'right', className: 'py-3 px-3' })}
                      ${renderStudioTh({ label: '24h / Weekly Gain', align: 'right', className: 'py-3 px-3' })}
                      ${renderStudioTh({ label: 'Actions', align: 'right', className: 'py-3 px-4' })}
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-slate-100 dark:divide-slate-800/80 pae-num">
                    <template x-for="b in paginatedCreatorBoards" :key="b.board_id || b.id || b.name">
                      <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition" :class="isBoardSelected(b.board_id || b.id) ? 'bg-slate-100/70 dark:bg-slate-800/60' : ''">
                        <td class="py-3 px-3 text-center">
                          <input type="checkbox" :aria-label="'Select board ' + decodeText(b.name || b.board_id || b.id || '')" :checked="isBoardSelected(b.board_id || b.id)" @change="toggleBoardSelection(b.board_id || b.id)" class="rounded border-slate-300 dark:border-slate-700 text-slate-900 cursor-pointer" />
                        </td>
                        <td class="py-3 px-4 font-sans">
                          <div class="flex items-center gap-3 min-w-0">
                            <div class="w-10 h-10 rounded-xl overflow-hidden bg-slate-100 dark:bg-slate-800 border pae-border shrink-0">
                              <template x-if="safeImg(b.image_cover_url)"><img :src="safeImg(b.image_cover_url)" alt="" loading="lazy" class="w-full h-full object-cover" /></template>
                              <template x-if="!safeImg(b.image_cover_url)"><div class="w-full h-full flex items-center justify-center text-slate-400">${renderIcon('layout-grid', 'w-4 h-4')}</div></template>
                            </div>
                            <div class="min-w-0">
                              <div class="flex items-center gap-1.5">
                                <button type="button" @click="filterPinsByBoard(b.name)" class="font-semibold pae-text hover:underline text-left truncate max-w-[200px] cursor-pointer" :title="'Filter Account Pins by ' + decodeText(b.name)" x-text="decodeText(b.name)"></button>
                                <template x-if="b.is_new_board === true"><span class="px-1.5 py-0.5 rounded text-[10px] font-mono font-semibold uppercase tracking-wide bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800 shrink-0">NEW</span></template>
                                <button type="button" @click="openBoardPage(b, activeCreator)" aria-label="Open dedicated board view" class="text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 transition cursor-pointer shrink-0">${renderIcon('arrow-up-right', 'w-3.5 h-3.5')}</button>
                              </div>
                              <div class="text-[11px] pae-muted truncate max-w-[220px]" x-text="decodeText(b.description || '')"></div>
                            </div>
                          </div>
                        </td>
                        <td class="py-3 px-3 text-slate-600 dark:text-slate-300">
                          <div x-text="b.board_created_at ? new Date(b.board_created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : '—'"></div>
                          <div class="text-[10px] text-slate-400" x-text="formatAgeDays(b.board_age_days)"></div>
                        </td>
                        <td class="py-3 px-3 text-slate-600 dark:text-slate-300" x-text="b.last_pinned_at ? new Date(b.last_pinned_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : '—'"></td>
                        <td class="py-3 px-3 text-right">
                          <div class="font-semibold pae-text" x-text="formatNumber(b.pin_count || 0)"></div>
                          <template x-if="b.pin_count_delta != null && Number(b.pin_count_delta) !== 0">
                            <span class="inline-flex items-center px-1.5 py-0.5 mt-0.5 rounded text-[10px] font-semibold" :class="Number(b.pin_count_delta) > 0 ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400'" x-text="(Number(b.pin_count_delta) > 0 ? '+' : '') + formatNumber(b.pin_count_delta) + ' pins'"></span>
                          </template>
                        </td>
                        <td class="py-3 px-3 text-right text-slate-700 dark:text-slate-300">
                          <div x-text="formatNumber(b.follower_count || 0)"></div>
                          <template x-if="b.follower_count_delta != null && Number(b.follower_count_delta) > 0"><span class="text-[10px] text-emerald-700 dark:text-emerald-400 font-semibold" x-text="'+' + formatNumber(b.follower_count_delta)"></span></template>
                        </td>
                        <td class="py-3 px-3 text-center">
                          <button type="button" @click="openBoardSectionsModal(b.board_id || b.id, b.name)" aria-label="Inspect board sections" class="pae-btn gap-1 px-2 py-1 rounded-lg text-[11px] font-semibold">
                            ${renderIcon('folder', 'w-3 h-3')}
                            <span x-text="formatNumber(b.section_count || 0)"></span>
                          </button>
                        </td>
                        <td class="py-3 px-3 text-right font-semibold" :class="b.total_saves != null ? 'pae-text' : 'text-slate-400 dark:text-slate-500'" x-text="b.total_saves != null ? formatNumber(b.total_saves) : '—'"></td>
                        <td class="py-3 px-3 text-right" :class="b.total_repins != null ? 'text-slate-700 dark:text-slate-300' : 'text-slate-400 dark:text-slate-500'" x-text="b.total_repins != null ? formatNumber(b.total_repins) : '—'"></td>
                        <td class="py-3 px-3 text-right">
                          <div class="flex flex-col items-end gap-0.5">
                            <template x-if="b.gain_24h != null && Number(b.gain_24h) > 0"><span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400" x-text="'+' + formatNumber(b.gain_24h) + ' 24h'"></span></template>
                            <template x-if="b.gain_24h == null || Number(b.gain_24h) <= 0"><span class="text-[10px] pae-muted" x-text="b.gain_24h == null ? '—' : (formatDelta(b.gain_24h, ' 24h'))"></span></template>
                            <template x-if="b.saves_gain_last_sweep != null && Number(b.saves_gain_last_sweep) > 0"><span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400" x-text="'+' + formatNumber(b.saves_gain_last_sweep) + ' wk'"></span></template>
                            <template x-if="b.saves_gain_last_sweep == null || Number(b.saves_gain_last_sweep) <= 0"><span class="text-[10px] pae-muted" x-text="b.last_swept_at ? formatDelta(b.saves_gain_last_sweep, ' wk') : '—'"></span></template>
                          </div>
                        </td>
                        <td class="py-3 px-4 text-right font-sans">
                          <div class="inline-flex items-center justify-end gap-1.5">
                            <button type="button" @click="openBoardVisualFeed(b)" :aria-label="'Peek 50 pins in ' + decodeText(b.name || 'board')" class="pae-btn gap-1 px-2 py-1 rounded-lg text-[11px] font-semibold whitespace-nowrap">${renderIcon('grid-2x2', 'w-3 h-3')}<span>Peek 50</span></button>
                            <button type="button" @click="dispatchCreatorCrawlScope('single_board', { boardIds: [b.board_id || b.id], boardName: b.name })" :disabled="isSyncingActiveCreator" class="pae-btn gap-1 px-2 py-1 rounded-lg text-[11px] font-semibold disabled:opacity-50 whitespace-nowrap">${renderIcon('refresh-cw', 'w-3 h-3')}<span>Crawl Board</span></button>
                          </div>
                        </td>
                      </tr>
                    </template>
                  </tbody>
                </table>
              </div>

              ${renderPaginationBar({
                showExpr: '!isLoadingBoards && filteredCreatorBoards.length > 0',
                summaryExpr: "'Showing ' + ((creatorBoardPage - 1) * (creatorBoardPageSize || 10) + 1) + '–' + Math.min(creatorBoardPage * (creatorBoardPageSize || 10), filteredCreatorBoards.length) + ' of ' + filteredCreatorBoards.length + ' boards'",
                pageExpr: 'creatorBoardPage',
                totalPagesExpr: 'creatorBoardsTotalPages',
                pagePrefix: 'Page ',
                prevClick: 'creatorBoardPage = Math.max(1, creatorBoardPage - 1)',
                nextClick: 'creatorBoardPage = Math.min(creatorBoardsTotalPages, creatorBoardPage + 1)',
                limitModel: 'creatorBoardPageSize',
                limitChange: 'creatorBoardPage = 1',
                limitAriaLabel: 'Boards rows per page'
              })}
            </div>
          </div>`;
}
