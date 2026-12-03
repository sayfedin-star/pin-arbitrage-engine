/**
 * Shared SSR Document Head Builder (`src/ui/shared-head.mjs`)
 * Centralizes common HTML <head> boilerplate (meta tags, monochrome Slate geometric SVG favicon,
 * Google Fonts Geist + JetBrains Mono, FOUC-free theme initialization script, Tailwind CDN,
 * reduced-motion rules, cached `/pae-shell.js` runtime, and pinned Lucide + Alpine scripts).
 */

import { PAE_SHELL_VERSION } from './shell-asset.mjs';
import { requestContextStorage } from '../http/security-and-response.mjs';

const DEFAULT_FONTS_HREF = 'https://fonts.googleapis.com/css2?family=Geist:wght@300;400;500;600;700;800;900&family=JetBrains+Mono:wght@400;500;600;700&display=swap';
const MONOCHROME_SLATE_FAVICON_URI =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='8' fill='%230f172a'/%3E%3Ccircle cx='16' cy='13' r='4.5' fill='none' stroke='%23ffffff' stroke-width='2.2'/%3E%3Cpath d='M16 17.5V25M12 21h8' stroke='%2394a3b8' stroke-width='2' stroke-linecap='round'/%3E%3C/svg%3E";

function escapeHtmlAttr(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function compactHtmlFragment(html) {
  return String(html || '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/^[ \t]+/gm, '')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

export function renderSharedDocumentHead({
  title = 'Pinterest Arbitrage Engine',
  referrerPolicy = '',
  fontsHref = DEFAULT_FONTS_HREF,
  tailwindScriptHtml = '',
  includeThemeScript = true,
  syncLightClass = false,
  extraStyleCss = '',
  extraHeadHtml = '',
  workspaceId = null,
  csrfToken = null
} = {}) {
  const rawWid = workspaceId ?? requestContextStorage?.getStore?.()?.workspaceId ?? 1;
  const activeWid = Number.isInteger(Number(rawWid)) && Number(rawWid) > 0 ? Number(rawWid) : 1;
  const rawCsrf = csrfToken !== null && csrfToken !== undefined
    ? String(csrfToken)
    : String(requestContextStorage?.getStore?.()?.csrfToken || '');
  const safeCsrf = escapeHtmlAttr(rawCsrf);
  const referrerMeta = referrerPolicy
    ? `\n  <meta name="referrer" content="${referrerPolicy}">`
    : '';

  const themeScript = includeThemeScript
    ? `\n  <script>
    (function() {
      try {
        const saved = (typeof localStorage !== 'undefined') ? (localStorage.getItem('pa_theme') || localStorage.getItem('pin_theme')) : null;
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
    ::-webkit-scrollbar-track { background: transparent; }
    ::-webkit-scrollbar-thumb { background: rgba(148, 163, 184, 0.32); border-radius: 9999px; }
    .dark ::-webkit-scrollbar-thumb { background: rgba(71, 85, 105, 0.55); }
    ::-webkit-scrollbar-thumb:hover { background: rgba(100, 116, 139, 0.52); }
    .dark ::-webkit-scrollbar-thumb:hover { background: rgba(100, 116, 139, 0.78); }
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
  <link rel="preconnect" href="https://cdn.tailwindcss.com" crossorigin>
  <link rel="preconnect" href="https://cdn.jsdelivr.net" crossorigin>
  <link href="${fontsHref}" rel="stylesheet">${themeScript}
  <script src="https://cdn.tailwindcss.com"></script>${tailwindScriptHtml ? `\n${tailwindScriptHtml}` : ''}${sharedStyles}
  <script>window.__PAE_ACTIVE_WORKSPACE_ID__=${activeWid};</script>
  <script src="/pae-shell.js?v=${PAE_SHELL_VERSION}"></script>${extraHeadHtml ? `\n${extraHeadHtml}` : ''}
  <script defer src="https://cdn.jsdelivr.net/npm/lucide@0.469.0/dist/umd/lucide.min.js"></script>
  <script defer src="https://cdn.jsdelivr.net/npm/alpinejs@3.14.8/dist/cdn.min.js"></script>`;
}
