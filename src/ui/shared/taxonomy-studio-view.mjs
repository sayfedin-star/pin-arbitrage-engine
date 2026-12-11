/**
 * Unified Master-Detail Taxonomy Studio View (src/ui/shared/taxonomy-studio-view.mjs) (< 320 LOC)
 * Shared by BOTH Campaign Taxonomy (/campaigns/:id/taxonomy) and Keyword Taxonomy (/keywords/:slug).
 * Architecture:
 * - 1 Reactive Header (Sync Now + Include Related Pins in Scope toggle + honest freshness/due telemetry)
 * - 1 6-Surface Switcher (All, Organic SERP, Newborn, Related, Creators, Promoted Ads)
 * - 1 Untruncated Category Capsule Rail (deduplicated unique-pin velocity)
 * - 5 Upgraded Master Tabs (Hierarchy Tree, Top Interests, Arbitrage Gaps, Cross-Surface Matrix, Unmapped & Emerging)
 * - 1 Sticky Right-Pane Inspector (lazy pin loading, breadcrumbs, 1-click + Track Keyword & + Add to Campaign)
 */
import { compactHtmlFragment } from '../shared-head.mjs';

const F = 'kw-rf';
const CARD = 'kw-s rounded-2xl shadow-xs';
const INPUT = 'rounded-lg kw-s kw-i text-xs';
const S0 = 'viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"';
const SVG_SYNC = `<svg class="w-3.5 h-3.5 shrink-0" :class="taxStudioSyncing ? 'animate-spin' : ''" ${S0}><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/></svg>`;
const SVG_PLUS = `<svg class="w-3 h-3 shrink-0" ${S0}><path d="M5 12h14M12 5v14"/></svg>`;
const SVG_CHEV = `<svg class="w-3 h-3 shrink-0 transition-transform" ${S0}><path d="m9 18 6-6-6-6"/></svg>`;
const SVG_IMG = `<svg class="w-4 h-4 kw-m" ${S0}><rect width="18" height="18" x="3" y="3" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21"/></svg>`;
const SVG_ARROW = `<svg class="w-3 h-3 shrink-0" ${S0}><path d="M7 7h10v10M7 17 17 7"/></svg>`;
const SVG_SEARCH = `<svg class="w-3.5 h-3.5 kw-m absolute left-2.5 top-2 pointer-events-none" ${S0}><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>`;

