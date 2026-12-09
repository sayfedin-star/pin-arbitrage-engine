/**
 * SERP Studio — Tab 3 Row 1 (52-Week Interest Over Time + Related Trends + Merged Audience Age & Gender)
 * & Row 4 (Official 9-Pin Popular Pins /736x/ — Collage Default + Full 736x Toggle, 0 /pin/:id Links)
 */
const ICON_LINK = 'inline-flex items-center justify-center w-7 h-7 rounded-lg kw-ico focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400';

export function renderIntelTrendsAndAudienceRow() {
  return `        <!-- ROW 1: 52-WEEK INTEREST OVER TIME + RELATED TRENDS (8 COLS) | MERGED AUDIENCE AGE & GENDER (4 COLS) -->
        <div class="grid grid-cols-1 lg:grid-cols-12 gap-4 items-stretch">

          <!-- Left 8-Col: 52-Week Curve + Related Trends Sparklines -->
          <section class="kw-bento-8 p-5 rounded-2xl kw-w space-y-4 flex flex-col justify-between" aria-label="52-Week Interest Over Time and Related Trends">
            <div class="space-y-3">
              <div class="flex flex-col sm:flex-row sm:items-center justify-between pb-3 border-b kw-b gap-2.5">
                <div>
                  <div class="flex items-center gap-2 flex-wrap">
                    <h3 class="text-sm font-bold kw-i tracking-tight">52-Week Interest Over Time</h3>
                    <span class="px-2 py-0.5 text-[10px] font-semibold uppercase rounded-full kw-p kw-n">trends.pinterest.com</span>
                  </div>
                  <p class="text-xs kw-m mt-0.5">Weekly relative search popularity indexed from 0 to 100 over the past 12 months.</p>
                </div>
                <div class="flex items-center gap-1.5 text-xs kw-n shrink-0">
                  <span class="px-2.5 py-1 rounded-xl kw-p">Peak: <strong x-text="trendsData?.peak_value ?? '—'"></strong>/100</span>
                  <span class="px-2.5 py-1 rounded-xl kw-p">Latest: <strong x-text="trendsData?.current_index ?? '—'"></strong>/100</span>
                  <button type="button" @click="fetchTrends(selectedKeyword?.keyword || activeKeywordQuery, true)" :disabled="isTrendsLoading" aria-label="Refresh Pinterest Trends" title="Refresh Trends" class="inline-flex items-center justify-center w-8 h-8 rounded-xl kw-btn disabled:opacity-50 kw-rf">
                    <i data-lucide="refresh-cw" class="w-3.5 h-3.5" :class="isTrendsLoading ? 'animate-spin' : ''" aria-hidden="true"></i>
                  </button>
                </div>
              </div>

              <div class="p-4 rounded-xl kw-s space-y-2 relative overflow-hidden">
                <div class="flex items-center justify-between text-[11px] kw-m kw-n px-1">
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
            </div>

            <div class="space-y-2 pt-1">
              <div class="flex items-center justify-between">
                <h4 class="text-[11px] font-semibold uppercase tracking-wider kw-m kw-n">Related Trends</h4>
                <span class="text-[10px] kw-m kw-n" x-text="(trendsData?.related_trends?.length || 0) + ' queries'"></span>
              </div>
              <template x-if="trendsData?.related_trends && trendsData.related_trends.length > 0">
                <div class="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-2.5">
                  <template x-for="r in (trendsData?.related_trends || []).slice(0, 8)" :key="r.term">
                    <div @click="loadKeywordBySlugOrText(r.term, true, true)" tabindex="0" role="button" @keydown.enter.prevent="loadKeywordBySlugOrText(r.term, true, true)" @keydown.space.prevent="loadKeywordBySlugOrText(r.term, true, true)"
                         class="p-3 rounded-xl kw-s hover:border-slate-400 dark:hover:border-slate-600 transition cursor-pointer flex items-center justify-between gap-2 kw-rf">
                      <div class="min-w-0">
                        <p class="text-xs font-semibold kw-i capitalize truncate" x-text="decodeText(r.term)"></p>
                        <span class="text-[10px] kw-m kw-n">+ Track Query</span>
                      </div>
                      <svg class="w-16 h-5 overflow-visible shrink-0" viewBox="0 0 80 20" aria-hidden="true"><path :d="generateSparklinePath(r.counts, 80, 20)" fill="none" stroke="#64748b" stroke-width="2" stroke-linecap="round"/></svg>
                    </div>
                  </template>
                </div>
              </template>
              <template x-if="!trendsData?.related_trends || trendsData.related_trends.length === 0">
                <p class="text-xs kw-m py-2">No related trend sparklines returned for this query yet.</p>
              </template>
            </div>
          </section>

          <!-- Right 4-Col: Single Merged Audience Age & Gender Card -->
          <section class="kw-bento-4 p-5 rounded-2xl kw-w space-y-4 flex flex-col justify-between" aria-label="Audience Age and Gender Distribution">
            <div class="space-y-3">
              <div class="flex items-center justify-between pb-3 border-b kw-b">
                <div>
                  <h3 class="text-xs font-bold uppercase tracking-wider kw-i kw-n">Audience Age &amp; Gender</h3>
                  <p class="text-[11px] kw-m mt-0.5">Pinterest Trends 12-month demographic split.</p>
                </div>
                <i data-lucide="users" class="w-4 h-4 kw-m shrink-0" aria-hidden="true"></i>
              </div>

              <div class="space-y-1.5">
                <span class="text-[10px] font-semibold uppercase tracking-wider kw-m kw-n block">Age Distribution</span>
                <template x-if="trendsData?.demographics?.age && trendsData.demographics.age.length > 0">
                  <div class="space-y-1.5">
                    <template x-for="a in (trendsData?.demographics?.age || [])" :key="a.group">
                      <div class="space-y-0.5">
                        <div class="flex items-center justify-between text-[11px] kw-n"><span class="kw-m" x-text="a.group"></span><span class="font-semibold kw-i" x-text="a.display_pct || (a.pct + '%')"></span></div>
                        <div class="w-full h-1.5 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden"><div class="h-full bg-slate-700 dark:bg-slate-300 rounded-full" :style="{ width: (a.pct > 0 ? Math.max(a.pct, 3) : 0) + '%' }"></div></div>
                      </div>
                    </template>
                  </div>
                </template>
                <template x-if="!trendsData?.demographics?.age || trendsData.demographics.age.length === 0">
                  <p class="text-xs kw-m py-2">No age breakdown available yet.</p>
                </template>
              </div>
            </div>

            <div class="pt-3 border-t kw-b space-y-2">
              <span class="text-[10px] font-semibold uppercase tracking-wider kw-m kw-n block">Gender Distribution</span>
              <template x-if="trendsData?.demographics?.gender">
                <div class="space-y-2">
                  <template x-for="g in [{k:'female', l:'Female', bar:'bg-slate-800 dark:bg-slate-200'}, {k:'male', l:'Male', bar:'bg-slate-600 dark:bg-slate-400'}, {k:'unspecified', l:'Unspecified / Custom', bar:'bg-slate-400 dark:bg-slate-600'}]" :key="g.k">
                    <div class="space-y-0.5">
                      <div class="flex items-center justify-between text-[11px] kw-n"><span class="kw-m" x-text="g.l"></span><span class="font-semibold kw-i" x-text="trendsData?.demographics?.gender?.[g.k + '_display'] || ((trendsData?.demographics?.gender?.[g.k + '_pct'] ?? 0) + '%')"></span></div>
                      <div class="w-full h-1.5 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden"><div class="h-full rounded-full" :class="g.bar" :style="{ width: (trendsData?.demographics?.gender?.[g.k + '_pct'] ?? 0) + '%' }"></div></div>
                    </div>
                  </template>
                </div>
              </template>
              <template x-if="!trendsData?.demographics?.gender">
                <p class="text-xs kw-m py-2">No gender breakdown available yet.</p>
              </template>
            </div>
          </section>

        </div>`;
}

