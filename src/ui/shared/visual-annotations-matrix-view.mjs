/**
 * Compatibility delegate for retired standalone matrix view (`< 15 LOC`).
 * Both Campaign Taxonomy and Keyword Taxonomy now render the unified Master-Detail Taxonomy Studio
 * directly via `./taxonomy-studio-view.mjs`; kept strictly until Wave-3 updates `tests/55-*`.
 */
import { renderTaxonomyStudioHtml } from './taxonomy-studio-view.mjs';

export function renderVisualAnnotationsMatrixHtml(options = {}) {
  const id = String(options.id || '').toLowerCase();
  const context = id.includes('keyword') ? 'keyword' : 'campaign';
  return renderTaxonomyStudioHtml({ context });
}