export function renderTaxonomyStudioHtml({ context = 'campaign' } = {}) {
  const isCamp = context === 'campaign';
  const rootId = isCamp ? 'campaign-taxonomy-studio' : 'keyword-taxonomy-studio';
  const cadenceHtml = isCamp ? `
          <div class="inline-flex items-center gap-1.5">
            <label for="camp-tax-cadence" class="text-[10px] kw-n uppercase kw-m">Cadence</label>
            <select id="camp-tax-cadence" :value="campTaxCadenceMode" @change="campTaxSaveCadence($event.target.value)" :disabled="campTaxSavingCadence" aria-label="Taxonomy refresh cadence" class="px-2 py-1 ${INPUT} kw-n cursor-pointer disabled:opacity-50 ${F}">
              <option value="" x-text="'Inherit (' + formatTaxonomyRefreshLabel(workspaceSettingsDefaults.default_taxonomy_refresh_days) + ')'"></option>
              <option value="0">Manual (0d)</option><option value="7">7d</option><option value="14">14d</option><option value="30">30d</option>
            </select>
          </div>` : '';
  const folderSelectHtml = isCamp ? '' : `
          <select x-model="taxStudioTargetFolderId" aria-label="Target campaign" class="px-2 py-1 ${INPUT} max-w-[140px] cursor-pointer ${F}">
            <option value="">Campaign…</option>
            <template x-for="f in (folders || [])" :key="f.id">
              <option :value="String(f.id)" x-text="f.name"></option>
            </template>
          </select>`;

  return compactHtmlFragment(`<section id="${rootId}" aria-label="Unified Master-Detail Taxonomy Studio" class="space-y-4">
    <div class="${CARD} p-4 sm:p-5 space-y-3.5">
      <div class="flex flex-col xl:flex-row xl:items-center justify-between gap-3">
        <div class="min-w-0 space-y-1">
          <div class="flex items-center gap-2 flex-wrap">
            <h2 class="text-base font-bold kw-i tracking-tight">Taxonomy Studio</h2>
            <span class="px-2 py-0.5 rounded-md text-[10px] kw-n kw-p kw-m" x-text="taxStudioFormatUpdated()"></span>
            <span class="px-2 py-0.5 rounded-md text-[10px] kw-n font-semibold kw-p kw-t" x-text="formatNumber(taxStudioTelemetry.mapped_count || 0) + ' / ' + formatNumber(taxStudioTelemetry.total_unique_slugs || 0) + ' mapped (' + (taxStudioTelemetry.coverage_pct || 0) + '%)'"></span>
            <template x-if="(taxStudioTelemetry.due_count || 0) > 0">
              <span class="px-2 py-0.5 rounded-md text-[10px] kw-n bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800" x-text="formatNumber(taxStudioTelemetry.due_count || 0) + ' due'"></span>
            </template>
            <span class="px-2 py-0.5 rounded-md text-[10px] kw-n kw-w kw-m" x-text="(taxStudioTelemetry.execution_mode === 'direct' ? 'Direct' : 'Fleet') + ' · cap ' + formatNumber(taxStudioTelemetry.interactive_sync_limit || 5000)"></span>
          </div>
          <p class="text-xs kw-m">Explore unique-pin category velocity, arbitrage gaps, cross-surface overlap, and lazy-loaded matching pins in one unified studio.</p>
        </div>

        <div class="flex items-center gap-2.5 flex-wrap shrink-0">
          <button type="button" role="switch" :aria-checked="taxStudioIncludeRelated ? 'true' : 'false'" @click="taxStudioToggleIncludeRelated()" :disabled="taxStudioLoading" class="inline-flex items-center gap-2 px-2.5 py-1.5 rounded-xl kw-w text-xs kw-t cursor-pointer disabled:opacity-50 ${F}">
            <span class="w-7 h-4 rounded-full transition-colors flex items-center p-0.5" :class="taxStudioIncludeRelated ? 'bg-slate-900 dark:bg-slate-100 justify-end' : 'bg-slate-300 dark:bg-slate-700'">
              <span class="w-3 h-3 rounded-full" :class="taxStudioIncludeRelated ? 'bg-white dark:bg-slate-900' : 'bg-white dark:bg-slate-200'"></span>
            </span>
            <span class="font-medium whitespace-nowrap">Include Related Pins in Scope</span>
          </button>
          ${cadenceHtml}
          <button type="button" @click="taxStudioTriggerSync(false)" :disabled="taxStudioSyncing" class="px-3.5 py-1.5 rounded-xl kw-pri disabled:opacity-50 text-xs font-semibold inline-flex items-center gap-1.5 ${F}">
            ${SVG_SYNC}
            <span x-text="taxStudioSyncing ? 'Syncing…' : 'Sync Now'"></span>
          </button>
        </div>
      </div>

      <div role="tablist" aria-label="Taxonomy surface scope" class="flex items-center gap-1.5 flex-wrap pt-3 border-t kw-b">
        <template x-for="surf in taxStudioSurfaces" :key="surf.key">
          <button type="button" role="tab" :aria-selected="taxStudioSurface === surf.key ? 'true' : 'false'" @click="taxStudioSetSurface(surf.key)" :class="taxStudioSurfaceBtnCls(surf.key)" class="px-2.5 py-1.5 rounded-lg text-xs border transition inline-flex items-center gap-1.5 cursor-pointer ${F}">
            <span x-text="surf.label"></span>
            <span class="px-1.5 py-0.2 rounded text-[10px] kw-n opacity-80" x-text="(surf.key === 'related' && !taxStudioIncludeRelated) ? 'Off' : formatNumber(taxStudioSurfaceCounts[surf.key] ?? 0)"></span>
          </button>
        </template>
      </div>
    </div>

    <div class="${CARD} px-4 py-3 space-y-2">
      <div class="flex items-center justify-between gap-2 flex-wrap">
        <div class="flex items-center gap-1.5 text-[10px] kw-n uppercase tracking-wider kw-m">
          <span>Category Capsules</span>
          <span class="px-1.5 py-0.2 rounded kw-p kw-t" x-text="taxStudioCapsules.length"></span>
          <span class="hidden sm:inline kw-m">· Deduplicated unique-pin velocity</span>
        </div>
        <button type="button" x-show="taxStudioBranchFilter" x-cloak @click="taxStudioClearBranchFilter()" class="text-[11px] font-semibold kw-t underline cursor-pointer ${F}">Clear category filter</button>
      </div>
      <div x-show="taxStudioLoading" class="flex items-center gap-2 flex-wrap animate-pulse">
        <template x-for="i in 6" :key="i"><div class="h-7 w-32 rounded-full kw-p"></div></template>
      </div>
      <div x-show="!taxStudioLoading && taxStudioCapsules.length > 0" class="flex items-center gap-1.5 flex-wrap">
        <button type="button" @click="taxStudioClearBranchFilter()" :aria-pressed="!taxStudioBranchFilter ? 'true' : 'false'" :class="!taxStudioBranchFilter ? 'kw-pri border-transparent font-semibold' : 'kw-btn'" class="px-2.5 py-1 rounded-full text-xs inline-flex items-center gap-1.5 ${F}">
          <span>All</span>
          <span class="text-[10px] kw-n opacity-80" x-text="formatNumber(taxStudioTelemetry.total_pins || 0)"></span>
        </button>
        <template x-for="cap in taxStudioCapsules" :key="cap.path">
          <button type="button" @click="taxStudioSelectCapsule(cap)" :aria-pressed="taxStudioBranchFilter === cap.path ? 'true' : 'false'" :title="cap.path + ' · ' + formatNumber(cap.pin_count || 0) + ' unique pins'" :class="taxStudioCapsuleCls(cap)" class="px-2.5 py-1 rounded-full text-xs border transition inline-flex items-center gap-1.5 cursor-pointer ${F}">
            <span class="font-semibold" x-text="cap.name"></span>
            <span class="text-[10px] kw-n opacity-75" x-text="formatNumber(cap.pin_count || 0) + (cap.share_pct ? (' · ' + cap.share_pct + '%') : '')"></span>
            <template x-if="cap.velocity_sum !== null && cap.velocity_sum !== undefined && Number(cap.velocity_sum) > 0">
              <span class="text-[10px] kw-n font-semibold text-emerald-700 dark:text-emerald-400" x-text="taxStudioFormatVel(cap.velocity_sum)"></span>
            </template>
          </button>
        </template>
      </div>
      <p x-show="!taxStudioLoading && taxStudioCapsules.length === 0" class="text-xs kw-m">No category capsules mapped for this surface yet. Run Sync Now to resolve Pinterest taxonomy trees.</p>
    </div>

    <div class="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
      <div class="lg:col-span-7 ${CARD} overflow-hidden flex flex-col min-w-0">
        <div class="px-3.5 py-2.5 kw-w border-b kw-b flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div role="tablist" aria-label="Taxonomy studio tabs" class="flex items-center gap-1 flex-wrap">
            <template x-for="t in taxStudioTabs" :key="t.key">
              <button type="button" role="tab" :aria-selected="taxStudioActiveTab === t.key ? 'true' : 'false'" @click="taxStudioSetTab(t.key)" :class="taxStudioActiveTab === t.key ? 'kw-pri font-semibold' : 'kw-btn'" class="px-2.5 py-1 rounded-lg text-[11px] inline-flex items-center gap-1.5 ${F}">
                <span x-text="t.label"></span>
                <span class="text-[10px] kw-n opacity-75" x-text="formatNumber(taxStudioTabCount(t.key))"></span>
              </button>
            </template>
          </div>
          <div class="relative shrink-0">
            <input type="search" x-model="taxStudioSearch" aria-label="Filter taxonomy terms" placeholder="Filter terms or branches…" class="w-48 sm:w-52 pl-8 pr-2.5 py-1 ${INPUT} placeholder-slate-400 ${F}">
            ${SVG_SEARCH}
          </div>
        </div>

        <div x-show="taxStudioActiveTab === 'tree'" class="divide-y divide-slate-100 dark:divide-slate-800/80 max-h-[600px] overflow-y-auto">
          <template x-for="node in taxStudioFilteredTreeRows" :key="node.path">
            <div @click="taxStudioInspectBranch(node)" :class="taxStudioIsInspecting('branch:' + node.path) ? 'bg-slate-100 dark:bg-slate-800/80' : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'" class="px-3.5 py-2.5 flex items-center justify-between gap-3 cursor-pointer transition-colors">
              <div class="min-w-0 flex-1 space-y-1" :style="{ paddingLeft: (node.depth * 14) + 'px' }">
                <div class="flex items-center gap-1.5 min-w-0">
                  <template x-if="node.hasChildren">
                    <button type="button" @click.stop="taxStudioToggleTreeNode(node.path)" :aria-expanded="taxStudioIsTreeExpanded(node.path) ? 'true' : 'false'" aria-label="Toggle child branches" class="w-5 h-5 rounded inline-flex items-center justify-center kw-m hover:kw-i ${F}" :class="taxStudioIsTreeExpanded(node.path) ? 'rotate-90' : ''">${SVG_CHEV}</button>
                  </template>
                  <span class="text-xs font-semibold kw-i truncate" :title="node.path" x-text="node.name"></span>
                  <span class="text-[10px] kw-n kw-m truncate hidden sm:inline" x-text="node.path !== node.name ? node.path : ''"></span>
                </div>
                <div class="flex items-center gap-2 text-[10px] kw-n kw-m">
                  <div class="w-20 h-1.5 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden shrink-0">
                    <div class="h-full rounded-full bg-slate-800 dark:bg-slate-200" :style="{ width: Math.min(100, Number(node.coverage_pct || 0)) + '%' }"></div>
                  </div>
                  <span x-text="(node.coverage_pct || 0) + '% cov · ' + formatNumber(node.term_count || 0) + ' terms'"></span>
                </div>
              </div>
              <div class="flex items-center gap-2 shrink-0 kw-n text-[11px]">
                <div class="text-right">
                  <div class="font-semibold kw-i" x-text="formatNumber(node.pin_count || 0) + ' pins'"></div>
                  <div class="text-[10px] kw-m" x-text="(node.share_pct || 0) + '% share'"></div>
                </div>
                <span class="px-1.5 py-0.5 rounded text-[10px] font-semibold" :class="taxStudioVelCls(node.velocity_sum)" x-text="taxStudioFormatVel(node.velocity_sum)"></span>
                <button type="button" @click.stop="taxStudioTrackTerm(node.name)" title="Track branch as keyword" class="px-2 py-1 rounded-lg kw-btn text-[10px] font-semibold inline-flex items-center gap-0.5 ${F}">${SVG_PLUS}<span>Track</span></button>
              </div>
            </div>
          </template>
          <p x-show="!taxStudioLoading && taxStudioFilteredTreeRows.length === 0" class="p-8 text-center text-xs kw-m">No mapped hierarchy branches on this surface.</p>
        </div>

        <div x-show="taxStudioActiveTab === 'top'" class="overflow-x-auto max-h-[600px] overflow-y-auto">
          <table class="w-full text-left border-collapse text-xs">
            <thead class="sticky top-0 z-10 kw-w border-b kw-b text-[10px] font-semibold uppercase tracking-wider kw-m">
              <tr>
                <th scope="col" class="px-3 py-2">Interest</th>
                <th scope="col" class="px-3 py-2 text-right">Volume</th>
                <th scope="col" class="px-3 py-2 text-right">Pins / Share</th>
                <th scope="col" class="px-3 py-2 text-right">24h Vel</th>
                <th scope="col" class="px-3 py-2 text-right">Status</th>
                <th scope="col" class="px-3 py-2 text-right">Action</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-slate-100 dark:divide-slate-800/80">
              <template x-for="row in taxStudioFilteredTop" :key="row.slug">
                <tr @click="taxStudioInspectTerm(row)" :class="taxStudioIsInspecting('term:' + row.slug) ? 'bg-slate-100 dark:bg-slate-800/80' : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'" class="cursor-pointer transition-colors">
                  <td class="px-3 py-2 align-top">
                    <div class="flex items-center gap-1.5 flex-wrap">
                      <span class="font-semibold kw-i" x-text="decodeText(row.label)"></span>
                      <span x-show="row.is_tracked" class="px-1.5 py-0.2 rounded text-[9px] kw-n bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800">Tracked</span>
                    </div>
                    <div class="text-[10px] kw-m truncate max-w-[240px]" x-text="row.branch || (row.is_standalone ? 'Standalone Interest' : 'Unmapped')"></div>
                  </td>
                  <td class="px-3 py-2 text-right whitespace-nowrap kw-n font-semibold kw-i" x-text="row.search_volume != null ? formatNumber(row.search_volume) : '—'"></td>
                  <td class="px-3 py-2 text-right whitespace-nowrap kw-n">
                    <div class="font-semibold kw-i" x-text="formatNumber(row.pin_count || 0)"></div>
                    <div class="text-[10px] kw-m" x-text="(row.share_pct || 0) + '%'"></div>
                  </td>
                  <td class="px-3 py-2 text-right whitespace-nowrap kw-n"><span class="px-1.5 py-0.5 rounded text-[10px] font-semibold" :class="taxStudioVelCls(row.daily_save_velocity)" x-text="taxStudioFormatVel(row.daily_save_velocity)"></span></td>
                  <td class="px-3 py-2 text-right whitespace-nowrap kw-n"><span class="px-1.5 py-0.5 rounded text-[10px] capitalize kw-p kw-m" x-text="row.freshness || 'pending'"></span></td>
                  <td class="px-3 py-2 text-right whitespace-nowrap">
                    <button type="button" @click.stop="taxStudioTrackTerm(row.track_term || row.label)" class="px-2 py-1 rounded-lg kw-btn text-[10px] font-semibold inline-flex items-center gap-0.5 ${F}">${SVG_PLUS}<span>Track</span></button>
                  </td>
                </tr>
              </template>
              <tr x-show="!taxStudioLoading && taxStudioFilteredTop.length === 0"><td colspan="6" class="p-8 text-center text-xs kw-m">No top interests match the active filter.</td></tr>
            </tbody>
          </table>
        </div>

        <div x-show="taxStudioActiveTab === 'gaps'" class="overflow-x-auto max-h-[600px] overflow-y-auto">
          <table class="w-full text-left border-collapse text-xs">
            <thead class="sticky top-0 z-10 kw-w border-b kw-b text-[10px] font-semibold uppercase tracking-wider kw-m">
              <tr>
                <th scope="col" class="px-3 py-2">Arbitrage Opportunity</th>
                <th scope="col" class="px-3 py-2 text-right">Score</th>
                <th scope="col" class="px-3 py-2 text-right">Volume</th>
                <th scope="col" class="px-3 py-2 text-right">Pins</th>
                <th scope="col" class="px-3 py-2 text-right">Action</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-slate-100 dark:divide-slate-800/80">
              <template x-for="gap in taxStudioFilteredGaps" :key="gap.slug">
                <tr @click="taxStudioInspectTerm(gap)" :class="taxStudioIsInspecting('term:' + gap.slug) ? 'bg-slate-100 dark:bg-slate-800/80' : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'" class="cursor-pointer transition-colors">
                  <td class="px-3 py-2 align-top">
                    <div class="font-semibold kw-i" x-text="decodeText(gap.label)"></div>
                    <div class="flex items-center gap-1.5 flex-wrap mt-0.5">
                      <span class="px-1.5 py-0.2 rounded text-[9px] kw-n bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800" x-text="gap.gap_reason"></span>
                      <span class="text-[10px] kw-m truncate max-w-[180px]" x-text="gap.branch || ''"></span>
                    </div>
                  </td>
                  <td class="px-3 py-2 text-right whitespace-nowrap kw-n font-bold kw-i" x-text="gap.opportunity_score"></td>
                  <td class="px-3 py-2 text-right whitespace-nowrap kw-n font-semibold kw-i" x-text="formatNumber(gap.search_volume || 0)"></td>
                  <td class="px-3 py-2 text-right whitespace-nowrap kw-n kw-t" x-text="formatNumber(gap.pin_count || 0)"></td>
                  <td class="px-3 py-2 text-right whitespace-nowrap">
                    <button type="button" @click.stop="taxStudioTrackTerm(gap.track_term || gap.label)" class="px-2 py-1 rounded-lg kw-btn text-[10px] font-semibold inline-flex items-center gap-0.5 ${F}">${SVG_PLUS}<span>Track</span></button>
                  </td>
                </tr>
              </template>
              <tr x-show="!taxStudioLoading && taxStudioFilteredGaps.length === 0"><td colspan="5" class="p-8 text-center text-xs kw-m">No high-volume arbitrage gaps detected yet. Sync taxonomy to enrich search volumes.</td></tr>
            </tbody>
          </table>
        </div>

        <div x-show="taxStudioActiveTab === 'matrix'" class="space-y-3 max-h-[600px] overflow-y-auto">
          <div class="overflow-x-auto">
            <table class="w-full text-left border-collapse text-xs">
              <thead class="sticky top-0 z-10 kw-w border-b kw-b text-[10px] font-semibold uppercase tracking-wider kw-m">
                <tr>
                  <th scope="col" class="px-3 py-2">Interest</th>
                  <th scope="col" class="px-2 py-2 text-right">Organic</th>
                  <th scope="col" class="px-2 py-2 text-right">Newborn</th>
                  <th scope="col" class="px-2 py-2 text-right">Related</th>
                  <th scope="col" class="px-2 py-2 text-right">Creators</th>
                  <th scope="col" class="px-2 py-2 text-right">Ads</th>
                  <th scope="col" class="px-3 py-2 text-right">24h Vel</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-100 dark:divide-slate-800/80">
                <template x-for="mx in taxStudioFilteredMatrix" :key="mx.slug">
                  <tr @click="taxStudioInspectTerm(mx)" :class="taxStudioIsInspecting('term:' + mx.slug) ? 'bg-slate-100 dark:bg-slate-800/80' : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'" class="cursor-pointer transition-colors">
                    <td class="px-3 py-2">
                      <div class="font-semibold kw-i truncate max-w-[180px]" x-text="decodeText(mx.label)"></div>
                      <div class="text-[10px] kw-n kw-m" x-text="mx.surface_count + ' surfaces · ' + formatNumber(mx.pin_count) + ' pins'"></div>
                    </td>
                    <td class="px-2 py-2 text-right kw-n" :class="(mx.surfaces?.organic_serp || 0) > 0 ? 'font-semibold kw-i' : 'kw-m'" x-text="mx.surfaces?.organic_serp || '—'"></td>
                    <td class="px-2 py-2 text-right kw-n" :class="(mx.surfaces?.newborn || 0) > 0 ? 'font-semibold kw-i' : 'kw-m'" x-text="mx.surfaces?.newborn || '—'"></td>
                    <td class="px-2 py-2 text-right kw-n" :class="(mx.surfaces?.related || 0) > 0 ? 'font-semibold kw-i' : 'kw-m'" x-text="taxStudioIncludeRelated ? (mx.surfaces?.related || '—') : 'Off'"></td>
                    <td class="px-2 py-2 text-right kw-n" :class="(mx.surfaces?.creators || 0) > 0 ? 'font-semibold kw-i' : 'kw-m'" x-text="mx.surfaces?.creators || '—'"></td>
                    <td class="px-2 py-2 text-right kw-n" :class="(mx.surfaces?.promoted_ads || 0) > 0 ? 'font-semibold kw-i' : 'kw-m'" x-text="mx.surfaces?.promoted_ads || '—'"></td>
                    <td class="px-3 py-2 text-right kw-n"><span class="px-1.5 py-0.5 rounded text-[10px] font-semibold" :class="taxStudioVelCls(mx.daily_save_velocity)" x-text="taxStudioFormatVel(mx.daily_save_velocity)"></span></td>
                  </tr>
                </template>
                <tr x-show="!taxStudioLoading && taxStudioFilteredMatrix.length === 0"><td colspan="7" class="p-8 text-center text-xs kw-m">No cross-surface interests available for the active filter.</td></tr>
              </tbody>
            </table>
          </div>
          <div x-show="taxStudioMatrixPairs.length > 0" class="px-3.5 pb-3.5 pt-2 border-t kw-b space-y-2">
            <div class="text-[10px] kw-n uppercase tracking-wider kw-m">Top Co-Occurring Tag Pairs</div>
            <div class="flex items-center gap-1.5 flex-wrap">
              <template x-for="pair in taxStudioMatrixPairs" :key="pair.key">
                <button type="button" @click="taxStudioInspectPair(pair)" :class="taxStudioIsInspecting('pair:' + pair.key) ? 'kw-pri border-transparent' : 'kw-btn'" class="px-2.5 py-1 rounded-lg text-[11px] inline-flex items-center gap-1.5 ${F}">
                  <span class="font-medium" x-text="decodeText(pair.label)"></span>
                  <span class="text-[10px] kw-n opacity-75" x-text="formatNumber(pair.pin_count || 0) + 'p'"></span>
                </button>
              </template>
            </div>
          </div>
        </div>

        <div x-show="taxStudioActiveTab === 'unmapped'" class="p-3.5 space-y-3.5 max-h-[600px] overflow-y-auto">
          <div class="p-3.5 rounded-xl kw-w flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div class="space-y-0.5">
              <div class="flex items-center gap-2">
                <span class="text-xs font-bold kw-i">0-Annotation Pins</span>
                <span class="px-2 py-0.5 rounded-md text-[10px] kw-n font-semibold kw-p kw-i" x-text="formatNumber(taxStudioZeroAnnotationCount)"></span>
              </div>
              <p class="text-[11px] kw-m">Scoped pins with zero Pinterest visual annotations yet — isolated from unmapped taxonomy terms so coverage stays honest.</p>
            </div>
            <button type="button" @click="taxStudioInspectZeroAnnotations()" :disabled="taxStudioZeroAnnotationCount <= 0" class="px-3 py-1.5 rounded-lg kw-btn disabled:opacity-40 text-xs font-semibold shrink-0 ${F}">Inspect 0-Annotation Pins</button>
          </div>

          <div class="overflow-x-auto rounded-xl border kw-b">
            <table class="w-full text-left border-collapse text-xs">
              <thead class="kw-w border-b kw-b text-[10px] font-semibold uppercase tracking-wider kw-m">
                <tr>
                  <th scope="col" class="px-3 py-2">Unmapped / Emerging Term</th>
                  <th scope="col" class="px-3 py-2 text-right">State</th>
                  <th scope="col" class="px-3 py-2 text-right">Pins</th>
                  <th scope="col" class="px-3 py-2 text-right">24h Vel</th>
                  <th scope="col" class="px-3 py-2 text-right">Action</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-100 dark:divide-slate-800/80">
                <template x-for="u in taxStudioFilteredUnmapped" :key="u.slug">
                  <tr @click="taxStudioInspectTerm(u)" :class="taxStudioIsInspecting('term:' + u.slug) ? 'bg-slate-100 dark:bg-slate-800/80' : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'" class="cursor-pointer transition-colors">
                    <td class="px-3 py-2 font-semibold kw-i" x-text="decodeText(u.label)"></td>
                    <td class="px-3 py-2 text-right whitespace-nowrap kw-n"><span class="px-1.5 py-0.5 rounded text-[10px] capitalize kw-p kw-m" x-text="u.taxonomy_status"></span></td>
                    <td class="px-3 py-2 text-right whitespace-nowrap kw-n kw-t" x-text="formatNumber(u.pin_count || 0)"></td>
                    <td class="px-3 py-2 text-right whitespace-nowrap kw-n"><span class="px-1.5 py-0.5 rounded text-[10px] font-semibold" :class="taxStudioVelCls(u.daily_save_velocity)" x-text="taxStudioFormatVel(u.daily_save_velocity)"></span></td>
                    <td class="px-3 py-2 text-right whitespace-nowrap">
                      <button type="button" @click.stop="taxStudioTrackTerm(u.track_term || u.label)" class="px-2 py-1 rounded-lg kw-btn text-[10px] font-semibold inline-flex items-center gap-0.5 ${F}">${SVG_PLUS}<span>Track</span></button>
                    </td>
                  </tr>
                </template>
                <tr x-show="!taxStudioLoading && taxStudioFilteredUnmapped.length === 0"><td colspan="5" class="p-6 text-center text-xs kw-m">All active annotation terms are mapped.</td></tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <aside aria-label="Sticky Taxonomy Pin Inspector" class="lg:col-span-5 sticky top-3 ${CARD} overflow-hidden flex flex-col min-w-0">
        <div class="px-4 py-3 kw-w border-b kw-b space-y-2">
          <div class="flex items-start justify-between gap-2">
            <div class="min-w-0 space-y-0.5">
              <div class="flex items-center gap-1 flex-wrap text-[10px] kw-n kw-m">
                <template x-for="(crumb, cIdx) in (taxStudioInspector.breadcrumbs || [])" :key="cIdx">
                  <span class="inline-flex items-center gap-1">
                    <span x-show="cIdx > 0" aria-hidden="true">&rsaquo;</span>
                    <span class="truncate max-w-[140px]" x-text="crumb"></span>
                  </span>
                </template>
              </div>
              <h3 class="text-sm font-bold kw-i truncate" x-text="taxStudioInspector.title || 'Pin Inspector'"></h3>
            </div>
            <button type="button" x-show="taxStudioInspector.active" x-cloak @click="taxStudioClearInspector()" class="text-[11px] kw-m hover:kw-i cursor-pointer shrink-0 ${F}">Reset</button>
          </div>

          <div x-show="taxStudioInspector.active && taxStudioInspector.trackTerm" x-cloak class="flex items-center gap-1.5 flex-wrap pt-1">
            <button type="button" @click="taxStudioTrackTerm(taxStudioInspector.trackTerm)" :disabled="taxStudioActionBusy" class="px-2.5 py-1 rounded-lg kw-pri disabled:opacity-50 text-[11px] font-semibold inline-flex items-center gap-1 ${F}">${SVG_PLUS}<span>Track Keyword</span></button>
            ${folderSelectHtml}
            <button type="button" @click="taxStudioAddToCampaign(taxStudioInspector.trackTerm)" :disabled="taxStudioActionBusy" class="px-2.5 py-1 rounded-lg kw-btn disabled:opacity-50 text-[11px] font-semibold inline-flex items-center gap-1 ${F}">${SVG_PLUS}<span>Add to Campaign</span></button>
          </div>

          <div x-show="taxStudioInspector.active" x-cloak class="flex items-center justify-between gap-2 pt-1 text-[11px]">
            <span class="kw-n kw-m" x-text="formatNumber(taxStudioPinsTotal) + ' matching pins'"></span>
            <select :value="taxStudioPinsSort" @change="taxStudioSetPinsSort($event.target.value)" aria-label="Sort matching pins" class="px-2 py-1 ${INPUT} cursor-pointer ${F}">
              <option value="velocity">Sort: 24h Velocity</option>
              <option value="saves">Sort: Total Saves</option>
              <option value="age">Sort: Newest</option>
            </select>
          </div>
        </div>

        <div class="p-3.5 max-h-[540px] overflow-y-auto space-y-2.5">
          <div x-show="!taxStudioInspector.active" class="py-12 px-4 text-center space-y-1.5">
            <p class="text-xs font-semibold kw-i">Select any category, interest, gap, or pair</p>
            <p class="text-[11px] kw-m">Matching pins load lazily on demand with full breadcrumbs and 1-click Track Keyword or Add to Campaign actions.</p>
          </div>

          <div x-show="taxStudioInspector.active && taxStudioPinsLoading" class="space-y-2 animate-pulse">
            <template x-for="i in 4" :key="i"><div class="h-20 rounded-xl kw-p"></div></template>
          </div>

          <div x-show="taxStudioInspector.active && !taxStudioPinsLoading && taxStudioPins.length > 0" class="space-y-2">
            <template x-for="(pin, pIdx) in taxStudioPins" :key="(pin.pin_id || 'tp') + '-' + pIdx">
              <article class="p-2.5 rounded-xl kw-w flex items-start gap-2.5">
                <a :href="taxStudioPinHref(pin)" :aria-label="decodeText(pin.title || ('Pin ' + (pin.pin_id || '')))" class="w-11 h-14 rounded-lg overflow-hidden kw-p shrink-0 block ${F}">
                  <template x-if="taxStudioPinThumb(pin)"><img :src="taxStudioPinThumb(pin)" alt="" class="w-full h-full object-cover" loading="lazy" onerror="window.handlePinImgError&&window.handlePinImgError(this)"></template>
                  <template x-if="!taxStudioPinThumb(pin)"><div class="w-full h-full flex items-center justify-center">${SVG_IMG}</div></template>
                </a>
                <div class="min-w-0 flex-1 space-y-1">
                  <a :href="taxStudioPinHref(pin)" class="text-xs font-semibold kw-i hover:underline line-clamp-2 leading-snug block" x-text="decodeText(pin.title || ('Pin #' + (pin.pin_id || '')))"></a>
                  <div class="flex items-center gap-1.5 flex-wrap kw-n text-[10px]">
                    <span class="px-1.5 py-0.2 rounded font-semibold" :class="taxStudioVelCls(pin.daily_save_velocity)" x-text="taxStudioFormatPinVel(pin)"></span>
                    <span class="kw-m" x-text="formatNumber(pin.save_count) + ' saves'"></span>
                    <span class="px-1.5 py-0.2 rounded kw-s kw-t" x-text="pin.surface_badge || 'Organic SERP'"></span>
                  </div>
                  <div class="flex items-center justify-between gap-2 text-[10px] kw-n">
                    <span class="kw-m truncate" x-text="pin.domain || 'pinterest.com'"></span>
                    <a :href="taxStudioPinHref(pin)" class="inline-flex items-center gap-0.5 kw-t hover:underline font-semibold shrink-0 ${F}"><span>Dossier</span>${SVG_ARROW}</a>
                  </div>
                </div>
              </article>
            </template>
          </div>

          <p x-show="taxStudioInspector.active && !taxStudioPinsLoading && taxStudioPins.length === 0" class="py-10 text-center text-xs kw-m">No matching pins found on this surface.</p>
        </div>

        <div x-show="taxStudioInspector.active && taxStudioPinsTotal > taxStudioPinsLimit" x-cloak class="px-3.5 py-2.5 kw-w border-t kw-b flex items-center justify-between text-[11px] kw-n">
          <span class="kw-m" x-text="'Page ' + taxStudioPinsPage + ' / ' + taxStudioPinsTotalPages"></span>
          <div class="flex items-center gap-1.5">
            <button type="button" :disabled="taxStudioPinsPage <= 1 || taxStudioPinsLoading" @click="taxStudioSetPinsPage(taxStudioPinsPage - 1)" class="px-2 py-0.5 rounded kw-btn disabled:opacity-40 ${F}">Prev</button>
            <button type="button" :disabled="taxStudioPinsPage >= taxStudioPinsTotalPages || taxStudioPinsLoading" @click="taxStudioSetPinsPage(taxStudioPinsPage + 1)" class="px-2 py-0.5 rounded kw-btn disabled:opacity-40 ${F}">Next</button>
          </div>
        </div>
      </aside>
    </div>
  </section>`);
}
