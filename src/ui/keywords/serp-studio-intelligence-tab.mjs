/**
 * SERP Studio — Tab 3: Taxonomy & Trend Intelligence in Locked 5-Row Vertical Layout Order A (< 160 LOC)
 * Row 1: 52-Week Interest Over Time + Related Trends (8 cols) | Merged Audience Age & Gender (4 cols)
 * Row 2: Interactive Category Tree Frequency Counter (4 cols) | Unified Multi-Select Explorer (8 cols)
 * Row 3: Shared Master-Detail Visual Annotations & Intent Matrix (0 Colors, 24h Velocity default sort)
 * Row 4: Official 9-Pin Popular Pins (/736x/, Collage default + Full 736x toggle, 0 /pin/:id links)
 * Row 5: Page-1 Freshness & Saves Benchmarks (inline Top 10/Page 1/All Active + folded Format/Linkless footer) | Domain & Creator Dominance
 */
import { renderVisualAnnotationsMatrixHtml } from '../shared/visual-annotations-matrix-view.mjs';
import { renderIntelTrendsAndAudienceRow, renderIntelPopularPinsRow } from './serp-studio-intel-trends-row.mjs';
import { renderIntelTaxonomyExplorerRow } from './serp-studio-intel-explorer-row.mjs';

const CARD = 'p-5 rounded-2xl kw-w space-y-4';
const DOM_ROW = 'p-2.5 rounded-xl kw-s flex items-center justify-between gap-3 text-xs';
const SCOPE_PILL = 'px-2.5 py-1 rounded-lg text-[11px] font-semibold transition cursor-pointer kw-rf';

