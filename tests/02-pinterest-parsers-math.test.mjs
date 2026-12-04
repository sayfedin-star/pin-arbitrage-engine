/**
 * tests/02-pinterest-parsers-math.test.mjs
 *
 * Pure behavioral test entrypoint (< 150 LOC) orchestrating:
 * - Fixture-backed Pinterest SSR HTML, Relay V3 parsing & XSS sanitization
 * - Pinterest transport, host circuit breakers, 429 non-tombstoning, AIMD & hybrid fetch
 * - Math, 3-state hydration parity, TOAST pruning, domain visibility & two-zone cookie router
 * - Phase 4A zero-cookie CSRF hygiene, zero inline retries, 250x sync & HTML entity URL guards
 */

import { describe, it } from 'node:test';

import {
  runFixtureSsrRelayParsingTests,
  runXssCssSanitizationTests,
  runCircuitBreakerAndAbortTests,
  runHttp429NonTombstoningTests,
  runAuthVsZeroCookieModeTests
} from './helpers/t02-ssr-xss-circuit-tests.mjs';
import {
  runHostCircuitBreakerIsolationTests,
  runAimdControllerScalingTests,
  runLiveAimdFetchGatingTests
} from './helpers/t02-transport-breakers-aimd-tests.mjs';
import {
  runFetchPinHybridPrimaryTests,
  runReactionsToastAndLemmatizationTests,
  runDomainVisibilityPolicyTests,
  runTwoZoneCookieRouterTests
} from './helpers/t02-hybrid-toast-policy-tests.mjs';
import {
  runHydrationVelocityConvictionMathTests
} from './helpers/t02-hydration-velocity-math-tests.mjs';
import {
  runZeroCookieCsrfHygieneTests,
  runZeroInlineRetriesCreatorsTests,
  runIncremental250xUserActivityTests,
  runZeroCookieBoardPidgetsRssTests
} from './helpers/t02-phase4a-csrf-incremental-tests.mjs';
import {
  runPreSanitizeEntityDecodeTests,
  runPhase4A1UrlRemnantHeadersTests
} from './helpers/t02-phase4a-entity-url-tests.mjs';

describe('02. Fixture-Backed Pinterest SSR HTML, Relay V3 Parsing & XSS Sanitization', () => {
  it('extracts canonical pin telemetry from tests/fixtures/pin-ssr-page.html and pin-v3-relay.json', async () => {
    await runFixtureSsrRelayParsingTests();
  });

  it('sanitizes XSS/CSS injection payloads in URLs, hex colors, and formatPin while encoding apostrophes', () => {
    runXssCssSanitizationTests();
  });
});

describe('02. Pinterest Transport, Circuit Breaker & 429 Non-Tombstoning', () => {
  it('trips PinterestCircuitBreaker on 5xx, dedups headers, honors skipCircuitBreaker & external AbortSignal', async () => {
    await runCircuitBreakerAndAbortTests();
  });

  it('never tombstones pins on HTTP 429 across fetchPinsBatchFromPidgets, fetchPinFromPinResource, fetchPinHybrid, and fetchPinFromPinterest', async () => {
    await runHttp429NonTombstoningTests();
  });

  it('enforces AUTH_COOKIE (_auth=1 intact, empty omits Cookie, 401/412 never trip breaker) vs ZERO_COOKIE (strips smuggled cookies)', async () => {
    await runAuthVsZeroCookieModeTests();
  });

  it('isolates 4 host circuit breakers and clamps Retry-After (integer seconds & HTTP-date) to [5s, 180s] with optional jitter extending openUntil', async () => {
    await runHostCircuitBreakerIsolationTests();
  });

  it('scales AimdConcurrencyController per host (+1 after 20 healthy 2xx with p95<1500ms, halves on 429/503/403/timeout, ignores 401/412/404)', async () => {
    await runAimdControllerScalingTests();
  });

  it('enforces live AIMD concurrency gating on pinterestFetch, abortable acquire(host, signal), resolveDispatcherAndFetch priority, and CircuitBreaker probeTimeoutMs + non-mutating isOpen()', async () => {
    await runLiveAimdFetchGatingTests();
  });

  it('executes fetchPinHybrid with PinResource/get PRIMARY (1 request when metrics present, SSR fallback only when missing, 1 request on 429/404)', async () => {
    await runFetchPinHybridPrimaryTests();
  });
});

describe('02. Math, Hydration Parity, Pin Intelligence TOAST Pruning & Conviction SSOT', () => {
  it('enforces reaction breakdown preservation, TOAST pruning, -ves lemmatization, and exact freshness gating', () => {
    runReactionsToastAndLemmatizationTests();
  });

  it('enforces 3-state hydration vs organic zero-save velocity math, pure sanitizeDossierTrajectory, and rolling gain span gates', () => {
    runHydrationVelocityConvictionMathTests();
  });
});

describe('02. Explicit Domain Visibility Policy (100% External Visible, Pinterest-Only Excluded)', () => {
  it('keeps YouTube, Facebook, Instagram, TikTok, Amazon, Etsy, amzn.to, bit.ly visible and excludes ONLY Pinterest internal domains', () => {
    runDomainVisibilityPolicyTests();
  });
});

describe('02. Two-Zone Cookie Router Enforcement', () => {
  it('routes Zone A with auth cookie and strips Cookie/CSRF completely on Zone B zero-cookie endpoints', async () => {
    await runTwoZoneCookieRouterTests();
  });
});

describe('02. Phase 4A Zero-Cookie CSRF Hygiene, Zero Inline Retries, 250x Incremental Sync & Universal Entity Decoding', () => {
  it('strips x-csrftoken case-insensitively alongside cookie in ZERO_COOKIE and forces 5 public resources onto ZERO_COOKIE', async () => {
    await runZeroCookieCsrfHygieneTests();
  });

  it('eliminates inline 429/403 double-retries across all creators.mjs fetchers (strictly 1 fetch per 429/403)', async () => {
    await runZeroInlineRetriesCreatorsTests();
  });

  it('upgrades fetchUserActivityPinsResource to page_size=250 with Incremental 7d Fast-Sync early stop and 4-arg compatibility', async () => {
    await runIncremental250xUserActivityTests();
  });

  it('implements zero-cookie fetchBoardPinsPidgets, fetchBoardRssPubDates, fetchSectionPinsPidgets, and decodes creator/board metadata', async () => {
    await runZeroCookieBoardPidgetsRssTests();
  });

  it('decodes HTML entities BEFORE sanitizeDestinationUrl across pin-formatter, pin-html-extractor, fetchPinsBatchFromPidgets, and autocomplete-service', async () => {
    await runPreSanitizeEntityDecodeTests();
  });

  it('enforces Phase 4A.1 P0-2 URL entity-remnant rejection, P2-1 Headers preservation & zero-cookie patterns, and P1-5 Showcase early-stop latch', async () => {
    await runPhase4A1UrlRemnantHeadersTests();
  });
});
