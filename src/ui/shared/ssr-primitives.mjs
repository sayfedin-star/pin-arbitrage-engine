/**
 * Shared SSR UI Primitives (`src/ui/shared/ssr-primitives.mjs`)
 *
 * Reusable Calm Slate server-rendered builders for studio shells, table headers,
 * standardized 10|25|50 pagination bars, creator action bars / attribution cards,
 * expandable text clamps, empty states, and dialog backdrops.
 */

import { renderIcon } from './pae-icon.mjs';

export function renderStudioMainOpen(extraClass = '') {
  const cls = `flex-1 min-h-screen p-4 sm:p-6 lg:p-8 space-y-6 max-w-full overflow-x-hidden transition-all duration-300 ease-in-out${extraClass ? ` ${extraClass}` : ''}`;
  return `<main id="main-content" class="${cls}" :class="isSidebarCollapsed ? 'md:!ml-20' : 'md:ml-64 lg:ml-72'">`;
}

export function renderStudioSectionHeader({
  icon = 'layers',
  title = '',
  subtitle = '',
  actionsHtml = '',
  className = ''
} = {}) {
  return `<section class="pae-card p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4${className ? ` ${className}` : ''}">
    <div class="flex items-center space-x-3.5">
      <div class="w-10 h-10 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border pae-border flex items-center justify-center shrink-0">
        ${renderIcon(icon, 'w-5 h-5')}
      </div>
      <div>
        <h2 class="text-lg sm:text-xl font-bold tracking-tight pae-text">${title}</h2>
        ${subtitle ? `<p class="text-xs pae-muted mt-0.5">${subtitle}</p>` : ''}
      </div>
    </div>
    ${actionsHtml ? `<div class="flex flex-wrap items-center gap-2">${actionsHtml}</div>` : ''}
  </section>`;
}

export function renderStudioTh({
  label = '',
  align = 'left',
  className = '',
  clickExpr = '',
  sortIconExpr = '',
  extraAttrs = ''
} = {}) {
  const alignCls = align === 'right' ? ' text-right' : (align === 'center' ? ' text-center' : ' text-left');
  const attrs = extraAttrs ? ` ${extraAttrs.trim()}` : '';
  if (clickExpr) {
    const justifyCls = align === 'right' ? 'justify-end' : (align === 'center' ? 'justify-center' : 'justify-start');
    return `<th class="pae-th${alignCls}${className ? ` ${className}` : ''}"${attrs}><button type="button" @click="${clickExpr}" class="inline-flex items-center gap-1 ${justifyCls} hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer"><span>${label}</span>${sortIconExpr ? `<span class="pae-num text-[10px]" x-text="${sortIconExpr}"></span>` : ''}</button></th>`;
  }
  return `<th class="pae-th${alignCls}${className ? ` ${className}` : ''}"${attrs}>${label}</th>`;
}

export function renderPaginationBar({
  showExpr = '',
  summaryExpr = '',
  pageExpr = 'page',
  totalPagesExpr = 'totalPages',
  pagePrefix = '',
  prevClick = '',
  nextClick = '',
  prevLabel = 'Previous',
  limitModel = '',
  limitChange = '',
  limitAriaLabel = 'Rows per page',
  limits = [10, 25, 50],
  className = 'px-5 py-3 border-t pae-border bg-slate-50 dark:bg-slate-950/60'
} = {}) {
  const showAttr = showExpr ? ` x-show="${showExpr}"` : '';
  const limitSelect = limitModel
    ? `<select x-model.number="${limitModel}"${limitChange ? ` @change="${limitChange}"` : ''} aria-label="${limitAriaLabel}" class="pae-input h-7 rounded-lg px-2 text-xs font-semibold cursor-pointer">${limits.map((n) => `<option value="${n}">${n} / page</option>`).join('')}</select>`
    : '';
  const pageTextExpr = pagePrefix ? `'${pagePrefix}' + ${pageExpr} + ' / ' + ${totalPagesExpr}` : `${pageExpr} + ' / ' + ${totalPagesExpr}`;
  return `<div${showAttr} class="flex flex-wrap items-center justify-between gap-2 text-xs pae-muted${className ? ` ${className}` : ''}">
    <span class="pae-num"${summaryExpr ? ` x-text="${summaryExpr}"` : ''}></span>
    <div class="flex items-center gap-2">
      ${limitSelect}
      <button type="button" @click="${prevClick}" :disabled="${pageExpr} <= 1" class="pae-btn rounded-lg px-3 py-1 font-semibold disabled:opacity-40">${prevLabel}</button>
      <span class="pae-num text-slate-700 dark:text-slate-300" x-text="${pageTextExpr}"></span>
      <button type="button" @click="${nextClick}" :disabled="${pageExpr} >= ${totalPagesExpr}" class="pae-btn rounded-lg px-3 py-1 font-semibold disabled:opacity-40">Next</button>
    </div>
  </div>`;
}

