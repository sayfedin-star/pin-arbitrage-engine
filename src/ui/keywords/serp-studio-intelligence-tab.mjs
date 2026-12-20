/**
 * SERP Studio — Tab 3: Taxonomy & Trend Intelligence in Locked 4-Block Order:
 * 1. Taxonomy Studio
 * 2. Domain & Creator Dominance + Page-1 Benchmarks
 * 3. 52-Week Search Interest + Audience
 * 4. Popular Pins (backed by keyword_popular_pins_history with Tier-2 /pin/:id links)
 */
import { compactHtmlFragment } from '../shared-head.mjs';
import { renderTaxonomyStudioHtml } from '../shared/taxonomy-studio-view.mjs';
import { renderIcon } from '../shared/pae-icon.mjs';

const CARD = 'p-5 rounded-2xl kw-w space-y-4';
const DOM_ROW = 'p-2.5 rounded-xl kw-s flex items-center justify-between gap-3 text-xs';
const SCOPE_PILL = 'px-2.5 py-1 rounded-lg text-[11px] font-semibold transition cursor-pointer kw-rf';

function renderIntelTrendsAndAudienceRow() {
  return `        <!-- ROW 1: 52-WEEK INTEREST OVER TIME + RELATED TRENDS (8 COLS) | MERGED AUDIENCE AGE & GENDER (4 COLS) -->
        <div class="grid grid-cols-1 lg:grid-cols-12 gap-4 items-stretch">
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
                    ${renderIcon('refresh-cw', 'w-3.5 h-3.5', `:class="isTrendsLoading ? 'animate-spin' : ''"`)}
                  </button>
                </div>
              </div>
              <div class="p-4 rounded-xl kw-s space-y-2 relative overflow-hidden">
                <div class="flex items-center justify-between text-[11px] kw-m kw-n px-1"><span>52 Weeks Ago</span><span>26 Weeks Ago</span><span class="kw-i font-semibold">Current Week</span></div>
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
              <div class="flex items-center justify-between"><h4 class="text-[11px] font-semibold uppercase tracking-wider kw-m kw-n">Related Trends</h4><span class="text-[10px] kw-m kw-n" x-text="(trendsData?.related_trends?.length || 0) > 8 ? ('Showing 8 of ' + trendsData.related_trends.length + ' queries') : ((trendsData?.related_trends?.length || 0) + ' queries')"></span></div>
              <template x-if="trendsData?.related_trends && trendsData.related_trends.length > 0">
                <div class="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-2.5">
                  <template x-for="r in (trendsData?.related_trends || []).slice(0, 8)" :key="r.term">
                    <div @click="loadKeywordBySlugOrText(r.term, true, true)" tabindex="0" role="button" @keydown.enter.prevent="loadKeywordBySlugOrText(r.term, true, true)" @keydown.space.prevent="loadKeywordBySlugOrText(r.term, true, true)"
                         class="p-3 rounded-xl kw-s hover:border-slate-400 dark:hover:border-slate-600 transition cursor-pointer flex items-center justify-between gap-2 kw-rf">
                      <div class="min-w-0"><p class="text-xs font-semibold kw-i capitalize truncate" :title="decodeText(r.term)" x-text="decodeText(r.term)"></p><span class="text-[10px] kw-m kw-n">+ Track Query</span></div>
                      <svg class="w-16 h-5 overflow-visible shrink-0" viewBox="0 0 80 20" aria-hidden="true"><path :d="generateSparklinePath(r.counts, 80, 20)" fill="none" stroke="#64748b" stroke-width="2" stroke-linecap="round"/></svg>
                    </div>
                  </template>
                </div>
              </template>
              <template x-if="!trendsData?.related_trends || trendsData.related_trends.length === 0"><p class="text-xs kw-m py-2">No related trend sparklines returned for this query yet.</p></template>
            </div>
          </section>

          <section class="kw-bento-4 p-5 rounded-2xl kw-w space-y-4 flex flex-col justify-between" aria-label="Audience Age and Gender Distribution">
            <div class="space-y-3">
              <div class="flex items-center justify-between pb-3 border-b kw-b">
                <div><h3 class="text-xs font-bold uppercase tracking-wider kw-i kw-n">Audience Age &amp; Gender</h3><p class="text-[11px] kw-m mt-0.5">Pinterest Trends 12-month demographic split.</p></div>
                ${renderIcon('users', 'w-4 h-4 kw-m shrink-0')}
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
                <template x-if="!trendsData?.demographics?.age || trendsData.demographics.age.length === 0"><p class="text-xs kw-m py-2">No age breakdown available yet.</p></template>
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
              <template x-if="!trendsData?.demographics?.gender"><p class="text-xs kw-m py-2">No gender breakdown available yet.</p></template>
            </div>
          </section>
        </div>`;
}