export function renderSerpStudioIntelligenceTab() {
  return `      <!-- TAB 3: TAXONOMY & TREND INTELLIGENCE (LOCKED 5-ROW ORDER A) -->
      <div x-show="activeTab === 'intelligence'" class="p-4 sm:p-6 space-y-5">

${renderIntelTrendsAndAudienceRow()}

${renderIntelTaxonomyExplorerRow()}

        <!-- ROW 3: SHARED MASTER-DETAIL VISUAL ANNOTATIONS & INTENT MATRIX -->
${renderVisualAnnotationsMatrixHtml({ id: 'keyword-taxonomy-visual-matrix' })}

${renderIntelPopularPinsRow()}

        <!-- ROW 5: PAGE-1 FRESHNESS & SAVES BENCHMARKS (WITH FOLDED FORMAT/LINKLESS FOOTER) | DOMAIN & CREATOR DOMINANCE -->
        <div class="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">

          <!-- Left 6-Col: Page-1 Freshness & Saves Benchmarks -->
          <section class="kw-bento-6 ${CARD}" aria-label="Page-1 Freshness and Saves Benchmarks">
            <div class="flex flex-wrap items-start justify-between gap-2.5 pb-3 border-b kw-b">
              <div>
                <h3 class="text-xs font-bold uppercase tracking-wider kw-i kw-n">Page-1 Freshness &amp; Saves Benchmarks</h3>
                <p class="text-[11px] kw-m mt-0.5" x-text="serpIntelV6.total + ' organic SERP pins analyzed'"></p>
              </div>
              <div class="inline-flex items-center p-0.5 rounded-xl kw-s text-[11px] kw-n" role="group" aria-label="Freshness benchmark scope">
                <button type="button" @click="setIntelScope('top10')" :class="intelScope === 'top10' ? 'kw-pri' : 'kw-m'" class="${SCOPE_PILL}">Top 10</button>
                <button type="button" @click="setIntelScope('page1')" :class="intelScope === 'page1' ? 'kw-pri' : 'kw-m'" class="${SCOPE_PILL}">Page 1 (25)</button>
                <button type="button" @click="setIntelScope('active')" :class="intelScope === 'active' ? 'kw-pri' : 'kw-m'" class="${SCOPE_PILL}">All Active</button>
              </div>
            </div>

            <div class="flex flex-wrap items-center justify-between gap-2 kw-n">
              <div class="flex items-center gap-2">
                <div class="px-2.5 py-1 rounded-xl kw-s flex items-baseline gap-1.5">
                  <span class="text-base font-bold text-rose-600 dark:text-rose-400" x-text="serpIntelV6.freshness.fresh30Pct + '%'">0%</span>
                  <span class="text-[10px] kw-m">&lt;=30d</span>
                </div>
                <span class="px-2.5 py-1 rounded-xl kw-s text-[11px] font-semibold kw-i" x-text="selectedKeywordDetails?.intelligence?.opportunity?.badge || 'Awaiting Verdict'"></span>
              </div>
              <span class="text-[11px] kw-m" x-text="'Median Age: ' + (serpIntelV6.freshness.medianAgeDays != null ? formatAge(serpIntelV6.freshness.medianAgeDays) : '—')"></span>
            </div>

            <div class="space-y-2">
              <template x-for="b in serpIntelV6.freshness.buckets" :key="b.key">
                <div class="kw-age-row text-xs kw-n">
                  <span class="text-[11px] font-semibold" :class="b.isFresh30 ? 'text-rose-600 dark:text-rose-400' : 'kw-m'" x-text="b.label"></span>
                  <div class="h-2 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                    <div class="h-full rounded-full transition-all" :class="b.isFresh30 ? 'kw-bar-rose' : 'bg-slate-700 dark:bg-slate-400'" :style="{ width: b.pct + '%' }"></div>
                  </div>
                  <span class="text-right text-[11px] kw-t" x-text="b.count + ' (' + b.pct + '%)'"></span>
                </div>
              </template>
            </div>

            <!-- Compact Saves & Repins Benchmarks Strip -->
            <div class="grid grid-cols-2 sm:grid-cols-3 gap-2 pt-2 border-t kw-b text-xs kw-n">
              <div class="p-2.5 rounded-xl kw-s"><span class="text-[10px] kw-m block">Page-1 Floor</span><span class="font-bold kw-i" x-text="serpIntelV6.benchmarks.p1Floor != null ? formatNumber(serpIntelV6.benchmarks.p1Floor) : '—'"></span></div>
              <div class="p-2.5 rounded-xl kw-s"><span class="text-[10px] kw-m block">Median Saves</span><span class="font-bold kw-i" x-text="serpIntelV6.benchmarks.medianSaves != null ? formatNumber(serpIntelV6.benchmarks.medianSaves) : '—'"></span></div>
              <div class="p-2.5 rounded-xl kw-s"><span class="text-[10px] kw-m block">P75 / P90 Saves</span><span class="font-semibold kw-t" x-text="(serpIntelV6.benchmarks.p75Saves != null ? formatNumber(serpIntelV6.benchmarks.p75Saves) : '—') + ' / ' + (serpIntelV6.benchmarks.p90Saves != null ? formatNumber(serpIntelV6.benchmarks.p90Saves) : '—')"></span></div>
              <div class="p-2.5 rounded-xl kw-s"><span class="text-[10px] kw-m block">Median Repins</span><span class="font-bold kw-i" x-text="serpIntelV6.benchmarks.medianRepins != null ? formatNumber(serpIntelV6.benchmarks.medianRepins) : '—'"></span></div>
              <div class="p-2.5 rounded-xl kw-s"><span class="text-[10px] kw-m block">Repin Ratio</span><span class="font-semibold kw-t" x-text="serpIntelV6.benchmarks.repinRatio || '—'"></span></div>
              <div class="p-2.5 rounded-xl kw-s"><span class="text-[10px] kw-m block">Avg Saves</span><span class="font-semibold kw-t" x-text="serpIntelV6.benchmarks.avgSaves != null ? formatNumber(serpIntelV6.benchmarks.avgSaves) : '—'"></span></div>
            </div>

            <!-- Folded 1-Line Format & Linkless Share Summary Bar -->
            <div class="pt-3 border-t kw-b space-y-1.5 text-[11px] kw-n">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="flex flex-wrap items-center gap-x-2 gap-y-0.5 kw-m">
                  <template x-for="f in serpIntelV6.formats.items" :key="f.key">
                    <span x-text="f.label + ' ' + f.pct + '%'"></span>
                  </template>
                </div>
                <span class="font-semibold kw-i shrink-0" x-text="'Outbound ' + serpIntelV6.formats.directOutboundPct + '% · Linkless ' + serpIntelV6.formats.linklessPct + '%'"></span>
              </div>
              <div class="h-1.5 w-full rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden flex">
                <div class="h-full bg-slate-900 dark:bg-slate-100" :style="{ width: serpIntelV6.formats.directOutboundPct + '%' }"></div>
                <div class="h-full bg-slate-400 dark:bg-slate-600" :style="{ width: serpIntelV6.formats.linklessPct + '%' }"></div>
              </div>
            </div>
          </section>

          <!-- Right 6-Col: Domain & Creator Dominance -->
          <section class="kw-bento-6 ${CARD}" aria-label="Domain and Creator Dominance">
            <div class="flex flex-wrap items-center justify-between gap-2 pb-3 border-b kw-b">
              <div>
                <h3 class="text-xs font-bold uppercase tracking-wider kw-i kw-n">Domain &amp; Creator Dominance</h3>
                <p class="text-[11px] kw-m mt-0.5" x-text="serpIntelV6.dominance.uniqueDomains + ' domains (' + serpIntelV6.dominance.repeatedDomains + ' repeated) · ' + serpIntelV6.dominance.uniqueCreators + ' creators'"></p>
              </div>
              <div class="inline-flex items-center p-0.5 rounded-xl kw-s text-[11px] kw-n">
                <button type="button" @click="intelDominanceView = 'domains'" :class="intelDominanceView === 'domains' ? 'kw-pri font-semibold' : 'kw-m'" class="${SCOPE_PILL}">Top Domains</button>
                <button type="button" @click="intelDominanceView = 'creators'" :class="intelDominanceView === 'creators' ? 'kw-pri font-semibold' : 'kw-m'" class="${SCOPE_PILL}">Top Creators</button>
              </div>
            </div>

            <template x-if="intelDominanceView === 'domains'">
              <div class="space-y-2">
                <template x-for="dom in serpIntelV6.dominance.topDomains" :key="dom.domain">
                  <div class="${DOM_ROW}">
                    <div class="min-w-0 flex-1 space-y-1">
                      <div class="flex items-center justify-between gap-2 kw-n">
                        <template x-if="dom.hasDomainDossier">
                          <a :href="'/domains/' + encodeURIComponent(dom.domain)" class="font-semibold kw-i hover:underline truncate kw-rf rounded" x-text="dom.domain"></a>
                        </template>
                        <template x-if="!dom.hasDomainDossier">
                          <span class="font-semibold kw-i truncate" x-text="dom.domain"></span>
                        </template>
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
              <div class="space-y-2">
                <template x-for="cr in serpIntelV6.dominance.topCreators" :key="cr.key">
                  <div class="${DOM_ROW}">
                    <div class="min-w-0 flex-1 space-y-1">
                      <div class="flex items-center justify-between gap-2 kw-n">
                        <span class="font-semibold kw-i truncate" x-text="cr.handle || cr.displayName"></span>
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

        </div>

      </div>`;
}
