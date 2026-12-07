/**
 * Dashboard Client App Assembler (src/ui/dashboard/dashboard-client-app.mjs)
 *
 * Returns pure client-side JS (no <script> wrapper) exposing global `dashboardApp()`
 * and `window.dashboardApp`, decomposed across < 450 LOC sibling mixin modules.
 */

import { getDashboardClientStateMembers } from './dashboard-client-state.mjs';
import { getDashboardClientComputedMembers } from './dashboard-client-computed.mjs';
import { getDashboardClientRouterMembers } from './dashboard-client-router.mjs';
import { getDashboardClientWatchlistMembers } from './dashboard-client-watchlist.mjs';
import { getDashboardClientCreatorsMembers } from './dashboard-client-creators.mjs';
import { getDashboardClientPinsMembers } from './dashboard-client-pins.mjs';
import { getDashboardClientUrlsBoardsMembers } from './dashboard-client-boards.mjs';
import { getDashboardClientCrawlMembers } from './dashboard-client-crawl.mjs';

export function getDashboardClientAppScript() {
  return `    function formatNumberSafe(v) {
      const n = Number(v || 0);
      return Number.isFinite(n) ? n.toLocaleString() : '0';
    }

    function dashboardApp(initialFolderId) {
      const _initFolderId = String(
        initialFolderId !== undefined && initialFolderId !== null && initialFolderId !== ''
          ? initialFolderId
          : ((typeof window !== 'undefined' && window.__PAE_PAGE_DATA__ && window.__PAE_PAGE_DATA__.folderId) || '')
      ).replace(/[^a-zA-Z0-9_-]/g, '').trim();

      const _safeDecode = (raw) => {
        try { return decodeURIComponent(String(raw || '')); } catch (_) { return String(raw || ''); }
      };

      return {
${getDashboardClientStateMembers()},

${getDashboardClientComputedMembers()},

${getDashboardClientRouterMembers()},

${getDashboardClientWatchlistMembers()},

${getDashboardClientCreatorsMembers()},

${getDashboardClientPinsMembers()},

${getDashboardClientUrlsBoardsMembers()},

${getDashboardClientCrawlMembers()}
      };
    }

    if (typeof window !== 'undefined') {
      window.dashboardApp = dashboardApp;
    }

    (function initDashboardLucide() {
      if (typeof document === 'undefined') return;
      const run = () => {
        if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.refreshLucideIcons === 'function') {
          window.PAE.refreshLucideIcons();
        }
      };
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', run, { once: true });
      } else {
        run();
      }
    })();
`;
}
