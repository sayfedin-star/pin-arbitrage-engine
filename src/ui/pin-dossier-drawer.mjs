/**
 * src/ui/pin-dossier-drawer.mjs
 *
 * Shared Calm Slate Monochrome Slide-Over Pin Dossier Drawer Component.
 * Uses neutral Tailwind Slate surfaces, `bg-slate-950/60` backdrop, and
 * routes text decoding through `window.PAE.decodeHtmlEntities()`.
 */

export function renderPinDossierHeader(opts = {}) {
  const {
    iconHtml = '',
    titleHtml = '',
    subtitleHtml = '',
    badgesHtml = '',
    actionsHtml = '',
    closeExpr = '',
    closeLabel = 'Close drawer',
    closeClass = 'p-1.5 rounded-lg hover:bg-slate-200/70 dark:hover:bg-slate-800 text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 transition cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500',
    wrapperClass = 'p-4 sm:p-5 border-b border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-slate-50/80 dark:bg-slate-950/60 shrink-0'
  } = opts;

  const hasSubtitle = Boolean(subtitleHtml);
  const titleBlock = hasSubtitle
    ? `<div class="min-w-0"><div class="flex flex-wrap items-center gap-2">${titleHtml}${badgesHtml}</div>${subtitleHtml}</div>`
    : `<div class="flex flex-wrap items-center gap-2 min-w-0">${titleHtml}${badgesHtml}</div>`;

  const closeButtonHtml = closeExpr
    ? `<button type="button" @click="${closeExpr}" aria-label="${closeLabel}" title="${closeLabel}" class="${closeClass}"><i data-lucide="x" class="w-4 h-4" aria-hidden="true"></i></button>`
    : '';

  return `<div class="${wrapperClass}"><div class="flex items-center gap-3 min-w-0">${iconHtml}${titleBlock}</div><div class="flex flex-wrap items-center gap-1.5 shrink-0">${actionsHtml}${closeButtonHtml}</div></div>`;
}

export function renderPinDossierTextBlock(opts = {}) {
  const {
    title = '',
    badgeText = '',
    badgeClass = 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700',
    iconName = 'file-text',
    iconClass = 'w-4 h-4 text-slate-500 dark:text-slate-400',
    copyExpr = '',
    copyButtonLabel = 'Copy',
    copyButtonLabelExpr = '',
    copyButtonClass = 'px-2 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 text-[10px] font-semibold transition flex items-center space-x-1 cursor-pointer',
    bodyTextExpr = '',
    bodyClass = 'text-xs text-slate-800 dark:text-slate-200 leading-relaxed font-sans bg-white dark:bg-slate-950 p-3 rounded-xl border border-slate-200 dark:border-slate-800',
    bodyHtml = '',
    titleClass = 'text-xs font-semibold uppercase tracking-wider text-slate-700 dark:text-slate-300 font-mono truncate',
    containerClass = 'p-4 rounded-2xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-2'
  } = opts;

  const badgeHtml = badgeText
    ? `<span class="px-1.5 py-0.5 rounded text-[9px] kw-n font-semibold ${badgeClass}">${badgeText}</span>`
    : '';

  const copyHtml = copyExpr
    ? `<button type="button" @click="${copyExpr}" class="${copyButtonClass}"><i data-lucide="copy" class="w-3 h-3" aria-hidden="true"></i>${copyButtonLabelExpr ? `<span x-text="${copyButtonLabelExpr}"></span>` : `<span>${copyButtonLabel}</span>`}</button>`
    : '';

  const decodedTextExpr = bodyTextExpr ? `window.PAE.decodeHtmlEntities(${bodyTextExpr})` : "''";
  const resolvedBodyHtml = bodyHtml || `<p class="${bodyClass}" x-text="${decodedTextExpr}"></p>`;

  return `<div class="${containerClass}"><div class="flex items-center justify-between gap-2"><div class="flex items-center space-x-1.5 min-w-0"><i data-lucide="${iconName}" class="${iconClass} shrink-0" aria-hidden="true"></i><h4 class="${titleClass}">${title}</h4>${badgeHtml}</div>${copyHtml}</div>${resolvedBodyHtml}</div>`;
}

export function renderPinDossierKpiGrid(opts = {}) {
  const {
    title = '',
    items = [],
    gridClass = 'grid grid-cols-3 sm:grid-cols-6 gap-2',
    cardClass = 'p-3 rounded-2xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-center space-y-0.5',
    labelClass = 'text-[10px] font-semibold text-slate-500 dark:text-slate-400 block',
    titleClass = 'text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 font-mono'
  } = opts;

  const cardsHtml = items.map((item) => {
    const valueClass = item.valueClass || 'text-sm sm:text-base font-bold text-slate-900 dark:text-slate-100 font-mono tabular-nums block';
    return `<div class="${cardClass}"><span class="${labelClass}">${item.label}</span><span class="${valueClass}" x-text="${item.valueExpr}"></span>${item.extraHtml || ''}</div>`;
  }).join('');

  if (!title) return `<div class="${gridClass}">${cardsHtml}</div>`;
  return `<div class="space-y-2"><h4 class="${titleClass}">${title}</h4><div class="${gridClass}">${cardsHtml}</div></div>`;
}

