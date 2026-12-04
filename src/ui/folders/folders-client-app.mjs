/**
 * Campaign Folders Client App Assembler (src/ui/folders/folders-client-app.mjs)
 *
 * Returns pure client-side JS (no <script> wrapper) defining global `foldersApp(activeFolderId, initialRoom)`
 * and `window.foldersApp`, decomposed across < 450 LOC sibling mixin modules.
 */
import { getFoldersClientCoreMembers } from './folders-client-core.mjs';
import { getFoldersClientHelperMembers } from './folders-client-helpers.mjs';
import { getFoldersClientPinsMembers } from './folders-client-pins.mjs';
import { getFoldersClientMatrixMembers } from './folders-client-matrix.mjs';
import { getFoldersClientInboxMembers } from './folders-client-inbox.mjs';
import { getFoldersClientSettingsMembers } from './folders-client-settings.mjs';

export function getFoldersClientAppScript() {
  return `    function foldersApp(activeFolderId, initialRoom = 'crossover') {
      const normalizedRoom = (initialRoom === 'settings' || initialRoom === 'inbox') ? initialRoom : 'crossover';
      return {
${getFoldersClientCoreMembers()},

${getFoldersClientHelperMembers()},

${getFoldersClientPinsMembers()},

${getFoldersClientMatrixMembers()},

${getFoldersClientInboxMembers()},

${getFoldersClientSettingsMembers()}
      };
    }

    if (typeof window !== 'undefined') {
      window.foldersApp = foldersApp;
    }

    document.addEventListener('DOMContentLoaded', () => {
      if (typeof window !== 'undefined' && window.lucide) {
        window.lucide.createIcons();
      }
    });
`;
}
