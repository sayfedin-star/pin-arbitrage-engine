/**
 * Shared SSR Document Head Builder (`src/ui/shared-head.mjs`)
 * Centralizes common HTML <head> boilerplate (meta tags, monochrome Slate geometric SVG favicon,
 * Google Fonts Geist + JetBrains Mono, FOUC-free theme initialization script, local vendored
 * Tailwind CSS, reduced-motion rules, cached `/pae-shell.js` runtime, SVG icon sprite, and local Alpine).
 */

import { PAE_SHELL_VERSION, getVendorAssetUrl } from './shell-asset.mjs';
import { serializeSafeJsonForInlineScript } from './client-assets.mjs';
import { requestContextStorage } from '../http/security-and-response.mjs';

const DEFAULT_FONTS_HREF = 'https://fonts.googleapis.com/css2?family=Geist:wght@300;400;500;600;700;800;900&family=JetBrains+Mono:wght@400;500;600;700&display=swap';
const MONOCHROME_SLATE_FAVICON_URI =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='8' fill='%230f172a'/%3E%3Ccircle cx='16' cy='13' r='4.5' fill='none' stroke='%23ffffff' stroke-width='2.2'/%3E%3Cpath d='M16 17.5V25M12 21h8' stroke='%2394a3b8' stroke-width='2' stroke-linecap='round'/%3E%3C/svg%3E";

const PAE_COMPOSITE_CSS = [
  ':root{color-scheme:light;--p-s:#fff;--p-w:#f8fafc;--p-h:#f1f5f9;--p-b:#e2e8f0;--p-b2:#e2e8f0;--p-t:#0f172a;--p-t2:#334155;--p-t3:#475569;--p-m:#64748b;--p-p:#0f172a;--p-ph:#1e293b;--p-pf:#fff;--p-ib:#fff;--p-nh:#f1f5f9}',
  '.dark{color-scheme:dark;--p-s:#0f172a;--p-w:rgb(2 6 23/.6);--p-h:#1e293b;--p-b:#1e293b;--p-b2:#334155;--p-t:#f1f5f9;--p-t2:#cbd5e1;--p-t3:#94a3b8;--p-m:#94a3b8;--p-p:#f1f5f9;--p-ph:#fff;--p-pf:#0f172a;--p-ib:#020617;--p-nh:rgb(30 41 59/.8)}',
  '.pae-surface{background-color:var(--p-s);border:1px solid var(--p-b)}',
  '.pae-card{background-color:var(--p-s);border:1px solid var(--p-b);border-radius:1rem;box-shadow:0 1px 2px 0 rgb(0 0 0/.05)}',
  '.pae-panel{background-color:var(--p-w);border:1px solid var(--p-b);border-radius:.75rem}',
  '.pae-th{font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--p-m)}',
  ".pae-num{font-family:'JetBrains Mono',monospace;font-variant-numeric:tabular-nums}",
  '.pae-badge{display:inline-flex;align-items:center;gap:.25rem;padding:.125rem .5rem;border-radius:9999px;font-size:11px;font-weight:500;background-color:var(--p-h);color:var(--p-t2);border:1px solid var(--p-b2)}',
  '.pae-btn{display:inline-flex;align-items:center;justify-content:center;gap:.375rem;border-radius:.75rem;border:1px solid var(--p-b);background-color:var(--p-s);color:var(--p-t2);font-size:.75rem;font-weight:500;cursor:pointer;transition:background-color .15s,color .15s,border-color .15s}',
  '.pae-btn:hover{background-color:var(--p-h);color:var(--p-t)}',
  '.pae-btn-pri{display:inline-flex;align-items:center;justify-content:center;gap:.375rem;border-radius:.75rem;background-color:var(--p-p);color:var(--p-pf);font-size:.75rem;font-weight:600;cursor:pointer;transition:background-color .15s,color .15s}',
  '.pae-btn-pri:hover{background-color:var(--p-ph)}',
  '.pae-icon-btn{display:inline-flex;align-items:center;justify-content:center;border-radius:.75rem;border:1px solid var(--p-b);background-color:var(--p-s);color:var(--p-t3);cursor:pointer;transition:background-color .15s,color .15s,transform .15s}',
  '.pae-icon-btn:hover{background-color:var(--p-h);color:var(--p-t)}',
  '.pae-nav-link{position:relative;display:flex;align-items:center;width:100%;justify-content:space-between;padding:.5rem .75rem;border-radius:.75rem;font-size:.75rem;font-weight:500;border:1px solid transparent;color:var(--p-t3);transition:background-color .15s,color .15s}',
  '.pae-nav-link:hover{background-color:var(--p-nh);color:var(--p-t)}',
  '.pae-input{border-radius:.75rem;border:1px solid var(--p-b2);background-color:var(--p-ib);color:var(--p-t);font-size:.75rem}',
  '.pae-backdrop{position:fixed;inset:0;background-color:rgb(2 6 23/.6);backdrop-filter:blur(2px)}',
  '.pae-border{border-color:var(--p-b)}',
  '.pae-text{color:var(--p-t)}',
  '.pae-muted{color:var(--p-m)}',
  '.pae-ic{fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}',
  '.pae-btn:focus-visible,.pae-btn-pri:focus-visible,.pae-icon-btn:focus-visible,.pae-nav-link:focus-visible,.pae-input:focus-visible{outline:none;box-shadow:0 0 0 2px #64748b}'
].join('\n    ');

