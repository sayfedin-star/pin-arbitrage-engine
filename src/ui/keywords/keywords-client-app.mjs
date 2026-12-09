/**
 * Keywords Client App Assembler (src/ui/keywords/keywords-client-app.mjs)
 *
 * Returns pure client-side JS (no <script> wrapper) exposing global `keywordStudio()`
 * and `window.keywordStudio`, decomposed across < 445 LOC sibling mixin modules.
 */
import { getVisualAnnotationsMatrixClientMembers } from '../shared/visual-annotations-matrix-client.mjs';
import { getKeywordsClientStateMembers } from './keywords-client-state.mjs';
import { getKeywordsClientDashboardMembers } from './keywords-client-dashboard.mjs';
import { getKeywordsClientBulkMembers } from './keywords-client-bulk.mjs';
import { getKeywordsClientIntakeMembers } from './keywords-client-intake.mjs';
import { getKeywordsClientSerpMembers } from './keywords-client-serp.mjs';
import { getKeywordsClientIntelMembers } from './keywords-client-intel.mjs';
import { getKeywordsClientInspectorMembers } from './keywords-client-inspector.mjs';
import { getKeywordsClientStudioV6Members } from './keywords-client-studio-v6.mjs';
import { getKeywordsClientNewbornMembers } from './keywords-client-newborn.mjs';
import { getKeywordsClientTaxonomyMembers } from './keywords-client-taxonomy.mjs';
import { getKeywordsClientMatrixAdapterMembers } from './keywords-client-matrix-adapter.mjs';
import { getKeywordsClientUiHelpersMembers } from './keywords-client-ui-helpers.mjs';

export function getKeywordsClientAppScript() {
  return `    function keywordStudio() {
      return {
${getKeywordsClientStateMembers()},

${getKeywordsClientDashboardMembers()},

${getKeywordsClientBulkMembers()},

${getKeywordsClientIntakeMembers()},

${getKeywordsClientSerpMembers()},

${getKeywordsClientIntelMembers()},

${getKeywordsClientInspectorMembers()},

${getKeywordsClientStudioV6Members()},

${getKeywordsClientNewbornMembers()},

${getKeywordsClientTaxonomyMembers()},

${getKeywordsClientMatrixAdapterMembers()},

${getVisualAnnotationsMatrixClientMembers({ defaultTab: 'pairs', defaultSort: 'velocity' })},

${getKeywordsClientUiHelpersMembers()}
      };
    }

    if (typeof window !== 'undefined') {
      window.keywordStudio = keywordStudio;
    }
`;
}
