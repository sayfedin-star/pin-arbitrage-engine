/**
 * Unified Master-Detail Taxonomy Studio View (src/ui/shared/taxonomy-studio-view.mjs) (< 320 LOC)
 * Shared by BOTH Campaign Taxonomy (/campaigns/:id/taxonomy) and Keyword Taxonomy (/keywords/:slug).
 * - 1 Reactive Header (Sync Now + Persistent Include Related Pins in Scope toggle + telemetry)
 * - 5 Topic-Pure Surfaces (All, Active Search Results, Displaced Vault, Newborn, Related Pins)
 * - Category Capsule Rail (deduplicated unique-pin velocity, server-cached filtering)
 * - 5 Primary Tabs (Hierarchy Tree, Top Interests, Arbitrage Gaps, Pairs & Triplets, Unmapped & Emerging)
 * - 1 Sticky Right-Pane Pin Inspector (1:1 ALL-SLUGS parity, up to 100 tags, Creation Method, Removed · 404, Last Synced)
 */
import { compactHtmlFragment } from '../shared-head.mjs';

const F = 'kw-rf';
const CARD = 'kw-s rounded-2xl shadow-xs';
const INP = 'rounded-lg kw-s kw-i text-xs';
const S0 = 'viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"';
const SVG_SYNC = `<svg class="w-3.5 h-3.5 shrink-0" :class="taxStudioSyncing ? 'animate-spin' : ''" ${S0}><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/></svg>`;
const SVG_CHEV = `<svg class="w-3 h-3 shrink-0 transition-transform" ${S0}><path d="m9 18 6-6-6-6"/></svg>`;
const SVG_IMG = `<svg class="w-4 h-4 kw-m" ${S0}><rect width="18" height="18" x="3" y="3" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21"/></svg>`;
const SVG_SEARCH = `<svg class="w-3.5 h-3.5 kw-m absolute left-2.5 top-2 pointer-events-none" ${S0}><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>`;
const TH = 'px-3 py-2';
const THR = 'px-2.5 py-2 text-right';
const TDR = 'px-2.5 py-2 text-right kw-n whitespace-nowrap';
const TBODY = 'divide-y divide-slate-100 dark:divide-slate-800/80';
const TRK = `px-2 py-1 rounded-lg kw-btn text-[10px] font-semibold ${F}`;