export function renderEmptyState({
  icon = 'inbox',
  title = 'No results yet',
  subtitle = '',
  actionHtml = '',
  className = ''
} = {}) {
  return `<div class="p-8 text-center space-y-2.5${className ? ` ${className}` : ''}">
    <div class="w-10 h-10 mx-auto rounded-xl bg-slate-100 dark:bg-slate-800 border pae-border flex items-center justify-center pae-muted">
      ${renderIcon(icon, 'w-5 h-5')}
    </div>
    <div class="text-sm font-semibold pae-text">${title}</div>
    ${subtitle ? `<p class="text-xs pae-muted max-w-md mx-auto">${subtitle}</p>` : ''}
    ${actionHtml ? `<div class="pt-1">${actionHtml}</div>` : ''}
  </div>`;
}

/**
 * Shared Zero-404 Creator Action Bar (Quick Peek 50, + Track Creator, + Watchlist, Creator Studio / Pinterest).
 * Enforces single-root `<template x-if>` elements and WCAG-AA keyboard focus rings.
 */
export function renderCreatorActionBar({
  handleExpr = "''",
  isPersonalExpr = 'false',
  isTrackedExpr = 'false',
  canStudioExpr = '',
  isWatchlistedExpr = 'false',
  watchlistBusyExpr = 'false',
  quickPeekClick = '',
  trackClick = '',
  watchlistClick = '',
  studioHrefExpr = '',
  externalHrefExpr = '',
  btnClass = 'pae-btn px-2.5 py-1 rounded-lg text-[11px] font-semibold',
  primaryBtnClass = 'pae-btn-pri px-2.5 py-1 rounded-lg text-[11px]',
  trackTestId = '',
  watchlistTestId = '',
  className = 'flex items-center gap-1.5 flex-wrap justify-end'
} = {}) {
  const studioCheck = canStudioExpr || `(!(${isPersonalExpr}) && (${isTrackedExpr}))`;
  const studioHref = studioHrefExpr || `(window.PAE?.nav?.creatorHref ? window.PAE.nav.creatorHref(${handleExpr}, { tracked: true, is_personal_account: false }) : ('/creators/@' + encodeURIComponent(${handleExpr})))`;
  const externalHref = externalHrefExpr || `(window.PAE?.nav?.creatorHref ? window.PAE.nav.creatorHref(${handleExpr}, { external: true }) : ('https://www.pinterest.com/' + encodeURIComponent(${handleExpr}) + '/'))`;
  const trackAttr = trackTestId ? ` data-testid="${trackTestId}"` : '';
  const wlAttr = watchlistTestId ? ` data-testid="${watchlistTestId}"` : '';

  const quickPeekBtn = quickPeekClick
    ? `<template x-if="!(${isPersonalExpr})"><button type="button" @click="${quickPeekClick}" title="Quick Peek 50 latest pins" class="${btnClass}">${renderIcon('grid-2x2', 'w-3 h-3 shrink-0')}<span>Quick Peek 50</span></button></template>`
    : '';
  const trackBtn = trackClick
    ? `<template x-if="!(${isPersonalExpr}) && !(${isTrackedExpr})"><button type="button"${trackAttr} @click="${trackClick}" class="${primaryBtnClass}">+ Track Creator</button></template>`
    : '';
  const wlBtn = watchlistClick
    ? `<template x-if="!(${isPersonalExpr}) || (${isWatchlistedExpr})"><button type="button"${wlAttr} @click="${watchlistClick}" :disabled="${watchlistBusyExpr}" :aria-pressed="(${isWatchlistedExpr}) ? 'true' : 'false'" :class="(${isWatchlistedExpr}) ? '${primaryBtnClass}' : '${btnClass}'" class="disabled:opacity-50" x-text="(${watchlistBusyExpr}) ? 'Saving...' : ((${isWatchlistedExpr}) ? 'Watching' : '+ Watchlist')"></button></template>`
    : '';

  return `<div class="${className}">
    ${quickPeekBtn}
    ${trackBtn}
    ${wlBtn}
    <template x-if="${studioCheck}"><a :href="${studioHref}" class="${btnClass}"><span>Creator Studio</span>${renderIcon('arrow-up-right', 'w-3 h-3 shrink-0')}</a></template>
    <template x-if="!(${studioCheck})"><a :href="${externalHref}" target="_blank" rel="noopener noreferrer" class="${btnClass}"><span>Pinterest</span>${renderIcon('external-link', 'w-3 h-3 shrink-0')}</a></template>
  </div>`;
}

