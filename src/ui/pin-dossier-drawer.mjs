/**
 * src/ui/pin-dossier-drawer.mjs
 *
 * Shared Calm Slate Monochrome Slide-Over Pin Dossier Drawer Component.
 * Uses neutral Tailwind Slate surfaces, `bg-slate-950/60` backdrop, and
 * routes text decoding through `window.PAE.decodeHtmlEntities()`.
 */

import { SHARED_MULTI_TENANT_HOSTS_SQL_ARRAY } from '../domain/verified-domain-ownership.mjs';

const REGIONAL_REDUNDANT_RE = /^(?:(?:amazon|blogspot|ebay|pinterest)\.com|pin\.it|my\.canva\.site)$/;
const SHARED_HOSTS_PIPE = SHARED_MULTI_TENANT_HOSTS_SQL_ARRAY
  .filter((h) => !REGIONAL_REDUNDANT_RE.test(h))
  .map((h) => (h.endsWith('.com') ? `${h.slice(0, -4)}~` : h))
  .join('|');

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
                    class="${closeClass}">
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
    titleClass = 'text-xs font-semibold uppercase tracking-wider text-slate-700 dark:text-slate-300 font-mono truncate',
    containerClass = 'p-4 rounded-2xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-2'
  } = opts;

  const badgeHtml = badgeText
    ? `<span class="px-1.5 py-0.5 rounded text-[9px] kw-n font-semibold ${badgeClass}">${badgeText}</span>`
    : '';

  const copyHtml = copyExpr
    ? `<button type="button" @click="${copyExpr}" class="${copyButtonClass}">
              <i data-lucide="copy" class="w-3 h-3" aria-hidden="true"></i>
              ${copyButtonLabelExpr ? `<span x-text="${copyButtonLabelExpr}"></span>` : `<span>${copyButtonLabel}</span>`}
            </button>`
    : '';

  const decodedTextExpr = bodyTextExpr ? `window.PAE.decodeHtmlEntities(${bodyTextExpr})` : "''";
  const resolvedBodyHtml = bodyHtml || `<p class="${bodyClass}" x-text="${decodedTextExpr}"></p>`;

  return `<div class="${containerClass}">
            <div class="flex items-center justify-between gap-2">
              <div class="flex items-center space-x-1.5 min-w-0">
                <i data-lucide="${iconName}" class="${iconClass} shrink-0" aria-hidden="true"></i>
                <h4 class="${titleClass}">${title}</h4>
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
    cardClass = 'p-3 rounded-2xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-center space-y-0.5',
    labelClass = 'text-[10px] font-semibold text-slate-500 dark:text-slate-400 block',
    titleClass = 'text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 font-mono'
  } = opts;

  const cardsHtml = items.map((item) => {
    const valueClass = item.valueClass || 'text-sm sm:text-base font-bold text-slate-900 dark:text-slate-100 font-mono tabular-nums block';
    return `<div class="${cardClass}">
                <span class="${labelClass}">${item.label}</span>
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
            <h4 class="${titleClass}">${title}</h4>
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
  const xData = `{_sh:'|${SHARED_HOSTS_PIPE}|',_isSh(m,d){if(d?.domain_summary?.is_shared_host)return true;var h=String(m||'').trim().toLowerCase().replace(/^https?:\\/\\//,'').split(/[/?#:]/)[0].replace(/^www\\.|\\.+$/g,'');if(!h)return false;if(/(?:^|\\.)(?:(?:amazon|blogspot|ebay|pinterest)\\.[a-z]{2,3}(?:\\.[a-z]{2})?|pinterest\\.[a-z.]+|pinimg\\.[a-z.]+|pin\\.it)$/.test(h))return true;while(h){if(this._sh.includes('|'+h.replace(/\\.com$/,'~')+'|'))return true;var i=h.indexOf('.');h=i<0?'':h.slice(i+1)}return false},_go(id,u){window.location.href=pinDossierHref(id,{quick_peek:u})},_pr(u,p){return p?externalPinterestProfileUrl(u):creatorProfileHref(u)},_attr(d,p){var cs=d?.creator_summary||{},ds=d?.domain_summary||{},cr=d?.creative||{},pm=p?.metadata||{},pp=pm.pinner||{},cl=v=>String(v||'').replace(/^@+/,'').trim(),ll=!!ds.is_linkless,dm=ll?'':String(ds.clean_domain||cr.clean_domain||p?.clean_domain||p?.domain||'').trim().toLowerCase().replace(/^www\\./,''),sv=cl(cs.saved_by_username||d?.saved_by_username||cr.pinner_username||cs.username||p?.pinner_username||p?.creator_username||pp.username),ps=!!(cs.saved_by_is_personal||cs.is_personal_account||d?.saved_by_is_personal||p?.saved_by_is_personal||p?.is_personal_account||pp.is_personal_account),ro=(ll||this._isSh(dm,d))?null:(cs.official_domain_owner||ds.official_domain_owner||d?.official_domain_owner||(ds.official_owner_username&&ds.official_owner_verified!==false?{username:ds.official_owner_username,full_name:ds.official_owner_full_name||''}:null)||cr.domain_official_user||cr.metadata?.domain_official_user||pm.domain_official_user),ou=ro&&typeof ro==='object'?cl(ro.username):'',ow=ou?{username:ou,full_name:String(ro.full_name||ro.display_name||''),is_personal_account:!!ro.is_personal_account}:null;return{id:String(d?.pin_id||cr.pin_id||p?.pin_id||'').trim(),dm,sv,sn:cs.saved_by_display_name||cs.display_name||pp.full_name||(sv?'@'+sv:'@creator'),ps,av:cs.avatar_url||pp.image_small_url||'',fc:d?.creator_summary?.follower_count??pp.follower_count??null,bn:cr.board_name||pm.board_name||p?.board_name||'',ll,dl:d?.domain_summary?.display_label||p?.domain||'',du:cr.destination_url||p?.destination_url||'',ow,op:!!ow?.is_personal_account,ho:!!(ow&&(!sv||ow.username.toLowerCase()!==sv.toLowerCase()))}}}`;
  const btn = 'px-2 py-0.5 rounded text-[10px] font-semibold kw-btn kw-rf';
  const pill = 'px-1.5 py-0.5 rounded text-[10px] font-semibold kw-p';
  const qpSv = "typeof openCreatorVisualFeed==='function'?openCreatorVisualFeed(a.sv,{pinId:a.id,domain:a.dm}):_go(a.id,a.sv)";
  const qpOw = "typeof openCreatorVisualFeed==='function'?openCreatorVisualFeed(a.ow.username,{pinId:a.id,domain:a.dm}):_go(a.id,a.ow.username)";

  return `<div x-data="${xData}"><template x-for="a in [_attr(${dossierExpr},${pinExpr})]" :key="0"><div class="space-y-2 pt-1">
            <div class="flex flex-wrap items-center justify-between gap-2 text-xs kw-m">
              <div class="flex flex-wrap items-center gap-1.5">
                <span class="text-[10px] uppercase tracking-wider font-semibold">Saved by</span>
                <template x-if="a.av"><img :src="safeUrl(a.av)" alt="" class="w-5 h-5 rounded-full object-cover"></template>
                <span class="font-semibold kw-t" x-text="decodeText(a.sn)"></span>
                <template x-if="a.ps"><span data-testid="drawer-personal-account-badge" class="${pill}">Personal Account</span></template>
                <template x-if="a.fc!=null"><span class="${pill} kw-n" x-text="formatNumber(a.fc)+' followers'"></span></template>
                <template x-if="a.bn"><span>in <span class="font-semibold kw-t" x-text="decodeText(a.bn)"></span></span></template>
              </div>
              <div class="flex flex-wrap items-center gap-1.5">
                <template x-if="a.sv"><div class="inline-flex items-center gap-1.5"><button type="button" @click="${qpSv}" class="${btn}">Quick Peek 50</button><a :href="_pr(a.sv,a.ps)" :target="a.ps?'_blank':null" :rel="a.ps?'noopener noreferrer':null" class="${btn}" x-text="a.ps?'Pinterest':'Creator Studio'"></a></div></template>
                <template x-if="a.ll"><span class="${pill}">Uploaded by user</span></template>
                <template x-if="!a.ll&&a.dl"><a :href="safeUrl(a.du)" target="_blank" rel="noopener noreferrer" class="kw-t kw-n hover:underline kw-rf rounded" x-text="a.dl"></a></template>
              </div>
            </div>
            <template x-if="a.ho">
              <div data-testid="drawer-official-domain-owner" class="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-xl kw-em text-xs">
                <div class="flex flex-wrap items-center gap-1.5 min-w-0">
                  <span class="font-semibold text-[10.5px]">Official Domain Owner · Claimed</span>
                  <span class="kw-n font-semibold truncate" x-text="'@'+a.ow.username"></span>
                  <template x-if="a.op"><span class="${pill}">Personal Account</span></template>
                </div>
                <div class="flex items-center gap-1.5 shrink-0">
                  <button type="button" @click="${qpOw}" class="${btn}">Quick Peek 50</button>
                  <a :href="_pr(a.ow.username,a.op)" :target="a.op?'_blank':null" :rel="a.op?'noopener noreferrer':null" class="${btn}" x-text="a.op?'Pinterest':'Creator Studio'"></a>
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
    xDataExpr = '',
    useTransitions = true,
    headerHtml = '',
    bodyHtml = ''
  } = opts;

  const backdropTransitionAttrs = useTransitions ? 'x-transition.opacity' : '';
  const panelTransitionAttrs = useTransitions ? 'x-transition' : '';
  const xDataAttr = xDataExpr ? ` x-data="${xDataExpr}"` : '';

  return `<div${xDataAttr} x-show="${showExpr}" x-cloak class="${overlayClass}" @keydown.escape.window="${closeExpr}">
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
