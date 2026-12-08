/**
 * SERP Studio — Tab 3: V6 Calm Slate Asymmetric 12-Column SERP Intelligence Bento (< 220 LOC)
 */
import { renderSerpStudioSignalsBento } from './serp-studio-signals-bento.mjs';

const CARD = 'p-5 rounded-2xl kw-w space-y-4';
const SEG_BTN = 'px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer inline-flex items-center gap-1.5 kw-rf';
const DOM_ROW = 'p-2.5 rounded-xl kw-s flex items-center justify-between gap-3 text-xs';

export function renderSerpStudioIntelligenceTab() {
  return `      <!-- TAB 3: SERP INTELLIGENCE V6 ASYMMETRIC 12-COL BENTO -->
      <div x-show="activeTab === 'intelligence'" class="p-4 sm:p-6 space-y-5">

        <!-- Scope Segment Bar (Active SERP default | Full Catalog) -->
        <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-4 rounded-2xl kw-w">
          <div class="flex items-center gap-3">
            <div class="w-8 h-8 rounded-xl kw-p flex items-center justify-center shrink-0">
              <i data-lucide="layers" class="w-4 h-4" aria-hidden="true"></i>
            </div>
            <div>
              <div class="flex items-center gap-2">
                <span class="text-xs font-bold uppercase tracking-wider kw-i">SERP Intelligence Scope</span>
                <span class="px-2 py-0.5 rounded-full text-[10px] kw-n font-semibold kw-p" x-text="serpIntelV6.total + ' pins analyzed'"></span>
              </div>
              <p class="text-[11px] kw-m">Page-1 freshness, save/repin floors, format share, dominance, and semantic visual pairs.</p>
            </div>
          </div>

          <div class="inline-flex items-center p-1 rounded-xl kw-s gap-1 self-start sm:self-auto shrink-0">
            <button type="button" @click="setIntelScope('active')" class="${SEG_BTN}" :class="intelScope === 'active' ? 'kw-pri' : 'kw-m'">
              <span>Active SERP</span>
              <span class="px-1.5 py-0.2 rounded-full text-[10px] kw-n" :class="intelScope === 'active' ? 'bg-white/20 text-white dark:bg-slate-900/15 dark:text-slate-900' : 'kw-p'" x-text="selectedKeywordDetails?.current_pins?.length || 0"></span>
            </button>
            <button type="button" @click="setIntelScope('all')" class="${SEG_BTN}" :class="intelScope === 'all' ? 'kw-pri' : 'kw-m'">
              <span>Full Catalog</span>
              <span class="px-1.5 py-0.2 rounded-full text-[10px] kw-n" :class="intelScope === 'all' ? 'bg-white/20 text-white dark:bg-slate-900/15 dark:text-slate-900' : 'kw-p'" x-text="totalCatalogCount > allCombinedPins.length ? (allCombinedPins.length + '/' + totalCatalogCount) : totalCatalogCount"></span>
            </button>
          </div>
        </div>

        <!-- ASYMMETRIC 12-COLUMN BENTO GRID -->
        <div class="grid grid-cols-1 lg:grid-cols-12 gap-4">

          <!-- MODULE 1: PAGE-1 FRESHNESS & PIN AGE PENETRATION (8/12 cols) -->
          <div class="kw-bento-8 ${CARD}">
            <div class="flex flex-wrap items-start justify-between gap-3 pb-3 border-b kw-b">
              <div>
                <h3 class="text-xs font-bold uppercase tracking-wider kw-i kw-n">Page-1 Freshness &amp; Pin Age Penetration</h3>
                <p class="text-[11px] kw-m mt-0.5">Live pin age distribution from original creation date across ranked pins.</p>
              </div>
              <div class="flex flex-wrap items-center gap-2 kw-n">
                <div class="px-2.5 py-1 rounded-xl kw-s flex items-baseline gap-1.5">
                  <span class="text-base font-bold text-rose-600 dark:text-rose-400" x-text="serpIntelV6.freshness.fresh30Pct + '%'">0%</span>
                  <span class="text-[10px] kw-m">&lt;=30d</span>
                </div>
                <span class="px-2.5 py-1 rounded-xl kw-s text-[11px] font-semibold kw-i" x-text="selectedKeywordDetails?.intelligence?.opportunity?.badge || 'Awaiting Verdict'"></span>
              </div>
            </div>

            <div class="space-y-2.5">
              <template x-for="b in serpIntelV6.freshness.buckets" :key="b.key">
                <div class="kw-age-row text-xs kw-n">
                  <span class="text-[11px] font-semibold" :class="b.isFresh30 ? 'text-rose-600 dark:text-rose-400' : 'kw-m'" x-text="b.label"></span>
                  <div class="h-2.5 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                    <div class="h-full rounded-full transition-all" :class="b.isFresh30 ? 'kw-bar-rose' : 'bg-slate-700 dark:bg-slate-400'" :style="{ width: b.pct + '%' }"></div>
                  </div>
                  <span class="text-right text-[11px] kw-t" x-text="b.count + ' (' + b.pct + '%)'"></span>
                </div>
              </template>
            </div>

            <div class="pt-3 border-t kw-b flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-[11px]">
              <p class="kw-m" x-text="selectedKeywordDetails?.intelligence?.opportunity?.summary || 'Opportunity criteria update after SERP crawl hydration.'"></p>
              <span class="kw-n kw-m shrink-0" x-text="'Median Age: ' + (serpIntelV6.freshness.medianAgeDays != null ? formatAge(serpIntelV6.freshness.medianAgeDays) : '—')"></span>
            </div>
          </div>

          <!-- MODULE 2: SAVES & REPINS BENCHMARKS (4/12 cols) -->
          <div class="kw-bento-4 ${CARD} flex flex-col justify-between">
            <div class="space-y-3">
              <div class="flex items-center justify-between pb-3 border-b kw-b">
                <h3 class="text-xs font-bold uppercase tracking-wider kw-i kw-n">Saves &amp; Repins Benchmarks</h3>
                <i data-lucide="bookmark" class="w-4 h-4 kw-m" aria-hidden="true"></i>
              </div>
              <div class="space-y-2 text-xs kw-n">
                <div class="flex items-center justify-between"><span class="kw-m">Page-1 Floor</span><span class="font-bold kw-i" x-text="serpIntelV6.benchmarks.p1Floor != null ? formatNumber(serpIntelV6.benchmarks.p1Floor) : '—'"></span></div>
                <div class="flex items-center justify-between"><span class="kw-m">Median Saves</span><span class="font-bold kw-i" x-text="serpIntelV6.benchmarks.medianSaves != null ? formatNumber(serpIntelV6.benchmarks.medianSaves) : '—'"></span></div>
                <div class="flex items-center justify-between"><span class="kw-m">P75 Saves</span><span class="font-semibold kw-t" x-text="serpIntelV6.benchmarks.p75Saves != null ? formatNumber(serpIntelV6.benchmarks.p75Saves) : '—'"></span></div>
                <div class="flex items-center justify-between"><span class="kw-m">P90 Saves</span><span class="font-semibold kw-t" x-text="serpIntelV6.benchmarks.p90Saves != null ? formatNumber(serpIntelV6.benchmarks.p90Saves) : '—'"></span></div>
              </div>
            </div>
            <div class="pt-3 border-t kw-b space-y-1.5 text-xs kw-n">
              <div class="flex items-center justify-between"><span class="kw-m">Median Repins</span><span class="font-bold kw-i" x-text="serpIntelV6.benchmarks.medianRepins != null ? formatNumber(serpIntelV6.benchmarks.medianRepins) : '—'"></span></div>
              <div class="flex items-center justify-between"><span class="kw-m">Repin Ratio</span><span class="font-semibold kw-t" x-text="serpIntelV6.benchmarks.repinRatio || '—'"></span></div>
            </div>
          </div>

          <!-- MODULE 3: FORMAT & LINKLESS SHARE (lg:col-span-5) -->
          <div class="lg:col-span-5 ${CARD} flex flex-col justify-between">
            <div class="space-y-3">
              <div class="flex items-center justify-between pb-3 border-b kw-b">
                <h3 class="text-xs font-bold uppercase tracking-wider kw-i kw-n">Format &amp; Linkless Share</h3>
                <i data-lucide="image" class="w-4 h-4 kw-m" aria-hidden="true"></i>
              </div>
              <div class="space-y-2">
                <template x-for="f in serpIntelV6.formats.items" :key="f.key">
                  <div class="space-y-1 text-xs kw-n">
                    <div class="flex items-center justify-between"><span class="kw-m" x-text="f.label"></span><span class="font-semibold kw-i" x-text="f.count + ' (' + f.pct + '%)'"></span></div>
                    <div class="h-1.5 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden"><div class="h-full rounded-full bg-slate-800 dark:bg-slate-200" :style="{ width: f.pct + '%' }"></div></div>
                  </div>
                </template>
              </div>
            </div>
            <div class="pt-3 border-t kw-b space-y-2 text-xs kw-n">
              <div class="flex items-center justify-between text-[11px]">
                <span class="font-semibold kw-i" x-text="'Direct Outbound ' + serpIntelV6.formats.directOutboundPct + '%'"></span>
                <span class="kw-m" x-text="'Linkless ' + serpIntelV6.formats.linklessPct + '%'"></span>
              </div>
              <div class="h-2.5 w-full rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden flex">
                <div class="h-full bg-slate-900 dark:bg-slate-100" :style="{ width: serpIntelV6.formats.directOutboundPct + '%' }"></div>
                <div class="h-full bg-slate-400 dark:bg-slate-600" :style="{ width: serpIntelV6.formats.linklessPct + '%' }"></div>
              </div>
            </div>
          </div>

          <!-- MODULE 4: DOMAIN & TOP CREATOR DOMINANCE (lg:col-span-7) -->
          <div class="lg:col-span-7 ${CARD}">
            <div class="flex flex-wrap items-center justify-between gap-2 pb-3 border-b kw-b">
              <div>
                <h3 class="text-xs font-bold uppercase tracking-wider kw-i kw-n">Domain &amp; Creator Dominance</h3>
                <p class="text-[11px] kw-m mt-0.5" x-text="serpIntelV6.dominance.uniqueDomains + ' domains (' + serpIntelV6.dominance.repeatedDomains + ' repeated) · ' + serpIntelV6.dominance.uniqueCreators + ' creators'"></p>
              </div>
              <div class="inline-flex items-center p-0.5 rounded-xl kw-s text-[11px] kw-n">
                <button type="button" @click="intelDominanceView = 'domains'" :class="intelDominanceView === 'domains' ? 'kw-pri font-semibold' : 'kw-m'" class="px-2.5 py-1 rounded-lg transition cursor-pointer kw-rf">Top Domains</button>
                <button type="button" @click="intelDominanceView = 'creators'" :class="intelDominanceView === 'creators' ? 'kw-pri font-semibold' : 'kw-m'" class="px-2.5 py-1 rounded-lg transition cursor-pointer kw-rf">Top Creators</button>
              </div>
            </div>

            <template x-if="intelDominanceView === 'domains'">
              <div class="space-y-2">
                <template x-for="dom in serpIntelV6.dominance.topDomains" :key="dom.domain">
                  <div class="${DOM_ROW}">
                    <div class="min-w-0 flex-1 space-y-1">
                      <div class="flex items-center justify-between gap-2 kw-n">
                        <span class="font-semibold kw-i truncate" x-text="dom.domain"></span>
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
          </div>

          <!-- MODULE 5: FULL-TEXT CO-OCCURRING VISUAL POWER PAIRS (12/12 cols) -->
          <div class="kw-bento-12 ${CARD}">
            <div class="flex flex-wrap items-center justify-between gap-2 pb-3 border-b kw-b">
              <div>
                <div class="flex items-center gap-2">
                  <h3 class="text-xs font-bold uppercase tracking-wider kw-i kw-n">Co-Occurring Visual Power Pairs</h3>
                  <span class="px-2 py-0.5 rounded-full text-[10px] kw-n font-semibold kw-p" x-text="serpIntelV6.powerPairs.length + ' pairs'"></span>
                </div>
                <p class="text-[11px] kw-m mt-0.5">Untruncated visual entity combinations co-ranking across SERP pins.</p>
              </div>
            </div>

            <template x-if="serpIntelV6.powerPairs.length > 0">
              <div class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-3">
                <template x-for="pair in serpIntelV6.powerPairs" :key="pair.key">
                  <div class="p-3.5 rounded-xl kw-s flex flex-col justify-between gap-3">
                    <div class="space-y-2">
                      <div class="flex items-center justify-between gap-2 kw-n text-[10px]">
                        <span class="px-2 py-0.5 rounded-md font-semibold kw-p" x-text="pair.lift + 'x lift'"></span>
                        <span class="kw-m" x-text="pair.count + ' pins (' + pair.supportPct + '%)'"></span>
                      </div>
                      <p class="text-xs font-semibold kw-i leading-snug kw-wrap break-words">
                        <span class="capitalize" x-text="decodeText(pair.tagA)"></span>
                        <span class="kw-m mx-1">+</span>
                        <span class="capitalize" x-text="decodeText(pair.tagB)"></span>
                      </p>
                    </div>
                    <div class="flex flex-wrap items-center gap-1.5 pt-2 border-t kw-b kw-n text-[10px]">
                      <button type="button" @click="filterByVisualTagPair(pair.tagA, pair.tagB)" class="flex-1 py-1 px-2 rounded-lg kw-pri font-semibold kw-rf">Filter Matrix</button>
                      <button type="button" @click="copySerpVisualBlueprint(pair)" aria-label="Copy visual blueprint" title="Copy Blueprint" class="inline-flex items-center justify-center w-7 h-7 rounded-lg kw-act focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400"><i data-lucide="copy" class="w-3 h-3" aria-hidden="true"></i></button>
                      <button type="button" @click="researchKeywordTag(pair.tagA + ' ' + pair.tagB)" class="py-1 px-2 rounded-lg kw-act font-semibold kw-rf">+ Track</button>
                    </div>
                  </div>
                </template>
              </div>
            </template>

            <template x-if="serpIntelV6.powerPairs.length === 0">
              <div class="py-6 text-center text-xs kw-m kw-n rounded-xl kw-s">Co-occurring power pairs require at least 2 pins with shared visual annotations.</div>
            </template>
          </div>

${renderSerpStudioSignalsBento()}

        </div>

      </div>`;
}
