/**
 * src/ui/pin-dossier-drawer.mjs
 *
 * Shared Calm Slate Monochrome Slide-Over Pin Dossier Drawer Component.
 * Uses neutral Tailwind Slate surfaces, `bg-slate-950/60` backdrop, and
 * routes text decoding through `window.PAE.decodeHtmlEntities()`.
 */

import { SHARED_MULTI_TENANT_HOSTS_SQL_ARRAY } from '../domain/verified-domain-ownership.mjs';

const SHARED_HOSTS_PIPE = SHARED_MULTI_TENANT_HOSTS_SQL_ARRAY.join('|');

export function renderPinDossierHeader(opts = {}) {
  const {
    iconHtml = '',
    titleHtml = '',
    subtitleHtml = '',
    badgesHtml = '',
    actionsHtml = '',
    closeExpr = '',
    closeLabel = 'Close drawer',
    wrapperClass = 'p-4 sm:p-5 border-b border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-slate-50/80 dark:bg-slate-950/60 shrink-0'
  } = opts;

  const hasSubtitle = Boolean(subtitleHtml);
  const titleBlock = hasSubtitle
    ? `<div class="min-w-0">
            <div class="flex flex-wrap items-center gap-2">
              ${titleHtml}
              ${badgesHtml}
            </div>
            ${subtitleHtml}
          </div>`
    : `<div class="flex flex-wrap items-center gap-2 min-w-0">
            ${titleHtml}
            ${badgesHtml}
          </div>`;

  const closeButtonHtml = closeExpr
    ? `<button type="button" @click="${closeExpr}" aria-label="${closeLabel}" title="${closeLabel}"
                    class="p-1.5 rounded-lg hover:bg-slate-200/70 dark:hover:bg-slate-800 text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 transition cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
              <i data-lucide="x" class="w-4 h-4" aria-hidden="true"></i>
            </button>`
    : '';

  return `<div class="${wrapperClass}">
          <div class="flex items-center gap-3 min-w-0">
            ${iconHtml}
            ${titleBlock}
          </div>
          <div class="flex flex-wrap items-center gap-1.5 shrink-0">
            ${actionsHtml}
            ${closeButtonHtml}
          </div>
        </div>`;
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
    containerClass = 'p-4 rounded-2xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-2'
  } = opts;

  const badgeHtml = badgeText
    ? `<span class="px-1.5 py-0.5 rounded text-[9px] font-mono font-semibold ${badgeClass}">${badgeText}</span>`
    : '';

  const copyHtml = copyExpr
    ? `<button type="button" @click="${copyExpr}" class="${copyButtonClass}">
              <i data-lucide="copy" class="w-3 h-3" aria-hidden="true"></i>
              ${copyButtonLabelExpr ? `<span x-text="${copyButtonLabelExpr}"></span>` : `<span>${copyButtonLabel}</span>`}
            </button>`
    : '';

  const decodedTextExpr = bodyTextExpr
    ? `(typeof window !== 'undefined' && window.PAE && typeof window.PAE.decodeHtmlEntities === 'function' ? window.PAE.decodeHtmlEntities(${bodyTextExpr}) : (${bodyTextExpr} || ''))`
    : "''";
  const resolvedBodyHtml = bodyHtml || `<p class="${bodyClass}" x-text="${decodedTextExpr}"></p>`;

  return `<div class="${containerClass}">
            <div class="flex items-center justify-between gap-2">
              <div class="flex items-center space-x-1.5 min-w-0">
                <i data-lucide="${iconName}" class="${iconClass} shrink-0" aria-hidden="true"></i>
                <h4 class="text-xs font-semibold uppercase tracking-wider text-slate-700 dark:text-slate-300 font-mono truncate">${title}</h4>
                ${badgeHtml}
              </div>
              ${copyHtml}
            </div>
            ${resolvedBodyHtml}
          </div>`;
}

export function renderPinDossierKpiGrid(opts = {}) {
  const {
    title = '',
    items = [],
    gridClass = 'grid grid-cols-3 sm:grid-cols-6 gap-2',
    cardClass = 'p-3 rounded-2xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-center space-y-0.5'
  } = opts;

  const cardsHtml = items.map((item) => {
    const valueClass = item.valueClass || 'text-sm sm:text-base font-bold text-slate-900 dark:text-slate-100 font-mono tabular-nums block';
    return `<div class="${cardClass}">
                <span class="text-[10px] font-semibold text-slate-500 dark:text-slate-400 block">${item.label}</span>
                <span class="${valueClass}" x-text="${item.valueExpr}"></span>
                ${item.extraHtml || ''}
              </div>`;
  }).join('\n');

  if (!title) {
    return `<div class="${gridClass}">
            ${cardsHtml}
          </div>`;
  }

  return `<div class="space-y-2">
            <h4 class="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 font-mono">${title}</h4>
            <div class="${gridClass}">
              ${cardsHtml}
            </div>
          </div>`;
}

