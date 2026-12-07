/**
 * Campaign Folders Studio View (VIEW A) - /campaigns/:id
 * Enforces strict sibling DOM hierarchy required by static template verifier:
 * - VIEW A (x-show="activeFolderId") and VIEW B (x-show="!activeFolderId") share same parent
 * - Room 1 (x-show="currentRoom !== 'settings'") and Room 5 (x-show="currentRoom === 'settings'")
 *   are direct sibling children of VIEW A
 * - Inside Room 1: Crossover Matrix (x-show="currentRoom !== 'inbox' && currentRoom !== 'promoted'"),
 *   Campaign Newborn Inbox (x-show="currentRoom === 'inbox'"), and
 *   Campaign Promoted Ads Archive (x-show="currentRoom === 'promoted'").
 */
import { renderCampaignWorkspaceHeader } from '../campaign-workspace-header.mjs';
import { getFoldersCrossoverTableHtml } from './folders-crossover-table.mjs';
import { getFoldersVisualMatrixHtml } from './folders-visual-matrix.mjs';
import { getFoldersInboxViewHtml } from './folders-inbox-view.mjs';
import { getFoldersPromotedViewHtml } from './folders-promoted-view.mjs';
import { getFoldersSettingsViewHtml } from './folders-settings-view.mjs';

export function getFoldersStudioViewHtml({ activeRoom = 'crossover', safeFolderId = '' } = {}) {
  return `    <!-- VIEW A: STUDIO VIEW (/campaigns/:id) -->
    <div x-show="activeFolderId" class="flex flex-col gap-6" x-cloak>

      <!-- Shared Campaign Workspace Header -->
      ${renderCampaignWorkspaceHeader({ activeRoom, folderId: safeFolderId })}

      <!-- Room 1 Content (Overview Crossover, Campaign Newborn Inbox & Promoted Ads) -->
      <div x-show="currentRoom !== 'settings'" class="flex flex-col gap-6">
        <div x-show="currentRoom !== 'inbox' && currentRoom !== 'promoted'" class="flex flex-col gap-6">
${getFoldersCrossoverTableHtml()}

${getFoldersVisualMatrixHtml()}
        </div>

${getFoldersInboxViewHtml()}

${getFoldersPromotedViewHtml()}
      </div>

${getFoldersSettingsViewHtml()}

    </div>`;
}
