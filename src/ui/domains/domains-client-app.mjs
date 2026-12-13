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
import { getDomainsClientCreatorsMembers } from './domains-client-creators.mjs';
import { getDomainsClientActionsMembers } from './domains-client-actions.mjs';

export function getDomainsClientAppScript() {
  return `    function domainsApp(initialDomain = '', scopedFolderId = '') {
      const _vfMixin = window.PAE.createVisualFeedMixin({ toastMethodName: 'showToast' });
      return {
${getDomainsClientStateMembers()},

${getDomainsClientLeaderboardMembers()},

${getDomainsClientEnrichmentMembers()},

${getDomainsClientDossierMembers()},

${getDomainsClientDossierFilterMembers()},

${getDomainsClientCreatorsMembers()},

${getDomainsClientActionsMembers()}
      };
    }

    if (typeof window !== 'undefined') {
      window.domainsApp = domainsApp;
    }
`;
}
