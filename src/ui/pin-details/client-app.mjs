/**
 * Pin Details Client App Assembler (`src/ui/pin-details/client-app.mjs`)
 *
 * Returns pure client-side JS (zero <script> wrappers) exposing `pinDetailApp`
 * and `window.pinDetailApp`, composed from cohesive < 450 LOC sibling mixins.
 */

import { getPinDetailsClientStateMembers } from './client-state.mjs';
import { getPinDetailsClientTelemetryMembers } from './client-telemetry.mjs';
import { getPinDetailsClientAttributionMembers } from './client-attribution.mjs';
import { getPinDetailsClientLedgerMembers } from './client-ledger.mjs';
import { getPinDetailsClientActionsMembers } from './client-actions.mjs';
import { getPinDetailsClientWatchlistDeleteMembers } from './client-watchlist-delete.mjs';
import { getPinDetailsClientCampaignsMembers } from './client-campaigns.mjs';
import { getPinDetailsClientRelatedMembers } from './client-related.mjs';

export function getPinDetailsClientAppScripts() {
  return `    function pinDetailApp(pinId) {
      const app = {
${getPinDetailsClientStateMembers()},

${getPinDetailsClientTelemetryMembers()},

${getPinDetailsClientAttributionMembers()},

${getPinDetailsClientLedgerMembers()},

${getPinDetailsClientActionsMembers()},

${getPinDetailsClientWatchlistDeleteMembers()},

${getPinDetailsClientCampaignsMembers()},

${getPinDetailsClientRelatedMembers()}
      };
      const origOpenFeed = app.openCreatorVisualFeed;
      if (typeof origOpenFeed === 'function') {
        app.openCreatorVisualFeed = async function(username, contextOrOpts) {
          const clean = typeof this.cleanHandle === 'function' ? this.cleanHandle(username || '') : String(username || '').replace(/^@+/, '').trim();
          if (clean && typeof this.isHandlePersonalAccount === 'function' && this.isHandlePersonalAccount(clean)) {
            if (typeof this.showToast === 'function') {
              this.showToast('@' + clean + ' is a Personal Account and is excluded from 50-pin preview.', 'warning');
            }
            return false;
          }
          return origOpenFeed.call(this, username, contextOrOpts);
        };
      }
      return app;
    }

    if (typeof window !== 'undefined') {
      window.pinDetailApp = pinDetailApp;
    }
`;
}
