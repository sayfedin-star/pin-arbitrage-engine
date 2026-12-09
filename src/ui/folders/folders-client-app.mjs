/**
 * Campaign Folders Client App Assembler (src/ui/folders/folders-client-app.mjs)
 *
 * Returns pure client-side JS (no <script> wrapper) defining global `foldersApp(activeFolderId, initialRoom)`
 * and `window.foldersApp`, decomposed across < 450 LOC sibling mixin modules.
 */
import { getFoldersClientCoreMembers } from './folders-client-core.mjs';
import { getFoldersClientHelperMembers } from './folders-client-helpers.mjs';
import { getFoldersClientPinsMembers } from './folders-client-pins.mjs';
import { getFoldersClientTaxonomyMembers } from './folders-client-taxonomy.mjs';
import { getVisualAnnotationsMatrixClientMembers } from '../shared/visual-annotations-matrix-client.mjs';
import { getFoldersClientInboxMembers } from './folders-client-inbox.mjs';
import { getFoldersClientPromotedMembers } from './folders-client-promoted.mjs';
import { getFoldersClientSettingsMembers } from './folders-client-settings.mjs';

export function getFoldersClientAppScript() {
  return `    function foldersApp(activeFolderId, initialRoom = 'crossover') {
      const rawRoom = String(initialRoom || '').trim().toLowerCase();
      const normalizedRoom = rawRoom === 'settings'
        ? 'settings'
        : (rawRoom === 'inbox'
          ? 'inbox'
          : (rawRoom === 'taxonomy'
            ? 'taxonomy'
            : ((rawRoom === 'promoted' || rawRoom === 'promoted-ads') ? 'promoted' : 'crossover')));
      return {
${getFoldersClientCoreMembers()},

${getFoldersClientHelperMembers()},

${getFoldersClientPinsMembers()},

${getFoldersClientTaxonomyMembers()},

${getVisualAnnotationsMatrixClientMembers({ defaultTab: 'pairs', defaultSort: 'velocity' })},

${getFoldersClientInboxMembers()},

${getFoldersClientPromotedMembers()},

${getFoldersClientSettingsMembers()}
      };
    }

    if (typeof window !== 'undefined') {
      window.foldersApp = foldersApp;
    }

    document.addEventListener('DOMContentLoaded', () => {
      if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.refreshLucideIcons === 'function') {
        window.PAE.refreshLucideIcons();
      }
    });
`;
}
