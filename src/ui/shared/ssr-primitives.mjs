/**
 * Shared SSR UI Primitives (`src/ui/shared/ssr-primitives.mjs`)
 *
 * Reusable Calm Slate server-rendered builders for studio shells, table headers,
 * standardized 10|25|50|100 pagination bars, empty states, and dialog backdrops.
 */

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
        <i data-lucide="${icon}" class="w-5 h-5" aria-hidden="true"></i>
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
  limits = [10, 25, 50, 100],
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
      <i data-lucide="${icon}" class="w-5 h-5" aria-hidden="true"></i>
    </div>
    <div class="text-sm font-semibold pae-text">${title}</div>
    ${subtitle ? `<p class="text-xs pae-muted max-w-md mx-auto">${subtitle}</p>` : ''}
    ${actionHtml ? `<div class="pt-1">${actionHtml}</div>` : ''}
  </div>`;
}
