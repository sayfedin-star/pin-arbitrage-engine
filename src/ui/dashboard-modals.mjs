/**
 * src/ui/dashboard-modals.mjs
 *
 * Modular Creator Hub Modals & Visual Feed Composer.
 */
import { renderDashboardCreatorModals } from './modals/dashboard-creator-modals.mjs';
import { renderCreatorVisualFeedModal } from './shared/creator-visual-feed-modal.mjs';

export function getDashboardModalsHtml() {
  return [
    renderDashboardCreatorModals(),
    renderCreatorVisualFeedModal({ variant: 'dashboard' })
  ].filter(Boolean).join('\n\n');
}
