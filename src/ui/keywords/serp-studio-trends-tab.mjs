/**
 * SERP Studio — Tab 2: Pinterest Trends (52-Week Seasonality, Demographics & Popular Pins)
 */
export function renderSerpStudioTrendsTab() {
  return `      <!-- TAB 2: PINTEREST TRENDS (52-WEEK SEASONALITY & DEMOGRAPHICS) -->
      <div x-show="activeTab === 'trends'" class="p-6 space-y-6">

        <div class="flex flex-col sm:flex-row sm:items-center justify-between pb-4 border-b border-slate-200 dark:border-slate-800 gap-3">
          <div>
            <div class="flex items-center space-x-2">
              <h3 class="text-base font-semibold text-slate-900 dark:text-slate-100">Interest Over Time (52-Week Curve)</h3>
              <span class="px-2 py-0.5 text-[10px] font-semibold uppercase rounded-full bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700 font-mono tabular-nums">trends.pinterest.com</span>
            </div>
            <p class="text-xs text-slate-500 dark:text-slate-400">Weekly relative search popularity indexed from 0 to 100 over the past 12 months</p>
          </div>

          <div class="flex items-center space-x-2 text-xs font-mono tabular-nums">
            <div class="px-3 py-1 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700">
              Peak: <strong x-text="trendsData?.peak_value ?? '—'"></strong>/100
            </div>
            <div class="px-3 py-1 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700">
              Latest: <strong x-text="trendsData?.current_index ?? '—'"></strong>/100
            </div>
          </div>
        </div>

        <!-- 52-Week SVG Chart -->
        <div class="p-6 rounded-2xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 space-y-3 relative overflow-hidden">
          <div class="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums px-1">
            <span>52 Weeks Ago</span>
            <span>26 Weeks Ago</span>
            <span class="text-slate-900 dark:text-slate-100 font-semibold">Current Week</span>
          </div>

          <svg class="w-full h-48 overflow-visible text-slate-700 dark:text-slate-300" viewBox="0 0 800 180" preserveAspectRatio="none" role="img" aria-label="52-week search interest trend">
            <defs>
              <linearGradient id="trendsSlateGrad" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stop-color="#64748b" stop-opacity="0.32"/>
                <stop offset="100%" stop-color="#64748b" stop-opacity="0.0"/>
              </linearGradient>
            </defs>
            <line x1="0" y1="36" x2="800" y2="36" stroke="#64748b" stroke-dasharray="4" stroke-width="0.8" opacity="0.3"/>
            <line x1="0" y1="72" x2="800" y2="72" stroke="#64748b" stroke-dasharray="4" stroke-width="0.8" opacity="0.3"/>
            <line x1="0" y1="108" x2="800" y2="108" stroke="#64748b" stroke-dasharray="4" stroke-width="0.8" opacity="0.3"/>
            <line x1="0" y1="144" x2="800" y2="144" stroke="#64748b" stroke-dasharray="4" stroke-width="0.8" opacity="0.3"/>
            <path :d="getTrendsAreaPath(trendsData?.counts_52_weeks || []).area" fill="url(#trendsSlateGrad)"/>
            <path :d="getTrendsAreaPath(trendsData?.counts_52_weeks || []).line" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        </div>

        <!-- Related Trends Chips with Sparklines -->
        <div class="space-y-3">
          <h4 class="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 font-mono tabular-nums">Related Trends & Comparison</h4>
          <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <template x-for="r in (trendsData?.related_trends || [])" :key="r.term">
              <div @click="loadKeywordBySlugOrText(r.term, true, true)"
                   tabindex="0" role="button"
                   @keydown.enter.prevent="loadKeywordBySlugOrText(r.term, true, true)"
                   @keydown.space.prevent="loadKeywordBySlugOrText(r.term, true, true)"
                   class="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 hover:border-slate-400 dark:hover:border-slate-600 transition cursor-pointer flex items-center justify-between">
                <div class="min-w-0 pr-2">
                  <p class="text-xs font-semibold text-slate-900 dark:text-slate-100 capitalize truncate" x-text="decodeText(r.term)"></p>
                  <span class="text-[10px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">+ Track Query</span>
                </div>
                <svg class="w-20 h-5 overflow-visible shrink-0" viewBox="0 0 80 20" aria-hidden="true">
                  <path :d="generateSparklinePath(r.counts, 80, 20)" fill="none" stroke="#64748b" stroke-width="2" stroke-linecap="round"/>
                </svg>
              </div>
            </template>
          </div>
        </div>

        <!-- Demographics: Age & Gender Distribution -->
        <div class="grid grid-cols-1 md:grid-cols-2 gap-6 pt-2">
          <div class="p-5 rounded-2xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 space-y-3">
            <h4 class="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 font-mono tabular-nums">Audience Age Distribution</h4>
            <div class="space-y-2">
              <template x-for="a in (trendsData?.demographics?.age || [])" :key="a.group">
                <div class="space-y-1">
                  <div class="flex items-center justify-between text-xs font-mono tabular-nums">
                    <span class="text-slate-500 dark:text-slate-400" x-text="a.group"></span>
                    <span class="font-semibold text-slate-900 dark:text-slate-100" x-text="a.display_pct || (a.pct + '%')"></span>
                  </div>
                  <div class="w-full h-2 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                    <div class="h-full bg-slate-700 dark:bg-slate-300 rounded-full" :style="'width: ' + (a.pct > 0 ? Math.max(a.pct, 3) : 0) + '%'"></div>
                  </div>
                </div>
              </template>
            </div>
          </div>

          <div class="p-5 rounded-2xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 space-y-3">
            <h4 class="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 font-mono tabular-nums">Audience Gender Distribution</h4>
            <template x-if="trendsData?.demographics?.gender">
              <div class="space-y-4 pt-1">
                <div class="space-y-1">
                  <div class="flex items-center justify-between text-xs font-mono tabular-nums">
                    <span class="text-slate-500 dark:text-slate-400">Female</span>
                    <span class="font-semibold text-slate-900 dark:text-slate-100" x-text="trendsData?.demographics?.gender?.female_display || ((trendsData?.demographics?.gender?.female_pct ?? 0) + '%')"></span>
                  </div>
                  <div class="w-full h-2.5 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                    <div class="h-full bg-slate-800 dark:bg-slate-200 rounded-full" :style="'width: ' + (trendsData?.demographics?.gender?.female_pct ?? 0) + '%'"></div>
                  </div>
                </div>

                <div class="space-y-1">
                  <div class="flex items-center justify-between text-xs font-mono tabular-nums">
                    <span class="text-slate-500 dark:text-slate-400">Male</span>
                    <span class="font-semibold text-slate-700 dark:text-slate-300" x-text="trendsData?.demographics?.gender?.male_display || ((trendsData?.demographics?.gender?.male_pct ?? 0) + '%')"></span>
                  </div>
                  <div class="w-full h-2.5 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                    <div class="h-full bg-slate-600 dark:bg-slate-400 rounded-full" :style="'width: ' + ((trendsData?.demographics?.gender?.male_pct ?? 0) > 0 ? Math.max(trendsData.demographics.gender.male_pct, 3) : 0) + '%'"></div>
                  </div>
                </div>

                <div class="space-y-1">
                  <div class="flex items-center justify-between text-xs font-mono tabular-nums">
                    <span class="text-slate-500 dark:text-slate-400">Unspecified / Custom</span>
                    <span class="font-semibold text-slate-500 dark:text-slate-400" x-text="trendsData?.demographics?.gender?.unspecified_display || ((trendsData?.demographics?.gender?.unspecified_pct ?? 0) + '%')"></span>
                  </div>
                  <div class="w-full h-2.5 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                    <div class="h-full bg-slate-400 dark:bg-slate-600 rounded-full" :style="'width: ' + (trendsData?.demographics?.gender?.unspecified_pct ?? 0) + '%'"></div>
                  </div>
                </div>
              </div>
            </template>
            <template x-if="!trendsData?.demographics?.gender">
              <p class="text-xs text-slate-500 dark:text-slate-400 py-4">No demographic breakdown available for this query yet.</p>
            </template>
          </div>
        </div>

        <!-- Guided Search Pivots -->
        <template x-if="trendsData?.ideas_pivots && trendsData.ideas_pivots.length > 0">
          <div class="space-y-2.5 pt-2">
            <h4 class="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 font-mono tabular-nums">Guided Search Pivots</h4>
            <div class="flex flex-wrap gap-2">
              <template x-for="p in trendsData.ideas_pivots" :key="p.label">
                <button type="button" @click="loadKeywordBySlugOrText(p.full_name, true, true)"
                        class="px-3 py-1.5 rounded-full text-xs font-medium bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 transition cursor-pointer flex items-center space-x-1">
                  <span>+</span>
                  <span x-text="decodeText(p.label)"></span>
                </button>
              </template>
            </div>
          </div>
        </template>

        <!-- Taxonomy Related Interests -->
        <template x-if="trendsData?.related_interests && trendsData.related_interests.length > 0">
          <div class="space-y-2.5 pt-2">
            <h4 class="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 font-mono tabular-nums">Related Interests</h4>
            <div class="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-5 gap-2.5">
              <template x-for="ri in trendsData.related_interests" :key="ri">
                <div @click="loadKeywordBySlugOrText(ri, true, true)"
                     tabindex="0" role="button"
                     @keydown.enter.prevent="loadKeywordBySlugOrText(ri, true, true)"
                     @keydown.space.prevent="loadKeywordBySlugOrText(ri, true, true)"
                     class="p-3 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 hover:border-slate-400 dark:hover:border-slate-600 transition cursor-pointer">
                  <p class="text-xs font-semibold text-slate-900 dark:text-slate-100 capitalize line-clamp-1" x-text="decodeText(ri)"></p>
                  <span class="text-[10px] text-slate-500 dark:text-slate-400 font-mono tabular-nums mt-1 block">+ Track Interest</span>
                </div>
              </template>
            </div>
          </div>
        </template>

        <!-- Popular Pins -->
        <div class="space-y-4 pt-4 border-t border-slate-200 dark:border-slate-800">
          <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div class="space-y-0.5">
              <div class="flex items-center space-x-2">
                <h4 class="text-sm font-semibold text-slate-900 dark:text-slate-100">Popular Pins</h4>
                <span class="px-2 py-0.5 rounded-full text-[10px] font-mono tabular-nums font-semibold bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700">736x HD</span>
              </div>
              <p class="text-xs text-slate-500 dark:text-slate-400">High-definition popular pins surfaced by Pinterest Trends for this query</p>
            </div>

            <div class="flex items-center space-x-2">
              <div class="inline-flex rounded-xl bg-slate-100 dark:bg-slate-950 p-1 border border-slate-200 dark:border-slate-800 text-xs">
                <button type="button" @click="popularPinsView = 'full'; $nextTick(() => { if (window.lucide) window.lucide.createIcons(); })"
                        :class="popularPinsView === 'full' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'"
                        class="px-2.5 py-1 rounded-lg transition flex items-center space-x-1 cursor-pointer">
                  <i data-lucide="layout-grid" class="w-3.5 h-3.5"></i>
                  <span>Full (736x)</span>
                </button>
                <button type="button" @click="popularPinsView = 'collage'; $nextTick(() => { if (window.lucide) window.lucide.createIcons(); })"
                        :class="popularPinsView === 'collage' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'"
                        class="px-2.5 py-1 rounded-lg transition flex items-center space-x-1 cursor-pointer">
                  <i data-lucide="columns-3" class="w-3.5 h-3.5"></i>
                  <span>Collage</span>
                </button>
                <button type="button" @click="popularPinsView = 'grid'; $nextTick(() => { if (window.lucide) window.lucide.createIcons(); })"
                        :class="popularPinsView === 'grid' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'"
                        class="px-2.5 py-1 rounded-lg transition flex items-center space-x-1 cursor-pointer">
                  <i data-lucide="bar-chart-2" class="w-3.5 h-3.5"></i>
                  <span>Cards</span>
                </button>
              </div>

              <button type="button" @click="fetchTrends(selectedKeyword?.keyword || activeKeywordQuery, true)"
                      class="px-3 py-1.5 rounded-xl text-xs font-semibold bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 transition flex items-center space-x-1.5 cursor-pointer">
                <i data-lucide="refresh-cw" class="w-3 h-3" :class="isTrendsLoading ? 'animate-spin' : ''"></i>
                <span>Refresh</span>
              </button>
            </div>
          </div>

          <!-- VIEW 1: FULL PINS GALLERY -->
          <div x-show="popularPinsView === 'full'" class="space-y-4">
            <template x-if="trendsData?.collage_images && trendsData.collage_images.length > 0">
              <div class="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4">
                <template x-for="(imgUrl, idx) in (trendsData?.collage_images || []).filter(Boolean)" :key="idx">
                  <div class="group relative rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 hover:border-slate-400 dark:hover:border-slate-600 transition overflow-hidden flex flex-col justify-between">
                    <a :href="safeUrl((imgUrl || '').replace('/236x/', '/736x/').replace('/474x/', '/736x/'))" target="_blank" rel="noopener noreferrer"
                       class="relative block w-full aspect-[2/3] bg-slate-100 dark:bg-slate-950 flex items-center justify-center overflow-hidden p-2 cursor-pointer">
                      <img :src="safeUrl((imgUrl || '').replace('/236x/', '/736x/').replace('/474x/', '/736x/'))"
                           :alt="'Pin #' + (idx + 1)"
                           class="w-full h-full object-contain rounded-xl group-hover:scale-[1.02] transition duration-300"
                           loading="lazy" referrerpolicy="no-referrer"
                           @error="if ($el.src.includes('/736x/')) { $el.src = $el.src.replace('/736x/', '/474x/'); } else if ($el.src.includes('/474x/')) { $el.src = $el.src.replace('/474x/', '/236x/'); }">
                      <div class="absolute top-3 left-3 px-2 py-0.5 rounded-lg bg-slate-950/80 text-white font-mono tabular-nums font-semibold text-xs">
                        <span x-text="'#' + (idx + 1)"></span>
                      </div>
                      <div class="absolute inset-0 bg-slate-950/40 opacity-0 group-hover:opacity-100 transition flex items-center justify-center">
                        <span class="px-3 py-1.5 rounded-xl bg-white text-slate-900 text-xs font-semibold flex items-center space-x-1.5">
                          <i data-lucide="maximize-2" class="w-3.5 h-3.5"></i>
                          <span>Open 736x</span>
                        </span>
                      </div>
                    </a>
                    <div class="p-3 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between text-xs">
                      <span class="font-medium text-slate-800 dark:text-slate-200 truncate capitalize"
                            x-text="decodeText((trendsData?.term || selectedKeyword?.keyword || activeKeywordQuery || 'Popular') + ' #' + (idx + 1))"></span>
                      <a :href="'https://www.pinterest.com/search/pins/?q=' + encodeURIComponent(trendsData?.term || selectedKeyword?.keyword || activeKeywordQuery || '')" target="_blank" rel="noopener noreferrer"
                         class="px-2 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300 text-[11px] transition flex items-center space-x-1 shrink-0">
                        <i data-lucide="external-link" class="w-3 h-3"></i>
                        <span>Pinterest</span>
                      </a>
                    </div>
                  </div>
                </template>
              </div>
            </template>

            <template x-if="!trendsData?.collage_images || trendsData.collage_images.length === 0">
              <div class="py-10 text-center text-xs text-slate-500 dark:text-slate-400 rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950">
                <p>No popular trend images available yet. Click Refresh to fetch.</p>
              </div>
            </template>
          </div>

          <!-- VIEW 2: COLLAGE -->
          <div x-show="popularPinsView === 'collage'" class="space-y-3">
            <template x-if="trendsData?.collage_images && trendsData.collage_images.length >= 5">
              <a :href="safeUrl('https://www.pinterest.com/search/pins/?q=' + encodeURIComponent(trendsData?.term || selectedKeyword?.keyword || activeKeywordQuery || ''))" target="_blank" rel="noopener noreferrer"
                 class="group relative block h-[420px] sm:h-[460px] w-full rounded-2xl overflow-hidden border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 cursor-pointer">
                <div class="grid grid-cols-5 h-full w-full gap-[3px] bg-slate-200 dark:bg-slate-800">
                  <div class="relative h-full w-full overflow-hidden bg-slate-200 dark:bg-slate-800">
                    <img :src="safeUrl((trendsData.collage_images[0] || '').replace('/236x/', '/736x/').replace('/474x/', '/736x/'))" alt="" class="absolute inset-0 w-full h-full object-cover" loading="lazy" referrerpolicy="no-referrer">
                  </div>
                  <div class="h-full w-full flex flex-col gap-[3px]">
                    <div class="relative min-h-0 w-full overflow-hidden bg-slate-200 dark:bg-slate-800" style="flex: 4 1 0%;"><img :src="safeUrl((trendsData.collage_images[7] || trendsData.collage_images[1] || '').replace('/236x/', '/736x/').replace('/474x/', '/736x/'))" alt="" class="absolute inset-0 w-full h-full object-cover" loading="lazy" referrerpolicy="no-referrer"></div>
                    <div class="relative min-h-0 w-full overflow-hidden bg-slate-200 dark:bg-slate-800" style="flex: 6 1 0%;"><img :src="safeUrl((trendsData.collage_images[8] || trendsData.collage_images[2] || '').replace('/236x/', '/736x/').replace('/474x/', '/736x/'))" alt="" class="absolute inset-0 w-full h-full object-cover" loading="lazy" referrerpolicy="no-referrer"></div>
                  </div>
                  <div class="h-full w-full flex flex-col gap-[3px]">
                    <div class="relative min-h-0 w-full overflow-hidden bg-slate-200 dark:bg-slate-800" style="flex: 4 1 0%;"><img :src="safeUrl((trendsData.collage_images[5] || trendsData.collage_images[3] || '').replace('/236x/', '/736x/').replace('/474x/', '/736x/'))" alt="" class="absolute inset-0 w-full h-full object-cover" loading="lazy" referrerpolicy="no-referrer"></div>
                    <div class="relative min-h-0 w-full overflow-hidden bg-slate-200 dark:bg-slate-800" style="flex: 6 1 0%;"><img :src="safeUrl((trendsData.collage_images[6] || trendsData.collage_images[4] || '').replace('/236x/', '/736x/').replace('/474x/', '/736x/'))" alt="" class="absolute inset-0 w-full h-full object-cover" loading="lazy" referrerpolicy="no-referrer"></div>
                  </div>
                  <div class="h-full w-full flex flex-col gap-[3px]">
                    <div class="relative min-h-0 w-full overflow-hidden bg-slate-200 dark:bg-slate-800" style="flex: 6 1 0%;"><img :src="safeUrl((trendsData.collage_images[3] || trendsData.collage_images[1] || '').replace('/236x/', '/736x/').replace('/474x/', '/736x/'))" alt="" class="absolute inset-0 w-full h-full object-cover" loading="lazy" referrerpolicy="no-referrer"></div>
                    <div class="relative min-h-0 w-full overflow-hidden bg-slate-200 dark:bg-slate-800" style="flex: 4 1 0%;"><img :src="safeUrl((trendsData.collage_images[4] || trendsData.collage_images[2] || '').replace('/236x/', '/736x/').replace('/474x/', '/736x/'))" alt="" class="absolute inset-0 w-full h-full object-cover" loading="lazy" referrerpolicy="no-referrer"></div>
                  </div>
                  <div class="h-full w-full flex flex-col gap-[3px]">
                    <div class="relative min-h-0 w-full overflow-hidden bg-slate-200 dark:bg-slate-800" style="flex: 4 1 0%;"><img :src="safeUrl((trendsData.collage_images[1] || trendsData.collage_images[0] || '').replace('/236x/', '/736x/').replace('/474x/', '/736x/'))" alt="" class="absolute inset-0 w-full h-full object-cover" loading="lazy" referrerpolicy="no-referrer"></div>
                    <div class="relative min-h-0 w-full overflow-hidden bg-slate-200 dark:bg-slate-800" style="flex: 6 1 0%;"><img :src="safeUrl((trendsData.collage_images[2] || trendsData.collage_images[0] || '').replace('/236x/', '/736x/').replace('/474x/', '/736x/'))" alt="" class="absolute inset-0 w-full h-full object-cover" loading="lazy" referrerpolicy="no-referrer"></div>
                  </div>
                </div>
                <div class="absolute inset-0 bg-slate-950/40 opacity-0 group-hover:opacity-100 transition flex items-center justify-center pointer-events-none">
                  <span class="px-4 py-2 rounded-full bg-white dark:bg-slate-900 text-xs font-semibold text-slate-900 dark:text-slate-100 shadow-lg flex items-center space-x-1.5">
                    <i data-lucide="external-link" class="w-3.5 h-3.5"></i>
                    <span>Browse Related Pins on Pinterest</span>
                  </span>
                </div>
              </a>
            </template>
            <template x-if="!trendsData?.collage_images || trendsData.collage_images.length < 5">
              <div class="py-10 text-center text-xs text-slate-500 dark:text-slate-400 rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950">
                <p>Collage requires at least 5 trend images.</p>
              </div>
            </template>
          </div>

          <!-- VIEW 3: INTERACTIVE PIN CARDS -->
          <div x-show="popularPinsView === 'grid'" class="space-y-4">
            <template x-if="!trendsData?.popular_pins || trendsData.popular_pins.length === 0">
              <div class="py-10 text-center text-xs text-slate-500 dark:text-slate-400">
                No popular pins extracted yet for this trend.
              </div>
            </template>

            <div class="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-3.5">
              <template x-for="p in (trendsData?.popular_pins || [])" :key="p.pin_id || p.id">
                <div :data-pin-id="p.pin_id || p.id"
                     tabindex="0" role="button"
                     @click="openPinInspector({ pin_id: p.pin_id || p.id, title: p.title, image_url: p.image_url, domain: p.domain, save_count: p.save_count, repin_count: p.repin_count })"
                     @keydown.enter.prevent="openPinInspector({ pin_id: p.pin_id || p.id, title: p.title, image_url: p.image_url, domain: p.domain, save_count: p.save_count, repin_count: p.repin_count })"
                     @keydown.space.prevent="openPinInspector({ pin_id: p.pin_id || p.id, title: p.title, image_url: p.image_url, domain: p.domain, save_count: p.save_count, repin_count: p.repin_count })"
                     class="group rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 hover:border-slate-400 dark:hover:border-slate-600 overflow-hidden transition cursor-pointer flex flex-col justify-between">
                  <div class="relative aspect-[2/3] bg-slate-200 dark:bg-slate-800 overflow-hidden">
                    <template x-if="p.image_url">
                      <img :src="safeUrl(p.image_url)" alt="" class="w-full h-full object-cover group-hover:scale-105 transition duration-300" loading="lazy" referrerpolicy="no-referrer" onerror="if(window.handlePinImgError){window.handlePinImgError(this)}else{this.onerror=null}">
                    </template>
                    <div class="absolute inset-0 bg-gradient-to-t from-slate-950/75 via-transparent to-transparent opacity-0 group-hover:opacity-100 transition flex items-end p-2.5">
                      <span class="text-[10px] font-semibold text-white flex items-center space-x-1">
                        <i data-lucide="eye" class="w-3 h-3"></i>
                        <span>Inspect Dossier</span>
                      </span>
                    </div>
                  </div>
                  <div class="p-2.5 space-y-1">
                    <h5 class="text-xs font-semibold text-slate-900 dark:text-slate-100 line-clamp-2 leading-tight"
                        x-text="decodeText(p.title || 'Popular Pin')"></h5>
                    <div class="flex items-center justify-between text-[10px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                      <span class="truncate max-w-[80px]" x-text="decodeText(p.pinner?.full_name || p.domain || 'Pinterest')"></span>
                      <a :href="'https://www.pinterest.com/pin/' + (p.pin_id || p.id) + '/'" target="_blank" rel="noopener noreferrer" @click.stop aria-label="Open pin on Pinterest" class="text-slate-500 hover:text-slate-900 dark:hover:text-slate-100">
                        <i data-lucide="external-link" class="w-3 h-3"></i>
                      </a>
                    </div>
                  </div>
                </div>
              </template>
            </div>
          </div>
        </div>

      </div>`;
}
