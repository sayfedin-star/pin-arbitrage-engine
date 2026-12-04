/**
 * Domains Client App Assembler (src/ui/domains/domains-client-app.mjs)
 *
 * Returns pure client-side JS (no <script> wrapper) exposing global `domainsApp`
 * and `window.domainsApp`, decomposed across < 450 LOC sibling mixin modules.
 */

import { getDomainsClientStateMembers } from './domains-client-state.mjs';
import { getDomainsClientLeaderboardMembers } from './domains-client-leaderboard.mjs';
import { getDomainsClientEnrichmentMembers } from './domains-client-enrichment.mjs';
import { getDomainsClientDossierMembers } from './domains-client-dossier.mjs';
import { getDomainsClientDossierFilterMembers } from './domains-client-dossier-filters.mjs';
import { getDomainsClientActionsMembers } from './domains-client-actions.mjs';

export function getDomainsClientAppScript() {
  return `    function domainsApp(initialDomain = '', scopedFolderId = '') {
      return {
${getDomainsClientStateMembers()},

${getDomainsClientLeaderboardMembers()},

${getDomainsClientEnrichmentMembers()},

${getDomainsClientDossierMembers()},

${getDomainsClientDossierFilterMembers()},

${getDomainsClientActionsMembers()}
      };
    }

    if (typeof window !== 'undefined') {
      window.domainsApp = domainsApp;
    }

    (function initDomainsLucide() {
      if (typeof document === 'undefined') return;
      const run = () => {
        if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.refreshIcons === 'function') {
          window.PAE.refreshIcons();
        } else if (typeof window !== 'undefined' && window.lucide && typeof window.lucide.createIcons === 'function') {
          window.lucide.createIcons();
        }
      };
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', run);
      } else {
        run();
      }
    })();
`;
}