export function renderIntelPopularPinsRow() {
  return `        <!-- ROW 4: OFFICIAL 9-PIN POPULAR PINS (/736x/, COLLAGE DEFAULT + FULL 736x TOGGLE, 0 /pin/:id LINKS) -->
        <section class="p-5 rounded-2xl kw-w space-y-4" aria-label="Official 9-Pin Popular Pins">
          <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b kw-b">
            <div class="space-y-0.5">
              <div class="flex items-center gap-2">
                <h3 class="text-sm font-bold kw-i tracking-tight">Popular Pins</h3>
                <span class="px-2 py-0.5 rounded-full text-[10px] kw-n font-semibold kw-p" x-text="effectivePopularPins.length + ' pins · 736x'"></span>
              </div>
              <p class="text-xs kw-m">Official Pinterest Trends visual collage sourced from /736x/ term imagery.</p>
            </div>

            <div class="flex items-center gap-2 shrink-0">
              <div class="inline-flex rounded-xl kw-s p-1 text-xs">
                <button type="button" @click="setPopularPinsView('collage')" :class="popularPinsBtnClass('collage')" class="px-2.5 py-1 rounded-lg transition inline-flex items-center gap-1 cursor-pointer kw-rf"><i data-lucide="columns-3" class="w-3.5 h-3.5" aria-hidden="true"></i><span>Collage</span></button>
                <button type="button" @click="setPopularPinsView('full')" :class="popularPinsBtnClass('full')" class="px-2.5 py-1 rounded-lg transition inline-flex items-center gap-1 cursor-pointer kw-rf"><i data-lucide="layout-grid" class="w-3.5 h-3.5" aria-hidden="true"></i><span>Full (736x)</span></button>
              </div>
              <button type="button" @click="fetchTrends(selectedKeyword?.keyword || activeKeywordQuery, true)" :disabled="isTrendsLoading" class="px-3 py-1.5 rounded-xl text-xs font-semibold kw-btn inline-flex items-center gap-1.5 disabled:opacity-50 kw-rf">
                <i data-lucide="refresh-cw" class="w-3.5 h-3.5" :class="isTrendsLoading ? 'animate-spin' : ''" aria-hidden="true"></i><span>Refresh</span>
              </button>
            </div>
          </div>

          <template x-if="effectivePopularPins.length === 0">
            <div class="py-10 text-center text-xs kw-m rounded-2xl kw-s"><p>No popular trend imagery available yet. Click Refresh to fetch.</p></div>
          </template>

          <template x-if="popularPinsView === 'collage' && effectivePopularPins.length > 0">
            <div class="grid grid-cols-3 sm:grid-cols-5 gap-1.5 rounded-2xl overflow-hidden border kw-b bg-slate-200 dark:bg-slate-800 p-1.5">
              <template x-for="(p, idx) in effectivePopularPins.slice(0, 9)" :key="p.key">
                <a :href="p.pinterest_url" target="_blank" rel="noopener noreferrer"
                   :aria-label="'Search Pinterest for ' + p.title"
                   class="group relative overflow-hidden rounded-xl bg-slate-100 dark:bg-slate-900 cursor-pointer kw-rf aspect-[2/3] block" :class="idx === 0 ? 'kw-collage-lead' : ''">
                  <template x-if="p.hd_url"><img :src="p.hd_url" :alt="p.title" class="w-full h-full object-cover group-hover:scale-105 transition duration-300" loading="lazy" referrerpolicy="no-referrer" onerror="window.handlePinImgError&&window.handlePinImgError(this)"></template>
                  <div class="absolute inset-x-0 bottom-0 p-2 bg-gradient-to-t from-slate-950/75 via-transparent to-transparent text-white flex items-center justify-between gap-1 text-[10px] kw-n">
                    <span class="font-semibold truncate" x-text="'#' + (idx + 1)"></span>
                    <i data-lucide="external-link" class="w-3 h-3 shrink-0 opacity-80" aria-hidden="true"></i>
                  </div>
                </a>
              </template>
            </div>
          </template>

          <template x-if="popularPinsView === 'full' && effectivePopularPins.length > 0">
            <div class="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4">
              <template x-for="(p, idx) in effectivePopularPins.slice(0, 9)" :key="p.key">
                <a :href="p.pinterest_url" target="_blank" rel="noopener noreferrer"
                   class="group relative rounded-2xl kw-s hover:border-slate-400 dark:hover:border-slate-600 transition overflow-hidden flex flex-col justify-between cursor-pointer kw-rf">
                  <div class="relative w-full aspect-[2/3] bg-slate-100 dark:bg-slate-950 flex items-center justify-center overflow-hidden p-2">
                    <template x-if="p.hd_url"><img :src="p.hd_url" :alt="p.title" class="w-full h-full object-contain rounded-xl group-hover:scale-[1.02] transition duration-300" loading="lazy" referrerpolicy="no-referrer" onerror="window.handlePinImgError&&window.handlePinImgError(this)"></template>
                    <span class="absolute top-3 left-3 px-2 py-0.5 rounded-lg bg-slate-950/80 text-white kw-n font-semibold text-xs" x-text="'#' + (idx + 1)"></span>
                  </div>
                  <div class="p-3 border-t kw-b flex items-center justify-between gap-2 text-xs">
                    <div class="min-w-0">
                      <p class="font-semibold kw-i truncate" x-text="p.title"></p>
                      <span class="text-[10px] kw-n kw-m truncate block">Pinterest Trends · 736x</span>
                    </div>
                    <span class="${ICON_LINK} shrink-0"><i data-lucide="external-link" class="w-3.5 h-3.5" aria-hidden="true"></i></span>
                  </div>
                </a>
              </template>
            </div>
          </template>
        </section>`;
}
