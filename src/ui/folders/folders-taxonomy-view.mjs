/**
 * Campaign Taxonomy Studio Room View (/campaigns/:folderId/taxonomy) (< 20 LOC)
 * Mounts the shared Unified Master-Detail Taxonomy Studio (1 Header, 5 Pure Surfaces,
 * Category Capsule Rail, 5 Master Tabs incl. Pairs & Triplets, Sticky Pin Inspector).
 */
import { compactHtmlFragment } from '../shared-head.mjs';
import { renderTaxonomyStudioHtml } from '../shared/taxonomy-studio-view.mjs';

export function getFoldersTaxonomyViewHtml() {
  return compactHtmlFragment(`<div x-show="currentRoom === 'taxonomy'" class="space-y-6" x-cloak>
${renderTaxonomyStudioHtml({ context: 'campaign' })}
  </div>`);
}
