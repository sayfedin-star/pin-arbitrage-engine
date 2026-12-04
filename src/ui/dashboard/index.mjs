/**
 * Creator Hub & Account Studio UI (src/ui/dashboard/index.mjs)
 */

import { getDashboardModalsHtml } from '../dashboard-modals.mjs';
import { renderAppSidebar } from '../app-sidebar.mjs';
import { getDashboardBoardViewHtml } from './dashboard-board-view.mjs';
import { getDashboardCreatorsHtml } from './dashboard-creators.mjs';
import { renderClientJsScriptTag, renderPageBootstrapScript } from '../client-assets.mjs';
import { renderSharedDocumentHead, compactHtmlFragment } from '../shared-head.mjs';

export function getDashboardHtml(folderId = '') {
  const safeFolderId = String(folderId || '').replace(/[^a-zA-Z0-9_-]/g, '').trim();

  return `<!DOCTYPE html>
<html lang="en">
<head>
${renderSharedDocumentHead({
  title: 'Creators — Pin Arbitrage Engine',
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
  </script>`
})}
</head>
<body x-cloak class="bg-slate-50 text-slate-900 dark:bg-slate-950 dark:text-slate-100 min-h-screen font-sans selection:bg-slate-900 selection:text-white dark:selection:bg-slate-100 dark:selection:text-slate-900 antialiased transition-colors duration-200" x-data="dashboardApp('${safeFolderId}')" x-init="initDashboard()">

  ${renderAppSidebar({ activeNav: safeFolderId ? 'campaigns' : 'creators', isDashboardSpa: true, refreshHandler: 'refreshAll()' })}

  <!-- Main Content Area (Offset for Desktop Sidebar) -->
  <main id="main-content" class="flex-1 min-h-screen p-4 sm:p-6 lg:p-8 space-y-6 max-w-full overflow-x-hidden transition-all duration-300 ease-in-out" :class="isSidebarCollapsed ? 'md:!ml-20' : 'md:ml-64 lg:ml-72'">

    ${compactHtmlFragment(getDashboardBoardViewHtml())}

    <div x-show="!activeBoardName" x-cloak class="space-y-6">

      ${compactHtmlFragment(getDashboardCreatorsHtml({ safeFolderId }))}

    </div>

  </main>

  ${compactHtmlFragment(getDashboardModalsHtml())}

${renderPageBootstrapScript({ folderId: safeFolderId })}
${renderClientJsScriptTag('dashboard')}
</body>
</html>`;
}