export function escapeHtml(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\u2028/g, '&#8232;')
    .replace(/\u2029/g, '&#8233;');
}

const PRESERVED_HTML_TAGS = ['script', 'style', 'pre', 'textarea'];

function isPreservedTagBoundary(code) {
  return code === 62 || code === 47 || code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
}

function preserveRawHtmlBlocks(src, preserved) {
  const lower = (src.indexOf('\u0130') === -1 ? src : src.replace(/\u0130/g, 'i')).toLowerCase();
  const len = src.length;
  const unclosedTags = new Set();
  let out = '';
  let outStart = 0;
  let pos = 0;

  while (pos < len) {
    const lt = lower.indexOf('<', pos);
    if (lt === -1) break;
    let matchedTag = '';
    for (const tag of PRESERVED_HTML_TAGS) {
      if (unclosedTags.has(tag)) continue;
      if (lower.startsWith(tag, lt + 1)) {
        const afterIdx = lt + 1 + tag.length;
        if (afterIdx < len && isPreservedTagBoundary(lower.charCodeAt(afterIdx))) {
          matchedTag = tag;
          break;
        }
      }
    }
    if (!matchedTag) {
      pos = lt + 1;
      continue;
    }
    const closeNeedle = `</${matchedTag}>`;
    const closeIdx = lower.indexOf(closeNeedle, lt + 1 + matchedTag.length);
    if (closeIdx === -1) {
      unclosedTags.add(matchedTag);
      pos = lt + 1;
      continue;
    }
    const blockEnd = closeIdx + closeNeedle.length;
    out += src.slice(outStart, lt);
    const idx = preserved.push(src.slice(lt, blockEnd)) - 1;
    out += `<!--PAE_KEEP_${idx}-->`;
    outStart = blockEnd;
    pos = blockEnd;
  }

  return outStart === 0 ? src : (out + src.slice(outStart));
}

function stripNonKeepHtmlComments(src) {
  const len = src.length;
  let out = '';
  let outStart = 0;
  let pos = 0;

  while (pos < len) {
    const open = src.indexOf('<!--', pos);
    if (open === -1) break;
    const end = src.indexOf('-->', open + 4);
    if (end === -1) break;
    const inner = src.slice(open + 4, end);
    if (/^PAE_KEEP_\d+$/.test(inner)) {
      pos = end + 3;
      continue;
    }
    out += src.slice(outStart, open);
    outStart = end + 3;
    pos = end + 3;
  }

  return outStart === 0 ? src : (out + src.slice(outStart));
}

export function compactHtmlFragment(html) {
  const preserved = [];
  const tokenized = preserveRawHtmlBlocks(String(html || ''), preserved);
  const compacted = stripNonKeepHtmlComments(tokenized)
    .replace(/^[ \t]+/gm, '')
    .replace(/>\s+</g, '><')
    .replace(/\n(?=[a-zA-Z0-9_:@.-]+=)/g, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{2,}/g, '\n')
    .trim();
  if (preserved.length === 0) return compacted;
  return compacted.replace(/<!--PAE_KEEP_(\d+)-->/g, (_, i) => preserved[Number(i)]);
}

const SAFE_PRELOAD_API_URL_RE = /^\/api\/[a-z0-9/_?&=%+.-]+$/i;

function buildParallelPreloadScript(preloadUrl) {
  if (typeof preloadUrl !== 'string' || !SAFE_PRELOAD_API_URL_RE.test(preloadUrl)) return '';
  const safeUrlJson = serializeSafeJsonForInlineScript(preloadUrl);
  return `\n  <script>(function(){try{var u=${safeUrlJson},w=Number(window.__PAE_ACTIVE_WORKSPACE_ID__||1);if(typeof fetch!=='function')return;var p=fetch(u,{method:'GET',credentials:'same-origin',headers:{Accept:'application/json','x-workspace-id':String(w)}}).then(function(r){if(!r||!r.ok)return null;return r.json().then(function(d){return{ok:Boolean(d&&d.success!==false),status:r.status,data:d};}).catch(function(){return null;});}).catch(function(){return null;});window.__PAE_PRELOAD__={url:u,wid:w,at:Date.now(),p:p};window.__PAE_CONSUME_PRELOAD__=function(t){var c=window.__PAE_PRELOAD__;if(!c)return null;var cw=Number(window.__PAE_ACTIVE_WORKSPACE_ID__||1);if(c.wid!==cw||(Date.now()-c.at)>15000){window.__PAE_PRELOAD__=null;return null;}if(String(t||'')!==c.url)return null;window.__PAE_PRELOAD__=null;return c.p;};}catch(_){}})();</script>`;
}