export function renderPinDossierAttribution(opts = {}) {
  const {
    dossierExpr = 'dossierData',
    pinExpr = 'activeInspectorPin'
  } = opts;
  const xData = `{_sh:'${SHARED_HOSTS_PIPE}'.split('|'),_isSh:function(m,d){if(d?.domain_summary?.is_shared_host===true)return true;var h=String(m||'').trim().toLowerCase().replace(/^https?:\\/\\//i,'').split(/[/?#]/)[0].replace(/:\\d+$/,'').replace(/\\.+$/,'').replace(/^www\\./,'');if(!h)return false;if(/(?:^|\\.)(?:pinterest\\.[a-z.]+|pinimg\\.[a-z.]+|pin\\.it)$/i.test(h)||this._sh.indexOf(h)!==-1)return true;for(var i=h.indexOf('.');i!==-1;i=h.indexOf('.',i+1))if(this._sh.indexOf(h.slice(i+1))!==-1)return true;return /(?:^|\\.)(?:amazon|blogspot|ebay|pinterest)\\.[a-z]{2,3}(?:\\.[a-z]{2})?$/i.test(h);},_attr:function(d,p){var cs=d?.creator_summary,ds=d?.domain_summary,cr=d?.creative,pm=p?.metadata,pp=pm?.pinner,ll=Boolean(ds?.is_linkless);var dm=ll?'':String(ds?.clean_domain||cr?.clean_domain||p?.clean_domain||p?.domain||'').trim().toLowerCase().replace(/^www\\./,'');var sv=String(cs?.saved_by_username||d?.saved_by_username||cr?.pinner_username||cs?.username||p?.pinner_username||p?.creator_username||pp?.username||'').replace(/^@+/,'').trim();var ps=Boolean(cs?.saved_by_is_personal===true||cs?.is_personal_account===true||d?.saved_by_is_personal===true||p?.saved_by_is_personal===true||p?.is_personal_account===true||pp?.is_personal_account===true);var ro=(ll||this._isSh(dm,d))?null:(cs?.official_domain_owner||ds?.official_domain_owner||d?.official_domain_owner||(ds?.official_owner_username&&ds.official_owner_verified!==false?{username:ds.official_owner_username,full_name:ds.official_owner_full_name||''}:null)||cr?.domain_official_user||cr?.metadata?.domain_official_user||pm?.domain_official_user||null);var ou=(ro&&typeof ro==='object')?String(ro.username||'').replace(/^@+/,'').trim():'';var ow=ou?{username:ou,full_name:String(ro.full_name||ro.display_name||''),is_personal_account:Boolean(ro.is_personal_account)}:null;return {id:String(d?.pin_id||cr?.pin_id||p?.pin_id||'').trim(),dm:dm,sv:sv,sn:cs?.saved_by_display_name||cs?.display_name||pp?.full_name||(sv?'@'+sv:'@creator'),ps:ps,av:cs?.avatar_url||pp?.image_small_url||'',fc:cs?.follower_count??pp?.follower_count??null,bn:cr?.board_name||pm?.board_name||p?.board_name||'',ll:ll,dl:ds?.display_label||p?.domain||'',du:cr?.destination_url||p?.destination_url||'',ow:ow,ho:Boolean(ow&&(!sv||ow.username.toLowerCase()!==sv.toLowerCase()))};}}`;
  const btn = 'px-2 py-0.5 rounded text-[10px] font-sans font-semibold kw-btn kw-rf';
  const qpSv = "typeof openCreatorVisualFeed==='function'?openCreatorVisualFeed(a.sv,{pinId:a.id,domain:a.dm}):(window.location.href=pinDossierHref(a.id,{quick_peek:a.sv}))";
  const qpOw = "typeof openCreatorVisualFeed==='function'?openCreatorVisualFeed(a.ow.username,{pinId:a.id,domain:a.dm}):(window.location.href=pinDossierHref(a.id,{quick_peek:a.ow.username}))";

  return `<div x-data="${xData}"><template x-for="a in [_attr(${dossierExpr},${pinExpr})]" :key="0"><div class="space-y-2 pt-1">
            <div class="flex flex-wrap items-center justify-between text-xs kw-m gap-2 kw-n">
              <div class="flex flex-wrap items-center gap-1.5">
                <span class="text-[10px] uppercase tracking-wider font-semibold">Saved by</span>
                <template x-if="a.av"><img :src="safeUrl(a.av)" alt="" class="w-5 h-5 rounded-full object-cover"></template>
                <span class="font-semibold kw-t" x-text="decodeText(a.sn)"></span>
                <template x-if="a.ps"><span data-testid="drawer-personal-account-badge" class="px-1.5 py-0.5 rounded text-[10px] font-sans font-semibold kw-p">Personal Account</span></template>
                <template x-if="a.fc!=null"><span class="px-1.5 py-0.5 rounded text-[10px] kw-p" x-text="formatNumber(a.fc)+' followers'"></span></template>
                <template x-if="a.bn"><span>in <span class="font-semibold kw-t" x-text="decodeText(a.bn)"></span></span></template>
              </div>
              <div class="flex flex-wrap items-center gap-1.5">
                <template x-if="a.sv"><button type="button" @click="${qpSv}" class="${btn}" title="Quick Peek 50 latest pins">Quick Peek 50</button></template>
                <template x-if="a.sv&&!a.ps"><a :href="creatorProfileHref(a.sv)" class="${btn}">Creator Studio</a></template>
                <template x-if="a.sv&&a.ps"><a :href="externalPinterestProfileUrl(a.sv)" target="_blank" rel="noopener noreferrer" class="${btn}">Pinterest</a></template>
                <template x-if="a.ll"><span class="px-2 py-0.5 rounded-md kw-p text-[11px]">Uploaded by user</span></template>
                <template x-if="!a.ll&&a.dl"><a :href="safeUrl(a.du)" target="_blank" rel="noopener noreferrer" class="kw-t hover:underline inline-flex items-center gap-1 kw-rf rounded"><i data-lucide="globe" class="w-3 h-3" aria-hidden="true"></i><span x-text="a.dl"></span></a></template>
              </div>
            </div>
            <template x-if="a.ho">
              <div data-testid="drawer-official-domain-owner" class="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-xl kw-em text-xs">
                <div class="flex flex-wrap items-center gap-1.5 min-w-0">
                  <span class="font-semibold text-[10.5px]">Official Domain Owner · Claimed</span>
                  <span class="font-mono font-semibold truncate" x-text="'@'+a.ow.username"></span>
                  <template x-if="a.ow.is_personal_account"><span class="px-1.5 py-0.5 rounded text-[10px] font-sans font-semibold kw-p">Personal Account</span></template>
                </div>
                <div class="flex items-center gap-1.5 shrink-0">
                  <button type="button" @click="${qpOw}" class="${btn}">Quick Peek 50</button>
                  <template x-if="!a.ow.is_personal_account"><a :href="creatorProfileHref(a.ow.username)" class="${btn}">Creator Studio</a></template>
                  <a :href="externalPinterestProfileUrl(a.ow.username)" target="_blank" rel="noopener noreferrer" class="${btn}">Pinterest</a>
                </div>
              </div>
            </template>
          </div></template></div>`;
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
    useTransitions = true,
    headerHtml = '',
    bodyHtml = ''
  } = opts;

  const backdropTransitionAttrs = useTransitions
    ? `x-transition:enter="transition-opacity ease-linear duration-300"
         x-transition:enter-start="opacity-0"
         x-transition:enter-end="opacity-100"
         x-transition:leave="transition-opacity ease-linear duration-300"
         x-transition:leave-start="opacity-100"
         x-transition:leave-end="opacity-0"`
    : '';

  const panelTransitionAttrs = useTransitions
    ? `x-transition:enter="transform transition ease-in-out duration-300"
           x-transition:enter-start="translate-x-full"
           x-transition:enter-end="translate-x-0"
           x-transition:leave="transform transition ease-in-out duration-300"
           x-transition:leave-start="translate-x-0"
           x-transition:leave-end="translate-x-full"`
    : '';

  return `<div x-show="${showExpr}" x-cloak class="${overlayClass}" @keydown.escape.window="${closeExpr}">
    <div x-show="${showExpr}"
         ${backdropTransitionAttrs}
         @click="${closeExpr}"
         class="${backdropClass}"></div>

    <div class="fixed inset-y-0 right-0 max-w-full flex pl-6 sm:pl-16 pointer-events-none">
      <div x-show="${showExpr}"
           ${panelTransitionAttrs}
           class="${panelClass} pointer-events-auto" role="dialog" aria-modal="true" aria-label="${ariaLabel}">
        ${headerHtml}
        <div class="${bodyClass}">
          ${bodyHtml}
        </div>
      </div>
    </div>
  </div>`;
}
