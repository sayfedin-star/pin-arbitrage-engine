/**
 * Pin Details Client App Assembler (`src/ui/pin-details/client-app.mjs`)
 *
 * Returns pure client-side JS (zero <script> wrappers) exposing `pinDetailApp`
 * and `window.pinDetailApp`, composed from cohesive < 450 LOC sibling mixins.
 */

import { getPinDetailsClientStateMembers } from './client-state.mjs';
import { getPinDetailsClientTelemetryMembers } from './client-telemetry.mjs';
import { getPinDetailsClientLedgerMembers } from './client-ledger.mjs';
import { getPinDetailsClientActionsMembers } from './client-actions.mjs';
import { getPinDetailsClientWatchlistDeleteMembers } from './client-watchlist-delete.mjs';
import { getPinDetailsClientCampaignsMembers } from './client-campaigns.mjs';
import { getPinDetailsClientRelatedMembers } from './client-related.mjs';

export function getPinDetailsClientAppScripts() {
  return `    function pinDetailApp(pinId) {
      return {
${getPinDetailsClientStateMembers()},

${getPinDetailsClientTelemetryMembers()},

${getPinDetailsClientLedgerMembers()},

${getPinDetailsClientActionsMembers()},

${getPinDetailsClientWatchlistDeleteMembers()},

${getPinDetailsClientCampaignsMembers()},

${getPinDetailsClientRelatedMembers()}
      };
    }

    if (typeof window !== 'undefined') {
      window.pinDetailApp = pinDetailApp;
    }

    (function initPinDetailsLucide() {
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
