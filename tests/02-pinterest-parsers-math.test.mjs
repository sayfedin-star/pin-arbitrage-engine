/**
 * tests/02-pinterest-parsers-math.test.mjs
 *
 * Pure behavioral suite for Pinterest HTML/Relay V3 fixture parsing,
 * write-side URL/hex XSS sanitization, PinterestCircuitBreaker + pinterestFetch
 * transport hygiene, 429 non-tombstoning across fetchers, pin-intelligence TOAST
 * pruning & reactions object preservation, math SSOT, Two-Zone cookie router
 * isolation, and the explicit Domain Visibility Policy (100% external websites
 * visible; ONLY Pinterest internal hosts excluded).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  extractPinData,
  extractCanonicalNumericPinId,
  PINTEREST_CEILING_VALUE,
  normalizeCeilingMetric,
  sanitizeCeilingDelta,
  sanitizeStoredCeilingDelta,
  canonicalizeArticleUrlForCount,
  getStandardPinterestHeaders,
  formatPinterestAuthCookie,
  resolvePinterestCircuitBreaker,
  resolveDispatcherAndFetch,
  globalPinterestCircuitBreaker,
  globalTrendsCircuitBreaker,
  globalPinterestApiCircuitBreaker,
  AimdConcurrencyController,
  globalPinterestAimdController,
  pinterestFetch,
  fetchUrlGlobalSaves,
  fetchPinFromPinResource,
  fetchPinsBatchFromPidgets,
  fetchPinHybrid,
  fetchPinFromPinterest,
  fetchUserResource,
  fetchBoardsResource,
  fetchUserActivityPinsResource,
  fetchBoardFeedResource,
  fetchBoardSectionsResource,
  fetchBoardDetailUnauth,
  fetchCreatorLatestPinsPidgets,
  fetchBoardPinsPidgets,
  fetchBoardRssPubDates,
  fetchSectionPinsPidgets
} from '../src/core/pinterest/index.mjs';
import {
  PinterestCircuitBreaker,
  globalPidgetsCircuitBreaker,
  getPinterestXhrHeaders,
  exponentialBackoffWithFullJitter
} from '../src/core/pinterest/client.mjs';
import { searchMultiEntityAutocomplete } from '../src/modules/search/autocomplete-service.mjs';
import { findPinInTree, formatPin } from '../src/core/pinterest/pins.mjs';
import {
  parseCleanMetric,
  sanitizeHexColor,
  sanitizeDestinationUrl,
  sanitizeHttpUrl
} from '../src/core/pinterest/pin-metrics.mjs';
import {
  extractRelayCompletedPayloads
} from '../src/core/pinterest/pin-html-extractor.mjs';
import {
  calculateDailyVelocity,
  isRepinHydrationJump,
  isMultiStageHydrationJump,
  calculateRollingGainsFromSnapshots,
  computeCrossPillarConvictionScore,
  evaluateCanonicalHydrationRules,
  sanitizeDossierTrajectory
} from '../src/lib/math.mjs';
import {
  normalizeCleanDomain,
  normalizeWordLemma,
  sanitizeVisualAnnotations,
  buildRichPinMetadataPayload,
  shouldSkipFreshPinEnrichment,
  mineAnnotationNGrams
} from '../src/domain/pin-intelligence.mjs';
import {
  decodeHtmlEntities,
  normalizeCanonicalCreationMethod,
  normalizePinterestUsername,
  isDeadZeroOrOneCreator,
  resolveQualificationRules,
  qualifyPin,
  isPinQualified
} from '../src/domain/normalizers.mjs';
import {
  PINTEREST_INTERNAL_DOMAIN_SQL_REGEX,
  isPinterestInternalDomain,
  normalizeCleanDomain as normalizeStudioDomain
} from '../src/modules/domains/domain-constants.mjs';
import {
  COOKIE_ZONES,
  ENDPOINT_BOUNDARY_RULES,
  resolveUrlCookieZone,
  formatAuthSessionCookie,
  NewbornCookieRouter
} from '../src/modules/newborn/cookie-router.mjs';
import { normalizeCleanDomain as utilsNormalizeCleanDomain, formatEntityAgeFromDays } from '../src/utils.mjs';
import { loadFixtureText, loadFixtureJson, createMockFetchRouter, withMockedGlobalFetch, createMockSql } from './helpers/mock-harness.mjs';

describe('02. Fixture-Backed Pinterest SSR HTML, Relay V3 Parsing & XSS Sanitization', () => {
  it('extracts canonical pin telemetry from tests/fixtures/pin-ssr-page.html and pin-v3-relay.json', async () => {
    const htmlFixture = await loadFixtureText('pin-ssr-page.html');
    const relayFixture = await loadFixtureJson('pin-v3-relay.json');

    const relays = extractRelayCompletedPayloads(htmlFixture);
    assert.ok(Array.isArray(relays));

    const parsedHtml = extractPinData(htmlFixture, '123456789012345678');
    assert.ok(parsedHtml, 'SSR fixture must parse into a pin object');
    assert.match(String(parsedHtml.pin_id), /^\d+$/);
    assert.equal(extractPinData(htmlFixture, '123456789012345678').pin_id, parsedHtml.pin_id);

    const relayNode = findPinInTree(relayFixture, '70437491132581');
    assert.ok(relayNode, 'findPinInTree must locate the Relay V3 pin by numeric entityId');
    const parsedRelay = formatPin({ ...relayNode, id: relayNode.entityId });
    assert.ok(parsedRelay, 'V3 relay fixture must parse into a pin object');
    assert.equal(parsedRelay.pin_id, '70437491132581');
    assert.equal(parsedRelay.save_count, 23716);
    assert.equal(parsedRelay.repin_count, 15272);

    // Reject obfuscated e1_* IDs AND never fall back to shared visual-cluster aggregated_pin_data.id
    assert.equal(extractCanonicalNumericPinId({ id: '987654321098765' }), '987654321098765');
    assert.equal(extractCanonicalNumericPinId({ id: 'e1_abc123456789' }), null);
    assert.equal(
      extractCanonicalNumericPinId({ id: 'e1_abc123456789', aggregated_pin_data: { id: '99999999999999' } }),
      null,
      'extractCanonicalNumericPinId must never fall back to aggregated_pin_data.id'
    );

    assert.equal(canonicalizeArticleUrlForCount('https://WWW.Example.com/post/?utm_source=pinterest#top'), 'https://www.example.com/post/');
    assert.equal(canonicalizeArticleUrlForCount('https://example.com/recipe/?utm_source=pinterest&id=5#top'), 'https://example.com/recipe/?id=5');

    // Attribute-order-agnostic meta + multiple JSON-LD blocks + exact pin ID match
    const customHtml = `
      <html><head>
        <meta content="Baked Pasta Pin" property="og:title">
        <meta content="https://i.pinimg.com/originals/aa/bb/cc/pasta.jpg" name="og:image">
        <script type="application/ld+json">{"@type":"BreadcrumbList","itemListElement":[]}</script>
        <script type="application/ld+json">{"@type":"SocialMediaPosting","headline":"Baked Pasta","interactionStatistic":{"userInteractionCount":"1,420"}}</script>
        <script>window.__DATA__ = {"id":"99999999999999","repin_count":9999,"title":"Wrong Pin"};</script>
        <script>window.__TARGET__ = {"id":"11111111111111","repin_count":42,"title":"Exact Pin"};</script>
      </head><body></body></html>
    `;
    const extracted = extractPinData(customHtml, '11111111111111');
    assert.equal(extracted.pin_id, '11111111111111');
    assert.equal(extracted.title, 'Baked Pasta Pin');

    assert.equal(parseCleanMetric('50k', 0, { cap: 1000 }), 1000);
    assert.equal(parseCleanMetric('1,234', 0), 1234);
  });

  it('sanitizes XSS/CSS injection payloads in URLs, hex colors, and formatPin while encoding apostrophes', () => {
    assert.equal(sanitizeDestinationUrl('javascript:alert(1)'), '');
    assert.equal(sanitizeDestinationUrl('data:text/html,<script>alert(1)</script>'), '');
    assert.equal(sanitizeDestinationUrl('//evil.com/phish'), '');
    assert.equal(sanitizeDestinationUrl('/\\evil.com/phish'), '');
    assert.equal(sanitizeDestinationUrl('https://example.com/bad"quote'), '');
    assert.equal(
      sanitizeDestinationUrl("https://example.com/chef's-pasta?tag=grandma's"),
      'https://example.com/chef%27s-pasta?tag=grandma%27s'
    );

    assert.equal(sanitizeHttpUrl('javascript:alert(1)'), '');
    assert.equal(sanitizeHttpUrl('//evil.com/x'), '');
    assert.equal(sanitizeHttpUrl('HTTPS://Example.COM/recipe'), 'HTTPS://Example.COM/recipe');
    assert.equal(sanitizeHttpUrl('/ideas/soup/123/', { pinterestBase: true }), 'https://www.pinterest.com/ideas/soup/123/');

    assert.equal(sanitizeHexColor('#abc'), '#aabbcc');
    assert.equal(sanitizeHexColor('#e11d48'), '#e11d48');
    assert.equal(sanitizeHexColor('red; background-image: url(https://evil.com)', '#888888'), '#888888');
    assert.equal(sanitizeHexColor('#11223344', '#888888'), '#888888');

    const sanitizedPin = formatPin({
      id: '123456789012',
      title: 'Malicious Pin Test',
      link: 'javascript:alert(document.cookie)',
      dominant_color: '#fff; background: url(https://evil.com/leak)',
      images: { orig: { url: 'javascript:alert(2)' } },
      board: { url: '//evil.com/board' },
      repin_count: 0,
      aggregated_pin_data: { aggregated_stats: { saves: 0 } },
      reaction_counts: { '1': 12, '13': 5 },
      videos: { video_list: { V_720P: { url: 'https://v.pinimg.com/test.mp4' } } },
      pinner: { username: 'chef', is_verified_merchant: true },
      pin_join: { annotations_with_links: { 'Bad Tag': 'javascript:alert(3)' } }
    });
    assert.equal(sanitizedPin.link, '');
    assert.equal(sanitizedPin.dominant_color, '#888888');
    assert.equal(sanitizedPin.image_url, '');
    assert.equal(sanitizedPin.board_url, null);
    assert.equal(sanitizedPin.annotations[0].url, null);
    assert.equal(sanitizedPin.save_count, 0);
    assert.deepEqual(sanitizedPin.reactions, { '1': 12, '13': 5 });
    assert.equal(sanitizedPin.reaction_count, 17);
    assert.equal(sanitizedPin.is_video, true);
    assert.equal(sanitizedPin.creator_is_verified_merchant, true);

    // formatPin shallow grid item (omitted is_repin) MUST NOT infer root_age_verified=true, whereas explicit is_repin:false MUST
    const shallowGridPin = formatPin({
      id: '888777666555444',
      title: 'Shallow Grid Item',
      created_at: 'Mon, 16 Nov 2026 12:00:00 +0000',
      pinner: { username: 'gridchef' },
      repin_count: 18,
      aggregated_pin_data: { aggregated_stats: { saves: 60 } }
    });
    assert.equal(shallowGridPin.root_age_verified, false, 'Shallow grid item with omitted is_repin must set root_age_verified=false');
    assert.equal(shallowGridPin.root_pin_id, null, 'Shallow grid item with omitted is_repin must keep root_pin_id=null');
    assert.equal(shallowGridPin.has_explicit_repin_flag, false);

    const explicitOriginalPin = formatPin({
      id: '888777666555445',
      title: 'Explicit Original Pin',
      created_at: 'Mon, 16 Nov 2026 12:00:00 +0000',
      is_repin: false,
      pinner: { username: 'gridchef' },
      repin_count: 18,
      aggregated_pin_data: { aggregated_stats: { saves: 60 } }
    });
    assert.equal(explicitOriginalPin.root_age_verified, true, 'Explicit is_repin=false with created_at must set root_age_verified=true');
    assert.equal(explicitOriginalPin.root_pin_id, '888777666555445');
    assert.equal(explicitOriginalPin.has_explicit_repin_flag, true);

    assert.equal(decodeHtmlEntities('Mac &amp; Cheese &#39;26'), "Mac & Cheese '26");
    assert.equal(normalizeCanonicalCreationMethod('ios_share_extension'), 'ios_share_extension');
    assert.equal(normalizePinterestUsername('  @MyCreator/ '), 'mycreator');
    assert.equal(isDeadZeroOrOneCreator({ monthly_reach: 0, profile_views: 0, is_synced: true }), true);
    assert.equal(isDeadZeroOrOneCreator({ monthly_reach: 1, profile_views: 1, is_synced: true }), true);
    assert.equal(isDeadZeroOrOneCreator({ monthly_reach: 0, profile_views: 0, is_synced: true, account_type: 'own' }), true);
    assert.equal(isDeadZeroOrOneCreator({ monthly_reach: 1, profile_views: 1, is_synced: true, account_type: 'system' }), true);
    assert.equal(isDeadZeroOrOneCreator({ monthly_reach: 0, profile_views: 0, is_synced: false }), false);
    assert.equal(isDeadZeroOrOneCreator({ monthly_reach: 1, profile_views: 47, is_synced: true }), false);

    const rules = resolveQualificationRules({ min_saves: 50, max_age_days: 90 });
    const recentIso = new Date(Date.now() - 5 * 86400_000).toISOString();
    assert.equal(qualifyPin({ save_count: 120, repin_count: 30, created_at_pinterest: recentIso }, rules).qualified, true);
    assert.equal(isPinQualified({ save_count: 5, repin_count: 1, created_at_pinterest: recentIso }, rules), false);
    assert.equal(formatEntityAgeFromDays(45), '45d');
    assert.equal(formatEntityAgeFromDays(364.9), '1.0y');
    assert.equal(formatEntityAgeFromDays(364.2), '364d');
  });
});

describe('02. Pinterest Transport, Circuit Breaker & 429 Non-Tombstoning', () => {
  it('trips PinterestCircuitBreaker on 5xx, dedups headers, honors skipCircuitBreaker & external AbortSignal', async () => {
    const breaker = new PinterestCircuitBreaker({ failureThreshold: 2, resetTimeoutMs: 60000 });
    breaker.recordFailure(502);
    assert.equal(breaker.getState().consecutiveFailures, 1);
    assert.equal(breaker.getState().state, 'CLOSED');
    breaker.recordFailure(503);
    assert.equal(breaker.getState().state, 'OPEN');

    let capturedHeaders = null;
    await withMockedGlobalFetch(async (_url, init) => {
      capturedHeaders = init.headers;
      return new Response('{"ok":true}', { status: 200 });
    }, async () => {
      const res = await pinterestFetch('https://www.pinterest.com/resource/Test/', {
        headers: {
          'user-agent': 'CustomUA/1.0',
          'Accept': 'application/json',
          'accept-language': 'fr-FR'
        },
        circuitBreaker: breaker,
        skipCircuitBreaker: true
      });
      assert.equal(res.status, 200);
    });

    const headerKeysLower = Object.keys(capturedHeaders).map((k) => k.toLowerCase());
    assert.equal(new Set(headerKeysLower).size, headerKeysLower.length);
    const uaKey = Object.keys(capturedHeaders).find((k) => k.toLowerCase() === 'user-agent');
    assert.equal(capturedHeaders[uaKey], 'CustomUA/1.0');

    // External caller abort must NOT trip a fresh breaker
    const freshBreaker = new PinterestCircuitBreaker({ failureThreshold: 1, resetTimeoutMs: 60000 });
    const ac = new AbortController();
    await withMockedGlobalFetch(async (_url, init) => new Promise((_res, rej) => {
      const abortNow = () => rej(new DOMException('Caller cancelled', 'AbortError'));
      if (init?.signal?.aborted) return abortNow();
      init?.signal?.addEventListener('abort', abortNow, { once: true });
    }), async () => {
      const pending = pinterestFetch('https://www.pinterest.com/pin/123/', {
        signal: ac.signal,
        circuitBreaker: freshBreaker,
        maxRetries: 2
      });
      ac.abort();
      await assert.rejects(pending, (err) => err?.name === 'AbortError');
    });
    assert.equal(freshBreaker.getState().state, 'CLOSED');
    assert.equal(freshBreaker.getState().consecutiveFailures, 0);

    const badUrlRes = await fetchUrlGlobalSaves('javascript:alert(1)');
    assert.equal(badUrlRes.ok, false);
    assert.equal(badUrlRes.error, 'invalid_url');
  });

  it('never tombstones pins on HTTP 429 across fetchPinsBatchFromPidgets, fetchPinFromPinResource, fetchPinHybrid, and fetchPinFromPinterest', async () => {
    try {
      await withMockedGlobalFetch(async () => new Response('Too Many Requests', { status: 429 }), async () => {
        const pidgetsMap = await fetchPinsBatchFromPidgets(['100000000001'], {
          circuitBreaker: new PinterestCircuitBreaker({ failureThreshold: 5, resetTimeoutMs: 60000 }),
          sleepMs: 0
        });
        assert.equal(pidgetsMap.rateLimited, true);
        assert.equal(pidgetsMap.get('100000000001')?.is_transient_error, true);
        assert.equal(pidgetsMap.get('100000000001')?.is_missing, false);

        const pinResEnv = await fetchPinFromPinResource('100000000001', {
          returnEnvelope: true,
          circuitBreaker: new PinterestCircuitBreaker({ failureThreshold: 5, resetTimeoutMs: 60000 })
        });
        assert.equal(pinResEnv.status, 429);
        assert.equal(pinResEnv.rate_limited, true);
        assert.equal(pinResEnv.confirmed_deleted, false);

        const hybrid429 = await fetchPinHybrid('100000000001', {
          timeoutMs: 3000,
          circuitBreaker: new PinterestCircuitBreaker({ failureThreshold: 5, resetTimeoutMs: 60000 })
        });
        assert.equal(hybrid429.ok, false);
        assert.notEqual(hybrid429.confirmed_deleted, true, 'fetchPinHybrid HTTP 429 must NEVER set confirmed_deleted=true');

        const robust429 = await fetchPinFromPinterest('100000000001', {
          circuitBreaker: new PinterestCircuitBreaker({ failureThreshold: 5, resetTimeoutMs: 60000 })
        });
        assert.notEqual(robust429?.confirmed_deleted, true);
      });

      await withMockedGlobalFetch(async () => new Response('Not Found', { status: 404 }), async () => {
        const pinRes404 = await fetchPinFromPinResource('100000000001', {
          returnEnvelope: true,
          circuitBreaker: new PinterestCircuitBreaker({ failureThreshold: 5, resetTimeoutMs: 60000 })
        });
        assert.equal(pinRes404.status, 404);
        assert.equal(pinRes404.confirmed_deleted, true);
      });
    } finally {
      globalPinterestCircuitBreaker.reset();
      globalPidgetsCircuitBreaker.reset();
      globalTrendsCircuitBreaker.reset();
      globalPinterestApiCircuitBreaker.reset();
      globalPinterestAimdController.reset();
    }
  });

  it('enforces AUTH_COOKIE (_auth=1 intact, empty omits Cookie, 401/412 never trip breaker) vs ZERO_COOKIE (strips smuggled cookies)', async () => {
    try {
      globalPinterestCircuitBreaker.reset();
      globalPidgetsCircuitBreaker.reset();
      globalTrendsCircuitBreaker.reset();
      globalPinterestApiCircuitBreaker.reset();
      globalPinterestAimdController.reset();

      const authFormatted = formatPinterestAuthCookie('_pinterest_sess=sessionTokenABC; csrftoken=csrfXYZ; _auth=0');
      assert.match(authFormatted, /_pinterest_sess="?sessionTokenABC"?/);
      assert.match(authFormatted, /_auth=1/);
      assert.equal(formatPinterestAuthCookie(''), '');
      assert.equal(formatPinterestAuthCookie('   '), '');

      // Default ZERO_COOKIE strips ALL Cookie headers even if smuggled in cookie, extra, or extraHeaders
      const zeroDefaultHeaders = getStandardPinterestHeaders({
        cookie: '_pinterest_sess=leak1; _auth=1',
        extra: { Cookie: '_pinterest_sess=leak2; _auth=1' },
        extraHeaders: { cookie: '_pinterest_sess=leak3; _auth=1', 'X-Trace': 'ok' }
      });
      assert.equal(
        Object.keys(zeroDefaultHeaders).some((k) => k.toLowerCase() === 'cookie'),
        false,
        'Default ZERO_COOKIE must strip all smuggled Cookie headers'
      );
      assert.equal(zeroDefaultHeaders['X-Trace'], 'ok');

      // Explicit AUTH_COOKIE formats cookie with _auth=1 and omits Cookie cleanly when empty
      const authHeaders = getStandardPinterestHeaders({
        zone: 'AUTH_COOKIE',
        cookie: '_pinterest_sess=liveSess42; csrftoken=csrf42'
      });
      assert.match(authHeaders.Cookie, /_pinterest_sess="?liveSess42"?/);
      assert.match(authHeaders.Cookie, /_auth=1/);

      const emptyAuthHeaders = getStandardPinterestHeaders({
        zone: 'AUTH_COOKIE',
        cookie: ''
      });
      assert.equal(
        Object.keys(emptyAuthHeaders).some((k) => k.toLowerCase() === 'cookie'),
        false,
        'AUTH_COOKIE with empty cookie must omit Cookie header cleanly'
      );

      // pinterestFetch transport enforcement + 401/412 never trip breaker or lower AIMD
      const sentHeadersLog = [];
      let statusIdx = 0;
      const responseStatuses = [200, 401, 412, 200];
      const authBreaker = new PinterestCircuitBreaker({ failureThreshold: 1, resetTimeoutMs: 60_000 });
      const wwwLimitBefore = globalPinterestAimdController.getLimit('www');

      await withMockedGlobalFetch(async (url, init) => {
        sentHeadersLog.push({ url: String(url), headers: { ...(init?.headers || {}) } });
        const code = responseStatuses[statusIdx++] ?? 200;
        return new Response(JSON.stringify({ code }), { status: code });
      }, async () => {
        // 1. Default ZERO_COOKIE strips smuggled header
        await pinterestFetch('https://www.pinterest.com/resource/PinResource/get/', {
          headers: { Cookie: '_pinterest_sess=smuggled; _auth=1' },
          circuitBreaker: authBreaker
        });
        // 2. AUTH_COOKIE 401
        const r401 = await pinterestFetch('https://www.pinterest.com/resource/BaseSearchResource/get/', {
          zone: 'AUTH_COOKIE',
          cookie: '_pinterest_sess=authTok1; csrftoken=c1',
          circuitBreaker: authBreaker
        });
        assert.equal(r401.status, 401);
        // 3. AUTH_COOKIE 412
        const r412 = await pinterestFetch('https://www.pinterest.com/resource/BaseSearchResource/get/', {
          zone: 'AUTH_COOKIE',
          cookie: '_pinterest_sess=authTok1; csrftoken=c1',
          circuitBreaker: authBreaker
        });
        assert.equal(r412.status, 412);
        // 4. AUTH_COOKIE with empty cookie omits Cookie header
        await pinterestFetch('https://www.pinterest.com/resource/BaseSearchResource/get/', {
          zone: 'AUTH_COOKIE',
          cookie: '',
          circuitBreaker: authBreaker
        });
      });

      assert.equal(
        Object.keys(sentHeadersLog[0].headers).some((k) => k.toLowerCase() === 'cookie'),
        false,
        'pinterestFetch default ZERO_COOKIE must strip smuggled Cookie'
      );
      const authSentKey = Object.keys(sentHeadersLog[1].headers).find((k) => k.toLowerCase() === 'cookie');
      assert.ok(authSentKey, 'AUTH_COOKIE request with session must send Cookie header');
      assert.match(sentHeadersLog[1].headers[authSentKey], /_auth=1/);
      assert.match(sentHeadersLog[1].headers[authSentKey], /_pinterest_sess="?authTok1"?/);
      assert.equal(
        Object.keys(sentHeadersLog[3].headers).some((k) => k.toLowerCase() === 'cookie'),
        false,
        'pinterestFetch AUTH_COOKIE with empty cookie must omit Cookie'
      );
      assert.equal(authBreaker.getState().state, 'CLOSED', 'HTTP 401/412 must NEVER trip breaker');
      assert.equal(authBreaker.getState().consecutiveFailures, 0);
      assert.equal(globalPinterestAimdController.getLimit('www'), wwwLimitBefore, 'HTTP 401/412 must NEVER decrease AIMD concurrency');
    } finally {
      globalPinterestCircuitBreaker.reset();
      globalPidgetsCircuitBreaker.reset();
      globalTrendsCircuitBreaker.reset();
      globalPinterestApiCircuitBreaker.reset();
      globalPinterestAimdController.reset();
    }
  });

  it('isolates 4 host circuit breakers and clamps Retry-After (integer seconds & HTTP-date) to [5s, 180s] with optional jitter extending openUntil', async () => {
    try {
      globalPinterestCircuitBreaker.reset();
      globalPidgetsCircuitBreaker.reset();
      globalTrendsCircuitBreaker.reset();
      globalPinterestApiCircuitBreaker.reset();
      globalPinterestAimdController.reset();

      assert.equal(
        resolvePinterestCircuitBreaker('https://widgets.pinterest.com/v3/pidgets/pins/info/?pin_ids=1'),
        globalPidgetsCircuitBreaker
      );
      assert.equal(
        resolvePinterestCircuitBreaker('https://www.pinterest.com/resource/PinResource/get/'),
        globalPinterestCircuitBreaker
      );
      assert.equal(
        resolvePinterestCircuitBreaker('https://trends.pinterest.com/top_trends_filtered/'),
        globalTrendsCircuitBreaker
      );
      assert.equal(
        resolvePinterestCircuitBreaker('https://api.pinterest.com/v3/pins/'),
        globalPinterestApiCircuitBreaker
      );
      assert.equal(
        new Set([
          globalPidgetsCircuitBreaker,
          globalPinterestCircuitBreaker,
          globalTrendsCircuitBreaker,
          globalPinterestApiCircuitBreaker
        ]).size,
        4,
        'All 4 Pinterest host circuit breakers must be distinct instances'
      );

      // Trends 429 trips ONLY globalTrendsCircuitBreaker; Pidgets & www stay CLOSED and operational
      await withMockedGlobalFetch(async (url) => {
        if (String(url).includes('trends.pinterest.com')) {
          return new Response('Too Many Requests', { status: 429, headers: { 'retry-after': '45' } });
        }
        return new Response('{"ok":true}', { status: 200 });
      }, async () => {
        for (let i = 0; i < 6 && globalTrendsCircuitBreaker.getState().state !== 'OPEN'; i++) {
          const res = await pinterestFetch('https://trends.pinterest.com/top_trends_filtered/');
          assert.equal(res.status, 429);
        }
        assert.equal(globalTrendsCircuitBreaker.getState().state, 'OPEN');
        assert.equal(globalPidgetsCircuitBreaker.getState().state, 'CLOSED');
        assert.equal(globalPinterestCircuitBreaker.getState().state, 'CLOSED');
        assert.equal(globalPinterestApiCircuitBreaker.getState().state, 'CLOSED');

        const pidgetsOk = await pinterestFetch('https://widgets.pinterest.com/v3/pidgets/pins/info/?pin_ids=1');
        const wwwOk = await pinterestFetch('https://www.pinterest.com/pin/123456789012/');
        assert.equal(pidgetsOk.status, 200);
        assert.equal(wwwOk.status, 200);
      });

      // Retry-After clamping [5_000, 180_000] ms + HTTP-date + monotonic openUntil extension + ±20% jitter
      const now = 1_760_000_000_000;
      const detBreaker = new PinterestCircuitBreaker({
        failureThreshold: 1,
        baseCooldownMs: 5_000,
        resetTimeoutMs: 5_000,
        jitterRatio: 0
      });

      // Lower clamp: 1s -> 5_000ms
      detBreaker.recordFailure(429, now, '1');
      assert.equal(detBreaker.getState().state, 'OPEN');
      assert.equal(detBreaker.openUntil, now + 5_000);

      // Upper clamp: 600s -> 180_000ms
      detBreaker.reset();
      detBreaker.trip('HTTP 429', now, '600');
      assert.equal(detBreaker.openUntil, now + 180_000);

      // HTTP-date parsing: now + 60s -> now + 60_000ms
      detBreaker.reset();
      const httpDate60s = new Date(now + 60_000).toUTCString();
      detBreaker.trip('HTTP 429', now, httpDate60s);
      assert.equal(detBreaker.openUntil, now + 60_000);

      // Monotonic openUntil while OPEN: shorter Retry-After never shrinks; longer extends
      detBreaker.recordFailure(429, now, '10');
      assert.equal(detBreaker.openUntil, now + 60_000, 'Shorter Retry-After must never shrink openUntil');
      detBreaker.recordFailure(429, now, '120');
      assert.equal(detBreaker.openUntil, now + 120_000, 'Longer Retry-After while OPEN must extend openUntil');

      // Explicit jitterRatio: 0.2 with deterministic randomFn (0 -> -20%, 1 -> +20%)
      const lowJitterBreaker = new PinterestCircuitBreaker({
        failureThreshold: 1,
        baseCooldownMs: 5_000,
        resetTimeoutMs: 5_000,
        jitterRatio: 0.2,
        randomFn: () => 0
      });
      lowJitterBreaker.trip('HTTP 429', now, '60');
      assert.equal(lowJitterBreaker.openUntil, now + 48_000);

      const highJitterBreaker = new PinterestCircuitBreaker({
        failureThreshold: 1,
        baseCooldownMs: 5_000,
        resetTimeoutMs: 5_000,
        jitterRatio: 0.2,
        randomFn: () => 1
      });
      highJitterBreaker.trip('HTTP 429', now, '60');
      assert.equal(highJitterBreaker.openUntil, now + 72_000);
    } finally {
      globalPinterestCircuitBreaker.reset();
      globalPidgetsCircuitBreaker.reset();
      globalTrendsCircuitBreaker.reset();
      globalPinterestApiCircuitBreaker.reset();
      globalPinterestAimdController.reset();
    }
  });

  it('scales AimdConcurrencyController per host (+1 after 20 healthy 2xx with p95<1500ms, halves on 429/503/403/timeout, ignores 401/412/404)', async () => {
    const aimd = new AimdConcurrencyController();
    assert.ok(globalPinterestAimdController instanceof AimdConcurrencyController);

    // Host resolution & per-host profiles: widgets 4/1/6, www 4/1/8, trends 2/1/4, api 2/1/4
    assert.equal(aimd.resolveHost('https://widgets.pinterest.com/v3/pidgets/pins/info/'), 'widgets.pinterest.com');
    assert.equal(aimd.resolveHost('widgets'), 'widgets.pinterest.com');
    assert.equal(aimd.resolveHost('https://www.pinterest.com/pin/123/'), 'www.pinterest.com');
    assert.equal(aimd.resolveHost('https://trends.pinterest.com/top_trends_filtered/'), 'trends.pinterest.com');
    assert.equal(aimd.resolveHost('https://api.pinterest.com/v3/pins/'), 'api.pinterest.com');

    assert.equal(aimd.getLimit('widgets'), 4);
    assert.equal(aimd.getLimit('www'), 4);
    assert.equal(aimd.getLimit('trends'), 2);
    assert.equal(aimd.getLimit('api'), 2);

    // Additive increase: +1 after 20 consecutive healthy 2xx with p95 < 1500ms, capped at max (widgets max=6)
    for (let i = 0; i < 19; i++) aimd.recordSuccess('widgets', 220, 200);
    assert.equal(aimd.getLimit('widgets'), 4, 'Limit must not increase before 20 consecutive 2xx');
    aimd.recordSuccess('widgets', 220, 200);
    assert.equal(aimd.getLimit('widgets'), 5);
    for (let i = 0; i < 20; i++) aimd.recordSuccess('widgets', 250, 200);
    assert.equal(aimd.getLimit('widgets'), 6);
    for (let i = 0; i < 20; i++) aimd.recordSuccess('widgets', 250, 200);
    assert.equal(aimd.getLimit('widgets'), 6, 'widgets concurrency must stay capped at max 6');

    // Slow p95 gate: no +1 when 20-sample p95 >= 1500ms
    for (let i = 0; i < 18; i++) aimd.recordSuccess('www', 200, 200);
    aimd.recordSuccess('www', 1600, 200);
    aimd.recordSuccess('www', 1800, 200);
    assert.equal(aimd.getLimit('www'), 4, 'p95 >= 1500ms must suppress additive increase');

    // Next 20 fast 2xx -> steps up 4 -> 5
    for (let i = 0; i < 20; i++) aimd.recordSuccess('www', 300, 200);
    assert.equal(aimd.getLimit('www'), 5);

    // Multiplicative decrease: Math.max(min, Math.floor(limit * 0.5)) on 429, 503, 403, timeout
    aimd.recordFailure('www', 429);
    assert.equal(aimd.getLimit('www'), 2);
    aimd.recordFailure('www', 503);
    assert.equal(aimd.getLimit('www'), 1);
    aimd.recordFailure('www', 403);
    assert.equal(aimd.getLimit('www'), 1, 'www concurrency must clamp at min 1');

    aimd.recordFailure('widgets', 'TIMEOUT');
    assert.equal(aimd.getLimit('widgets'), 3);

    // Non-throttle statuses (401, 412, 404) MUST NOT reduce concurrency
    aimd.recordFailure('trends', 401);
    aimd.recordFailure('trends', 412);
    aimd.recordFailure('trends', 404);
    assert.equal(aimd.getLimit('trends'), 2, '401/412/404 must leave concurrency unchanged');

    // acquire(), run(), getSnapshot(), reset()
    const release = await aimd.acquire('api');
    assert.equal(typeof release, 'function');
    release();
    const runOut = await aimd.run('api', async () => 'aimd-ok');
    assert.equal(runOut, 'aimd-ok');
    const snap = aimd.getSnapshot();
    assert.ok(snap && snap['widgets.pinterest.com'] && snap['www.pinterest.com'] && snap['trends.pinterest.com'] && snap['api.pinterest.com']);
    aimd.reset();
    assert.equal(aimd.getLimit('widgets'), 4);
    assert.equal(aimd.getLimit('www'), 4);
    assert.equal(aimd.getLimit('trends'), 2);
    assert.equal(aimd.getLimit('api'), 2);
  });

  it('enforces live AIMD concurrency gating on pinterestFetch, abortable acquire(host, signal), resolveDispatcherAndFetch priority, and CircuitBreaker probeTimeoutMs + non-mutating isOpen()', async () => {
    try {
      globalPinterestCircuitBreaker.reset();
      globalPidgetsCircuitBreaker.reset();
      globalTrendsCircuitBreaker.reset();
      globalPinterestApiCircuitBreaker.reset();
      globalPinterestAimdController.reset();

      // 1. resolveDispatcherAndFetch priority rules (custom fetchImpl > mocked globalThis.fetch > dispatcher.fetch)
      const fakePoolFetch = async () => new Response('pool', { status: 200 });
      const fakePool = { fetch: fakePoolFetch };
      const fakeMultiOrigin = {
        getDispatcherForOrigin: () => fakePool,
        fetch: fakePoolFetch
      };
      const customFetch = async () => new Response('custom', { status: 200 });

      const customRes = resolveDispatcherAndFetch('https://www.pinterest.com/pin/1/', {
        dispatcher: fakeMultiOrigin,
        fetchImpl: customFetch
      });
      assert.equal(customRes.fetchFn, customFetch);
      assert.equal(customRes.effectiveDispatcher, fakePool);

      const livePoolRes = resolveDispatcherAndFetch('https://www.pinterest.com/pin/1/', {
        dispatcher: fakeMultiOrigin
      });
      assert.equal(livePoolRes.fetchFn, fakePoolFetch);
      assert.equal(livePoolRes.effectiveDispatcher, fakePool);

      await withMockedGlobalFetch(async () => new Response('mocked', { status: 200 }), async () => {
        const mockedRes = resolveDispatcherAndFetch('https://www.pinterest.com/pin/1/', {
          dispatcher: fakeMultiOrigin
        });
        assert.equal(mockedRes.fetchFn, globalThis.fetch);
        assert.equal(mockedRes.effectiveDispatcher, null, 'Mocked globalThis.fetch must not receive undici Pool dispatcher');
      });

      // 2. Live AIMD concurrency gating on pinterestFetch (halved limit=2 caps 6 concurrent calls at peakInFlight <= 2)
      const gatedAimd = new AimdConcurrencyController();
      gatedAimd.recordFailure('www.pinterest.com', 429);
      assert.equal(gatedAimd.getLimit('www'), 2);

      let inFlight = 0;
      let peakInFlight = 0;
      const gatedBreaker = new PinterestCircuitBreaker({ failureThreshold: 5, resetTimeoutMs: 60_000 });
      await withMockedGlobalFetch(async () => {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 25));
        inFlight -= 1;
        return new Response('{"ok":true}', { status: 200 });
      }, async () => {
        const responses = await Promise.all(
          Array.from({ length: 6 }, (_, i) => pinterestFetch(`https://www.pinterest.com/pin/1000000000${i}/`, {
            circuitBreaker: gatedBreaker,
            aimdController: gatedAimd
          }))
        );
        assert.equal(responses.every((r) => r.status === 200), true);
      });
      assert.ok(peakInFlight >= 1 && peakInFlight <= 2, `Expected peakInFlight <= 2 under halved AIMD limit, got ${peakInFlight}`);
      assert.equal(gatedAimd.getSnapshot()['www.pinterest.com'].inFlight, 0, 'AIMD inFlight must drain back to 0');

      // 3. Queued acquire(host, signal) aborts cleanly on AbortController.abort() without leaking inFlight
      const abortAimd = new AimdConcurrencyController();
      abortAimd.recordFailure('trends', 429);
      assert.equal(abortAimd.getLimit('trends'), 1);

      const releaseHeld = await abortAimd.acquire('trends');
      const abortCtrl = new AbortController();
      const queuedAcq = abortAimd.acquire('trends', abortCtrl.signal);
      abortCtrl.abort(new DOMException('Queued acquire cancelled', 'AbortError'));
      await assert.rejects(queuedAcq, (err) => err?.name === 'AbortError');
      await assert.rejects(abortAimd.acquire('trends', abortCtrl.signal), (err) => err?.name === 'AbortError');
      releaseHeld();
      assert.equal(abortAimd.getSnapshot()['trends.pinterest.com'].inFlight, 0, 'Aborted queued acquire must never leak inFlight');
      const releaseAfter = await abortAimd.acquire('trends');
      releaseAfter();
      assert.equal(abortAimd.getSnapshot()['trends.pinterest.com'].inFlight, 0);

      // 4. CircuitBreaker probeTimeoutMs auto-reclaim recovery + non-mutating isOpen()
      const t0 = 1_760_000_000_000;
      const probeBreaker = new PinterestCircuitBreaker({
        failureThreshold: 1,
        baseCooldownMs: 10_000,
        probeTimeoutMs: 5_000,
        jitterRatio: 0
      });
      probeBreaker.trip('HTTP 429', t0);
      assert.equal(probeBreaker.isOpen(t0 + 4_000), true);
      assert.equal(probeBreaker.state, 'OPEN');
      assert.equal(probeBreaker.probeInFlight, false);

      // Past cooldown deadline: isOpen() returns false WITHOUT mutating state or probeInFlight
      assert.equal(probeBreaker.isOpen(t0 + 10_001), false);
      assert.equal(probeBreaker.state, 'OPEN', 'isOpen() must remain strictly non-mutating');
      assert.equal(probeBreaker.probeInFlight, false, 'isOpen() must not acquire probeInFlight');

      // First canExecute() acquires HALF_OPEN probe; second is blocked until probeTimeoutMs elapses, then auto-reclaims
      assert.equal(probeBreaker.canExecute(t0 + 10_001), true);
      assert.equal(probeBreaker.state, 'HALF_OPEN');
      assert.equal(probeBreaker.probeInFlight, true);
      assert.equal(probeBreaker.canExecute(t0 + 12_000), false, 'Concurrent probe must be rejected before probeTimeoutMs');
      assert.equal(probeBreaker.canExecute(t0 + 15_001), true, 'Stale probe past probeTimeoutMs must auto-reclaim cleanly');
      assert.equal(probeBreaker.state, 'HALF_OPEN');
      assert.equal(probeBreaker.probeInFlight, true);
      probeBreaker.recordSuccess(t0 + 15_100);
      assert.equal(probeBreaker.state, 'CLOSED');
      assert.equal(probeBreaker.probeInFlight, false);
    } finally {
      globalPinterestCircuitBreaker.reset();
      globalPidgetsCircuitBreaker.reset();
      globalTrendsCircuitBreaker.reset();
      globalPinterestApiCircuitBreaker.reset();
      globalPinterestAimdController.reset();
    }
  });

  it('executes fetchPinHybrid with PinResource/get PRIMARY (1 request when metrics present, SSR fallback only when missing, 1 request on 429/404)', async () => {
    const htmlFixture = await loadFixtureText('pin-ssr-page.html');
    try {
      globalPinterestCircuitBreaker.reset();
      globalPidgetsCircuitBreaker.reset();
      globalTrendsCircuitBreaker.reset();
      globalPinterestApiCircuitBreaker.reset();
      globalPinterestAimdController.reset();

      // 1. Explicit metrics in PinResource/get -> 1 request only, SSR HTML skipped
      const mockPrimary = createMockFetchRouter([
        {
          match: /PinResource\/get/i,
          json: {
            resource_response: {
              data: {
                id: '100000000001',
                title: 'Fast PinResource Primary',
                repin_count: 45,
                created_at: 'Mon, 02 Nov 2026 10:00:00 +0000',
                aggregated_pin_data: { aggregated_stats: { saves: 320 } },
                pinner: { username: 'fastchef' }
              }
            }
          }
        }
      ]);
      await withMockedGlobalFetch(mockPrimary, async () => {
        const res = await fetchPinHybrid('100000000001', {
          circuitBreaker: new PinterestCircuitBreaker({ failureThreshold: 5, resetTimeoutMs: 60_000 })
        });
        assert.equal(res.ok, true);
        const pin = res.data || res.pin;
        assert.ok(pin, 'fetchPinHybrid must return normalized pin payload');
        assert.equal(pin.save_count ?? pin.saves, 320);
        assert.equal(pin.repin_count ?? pin.repins, 45);
      });
      assert.equal(mockPrimary.requests.length, 1, 'Explicit metrics in PinResource/get must complete in 1 request');
      assert.match(mockPrimary.requests[0].url, /PinResource\/get/i);

      // 2. Missing explicit metrics in PinResource/get -> SSR HTML fallback ONCE merging Stage 1 structural fields
      const mockFallback = createMockFetchRouter([
        {
          match: /PinResource\/get/i,
          json: {
            resource_response: {
              data: {
                id: '100000000002',
                title: 'Structural Stage 1',
                aggregated_pin_data: {},
                canonical_pin_id: '999888777666555',
                pinner: { username: 'stage1creator' },
                pin_join: { visual_annotation: ['Cozy Pasta'] }
              }
            }
          }
        },
        {
          match: /\/pin\/100000000002\/?$/i,
          contentType: 'text/html; charset=utf-8',
          text: htmlFixture.replaceAll('70437491132581', '100000000002')
        }
      ]);
      await withMockedGlobalFetch(mockFallback, async () => {
        const res = await fetchPinHybrid('100000000002', {
          circuitBreaker: new PinterestCircuitBreaker({ failureThreshold: 5, resetTimeoutMs: 60_000 })
        });
        assert.equal(res.ok, true);
        const pin = res.data || res.pin;
        assert.ok(pin);
        assert.equal(pin.save_count ?? pin.saves, 23716, 'SSR HTML fallback must populate missing saves metric');
      });
      assert.equal(mockFallback.requests.length, 2, 'Missing metrics must call PinResource/get then SSR HTML once');
      assert.match(mockFallback.requests[0].url, /PinResource\/get/i);
      assert.match(mockFallback.requests[1].url, /\/pin\/100000000002\/?$/i);

      // 3. HTTP 429 on PinResource/get -> strictly 1 request, zero retry bounce, zero SSR HTML fallback
      const mock429 = createMockFetchRouter([
        { match: /PinResource\/get/i, status: 429, text: 'Too Many Requests' }
      ]);
      await withMockedGlobalFetch(mock429, async () => {
        const res = await fetchPinHybrid('100000000003', {
          circuitBreaker: new PinterestCircuitBreaker({ failureThreshold: 5, resetTimeoutMs: 60_000 })
        });
        assert.equal(res.ok, false);
        assert.equal(res.status, 429);
        assert.equal(res.rate_limited, true);
        assert.equal(res.confirmed_deleted, false);
      });
      assert.equal(mock429.requests.length, 1, 'HTTP 429 must terminate after 1 request with zero retry bounce');
    } finally {
      globalPinterestCircuitBreaker.reset();
      globalPidgetsCircuitBreaker.reset();
      globalTrendsCircuitBreaker.reset();
      globalPinterestApiCircuitBreaker.reset();
      globalPinterestAimdController.reset();
    }
  });
});

describe('02. Math, Hydration Parity, Pin Intelligence TOAST Pruning & Conviction SSOT', () => {
  it('enforces reaction breakdown preservation, TOAST pruning, -ves lemmatization, and exact freshness gating', () => {
    assert.equal(normalizeWordLemma('leaves'), 'leaf');
    assert.equal(normalizeWordLemma('knives'), 'knife');
    assert.equal(normalizeWordLemma('loaves'), 'loaf');
    assert.equal(normalizeWordLemma('wolves'), 'wolf');
    assert.equal(normalizeWordLemma('gloves'), 'glove');

    const meta = buildRichPinMetadataPayload(
      {
        pin_id: '555555555555',
        reactions: { '1': 12, '13': 8, '5': 3 },
        raw_pin: { huge: 'blob' },
        story_pin_data: { pages: [] }
      },
      { existing_key: 'keep-me', raw_pin: { old: 'blob' }, videos: { should_prune: true } }
    );
    assert.equal(meta.existing_key, 'keep-me');
    assert.deepEqual(meta.reactions, { '1': 12, '13': 8, '5': 3 });
    assert.equal(meta.reaction_count, 23);
    assert.equal('raw_pin' in meta, false, 'TOAST bloat raw_pin must be pruned');
    assert.equal('story_pin_data' in meta, false, 'TOAST bloat story_pin_data must be pruned');
    assert.equal('videos' in meta, false, 'TOAST bloat videos must be pruned');
    assert.equal(buildRichPinMetadataPayload({ pin_id: '123456789012', reaction_counts: null }).reaction_count, 0);

    const ngrams = mineAnnotationNGrams([
      { pin_id: '1', save_count: NaN, daily_save_velocity: NaN, visual_annotations: ['chocolate cake', 'fudge brownie'] },
      { pin_id: '2', save_count: 500, daily_save_velocity: 10, visual_annotations: ['chocolate cake', 'fudge brownie'] },
      { pin_id: '3', save_count: 100, daily_save_velocity: 2, visual_annotations: ['chocolate cake', 'vanilla frosting'] }
    ], { minPairPins: 2, minTripletPins: 2 });
    assert.ok(ngrams.tagPairs.length >= 1);
    assert.ok(Number.isFinite(ngrams.tagPairs[0].total_saves));
    assert.ok(Number.isFinite(ngrams.tagPairs[0].avg_velocity));

    const nowMs = Date.parse('2026-11-20T12:00:00Z');
    const freshPin = {
      pin_id: '1',
      last_scraped_at: new Date(nowMs - 2 * 3600_000).toISOString(),
      is_hydrated: true,
      save_count: 100,
      repin_count: 20,
      delta_repins_24h: 0,
      title: 'Valid Pin Title',
      image_url: 'https://i.pinimg.com/test.jpg',
      created_at_pinterest: '2026-01-01T00:00:00Z',
      metadata: { description: 'Some description', pinner_username: 'chef', board_name: 'Recipes', visual_annotations: ['pasta'] }
    };
    assert.equal(shouldSkipFreshPinEnrichment(freshPin, 18, nowMs), true);
    assert.equal(shouldSkipFreshPinEnrichment({ ...freshPin, last_scraped_at: new Date(nowMs - 30 * 3600_000).toISOString() }, 18, nowMs), false);
    assert.equal(shouldSkipFreshPinEnrichment({ ...freshPin, save_count: null, is_hydrated: false }, 18, nowMs), false);
  });

  it('enforces 3-state hydration vs organic zero-save velocity math, pure sanitizeDossierTrajectory, and rolling gain span gates', () => {
    assert.throws(() => calculateDailyVelocity(150, 100, 2), TypeError);
    assert.equal(
      calculateDailyVelocity({
        currentSaves: 150,
        baselineSaves: 100,
        currentDate: '2026-01-03T00:00:00Z',
        baselineDate: '2026-01-01T00:00:00Z'
      }),
      25
    );
    assert.equal(
      calculateDailyVelocity({
        currentSaves: 100,
        baselineSaves: 150,
        currentDate: '2026-01-02T00:00:00Z',
        baselineDate: '2026-01-01T00:00:00Z'
      }),
      0
    );

    // 3-State Hydration vs Organic Zero-Save Velocity Math
    // State 1: Unhydrated baseline (NULL -> 15 = 0; prev.is_hydrated=false 0 -> 15 = 0)
    assert.equal(evaluateCanonicalHydrationRules(15, null, 0, 0), true, 'State 1: NULL -> 15 must be flagged as hydration jump');
    assert.equal(
      calculateDailyVelocity({
        currentSaves: 15,
        baselineSaves: null,
        currentDate: '2026-11-20T00:00:00Z',
        baselineDate: '2026-11-19T00:00:00Z'
      }),
      0,
      'State 1: NULL -> 15 velocity must be 0'
    );
    assert.equal(
      evaluateCanonicalHydrationRules(15, 0, 0, 0, { prevIsHydrated: false }),
      true,
      'State 1: prev.is_hydrated=false 0 -> 15 must be flagged as hydration jump'
    );
    assert.equal(
      calculateDailyVelocity({
        currentSaves: 15,
        baselineSaves: 0,
        prevIsHydrated: false,
        currentDate: '2026-11-20T00:00:00Z',
        baselineDate: '2026-11-19T00:00:00Z'
      }),
      0,
      'State 1: prev.is_hydrated=false 0 -> 15 velocity must be 0'
    );

    // State 2: Explicitly hydrated zero -> genuine organic newborn growth
    assert.equal(
      evaluateCanonicalHydrationRules(12, 0, 4, 0, { prevIsHydrated: true, elapsedDays: 1 }),
      false,
      'State 2: hydrated 0 -> 12 must NOT be flagged as hydration jump'
    );
    assert.equal(
      calculateDailyVelocity({
        currentSaves: 12,
        baselineSaves: 0,
        currentRepins: 4,
        baselineRepins: 0,
        prevIsHydrated: true,
        currentDate: '2026-11-20T00:00:00Z',
        baselineDate: '2026-11-19T00:00:00Z'
      }),
      12,
      'State 2: hydrated 0 -> 12 velocity must equal 12'
    );
    assert.equal(
      evaluateCanonicalHydrationRules(35, 0, 8, 0, { prevIsHydrated: true, elapsedDays: 1, pinAgeDays: 7 }),
      false,
      'State 2: hydrated newborn <=14d 0 -> 35 must NOT be flagged as hydration jump'
    );
    assert.equal(
      calculateDailyVelocity({
        currentSaves: 35,
        baselineSaves: 0,
        currentRepins: 8,
        baselineRepins: 0,
        prevIsHydrated: true,
        pinAgeDays: 7,
        currentDate: '2026-11-20T00:00:00Z',
        baselineDate: '2026-11-19T00:00:00Z'
      }),
      35,
      'State 2: hydrated newborn <=14d 0 -> 35 velocity must equal 35'
    );

    // State 3: Delayed lifetime counter spike suppression (0->50, 0->500, age>14d 0->30, curRepins>=25)
    assert.equal(
      evaluateCanonicalHydrationRules(50, 0, 8, 0, { prevIsHydrated: true, elapsedDays: 1, pinAgeDays: 7 }),
      true,
      'State 3: hydrated 0 -> 50 must be suppressed'
    );
    assert.equal(
      calculateDailyVelocity({
        currentSaves: 50,
        baselineSaves: 0,
        currentRepins: 8,
        baselineRepins: 0,
        prevIsHydrated: true,
        pinAgeDays: 7,
        currentDate: '2026-11-20T00:00:00Z',
        baselineDate: '2026-11-19T00:00:00Z'
      }),
      0
    );
    assert.equal(
      calculateDailyVelocity({
        currentSaves: 500,
        baselineSaves: 0,
        currentRepins: 10,
        baselineRepins: 0,
        prevIsHydrated: true,
        pinAgeDays: 7,
        currentDate: '2026-11-20T00:00:00Z',
        baselineDate: '2026-11-19T00:00:00Z'
      }),
      0,
      'State 3: hydrated 0 -> 500 must be suppressed to 0'
    );
    assert.equal(
      calculateDailyVelocity({
        currentSaves: 30,
        baselineSaves: 0,
        currentRepins: 5,
        baselineRepins: 0,
        prevIsHydrated: true,
        pinAgeDays: 20,
        currentDate: '2026-11-20T00:00:00Z',
        baselineDate: '2026-11-19T00:00:00Z'
      }),
      0,
      'State 3: age > 14d 0 -> 30 must be suppressed to 0'
    );
    assert.equal(
      calculateDailyVelocity({
        currentSaves: 12,
        baselineSaves: 0,
        currentRepins: 25,
        baselineRepins: 0,
        prevIsHydrated: true,
        pinAgeDays: 5,
        currentDate: '2026-11-20T00:00:00Z',
        baselineDate: '2026-11-19T00:00:00Z'
      }),
      0,
      'State 3: curRepins >= 25 on 0 -> 12 must be suppressed to 0'
    );

    assert.equal(isRepinHydrationJump(0, 50), true, '0 -> 50 repin jump must trigger hydration jump');
    assert.equal(isRepinHydrationJump(0, 5), false, '0 -> 5 organic growth must not trigger hydration jump');
    assert.equal(isMultiStageHydrationJump({ prevSaves: 0, currSaves: 500 }), true);

    // isRepinHydrationJump object-pair State 1 / State 2 / State 3 parity
    assert.equal(
      isRepinHydrationJump({ save_count: 0, repin_count: 0 }, { save_count: 0, repin_count: 10 }),
      true,
      'State 1: omitted is_hydrated on 0/0 -> 0/10 must flag repin hydration jump'
    );
    assert.equal(
      isRepinHydrationJump({ save_count: 0, repin_count: 0, is_hydrated: false }, { save_count: 12, repin_count: 8 }),
      true,
      'State 1: explicit is_hydrated=false on 0/0 -> 12/8 must flag repin hydration jump'
    );
    assert.equal(
      isRepinHydrationJump({ save_count: 0, repin_count: 0, is_hydrated: true }, { save_count: 12, repin_count: 8 }),
      false,
      'State 2: hydrated 0/0 -> 12/8 organic growth must NOT flag repin hydration jump'
    );
    assert.equal(
      isRepinHydrationJump(
        { save_count: 0, repin_count: 0, is_hydrated: true },
        { save_count: 35, repin_count: 10 },
        { pinAgeDays: 5, elapsedDays: 1 }
      ),
      false,
      'State 2: hydrated newborn <=14d 0/0 -> 35/10 must NOT flag repin hydration jump'
    );
    assert.equal(
      isRepinHydrationJump({ save_count: 0, repin_count: 0, is_hydrated: true }, { save_count: 12, repin_count: 25 }),
      true,
      'State 3: hydrated 0/0 -> repin_count=25 spike must flag repin hydration jump'
    );
    assert.equal(
      isRepinHydrationJump(
        { save_count: 0, repin_count: 0, is_hydrated: true },
        { save_count: 50, repin_count: 10 },
        { pinAgeDays: 5, elapsedDays: 1 }
      ),
      true,
      'State 3: hydrated 0/0 -> save_count=50 spike must flag repin hydration jump'
    );

    assert.equal(evaluateCanonicalHydrationRules(50, 0, 0, 0), true);
    assert.equal(evaluateCanonicalHydrationRules(600, 50, 0, 0), false);
    assert.equal(evaluateCanonicalHydrationRules(1200, 50, 0, 0), false);
    assert.equal(evaluateCanonicalHydrationRules(2200, 50, 0, 0), true);
    assert.equal(evaluateCanonicalHydrationRules(10000, 1000, 0, 0), true);

    const rolling = calculateRollingGainsFromSnapshots([
      { recorded_date: '2026-01-01', save_count: 100, repin_count: 20 },
      { recorded_date: '2026-01-06', save_count: 250, repin_count: 60 },
      { recorded_date: '2026-01-08', save_count: 400, repin_count: 110 }
    ]);
    assert.ok(rolling.gains_7d >= 150);

    const withJump = calculateRollingGainsFromSnapshots([
      { recorded_date: '2026-11-20', save_count: 520, repin_count: 120 },
      { recorded_date: '2026-11-19', save_count: 500, repin_count: 100 },
      { recorded_date: '2026-11-18', save_count: 0, repin_count: 0 }
    ], '2026-11-20');
    assert.equal(withJump.delta_saves_24h, 20);
    assert.equal(withJump.gains_7d, null);

    // Omitted prevIsHydrated on prev=0 must default to State 1 unhydrated (matching SQL COALESCE(prev.is_hydrated, FALSE))
    assert.equal(
      evaluateCanonicalHydrationRules(12, 0, 4, 0),
      true,
      'Omitted prevIsHydrated on 0 -> 12 must suppress as State 1 unhydrated jump'
    );

    // calculateRollingGainsFromSnapshots 3-State Regression Assertions
    // State 1: { save_count: null, is_hydrated: false } -> 15, { save_count: 0, is_hydrated: false } -> 15, and omitted is_hydrated { save_count: 0 } -> 15
    const rgState1Null = calculateRollingGainsFromSnapshots([
      { recorded_date: '2026-11-15', save_count: null, is_hydrated: false, repin_count: null },
      { recorded_date: '2026-11-19', save_count: null, is_hydrated: false, repin_count: null },
      { recorded_date: '2026-11-20', save_count: 15, is_hydrated: true, repin_count: 3 }
    ], '2026-11-20');
    assert.equal(rgState1Null.daily_save_velocity, 0);
    assert.equal(rgState1Null.delta_saves_24h, null);
    assert.equal(rgState1Null.gains_5d, null);

    const rgState1ZeroUnhyd = calculateRollingGainsFromSnapshots([
      { recorded_date: '2026-11-15', save_count: 0, is_hydrated: false, repin_count: 0 },
      { recorded_date: '2026-11-19', save_count: 0, is_hydrated: false, repin_count: 0 },
      { recorded_date: '2026-11-20', save_count: 15, is_hydrated: true, repin_count: 3 }
    ], '2026-11-20');
    assert.equal(rgState1ZeroUnhyd.daily_save_velocity, 0);
    assert.equal(rgState1ZeroUnhyd.delta_saves_24h, null);
    assert.equal(rgState1ZeroUnhyd.gains_5d, null);

    const rgState1ZeroOmitted = calculateRollingGainsFromSnapshots([
      { recorded_date: '2026-11-15', save_count: 0, repin_count: 0 },
      { recorded_date: '2026-11-19', save_count: 0, repin_count: 0 },
      { recorded_date: '2026-11-20', save_count: 15, is_hydrated: true, repin_count: 3 }
    ], '2026-11-20');
    assert.equal(rgState1ZeroOmitted.daily_save_velocity, 0);
    assert.equal(rgState1ZeroOmitted.delta_saves_24h, null);
    assert.equal(rgState1ZeroOmitted.gains_5d, null);

    // State 2: multi-day organic growth from hydrated 0 (0->2->5->7->10->12 and 0->12->24->36->48->60)
    const rgOrganic12 = calculateRollingGainsFromSnapshots([
      { recorded_date: '2026-11-15', save_count: 0, is_hydrated: true, repin_count: 0 },
      { recorded_date: '2026-11-16', save_count: 2, is_hydrated: true, repin_count: 1 },
      { recorded_date: '2026-11-17', save_count: 5, is_hydrated: true, repin_count: 2 },
      { recorded_date: '2026-11-18', save_count: 7, is_hydrated: true, repin_count: 3 },
      { recorded_date: '2026-11-19', save_count: 10, is_hydrated: true, repin_count: 4 },
      { recorded_date: '2026-11-20', save_count: 12, is_hydrated: true, repin_count: 5 }
    ], '2026-11-20');
    assert.equal(rgOrganic12.gains_5d, 12, 'Multi-day organic growth 0->12 from hydrated 0 must yield gains_5d === 12');

    const rgOrganic60 = calculateRollingGainsFromSnapshots([
      { recorded_date: '2026-11-15', save_count: 0, is_hydrated: true, repin_count: 0 },
      { recorded_date: '2026-11-16', save_count: 12, is_hydrated: true, repin_count: 3 },
      { recorded_date: '2026-11-17', save_count: 24, is_hydrated: true, repin_count: 6 },
      { recorded_date: '2026-11-18', save_count: 36, is_hydrated: true, repin_count: 9 },
      { recorded_date: '2026-11-19', save_count: 48, is_hydrated: true, repin_count: 12 },
      { recorded_date: '2026-11-20', save_count: 60, is_hydrated: true, repin_count: 15 }
    ], '2026-11-20');
    assert.equal(rgOrganic60.gains_5d, 60, 'Multi-day organic growth 0->60 from hydrated 0 must yield gains_5d === 60');

    // State 3: single-step spike (0->50 in 1 day with is_hydrated: true over 5-day window) => gains_5d === 0
    const rgSpike50 = calculateRollingGainsFromSnapshots([
      { recorded_date: '2026-11-15', save_count: 0, is_hydrated: true, repin_count: 0 },
      { recorded_date: '2026-11-19', save_count: 0, is_hydrated: true, repin_count: 0 },
      { recorded_date: '2026-11-20', save_count: 50, is_hydrated: true, repin_count: 5 }
    ], '2026-11-20');
    assert.equal(rgSpike50.gains_5d, 0, 'Single-step 0->50 spike over 5-day window must suppress gains_5d to 0');
    assert.equal(rgSpike50.daily_save_velocity, 0);

    // 3+ snapshot newborn rolling-gains with created_at_pinterest ONLY on latest snapshot (snaps[0]), same-day dedup & >14d age gate
    const rgNewborn35 = calculateRollingGainsFromSnapshots([
      { recorded_date: '2026-11-20', save_count: 35, repin_count: 8, is_hydrated: true, created_at_pinterest: '2026-11-14T00:00:00Z' },
      { recorded_date: '2026-11-16', save_count: 35, repin_count: 6, is_hydrated: true },
      { recorded_date: '2026-11-15', save_count: 0, repin_count: 0, is_hydrated: true }
    ], '2026-11-20');
    assert.equal(
      rgNewborn35.gains_5d,
      35,
      '3-snapshot newborn (<=14d) 0->35->35 with created_at_pinterest only on snaps[0] must yield gains_5d === 35'
    );

    // Same-day byDayMap dedup: second 2026-11-20 entry with created_at_pinterest: null & is_hydrated: undefined must preserve both
    const rgNewbornDedup = calculateRollingGainsFromSnapshots([
      { recorded_date: '2026-11-20', save_count: 35, repin_count: 8, is_hydrated: true, created_at_pinterest: '2026-11-14T00:00:00Z' },
      { recorded_date: '2026-11-20', save_count: 35, repin_count: 8, is_hydrated: undefined, created_at_pinterest: null },
      { recorded_date: '2026-11-16', save_count: 35, repin_count: 6, is_hydrated: true },
      { recorded_date: '2026-11-15', save_count: 0, repin_count: 0, is_hydrated: true }
    ], '2026-11-20');
    assert.equal(
      rgNewbornDedup.gains_5d,
      35,
      'Same-day dedup with trailing null created_at_pinterest and undefined is_hydrated must preserve gains_5d === 35'
    );

    // Same-day byDayMap dedup: when both same-day Day-0 entries omit is_hydrated, must NOT fabricate is_hydrated=true
    const rgOmittedDay0Dedup = calculateRollingGainsFromSnapshots([
      { recorded_date: '2026-11-20', save_count: 35, repin_count: 8, is_hydrated: true, created_at_pinterest: '2026-11-14T00:00:00Z' },
      { recorded_date: '2026-11-16', save_count: 35, repin_count: 6, is_hydrated: true },
      { recorded_date: '2026-11-15', save_count: 0, repin_count: 0 },
      { recorded_date: '2026-11-15', save_count: 0, repin_count: 0 }
    ], '2026-11-20');
    assert.equal(
      rgOmittedDay0Dedup.gains_5d,
      null,
      'Same-day Day-0 dedup omitting is_hydrated must never fabricate is_hydrated=true (gains_5d === null)'
    );

    // Age > 14d on identical 0 -> 35 -> 35 history must suppress as State 3 spike (gains_5d === 0)
    const rgOldPin35 = calculateRollingGainsFromSnapshots([
      { recorded_date: '2026-11-20', save_count: 35, repin_count: 8, is_hydrated: true, created_at_pinterest: '2026-01-01T00:00:00Z' },
      { recorded_date: '2026-11-16', save_count: 35, repin_count: 6, is_hydrated: true },
      { recorded_date: '2026-11-15', save_count: 0, repin_count: 0, is_hydrated: true }
    ], '2026-11-20');
    assert.equal(
      rgOldPin35.gains_5d,
      0,
      'Age > 14d pin on 0->35->35 history must suppress State 3 spike (gains_5d === 0)'
    );

    const score = computeCrossPillarConvictionScore({
      save_count: 1200,
      repin_count: 300,
      daily_save_velocity: 45,
      is_serp_ranked: true,
      is_competitor: true,
      domain: 'youtube.com'
    });
    assert.ok(score && Number.isFinite(score.conviction_score) && score.conviction_score > 0);
    assert.ok(score.pillar_convergence_count >= 1);

    assert.equal(normalizeCeilingMetric(PINTEREST_CEILING_VALUE), PINTEREST_CEILING_VALUE);
    assert.equal(sanitizeCeilingDelta(PINTEREST_CEILING_VALUE, PINTEREST_CEILING_VALUE + 500), 0);
    assert.equal(sanitizeStoredCeilingDelta(PINTEREST_CEILING_VALUE + 500, 500), 0);

    // Pure non-mutating sanitizeDossierTrajectory
    const rawDossier = {
      pin_id: '777777777777',
      save_count: 500,
      daily_trajectory: [
        { recorded_date: '2026-11-18', save_count: 0, repin_count: 0, delta_saves: 0, daily_save_velocity: 0 },
        { recorded_date: '2026-11-19', save_count: 500, repin_count: 100, delta_saves: 500, daily_save_velocity: 500 }
      ]
    };
    const snapshotBefore = JSON.stringify(rawDossier);
    const sanitized = sanitizeDossierTrajectory(rawDossier);
    assert.equal(JSON.stringify(rawDossier), snapshotBefore, 'sanitizeDossierTrajectory must never mutate caller input');
    assert.notEqual(sanitized.daily_trajectory, rawDossier.daily_trajectory);
    const jumpEntry = sanitized.daily_trajectory.find((d) => d.recorded_date === '2026-11-19');
    assert.equal(jumpEntry.daily_save_velocity, 0);

    // Hydrated newborn 0 -> 12 preserved vs unhydrated 0 -> 12 zeroed in sanitizeDossierTrajectory
    const hydratedOrganic = sanitizeDossierTrajectory({
      pin_id: '777777777778',
      created_at_pinterest: '2026-11-15T00:00:00Z',
      save_count: 12,
      daily_trajectory: [
        { recorded_date: '2026-11-18', save_count: 0, repin_count: 0, is_hydrated: true, delta_saves: 0, daily_save_velocity: 0 },
        { recorded_date: '2026-11-19', save_count: 12, repin_count: 4, is_hydrated: true, delta_saves: 12, daily_save_velocity: 12 }
      ]
    });
    assert.equal(
      hydratedOrganic.daily_trajectory.find((d) => d.recorded_date === '2026-11-19')?.daily_save_velocity,
      12,
      'sanitizeDossierTrajectory must preserve organic velocity when prior day is hydrated 0'
    );
    const unhydratedJump = sanitizeDossierTrajectory({
      pin_id: '777777777779',
      created_at_pinterest: '2026-11-15T00:00:00Z',
      save_count: 12,
      daily_trajectory: [
        { recorded_date: '2026-11-18', save_count: 0, repin_count: 0, is_hydrated: false, delta_saves: 0, daily_save_velocity: 0 },
        { recorded_date: '2026-11-19', save_count: 12, repin_count: 4, is_hydrated: true, delta_saves: 12, daily_save_velocity: 12 }
      ]
    });
    assert.equal(
      unhydratedJump.daily_trajectory.find((d) => d.recorded_date === '2026-11-19')?.daily_save_velocity,
      0,
      'sanitizeDossierTrajectory must zero velocity when prior day has is_hydrated=false'
    );
  });
});

describe('02. Explicit Domain Visibility Policy (100% External Visible, Pinterest-Only Excluded)', () => {
  it('keeps YouTube, Facebook, Instagram, TikTok, Amazon, Etsy, amzn.to, bit.ly visible and excludes ONLY Pinterest internal domains', () => {
    const allowedExternal = [
      'youtube.com',
      'facebook.com',
      'instagram.com',
      'tiktok.com',
      'amazon.com',
      'etsy.com',
      'amzn.to',
      'bit.ly',
      'allrecipes.com',
      'sub.myblog.co.uk'
    ];
    const blockedPinterestInternal = [
      'pinterest.com',
      'www.pinterest.com',
      'pinterest.co.uk',
      'fr.pinterest.com',
      'i.pinimg.com',
      's-media-cache-ak0.pinimg.com',
      'pin.it'
    ];

    const sqlRe = new RegExp(PINTEREST_INTERNAL_DOMAIN_SQL_REGEX, 'i');
    for (const host of allowedExternal) {
      assert.equal(isPinterestInternalDomain(host), false, `External host ${host} must NOT be marked Pinterest-internal`);
      assert.equal(sqlRe.test(host), false, `SQL regex must NOT match external host ${host}`);
      assert.equal(normalizeStudioDomain(`https://www.${host}/item`), host);
      assert.equal(utilsNormalizeCleanDomain(`https://www.${host}/item`), host);
      assert.equal(normalizeCleanDomain(`https://www.${host}/item`, { strictFqdn: true, excludeInternal: true }), host);
    }

    for (const host of blockedPinterestInternal) {
      assert.equal(isPinterestInternalDomain(host), true, `Pinterest internal host ${host} MUST be excluded`);
      assert.equal(sqlRe.test(host.replace(/^www\./, '')), true, `SQL regex MUST match ${host}`);
      assert.equal(normalizeStudioDomain(`https://${host}/pin/123`), '');
      assert.equal(utilsNormalizeCleanDomain(`https://${host}/pin/123`), '');
    }

    const cleanAnns = sanitizeVisualAnnotations(['  Boho Bedroom ', 'boho bedroom', 'Cozy Rug'], { maxItems: 5 });
    assert.equal(cleanAnns.length, 2);
  });
});

describe('02. Two-Zone Cookie Router Enforcement', () => {
  it('routes Zone A with auth cookie and strips Cookie/CSRF completely on Zone B zero-cookie endpoints', async () => {
    assert.equal(ENDPOINT_BOUNDARY_RULES.pin_resource.zone, COOKIE_ZONES.ZERO_COOKIE);
    assert.equal(ENDPOINT_BOUNDARY_RULES.related_modules.zone, COOKIE_ZONES.AUTH_SESSION);
    assert.equal(resolveUrlCookieZone('https://www.pinterest.com/resource/PinResource/get/').zone, COOKIE_ZONES.ZERO_COOKIE);
    assert.equal(resolveUrlCookieZone('https://www.pinterest.com/resource/RelatedModulesResource/get/').zone, COOKIE_ZONES.AUTH_SESSION);

    const formatted = formatAuthSessionCookie('_pinterest_sess=tokenXYZ; csrftoken=csrf123');
    assert.match(String(formatted), /_pinterest_sess="?tokenXYZ"?/);
    assert.match(String(formatted), /_auth=1/);

    const mockFetch = createMockFetchRouter([
      { match: /PinResource/, json: { resource_response: { data: { id: '123456789012345' } } } },
      { match: /RelatedModulesResource/, json: { resource_response: { data: [] } } }
    ]);

    const router = new NewbornCookieRouter({
      rawCookie: '_pinterest_sess=secretSession999; csrftoken=csrfSecret888; _auth=1',
      fetchImpl: mockFetch,
      dispatcher: null
    });

    await router.requestJson('https://www.pinterest.com/resource/PinResource/get/?data=%7B%7D', {
      endpointKey: 'pin_resource'
    });
    await router.requestJson('https://www.pinterest.com/resource/RelatedModulesResource/get/?data=%7B%7D', {
      endpointKey: 'related_modules'
    });

    const zeroReq = mockFetch.requests.find((r) => r.url.includes('PinResource'));
    const authReq = mockFetch.requests.find((r) => r.url.includes('RelatedModulesResource'));
    assert.ok(zeroReq && !zeroReq.headers.cookie && !zeroReq.headers['x-csrftoken'], 'Zone B must send ZERO cookies/CSRF');
    assert.ok(authReq && authReq.headers.cookie?.includes('_pinterest_sess='), 'Zone A must carry auth session cookie');
  });
});

describe('02. Phase 4A Zero-Cookie CSRF Hygiene, Zero Inline Retries, 250x Incremental Sync & Universal Entity Decoding', () => {
  it('strips x-csrftoken case-insensitively alongside cookie in ZERO_COOKIE and forces 5 public resources onto ZERO_COOKIE', async () => {
    const backoff = exponentialBackoffWithFullJitter(2, 100, 1000);
    assert.ok(Number.isFinite(backoff) && backoff >= 0 && backoff <= 1000);

    const stdHeaders = getStandardPinterestHeaders({
      zone: 'ZERO_COOKIE',
      cookie: '_pinterest_sess=leakA; csrftoken=csrfA; _auth=1',
      extra: { 'X-CSRFToken': 'csrfExtra', Cookie: '_pinterest_sess=leakB' },
      extraHeaders: { 'x-csrftoken': 'csrfLower', 'X-CsrfToken': 'csrfMixed', 'X-Keep': 'yes' }
    });
    assert.equal(Object.keys(stdHeaders).some((k) => k.toLowerCase() === 'cookie'), false);
    assert.equal(Object.keys(stdHeaders).some((k) => k.toLowerCase() === 'x-csrftoken'), false);
    assert.equal(stdHeaders['X-Keep'], 'yes');

    const xhrHeaders = getPinterestXhrHeaders('chef', '_pinterest_sess=leakXhr; _auth=1', {
      extraHeaders: { 'X-CSRFToken': 'csrfXhr', 'x-csrftoken': 'csrfXhr2' }
    });
    assert.equal(Object.keys(xhrHeaders).some((k) => k.toLowerCase() === 'cookie'), false);
    assert.equal(Object.keys(xhrHeaders).some((k) => k.toLowerCase() === 'x-csrftoken'), false);

    const strictZeroUrls = [
      'https://www.pinterest.com/resource/UserActivityPinsResource/get/?data=%7B%7D',
      'https://www.pinterest.com/resource/BoardsResource/get/?data=%7B%7D',
      'https://www.pinterest.com/resource/BoardFeedResource/get/?data=%7B%7D',
      'https://www.pinterest.com/resource/BoardSectionsResource/get/?data=%7B%7D',
      'https://www.pinterest.com/resource/AdvancedTypeaheadResource/get/?data=%7B%7D'
    ];
    const sent = [];
    const breaker = new PinterestCircuitBreaker({ failureThreshold: 10, resetTimeoutMs: 60_000 });
    await withMockedGlobalFetch(async (url, init) => {
      sent.push({ url: String(url), headers: { ...(init?.headers || {}) } });
      return new Response('{"ok":true}', { status: 200 });
    }, async () => {
      for (const targetUrl of strictZeroUrls) {
        const res = await pinterestFetch(targetUrl, {
          zone: 'AUTH_COOKIE',
          cookie: '_pinterest_sess=mustStrip; csrftoken=stripCsrf; _auth=1',
          headers: {
            Cookie: '_pinterest_sess=smuggled',
            'X-CSRFToken': 'smuggledCsrf1',
            'x-csrftoken': 'smuggledCsrf2'
          },
          circuitBreaker: breaker
        });
        assert.equal(res.status, 200);
      }
    });

    assert.equal(sent.length, strictZeroUrls.length);
    for (const req of sent) {
      const lowerKeys = Object.keys(req.headers).map((k) => k.toLowerCase());
      assert.equal(lowerKeys.includes('cookie'), false, `${req.url} must strip Cookie`);
      assert.equal(lowerKeys.includes('x-csrftoken'), false, `${req.url} must strip x-csrftoken`);
    }
  });

  it('eliminates inline 429/403 double-retries across all creators.mjs fetchers (strictly 1 fetch per 429/403)', async () => {
    const verifySingleCall = async (statusCode, fn) => {
      const mock = createMockFetchRouter([{ match: () => true, status: statusCode, text: `HTTP ${statusCode}` }]);
      let out = null;
      await withMockedGlobalFetch(mock, async () => {
        out = await fn(new PinterestCircuitBreaker({ failureThreshold: 5, resetTimeoutMs: 60_000 }));
      });
      assert.equal(mock.requests.length, 1, `HTTP ${statusCode} must trigger strictly 1 fetch call (zero inline retry)`);
      assert.equal(out.ok, false);
      assert.equal(out.status, statusCode);
      if (statusCode === 429) assert.equal(out.rate_limited, true);
      const sentHeaders = mock.requests[0].headers || {};
      assert.equal(Object.keys(sentHeaders).some((k) => k.toLowerCase() === 'cookie'), false);
      assert.equal(Object.keys(sentHeaders).some((k) => k.toLowerCase() === 'x-csrftoken'), false);
    };

    for (const statusCode of [429, 403]) {
      await verifySingleCall(statusCode, (cb) => fetchUserResource('retrychef', '_pinterest_sess=no', { circuitBreaker: cb }));
      await verifySingleCall(statusCode, (cb) => fetchBoardsResource('retrychef', '_pinterest_sess=no', 3, { circuitBreaker: cb }));
      await verifySingleCall(statusCode, (cb) => fetchUserActivityPinsResource('retrychef', { maxPages: 3, circuitBreaker: cb }));
      await verifySingleCall(statusCode, (cb) => fetchBoardFeedResource('998877', '/retrychef/dinners/', null, '_pinterest_sess=no', { circuitBreaker: cb }));
      await verifySingleCall(statusCode, (cb) => fetchBoardSectionsResource('998877', 'retrychef', 'dinners', { circuitBreaker: cb }));
      await verifySingleCall(statusCode, (cb) => fetchBoardDetailUnauth('retrychef', 'dinners', { circuitBreaker: cb }));
    }
  });

  it('upgrades fetchUserActivityPinsResource to page_size=250 with Incremental 7d Fast-Sync early stop and 4-arg compatibility', async () => {
    const cutoffIso = '2026-11-15T00:00:00.000Z';
    let callIdx = 0;
    const capturedUrls = [];
    const pages = [
      {
        bookmark: 'bm_page_2',
        data: [
          { id: '200000000001', title: 'Brand &amp; New Pin', created_at: '2026-11-20T12:00:00Z', link: 'https://example.com/1?a=1&amp;b=2', aggregated_pin_data: { aggregated_stats: { saves: 15 } } },
          { id: '200000000002', title: 'Fresh Pin 2', created_at: '2026-11-18T12:00:00Z', aggregated_pin_data: { aggregated_stats: { saves: 22 } } }
        ]
      },
      {
        bookmark: 'bm_page_3_should_never_fetch',
        data: [
          { id: '200000000003', title: 'Recent Pin 3', created_at: '2026-11-16T12:00:00Z', aggregated_pin_data: { aggregated_stats: { saves: 30 } } },
          { id: '200000000004', title: 'Known Older 1', created_at: '2026-11-10T12:00:00Z', aggregated_pin_data: { aggregated_stats: { saves: 40 } } },
          { id: '200000000005', title: 'Known Older 2', created_at: '2026-11-05T12:00:00Z', aggregated_pin_data: { aggregated_stats: { saves: 50 } } }
        ]
      },
      {
        bookmark: null,
        data: [
          { id: '200000000006', title: 'Page 3 Should Not Run', created_at: '2026-10-01T12:00:00Z', aggregated_pin_data: { aggregated_stats: { saves: 60 } } }
        ]
      }
    ];

    const breaker = new PinterestCircuitBreaker({ failureThreshold: 5, resetTimeoutMs: 60_000 });
    let incRes = null;
    await withMockedGlobalFetch(async (url) => {
      capturedUrls.push(String(url));
      const payload = pages[callIdx++] || { bookmark: null, data: [] };
      return new Response(JSON.stringify({ resource_response: payload }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }, async () => {
      incRes = await fetchUserActivityPinsResource('fastsyncuser', {
        maxPages: 5,
        stopBeforeTimestamp: cutoffIso,
        knownPinIds: new Set(['200000000004', '200000000005']),
        earlyStopStreak: 2,
        sleepMs: 0,
        circuitBreaker: breaker
      });
    });

    assert.equal(incRes.ok, true);
    assert.equal(incRes.pages_fetched, 2);
    assert.equal(incRes.stopped_incremental, true);
    assert.equal(capturedUrls.length, 2, 'Incremental early-stop must skip Page 3');
    assert.equal(incRes.pins.length, 5);
    assert.equal(incRes.pins[0].title, 'Brand & New Pin');
    assert.equal(incRes.pins[0].link, 'https://example.com/1?a=1&b=2');

    const firstUrlData = JSON.parse(new URL(capturedUrls[0]).searchParams.get('data'));
    assert.equal(firstUrlData.options.page_size, 250);
    assert.equal(firstUrlData.options.data.page_size, 250);
    assert.equal(firstUrlData.options.field_set_key, 'profile_created_grid_item');
    assert.equal(firstUrlData.options.is_own_profile_pins, false);

    // Legacy 4-arg single-page call compatibility
    const singleMock = createMockFetchRouter([
      {
        match: /UserActivityPinsResource/i,
        json: {
          resource_response: {
            bookmark: 'bm_next',
            data: [{ id: '200000000099', title: 'Single Page Pin', aggregated_pin_data: { aggregated_stats: { saves: 7 } } }]
          }
        }
      }
    ]);
    await withMockedGlobalFetch(singleMock, async () => {
      const singleRes = await fetchUserActivityPinsResource('fastsyncuser', 'bm_prev', '_pinterest_sess=ignored', { circuitBreaker: breaker });
      assert.equal(singleRes.ok, true);
      assert.equal(singleRes.pages_fetched, 1);
      assert.equal(singleRes.stopped_incremental, false);
      assert.equal(singleRes.nextBookmark, 'bm_next');
      assert.equal(singleRes.pins.length, 1);
    });
    const legacyData = JSON.parse(new URL(singleMock.requests[0].url).searchParams.get('data'));
    assert.deepEqual(legacyData.options.bookmarks, ['bm_prev']);
    assert.equal(legacyData.options.page_size, 250);
  });

  it('implements zero-cookie fetchBoardPinsPidgets, fetchBoardRssPubDates, fetchSectionPinsPidgets, and decodes creator/board metadata', async () => {
    const breaker = new PinterestCircuitBreaker({ failureThreshold: 10, resetTimeoutMs: 60_000 });
    const mock = createMockFetchRouter([
      {
        match: /widgets\.pinterest\.com\/v3\/pidgets\/boards\/chefone\/mac-and-cheese\/pins\//i,
        json: {
          data: {
            board: {
              id: '777001',
              name: 'Mac &amp; Cheese &#39;26',
              description: 'Best &quot;Baked&quot; Bowls',
              url: '/chefone/mac-and-cheese/',
              pin_count: 42,
              follower_count: 180
            },
            pins: [
              {
                id: '300000000001',
                title: 'Creamy Mac &amp; Cheese',
                description: 'Chef&#39;s favorite &mdash; fast!',
                link: 'https://recipes.example.com/mac?utm_source=pin&amp;step=2',
                domain: 'recipes.example.com',
                images: { '736x': { url: 'https://i.pinimg.com/736x/aa/bb/mac.jpg' } },
                aggregated_pin_data: { aggregated_stats: { saves: 410 } },
                repin_count: 95,
                dominant_color: '#f59e0b',
                pinner: { username: 'ChefOne', profile_url: 'https://www.pinterest.com/chefone/' },
                is_video: false
              },
              {
                id: '300000000002',
                title: 'XSS Link Guard Pin',
                link: 'javascript&#58;alert(1)',
                images: { '236x': { url: 'https://i.pinimg.com/236x/aa/bb/xss.jpg' } },
                repin_count: 3
              }
            ]
          }
        }
      },
      {
        match: /www\.pinterest\.com\/chefone\/mac-and-cheese\.rss$/i,
        contentType: 'application/rss+xml',
        text: `<?xml version="1.0" encoding="UTF-8"?><rss><channel>
          <item><guid>https://www.pinterest.com/pin/300000000001/</guid><pubDate>Tue, 10 Nov 2026 08:30:00 GMT</pubDate></item>
          <item><link>https://www.pinterest.com/pin/300000000002/</link><pubDate>Thu, 19 Nov 2026 14:15:00 GMT</pubDate></item>
        </channel></rss>`
      },
      {
        match: /widgets\.pinterest\.com\/v3\/pidgets\/sections\/888999000\/pins\//i,
        json: {
          data: {
            pins: [
              {
                id: '300000000010',
                title: 'Baked &amp; Crispy',
                description: 'Oven &amp; skillet',
                link: 'https://recipes.example.com/sec?a=1&amp;b=2',
                images: { '736x': { url: 'https://i.pinimg.com/736x/cc/dd/sec.jpg' } },
                aggregated_pin_data: { aggregated_stats: { saves: 88 } },
                repin_count: 12,
                is_video: true
              }
            ]
          }
        }
      },
      {
        match: /resource\/BoardsResource\/get/i,
        json: {
          resource_response: {
            data: [
              {
                id: '9001001',
                type: 'board',
                name: 'Dinner &amp; Sides',
                description: 'Quick &amp; Cozy',
                url: '/chefone/dinner-sides/',
                pin_count: 55,
                follower_count: 120,
                section_count: 4,
                created_at: 'Mon, 02 Mar 2026 09:00:00 +0000',
                board_vase: [{ text: 'Pasta &amp; Cheese', link: '/ideas/pasta/123/' }]
              },
              {
                id: '9001002',
                type: 'board',
                name: 'No Created Date Board',
                url: '/chefone/no-date/',
                pin_count: 10
              }
            ]
          }
        }
      },
      {
        match: /resource\/UserResource\/get/i,
        json: {
          resource_response: {
            data: {
              id: '555001',
              username: 'chefone',
              full_name: 'Chef &amp; Co &#39;Kitchen&#39;',
              about: 'Quick &amp; Easy Meals',
              website_url: 'https://chefone.example.com/?ref=pin&amp;v=2',
              profile_reach: 125000,
              profile_views: 310000,
              follower_count: 9500,
              pin_count: 420,
              board_count: 18
            }
          }
        }
      },
      {
        match: /widgets\.pinterest\.com\/v3\/pidgets\/users\/chefone\/pins\//i,
        json: {
          data: {
            user: { full_name: 'Chef &amp; Co', about: 'Fresh &amp; Fast' },
            pins: [{ id: '300000000020', title: 'Soup &amp; Bread', link: 'https://chefone.example.com/soup?a=1&amp;b=2', repin_count: 5 }]
          }
        }
      },
      {
        match: /www\.pinterest\.com\/chefone\/feed\.rss$/i,
        contentType: 'application/rss+xml',
        text: '<rss><channel><item><guid>https://www.pinterest.com/pin/300000000020/</guid><pubDate>Fri, 20 Nov 2026 10:00:00 GMT</pubDate></item></channel></rss>'
      }
    ]);

    await withMockedGlobalFetch(mock, async () => {
      const boardPins = await fetchBoardPinsPidgets('@ChefOne', 'mac-and-cheese', { circuitBreaker: breaker });
      assert.equal(boardPins.ok, true);
      assert.equal(boardPins.total, 2);
      assert.equal(boardPins.board.name, "Mac & Cheese '26");
      assert.equal(boardPins.board.description, 'Best "Baked" Bowls');
      assert.equal(boardPins.pins[0].title, 'Creamy Mac & Cheese');
      assert.equal(boardPins.pins[0].description, "Chef's favorite \u2014 fast!");
      assert.equal(boardPins.pins[0].destination_url, 'https://recipes.example.com/mac?utm_source=pin&step=2');
      assert.equal(boardPins.pins[0].save_count, 410);
      assert.equal(boardPins.pins[0].repin_count, 95);
      assert.equal(boardPins.pins[0].creator_username, 'chefone');
      assert.equal(boardPins.pins[1].destination_url, '', 'HTML-encoded javascript: URI must be decoded then rejected');

      const rssRes = await fetchBoardRssPubDates('ChefOne', 'mac-and-cheese', { circuitBreaker: breaker });
      assert.equal(rssRes.ok, true);
      assert.equal(rssRes.pubDatesByPinId instanceof Map, true);
      assert.equal(rssRes.pubDatesByPinId.get('300000000001'), '2026-11-10T08:30:00.000Z');
      assert.equal(rssRes.pubDatesByPinId.get('300000000002'), '2026-11-19T14:15:00.000Z');
      assert.equal(rssRes.latestPubDate, '2026-11-19T14:15:00.000Z');

      const secRes = await fetchSectionPinsPidgets('888999000', { circuitBreaker: breaker });
      assert.equal(secRes.ok, true);
      assert.equal(secRes.total, 1);
      assert.equal(secRes.pins[0].title, 'Baked & Crispy');
      assert.equal(secRes.pins[0].destination_url, 'https://recipes.example.com/sec?a=1&b=2');
      assert.equal(secRes.pins[0].is_video, true);

      const boardsRes = await fetchBoardsResource('chefone', '', 1, { circuitBreaker: breaker });
      assert.equal(boardsRes.ok, true);
      assert.equal(boardsRes.boards[0].name, 'Dinner & Sides');
      assert.equal(boardsRes.boards[0].description, 'Quick & Cozy');
      assert.equal(boardsRes.boards[0].board_vase[0].text, 'Pasta & Cheese');
      assert.equal(boardsRes.boards[0].board_created_at, '2026-03-02T09:00:00.000Z');
      assert.equal(boardsRes.boards[0].section_count, 4);
      assert.equal(boardsRes.boards[1].board_created_at, null, 'Missing item.created_at must remain null, never NOW()');

      const userRes = await fetchUserResource('chefone', '', { circuitBreaker: breaker });
      assert.equal(userRes.ok, true);
      assert.equal(userRes.display_name, "Chef & Co 'Kitchen'");
      assert.equal(userRes.bio, 'Quick & Easy Meals');
      assert.equal(userRes.website_url, 'https://chefone.example.com/?ref=pin&v=2');

      const latestRes = await fetchCreatorLatestPinsPidgets('chefone', { circuitBreaker: breaker });
      assert.equal(latestRes.ok, true);
      assert.equal(latestRes.user.full_name, 'Chef & Co');
      assert.equal(latestRes.pins[0].title, 'Soup & Bread');
      assert.equal(latestRes.pins[0].destination_url, 'https://chefone.example.com/soup?a=1&b=2');
    });

    for (const req of mock.requests) {
      const lowerKeys = Object.keys(req.headers || {}).map((k) => k.toLowerCase());
      assert.equal(lowerKeys.includes('cookie'), false, `${req.url} must be ZERO_COOKIE`);
      assert.equal(lowerKeys.includes('x-csrftoken'), false, `${req.url} must not send x-csrftoken`);
    }
  });

  it('decodes HTML entities BEFORE sanitizeDestinationUrl across pin-formatter, pin-html-extractor, fetchPinsBatchFromPidgets, and autocomplete-service', async () => {
    // 1. pin-formatter
    const formatted = formatPin({
      id: '400000000001',
      title: 'Garlic &amp; Herb Chicken &#39;26',
      description: 'Best &quot;30-Min&quot; Dinner &mdash; Easy',
      alt_text: 'Skillet &amp; Herbs',
      link: 'https://kitchen.example.com/chicken?a=1&amp;b=2',
      board: { id: '501', name: 'Weeknight &amp; Easy' },
      pinner: { username: 'chef_two', full_name: 'Chef &amp; Two' },
      pin_join: { visual_annotation: ['Mac &amp; Cheese', 'Comfort &amp; Food'] },
      aggregated_pin_data: { aggregated_stats: { saves: 120 } }
    });
    assert.equal(formatted.title, "Garlic & Herb Chicken '26");
    assert.equal(formatted.description, 'Best "30-Min" Dinner \u2014 Easy');
    assert.equal(formatted.alt_text, 'Skillet & Herbs');
    assert.equal(formatted.board_name, 'Weeknight & Easy');
    assert.equal(formatted.creator_name, 'Chef & Two');
    assert.equal(formatted.link, 'https://kitchen.example.com/chicken?a=1&b=2');
    assert.deepEqual(formatted.tags, ['Mac & Cheese', 'Comfort & Food']);

    const xssEncodedPin = formatPin({
      id: '400000000002',
      title: 'Bad Encoded Scheme',
      link: 'javascript&#58;alert(1)'
    });
    assert.equal(xssEncodedPin.link, '', 'Decoded javascript: URI must be rejected by sanitizeDestinationUrl');

    // 2. pin-html-extractor
    const htmlWithEntities = `<html><head>
      <meta property="og:title" content="Baked Mac &amp; Cheese &#39;26">
      <meta property="og:description" content="Quick &amp; Creamy">
      <meta property="og:image" content="https://i.pinimg.com/736x/aa/bb/img.jpg?w=736&amp;q=80">
    </head><body></body></html>`;
    const extracted = extractPinData(htmlWithEntities, '400000000003');
    assert.equal(extracted.title, "Baked Mac & Cheese '26");
    assert.equal(extracted.description, 'Quick & Creamy');
    assert.equal(extracted.image_url, 'https://i.pinimg.com/736x/aa/bb/img.jpg?w=736&q=80');

    // 3. fetchPinsBatchFromPidgets
    const pidgetsMock = createMockFetchRouter([
      {
        match: /widgets\.pinterest\.com\/v3\/pidgets\/pins\/info/i,
        json: {
          data: {
            pins: [
              {
                id: '400000000004',
                title: 'Pidgets &amp; Pasta',
                description: 'Cook &amp; Serve',
                link: 'https://blog.example.com/pasta?x=1&amp;y=2',
                aggregated_pin_data: { aggregated_stats: { saves: 55 } },
                pinner: { username: 'pastachef', full_name: 'Pasta &amp; Co', about: 'Carb &amp; Joy' },
                board: { id: '601', name: 'Noodles &amp; Sauce', description: 'All &amp; More' }
              },
              {
                id: '400000000005',
                title: 'Pidgets Bad URI',
                link: 'javascript&#58;alert(2)',
                aggregated_pin_data: { aggregated_stats: { saves: 1 } },
                pinner: { username: 'zero_pinner', full_name: 'Zero Pinner', follower_count: 0, pin_count: 14 }
              }
            ]
          }
        }
      }
    ]);
    await withMockedGlobalFetch(pidgetsMock, async () => {
      const batch = await fetchPinsBatchFromPidgets(['400000000004', '400000000005'], {
        headers: { Cookie: '_pinterest_sess=drop', 'X-CSRFToken': 'dropCsrf' },
        circuitBreaker: new PinterestCircuitBreaker({ failureThreshold: 5, resetTimeoutMs: 60_000 }),
        sleepMs: 0
      });
      const p4 = batch.get('400000000004');
      assert.equal(p4.title, 'Pidgets & Pasta');
      assert.equal(p4.description, 'Cook & Serve');
      assert.equal(p4.destination_url, 'https://blog.example.com/pasta?x=1&y=2');
      assert.equal(p4.pinner.full_name, 'Pasta & Co');
      assert.equal(p4.pinner.follower_count, null, 'P2-2: omitted Pidgets follower_count must remain null (never 0)');
      assert.equal(p4.pinner.pin_count, null, 'P2-2: omitted Pidgets pin_count must remain null (never 0)');
      assert.equal(p4.board.name, 'Noodles & Sauce');
      const p5 = batch.get('400000000005');
      assert.equal(p5.destination_url, '');
      assert.equal(p5.pinner.follower_count, 0, 'P2-2: explicit numeric 0 follower_count must remain 0');
      assert.equal(p5.pinner.pin_count, 14);
    });
    const sentPidgetsHeaders = pidgetsMock.requests[0].headers || {};
    assert.equal(Object.keys(sentPidgetsHeaders).some((k) => k.toLowerCase() === 'cookie'), false);
    assert.equal(Object.keys(sentPidgetsHeaders).some((k) => k.toLowerCase() === 'x-csrftoken'), false);

    // 4. autocomplete-service (zero account_type SQL ref + HTML entity decoding)
    const sql = createMockSql((q) => {
      if (q.includes('FROM tracked_keywords tk')) {
        return [{ id: 1, keyword: 'mac &amp; cheese', canonical_keyword: 'mac-cheese', category: 'Food &amp; Drink', active_pin_count: 10, target_pin_count: 20, avg_daily_velocity: 4.5, is_active: true }];
      }
      if (q.includes('FROM competitor_profiles cp')) {
        assert.equal(q.includes('account_type'), false, 'autocomplete-service creator query must not reference retired account_type');
        return [{ id: 2, username: 'macchef', display_name: 'Mac &amp; Cheese &#39;Pro&#39;', avatar_url: '', monthly_reach: 10000, follower_count: 500, total_pins: 90 }];
      }
      if (q.includes('FROM keyword_folders kf')) {
        return [{ id: 3, name: 'Dinner &amp; Bowls', description: 'Quick &amp; Easy', color: '#ec4899', icon: 'folder', keyword_count: 4 }];
      }
      return [];
    });
    const autoOut = await searchMultiEntityAutocomplete(sql, { query: 'mac', types: 'keywords,creators,folders', workspaceId: 1 });
    assert.equal(autoOut.entities.keywords[0].label, 'mac & cheese');
    assert.equal(autoOut.entities.keywords[0].category, 'Food & Drink');
    assert.equal(autoOut.entities.creators[0].display_name, "Mac & Cheese 'Pro'");
    assert.equal('account_type' in autoOut.entities.creators[0], false);
    assert.equal(autoOut.entities.folders[0].name, 'Dinner & Bowls');
    assert.equal(autoOut.entities.folders[0].description, 'Quick & Easy');

    // P3-3: autocomplete-service decodes r.keyword BEFORE resolveKeywordUrl when canonical_keyword is absent
    const sqlNoCanon = createMockSql((q) => {
      if (q.includes('FROM tracked_keywords tk')) {
        return [{ id: 11, keyword: 'Tom &amp; Jerry', canonical_keyword: null, category: 'General', active_pin_count: 5, target_pin_count: 10, avg_daily_velocity: 2, is_active: true }];
      }
      return [];
    });
    const noCanonOut = await searchMultiEntityAutocomplete(sqlNoCanon, { query: 'tom', types: 'keywords', workspaceId: 1 });
    assert.equal(noCanonOut.entities.keywords[0].label, 'Tom & Jerry');
    assert.equal(noCanonOut.entities.keywords[0].url, '/keywords/tom-%26-jerry');
    assert.equal(noCanonOut.entities.keywords[0].url.includes('amp'), false);
  });

  it('enforces Phase 4A.1 P0-2 URL entity-remnant rejection, P2-1 Headers preservation & zero-cookie patterns, and P1-5 Showcase early-stop latch', async () => {
    // P0-2 & Phase 4A.7 P2-1: sanitizeDestinationUrl normalizes valid HTML entities (&amp; -> &) inside L0
    // while rejecting leading '&', decoded/residual JS schemes, '&' in hostname, and control chars
    assert.equal(sanitizeDestinationUrl('&amp;foo'), '');
    assert.equal(sanitizeDestinationUrl('&#106;avascript:alert(1)'), '');
    assert.equal(sanitizeDestinationUrl('&amp;#106;avascript:alert(1)'), '');
    assert.equal(sanitizeDestinationUrl('https://example.com/?a=1&amp;b=2'), 'https://example.com/?a=1&b=2');
    assert.equal(sanitizeDestinationUrl('https://bad&host.com/path'), '');
    assert.equal(sanitizeDestinationUrl('https://example.com/a\x00b'), '');
    assert.equal(sanitizeDestinationUrl('https://example.com/?a=1&b=2'), 'https://example.com/?a=1&b=2');

    // P0-2: canonicalizeArticleUrlForCount decodes FIRST, then sanitizes
    assert.equal(canonicalizeArticleUrlForCount('&#106;avascript:alert(1)'), '');
    assert.equal(
      canonicalizeArticleUrlForCount('https://WWW.Example.com/post?a=1&amp;utm_source=pin&amp;b=2#sec'),
      'https://www.example.com/post?a=1&b=2'
    );

    // P2-1: new Headers(...) preserves non-cookie headers while stripping Cookie/X-CSRFToken on ZERO_COOKIE
    const hdrInst = new Headers({
      'X-Custom-Trace': 'trace-4a1',
      Cookie: '_pinterest_sess=leak; _auth=1',
      'X-CSRFToken': 'csrfLeak123'
    });
    const xhrHeaders = getPinterestXhrHeaders('chef_hdr', '_pinterest_sess=leak; _auth=1', {
      zone: 'ZERO_COOKIE',
      extraHeaders: hdrInst
    });
    assert.equal(xhrHeaders['x-custom-trace'] || xhrHeaders['X-Custom-Trace'], 'trace-4a1');
    assert.equal(Object.keys(xhrHeaders).some((k) => k.toLowerCase() === 'cookie'), false);
    assert.equal(Object.keys(xhrHeaders).some((k) => k.toLowerCase() === 'x-csrftoken'), false);

    // P2-1: InterestResource, trends.pinterest.com, and SSR /pin/{id}/ force ZERO_COOKIE even if caller asks for AUTH_COOKIE
    const zeroCookieUrls = [
      'https://www.pinterest.com/resource/InterestResource/get/?data=%7B%7D',
      'https://trends.pinterest.com/api/v1/trends?term=pasta',
      'https://www.pinterest.com/pin/123456789012/'
    ];
    const p21Mock = createMockFetchRouter(zeroCookieUrls.map(() => ({
      match: () => true,
      json: { ok: true }
    })));
    await withMockedGlobalFetch(p21Mock, async () => {
      const breaker = new PinterestCircuitBreaker({ failureThreshold: 5, resetTimeoutMs: 60_000 });
      for (const u of zeroCookieUrls) {
        const res = await pinterestFetch(u, {
          zone: 'AUTH_COOKIE',
          cookie: '_pinterest_sess=shouldStrip; _auth=1',
          headers: new Headers({ 'X-Keep': 'yes', 'X-CSRFToken': 'stripMe', Cookie: '_pinterest_sess=smuggled; _auth=1' }),
          circuitBreaker: breaker
        });
        assert.equal(res.status, 200);
      }
      // RelatedModulesResource with /pin/{id}/ in query param must STILL allow AUTH_COOKIE
      await pinterestFetch('https://www.pinterest.com/resource/RelatedModulesResource/get/?source_url=/pin/123456789012/', {
        zone: 'AUTH_COOKIE',
        cookie: '_pinterest_sess=validZoneA; _auth=1',
        headers: new Headers({ 'X-Keep': 'zoneA' }),
        circuitBreaker: breaker
      });
    });
    for (let i = 0; i < 3; i++) {
      const h = p21Mock.requests[i].headers || {};
      assert.equal(h['x-keep'] || h['X-Keep'], 'yes', `Non-cookie header must survive Headers normalization for ${zeroCookieUrls[i]}`);
      assert.equal(Object.keys(h).some((k) => k.toLowerCase() === 'cookie'), false, `${zeroCookieUrls[i]} must strip Cookie`);
      assert.equal(Object.keys(h).some((k) => k.toLowerCase() === 'x-csrftoken'), false, `${zeroCookieUrls[i]} must strip X-CSRFToken`);
    }
    const relatedHdrs = p21Mock.requests[3].headers || {};
    const relatedCookieKey = Object.keys(relatedHdrs).find((k) => k.toLowerCase() === 'cookie');
    assert.ok(relatedCookieKey && String(relatedHdrs[relatedCookieKey] || '').includes('_auth=1'), 'RelatedModulesResource with /pin/ in query must remain AUTH_COOKIE');

    // P1-5: 5 old Showcase pins at top of Page 1 followed by fresh <7d pins must NOT stop early
    const cutoffIso = '2026-11-25T00:00:00.000Z';
    const oldShowcaseDate = '2025-05-01T12:00:00.000Z';
    const freshDate = '2026-11-30T12:00:00.000Z';
    const showcaseMock = createMockFetchRouter([
      {
        match: (url) => url.includes('UserActivityPinsResource') && !url.includes('page2_bm'),
        json: {
          resource_response: {
            status: 'success',
            bookmark: 'page2_bm',
            data: [
              // 5 old pinned Showcase items at top of Page 1
              { id: '710000000001', title: 'Showcase 1', created_at: oldShowcaseDate },
              { id: '710000000002', title: 'Showcase 2', created_at: oldShowcaseDate },
              { id: '710000000003', title: 'Showcase 3', created_at: oldShowcaseDate },
              { id: '710000000004', title: 'Showcase 4', created_at: oldShowcaseDate },
              { id: '710000000005', title: 'Showcase 5', created_at: oldShowcaseDate },
              // Followed by fresh pins on the same Page 1
              { id: '710000000006', title: 'Fresh Pin 1', created_at: freshDate },
              { id: '710000000007', title: 'Fresh Pin 2', created_at: freshDate }
            ]
          }
        }
      },
      {
        match: (url) => url.includes('UserActivityPinsResource') && url.includes('page2_bm'),
        json: {
          resource_response: {
            status: 'success',
            bookmark: '-end-',
            data: [
              { id: '710000000008', title: 'Fresh Page 2 Pin', created_at: freshDate }
            ]
          }
        }
      }
    ]);
    await withMockedGlobalFetch(showcaseMock, async () => {
      const res = await fetchUserActivityPinsResource('showcase_creator', {
        maxPages: 5,
        stopBeforeTimestamp: cutoffIso,
        earlyStopStreak: 5,
        sleepMs: 0,
        circuitBreaker: new PinterestCircuitBreaker({ failureThreshold: 5, resetTimeoutMs: 60_000 })
      });
      assert.equal(res.ok, true);
      assert.equal(res.pages_fetched, 2, 'Fresh pins after 5 old Showcase pins must reset streak so Page 2 is still fetched');
      assert.equal(res.stopped_incremental, false);
      assert.equal(res.pins.length, 8);
    });
  });
});
