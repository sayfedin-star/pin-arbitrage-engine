/**
 * SERP Studio — Tab 2: Pinterest Trends (52-Week Seasonality, Demographics & Unified Popular Pins)
 */
const ICON_LINK = 'inline-flex items-center justify-center w-7 h-7 rounded-lg kw-ico focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400';

export function renderSerpStudioTrendsTab() {
  return `      <!-- TAB 2: PINTEREST TRENDS -->
      <div x-show="activeTab === 'trends'" class="p-4 sm:p-6 space-y-6">

        <div class="flex flex-col sm:flex-row sm:items-center justify-between pb-4 border-b kw-b gap-3">
          <div>
            <div class="flex items-center gap-2">
              <h3 class="text-base font-semibold kw-i">Interest Over Time (52-Week Curve)</h3>
              <span class="px-2 py-0.5 text-[10px] font-semibold uppercase rounded-full kw-p kw-n">trends.pinterest.com</span>
            </div>
            <p class="text-xs kw-m">Weekly relative search popularity indexed from 0 to 100 over the past 12 months</p>
          </div>
          <div class="flex items-center gap-2 text-xs kw-n">
            <div class="px-3 py-1 rounded-xl kw-p">Peak: <strong x-text="trendsData?.peak_value ?? '—'"></strong>/100</div>
            <div class="px-3 py-1 rounded-xl kw-p">Latest: <strong x-text="trendsData?.current_index ?? '—'"></strong>/100</div>
          </div>
        </div>

        <div class="p-5 rounded-2xl kw-w space-y-3 relative overflow-hidden">
          <div class="flex items-center justify-between text-xs kw-m kw-n px-1">
            <span>52 Weeks Ago</span><span>26 Weeks Ago</span><span class="kw-i font-semibold">Current Week</span>
          </div>
          <svg class="w-full h-48 overflow-visible kw-t" viewBox="0 0 800 180" preserveAspectRatio="none" role="img" aria-label="52-week search interest trend">
            <defs><linearGradient id="trendsSlateGrad" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#64748b" stop-opacity="0.32"/><stop offset="100%" stop-color="#64748b" stop-opacity="0.0"/></linearGradient></defs>
            <line x1="0" y1="36" x2="800" y2="36" stroke="#64748b" stroke-dasharray="4" stroke-width="0.8" opacity="0.3"/>
            <line x1="0" y1="72" x2="800" y2="72" stroke="#64748b" stroke-dasharray="4" stroke-width="0.8" opacity="0.3"/>
            <line x1="0" y1="108" x2="800" y2="108" stroke="#64748b" stroke-dasharray="4" stroke-width="0.8" opacity="0.3"/>
            <line x1="0" y1="144" x2="800" y2="144" stroke="#64748b" stroke-dasharray="4" stroke-width="0.8" opacity="0.3"/>
            <path :d="getTrendsAreaPath(trendsData?.counts_52_weeks || []).area" fill="url(#trendsSlateGrad)"/>
            <path :d="getTrendsAreaPath(trendsData?.counts_52_weeks || []).line" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        </div>

        <div class="space-y-3">
          <h4 class="text-xs font-semibold uppercase tracking-wider kw-m kw-n">Related Trends &amp; Comparison</h4>
          <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <template x-for="r in (trendsData?.related_trends || [])" :key="r.term">
              <div @click="loadKeywordBySlugOrText(r.term, true, true)" tabindex="0" role="button" @keydown.enter.prevent="loadKeywordBySlugOrText(r.term, true, true)" @keydown.space.prevent="loadKeywordBySlugOrText(r.term, true, true)"
                   class="p-3.5 rounded-xl kw-w hover:border-slate-400 dark:hover:border-slate-600 transition cursor-pointer flex items-center justify-between kw-rf">
                <div class="min-w-0 pr-2">
                  <p class="text-xs font-semibold kw-i capitalize truncate" x-text="decodeText(r.term)"></p>
                  <span class="text-[10px] kw-m kw-n">+ Track Query</span>
                </div>
                <svg class="w-20 h-5 overflow-visible shrink-0" viewBox="0 0 80 20" aria-hidden="true"><path :d="generateSparklinePath(r.counts, 80, 20)" fill="none" stroke="#64748b" stroke-width="2" stroke-linecap="round"/></svg>
              </div>
            </template>
          </div>
        </div>

        <div class="grid grid-cols-1 md:grid-cols-2 gap-4 pt-1">
          <div class="p-5 rounded-2xl kw-w space-y-3">
            <h4 class="text-xs font-semibold uppercase tracking-wider kw-m kw-n">Audience Age Distribution</h4>
            <div class="space-y-2">
              <template x-for="a in (trendsData?.demographics?.age || [])" :key="a.group">
                <div class="space-y-1">
                  <div class="flex items-center justify-between text-xs kw-n"><span class="kw-m" x-text="a.group"></span><span class="font-semibold kw-i" x-text="a.display_pct || (a.pct + '%')"></span></div>
                  <div class="w-full h-2 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden"><div class="h-full bg-slate-700 dark:bg-slate-300 rounded-full" :style="{ width: (a.pct > 0 ? Math.max(a.pct, 3) : 0) + '%' }"></div></div>
                </div>
              </template>
            </div>
          </div>

          <div class="p-5 rounded-2xl kw-w space-y-3">
            <h4 class="text-xs font-semibold uppercase tracking-wider kw-m kw-n">Audience Gender Distribution</h4>
            <template x-if="trendsData?.demographics?.gender">
              <div class="space-y-3 pt-1">
                <template x-for="g in [{k:'female', l:'Female', bar:'bg-slate-800 dark:bg-slate-200'}, {k:'male', l:'Male', bar:'bg-slate-600 dark:bg-slate-400'}, {k:'unspecified', l:'Unspecified / Custom', bar:'bg-slate-400 dark:bg-slate-600'}]" :key="g.k">
                  <div class="space-y-1">
                    <div class="flex items-center justify-between text-xs kw-n"><span class="kw-m" x-text="g.l"></span><span class="font-semibold kw-i" x-text="trendsData?.demographics?.gender?.[g.k + '_display'] || ((trendsData?.demographics?.gender?.[g.k + '_pct'] ?? 0) + '%')"></span></div>
                    <div class="w-full h-2 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden"><div class="h-full rounded-full" :class="g.bar" :style="{ width: (trendsData?.demographics?.gender?.[g.k + '_pct'] ?? 0) + '%' }"></div></div>
                  </div>
                </template>
              </div>
            </template>
            <template x-if="!trendsData?.demographics?.gender"><p class="text-xs kw-m py-4">No demographic breakdown available for this query yet.</p></template>
          </div>
        </div>

        <template x-if="trendsData?.ideas_pivots && trendsData.ideas_pivots.length > 0">
          <div class="space-y-2.5 pt-1">
            <h4 class="text-xs font-semibold uppercase tracking-wider kw-m kw-n">Guided Search Pivots</h4>
            <div class="flex flex-wrap gap-2">
              <template x-for="p in trendsData.ideas_pivots" :key="p.label">
                <button type="button" @click="loadKeywordBySlugOrText(p.full_name, true, true)" class="px-3 py-1.5 rounded-full text-xs font-medium kw-p hover:bg-slate-200 dark:hover:bg-slate-700 transition cursor-pointer inline-flex items-center gap-1 kw-rf"><span>+</span><span x-text="decodeText(p.label)"></span></button>
              </template>
            </div>
          </div>
        </template>

        <template x-if="trendsData?.related_interests && trendsData.related_interests.length > 0">
          <div class="space-y-2.5 pt-1">
            <h4 class="text-xs font-semibold uppercase tracking-wider kw-m kw-n">Related Interests</h4>
            <div class="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-5 gap-2.5">
              <template x-for="ri in trendsData.related_interests" :key="ri">
                <div @click="loadKeywordBySlugOrText(ri, true, true)" tabindex="0" role="button" @keydown.enter.prevent="loadKeywordBySlugOrText(ri, true, true)" @keydown.space.prevent="loadKeywordBySlugOrText(ri, true, true)" class="p-3 rounded-xl kw-w hover:border-slate-400 dark:hover:border-slate-600 transition cursor-pointer kw-rf">
                  <p class="text-xs font-semibold kw-i capitalize line-clamp-1" x-text="decodeText(ri)"></p>
                  <span class="text-[10px] kw-m kw-n mt-1 block">+ Track Interest</span>
                </div>
              </template>
            </div>
          </div>
        </template>

        <!-- Unified Popular Pins (Full 736x / Collage / Cards powered by effectivePopularPins) -->
        <div class="space-y-4 pt-4 border-t kw-b">
          <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div class="space-y-0.5">
              <div class="flex items-center gap-2">
                <h4 class="text-sm font-semibold kw-i">Popular Pins</h4>
                <span class="px-2 py-0.5 rounded-full text-[10px] kw-n font-semibold kw-p" x-text="effectivePopularPins.length + ' pins · 736x'"></span>
              </div>
              <p class="text-xs kw-m">High-definition popular pins surfaced by Pinterest Trends for this query</p>
            </div>

            <div class="flex items-center gap-2">
              <div class="inline-flex rounded-xl kw-w p-1 text-xs">
                <button type="button" @click="setPopularPinsView('full')" :class="popularPinsBtnClass('full')" class="px-2.5 py-1 rounded-lg transition inline-flex items-center gap-1 cursor-pointer kw-rf"><i data-lucide="layout-grid" class="w-3.5 h-3.5" aria-hidden="true"></i><span>Full (736x)</span></button>
                <button type="button" @click="setPopularPinsView('collage')" :class="popularPinsBtnClass('collage')" class="px-2.5 py-1 rounded-lg transition inline-flex items-center gap-1 cursor-pointer kw-rf"><i data-lucide="columns-3" class="w-3.5 h-3.5" aria-hidden="true"></i><span>Collage</span></button>
                <button type="button" @click="setPopularPinsView('grid')" :class="popularPinsBtnClass('grid')" class="px-2.5 py-1 rounded-lg transition inline-flex items-center gap-1 cursor-pointer kw-rf"><i data-lucide="bar-chart-2" class="w-3.5 h-3.5" aria-hidden="true"></i><span>Cards</span></button>
              </div>
              <button type="button" @click="fetchTrends(selectedKeyword?.keyword || activeKeywordQuery, true)" :disabled="isTrendsLoading" class="px-3 py-1.5 rounded-xl text-xs font-semibold kw-btn inline-flex items-center gap-1.5 disabled:opacity-50 kw-rf">
                <i data-lucide="refresh-cw" class="w-3.5 h-3.5" :class="isTrendsLoading ? 'animate-spin' : ''" aria-hidden="true"></i><span>Refresh</span>
              </button>
            </div>
          </div>

          <template x-if="effectivePopularPins.length === 0">
            <div class="py-10 text-center text-xs kw-m rounded-2xl kw-w"><p>No popular trend pins available yet. Click Refresh to fetch.</p></div>
          </template>

          <template x-if="popularPinsView === 'full' && effectivePopularPins.length > 0">
            <div class="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4">
              <template x-for="(p, idx) in effectivePopularPins" :key="p.key">
                <div @click="inspectPopularPin(p)" tabindex="0" role="button" @keydown.enter.prevent="inspectPopularPin(p)" @keydown.space.prevent="inspectPopularPin(p)"
                     class="group relative rounded-2xl kw-s hover:border-slate-400 dark:hover:border-slate-600 transition overflow-hidden flex flex-col justify-between cursor-pointer kw-rf">
                  <div class="relative w-full aspect-[2/3] bg-slate-100 dark:bg-slate-950 flex items-center justify-center overflow-hidden p-2">
                    <template x-if="p.hd_url"><img :src="p.hd_url" :alt="p.title" class="w-full h-full object-contain rounded-xl group-hover:scale-[1.02] transition duration-300" loading="lazy" referrerpolicy="no-referrer" onerror="window.handlePinImgError&&window.handlePinImgError(this)"></template>
                    <span class="absolute top-3 left-3 px-2 py-0.5 rounded-lg bg-slate-950/80 text-white kw-n font-semibold text-xs" x-text="'#' + (idx + 1)"></span>
                    <template x-if="p.saves != null"><span class="absolute top-3 right-3 px-2 py-0.5 rounded-lg bg-slate-950/80 text-white kw-n font-semibold text-[11px]" x-text="formatNumber(p.saves) + ' saves'"></span></template>
                  </div>
                  <div class="p-3 border-t kw-b flex items-center justify-between gap-2 text-xs">
                    <div class="min-w-0">
                      <p class="font-semibold kw-i truncate" x-text="p.title"></p>
                      <span class="text-[10px] kw-n kw-m truncate block" x-text="p.domain || p.creator || (p.pin_id ? ('ID: ' + p.pin_id) : 'Pinterest Trends')"></span>
                    </div>
                    <a :href="p.pinterest_url" target="_blank" rel="noopener noreferrer" @click.stop aria-label="Open pin on Pinterest" title="Open on Pinterest" class="${ICON_LINK} shrink-0"><i data-lucide="external-link" class="w-3.5 h-3.5" aria-hidden="true"></i></a>
                  </div>
                </div>
              </template>
            </div>
          </template>

          <template x-if="popularPinsView === 'collage' && effectivePopularPins.length > 0">
            <div class="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-1.5 rounded-2xl overflow-hidden border kw-b bg-slate-200 dark:bg-slate-800 p-1.5">
              <template x-for="(p, idx) in effectivePopularPins.slice(0, 9)" :key="p.key">
                <div @click="inspectPopularPin(p)" tabindex="0" role="button" @keydown.enter.prevent="inspectPopularPin(p)" @keydown.space.prevent="inspectPopularPin(p)"
                     class="group relative overflow-hidden rounded-xl bg-slate-100 dark:bg-slate-900 cursor-pointer kw-rf aspect-[2/3]" :class="idx === 0 ? 'kw-collage-lead' : ''">
                  <template x-if="p.hd_url"><img :src="p.hd_url" :alt="p.title" class="w-full h-full object-cover group-hover:scale-105 transition duration-300" loading="lazy" referrerpolicy="no-referrer" onerror="window.handlePinImgError&&window.handlePinImgError(this)"></template>
                  <div class="absolute inset-x-0 bottom-0 p-2 bg-gradient-to-t from-slate-950/75 via-transparent to-transparent text-white">
                    <p class="text-[11px] font-semibold line-clamp-1" x-text="p.title"></p>
                    <div class="flex items-center justify-between text-[10px] kw-n text-slate-200">
                      <span class="truncate" x-text="p.domain || p.creator || ('#' + (idx + 1))"></span>
                      <template x-if="p.saves != null"><span x-text="formatNumber(p.saves)"></span></template>
                    </div>
                  </div>
                </div>
              </template>
            </div>
          </template>

          <template x-if="popularPinsView === 'grid' && effectivePopularPins.length > 0">
            <div class="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-3">
              <template x-for="p in effectivePopularPins" :key="p.key">
                <div :data-pin-id="p.pin_id || p.key" tabindex="0" role="button" @click="inspectPopularPin(p)" @keydown.enter.prevent="inspectPopularPin(p)" @keydown.space.prevent="inspectPopularPin(p)"
                     class="group rounded-xl kw-w hover:border-slate-400 dark:hover:border-slate-600 overflow-hidden transition cursor-pointer flex flex-col justify-between kw-rf">
                  <div class="relative aspect-[2/3] bg-slate-200 dark:bg-slate-800 overflow-hidden">
                    <template x-if="p.image_url"><img :src="p.image_url" :alt="p.title" class="w-full h-full object-cover group-hover:scale-105 transition duration-300" loading="lazy" referrerpolicy="no-referrer" onerror="window.handlePinImgError&&window.handlePinImgError(this)"></template>
                    <template x-if="p.saves != null"><span class="absolute top-2 left-2 px-1.5 py-0.5 rounded bg-slate-950/80 text-white text-[10px] kw-n font-semibold" x-text="formatNumber(p.saves) + ' saves'"></span></template>
                  </div>
                  <div class="p-2.5 space-y-1">
                    <h5 class="text-xs font-semibold kw-i line-clamp-2 leading-tight" x-text="p.title"></h5>
                    <div class="flex items-center justify-between gap-1 text-[10px] kw-m kw-n">
                      <span class="truncate" x-text="p.creator || p.domain || 'Pinterest'"></span>
                      <a :href="p.pinterest_url" target="_blank" rel="noopener noreferrer" @click.stop aria-label="Open pin on Pinterest" class="${ICON_LINK} shrink-0"><i data-lucide="external-link" class="w-3 h-3" aria-hidden="true"></i></a>
                    </div>
                  </div>
                </div>
              </template>
            </div>
          </template>
        </div>

      </div>`;
}
