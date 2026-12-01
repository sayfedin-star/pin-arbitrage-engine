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
  extractPinFromHtml,
  extractPinData,
  extractCanonicalNumericPinId,
  PINTEREST_CEILING_VALUE,
  normalizeCeilingMetric,
  sanitizeCeilingDelta,
  sanitizeStoredCeilingDelta,
  canonicalizeArticleUrlForCount,
  pinterestFetch,
  fetchUrlGlobalSaves,
  fetchPinFromPinResource,
  fetchPinsBatchFromPidgets,
  fetchPinHybrid,
  fetchPinFromPinterest
} from '../src/core/pinterest/index.mjs';
import { PinterestCircuitBreaker, globalPinterestCircuitBreaker, globalPidgetsCircuitBreaker } from '../src/core/pinterest/client.mjs';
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
  sanitizeDossierTrajectory,
  crc32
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
import { loadFixtureText, loadFixtureJson, createMockFetchRouter, withMockedGlobalFetch } from './helpers/mock-harness.mjs';

describe('02. Fixture-Backed Pinterest SSR HTML, Relay V3 Parsing & XSS Sanitization', () => {
  it('extracts canonical pin telemetry from tests/fixtures/pin-ssr-page.html and pin-v3-relay.json', async () => {
    const htmlFixture = await loadFixtureText('pin-ssr-page.html');
    const relayFixture = await loadFixtureJson('pin-v3-relay.json');

    const relays = extractRelayCompletedPayloads(htmlFixture);
    assert.ok(Array.isArray(relays));

    const parsedHtml = extractPinFromHtml(htmlFixture, '123456789012345678');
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
    const extracted = extractPinFromHtml(customHtml, '11111111111111');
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

    assert.equal(decodeHtmlEntities('Mac &amp; Cheese &#39;26'), "Mac & Cheese '26");
    assert.equal(normalizeCanonicalCreationMethod('ios_share_extension'), 'ios_share_extension');
    assert.equal(normalizePinterestUsername('  @MyCreator/ '), 'mycreator');
    assert.equal(isDeadZeroOrOneCreator({ monthly_reach: 0, profile_views: 0, is_synced: true }), true);
    assert.equal(isDeadZeroOrOneCreator({ monthly_reach: 1, profile_views: 1, is_synced: true }), true);
    assert.equal(isDeadZeroOrOneCreator({ monthly_reach: 0, profile_views: 0, is_synced: true, account_type: 'own' }), false);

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

  it('enforces exact hydration jump boundaries, pure sanitizeDossierTrajectory, rolling gain span gates, and IEEE 802.3 UTF-8 CRC32', () => {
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

    assert.equal(isRepinHydrationJump(0, 50), true, '0 -> 50 repin jump must trigger hydration jump');
    assert.equal(isRepinHydrationJump(0, 5), false, '0 -> 5 organic growth must not trigger hydration jump');
    assert.equal(isMultiStageHydrationJump({ prevSaves: 0, currSaves: 500 }), true);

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

    // Exact IEEE 802.3 CRC32 standard test vector + UTF-8 multi-byte safety
    assert.equal(crc32('123456789'), 0xcbf43926);
    assert.notEqual(crc32('café'), crc32('cafe'));
    assert.notEqual(crc32('🧀'), crc32('🍕'));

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
