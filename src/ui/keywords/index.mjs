/**
 * Keyword Intelligence & Velocity Dashboard UI (src/ui/keywords/index.mjs)
 */

import { getKeywordDrawersAndModalsHtml } from '../keywords-drawers.mjs';
import { renderAppSidebar } from '../app-sidebar.mjs';
import { renderCampaignWorkspaceHeader } from '../campaign-workspace-header.mjs';
import { getKeywordsDashboardViewHtml } from './keywords-dashboard-view.mjs';
import { getKeywordsSerpStudioViewHtml } from './keywords-serp-studio.mjs';
import { getKeywordsIntakeModalHtml } from './keywords-intake-modal.mjs';
import { getKeywordsModalsHtml } from './keywords-modals.mjs';
import { renderClientJsScriptTag, serializeSafeJsonForInlineScript } from '../client-assets.mjs';
import { renderSharedDocumentHead, compactHtmlFragment } from '../shared-head.mjs';

const KEYWORDS_STUDIO_CSS = [
  '.table-sticky-header th{position:sticky;top:0;z-index:20}',
  '.kw-bar-rose{background-color:#e11d48}.kw-wrap{white-space:normal}',
  '.kw-age-row{display:grid;grid-template-columns:3.5rem minmax(0,1fr) 4.75rem;align-items:center;gap:.5rem}',
  '.kw-bento-8,.kw-bento-6,.kw-bento-4,.kw-bento-12{grid-column:span 1/span 1}',
  '@media(min-width:640px){.kw-collage-lead{grid-row:span 2/span 2;aspect-ratio:auto}.kw-rib-end{grid-column:span 1/span 1}}',
  '@media(min-width:1024px){.kw-bento-8{grid-column:span 8/span 8}.kw-bento-6{grid-column:span 6/span 6}.kw-bento-4{grid-column:span 4/span 4}.kw-bento-12{grid-column:span 12/span 12}}',
  '.kw-s{background:#fff;border:1px solid #e2e8f0}.dark .kw-s{background:#0f172a;border-color:#1e293b}',
  '.kw-w{background:#f8fafc;border:1px solid #e2e8f0}.dark .kw-w{background:#020617;border-color:#1e293b}',
  '.kw-b{border-color:#e2e8f0}.dark .kw-b{border-color:#1e293b}',
  '.kw-d>:not([hidden])~:not([hidden]){border-color:#e2e8f0}.dark .kw-d>:not([hidden])~:not([hidden]){border-color:#1e293b}',
  '.kw-i{color:#0f172a}.dark .kw-i{color:#f1f5f9}',
  '.kw-t{color:#334155}.dark .kw-t{color:#cbd5e1}',
  '.kw-m{color:#64748b}.dark .kw-m{color:#94a3b8}',
  '.kw-n{font-family:"JetBrains Mono",ui-monospace,monospace;font-variant-numeric:tabular-nums}',
  '.kw-rf:focus-visible{outline:none;box-shadow:0 0 0 2px rgba(148,163,184,.55)}',
  '.kw-btn{background:#fff;border:1px solid #e2e8f0;color:#334155;cursor:pointer;transition:.15s}.kw-btn:hover{background:#f1f5f9;color:#0f172a}',
  '.dark .kw-btn{background:#0f172a;border-color:#1e293b;color:#cbd5e1}.dark .kw-btn:hover{background:#1e293b;color:#f1f5f9}',
  '.kw-pri{background:#0f172a;color:#fff;cursor:pointer;transition:.15s}.kw-pri:hover{background:#1e293b}',
  '.dark .kw-pri{background:#f1f5f9;color:#0f172a}.dark .kw-pri:hover{background:#fff}',
  '.kw-act{background:#f1f5f9;color:#475569;cursor:pointer;transition:.15s}.kw-act:hover{background:#e2e8f0;color:#0f172a}',
  '.dark .kw-act{background:#1e293b;color:#cbd5e1}.dark .kw-act:hover{background:#334155;color:#f1f5f9}',
  '.kw-ico{color:#475569;cursor:pointer;transition:.15s}.kw-ico:hover{background:#f1f5f9;color:#0f172a}',
  '.dark .kw-ico{color:#cbd5e1}.dark .kw-ico:hover{background:#1e293b;color:#f1f5f9}',
  '.kw-inp{background:#f8fafc;border:1px solid #e2e8f0;color:#0f172a}.dark .kw-inp{background:#020617;border-color:#1e293b;color:#f1f5f9}',
  '.kw-p{background:#f1f5f9;border:1px solid #e2e8f0;color:#475569}.dark .kw-p{background:#1e293b;border-color:#334155;color:#cbd5e1}',
  '.kw-sky{background:#f0f9ff;border:1px solid #bae6fd;color:#0369a1}.dark .kw-sky{background:rgba(8,47,73,.6);border-color:#075985;color:#7dd3fc}',
  '.kw-amb{background:#fffbeb;border:1px solid #fde68a;color:#b45309}.dark .kw-amb{background:rgba(69,26,3,.6);border-color:#92400e;color:#fcd34d}',
  '.kw-em{background:#ecfdf5;border:1px solid #a7f3d0;color:#047857}.dark .kw-em{background:rgba(2,44,34,.6);border-color:#065f46;color:#34d399}',
  '.kw-rose{background:#fff1f2;border:1px solid #fecdd3;color:#be123c}.dark .kw-rose{background:rgba(76,5,25,.6);border-color:#9f1239;color:#fb7185}'
].join('');