export function renderPinDossierAttribution(opts = {}) {
  const {
    dossierExpr = 'dossierData',
    pinExpr = 'activeInspectorPin'
  } = opts;
  const btn = 'px-2 py-0.5 rounded text-[10px] font-semibold kw-btn kw-rf';
  const pill = 'px-1.5 py-0.5 rounded text-[10px] font-semibold kw-p';
  const qpSv = "typeof openCreatorVisualFeed==='function'?openCreatorVisualFeed(a.sv,{pinId:a.id,domain:a.dm}):(window.location.href=a.sv_qp_href)";
  const qpOw = "typeof openCreatorVisualFeed==='function'?openCreatorVisualFeed(a.ow.username,{pinId:a.id,domain:a.dm}):(window.location.href=a.ow_qp_href)";

  return `<div :data-creator-followers="${dossierExpr}?.creator_summary?.follower_count ?? ''" :data-domain-label="${dossierExpr}?.domain_summary?.display_label ?? ''"><template x-for="a in [window.PAE.pinDossierAttribution(${dossierExpr},${pinExpr})]" :key="0"><div class="space-y-2 pt-1"><div class="flex flex-wrap items-center justify-between gap-2 text-xs kw-m"><div class="flex flex-wrap items-center gap-1.5"><span class="text-[10px] uppercase tracking-wider font-semibold">Saved by</span><template x-if="a.av"><img :src="safeUrl(a.av)" alt="" class="w-5 h-5 rounded-full object-cover"></template><span class="font-semibold kw-t" x-text="decodeText(a.sn)"></span><template x-if="a.ps"><span data-testid="drawer-personal-account-badge" class="${pill}">Personal Account</span></template><template x-if="a.fc!=null"><span class="${pill} kw-n" x-text="formatNumber(a.fc)+' followers'"></span></template><template x-if="a.bn"><span>in <span class="font-semibold kw-t" x-text="decodeText(a.bn)"></span></span></template></div><div class="flex flex-wrap items-center gap-1.5"><template x-if="a.sv"><div class="inline-flex items-center gap-1.5"><template x-if="!a.ps"><button type="button" @click="${qpSv}" class="${btn}">Quick Peek 50</button></template><a :href="a.sv_href" :target="a.sv_target" :rel="a.sv_rel" class="${btn}" x-text="a.st?'Creator Studio':'Pinterest'"></a></div></template><template x-if="a.ll"><span class="${pill}">Uploaded by user</span></template><template x-if="!a.ll&&a.dl"><a :href="safeUrl(a.du)" target="_blank" rel="noopener noreferrer" class="kw-t kw-n hover:underline kw-rf rounded" x-text="a.dl"></a></template></div></div><template x-if="a.ho"><div data-testid="drawer-official-domain-owner" class="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-xl kw-em text-xs"><div class="flex flex-wrap items-center gap-1.5 min-w-0"><span class="font-semibold text-[10.5px]">Official Domain Owner · Claimed</span><span class="kw-n font-semibold truncate" x-text="'@'+a.ow.username"></span><template x-if="a.op"><span class="${pill}">Personal Account</span></template></div><div class="flex items-center gap-1.5 shrink-0"><template x-if="!a.op"><button type="button" @click="${qpOw}" class="${btn}">Quick Peek 50</button></template><a :href="a.ow_href" :target="a.ow_target" :rel="a.ow_rel" class="${btn}" x-text="a.ot?'Creator Studio':'Pinterest'"></a></div></div></template></div></template></div>`;
}

export function renderPinDossierDrawer(opts = {}) {
  const {
    showExpr = 'isPinDrawerOpen',
    closeExpr = 'closePinInspector()',
    ariaLabel = 'Pin Deep Dossier',
    overlayClass = 'relative z-50',
    backdropClass = 'fixed inset-0 bg-slate-950/60 backdrop-blur-xs',
    panelClass = 'w-screen max-w-xl md:max-w-2xl bg-white dark:bg-slate-900 border-l border-slate-200 dark:border-slate-800 shadow-2xl flex flex-col h-full overflow-hidden',
    bodyClass = 'flex-1 overflow-y-auto p-5 sm:p-6 space-y-6',
    xDataExpr = '',
    useTransitions = true,
    headerHtml = '',
    bodyHtml = ''
  } = opts;

  const backdropTransitionAttrs = useTransitions ? 'x-transition.opacity' : '';
  const panelTransitionAttrs = useTransitions ? 'x-transition' : '';
  const xDataAttr = xDataExpr ? ` x-data="${xDataExpr}"` : '';

  return `<div${xDataAttr} x-show="${showExpr}" x-cloak class="${overlayClass}" @keydown.escape.window="${closeExpr}"><div x-show="${showExpr}" ${backdropTransitionAttrs} @click="${closeExpr}" class="${backdropClass}"></div><div class="fixed inset-y-0 right-0 max-w-full flex pl-6 sm:pl-16 pointer-events-none"><div x-show="${showExpr}" ${panelTransitionAttrs} class="${panelClass} pointer-events-auto" role="dialog" aria-modal="true" aria-label="${ariaLabel}">${headerHtml}<div class="${bodyClass}">${bodyHtml}</div></div></div></div>`;
}