/**
 * Shared Creator Attribution Card builder for Saved By, Origin Creator, and Official Domain Owner roles.
 */
export function renderCreatorAttributionCard({
  roleLabel = 'Creator',
  roleBadgeClass = 'pae-badge text-[10px] font-semibold',
  avatarExpr = '',
  displayNameExpr = "''",
  handleExpr = "''",
  badgesHtml = '',
  metaHtml = '',
  actionBarHtml = '',
  bodyHtml = '',
  containerClass = 'pae-panel p-3.5 space-y-2.5 text-xs',
  testId = ''
} = {}) {
  const testAttr = testId ? ` data-testid="${testId}"` : '';
  const avatarSlot = avatarExpr
    ? `<div class="shrink-0">
        <template x-if="${avatarExpr}"><img :src="safeUrl(${avatarExpr})" :alt="${displayNameExpr}" loading="lazy" class="w-9 h-9 rounded-full object-cover border pae-border bg-slate-100 dark:bg-slate-800" /></template>
        <template x-if="!(${avatarExpr})"><div class="w-9 h-9 rounded-full border pae-border bg-slate-100 dark:bg-slate-800 pae-muted font-semibold text-xs flex items-center justify-center uppercase" x-text="((${handleExpr}) || '?').slice(0, 1)"></div></template>
      </div>`
    : '';
  const normNameExpr = `String((${displayNameExpr}) ?? '').trim().replace(/^@+/, '').toLowerCase()`;
  const normHandleExpr = `String((${handleExpr}) ?? '').trim().replace(/^@+/, '').toLowerCase()`;
  const cleanHandleExpr = `String((${handleExpr}) ?? '').trim().replace(/^@+/, '')`;
  const showHandleExpr = `(${normHandleExpr}) !== '' && (${normNameExpr}) !== (${normHandleExpr})`;
  return `<div${testAttr} class="${containerClass}">
    <div class="flex items-start justify-between gap-3 flex-wrap">
      <div class="flex items-center gap-2.5 min-w-0">
        ${avatarSlot}
        <div class="min-w-0 space-y-1">
          <div class="flex items-center gap-1.5 flex-wrap">
            <span class="${roleBadgeClass}">${roleLabel}</span>
            ${badgesHtml}
          </div>
          <div class="flex items-center gap-2 flex-wrap text-[11px]">
            <span class="font-semibold pae-text truncate" x-text="${displayNameExpr}"></span>
            <template x-if="${showHandleExpr}"><span class="font-mono pae-muted" x-text="'@' + (${cleanHandleExpr})"></span></template>
            ${metaHtml}
          </div>
        </div>
      </div>
      ${actionBarHtml ? `<div class="shrink-0">${actionBarHtml}</div>` : ''}
    </div>
    ${bodyHtml}
  </div>`;
}

const LINE_CLAMP_CLASSES = Object.freeze({
  1: 'line-clamp-1',
  2: 'line-clamp-2',
  3: 'line-clamp-3',
  4: 'line-clamp-4',
  5: 'line-clamp-5',
  6: 'line-clamp-6'
});

/**
 * Reusable expandable text clamp (`See more` / `See less`) using Tailwind `line-clamp-*`.
 */
export function renderExpandableTextClamp({
  textExpr = "''",
  lines = 3,
  threshold = 180,
  showToggleExpr = '',
  stateVar = 'expanded',
  className = 'text-xs text-slate-600 dark:text-slate-300 leading-relaxed',
  buttonClass = 'mt-1 text-[11px] font-semibold text-slate-700 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white underline cursor-pointer rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400'
} = {}) {
  const safeLines = Math.max(1, Math.min(6, Math.round(Number(lines) || 3)));
  const clampClass = LINE_CLAMP_CLASSES[safeLines] || 'line-clamp-3';
  const safeThreshold = Math.max(20, Math.round(Number(threshold) || 180));
  const toggleShow = showToggleExpr || `String(${textExpr} || '').length > ${safeThreshold}`;
  return `<div x-data="{ ${stateVar}: false }">
    <p class="${className}" :class="${stateVar} ? '' : '${clampClass}'" x-text="${textExpr}"></p>
    <button type="button" x-show="${toggleShow}" x-cloak @click="${stateVar} = !${stateVar}" :aria-expanded="${stateVar} ? 'true' : 'false'" class="${buttonClass}" x-text="${stateVar} ? 'See less' : 'See more'"></button>
  </div>`;
}
