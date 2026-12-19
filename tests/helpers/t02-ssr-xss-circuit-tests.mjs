/**
 * tests/helpers/t02-ssr-xss-circuit-tests.mjs
 *
 * Suite 02: Fixture SSR/Relay V3 parsing, XSS sanitization, circuit breaker 5xx, 429 non-tombstoning, and auth cookie tests.
 */

import assert from 'node:assert/strict';
import {
  getStandardPinterestHeaders,
  formatPinterestAuthCookie,
  globalPinterestCircuitBreaker,
  globalTrendsCircuitBreaker,
  globalPinterestApiCircuitBreaker,
  globalPinterestAimdController,
  pinterestFetch,
  fetchPinFromPinResource,
  fetchPinsBatchFromPidgets,
  fetchPinHybrid,
  fetchPinFromPinterest
} from '../../src/core/pinterest/index.mjs';
import {
  globalPidgetsCircuitBreaker
} from '../../src/core/pinterest/client.mjs';
import { canonicalizeArticleUrlForCount, fetchUrlGlobalSaves } from '../../src/core/pinterest/urls.mjs';
import { findPinInTree, formatPin } from '../../src/core/pinterest/pins.mjs';
import {
  parseCleanMetric,
  sanitizeHexColor
} from '../../src/core/pinterest/pin-metrics.mjs';
import {
  sanitizeDestinationUrl,
  sanitizeHttpUrl
} from '../../src/domain/wire-sanitizer.mjs';
import { extractPinFromHtml, extractRelayCompletedPayloads } from '../../src/core/pinterest/pin-html-extractor.mjs';
import {
  decodeHtmlEntities,
  normalizeCanonicalCreationMethod,
  normalizePinterestUsername,
  isDeadZeroOrOneCreator,
  qualifyPin,
  isPinQualified
} from '../../src/domain/normalizers.mjs';
import { extractCanonicalNumericPinId } from '../../src/core/pinterest/index.mjs';
import { loadFixtureText, loadFixtureJson, withMockedGlobalFetch } from './mock-harness.mjs';

export async function runFixtureSsrRelayParsingTests() {
  const htmlFixture = await loadFixtureText('pin-ssr-page.html');
  const relayFixture = await loadFixtureJson('pin-v3-relay.json');

  const relays = extractRelayCompletedPayloads(htmlFixture);
  assert.ok(Array.isArray(relays));

  const parsedHtml = extractPinFromHtml(htmlFixture, '123456789012345678');
  assert.ok(parsedHtml, 'SSR fixture must parse into a pin object');
  assert.match(String(parsedHtml.pin_id), /^\d+$/);
  assert.equal(extractPinFromHtml(htmlFixture, '123456789012345678').pin_id, parsedHtml.pin_id);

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
  const extracted = extractPinFromHtml(customHtml, '11111111111111');
  assert.equal(extracted.pin_id, '11111111111111');
  assert.equal(extracted.title, 'Baked Pasta Pin');

  assert.equal(parseCleanMetric('50k', 0, { cap: 1000 }), 1000);
  assert.equal(parseCleanMetric('1,234', 0), 1234);
}

export function runXssCssSanitizationTests() {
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
  assert.equal(explicitOriginalPin.root_pin_id, null);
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

  const rules = { tier1_min_saves: 50, tier2_max_age_days: 90, master_ingest_enabled: true };
  const recentIso = new Date(Date.now() - 5 * 86400_000).toISOString();
  assert.equal(qualifyPin({ save_count: 120, repin_count: 30, created_at_pinterest: recentIso }, rules).qualified, true);
  assert.equal(isPinQualified({ save_count: 5, repin_count: 1, created_at_pinterest: recentIso }, rules), false);
}

export async function runCircuitBreakerAndAbortTests() {
  globalPinterestCircuitBreaker.reset();
  try {
    const threshold = globalPinterestCircuitBreaker.failureThreshold;
    for (let i = 0; i < threshold - 1; i++) {
      globalPinterestCircuitBreaker.recordFailure(502);
      assert.equal(globalPinterestCircuitBreaker.getState().state, 'CLOSED');
    }
    globalPinterestCircuitBreaker.recordFailure(503);
    assert.equal(globalPinterestCircuitBreaker.getState().state, 'OPEN');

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
        circuitBreaker: globalPinterestCircuitBreaker,
        skipCircuitBreaker: true
      });
      assert.equal(res.status, 200);
    });

    const headerKeysLower = Object.keys(capturedHeaders).map((k) => k.toLowerCase());
    assert.equal(new Set(headerKeysLower).size, headerKeysLower.length);
    const uaKey = Object.keys(capturedHeaders).find((k) => k.toLowerCase() === 'user-agent');
    assert.equal(capturedHeaders[uaKey], 'CustomUA/1.0');

    // External caller abort must NOT trip a fresh breaker
    globalPinterestCircuitBreaker.reset();
    const ac = new AbortController();
    await withMockedGlobalFetch(async (_url, init) => new Promise((_res, rej) => {
      const abortNow = () => rej(new DOMException('Caller cancelled', 'AbortError'));
      if (init?.signal?.aborted) return abortNow();
      init?.signal?.addEventListener('abort', abortNow, { once: true });
    }), async () => {
      const pending = pinterestFetch('https://www.pinterest.com/pin/123/', {
        signal: ac.signal,
        circuitBreaker: globalPinterestCircuitBreaker,
        maxRetries: 2
      });
      ac.abort();
      await assert.rejects(pending, (err) => err?.name === 'AbortError');
    });
    assert.equal(globalPinterestCircuitBreaker.getState().state, 'CLOSED');
    assert.equal(globalPinterestCircuitBreaker.getState().consecutiveFailures, 0);

    const badUrlRes = await fetchUrlGlobalSaves('javascript:alert(1)');
    assert.equal(badUrlRes.ok, false);
    assert.equal(badUrlRes.error, 'invalid_url');
  } finally {
    globalPinterestCircuitBreaker.reset();
  }
}

