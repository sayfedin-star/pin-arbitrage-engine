/**
 * Domain Studio Hub — By-Pin Table & By-Keyword Expandable Matrix
 * (`src/ui/domains/domains-studio-hub-pins-keywords.mjs`)
 */

import { renderPinRowTemplate } from '../pin-row.mjs';

export function getDomainsStudioHubPinsKeywordsHtml() {
  return `              <!-- MODE 2: BY PIN -->
              <div x-show="dossierHubMode === 'pins'" class="space-y-3">
                <div class="overflow-x-auto bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-xs">
                  <table class="w-full text-left text-xs border-collapse">
                    <thead class="bg-slate-50 dark:bg-slate-950/60 border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400 font-mono tabular-nums text-[10.5px] uppercase tracking-wider">
                      <tr>
                        <th class="py-3 px-3 w-10 text-center">#</th>
                        <th class="py-3 px-3 w-16">Preview</th>
                        <th class="py-3 px-3 min-w-[270px]">Pin, Article &amp; SERP Appearances</th>
                        <th class="py-3 px-3 min-w-[120px]">Creator</th>
                        <th class="py-3 px-3 text-right">Total Daily Velocity</th>
                        <th class="py-3 px-3 text-right">Saves &amp; Engagement</th>
                        <th class="py-3 px-3 text-right">Pin Age</th>
                      </tr>
                    </thead>
                    <tbody class="divide-y divide-slate-100 dark:divide-slate-800/60">
                      <template x-for="(p, idx) in paginatedDossierPins()" :key="p.pin_id">
                        ${renderPinRowTemplate({
                          pinVar: 'p',
                          indexVar: 'idx',
                          showCheckbox: false,
                          showRank: true,
                          rankPosition: 'beforeThumb',
                          showThumb: true,
                          showTitle: true,
                          showDomain: true,
                          showVelocity: true,
                          velocityPosition: 'beforeSaves',
                          showSaves: true,
                          showRepins: false,
                          showAge: true,
                          agePosition: 'beforeActions',
                          showActions: false,
                          rowClass: 'hover:bg-slate-50/80 dark:hover:bg-slate-800/40 transition',
                          rankHtml: `
                          <td class="py-3 px-3 text-center font-mono tabular-nums text-slate-400 text-xs" x-text="((dossierPinsPage - 1) * dossierPinsPerPage) + idx + 1"></td>`,
                          thumbHtml: `
                          <td class="py-3 px-3">
                            <a :href="getPinInspectUrl(p.pin_id)" class="block w-12 h-16 rounded-xl overflow-hidden shrink-0 hover:opacity-90 transition" :aria-label="'Inspect Pin #' + p.pin_id">
                              <template x-if="safeImg(p.image_url)">
                                <img :src="safeImg(p.image_url)" alt="Pin preview" referrerpolicy="no-referrer" class="w-12 h-16 rounded-xl object-cover bg-slate-200 dark:bg-slate-700" loading="lazy" onerror="if(window.handlePinImgError){window.handlePinImgError(this)}else{this.onerror=null}">
                              </template>
                              <template x-if="!safeImg(p.image_url)">
                                <div class="w-12 h-16 rounded-xl bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 flex items-center justify-center text-slate-400">
                                  <i data-lucide="image" class="w-5 h-5" aria-hidden="true"></i>
                                </div>
                              </template>
                            </a>
                          </td>`,
                          titleHtml: `
                          <td class="py-3 px-3 min-w-[270px]">
                            <div class="flex flex-col min-w-0">
                              <div class="flex items-center gap-2 flex-wrap">
                                <a :href="getPinInspectUrl(p.pin_id)" class="text-sm font-bold text-slate-900 dark:text-slate-100 hover:underline truncate max-w-md transition" x-text="p.title || ('Pin #' + p.pin_id)"></a>
                                <template x-if="p.is_vulnerable">
                                  <span class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[9px] font-bold font-mono tabular-nums bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shrink-0" title="High saves with stale velocity">
                                    <span>Decaying</span>
                                  </span>
                                </template>
                                <template x-if="p.is_video">
                                  <span class="px-1.5 py-0.5 rounded text-[9px] font-semibold font-mono bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700">Video</span>
                                </template>
                              </div>
                              <div class="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums mt-1 flex-wrap">
                                <span x-text="'Pin #' + p.pin_id"></span>
                                <template x-if="p.clean_slug && p.clean_slug !== '/'">
                                  <button type="button" @click="filterToArticle(p.clean_slug)" class="text-slate-800 dark:text-slate-200 hover:underline truncate max-w-[180px] cursor-pointer" :title="'Open article ' + p.clean_slug" x-text="p.clean_slug"></button>
                                </template>
                                <template x-if="p.dominant_color && p.dominant_color.toLowerCase() !== '#888888' && p.dominant_color.toLowerCase() !== '#1e1e24'">
                                  <span class="inline-flex items-center gap-1 text-[10px]">
                                    <span aria-hidden="true">&middot;</span>
                                    <span class="w-2.5 h-2.5 rounded-full border border-slate-400/40 inline-block" :style="'background-color: ' + safeColor(p.dominant_color, '#64748b')"></span>
                                    <span x-text="p.dominant_color"></span>
                                  </span>
                                </template>
                                <template x-if="Array.isArray(p.visual_annotations) && p.visual_annotations.length > 0">
                                  <span class="inline-flex items-center gap-1 text-[10px] text-slate-500 dark:text-slate-400 max-w-[200px]" :title="(p.visual_annotations || []).map(a => typeof a === 'object' && a !== null ? (a.name || a.tag || a.label || a.term || '') : String(a || '')).filter(Boolean).join(', ')">
                                    <span aria-hidden="true">&middot;</span><i data-lucide="tag" class="w-2.5 h-2.5 shrink-0" aria-hidden="true"></i><span class="truncate" x-text="(p.visual_annotations || []).map(a => typeof a === 'object' && a !== null ? (a.name || a.tag || a.label || a.term || '') : String(a || '')).filter(Boolean).slice(0, 3).join(', ')"></span>
                                  </span>
                                </template>
                                <template x-if="p.first_seen_at">
                                  <span class="text-[10px]" x-text="'· Seen ' + String(p.first_seen_at).slice(0, 10)"></span>
                                </template>
                              </div>
                              <div class="flex items-center gap-1.5 flex-wrap mt-2">
                                <template x-for="app in (dossierExpandedPinKws[p.pin_id] ? (p.serp_appearances || []) : (p.serp_appearances || []).slice(0, 5))" :key="app.keyword_id">
                                  <a :href="getKeywordHref(app.keyword_slug || app.keyword_name)"
                                     class="text-[10px] font-mono tabular-nums px-2 py-0.5 rounded-md border transition inline-flex items-center gap-1 bg-slate-50 hover:bg-slate-100 dark:bg-slate-950 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800 hover:underline"
                                     :title="'View keyword SERP: ' + app.keyword_name">
                                    <span x-text="app.rank_position ? '#' + app.rank_position : (app.last_known_rank ? 'Vault #' + app.last_known_rank : 'Displaced')" class="font-bold"></span>
                                    <template x-if="app.rank_delta != null && app.rank_delta !== 0">
                                      <span class="text-[9px] font-semibold" :class="app.rank_delta > 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400'" x-text="(app.rank_delta > 0 ? '+' : '-') + Math.abs(app.rank_delta)"></span>
                                    </template>
                                    <span class="truncate max-w-[150px]" x-text="app.keyword_name"></span>
                                  </a>
                                </template>
                                <template x-if="(p.serp_appearances || []).length > 5">
                                  <button type="button" @click="togglePinKeywordsExpand(p.pin_id)"
                                          class="text-[10px] font-mono tabular-nums font-bold px-2 py-0.5 rounded-md bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 transition cursor-pointer"
                                          x-text="dossierExpandedPinKws[p.pin_id] ? 'Show less' : '+' + ((p.serp_appearances || []).length - 5) + ' more'"></button>
                                </template>
                              </div>
                            </div>
                          </td>`,
                          domainHtml: `
                          <td class="py-3 px-3 font-mono tabular-nums text-xs">
                            <template x-if="p.creator_username">
                              <div class="flex flex-col gap-1 min-w-[120px]">
                                <div class="flex items-center gap-1 flex-wrap">
                                  <a :href="getCreatorNavHref(p.creator_username, p, 'pin')"
                                     :target="isCreatorExternalNav(p.creator_username, p, 'pin') ? '_blank' : null"
                                     :rel="isCreatorExternalNav(p.creator_username, p, 'pin') ? 'noopener noreferrer' : null"
                                     class="text-slate-800 dark:text-slate-200 hover:underline truncate max-w-[130px] block"
                                     :title="'Creator @' + p.creator_username"
                                     x-text="'@' + p.creator_username"></a>
                                  <template x-if="isCreatorPersonal(p.creator_username, p, 'pin')">
                                    <span class="px-1.5 py-0.2 rounded text-[9px] font-sans font-semibold bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700">Personal Account</span>
                                  </template>
                                </div>
                                <template x-if="!isCreatorPersonal(p.creator_username, p, 'pin')">
                                  <div class="flex items-center gap-1 flex-wrap">
                                    <button type="button"
                                            @click="openCreatorVisualFeed(p.creator_username, { domain: dossierDomain, pinId: p.pin_id })"
                                            :aria-label="'Quick Peek 50 pins for @' + p.creator_username"
                                            class="px-1.5 py-0.2 rounded text-[9.5px] font-sans font-semibold bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">Quick Peek 50</button>
                                    <template x-if="canTrackCreatorInline(p.creator_username, p, 'pin')">
                                      <button type="button"
                                              @click="handleTrackCreatorClick(p.creator_username, { domain: dossierDomain, pinId: p.pin_id })"
                                              :disabled="Boolean(trackCreatorBusy[cleanHandle(p.creator_username).toLowerCase()])"
                                              class="px-1.5 py-0.2 rounded text-[9.5px] font-sans font-semibold bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 hover:opacity-90 transition cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">+ Track Creator</button>
                                    </template>
                                  </div>
                                </template>
                              </div>
                            </template>
                            <template x-if="!p.creator_username">
                              <span class="text-slate-400">Unknown</span>
                            </template>
                          </td>`,
                          velocityHtml: `
                          <td class="py-3 px-3 text-right font-mono tabular-nums"
                              :title="'24h: ' + formatSignedDelta(p.delta_saves_24h) + ' | 5d: ' + formatSignedDelta(p.gains_5d) + ' | 7d: ' + formatSignedDelta(p.gains_7d) + ' | 10d: ' + formatSignedDelta(p.gains_10d) + ' | 15d: ' + formatSignedDelta(p.gains_15d)">
                            <div class="inline-flex items-center justify-end px-2 py-0.5 rounded-md text-xs font-bold"
                                 :class="(normalizeVelocityVal(p.velocity) != null && normalizeVelocityVal(p.velocity) > 0) ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400'"
                                 x-text="formatVelocity(normalizeVelocityVal(p.velocity))"></div>
                            <div class="text-[10px] text-slate-500 dark:text-slate-400 mt-0.5"
                                 x-text="'7d: ' + formatSignedDelta(p.gains_7d) + ' · 15d: ' + formatSignedDelta(p.gains_15d)"></div>
                          </td>`,
                          savesHtml: `
                          <td class="py-3 px-3 text-right font-mono tabular-nums text-xs">
                            <div class="font-bold text-slate-900 dark:text-slate-100" x-text="formatNumber(p.saves) + ' saves'"></div>
                            <div class="text-[10px] text-slate-500 dark:text-slate-400"
                                 x-text="(p.repins != null ? formatNumber(p.repins) : '—') + ' rep' + (p.delta_repins_24h != null && Number(p.delta_repins_24h) !== 0 ? ' (' + formatSignedDelta(p.delta_repins_24h) + ')' : '') + ' · ' + formatNumber(p.shares || 0) + ' sh'"></div>
                            <template x-if="(p.comments || 0) > 0 || (p.reactions || 0) > 0">
                              <div class="text-[9.5px] text-slate-400" x-text="formatNumber(p.comments || 0) + ' cm · ' + formatNumber(p.reactions || 0) + ' rx'"></div>
                            </template>
                            <template x-if="p.url_global_saves != null && Number(p.url_global_saves) > 0">
                              <div class="text-[9.5px] text-slate-600 dark:text-slate-300 font-semibold" x-text="formatNumber(p.url_global_saves) + ' URL global'"></div>
                            </template>
                          </td>`,
                          ageHtml: `
                          <td class="py-3 px-3 text-right font-mono tabular-nums text-xs">
                            <template x-if="getPinAgeBadgeFromDays(p.pin_age_days, p.created_at_pinterest)">
                              <div class="flex flex-col items-end gap-0.5">
                                <span class="px-1.5 py-0.5 rounded text-[10px] font-semibold font-mono tabular-nums inline-block"
                                      :class="getPinAgeBadgeFromDays(p.pin_age_days, p.created_at_pinterest).class"
                                      :title="getPinAgeBadgeFromDays(p.pin_age_days, p.created_at_pinterest).title"
                                      x-text="getPinAgeBadgeFromDays(p.pin_age_days, p.created_at_pinterest).label"></span>
                                <template x-if="p.created_at_pinterest">
                                  <span class="text-[9.5px] text-slate-400" x-text="String(p.created_at_pinterest).slice(0, 10)"></span>
                                </template>
                              </div>
                            </template>
                            <template x-if="!getPinAgeBadgeFromDays(p.pin_age_days, p.created_at_pinterest)">
                              <span class="text-slate-400">&mdash;</span>
                            </template>
                          </td>`
                        })}
                      </template>
                    </tbody>
                  </table>
                </div>

                <template x-if="filteredDossierPins().length === 0">
                  <div class="py-12 text-center text-slate-500 dark:text-slate-400 font-mono tabular-nums text-xs bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl">
                    <span>No pins matched your search or filters.</span>
                    <button type="button" @click="clearDossierFilters()" class="ml-2 text-slate-900 dark:text-slate-100 underline font-bold cursor-pointer">Reset filters</button>
                  </div>
                </template>

                <template x-if="totalDossierPinsPages() > 1">
                  <div class="flex items-center justify-between border-t border-slate-200 dark:border-slate-800 pt-3 px-1 text-xs font-mono tabular-nums">
                    <span class="text-slate-500 dark:text-slate-400">
                      Showing <span class="font-bold text-slate-800 dark:text-slate-200" x-text="((dossierPinsPage - 1) * dossierPinsPerPage) + 1"></span> - <span class="font-bold text-slate-800 dark:text-slate-200" x-text="Math.min(dossierPinsPage * dossierPinsPerPage, filteredDossierPins().length)"></span> of <span class="font-bold text-slate-800 dark:text-slate-200" x-text="filteredDossierPins().length"></span> pins
                    </span>
                    <div class="flex items-center gap-1.5">
                      <button type="button" @click="prevDossierPinsPage()" :disabled="dossierPinsPage <= 1"
                              class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 disabled:opacity-40 disabled:cursor-not-allowed hover:bg-slate-50 dark:hover:bg-slate-800 transition cursor-pointer">
                        Prev
                      </button>
                      <span class="px-2 py-1 text-slate-600 dark:text-slate-400">
                        Page <span class="font-bold text-slate-900 dark:text-slate-100" x-text="dossierPinsPage"></span> / <span x-text="totalDossierPinsPages()"></span>
                      </span>
                      <button type="button" @click="nextDossierPinsPage()" :disabled="dossierPinsPage >= totalDossierPinsPages()"
                              class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 disabled:opacity-40 disabled:cursor-not-allowed hover:bg-slate-50 dark:hover:bg-slate-800 transition cursor-pointer">
                        Next
                      </button>
                    </div>
                  </div>
                </template>
              </div>

              <!-- MODE 3: BY KEYWORD -->
              <div x-show="dossierHubMode === 'keywords'" class="space-y-3">
                <div class="overflow-x-auto bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-xs">
                  <div class="min-w-[1066px] text-left text-xs">
                    <div class="grid grid-cols-[40px_minmax(230px,1.2fr)_minmax(170px,1fr)_96px_118px_112px_90px_minmax(210px,1.1fr)] items-center bg-slate-50 dark:bg-slate-950/60 border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400 font-mono tabular-nums text-[10.5px] font-bold uppercase tracking-wider">
                      <div class="py-3 px-2.5 text-center" aria-label="Expand keyword slots"></div>
                      <div class="py-3 px-3">Keyword &amp; Strategy</div>
                      <div class="py-3 px-3">Positions (Active &amp; Vault)</div>
                      <div class="py-3 px-3 text-right">Slots</div>
                      <div class="py-3 px-3 text-right">Total Daily Velocity</div>
                      <div class="py-3 px-3 text-right">Saves</div>
                      <div class="py-3 px-3 text-right">Pin Age</div>
                      <div class="py-3 px-3">Top Driver</div>
                    </div>
                    <div class="divide-y divide-slate-100 dark:divide-slate-800/60">
                      <template x-for="kw in filteredDossierKeywords()" :key="kw.keyword_id">
                        <div>
                          <div>
                            <div class="grid grid-cols-[40px_minmax(230px,1.2fr)_minmax(170px,1fr)_96px_118px_112px_90px_minmax(210px,1.1fr)] items-center hover:bg-slate-50/80 dark:hover:bg-slate-800/40 transition">
                              <div class="py-2.5 px-2 text-center">
                                <button type="button" @click="toggleKeywordExpand(kw.keyword_id)" :aria-expanded="Boolean(dossierExpandedKeywords[kw.keyword_id])" :aria-label="'Toggle slots for ' + kw.keyword_name"
                                        class="w-7 h-7 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 inline-flex items-center justify-center transition cursor-pointer">
                                  <i data-lucide="chevron-down" class="w-3.5 h-3.5 transition-transform" :class="{ 'rotate-180': dossierExpandedKeywords[kw.keyword_id] }" aria-hidden="true"></i>
                                </button>
                              </div>

                              <div class="py-2.5 px-3 min-w-0">
                                <div class="flex items-center gap-2 flex-wrap">
                                  <button type="button" @click="toggleKeywordExpand(kw.keyword_id)" class="text-sm font-bold text-slate-900 dark:text-slate-100 hover:underline text-left cursor-pointer" x-text="kw.keyword_name"></button>
                                  <a :href="getKeywordHref(kw.keyword_slug || kw.keyword_name)" class="text-[10.5px] text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:underline font-mono tabular-nums inline-flex items-center gap-0.5">
                                    <span>SERP</span>
                                    <i data-lucide="arrow-up-right" class="w-3 h-3" aria-hidden="true"></i>
                                  </a>
                                </div>
                                <div class="flex items-center gap-1.5 flex-wrap mt-1">
                                  <template x-if="kw.strategy === 'URL_FLOODING'">
                                    <span class="inline-flex items-center gap-1 text-[10px] font-mono px-2 py-0.5 rounded-full font-semibold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700">URL Flooding</span>
                                  </template>
                                  <template x-if="kw.strategy === 'TOPIC_CLUSTER'">
                                    <span class="inline-flex items-center gap-1 text-[10px] font-mono px-2 py-0.5 rounded-full font-semibold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700" x-text="'Cluster (' + kw.unique_urls_count + ' Art)'"></span>
                                  </template>
                                  <template x-if="kw.strategy === 'HYBRID_FLOODING'">
                                    <span class="inline-flex items-center gap-1 text-[10px] font-mono px-2 py-0.5 rounded-full font-semibold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700">Hybrid</span>
                                  </template>
                                  <template x-if="kw.strategy === 'SINGLE_SLOT'">
                                    <span class="inline-flex items-center gap-1 text-[10px] font-mono px-2 py-0.5 rounded-full font-semibold bg-slate-50 dark:bg-slate-950 text-slate-600 dark:text-slate-400 border border-slate-200 dark:border-slate-800">Single Slot</span>
                                  </template>
                                  <template x-if="kw.is_decaying_monopoly">
                                    <span class="inline-flex items-center gap-1 text-[10px] font-mono px-1.5 py-0.5 rounded font-bold bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900">Vulnerable</span>
                                  </template>
                                </div>
                              </div>

                              <div class="py-2.5 px-3 flex items-center gap-1 flex-wrap font-mono tabular-nums">
                                <template x-for="(r, rIdx) in (kw.ranks || [])" :key="'act-' + rIdx">
                                  <span class="text-[10px] font-bold px-1.5 py-0.5 rounded border"
                                        :class="r <= 3 ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100' : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700'"
                                        x-text="'#' + r"></span>
                                </template>
                                <template x-for="(vr, vIdx) in ((kw.vault_ranks || []).slice(0, 4))" :key="'v-' + vIdx">
                                  <span class="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-slate-50 dark:bg-slate-950 text-slate-500 dark:text-slate-400 border border-slate-200 dark:border-slate-800" x-text="'V#' + vr"></span>
                                </template>
                                <template x-if="(kw.vault_ranks || []).length > 4">
                                  <button type="button" @click="toggleKeywordExpand(kw.keyword_id)" class="text-[10px] font-bold px-1.5 py-0.5 rounded bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 cursor-pointer" x-text="'+' + ((kw.vault_ranks || []).length - 4)"></button>
                                </template>
                                <template x-if="!(kw.ranks || []).length && !(kw.vault_ranks || []).length">
                                  <span class="text-[10px] text-slate-400">Displaced</span>
                                </template>
                              </div>

                              <div class="py-2.5 px-3 text-right font-mono tabular-nums">
                                <div class="font-bold text-slate-900 dark:text-slate-100" x-text="kw.active_slots + 'A (' + kw.serp_share_pct + '%)'"></div>
                                <div class="text-[10px] text-slate-500 dark:text-slate-400" x-text="(kw.displaced_slots || 0) + ' Vault'"></div>
                              </div>

                              <div class="py-2.5 px-3 text-right font-mono tabular-nums">
                                <div class="inline-flex items-center justify-end px-2 py-0.5 rounded-md text-xs font-bold"
                                     :class="(normalizeVelocityVal(kw.daily_velocity) != null && normalizeVelocityVal(kw.daily_velocity) > 0) ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400'"
                                     x-text="formatVelocity(normalizeVelocityVal(kw.daily_velocity))"></div>
                                <div class="text-[10px] text-slate-500 dark:text-slate-400 mt-0.5" x-text="'7d: ' + formatSignedDelta(kw.gains_7d)"></div>
                              </div>

                              <div class="py-2.5 px-3 text-right font-mono tabular-nums">
                                <div class="font-bold text-slate-900 dark:text-slate-100" x-text="formatNumber(kw.total_saves)"></div>
                                <template x-if="(kw.active_total_saves || 0) > 0 && kw.active_total_saves !== kw.total_saves">
                                  <div class="text-[10px] text-slate-500 dark:text-slate-400" x-text="formatNumber(kw.active_total_saves) + ' active'"></div>
                                </template>
                              </div>

                              <div class="py-2.5 px-3 text-right font-mono tabular-nums"
                                   :title="'Newest: ' + (kw.newest_pin_date ? kw.newest_pin_date.slice(0, 10) : '—') + ' | Oldest: ' + (kw.oldest_pin_date ? kw.oldest_pin_date.slice(0, 10) : '—')">
                                <span class="px-2 py-0.5 rounded-md text-[10.5px] font-semibold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700"
                                      x-text="formatAgeRange(kw.min_pin_age_days, kw.max_pin_age_days, kw.newest_pin_date, kw.oldest_pin_date)"></span>
                              </div>

                              <div class="py-2.5 px-3 min-w-0 font-mono tabular-nums text-[11px]">
                                <template x-if="kw.top_slot_attribution">
                                  <div class="flex flex-col min-w-0">
                                    <div class="flex items-center gap-1 min-w-0">
                                      <span class="font-bold shrink-0 text-slate-900 dark:text-slate-100"
                                            x-text="kw.top_slot_attribution.rank_position != null ? ('#' + kw.top_slot_attribution.rank_position) : (kw.top_slot_attribution.last_known_rank != null ? ('V#' + kw.top_slot_attribution.last_known_rank) : 'Vault')"></span>
                                      <button type="button" @click="filterToArticle((kw.top_slot_attribution.clean_slug && kw.top_slot_attribution.clean_slug !== '/') ? kw.top_slot_attribution.clean_slug : kw.top_slot_attribution.title)"
                                              class="text-slate-700 dark:text-slate-300 hover:text-slate-900 dark:hover:text-slate-100 hover:underline truncate text-left cursor-pointer"
                                              :title="'Jump to Article: ' + kw.top_slot_attribution.title"
                                              x-text="kw.top_slot_attribution.title"></button>
                                    </div>
                                    <div class="text-[10px] text-slate-500 dark:text-slate-400 font-semibold"
                                         x-text="formatNumber(kw.top_slot_attribution.saves) + ' saves (' + (kw.top_slot_share_pct ?? Math.round((kw.top_slot_attribution.saves / Math.max(1, kw.total_saves)) * 100)) + '%)'"></div>
                                  </div>
                                </template>
                              </div>
                            </div>

                            <!-- Expanded Keyword Slots Sub-Table -->
                            <template x-if="dossierExpandedKeywords[kw.keyword_id]">
                              <div class="bg-slate-50 dark:bg-slate-950/60 border-t border-slate-200 dark:border-slate-800 px-4 py-3">
                                <div class="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
                                  <table class="w-full text-left text-xs border-collapse font-mono tabular-nums">
                                    <thead class="bg-slate-50 dark:bg-slate-950 text-[10px] uppercase text-slate-500 border-b border-slate-200 dark:border-slate-800">
                                      <tr>
                                        <th class="py-2 px-3">Slot</th>
                                        <th class="py-2 px-3">Pin &amp; Article</th>
                                        <th class="py-2 px-3">Creator</th>
                                        <th class="py-2 px-3 text-right">Total Daily Velocity</th>
                                        <th class="py-2 px-3 text-right">Saves &amp; Repins</th>
                                        <th class="py-2 px-3 text-right">Pin Age</th>
                                      </tr>
                                    </thead>
                                    <tbody class="divide-y divide-slate-100 dark:divide-slate-800/60">
                                      <template x-for="slot in (kw.slots || [])" :key="kw.keyword_id + ':' + slot.pin_id">
                                        <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition">
                                          <td class="py-2 px-3 font-bold text-slate-900 dark:text-slate-100">
                                            <span x-text="slot.rank_position != null ? ('#' + slot.rank_position) : (slot.last_known_rank != null ? ('V#' + slot.last_known_rank) : 'Vault')"></span>
                                          </td>
                                          <td class="py-2 px-3 min-w-[220px]">
                                            <a :href="getPinInspectUrl(slot.pin_id)" class="font-sans font-semibold text-slate-900 dark:text-slate-100 hover:underline truncate max-w-sm block" x-text="slot.title || ('Pin #' + slot.pin_id)"></a>
                                            <template x-if="slot.clean_slug && slot.clean_slug !== '/'">
                                              <button type="button" @click="filterToArticle(slot.clean_slug)" class="text-[10px] text-slate-600 dark:text-slate-400 hover:underline truncate max-w-xs block cursor-pointer" x-text="slot.clean_slug"></button>
                                            </template>
                                            <template x-if="!slot.clean_slug || slot.clean_slug === '/'">
                                              <span class="text-[10px] text-slate-400 block">Root (/)</span>
                                            </template>
                                          </td>
                                          <td class="py-2 px-3 text-[11px] text-slate-700 dark:text-slate-300">
                                            <template x-if="slot.creator_username">
                                              <div class="flex flex-col gap-1 min-w-[120px]">
                                                <div class="flex items-center gap-1 flex-wrap">
                                                  <a :href="getCreatorNavHref(slot.creator_username, slot, 'pin')"
                                                     :target="isCreatorExternalNav(slot.creator_username, slot, 'pin') ? '_blank' : null"
                                                     :rel="isCreatorExternalNav(slot.creator_username, slot, 'pin') ? 'noopener noreferrer' : null"
                                                     class="hover:underline truncate max-w-[120px] block"
                                                     x-text="'@' + slot.creator_username"></a>
                                                  <template x-if="isCreatorPersonal(slot.creator_username, slot, 'pin')">
                                                    <span class="px-1.5 py-0.2 rounded text-[9px] font-sans font-semibold bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700">Personal Account</span>
                                                  </template>
                                                </div>
                                                <template x-if="!isCreatorPersonal(slot.creator_username, slot, 'pin')">
                                                  <div class="flex items-center gap-1 flex-wrap">
                                                    <button type="button"
                                                            @click="openCreatorVisualFeed(slot.creator_username, { domain: dossierDomain, pinId: slot.pin_id })"
                                                            :aria-label="'Quick Peek 50 pins for @' + slot.creator_username"
                                                            class="px-1.5 py-0.2 rounded text-[9.5px] font-sans font-semibold bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">Quick Peek 50</button>
                                                    <template x-if="canTrackCreatorInline(slot.creator_username, slot, 'pin')">
                                                      <button type="button"
                                                              @click="handleTrackCreatorClick(slot.creator_username, { domain: dossierDomain, pinId: slot.pin_id })"
                                                              :disabled="Boolean(trackCreatorBusy[cleanHandle(slot.creator_username).toLowerCase()])"
                                                              class="px-1.5 py-0.2 rounded text-[9.5px] font-sans font-semibold bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 hover:opacity-90 transition cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">+ Track Creator</button>
                                                    </template>
                                                  </div>
                                                </template>
                                              </div>
                                            </template>
                                            <template x-if="!slot.creator_username"><span>&mdash;</span></template>
                                          </td>
                                          <td class="py-2 px-3 text-right">
                                            <span class="font-bold" :class="(normalizeVelocityVal(slot.velocity) != null && normalizeVelocityVal(slot.velocity) > 0) ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400'" x-text="formatVelocity(normalizeVelocityVal(slot.velocity))"></span>
                                            <span class="text-[10px] text-slate-500 dark:text-slate-400 ml-1" x-text="'(7d ' + formatSignedDelta(slot.gains_7d) + ')'"></span>
                                          </td>
                                          <td class="py-2 px-3 text-right">
                                            <span class="font-bold text-slate-900 dark:text-slate-100" x-text="formatNumber(slot.saves)"></span>
                                            <span class="text-[10px] text-slate-500 dark:text-slate-400 ml-1" x-text="'/ ' + (slot.repins != null ? formatNumber(slot.repins) : '—') + 'r'"></span>
                                          </td>
                                          <td class="py-2 px-3 text-right">
                                            <template x-if="getPinAgeBadgeFromDays(slot.pin_age_days, slot.created_at_pinterest)">
                                              <span class="px-1.5 py-0.5 rounded text-[10px] font-semibold inline-block"
                                                    :class="getPinAgeBadgeFromDays(slot.pin_age_days, slot.created_at_pinterest).class"
                                                    :title="getPinAgeBadgeFromDays(slot.pin_age_days, slot.created_at_pinterest).title"
                                                    x-text="getPinAgeBadgeFromDays(slot.pin_age_days, slot.created_at_pinterest).label"></span>
                                            </template>
                                            <template x-if="!getPinAgeBadgeFromDays(slot.pin_age_days, slot.created_at_pinterest)"><span class="text-slate-400">&mdash;</span></template>
                                          </td>
                                        </tr>
                                      </template>
                                    </tbody>
                                  </table>
                                </div>
                              </div>
                            </template>
                          </div>
                        </div>
                      </template>
                    </div>
                  </div>
                </div>

                <template x-if="filteredDossierKeywords().length === 0">
                  <div class="py-12 text-center text-slate-500 dark:text-slate-400 font-mono tabular-nums text-xs bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl">
                    <span>No keywords matched your search or filters.</span>
                    <button type="button" @click="clearDossierFilters()" class="ml-2 text-slate-900 dark:text-slate-100 underline font-bold cursor-pointer">Reset filters</button>
                  </div>
                </template>
              </div>`;
}
