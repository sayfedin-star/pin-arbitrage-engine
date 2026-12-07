/**
 * Keyword Intelligence & Velocity Dashboard UI (src/ui/keywords/index.mjs)
 */

import { getKeywordDrawersAndModalsHtml } from '../keywords-drawers.mjs';
import { renderAppSidebar } from '../app-sidebar.mjs';
import { renderCampaignWorkspaceHeader } from '../campaign-workspace-header.mjs';
import { getKeywordsDashboardViewHtml } from './keywords-dashboard-view.mjs';
import { getKeywordsSerpStudioViewHtml } from './keywords-serp-studio.mjs';
import { getKeywordsModalsHtml } from './keywords-modals.mjs';
import { renderClientJsScriptTag, serializeSafeJsonForInlineScript } from '../client-assets.mjs';
import { renderSharedDocumentHead, compactHtmlFragment } from '../shared-head.mjs';

function compactKeywordsHtml(html) {
  return compactHtmlFragment(html)
    .replace(/>\s+</g, '><')
    .replace(/\n(?=[a-zA-Z0-9_:@.-]+=)/g, ' ')
    .replace(/[ \t]{2,}/g, ' ');
}

export function getKeywordsPageHtml(initialSlug = '', _initialKeyword = '', folderId = '') {
  const safeFolderId = String(folderId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');

  return `<!DOCTYPE html>
<html lang="en">
<head>
${renderSharedDocumentHead({
  title: 'Keyword Intelligence & Velocity | Pin Arbitrage Engine',
  referrerPolicy: 'same-origin',
  includeThemeScript: true,
  extraStyleCss: '.table-sticky-header th { position: sticky; top: 0; z-index: 20; }',
  tailwindScriptHtml: `  <script>
    tailwind.config = {
      darkMode: 'class',
      theme: {
        extend: {
          fontFamily: {
            sans: ['Geist', 'system-ui', '-apple-system', 'sans-serif'],
            mono: ['JetBrains Mono', 'monospace']
          }
        }
      }
    };
  </script>`,
  extraHeadHtml: `  <script>
    window.__INITIAL_KEYWORD_SLUG__ = ${serializeSafeJsonForInlineScript(String(initialSlug || ''))};
    window.__INITIAL_FOLDER_ID__ = ${serializeSafeJsonForInlineScript(safeFolderId)};
    window.__PAE_PAGE_DATA__ = ${serializeSafeJsonForInlineScript({ initialSlug: String(initialSlug || ''), folderId: safeFolderId })};
  </script>`
})}
</head>
<body x-cloak class="bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 min-h-screen font-sans antialiased"
      x-data="keywordStudio()">

  ${compactKeywordsHtml(renderAppSidebar({ activeNav: safeFolderId ? 'folders' : 'keywords', refreshHandler: safeFolderId ? 'refreshWorkspace(true)' : 'fetchKeywords(true)' }))}

  <!-- Main Workspace Container -->
  <main id="main-content" class="flex-1 min-h-screen p-4 sm:p-6 lg:p-8 space-y-6 max-w-full overflow-x-hidden transition-all duration-300 ease-in-out" :class="isSidebarCollapsed ? 'md:!ml-20' : 'md:ml-64 lg:ml-72'">

    ${safeFolderId ? compactKeywordsHtml(renderCampaignWorkspaceHeader({ activeRoom: 'keywords', folderId: safeFolderId })) : ''}

    ${compactKeywordsHtml(getKeywordsDashboardViewHtml())}

    ${compactKeywordsHtml(getKeywordsSerpStudioViewHtml())}

  </main>

  ${compactKeywordsHtml(getKeywordsModalsHtml())}

  ${compactKeywordsHtml(getKeywordDrawersAndModalsHtml())}

${renderClientJsScriptTag('keywords')}
</body>
</html>`;
}