export function renderTaxonomyStudioHtml({ context = 'campaign' } = {}) {
  const isCamp = context === 'campaign';
  const rootId = isCamp ? 'campaign-taxonomy-studio' : 'keyword-taxonomy-studio';
  const cadenceHtml = isCamp ? `
          <div class="inline-flex items-center gap-1.5">
            <label for="camp-tax-cadence" class="text-[10px] kw-n uppercase kw-m">Cadence</label>
            <select id="camp-tax-cadence" :value="campTaxCadenceMode" @change="campTaxSaveCadence($event.target.value)" :disabled="campTaxSavingCadence" aria-label="Taxonomy refresh cadence" class="px-2 py-1 ${INP} kw-n cursor-pointer disabled:opacity-50 ${F}">
              <option value="" x-text="'Inherit (' + formatTaxonomyRefreshLabel(workspaceSettingsDefaults.default_taxonomy_refresh_days) + ')'"></option>
              <option value="0">Manual (0d)</option><option value="7">7d</option><option value="14">14d</option><option value="30">30d</option>
            </select>
          </div>` : '';
  const folderSelectHtml = isCamp ? '' : `
          <select x-model="taxStudioTargetFolderId" aria-label="Target campaign" class="px-2 py-1 ${INP} max-w-[140px] cursor-pointer ${F}">
            <option value="">Campaign…</option>
            <template x-for="f in (folders || [])" :key="f.id"><option :value="String(f.id)" x-text="f.name"></option></template>
          </select>`;

  return compactHtmlFragment(`<section id="${rootId}" aria-label="Unified Master-Detail Taxonomy Studio" class="space-y-4">
    <div class="${CARD} p-4 sm:p-5 space-y-3.5">
      <div class="flex flex-col xl:flex-row xl:items-center justify-between gap-3">
        <div class="min-w-0 space-y-1">
          <div class="flex items-center gap-2 flex-wrap">
            <h2 class="text-base font-bold kw-i tracking-tight">Taxonomy Studio</h2>
            <span class="px-2 py-0.5 rounded-md text-[10px] kw-n kw-p kw-m" x-text="taxStudioFormatUpdated()"></span>
            <span class="px-2 py-0.5 rounded-md text-[10px] kw-n font-semibold kw-p kw-t" x-text="taxStudioHeaderMappedText()"></span>
            <span x-show="(taxStudioTelemetry.due_count || 0) > 0" :class="taxStudioWarnCls" x-text="formatNumber(taxStudioTelemetry.due_count || 0) + ' due'"></span>
            <span class="px-2 py-0.5 rounded-md text-[10px] kw-n kw-w kw-m" x-text="taxStudioHeaderModeText()"></span>
          </div>
          <p class="text-xs kw-m">Category velocity, arbitrage gaps, 100-tag co-occurring pairs &amp; triplets, and matching pins across topic-pure surfaces.</p>
        </div>
        <div class="flex items-center gap-2.5 flex-wrap shrink-0">
          <button type="button" role="switch" :aria-checked="taxStudioIncludeRelated ? 'true' : 'false'" @click="taxStudioToggleIncludeRelated()" :disabled="taxStudioLoading" class="inline-flex items-center gap-2 px-2.5 py-1.5 rounded-xl kw-w text-xs kw-t cursor-pointer disabled:opacity-50 ${F}">
            <span class="w-7 h-4 rounded-full transition-colors flex items-center p-0.5" :class="taxStudioIncludeRelated ? 'bg-slate-900 dark:bg-slate-100 justify-end' : 'bg-slate-300 dark:bg-slate-700'"><span class="w-3 h-3 rounded-full" :class="taxStudioIncludeRelated ? 'bg-white dark:bg-slate-900' : 'bg-white dark:bg-slate-200'"></span></span>
            <span class="font-medium whitespace-nowrap">Include Related Pins in Scope</span>
          </button>
          ${cadenceHtml}
          <button type="button" @click="taxStudioTriggerSync(false)" :disabled="taxStudioSyncing" class="px-3.5 py-1.5 rounded-xl kw-pri disabled:opacity-50 text-xs font-semibold inline-flex items-center gap-1.5 ${F}">${SVG_SYNC}<span x-text="taxStudioSyncing ? 'Syncing…' : 'Sync Now'"></span></button>
        </div>
      </div>

      <div role="tablist" aria-label="Taxonomy surface scope" class="flex items-center gap-1.5 flex-wrap pt-3 border-t kw-b">
        <template x-for="surf in taxStudioSurfaces" :key="surf.key">
          <button type="button" role="tab" :aria-selected="taxStudioSurface === surf.key ? 'true' : 'false'" @click="taxStudioSetSurface(surf.key)" :class="taxStudioSurfaceBtnCls(surf.key)" class="px-2.5 py-1.5 rounded-lg text-xs border transition inline-flex items-center gap-1.5 cursor-pointer ${F}">
            <span x-text="surf.label"></span>
            <span class="px-1.5 rounded text-[10px] kw-n opacity-80" x-text="taxStudioSurfaceCntText(surf.key)"></span>
          </button>
        </template>
      </div>
    </div>

    <div class="${CARD} px-4 py-3 space-y-2">
      <div class="flex items-center justify-between gap-2 flex-wrap">
        <div class="flex items-center gap-1.5 text-[10px] kw-n uppercase tracking-wider kw-m">
          <span>Category Capsules</span><span class="px-1.5 rounded kw-p kw-t" x-text="taxStudioCapsules.length"></span><span class="hidden sm:inline">· Unique-pin velocity</span>
        </div>
        <button type="button" x-show="taxStudioBranchFilter" x-cloak @click="taxStudioClearBranchFilter()" class="text-[11px] font-semibold kw-t underline cursor-pointer ${F}">Clear filter</button>
      </div>
      <div x-show="taxStudioLoading" class="flex items-center gap-2 flex-wrap animate-pulse"><template x-for="i in 6" :key="i"><div class="h-7 w-32 rounded-full kw-p"></div></template></div>
      <div x-show="!taxStudioLoading && taxStudioCapsules.length > 0" class="flex items-center gap-1.5 flex-wrap">
        <button type="button" @click="taxStudioClearBranchFilter()" :aria-pressed="!taxStudioBranchFilter ? 'true' : 'false'" :class="!taxStudioBranchFilter ? 'kw-pri border-transparent font-semibold' : 'kw-btn'" class="px-2.5 py-1 rounded-full text-xs inline-flex items-center gap-1.5 ${F}">
          <span>All</span><span class="text-[10px] kw-n opacity-80" x-text="formatNumber(taxStudioTelemetry.total_pins || 0)"></span>
        </button>
        <template x-for="cap in taxStudioCapsules" :key="cap.path">
          <button type="button" @click="taxStudioSelectCapsule(cap)" :aria-pressed="taxStudioBranchFilter === cap.path ? 'true' : 'false'" :title="cap.path" :class="taxStudioCapsuleCls(cap)" class="px-2.5 py-1 rounded-full text-xs border transition inline-flex items-center gap-1.5 cursor-pointer ${F}">
            <span class="font-semibold" x-text="cap.name"></span>
            <span class="text-[10px] kw-n opacity-75" x-text="taxStudioCapCntText(cap)"></span>
            <span x-show="Number(cap.velocity_sum || 0) > 0" class="text-[10px] kw-n font-semibold text-emerald-700 dark:text-emerald-400" x-text="taxStudioFormatVel(cap.velocity_sum)"></span>
          </button>
        </template>
      </div>
      <p x-show="!taxStudioLoading && taxStudioCapsules.length === 0" class="text-xs kw-m">No category capsules mapped yet. Run Sync Now to resolve taxonomy trees.</p>
    </div>

    <div class="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
      <div class="lg:col-span-7 ${CARD} overflow-hidden flex flex-col min-w-0">
        <div class="px-3.5 py-2.5 kw-w border-b kw-b flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div role="tablist" aria-label="Taxonomy studio tabs" class="flex items-center gap-1 flex-wrap">
            <template x-for="t in taxStudioTabs" :key="t.key">
              <button type="button" role="tab" :aria-selected="taxStudioActiveTab === t.key ? 'true' : 'false'" @click="taxStudioSetTab(t.key)" :class="taxStudioTabBtnCls(t.key)" class="px-2.5 py-1 rounded-lg text-[11px] inline-flex items-center gap-1.5 ${F}">
                <span x-text="t.label"></span><span class="text-[10px] kw-n opacity-75" x-text="formatNumber(taxStudioTabCount(t.key))"></span>
              </button>
            </template>
          </div>
          <div class="relative shrink-0">
            <input type="search" x-model="taxStudioSearch" @input="taxStudioOnSearchInput()" aria-label="Filter taxonomy terms" placeholder="Filter terms…" class="w-48 sm:w-52 pl-8 pr-2.5 py-1 ${INP} placeholder-slate-400 ${F}">${SVG_SEARCH}
          </div>
        </div>

        <div x-show="taxStudioActiveTab === 'tree'" class="${TBODY} max-h-[600px] overflow-y-auto">
          <template x-for="node in taxStudioFilteredTreeRows" :key="node.path">
            <div @click="taxStudioInspectBranch(node)" :class="taxStudioRowCls('branch:' + node.path)" class="px-3.5 py-2.5 flex items-center justify-between gap-3 cursor-pointer">
              <div class="min-w-0 flex-1 space-y-1" :style="{ paddingLeft: (node.depth * 14) + 'px' }">
                <div class="flex items-center gap-1.5 min-w-0">
                  <template x-if="node.hasChildren">
                    <button type="button" @click.stop="taxStudioToggleTreeNode(node.path)" :aria-expanded="taxStudioIsTreeExpanded(node.path) ? 'true' : 'false'" aria-label="Toggle child branches" class="w-5 h-5 rounded inline-flex items-center justify-center kw-m hover:kw-i ${F}" :class="taxStudioIsTreeExpanded(node.path) ? 'rotate-90' : ''">${SVG_CHEV}</button>
                  </template>
                  <span class="text-xs font-semibold kw-i truncate" :title="node.path" x-text="node.name"></span>
                  <span class="text-[10px] kw-n kw-m truncate hidden sm:inline" x-text="node.path !== node.name ? node.path : ''"></span>
                </div>
                <div class="flex items-center gap-2 text-[10px] kw-n kw-m">
                  <div class="w-20 h-1.5 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden shrink-0"><div class="h-full rounded-full bg-slate-800 dark:bg-slate-200" :style="{ width: Math.min(100, Number(node.coverage_pct || 0)) + '%' }"></div></div>
                  <span x-text="taxStudioNodeCovText(node)"></span>
                </div>
              </div>
              <div class="flex items-center gap-2 shrink-0 kw-n text-[11px]">
                <div class="text-right"><div class="font-semibold kw-i" x-text="formatNumber(node.pin_count || 0) + ' pins'"></div><div class="text-[10px] kw-m" x-text="(node.share_pct || 0) + '% share'"></div></div>
                <span class="px-1.5 py-0.5 rounded text-[10px] font-semibold" :class="taxStudioVelCls(node.velocity_sum)" x-text="taxStudioFormatVel(node.velocity_sum)"></span>
                <button type="button" @click.stop="taxStudioTrackTerm(node.name)" class="${TRK}">+ Track</button>
              </div>
            </div>
          </template>
          <p x-show="!taxStudioLoading && taxStudioFilteredTreeRows.length === 0" class="p-8 text-center text-xs kw-m">No mapped hierarchy branches on this surface.</p>
        </div>

        <div x-show="taxStudioActiveTab === 'top'" class="overflow-x-auto max-h-[600px] overflow-y-auto">
          <table class="w-full text-left border-collapse text-xs">
            <thead class="sticky top-0 z-10 kw-w border-b kw-b text-[10px] font-semibold uppercase tracking-wider kw-m">
              <tr><th scope="col" class="${TH}">Interest</th><th scope="col" class="${THR}">Volume</th><th scope="col" class="${THR}">Pins / Share</th><th scope="col" class="${THR}">24h Vel</th><th scope="col" class="${THR}">Status</th><th scope="col" class="${THR}">Action</th></tr>
            </thead>
            <tbody class="${TBODY}">
              <template x-for="row in taxStudioFilteredTop" :key="row.slug">
                <tr @click="taxStudioInspectTerm(row)" :class="taxStudioRowCls('term:' + row.slug)" class="cursor-pointer">
                  <td class="${TH}">
                    <div class="flex items-center gap-1.5 flex-wrap"><span class="font-semibold kw-i" x-text="decodeText(row.label)"></span><span x-show="row.is_tracked" :class="taxStudioOkCls">Tracked</span></div>
                    <div class="text-[10px] kw-m truncate max-w-[240px]" x-text="taxStudioBranchText(row)"></div>
                  </td>
                  <td class="${TDR} font-semibold kw-i" x-text="row.search_volume != null ? formatNumber(row.search_volume) : '—'"></td>
                  <td class="${TDR}">
                    <div class="inline-flex items-center justify-end gap-1"><span class="font-semibold kw-i" x-text="formatNumber(row.pin_count || 0)"></span><span x-show="row.tombstoned_count" :class="taxStudio404Cls" x-text="row.tombstoned_count + ' · 404'"></span></div>
                    <div class="text-[10px] kw-m" x-text="(row.share_pct || 0) + '%'"></div>
                  </td>
                  <td class="${TDR}"><span class="px-1.5 py-0.5 rounded text-[10px] font-semibold" :class="taxStudioVelCls(row.daily_save_velocity)" x-text="taxStudioFormatVel(row.daily_save_velocity)"></span></td>
                  <td class="${TDR}"><span class="px-1.5 py-0.5 rounded text-[10px] capitalize kw-p kw-m" x-text="row.freshness || 'pending'"></span></td>
                  <td class="${TDR}"><button type="button" @click.stop="taxStudioTrackTerm(row.track_term || row.label)" class="${TRK}">+ Track</button></td>
                </tr>
              </template>
              <tr x-show="!taxStudioLoading && taxStudioFilteredTop.length === 0"><td colspan="6" class="p-8 text-center text-xs kw-m">No top interests match the active filter.</td></tr>
            </tbody>
          </table>
        </div>

        <div x-show="taxStudioActiveTab === 'gaps'" class="overflow-x-auto max-h-[600px] overflow-y-auto">
          <table class="w-full text-left border-collapse text-xs">
            <thead class="sticky top-0 z-10 kw-w border-b kw-b text-[10px] font-semibold uppercase tracking-wider kw-m">
              <tr><th scope="col" class="${TH}">Arbitrage Opportunity</th><th scope="col" class="${THR}">Score</th><th scope="col" class="${THR}">Volume</th><th scope="col" class="${THR}">Pins</th><th scope="col" class="${THR}">Action</th></tr>
            </thead>
            <tbody class="${TBODY}">
              <template x-for="gap in taxStudioFilteredGaps" :key="gap.slug">
                <tr @click="taxStudioInspectTerm(gap)" :class="taxStudioRowCls('term:' + gap.slug)" class="cursor-pointer">
                  <td class="${TH}">
                    <div class="font-semibold kw-i" x-text="decodeText(gap.label)"></div>
                    <div class="flex items-center gap-1.5 flex-wrap mt-0.5"><span :class="taxStudioOkCls" x-text="gap.gap_reason"></span><span class="text-[10px] kw-m truncate max-w-[180px]" x-text="gap.branch || ''"></span></div>
                  </td>
                  <td class="${TDR} font-bold kw-i" x-text="gap.opportunity_score"></td>
                  <td class="${TDR} font-semibold kw-i" x-text="formatNumber(gap.search_volume || 0)"></td>
                  <td class="${TDR} kw-t"><span x-text="formatNumber(gap.pin_count || 0)"></span><span x-show="gap.tombstoned_count" class="ml-1" :class="taxStudio404Cls" x-text="gap.tombstoned_count + ' · 404'"></span></td>
                  <td class="${TDR}"><button type="button" @click.stop="taxStudioTrackTerm(gap.track_term || gap.label)" class="${TRK}">+ Track</button></td>
                </tr>
              </template>
              <tr x-show="!taxStudioLoading && taxStudioFilteredGaps.length === 0"><td colspan="5" class="p-8 text-center text-xs kw-m">No high-volume arbitrage gaps detected yet.</td></tr>
            </tbody>
          </table>
        </div>

        <div x-show="taxStudioActiveTab === 'pairs'" class="flex flex-col max-h-[600px]">
          <div class="px-3.5 py-2 kw-w border-b kw-b flex items-center justify-between gap-2 flex-wrap">
            <div role="tablist" aria-label="Tuple size" class="inline-flex items-center gap-1">
              <button type="button" role="tab" :aria-selected="taxStudioPairsMode === 'pairs' ? 'true' : 'false'" @click="taxStudioSetPairsMode('pairs')" :class="taxStudioPairsModeCls('pairs')" class="px-2.5 py-1 rounded-lg text-[11px] inline-flex items-center gap-1 ${F}"><span>2-Tag Pairs</span><span class="text-[10px] kw-n opacity-80" x-text="formatNumber(taxStudioPairsTotal)"></span></button>
              <button type="button" role="tab" :aria-selected="taxStudioPairsMode === 'triplets' ? 'true' : 'false'" @click="taxStudioSetPairsMode('triplets')" :class="taxStudioPairsModeCls('triplets')" class="px-2.5 py-1 rounded-lg text-[11px] inline-flex items-center gap-1 ${F}"><span>3-Tag Triplets</span><span class="text-[10px] kw-n opacity-80" x-text="formatNumber(taxStudioTripletsTotal)"></span></button>
            </div>
            <select :value="taxStudioPairsSort" @change="taxStudioSetTabSort($event.target.value)" aria-label="Sort pairs and triplets" class="px-2 py-1 ${INP} cursor-pointer ${F}">
              <option value="velocity">24h Vel</option><option value="pins">Pins</option><option value="lift">Synergy Lift</option><option value="saves">Saves</option><option value="volume">Anchor Vol</option><option value="domains">Domains</option>
            </select>
          </div>
          <div class="overflow-x-auto overflow-y-auto flex-1">
            <table class="w-full text-left border-collapse text-xs">
              <thead class="sticky top-0 z-10 kw-w border-b kw-b text-[10px] font-semibold uppercase tracking-wider kw-m">
                <tr><th scope="col" class="${TH}">Tuple &amp; Category</th><th scope="col" class="${THR}">Pins</th><th scope="col" class="${THR}">24h Vel</th><th scope="col" class="${THR}">Saves</th><th scope="col" class="${THR}">Lift</th><th scope="col" class="${THR}">Anchor Vol</th></tr>
              </thead>
              <tbody class="${TBODY}">
                <template x-for="row in taxStudioActiveTuples" :key="row.key">
                  <tr @click="taxStudioInspectTuple(row)" :class="taxStudioRowCls('pair:' + row.key)" class="cursor-pointer">
                    <td class="${TH}">
                      <div class="font-semibold kw-i leading-snug" x-text="decodeText(row.label)"></div>
                      <div class="text-[10px] kw-m truncate max-w-[240px]" x-text="taxStudioBranchText(row)"></div>
                      <div class="text-[10px] kw-n kw-m" x-text="taxStudioFormatPairMeta(row)"></div>
                    </td>
                    <td class="${TDR}">
                      <div class="inline-flex items-center justify-end gap-1"><span class="font-semibold kw-i" x-text="formatNumber(row.pin_count || 0)"></span><span x-show="row.tombstoned_count" :class="taxStudio404Cls" x-text="row.tombstoned_count + ' · 404'"></span></div>
                      <div class="text-[10px] kw-m" x-text="(row.share_pct || 0) + '%'"></div>
                    </td>
                    <td class="${TDR}"><span class="px-1.5 py-0.5 rounded text-[10px] font-semibold" :class="taxStudioVelCls(row.daily_save_velocity)" x-text="taxStudioFormatVel(row.daily_save_velocity)"></span><div class="text-[10px] kw-m mt-0.5" x-text="taxStudioFormatAvgVel(row)"></div></td>
                    <td class="${TDR}"><div class="font-semibold kw-i" x-text="formatNumber(row.total_saves || 0)"></div><div class="text-[10px] kw-m" x-text="taxStudioFormatAvgSaves(row.avg_saves)"></div></td>
                    <td class="${TDR} font-semibold kw-t" x-text="taxStudioFormatLift(row.lift)"></td>
                    <td class="${TDR}"><div class="font-semibold kw-i" x-text="taxStudioFormatAnchorVol(row)"></div><div class="text-[10px] kw-m truncate max-w-[140px]" :title="taxStudioAnchorVolSource(row)" x-text="taxStudioAnchorVolSource(row)"></div></td>
                  </tr>
                </template>
                <tr x-show="!taxStudioLoading && taxStudioActiveTuples.length === 0"><td colspan="6" class="p-8 text-center text-xs kw-m" x-text="taxStudioEmptyTuplesText()"></td></tr>
              </tbody>
            </table>
          </div>
        </div>

        <div x-show="taxStudioActiveTab === 'unmapped'" class="p-3.5 space-y-3.5 max-h-[600px] overflow-y-auto">
          <div class="p-3.5 rounded-xl kw-w flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div class="space-y-0.5">
              <div class="flex items-center gap-2"><span class="text-xs font-bold kw-i">0-Annotation Pins</span><span class="px-2 py-0.5 rounded-md text-[10px] kw-n font-semibold kw-p kw-i" x-text="formatNumber(taxStudioZeroAnnotationCount)"></span></div>
              <p class="text-[11px] kw-m">Live scoped pins with zero visual annotations yet — tombstoned pins excluded.</p>
            </div>
            <button type="button" @click="taxStudioInspectZeroAnnotations()" :disabled="taxStudioZeroAnnotationCount <= 0" class="px-3 py-1.5 rounded-lg kw-btn disabled:opacity-40 text-xs font-semibold shrink-0 ${F}">Inspect 0-Annotation Pins</button>
          </div>
          <div class="overflow-x-auto rounded-xl border kw-b">
            <table class="w-full text-left border-collapse text-xs">
              <thead class="kw-w border-b kw-b text-[10px] font-semibold uppercase tracking-wider kw-m">
                <tr><th scope="col" class="${TH}">Unmapped / Emerging Term</th><th scope="col" class="${THR}">State</th><th scope="col" class="${THR}">Pins</th><th scope="col" class="${THR}">24h Vel</th><th scope="col" class="${THR}">Action</th></tr>
              </thead>
              <tbody class="${TBODY}">
                <template x-for="u in taxStudioFilteredUnmapped" :key="u.slug">
                  <tr @click="taxStudioInspectTerm(u)" :class="taxStudioRowCls('term:' + u.slug)" class="cursor-pointer">
                    <td class="${TH} font-semibold kw-i" x-text="decodeText(u.label)"></td>
                    <td class="${TDR}"><span class="px-1.5 py-0.5 rounded text-[10px] capitalize kw-p kw-m" x-text="u.taxonomy_status"></span></td>
                    <td class="${TDR} kw-t"><span x-text="formatNumber(u.pin_count || 0)"></span><span x-show="u.tombstoned_count" class="ml-1" :class="taxStudio404Cls" x-text="u.tombstoned_count + ' · 404'"></span></td>
                    <td class="${TDR}"><span class="px-1.5 py-0.5 rounded text-[10px] font-semibold" :class="taxStudioVelCls(u.daily_save_velocity)" x-text="taxStudioFormatVel(u.daily_save_velocity)"></span></td>
                    <td class="${TDR}"><button type="button" @click.stop="taxStudioTrackTerm(u.track_term || u.label)" class="${TRK}">+ Track</button></td>
                  </tr>
                </template>
                <tr x-show="!taxStudioLoading && taxStudioFilteredUnmapped.length === 0"><td colspan="5" class="p-6 text-center text-xs kw-m">All active annotation terms are mapped.</td></tr>
              </tbody>
            </table>
          </div>
        </div>

        <div x-show="taxStudioActiveTab !== 'tree' && taxStudioActiveTabMeta.total_pages > 1" x-cloak class="px-3.5 py-2 kw-w border-t kw-b flex items-center justify-between text-[11px] kw-n">
          <span class="kw-m" x-text="taxStudioPagerText()"></span>
          <div class="flex items-center gap-1.5">
            <button type="button" :disabled="taxStudioActiveTabMeta.page <= 1 || taxStudioLoading" @click="taxStudioSetTabPage(taxStudioActiveTabMeta.page - 1)" class="px-2 py-0.5 rounded kw-btn disabled:opacity-40 ${F}">Prev</button>
            <button type="button" :disabled="taxStudioActiveTabMeta.page >= taxStudioActiveTabMeta.total_pages || taxStudioLoading" @click="taxStudioSetTabPage(taxStudioActiveTabMeta.page + 1)" class="px-2 py-0.5 rounded kw-btn disabled:opacity-40 ${F}">Next</button>
          </div>
        </div>
      </div>

      <aside aria-label="Sticky Taxonomy Pin Inspector" class="lg:col-span-5 sticky top-3 ${CARD} overflow-hidden flex flex-col min-w-0">
        <div class="px-4 py-3 kw-w border-b kw-b space-y-2">
          <div class="flex items-start justify-between gap-2">
            <div class="min-w-0 space-y-0.5">
              <div class="flex items-center gap-1 flex-wrap text-[10px] kw-n kw-m">
                <template x-for="(crumb, cIdx) in (taxStudioInspector.breadcrumbs || [])" :key="cIdx"><span class="inline-flex items-center gap-1"><span x-show="cIdx > 0" aria-hidden="true">&rsaquo;</span><span class="truncate max-w-[140px]" x-text="crumb"></span></span></template>
              </div>
              <h3 class="text-sm font-bold kw-i truncate" x-text="taxStudioInspector.title || 'Pin Inspector'"></h3>
            </div>
            <button type="button" x-show="taxStudioInspector.active" x-cloak @click="taxStudioClearInspector()" class="text-[11px] kw-m hover:kw-i cursor-pointer shrink-0 ${F}">Reset</button>
          </div>
          <div x-show="taxStudioInspector.active && taxStudioInspector.trackTerm" x-cloak class="flex items-center gap-1.5 flex-wrap pt-1">
            <button type="button" @click="taxStudioTrackTerm(taxStudioInspector.trackTerm)" :disabled="taxStudioActionBusy" class="px-2.5 py-1 rounded-lg kw-pri disabled:opacity-50 text-[11px] font-semibold ${F}">+ Track Keyword</button>
            ${folderSelectHtml}
            <button type="button" @click="taxStudioAddToCampaign(taxStudioInspector.trackTerm)" :disabled="taxStudioActionBusy" class="px-2.5 py-1 rounded-lg kw-btn disabled:opacity-50 text-[11px] font-semibold ${F}">+ Add to Campaign</button>
          </div>
          <div x-show="taxStudioInspector.active" x-cloak class="flex items-center justify-between gap-2 pt-1 text-[11px]">
            <span class="kw-n kw-m" x-text="formatNumber(taxStudioPinsTotal) + ' matching pins'"></span>
            <select :value="taxStudioPinsSort" @change="taxStudioSetPinsSort($event.target.value)" aria-label="Sort matching pins" class="px-2 py-1 ${INP} cursor-pointer ${F}">
              <option value="velocity">24h Velocity</option><option value="saves">Total Saves</option><option value="age">Newest</option>
            </select>
          </div>
        </div>

        <div class="p-3.5 max-h-[540px] overflow-y-auto space-y-2.5">
          <div x-show="!taxStudioInspector.active" class="py-12 px-4 text-center space-y-1.5">
            <p class="text-xs font-semibold kw-i">Select any category, interest, gap, pair, or triplet</p>
            <p class="text-[11px] kw-m">Matching pins load lazily with exact 1:1 tag counts and all pin tags.</p>
          </div>
          <div x-show="taxStudioInspector.active && taxStudioPinsLoading" class="space-y-2 animate-pulse"><template x-for="i in 4" :key="i"><div class="h-20 rounded-xl kw-p"></div></template></div>
          <div x-show="taxStudioInspector.active && !taxStudioPinsLoading && taxStudioPins.length > 0" class="space-y-2">
            <template x-for="(pin, pIdx) in taxStudioPins" :key="(pin.pin_id || 'tp') + '-' + pIdx">
              <article class="p-2.5 rounded-xl kw-w flex items-start gap-2.5">
                <a :href="taxStudioPinHref(pin)" :aria-label="taxStudioPinTitle(pin)" class="w-11 h-14 rounded-lg overflow-hidden kw-p shrink-0 block ${F}">
                  <template x-if="taxStudioPinThumb(pin)"><img :src="taxStudioPinThumb(pin)" alt="" class="w-full h-full object-cover" loading="lazy" onerror="window.handlePinImgError&&window.handlePinImgError(this)"></template>
                  <template x-if="!taxStudioPinThumb(pin)"><div class="w-full h-full flex items-center justify-center">${SVG_IMG}</div></template>
                </a>
                <div class="min-w-0 flex-1 space-y-1">
                  <div class="flex items-start justify-between gap-1.5">
                    <a :href="taxStudioPinHref(pin)" class="text-xs font-semibold kw-i hover:underline line-clamp-2 leading-snug block" x-text="taxStudioPinTitle(pin)"></a>
                    <span x-show="pin.is_tombstoned" class="shrink-0" :class="taxStudio404Cls">Removed · 404</span>
                  </div>
                  <div class="flex items-center gap-1.5 flex-wrap kw-n text-[10px]">
                    <span class="px-1.5 rounded font-semibold" :class="taxStudioVelCls(pin.daily_save_velocity)" x-text="taxStudioFormatPinVel(pin)"></span>
                    <span class="kw-m" x-text="formatNumber(pin.save_count) + ' saves'"></span>
                    <span class="px-1.5 rounded kw-s kw-t" x-text="pin.surface_badge || 'Active Search'"></span>
                    <span class="px-1.5 rounded kw-p kw-m" x-text="taxStudioFormatCreationMethod(pin)"></span>
                  </div>
                  <div class="flex items-center justify-between gap-2 text-[10px] kw-n">
                    <span class="kw-m truncate" x-text="(pin.domain || 'pinterest.com') + taxStudioFormatPinSynced(pin)"></span>
                    <a :href="taxStudioPinHref(pin)" class="kw-t hover:underline font-semibold shrink-0 ${F}">Dossier &rarr;</a>
                  </div>
                  <div x-show="taxStudioPinTags(pin).length > 0" class="flex items-center gap-1 flex-wrap max-h-20 overflow-y-auto pt-1">
                    <template x-for="(tg, tIdx) in taxStudioPinTags(pin)" :key="tIdx"><span class="px-1.5 rounded text-[9px] kw-p kw-t" x-text="tg"></span></template>
                  </div>
                </div>
              </article>
            </template>
          </div>
          <p x-show="taxStudioInspector.active && !taxStudioPinsLoading && taxStudioPins.length === 0" class="py-10 text-center text-xs kw-m">No matching pins found on this surface.</p>
        </div>

        <div x-show="taxStudioInspector.active && taxStudioPinsTotal > taxStudioPinsLimit" x-cloak class="px-3.5 py-2.5 kw-w border-t kw-b flex items-center justify-between text-[11px] kw-n">
          <span class="kw-m" x-text="taxStudioPinsPagerText()"></span>
          <div class="flex items-center gap-1.5">
            <button type="button" :disabled="taxStudioPinsPage <= 1 || taxStudioPinsLoading" @click="taxStudioSetPinsPage(taxStudioPinsPage - 1)" class="px-2 py-0.5 rounded kw-btn disabled:opacity-40 ${F}">Prev</button>
            <button type="button" :disabled="taxStudioPinsPage >= taxStudioPinsTotalPages || taxStudioPinsLoading" @click="taxStudioSetPinsPage(taxStudioPinsPage + 1)" class="px-2 py-0.5 rounded kw-btn disabled:opacity-40 ${F}">Next</button>
          </div>
        </div>
      </aside>
    </div>
  </section>`);
}