function renderIntelPopularPinsRow() {
  return `        <!-- BLOCK 4: POPULAR PINS (keyword_popular_pins_history + Tier-2 image_signature /pin/:id links) -->
        <section class="p-5 rounded-2xl kw-w space-y-4" aria-label="Popular Pins">
          <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b kw-b">
            <div class="space-y-0.5">
              <div class="flex items-center gap-2"><h3 class="text-sm font-bold kw-i tracking-tight">Popular Pins</h3><span class="px-2 py-0.5 rounded-full text-[10px] kw-n font-semibold kw-p" x-text="effectivePopularPins.length + ' pins · 736x'"></span></div>
              <p class="text-xs kw-m">Official Pinterest Trends collage resolved against live Pin Intelligence dossiers.</p>
            </div>
            <div class="flex items-center gap-2 shrink-0">
              <div class="inline-flex rounded-xl kw-s p-1 text-xs">
                <button type="button" @click="setPopularPinsView('collage')" :class="popularPinsBtnClass('collage')" class="px-2.5 py-1 rounded-lg transition inline-flex items-center gap-1 cursor-pointer kw-rf">${renderIcon('columns-3', 'w-3.5 h-3.5')}<span>Collage</span></button>
                <button type="button" @click="setPopularPinsView('full')" :class="popularPinsBtnClass('full')" class="px-2.5 py-1 rounded-lg transition inline-flex items-center gap-1 cursor-pointer kw-rf">${renderIcon('layout-grid', 'w-3.5 h-3.5')}<span>Full (736x)</span></button>
              </div>
              <button type="button" @click="fetchTrends(selectedKeyword?.keyword || activeKeywordQuery, true)" :disabled="isTrendsLoading" class="px-3 py-1.5 rounded-xl text-xs font-semibold kw-btn inline-flex items-center gap-1.5 disabled:opacity-50 kw-rf">
                ${renderIcon('refresh-cw', 'w-3.5 h-3.5', `:class="isTrendsLoading ? 'animate-spin' : ''"`)}<span>Refresh</span>
              </button>
            </div>
          </div>
          <template x-if="effectivePopularPins.length === 0"><div class="py-10 text-center text-xs kw-m rounded-2xl kw-s"><p>No popular trend imagery available yet. Click Refresh to fetch.</p></div></template>
          <template x-if="popularPinsView === 'collage' && effectivePopularPins.length > 0">
            <div class="grid grid-cols-3 sm:grid-cols-5 gap-1.5 rounded-2xl overflow-hidden border kw-b bg-slate-200 dark:bg-slate-800 p-1.5">
              <template x-for="(p, idx) in effectivePopularPins.slice(0, 9)" :key="p.key">
                <div class="group relative overflow-hidden rounded-xl bg-slate-100 dark:bg-slate-900 aspect-[2/3] block" :class="idx === 0 ? 'kw-collage-lead' : ''">
                  <template x-if="p.hd_url"><img :src="p.hd_url" :alt="p.title" class="w-full h-full object-cover group-hover:scale-105 transition duration-300" loading="lazy" referrerpolicy="no-referrer" onerror="window.handlePinImgError&&window.handlePinImgError(this)"></template>
                  <span class="absolute top-2 left-2 px-1.5 py-0.5 rounded bg-slate-950/80 text-white kw-n font-semibold text-[10px]" x-text="'#' + (idx + 1)"></span>
                  <template x-if="p.times_seen"><span class="absolute top-2 right-2 px-1.5 py-0.5 rounded bg-slate-950/80 text-white kw-n font-semibold text-[10px]" x-text="p.times_seen + 'x'"></span></template>
                  <div class="absolute inset-x-0 bottom-0 p-2 bg-gradient-to-t from-slate-950/75 via-transparent to-transparent text-white flex items-center justify-between gap-1 text-[10px] kw-n">
                    <template x-if="p.pin_id && p.has_dossier === true">
                      <a :href="getPinDossierUrl(p)" :aria-label="'Open Pin ' + p.pin_id + ' dossier'" class="inline-flex items-center justify-between gap-1 w-full text-white hover:underline kw-rf"><span class="font-semibold truncate" x-text="'#' + p.pin_id"></span>${renderIcon('arrow-up-right', 'w-3 h-3 shrink-0 opacity-80')}</a>
                    </template>
                    <template x-if="!(p.pin_id && p.has_dossier === true)">
                      <a :href="p.pinterest_url" target="_blank" rel="noopener noreferrer" :aria-label="p.pin_id ? ('View Pin ' + p.pin_id + ' on Pinterest') : ('Visual search on Pinterest for ' + p.title)" class="inline-flex items-center justify-between gap-1 w-full text-white hover:underline kw-rf"><span class="font-semibold truncate" x-text="p.pin_id ? 'Pinterest &#8599;' : 'Visual &#8599;'">Visual &#8599;</span>${renderIcon('external-link', 'w-3 h-3 shrink-0 opacity-80')}</a>
                    </template>
                  </div>
                </div>
              </template>
            </div>
          </template>
          <template x-if="popularPinsView === 'full' && effectivePopularPins.length > 0">
            <div class="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4">
              <template x-for="(p, idx) in effectivePopularPins.slice(0, 9)" :key="p.key">
                <div class="group relative rounded-2xl kw-s hover:border-slate-400 dark:hover:border-slate-600 transition overflow-hidden flex flex-col justify-between">
                  <div class="relative w-full aspect-[2/3] bg-slate-100 dark:bg-slate-950 flex items-center justify-center overflow-hidden p-2">
                    <template x-if="p.hd_url"><img :src="p.hd_url" :alt="p.title" class="w-full h-full object-contain rounded-xl group-hover:scale-[1.02] transition duration-300" loading="lazy" referrerpolicy="no-referrer" onerror="window.handlePinImgError&&window.handlePinImgError(this)"></template>
                    <span class="absolute top-3 left-3 px-2 py-0.5 rounded-lg bg-slate-950/80 text-white kw-n font-semibold text-xs" x-text="'#' + (idx + 1)"></span>
                    <template x-if="p.times_seen"><span class="absolute top-3 right-3 px-2 py-0.5 rounded-lg bg-slate-950/80 text-white kw-n font-semibold text-xs" x-text="p.times_seen + 'x'"></span></template>
                  </div>
                  <div class="p-3 border-t kw-b flex items-center justify-between gap-2 text-xs">
                    <div class="min-w-0"><p class="font-semibold kw-i truncate" :title="p.title" x-text="p.title"></p><span class="text-[10px] kw-n kw-m truncate block" x-text="(p.pin_id && p.has_dossier === true) ? ('Dossier #' + p.pin_id) : (p.pin_id ? ('Pinterest #' + p.pin_id) : 'Pinterest Trends · 736x')"></span></div>
                    <template x-if="p.pin_id && p.has_dossier === true">
                      <a :href="getPinDossierUrl(p)" :aria-label="'Open Pin ' + p.pin_id + ' dossier'" class="inline-flex items-center gap-1 px-2 py-1 rounded-lg kw-ico text-[11px] kw-n font-semibold shrink-0 kw-rf"><span x-text="'#' + p.pin_id"></span>${renderIcon('arrow-up-right', 'w-3.5 h-3.5')}</a>
                    </template>
                    <template x-if="!(p.pin_id && p.has_dossier === true)">
                      <a :href="p.pinterest_url" target="_blank" rel="noopener noreferrer" :aria-label="p.pin_id ? ('View Pin ' + p.pin_id + ' on Pinterest') : ('Visual search on Pinterest for ' + p.title)" class="inline-flex items-center gap-1 px-2 py-1 rounded-lg kw-ico text-[11px] kw-n font-semibold shrink-0 kw-rf"><span x-text="p.pin_id ? 'Pinterest &#8599;' : 'Visual &#8599;'">Visual &#8599;</span></a>
                    </template>
                  </div>
                </div>
              </template>
            </div>
          </template>
        </section>`;
}