export function getKeywordsPageHtml(initialSlug = '', _initialKeyword = '', folderId = '') {
  const safeFolderId = String(folderId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');

  return `<!DOCTYPE html>
<html lang="en">
<head>
${renderSharedDocumentHead({
  title: 'Keyword Intelligence & Velocity | Pin Arbitrage Engine',
  referrerPolicy: 'same-origin',
  includeThemeScript: true,
  extraStyleCss: KEYWORDS_STUDIO_CSS,
  extraHeadHtml: `  <script>
    window.__INITIAL_KEYWORD_SLUG__ = ${serializeSafeJsonForInlineScript(String(initialSlug || ''))};
    window.__INITIAL_FOLDER_ID__ = ${serializeSafeJsonForInlineScript(safeFolderId)};
    window.__PAE_PAGE_DATA__ = ${serializeSafeJsonForInlineScript({ initialSlug: String(initialSlug || ''), folderId: safeFolderId })};
  </script>`
})}
</head>
<body x-cloak class="bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 min-h-screen font-sans antialiased"
      x-data="keywordStudio()">

  ${renderAppSidebar({ activeNav: safeFolderId ? 'folders' : 'keywords', refreshHandler: safeFolderId ? 'refreshWorkspace(true)' : 'fetchKeywords(true)' })}

  <!-- Main Workspace Container -->
  <main id="main-content" class="flex-1 min-h-screen p-4 sm:p-6 lg:p-8 space-y-6 max-w-full overflow-x-hidden transition-all duration-300 ease-in-out" :class="isSidebarCollapsed ? 'md:!ml-20' : 'md:ml-64 lg:ml-72'">

    ${safeFolderId ? compactHtmlFragment(renderCampaignWorkspaceHeader({ activeRoom: 'keywords', folderId: safeFolderId })) : ''}

    ${compactHtmlFragment(getKeywordsDashboardViewHtml())}

    ${compactHtmlFragment(getKeywordsSerpStudioViewHtml())}

  </main>

  ${compactHtmlFragment(getKeywordsIntakeModalHtml())}

  ${compactHtmlFragment(getKeywordsModalsHtml())}

  ${compactHtmlFragment(getKeywordDrawersAndModalsHtml())}

${renderClientJsScriptTag('keywords')}
</body>
</html>`;
}
