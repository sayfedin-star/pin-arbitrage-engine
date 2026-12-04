/**
 * src/ui/newborn/newborn-client-app.mjs
 *
 * Composes the decomposed Discovery Studio Alpine.js client controller (`newbornStudioApp`)
 * served as `/assets/js/newborn.js?v=<sha12>` via `src/ui/client-assets.mjs`.
 */

import { getNewbornClientStateJs } from './newborn-client-state.mjs';
import { getNewbornClientTrendsJs } from './newborn-client-trends.mjs';
import { getNewbornClientTableHelpersJs } from './newborn-client-table-helpers.mjs';
import { getNewbornClientClusterJs } from './newborn-client-cluster.mjs';
import { getNewbornClientBasketJs } from './newborn-client-basket.mjs';
import { getNewbornClientHuntsJs } from './newborn-client-hunts.mjs';
import { getNewbornClientResultsJs } from './newborn-client-results.mjs';
import { getNewbornClientFormattersJs } from './newborn-client-formatters.mjs';

export function getNewbornClientAppScript() {
  return `
    function newbornStudioApp(scopedFolderId = '', initialMode = 'trends') {
      const resolveTab = (raw, isScoped) => {
        const clean = String(raw || '').trim().toLowerCase();
        if (clean === 'trends') return 'trends';
        if (clean === 'cluster' || clean === 'clusters') return 'cluster';
        if (clean === 'results' || clean === 'candidates' || clean === 'hunt') return 'results';
        if (clean === 'history' || clean === 'runs') return 'history';
        return isScoped ? 'results' : 'trends';
      };

      return {
${getNewbornClientStateJs()}
${getNewbornClientTrendsJs()}
${getNewbornClientTableHelpersJs()}
${getNewbornClientClusterJs()}
${getNewbornClientBasketJs()}
${getNewbornClientHuntsJs()}
${getNewbornClientResultsJs()}
${getNewbornClientFormattersJs()}
      };
    }
`;
}
