/**
 * Keyword Velocity & SERP Tracker Service
 *
 * Pure Barrel with explicit named re-exports.
 * Strict DAG (zero cycles):
 *   ad-filter.mjs (leaf), displaced-and-tombstones.mjs (leaf), analytics.mjs, settings.mjs, typeahead.mjs
 *   <- serp-dossier-service.mjs, folders-crud.mjs, serp-crawler.mjs
 *   <- service.mjs (pure Barrel)
 */

export {
  assertKeywordInWorkspace,
  getKeywordDisplacedPins,
  ignoreAndRemoveSerpPin
} from './displaced-and-tombstones.mjs';

export { crawlKeywordSERP } from './serp-crawler.mjs';

export {
  listKeywords,
  fetchVisualSearchLens,
  getKeywordPins,
  getKeywordSERPComparison,
  getPinPerformanceTrajectory,
  getPinDeepDossier
} from './serp-dossier-service.mjs';

export {
  safeNormalizeMetadata,
  winsorize
} from './analytics.mjs';

export {
  getAppSettings,
  updateKeywordSettings,
  addKeyword,
  resolveKeywordBySlug,
  clampSerpQuota,
  computePagesForQuota
} from './settings.mjs';

export { fetchKeywordTypeahead } from './typeahead.mjs';