function renderIntelBenchmarksAndDominanceRow() {
  return `        <!-- BLOCK 2: DOMAIN & CREATOR DOMINANCE + PAGE-1 BENCHMARKS -->
        <div class="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">

          <section class="kw-bento-6 ${CARD}" aria-label="Page-1 Freshness and Saves Benchmarks">
            <div class="flex flex-wrap items-start justify-between gap-2.5 pb-3 border-b kw-b">
              <div><h3 class="text-xs font-bold uppercase tracking-wider kw-i kw-n">Page-1 Freshness &amp; Saves Benchmarks</h3><p class="text-[11px] kw-m mt-0.5" x-text="serpIntelV6.total + ' organic SERP pins analyzed'"></p></div>
              <div class="inline-flex items-center p-0.5 rounded-xl kw-s text-[11px] kw-n" role="group" aria-label="Freshness benchmark scope">
                <button type="button" @click="setIntelScope('top10')" :class="intelScope === 'top10' ? 'kw-pri' : 'kw-m'" class="${SCOPE_PILL}">Top 10</button>
                <button type="button" @click="setIntelScope('page1')" :class="intelScope === 'page1' ? 'kw-pri' : 'kw-m'" class="${SCOPE_PILL}">Page 1 (25)</button>
                <button type="button" @click="setIntelScope('active')" :class="intelScope === 'active' ? 'kw-pri' : 'kw-m'" class="${SCOPE_PILL}">All Active</button>
              </div>
            </div>
            <div class="flex flex-wrap items-center justify-between gap-2 kw-n">
              <div class="flex items-center gap-2">
                <div class="px-2.5 py-1 rounded-xl kw-s flex items-baseline gap-1.5"><span class="text-base font-bold text-rose-600 dark:text-rose-400" x-text="serpIntelV6.freshness.fresh30Pct + '%'">0%</span><span class="text-[10px] kw-m">&lt;=30d</span></div>
                <span class="px-2.5 py-1 rounded-xl kw-s text-[11px] font-semibold kw-i" x-text="selectedKeywordDetails?.intelligence?.opportunity?.badge || 'Awaiting Verdict'"></span>
              </div>
              <span class="text-[11px] kw-m" x-text="'Median Age: ' + (serpIntelV6.freshness.medianAgeDays != null ? formatAge(serpIntelV6.freshness.medianAgeDays, { months: true }) : '—')"></span>
            </div>
            <div class="space-y-2">
              <template x-for="b in serpIntelV6.freshness.buckets" :key="b.key">
                <div class="kw-age-row text-xs kw-n">
                  <span class="text-[11px] font-semibold" :class="b.isFresh30 ? 'text-rose-600 dark:text-rose-400' : 'kw-m'" x-text="b.label"></span>
                  <div class="h-2 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden"><div class="h-full rounded-full transition-all" :class="b.isFresh30 ? 'kw-bar-rose' : 'bg-slate-700 dark:bg-slate-400'" :style="{ width: b.pct + '%' }"></div></div>
                  <span class="text-right text-[11px] kw-t" x-text="b.count + ' (' + b.pct + '%)'"></span>
                </div>
              </template>
            </div>
            <div class="grid grid-cols-2 sm:grid-cols-3 gap-2 pt-2 border-t kw-b text-xs kw-n">
              <div class="p-2.5 rounded-xl kw-s"><span class="text-[10px] kw-m block">Page-1 Floor</span><span class="font-bold kw-i" x-text="serpIntelV6.benchmarks.p1Floor != null ? formatNumber(serpIntelV6.benchmarks.p1Floor) : '—'"></span></div>
              <div class="p-2.5 rounded-xl kw-s"><span class="text-[10px] kw-m block">Median Saves</span><span class="font-bold kw-i" x-text="serpIntelV6.benchmarks.medianSaves != null ? formatNumber(serpIntelV6.benchmarks.medianSaves) : '—'"></span></div>
              <div class="p-2.5 rounded-xl kw-s"><span class="text-[10px] kw-m block">P75 / P90 Saves</span><span class="font-semibold kw-t" x-text="(serpIntelV6.benchmarks.p75Saves != null ? formatNumber(serpIntelV6.benchmarks.p75Saves) : '—') + ' / ' + (serpIntelV6.benchmarks.p90Saves != null ? formatNumber(serpIntelV6.benchmarks.p90Saves) : '—')"></span></div>
              <div class="p-2.5 rounded-xl kw-s"><span class="text-[10px] kw-m block">Median Repins</span><span class="font-bold kw-i" x-text="serpIntelV6.benchmarks.medianRepins != null ? formatNumber(serpIntelV6.benchmarks.medianRepins) : '—'"></span></div>
              <div class="p-2.5 rounded-xl kw-s"><span class="text-[10px] kw-m block">Repin Ratio</span><span class="font-semibold kw-t" x-text="serpIntelV6.benchmarks.repinRatio || '—'"></span></div>
              <div class="p-2.5 rounded-xl kw-s"><span class="text-[10px] kw-m block">Avg Saves</span><span class="font-semibold kw-t" x-text="serpIntelV6.benchmarks.avgSaves != null ? formatNumber(serpIntelV6.benchmarks.avgSaves) : '—'"></span></div>
            </div>
            <div class="pt-3 border-t kw-b space-y-1.5 text-[11px] kw-n">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="flex flex-wrap items-center gap-x-2 gap-y-0.5 kw-m"><template x-for="f in serpIntelV6.formats.items" :key="f.key"><span x-text="f.label + ' ' + f.pct + '%'"></span></template></div>
                <span class="font-semibold kw-i shrink-0" x-text="'Outbound ' + serpIntelV6.formats.directOutboundPct + '% · Linkless ' + serpIntelV6.formats.linklessPct + '%'"></span>
              </div>
              <div class="h-1.5 w-full rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden flex"><div class="h-full bg-slate-900 dark:bg-slate-100" :style="{ width: serpIntelV6.formats.directOutboundPct + '%' }"></div><div class="h-full bg-slate-400 dark:bg-slate-600" :style="{ width: serpIntelV6.formats.linklessPct + '%' }"></div></div>
            </div>
          </section>

          <section class="kw-bento-6 ${CARD}" aria-label="Domain and Creator Dominance">
            <div class="flex flex-wrap items-center justify-between gap-2 pb-3 border-b kw-b">
              <div><h3 class="text-xs font-bold uppercase tracking-wider kw-i kw-n">Domain &amp; Creator Dominance</h3><p class="text-[11px] kw-m mt-0.5" x-text="serpIntelV6.dominance.uniqueDomains + ' domains (' + serpIntelV6.dominance.repeatedDomains + ' repeated) · ' + serpIntelV6.dominance.uniqueCreators + ' creators'"></p></div>
              <div class="inline-flex items-center p-0.5 rounded-xl kw-s text-[11px] kw-n">
                <button type="button" @click="intelDominanceView = 'domains'" :class="intelDominanceView === 'domains' ? 'kw-pri font-semibold' : 'kw-m'" class="${SCOPE_PILL}">Top Domains</button>
                <button type="button" @click="intelDominanceView = 'creators'" :class="intelDominanceView === 'creators' ? 'kw-pri font-semibold' : 'kw-m'" class="${SCOPE_PILL}">Top Creators</button>
              </div>
            </div>

            <template x-if="intelDominanceView === 'domains'">
              <div class="space-y-2 max-h-96 overflow-y-auto pr-1">
                <template x-for="dom in serpIntelV6.dominance.topDomains" :key="dom.domain">
                  <div class="${DOM_ROW}">
                    <div class="min-w-0 flex-1 space-y-1">
                      <div class="flex items-center justify-between gap-2 kw-n">
                        <template x-if="dom.hasDomainDossier"><a :href="window.PAE?.nav?.domainHref ? window.PAE.nav.domainHref(dom.domain, { folder_id: activeFolderId || '' }) : ('/domains/' + encodeURIComponent(dom.domain))" :title="dom.domain" class="font-semibold kw-i hover:underline truncate kw-rf rounded" x-text="dom.domain"></a></template>
                        <template x-if="!dom.hasDomainDossier"><span class="font-semibold kw-i truncate" :title="dom.domain" x-text="dom.domain"></span></template>
                        <span class="text-[11px] kw-m shrink-0" x-text="dom.pinCount + ' pins (' + dom.sharePct + '%) · Avg ' + (dom.avgSaves != null ? formatNumber(dom.avgSaves) : '—') + ' · #' + dom.bestRank"></span>
                      </div>
                      <div class="h-1.5 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden"><div class="h-full rounded-full bg-slate-800 dark:bg-slate-200" :style="{ width: Math.min(100, Math.round(dom.sharePct * 2)) + '%' }"></div></div>
                    </div>
                    <button type="button" @click="filterByDomain(dom.domain)" class="px-2.5 py-1 rounded-lg text-[11px] font-semibold kw-n shrink-0 kw-rf" :class="activeDomainFilter === dom.domain ? 'kw-pri' : 'kw-btn'" x-text="activeDomainFilter === dom.domain ? 'Filtered' : 'Filter Matrix'"></button>
                  </div>
                </template>
                <template x-if="serpIntelV6.dominance.topDomains.length === 0"><p class="py-6 text-center text-xs kw-m kw-n">No outbound domains detected in this scope.</p></template>
              </div>
            </template>

            <template x-if="intelDominanceView === 'creators'">
              <div class="space-y-2 max-h-96 overflow-y-auto pr-1">
                <template x-for="cr in serpIntelV6.dominance.topCreators" :key="cr.key">
                  <div class="${DOM_ROW}">
                    <div class="min-w-0 flex-1 space-y-1">
                      <div class="flex items-center justify-between gap-2 kw-n">
                        <span class="font-semibold kw-i truncate" :title="cr.handle || cr.displayName" x-text="cr.handle || cr.displayName"></span>
                        <span class="text-[11px] kw-m shrink-0" x-text="cr.pinCount + ' pins (' + cr.sharePct + '%) · Avg ' + (cr.avgSaves != null ? formatNumber(cr.avgSaves) : '—') + ' · #' + cr.bestRank"></span>
                      </div>
                      <div class="h-1.5 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden"><div class="h-full rounded-full bg-slate-800 dark:bg-slate-200" :style="{ width: Math.min(100, Math.round(cr.sharePct * 2)) + '%' }"></div></div>
                    </div>
                    <button type="button" @click="filterByCreator(cr.key)" class="px-2.5 py-1 rounded-lg text-[11px] font-semibold kw-n shrink-0 kw-rf" :class="activeCreatorFilter === cr.key ? 'kw-pri' : 'kw-btn'" x-text="activeCreatorFilter === cr.key ? 'Filtered' : 'Filter Matrix'"></button>
                  </div>
                </template>
                <template x-if="serpIntelV6.dominance.topCreators.length === 0"><p class="py-6 text-center text-xs kw-m kw-n">No creator handles detected in this scope.</p></template>
              </div>
            </template>
          </section>

        </div>`;
}

export function renderSerpStudioIntelligenceTab() {
  return compactHtmlFragment(`      <div x-show="activeTab === 'intelligence'" class="p-4 sm:p-6 space-y-5">

${renderTaxonomyStudioHtml({ context: 'keyword' })}

${renderIntelBenchmarksAndDominanceRow()}

${renderIntelTrendsAndAudienceRow()}

${renderIntelPopularPinsRow()}

      </div>`);
}
