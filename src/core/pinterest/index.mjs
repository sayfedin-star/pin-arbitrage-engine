/**
 * src/core/pinterest/index.mjs
 *
 * Canonical Unified Barrel for Pinterest Scraping, Parsing & Client Primitives.
 * Pure DAG export hierarchy with zero circular imports and zero static undici imports.
 */

export {
  CANONICAL_FINGERPRINT,
  formatPinterestAuthCookie,
  getStandardPinterestHeaders,
  randomJitterMs,
  sleep,
  CircuitBreakerOpenError,
  globalPinterestCircuitBreaker,
  globalPidgetsCircuitBreaker,
  globalTrendsCircuitBreaker,
  globalPinterestApiCircuitBreaker,
  setDefaultDispatcher,
  pinterestFetch,
  pinterestRequestJson
} from './client.mjs';

export {
  extractPwsInitialProps,
  collectPinsFromSsrTree
} from './pin-ssr-tree.mjs';

export {
  globalPinterestAimdController
} from './aimd-controller.mjs';

export {
  resolvePinterestShortlink
} from './urls.mjs';

export {
  PINTEREST_CEILING_VALUE,
  normalizeCeilingMetric,
  sanitizeCeilingDelta,
  sanitizeDestinationUrl,
  extractCanonicalNumericPinId,
  fetchPinFromPinResource,
  fetchPinsBatchFromPidgets,
  fetchPinHybrid,
  fetchPinFromPinterest
} from './pins.mjs';

export {
  fetchCreatorLatestPinsPidgets,
  fetchBoardSectionsResource,
  fetchUserResource,
  fetchBoardsResource,
  fetchUserActivityPinsResource,
  fetchBoardFeedResource,
  fetchBoardDetailUnauth,
  fetchBoardPinsPidgets,
  fetchBoardRssPubDates,
  fetchSectionPinsPidgets
} from './creators.mjs';