export async function runHttp429NonTombstoningTests() {
  globalPinterestCircuitBreaker.reset();
  globalPidgetsCircuitBreaker.reset();
  try {
    await withMockedGlobalFetch(async () => new Response('Too Many Requests', { status: 429 }), async () => {
      const pidgetsMap = await fetchPinsBatchFromPidgets(['100000000001'], {
        circuitBreaker: globalPidgetsCircuitBreaker,
        sleepMs: 0
      });
      assert.equal(pidgetsMap.rateLimited, true);
      assert.equal(pidgetsMap.get('100000000001')?.is_transient_error, true);
      assert.equal(pidgetsMap.get('100000000001')?.is_missing, false);

      globalPinterestCircuitBreaker.reset();
      const pinResEnv = await fetchPinFromPinResource('100000000001', {
        returnEnvelope: true,
        circuitBreaker: globalPinterestCircuitBreaker
      });
      assert.equal(pinResEnv.status, 429);
      assert.equal(pinResEnv.rate_limited, true);
      assert.equal(pinResEnv.confirmed_deleted, false);

      globalPinterestCircuitBreaker.reset();
      const hybrid429 = await fetchPinHybrid('100000000001', {
        timeoutMs: 3000,
        circuitBreaker: globalPinterestCircuitBreaker
      });
      assert.equal(hybrid429.ok, false);
      assert.notEqual(hybrid429.confirmed_deleted, true, 'fetchPinHybrid HTTP 429 must NEVER set confirmed_deleted=true');

      globalPinterestCircuitBreaker.reset();
      const robust429 = await fetchPinFromPinterest('100000000001', {
        circuitBreaker: globalPinterestCircuitBreaker
      });
      assert.notEqual(robust429?.confirmed_deleted, true);
    });

    await withMockedGlobalFetch(async () => new Response('Not Found', { status: 404 }), async () => {
      globalPinterestCircuitBreaker.reset();
      const pinRes404 = await fetchPinFromPinResource('100000000001', {
        returnEnvelope: true,
        circuitBreaker: globalPinterestCircuitBreaker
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
}

export async function runAuthVsZeroCookieModeTests() {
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
    globalPinterestCircuitBreaker.reset();
    const wwwLimitBefore = globalPinterestAimdController.getLimit('www');

    await withMockedGlobalFetch(async (url, init) => {
      sentHeadersLog.push({ url: String(url), headers: { ...(init?.headers || {}) } });
      const code = responseStatuses[statusIdx++] ?? 200;
      return new Response(JSON.stringify({ code }), { status: code });
    }, async () => {
      // 1. Default ZERO_COOKIE strips smuggled header
      await pinterestFetch('https://www.pinterest.com/resource/PinResource/get/', {
        headers: { Cookie: '_pinterest_sess=smuggled; _auth=1' },
        circuitBreaker: globalPinterestCircuitBreaker
      });
      // 2. AUTH_COOKIE 401
      const r401 = await pinterestFetch('https://www.pinterest.com/resource/BaseSearchResource/get/', {
        zone: 'AUTH_COOKIE',
        cookie: '_pinterest_sess=authTok1; csrftoken=c1',
        circuitBreaker: globalPinterestCircuitBreaker
      });
      assert.equal(r401.status, 401);
      // 3. AUTH_COOKIE 412
      const r412 = await pinterestFetch('https://www.pinterest.com/resource/BaseSearchResource/get/', {
        zone: 'AUTH_COOKIE',
        cookie: '_pinterest_sess=authTok1; csrftoken=c1',
        circuitBreaker: globalPinterestCircuitBreaker
      });
      assert.equal(r412.status, 412);
      // 4. AUTH_COOKIE with empty cookie omits Cookie header
      await pinterestFetch('https://www.pinterest.com/resource/BaseSearchResource/get/', {
        zone: 'AUTH_COOKIE',
        cookie: '',
        circuitBreaker: globalPinterestCircuitBreaker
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
    assert.equal(globalPinterestCircuitBreaker.getState().state, 'CLOSED', 'HTTP 401/412 must NEVER trip breaker');
    assert.equal(globalPinterestCircuitBreaker.getState().consecutiveFailures, 0);
    assert.equal(globalPinterestAimdController.getLimit('www'), wwwLimitBefore, 'HTTP 401/412 must NEVER decrease AIMD concurrency');
  } finally {
    globalPinterestCircuitBreaker.reset();
    globalPidgetsCircuitBreaker.reset();
    globalTrendsCircuitBreaker.reset();
    globalPinterestApiCircuitBreaker.reset();
    globalPinterestAimdController.reset();
  }
}
