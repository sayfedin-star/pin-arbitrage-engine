/**
 * Keywords Client App Assembler (src/ui/keywords/keywords-client-app.mjs)
 *
 * Returns pure client-side JS (no <script> wrapper) exposing global `keywordStudio()`
 * and `window.keywordStudio`, decomposed across < 450 LOC sibling mixin modules.
 */
import { getKeywordsClientStateMembers } from './keywords-client-state.mjs';
import { getKeywordsClientDashboardMembers } from './keywords-client-dashboard.mjs';
import { getKeywordsClientBulkMembers } from './keywords-client-bulk.mjs';
import { getKeywordsClientIntakeMembers } from './keywords-client-intake.mjs';
import { getKeywordsClientSerpMembers } from './keywords-client-serp.mjs';
import { getKeywordsClientIntelMembers } from './keywords-client-intel.mjs';
import { getKeywordsClientInspectorMembers } from './keywords-client-inspector.mjs';

export function getKeywordsClientAppScript() {
  return `    function keywordStudio() {
      return {
${getKeywordsClientStateMembers()},

${getKeywordsClientDashboardMembers()},

${getKeywordsClientBulkMembers()},

${getKeywordsClientIntakeMembers()},

${getKeywordsClientSerpMembers()},

${getKeywordsClientIntelMembers()},

${getKeywordsClientInspectorMembers()}
      };
    }

    if (typeof window !== 'undefined') {
      window.keywordStudio = keywordStudio;
    }

    (function initKeywordsLucide() {
      if (typeof document === 'undefined') return;
      const run = () => {
        if (typeof window !== 'undefined' && window.lucide) {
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
