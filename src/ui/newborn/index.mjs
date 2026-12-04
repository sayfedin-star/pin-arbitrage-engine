/**
 * src/ui/newborn/index.mjs
 *
 * Calm Slate Monochrome Discovery Studio SSR Entrypoint (`/discover` & `/campaigns/:id/discover`).
 * Unifies Trends Explorer, 4-Source Cluster Builder, Golden Pins Results, Past Hunts,
 * and the sticky Bottom Unified Launch & Surface Selection Dock.
 */

import { renderAppSidebar } from '../app-sidebar.mjs';
import { renderCampaignWorkspaceHeader } from '../campaign-workspace-header.mjs';
import { renderSharedDocumentHead, compactHtmlFragment } from '../shared-head.mjs';
import { getNewbornHeaderAndLaunchpadHtml } from './newborn-header-and-launchpad.mjs';
import { getNewbornTrendsExplorerHtml } from './newborn-trends-explorer.mjs';
import { getNewbornClusterExplorerHtml } from './newborn-cluster-explorer.mjs';
import { getNewbornResultsTableHtml } from './newborn-results-table.mjs';
import { getNewbornPastHuntsAndDockHtml } from './newborn-past-hunts-and-dock.mjs';
import { getNewbornSettingsAndModalsHtml } from './newborn-settings-and-modals.mjs';
import { renderClientJsScriptTag, renderPageBootstrapScript } from '../client-assets.mjs';

function resolveInitialDiscoveryTab(rawRoom, isCampaignScoped) {
  const clean = String(rawRoom || '').trim().toLowerCase();
  if (clean === 'trends') return 'trends';
  if (clean === 'cluster' || clean === 'clusters') return 'cluster';
  if (clean === 'results' || clean === 'candidates' || clean === 'hunt') return 'results';
  if (clean === 'history' || clean === 'runs') return 'history';
  return isCampaignScoped ? 'results' : 'trends';
}

export function getNewbornPageHtml(folderId = '', initialRoom = '') {
  const rawFolderId = String(folderId || '').trim();
  const safeFolderId = rawFolderId.replace(/[^a-zA-Z0-9_-]/g, '');
  const safeInitialTab = resolveInitialDiscoveryTab(initialRoom, Boolean(safeFolderId));

  const tailwindScriptHtml = `  <script>
    if (typeof tailwind !== 'undefined') {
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
    }
  </script>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
${renderSharedDocumentHead({
  title: 'Discovery Studio — Pin Arbitrage Engine',
  referrerPolicy: 'same-origin',
  tailwindScriptHtml,
  includeThemeScript: true
})}
</head>
<body x-cloak class="bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 min-h-screen antialiased flex flex-col font-sans transition-colors duration-150" x-data="newbornStudioApp('${safeFolderId}', '${safeInitialTab}')" @keydown.escape.window="handleEscapeKey()">
${renderAppSidebar({
  activeNav: safeFolderId ? 'campaigns' : 'discover',
  refreshHandler: 'refreshWorkspace(true)',
  refreshLoadingExpr: 'isLoading || isPollingRun'
})}
<main id="main-content" class="flex-1 min-h-screen p-4 sm:p-6 lg:p-8 pb-24 space-y-5 max-w-full overflow-x-hidden transition-all duration-300 ease-in-out" :class="isSidebarCollapsed ? 'md:!ml-20' : 'md:ml-64 lg:ml-72'">
${safeFolderId ? compactHtmlFragment(renderCampaignWorkspaceHeader({ activeRoom: 'newborn', folderId: safeFolderId })) : ''}
${compactHtmlFragment(getNewbornHeaderAndLaunchpadHtml({ folderId: safeFolderId }))}
${compactHtmlFragment(getNewbornTrendsExplorerHtml())}
${compactHtmlFragment(getNewbornClusterExplorerHtml())}
${compactHtmlFragment(getNewbornResultsTableHtml({ folderId: safeFolderId }))}
${compactHtmlFragment(getNewbornPastHuntsAndDockHtml())}
</main>
${compactHtmlFragment(getNewbornSettingsAndModalsHtml())}
${renderPageBootstrapScript({ folderId: safeFolderId, initialMode: safeInitialTab })}
${renderClientJsScriptTag('newborn')}
</body>
</html>`;
}
