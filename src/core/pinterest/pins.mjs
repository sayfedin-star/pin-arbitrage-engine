/**
 * src/core/pinterest/pins.mjs
 *
 * Pure Barrel for Pinterest Pin Telemetry Extraction, 48-Field Normalization,
 * Strict Guest Scraping, Hybrid PinResource Fallback, and Batch Pidgets Ingestion.
 * Strict linear DAG: pin-fetchers -> pin-html-extractor -> pin-formatter -> pin-metrics (leaf).
 */

export {
  PINTEREST_CEILING_VALUE,
  normalizeCeilingMetric,
  sanitizeCeilingDelta,
  sanitizeStoredCeilingDelta,
  sanitizeDestinationUrl,
  normalizeDomain,
  safeString,
  parseCleanMetric
} from './pin-metrics.mjs';

export {
  extractCanonicalNumericPinId,
  findPinInTree,
  formatPin
} from './pin-formatter.mjs';

export {
  extractPinFromHtml,
  extractPinData
} from './pin-html-extractor.mjs';

export {
  fetchPinFromPinResource,
  fetchPinsBatchFromPidgets,
  fetchPinHybrid,
  fetchPinFromPinterest
} from './pin-fetchers.mjs';
