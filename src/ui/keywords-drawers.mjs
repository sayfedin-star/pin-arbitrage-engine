/**
 * src/ui/keywords-drawers.mjs
 *
 * Keyword Slide-Over Pin Dossier Drawer, Visual Similarity Lens & Create Campaign Modal.
 */

import {
  renderPinDossierDrawer,
  renderPinDossierHeader,
  renderPinDossierAttribution,
  renderPinDossierTextBlock,
  renderPinDossierKpiGrid
} from './pin-dossier-drawer.mjs';
import { getKeywordsLensAndFolderModalsHtml } from './keywords/keywords-lens-modals.mjs';

const COPY_BTN = 'px-2 py-1 rounded-lg text-[11px] font-medium kw-btn kw-rf';
const HDR_NAV = 'inline-flex items-center justify-center w-7 h-7 rounded-lg kw-btn disabled:opacity-40 kw-rf';
const TEXT_TITLE = 'text-xs font-semibold uppercase tracking-wider kw-t kw-n truncate';
const TEXT_COPY = 'px-2 py-1 rounded-lg kw-btn text-[10px] font-semibold inline-flex items-center gap-1 kw-rf';

export function getKeywordDrawersAndModalsHtml() {
  const pinInspectorHeaderHtml = renderPinDossierHeader({
    wrapperClass: 'p-4 sm:p-5 border-b kw-b flex flex-col sm:flex-row sm:items-center justify-between gap-3 kw-w shrink-0',
    closeClass: 'p-1.5 rounded-lg kw-ico shrink-0 kw-rf',
    badgesHtml: `<template x-if="_p()?.is_displaced||(!_p()?.rank_position&&_p()?.last_known_rank)">
              <div class="flex items-center gap-1.5">
                <span class="px-2 py-0.5 rounded-lg kw-p kw-n font-semibold text-xs" x-text="'#'+(_p()?.catalog_rank||'—')+' Vault'"></span>
                <span class="px-2 py-0.5 rounded-lg kw-w kw-m kw-n text-xs" x-text="'Was #'+(_p()?.last_known_rank||'?')"></span>
              </div>
            </template>
            <template x-if="!_p()?.is_displaced&&_p()?.rank_position">
              <span class="px-2 py-0.5 rounded-lg kw-pri kw-n font-semibold text-xs" x-text="'#'+_p().rank_position"></span>
            </template>
            <h3 class="text-sm font-semibold kw-i uppercase tracking-wider kw-n">Pin Deep Dossier</h3>
            <span class="px-2 py-0.5 rounded-lg text-[10px] kw-n font-semibold border" :class="getPinMethodBadgeClass(_p())" x-text="getCanonicalPinFormat(_p(),'title')"></span>`,
    actionsHtml: `<a :href="getPinDossierUrl(_p())" class="px-2.5 py-1 rounded-lg text-[11px] font-semibold kw-pri inline-flex items-center gap-1 kw-rf"><i data-lucide="external-link" class="w-3 h-3" aria-hidden="true"></i><span>Full Dossier</span></a>
            <button type="button" @click="copyToClipboard(_p()?.pin_id,'Copied Pin ID: '+_p()?.pin_id)" class="${COPY_BTN}" title="Copy Pin ID">ID</button>
            <button type="button" @click="copyToClipboard('https://www.pinterest.com/pin/'+_p()?.pin_id+'/','Copied URL')" class="${COPY_BTN}" title="Copy URL">URL</button>
            <button type="button" @click="copyToClipboard(_p()?.title||'','Copied Title')" class="${COPY_BTN}" title="Copy Title">Title</button>
            <div class="flex items-center gap-1 border-l kw-b pl-1.5 ml-1">
              <button type="button" @click="prevInspectorPin()" :disabled="activeInspectorPinIndex<=0" aria-label="Previous pin" class="${HDR_NAV}"><i data-lucide="chevron-left" class="w-3.5 h-3.5" aria-hidden="true"></i></button>
              <button type="button" @click="nextInspectorPin()" aria-label="Next pin" class="${HDR_NAV}"><i data-lucide="chevron-right" class="w-3.5 h-3.5" aria-hidden="true"></i></button>
              <a :href="'https://www.pinterest.com/pin/'+_p()?.pin_id+'/'" target="_blank" rel="noopener noreferrer" aria-label="Open pin on Pinterest" class="inline-flex items-center justify-center w-7 h-7 rounded-lg kw-pri kw-rf"><i data-lucide="arrow-up-right" class="w-3.5 h-3.5" aria-hidden="true"></i></a>
            </div>`,
    closeExpr: 'closePinInspector()',
    closeLabel: 'Close Pin Deep Dossier'
  });

  const pinInspectorSeoAltBlock = renderPinDossierTextBlock({
    title: 'Pinterest SEO Alt Text',
    badgeText: 'Alt',
    badgeClass: 'kw-p',
    iconName: 'file-text',
    iconClass: 'w-4 h-4 kw-m',
    titleClass: TEXT_TITLE,
    copyExpr: "copyToClipboard(_c()?.alt_text||_p()?.seo_alt_text||'','Copied Alt Text')",
    copyButtonLabel: 'Copy',
    copyButtonClass: TEXT_COPY,
    containerClass: 'p-4 rounded-xl kw-w space-y-2',
    bodyClass: 'text-xs kw-i leading-relaxed kw-s p-3 rounded-lg',
    bodyTextExpr: "dossierData?.creative?.alt_text||_p()?.seo_alt_text||(isDossierLoading?'Loading...':'No SEO Alt Text captured.')"
  });

  const pinInspectorDescBlock = renderPinDossierTextBlock({
    title: 'Pin Description',
    badgeText: 'Body',
    badgeClass: 'kw-p',
    iconName: 'align-left',
    iconClass: 'w-4 h-4 kw-m',
    titleClass: TEXT_TITLE,
    copyExpr: "copyToClipboard(_c()?.description||_p()?.description||_p()?.metadata?.description||'','Copied Description')",
    copyButtonLabel: 'Copy',
    copyButtonClass: TEXT_COPY,
    containerClass: 'p-4 rounded-xl kw-w space-y-2',
    bodyClass: 'text-xs kw-i leading-relaxed kw-s p-3 rounded-lg',
    bodyTextExpr: "dossierData?.creative?.description||_p()?.description||_p()?.metadata?.description||(isDossierLoading?'Loading...':'No description captured.')"
  });

  const kpiValCls = 'text-sm font-bold kw-i kw-n block';
  const pinInspectorKpiGridHtml = renderPinDossierKpiGrid({
    title: 'Performance Metrics',
    titleClass: 'text-xs font-semibold uppercase tracking-wider kw-m kw-n',
    labelClass: 'text-[10px] font-semibold kw-m block',
    cardClass: 'p-3 rounded-xl kw-w text-center space-y-0.5',
    items: [
      {
        label: 'Total Saves',
        valueExpr: 'formatNumber(_c()?.save_count??_p()?.save_count??_p()?.metadata?.raw_saves)',
        valueClass: kpiValCls,
        extraHtml: `<template x-if="(_c()?.delta_saves_24h||0)>0"><span class="text-[10px] font-semibold text-emerald-700 dark:text-emerald-400 kw-n block" x-text="'+'+_c().delta_saves_24h+' 24h'"></span></template><template x-if="_c()?.url_global_saves!=null||_p()?.url_global_saves!=null"><span class="text-[9px] kw-m kw-n block truncate" x-text="formatNumber(_c()?.url_global_saves??_p()?.url_global_saves)+' url'"></span></template>`
      },
      {
        label: 'Repins',
        valueExpr: 'formatNumber(_c()?.repin_count??_p()?.repin_count)',
        valueClass: kpiValCls,
        extraHtml: `<template x-if="(_c()?.delta_repins_24h||0)>0"><span class="text-[10px] font-semibold text-emerald-700 dark:text-emerald-400 kw-n block" x-text="'+'+_c().delta_repins_24h+' 24h'"></span></template>`
      },
      { label: 'Comments', valueExpr: "_c()?.comment_count??_p()?.comment_count??'—'", valueClass: kpiValCls },
      { label: 'Shares', valueExpr: 'formatNumber(dossierData?.creative?.share_count??_p()?.share_count)', valueClass: kpiValCls },
      { label: 'Velocity', valueExpr: 'formatVelocitySafe(_c()?.daily_save_velocity??_p()?.daily_save_velocity)', valueClass: kpiValCls },
      { label: 'Reactions', valueExpr: 'formatNumber(_c()?.reaction_count??_p()?.reaction_count)', valueClass: kpiValCls }
    ]
  });

  const pinInspectorDrawerHtml = renderPinDossierDrawer({
    showExpr: 'isPinDrawerOpen',
    closeExpr: 'closePinInspector()',
    ariaLabel: 'Pin Deep Dossier',
    xDataExpr: '{_p(){return activeInspectorPin},_c(){return dossierData?.creative}}',
    backdropClass: 'fixed inset-0 bg-slate-950/60 backdrop-blur-xs',
    panelClass: 'w-screen max-w-xl md:max-w-2xl kw-s border-l shadow-2xl flex flex-col h-full overflow-hidden',
    headerHtml: pinInspectorHeaderHtml,
    bodyHtml: `
          <div class="space-y-3">
            <template x-if="_c()?.image_url||_p()?.image_url">
              <div class="rounded-xl overflow-hidden kw-w max-h-96 flex items-center justify-center relative">
                <img :src="resolvePinImageUrl(dossierData?.creative?.image_url || activeInspectorPin?.image_url, '474x')" alt="" loading="lazy" class="w-full max-h-96 object-contain" onerror="window.handlePinImgError&&window.handlePinImgError(this)">
                <div class="absolute top-3 right-3">
                  <button type="button" @click="downloadHdAsset(_c()?.image_url||_p()?.image_url,_p()?.pin_id)" class="px-2.5 py-1 rounded-lg bg-slate-900/90 hover:bg-slate-900 text-white text-[10px] kw-n font-semibold inline-flex items-center gap-1 cursor-pointer kw-rf"><i data-lucide="download" class="w-3 h-3" aria-hidden="true"></i><span>Download HD</span></button>
                </div>
                <template x-if="_c()?.dominant_color">
                  <div class="absolute bottom-3 right-3 px-2 py-1 rounded-lg bg-slate-950/80 text-[10px] kw-n text-white flex items-center gap-1.5">
                    <span class="w-2.5 h-2.5 rounded-full" :style="{backgroundColor:safeColor(_c().dominant_color,'#64748b')}"></span>
                    <span x-text="_c().dominant_color"></span>
                  </div>
                </template>
              </div>
            </template>

            <h3 class="text-base sm:text-lg font-bold kw-i leading-snug" x-text="decodeText(_c()?.title||_p()?.title||'Untitled Pin')"></h3>

            ${renderPinDossierAttribution({ dossierExpr: 'dossierData', pinExpr: '_p()' })}

            <div class="flex flex-wrap items-center gap-2 pt-2 border-t kw-b kw-n text-[11px]">
              <div class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border font-semibold" :class="getPinMethodBadgeClass(_p())">
                <span class="kw-m font-normal">Method:</span><span x-text="getPinMethod(_p())"></span>
              </div>
              <div class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg kw-p">
                <span class="kw-m">Created:</span><span class="font-semibold kw-i" x-text="formatPinCreated(_p())"></span>
                <template x-if="formatPinAge(_p())"><span class="text-[10px] kw-m" x-text="'('+formatPinAge(_p())+')'"></span></template>
              </div>
              <template x-if="dossierData?.seo?.is_indexed_google!==undefined">
                <div class="px-2.5 py-1 rounded-lg font-semibold kw-p"><span x-text="dossierData.seo.is_indexed_google?'Google Indexed':'Google Noindex'"></span></div>
              </template>
            </div>
          </div>

          <template x-if="shouldShowInspectorSeoAlt()">
            ${pinInspectorSeoAltBlock}
          </template>

          ${pinInspectorDescBlock}

          <div class="space-y-2.5">
            <div class="flex items-center justify-between">
              <h4 class="text-xs font-semibold uppercase tracking-wider kw-t kw-n">Annotations &amp; SEO Keywords</h4>
              <button type="button" @click="copyAllInspectorTags()" class="px-2.5 py-1 rounded-lg kw-act text-[11px] font-semibold inline-flex items-center gap-1 kw-rf"><i data-lucide="copy" class="w-3 h-3" aria-hidden="true"></i><span>Copy All</span></button>
            </div>
            <div class="flex flex-wrap gap-1.5">
              <template x-for="tag in getInspectorAnnotations()" :key="tag">
                <button type="button" @click="copyToClipboard(tag,'Copied keyword: '+tag)" class="px-2.5 py-1 rounded-lg kw-btn text-xs font-medium inline-flex items-center gap-1 kw-rf"><span x-text="decodeText(tag)"></span><i data-lucide="copy" class="w-2.5 h-2.5 opacity-50" aria-hidden="true"></i></button>
              </template>
            </div>
          </div>

          ${pinInspectorKpiGridHtml}

          <div class="p-4 rounded-xl kw-w space-y-3">
            <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-2 border-b kw-b">
              <div><h4 class="text-xs font-semibold uppercase tracking-wider kw-i kw-n">Performance Trajectory</h4><p class="text-[11px] kw-m">Saves &amp; repins history</p></div>
              <div class="flex items-center p-1 rounded-lg kw-s gap-1 self-start sm:self-auto">
                <template x-for="rng in ['7d','14d','30d','all']" :key="rng">
                  <button type="button" @click="changeTrajectoryRange(rng)" class="px-2 py-0.5 rounded text-[10px] font-semibold kw-n uppercase cursor-pointer kw-rf" :class="trajectoryRange===rng?'kw-pri':'kw-m'" x-text="rng"></button>
                </template>
              </div>
            </div>

            <div class="relative kw-s p-4 rounded-xl min-h-[190px] flex items-center justify-center">
              <template x-if="isDossierLoading"><div class="py-8 text-center space-y-2"><i data-lucide="loader-2" class="w-5 h-5 animate-spin kw-m mx-auto" aria-hidden="true"></i><span class="text-xs kw-m kw-n">Loading trajectory...</span></div></template>
              <template x-if="!isDossierLoading&&visibleTrajectoryRows().length===0"><div class="py-8 text-center text-xs kw-m kw-n">No snapshot history yet.</div></template>
              <template x-if="!isDossierLoading&&visibleTrajectoryRows().length===1"><div class="text-center py-6 space-y-1"><p class="text-xs font-semibold kw-i kw-n">Baseline Recorded</p><p class="text-[11px] kw-m kw-n">Curves render after the next sync.</p></div></template>
              <template x-if="!isDossierLoading&&visibleTrajectoryRows().length>=2">
                <div class="w-full space-y-2">
                  <div class="flex items-center justify-between text-[10px] kw-n kw-m">
                    <span>Saves max: <strong x-text="formatNumber(cachedTrajectorySvg.savesMax)"></strong></span>
                    <span>Repins max: <strong x-text="formatNumber(cachedTrajectorySvg.repinsMax)"></strong></span>
                  </div>
                  <svg class="w-full h-44 overflow-visible kw-i" viewBox="0 0 600 180" preserveAspectRatio="none" role="img" aria-label="Pin saves and repins trajectory chart">
                    <path d="M0 45H600M0 90H600M0 135H600" stroke="#64748b" stroke-dasharray="3" stroke-width=".7" opacity=".3"/>
                    <path :d="cachedTrajectorySvg.savesLine" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"/>
                    <path :d="cachedTrajectorySvg.repinsLine" fill="none" class="stroke-slate-500 dark:stroke-slate-400" stroke-width="2" stroke-dasharray="4 2" stroke-linecap="round"/>
                  </svg>
                </div>
              </template>
            </div>
          </div>

          <div class="pt-1">
            <button type="button" @click="openVisualLens(_p())" class="w-full py-2.5 rounded-xl kw-pri text-xs font-semibold inline-flex items-center justify-center gap-2 kw-rf"><i data-lucide="camera" class="w-4 h-4" aria-hidden="true"></i><span>Visual Similarity Lens</span></button>
          </div>
    `
  });

  return `  ${pinInspectorDrawerHtml}

${getKeywordsLensAndFolderModalsHtml()}
`;
}
