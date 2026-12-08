/**
 * src/ui/keywords-drawers.mjs
 *
 * Keyword Slide-Over Pin Dossier Drawer, Visual Similarity Lens & Create Campaign Modal.
 */

import {
  renderPinDossierDrawer,
  renderPinDossierHeader,
  renderPinDossierTextBlock,
  renderPinDossierKpiGrid
} from './pin-dossier-drawer.mjs';
import { getKeywordsLensAndFolderModalsHtml } from './keywords/keywords-lens-modals.mjs';

const COPY_BTN = 'px-2 py-1 rounded-lg text-[11px] font-medium kw-btn kw-rf';
const HDR_NAV = 'inline-flex items-center justify-center w-7 h-7 rounded-lg kw-btn disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400';

export function getKeywordDrawersAndModalsHtml() {
  const pinInspectorHeaderHtml = renderPinDossierHeader({
    wrapperClass: 'p-4 sm:p-5 border-b kw-b flex flex-col sm:flex-row sm:items-center justify-between gap-3 kw-w shrink-0',
    badgesHtml: `<template x-if="activeInspectorPin?.is_displaced || (!activeInspectorPin?.rank_position && activeInspectorPin?.last_known_rank)">
              <div class="flex items-center gap-1.5">
                <span class="px-2 py-0.5 rounded-lg kw-p kw-n font-semibold text-xs" x-text="'#' + (activeInspectorPin?.catalog_rank || '—') + ' Vault'"></span>
                <span class="px-2 py-0.5 rounded-lg kw-w kw-m kw-n text-xs" x-text="'Was #' + (activeInspectorPin?.last_known_rank || '?')"></span>
              </div>
            </template>
            <template x-if="!activeInspectorPin?.is_displaced && activeInspectorPin?.rank_position">
              <span class="px-2 py-0.5 rounded-lg kw-pri kw-n font-semibold text-xs" x-text="'#' + activeInspectorPin.rank_position"></span>
            </template>
            <h3 class="text-sm font-semibold kw-i uppercase tracking-wider kw-n">Pin Deep Dossier</h3>
            <span class="px-2 py-0.5 rounded-lg text-[10px] kw-n font-semibold border" :class="getPinMethodBadgeClass(activeInspectorPin)" :title="'Method: ' + formatPinMethodLabel(activeInspectorPin)" x-text="getPinMethod(activeInspectorPin)"></span>`,
    actionsHtml: `<a :href="getPinDossierUrl(activeInspectorPin)" class="px-2.5 py-1 rounded-lg text-[11px] font-semibold kw-pri inline-flex items-center gap-1 kw-rf" title="Open Full Pin Intelligence Page">
              <i data-lucide="external-link" class="w-3 h-3" aria-hidden="true"></i><span>Full Dossier</span>
            </a>
            <button type="button" @click="copyToClipboard(activeInspectorPin?.pin_id, 'Copied Pin ID: ' + activeInspectorPin?.pin_id)" class="${COPY_BTN}" title="Copy Pin ID">ID</button>
            <button type="button" @click="copyToClipboard('https://www.pinterest.com/pin/' + activeInspectorPin?.pin_id + '/', 'Copied Pinterest URL')" class="${COPY_BTN}" title="Copy URL">URL</button>
            <button type="button" @click="copyToClipboard(activeInspectorPin?.title || '', 'Copied Title')" class="${COPY_BTN}" title="Copy Title">Title</button>
            <div class="flex items-center gap-1 border-l kw-b pl-1.5 ml-1">
              <button type="button" @click="prevInspectorPin()" :disabled="activeInspectorPinIndex <= 0" aria-label="Previous pin" class="${HDR_NAV}" title="Previous Pin"><i data-lucide="chevron-left" class="w-3.5 h-3.5" aria-hidden="true"></i></button>
              <button type="button" @click="nextInspectorPin()" aria-label="Next pin" class="${HDR_NAV}" title="Next Pin"><i data-lucide="chevron-right" class="w-3.5 h-3.5" aria-hidden="true"></i></button>
              <a :href="'https://www.pinterest.com/pin/' + activeInspectorPin?.pin_id + '/'" target="_blank" rel="noopener noreferrer" aria-label="Open pin on Pinterest" class="inline-flex items-center justify-center w-7 h-7 rounded-lg kw-pri focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400" title="Open Pin on Pinterest"><i data-lucide="arrow-up-right" class="w-3.5 h-3.5" aria-hidden="true"></i></a>
            </div>`,
    closeExpr: 'closePinInspector()',
    closeLabel: 'Close Pin Deep Dossier'
  });

  const pinInspectorSeoAltBlock = renderPinDossierTextBlock({
    title: 'Pinterest SEO Alt Text',
    badgeText: 'Alt Context',
    badgeClass: 'kw-p',
    iconName: 'file-text',
    iconClass: 'w-4 h-4 kw-m',
    copyExpr: "copyToClipboard(dossierData?.creative?.alt_text || activeInspectorPin?.seo_alt_text || '', 'Copied SEO Alt Text')",
    copyButtonLabel: 'Copy Alt Text',
    copyButtonClass: 'px-2 py-1 rounded-lg kw-btn text-[10px] font-semibold inline-flex items-center gap-1 kw-rf',
    containerClass: 'p-4 rounded-xl kw-w space-y-2',
    bodyClass: 'text-xs kw-i leading-relaxed kw-s p-3 rounded-lg',
    bodyTextExpr: "dossierData?.creative?.alt_text || activeInspectorPin?.seo_alt_text || (isDossierLoading ? 'Loading SEO Alt Text...' : 'No SEO Alt Text captured.')"
  });

  const pinInspectorDescBlock = renderPinDossierTextBlock({
    title: 'Pin Description',
    badgeText: 'Full Body',
    badgeClass: 'kw-p',
    iconName: 'align-left',
    iconClass: 'w-4 h-4 kw-m',
    copyExpr: "copyToClipboard(dossierData?.creative?.description || activeInspectorPin?.description || activeInspectorPin?.metadata?.description || '', 'Copied Description')",
    copyButtonLabel: 'Copy Description',
    copyButtonClass: 'px-2 py-1 rounded-lg kw-btn text-[10px] font-semibold inline-flex items-center gap-1 kw-rf',
    containerClass: 'p-4 rounded-xl kw-w space-y-2',
    bodyClass: 'text-xs kw-i leading-relaxed kw-s p-3 rounded-lg',
    bodyTextExpr: "dossierData?.creative?.description || activeInspectorPin?.description || activeInspectorPin?.metadata?.description || (isDossierLoading ? 'Loading description...' : 'No description captured.')"
  });

  const kpiValCls = 'text-sm sm:text-base font-bold kw-i kw-n block';
  const pinInspectorKpiGridHtml = renderPinDossierKpiGrid({
    title: 'Performance Metrics',
    cardClass: 'p-3 rounded-xl kw-w text-center space-y-0.5',
    items: [
      {
        label: 'Total Saves',
        valueExpr: 'formatNumber(dossierData?.creative?.save_count ?? activeInspectorPin?.save_count ?? activeInspectorPin?.metadata?.raw_saves)',
        valueClass: kpiValCls,
        extraHtml: `<template x-if="(dossierData?.creative?.delta_saves_24h || 0) > 0"><span class="text-[10px] font-semibold text-emerald-700 dark:text-emerald-400 kw-n block" x-text="'+' + dossierData.creative.delta_saves_24h + ' 24h'"></span></template><template x-if="dossierData?.creative?.url_global_saves != null || activeInspectorPin?.url_global_saves != null"><span class="text-[9px] kw-m kw-n block truncate" x-text="formatNumber(dossierData?.creative?.url_global_saves ?? activeInspectorPin?.url_global_saves) + ' url'"></span></template>`
      },
      {
        label: 'Repins',
        valueExpr: 'formatNumber(dossierData?.creative?.repin_count ?? activeInspectorPin?.repin_count)',
        valueClass: kpiValCls,
        extraHtml: `<template x-if="(dossierData?.creative?.delta_repins_24h || 0) > 0"><span class="text-[10px] font-semibold text-emerald-700 dark:text-emerald-400 kw-n block" x-text="'+' + dossierData.creative.delta_repins_24h + ' 24h'"></span></template>`
      },
      { label: 'Comments', valueExpr: "dossierData?.creative?.comment_count ?? activeInspectorPin?.comment_count ?? '—'", valueClass: kpiValCls },
      { label: 'Shares', valueExpr: 'formatNumber(dossierData?.creative?.share_count ?? activeInspectorPin?.share_count)', valueClass: kpiValCls },
      { label: 'Velocity', valueExpr: 'formatVelocitySafe(dossierData?.creative?.daily_save_velocity ?? activeInspectorPin?.daily_save_velocity)', valueClass: kpiValCls },
      { label: 'Reactions', valueExpr: 'formatNumber(dossierData?.creative?.reaction_count ?? activeInspectorPin?.reaction_count)', valueClass: kpiValCls }
    ]
  });

  const pinInspectorDrawerHtml = renderPinDossierDrawer({
    showExpr: 'isPinDrawerOpen',
    closeExpr: 'closePinInspector()',
    ariaLabel: 'Pin Deep Dossier',
    backdropClass: 'fixed inset-0 bg-slate-950/60 backdrop-blur-xs',
    panelClass: 'w-screen max-w-xl md:max-w-2xl kw-s border-l shadow-2xl flex flex-col h-full overflow-hidden',
    headerHtml: pinInspectorHeaderHtml,
    bodyHtml: `
          <div class="space-y-3">
            <template x-if="dossierData?.creative?.image_url || activeInspectorPin?.image_url">
              <div class="rounded-xl overflow-hidden kw-w max-h-96 flex items-center justify-center relative">
                <img :src="resolveHdImageUrl(dossierData?.creative?.image_url || activeInspectorPin?.image_url)" alt="" class="w-full max-h-96 object-contain" @error="window.handlePinImgError && window.handlePinImgError($el)">
                <div class="absolute top-3 right-3">
                  <button type="button" @click="downloadHdAsset(dossierData?.creative?.image_url || activeInspectorPin?.image_url, activeInspectorPin?.pin_id)" class="px-2.5 py-1 rounded-lg bg-slate-900/90 hover:bg-slate-900 text-white text-[10px] kw-n font-semibold inline-flex items-center gap-1 cursor-pointer kw-rf" title="Download HD asset">
                    <i data-lucide="download" class="w-3 h-3" aria-hidden="true"></i><span>Download HD</span>
                  </button>
                </div>
                <template x-if="dossierData?.creative?.dominant_color">
                  <div class="absolute bottom-3 right-3 px-2 py-1 rounded-lg bg-slate-950/80 text-[10px] kw-n text-white flex items-center gap-1.5">
                    <span class="w-2.5 h-2.5 rounded-full" :style="{ backgroundColor: safeColor(dossierData.creative.dominant_color, '#64748b') }"></span>
                    <span x-text="dossierData.creative.dominant_color"></span>
                  </div>
                </template>
              </div>
            </template>

            <h3 class="text-base sm:text-lg font-bold kw-i leading-snug" x-text="decodeText(dossierData?.creative?.title || activeInspectorPin?.title || 'Untitled Pin')"></h3>

            <div class="flex flex-wrap items-center justify-between text-xs kw-m gap-2 pt-1 kw-n">
              <div class="flex flex-wrap items-center gap-2">
                <template x-if="dossierData?.creator_summary?.avatar_url || activeInspectorPin?.metadata?.pinner?.image_small_url">
                  <img :src="safeUrl(dossierData?.creator_summary?.avatar_url || activeInspectorPin?.metadata?.pinner?.image_small_url || '')" alt="" class="w-5 h-5 rounded-full object-cover">
                </template>
                <span class="font-semibold kw-t" x-text="decodeText(dossierData?.creator_summary?.display_name || activeInspectorPin?.metadata?.pinner?.full_name || ('@' + (dossierData?.creator_summary?.username || activeInspectorPin?.creator_username || 'creator')))"></span>
                <template x-if="dossierData?.creator_summary?.follower_count != null || activeInspectorPin?.metadata?.pinner?.follower_count">
                  <span class="px-1.5 py-0.5 rounded text-[10px] kw-p" x-text="formatNumber(dossierData?.creator_summary?.follower_count ?? activeInspectorPin?.metadata?.pinner?.follower_count) + ' followers'"></span>
                </template>
                <template x-if="dossierData?.creative?.board_name || activeInspectorPin?.metadata?.board_name || activeInspectorPin?.board_name">
                  <span>in <span class="font-semibold kw-t" x-text="decodeText(dossierData?.creative?.board_name || activeInspectorPin?.metadata?.board_name || activeInspectorPin?.board_name)"></span></span>
                </template>
              </div>
              <template x-if="dossierData?.domain_summary?.is_linkless"><span class="px-2 py-0.5 rounded-md kw-p text-[11px]">Uploaded by user</span></template>
              <template x-if="!dossierData?.domain_summary?.is_linkless && (dossierData?.domain_summary?.display_label || activeInspectorPin?.domain)">
                <a :href="safeUrl(dossierData?.creative?.destination_url || activeInspectorPin?.destination_url)" target="_blank" rel="noopener noreferrer" class="kw-t hover:underline inline-flex items-center gap-1 kw-rf rounded">
                  <i data-lucide="globe" class="w-3 h-3" aria-hidden="true"></i><span x-text="dossierData?.domain_summary?.display_label || activeInspectorPin?.domain"></span>
                </a>
              </template>
            </div>

            <div class="flex flex-wrap items-center gap-2 pt-2 border-t kw-b kw-n text-xs">
              <div class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[11px] font-semibold" :class="getPinMethodBadgeClass(activeInspectorPin)">
                <span class="kw-m font-normal">Method:</span><span x-text="getPinMethod(activeInspectorPin)"></span>
              </div>
              <div class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg kw-p text-[11px]">
                <span class="kw-m">Created:</span><span class="font-semibold kw-i" x-text="formatPinCreated(activeInspectorPin)"></span>
                <template x-if="formatPinAge(activeInspectorPin)"><span class="text-[10px] kw-m" x-text="'(' + formatPinAge(activeInspectorPin) + ')'"></span></template>
              </div>
              <template x-if="dossierData?.seo?.is_indexed_google !== undefined">
                <div class="px-2.5 py-1 rounded-lg text-[11px] font-semibold kw-p"><span x-text="dossierData.seo.is_indexed_google ? 'Google Indexed' : 'Google Noindex'"></span></div>
              </template>
            </div>
          </div>

          ${pinInspectorSeoAltBlock}

          ${pinInspectorDescBlock}

          <div class="space-y-2.5">
            <div class="flex items-center justify-between">
              <h4 class="text-xs font-semibold uppercase tracking-wider kw-t kw-n">Annotations &amp; SEO Keywords</h4>
              <button type="button" @click="copyAllInspectorTags()" class="px-2.5 py-1 rounded-lg kw-act text-[11px] font-semibold inline-flex items-center gap-1 kw-rf">
                <i data-lucide="copy" class="w-3 h-3" aria-hidden="true"></i><span>Copy All</span>
              </button>
            </div>
            <div class="flex flex-wrap gap-1.5">
              <template x-for="tag in getInspectorAnnotations()" :key="tag">
                <button type="button" @click="copyToClipboard(tag, 'Copied keyword: ' + tag)" class="px-2.5 py-1 rounded-lg kw-p hover:bg-slate-200 dark:hover:bg-slate-700 text-xs font-medium kw-i transition cursor-pointer inline-flex items-center gap-1 kw-rf">
                  <span x-text="decodeText(tag)"></span><i data-lucide="copy" class="w-2.5 h-2.5 opacity-50" aria-hidden="true"></i>
                </button>
              </template>
            </div>
          </div>

          ${pinInspectorKpiGridHtml}

          <div class="p-4 rounded-xl kw-w space-y-3">
            <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-2 border-b kw-b">
              <div><h4 class="text-xs font-semibold uppercase tracking-wider kw-i kw-n">Performance Trajectory</h4><p class="text-[11px] kw-m">Saves and repins history over time</p></div>
              <div class="flex items-center p-1 rounded-lg kw-s gap-1 self-start sm:self-auto">
                <template x-for="rng in ['7d', '14d', '30d', 'all']" :key="rng">
                  <button type="button" @click="changeTrajectoryRange(rng)" class="px-2 py-0.5 rounded text-[10px] font-semibold kw-n transition cursor-pointer uppercase kw-rf" :class="trajectoryRange === rng ? 'kw-pri' : 'kw-m'" x-text="rng"></button>
                </template>
              </div>
            </div>

            <div class="relative kw-s p-4 rounded-xl min-h-[190px] flex items-center justify-center">
              <template x-if="isDossierLoading">
                <div class="py-8 text-center space-y-2"><i data-lucide="loader-2" class="w-5 h-5 animate-spin kw-m mx-auto" aria-hidden="true"></i><span class="text-xs kw-m kw-n">Loading trajectory...</span></div>
              </template>
              <template x-if="!isDossierLoading && visibleTrajectoryRows().length === 0"><div class="py-8 text-center text-xs kw-m kw-n">No snapshot history recorded yet.</div></template>
              <template x-if="!isDossierLoading && visibleTrajectoryRows().length === 1"><div class="text-center py-6 space-y-1"><p class="text-xs font-semibold kw-i kw-n">Baseline Recorded</p><p class="text-[11px] kw-m kw-n">Trajectory curves render after the next sync cycle.</p></div></template>
              <template x-if="!isDossierLoading && visibleTrajectoryRows().length >= 2">
                <div class="w-full space-y-2">
                  <div class="flex items-center justify-between text-[10px] kw-n kw-m">
                    <span>Saves max: <strong x-text="formatNumber(cachedTrajectorySvg.savesMax)"></strong></span>
                    <span>Repins max: <strong x-text="formatNumber(cachedTrajectorySvg.repinsMax)"></strong></span>
                  </div>
                  <svg class="w-full h-44 overflow-visible kw-i" viewBox="0 0 600 180" preserveAspectRatio="none" role="img" aria-label="Pin saves and repins trajectory chart">
                    <line x1="0" y1="45" x2="600" y2="45" stroke="#64748b" stroke-dasharray="3" stroke-width="0.7" opacity="0.3"/>
                    <line x1="0" y1="90" x2="600" y2="90" stroke="#64748b" stroke-dasharray="3" stroke-width="0.7" opacity="0.3"/>
                    <line x1="0" y1="135" x2="600" y2="135" stroke="#64748b" stroke-dasharray="3" stroke-width="0.7" opacity="0.3"/>
                    <path :d="cachedTrajectorySvg.savesLine" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"/>
                    <path :d="cachedTrajectorySvg.repinsLine" fill="none" class="stroke-slate-500 dark:stroke-slate-400" stroke-width="2" stroke-dasharray="4 2" stroke-linecap="round"/>
                  </svg>
                </div>
              </template>
            </div>
          </div>

          <div class="pt-1">
            <button type="button" @click="openVisualLens(activeInspectorPin)" class="w-full py-2.5 rounded-xl kw-pri text-xs font-semibold inline-flex items-center justify-center gap-2 kw-rf">
              <i data-lucide="camera" class="w-4 h-4" aria-hidden="true"></i><span>Open Visual Similarity Lens</span>
            </button>
          </div>
    `
  });

  return `  ${pinInspectorDrawerHtml}

${getKeywordsLensAndFolderModalsHtml()}
`;
}