export function renderSharedDocumentHead({
  title = 'Pinterest Arbitrage Engine',
  referrerPolicy = '',
  fontsHref = DEFAULT_FONTS_HREF,
  includeThemeScript = true,
  syncLightClass = false,
  includeBootstrap = true,
  extraStyleCss = '',
  extraHeadHtml = '',
  workspaceId = null,
  csrfToken = null
} = {}) {
  const store = requestContextStorage?.getStore?.();
  const rawWid = workspaceId ?? store?.workspaceId ?? 1;
  const activeWid = Number.isInteger(Number(rawWid)) && Number(rawWid) > 0 ? Number(rawWid) : 1;
  const rawCsrf = csrfToken !== null && csrfToken !== undefined
    ? String(csrfToken)
    : String(store?.csrfToken || '');
  const safeCsrf = escapeHtml(rawCsrf);
  const bootstrapPayload = includeBootstrap !== false && store?.ssrBootstrap && typeof store.ssrBootstrap === 'object'
    ? store.ssrBootstrap
    : null;
  const bootstrapScript = bootstrapPayload
    ? `\n  <script>window.__PAE_SSR_BOOTSTRAP__=${serializeSafeJsonForInlineScript(bootstrapPayload)};</script>`
    : '';
  const preloadScript = includeBootstrap !== false ? buildParallelPreloadScript(store?.ssrPreloadUrl) : '';
  const referrerMeta = referrerPolicy
    ? `\n  <meta name="referrer" content="${referrerPolicy}">`
    : '';

  const themeScript = includeThemeScript
    ? `\n  <script>
    (function() {
      try {
        const saved = (typeof localStorage !== 'undefined') ? localStorage.getItem('pa_theme') : null;
        if (typeof document !== 'undefined' && document.documentElement) {
          if (saved === 'dark') {
            document.documentElement.classList.add('dark');${syncLightClass ? "\n            document.documentElement.classList.remove('light');" : ''}
          } else {
            document.documentElement.classList.remove('dark');${syncLightClass ? "\n            document.documentElement.classList.add('light');" : ''}
          }
        }
      } catch (_) {}
    })();
  </script>`
    : '';

  const sharedStyles = `\n  <style>
    [x-cloak] { display: none !important; }
    ::-webkit-scrollbar { width: 6px; height: 6px; }
    ::-webkit-scrollbar-track { background-color: transparent; }
    ::-webkit-scrollbar-thumb { background-color: rgba(148, 163, 184, 0.32); border-radius: 9999px; }
    .dark ::-webkit-scrollbar-thumb { background-color: rgba(71, 85, 105, 0.55); }
    ::-webkit-scrollbar-thumb:hover { background-color: rgba(100, 116, 139, 0.52); }
    .dark ::-webkit-scrollbar-thumb:hover { background-color: rgba(100, 116, 139, 0.78); }
    ${PAE_COMPOSITE_CSS}
    @media (prefers-reduced-motion: reduce) {
      *, *::before, *::after {
        animation-duration: 0.01ms !important;
        animation-iteration-count: 1 !important;
        transition-duration: 0.01ms !important;
        scroll-behavior: auto !important;
      }
    }${extraStyleCss ? `\n    ${extraStyleCss.trim()}` : ''}
  </style>`;

  return `  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">${referrerMeta}
  <meta name="csrf-token" content="${safeCsrf}">
  <link rel="icon" type="image/svg+xml" href="${MONOCHROME_SLATE_FAVICON_URI}">
  <title>${title}</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="${fontsHref}" rel="stylesheet">${themeScript}${sharedStyles}
  <link rel="stylesheet" href="${getVendorAssetUrl('tailwind.css')}">
  <script>window.__PAE_ACTIVE_WORKSPACE_ID__=${activeWid};</script>
  <script>window.__PAE_ICONS_URL__=${JSON.stringify(getVendorAssetUrl('pae-icons.svg'))};</script>${bootstrapScript}${preloadScript}
  <script src="/pae-shell.js?v=${PAE_SHELL_VERSION}"></script>${extraHeadHtml ? `\n${extraHeadHtml}` : ''}
  <script defer src="${getVendorAssetUrl('alpine.min.js')}"></script>`;
}
