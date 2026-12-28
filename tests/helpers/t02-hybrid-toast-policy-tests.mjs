/**
 * tests/helpers/t02-hybrid-toast-policy-tests.mjs
 *
 * Suite 02: fetchPinHybrid PinResource primary, TOAST pruning, domain visibility policy, and two-zone cookie router tests.
 */

import assert from 'node:assert/strict';
import {
  globalPinterestCircuitBreaker,
  globalTrendsCircuitBreaker,
  globalPinterestApiCircuitBreaker,
  globalPinterestAimdController,
  fetchPinHybrid
} from '../../src/core/pinterest/index.mjs';
import {
  globalPidgetsCircuitBreaker
} from '../../src/core/pinterest/client.mjs';
import {
  normalizeCleanDomain,
  normalizeExternalDomain,
  normalizeWordLemma,
  PINTEREST_INTERNAL_DOMAIN_SQL_REGEX,
  isPinterestInternalDomain
} from '../../src/domain/pin-intelligence-domain.mjs';
import { sanitizeVisualAnnotations } from '../../src/domain/pin-intelligence-titles.mjs';
import {
  buildRichPinMetadataPayload,
  shouldSkipFreshPinEnrichment
} from '../../src/domain/pin-intelligence-meta.mjs';
import {
  COOKIE_ZONES,
  ENDPOINT_BOUNDARY_RULES,
  resolveUrlCookieZone
} from '../../src/core/pinterest/client-transport.mjs';
import { normalizePinterestCookie } from '../../src/utils.mjs';
import { NewbornCookieRouter } from '../../src/modules/newborn/cookie-router.mjs';
import { loadFixtureText, createMockFetchRouter, withMockedGlobalFetch } from './mock-harness.mjs';

export async function runFetchPinHybridPrimaryTests() {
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
        circuitBreaker: globalPinterestCircuitBreaker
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
        circuitBreaker: globalPinterestCircuitBreaker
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
        circuitBreaker: globalPinterestCircuitBreaker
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
}

export function runReactionsToastAndLemmatizationTests() {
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
  assert.equal('reaction_count' in meta, false, 'Forbidden duplicate reaction_count key must be stripped from UMP metadata');
  assert.equal('raw_pin' in meta, false, 'TOAST bloat raw_pin must be pruned');
  assert.equal('story_pin_data' in meta, false, 'TOAST bloat story_pin_data must be pruned');
  assert.equal('videos' in meta, false, 'TOAST bloat videos must be pruned');
  assert.equal('reaction_count' in buildRichPinMetadataPayload({ pin_id: '123456789012', reaction_counts: null }), false);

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
}

export function runDomainVisibilityPolicyTests() {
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
    assert.equal(normalizeExternalDomain(`https://www.${host}/item`), host);
    assert.equal(normalizeCleanDomain(`https://www.${host}/item`, { strictFqdn: true, excludeInternal: true }), host);
  }

  for (const host of blockedPinterestInternal) {
    assert.equal(isPinterestInternalDomain(host), true, `Pinterest internal host ${host} MUST be excluded`);
    assert.equal(sqlRe.test(host.replace(/^www\./, '')), true, `SQL regex MUST match ${host}`);
    assert.equal(normalizeExternalDomain(`https://${host}/pin/123`), '');
  }

  const cleanAnns = sanitizeVisualAnnotations(['  Boho Bedroom ', 'boho bedroom', 'Cozy Rug'], { maxItems: 5 });
  assert.equal(cleanAnns.length, 2);
}

export async function runTwoZoneCookieRouterTests() {
  assert.equal(ENDPOINT_BOUNDARY_RULES.pin_resource.zone, COOKIE_ZONES.ZERO_COOKIE);
  assert.equal(ENDPOINT_BOUNDARY_RULES.related_pin_feed.zone, COOKIE_ZONES.ZERO_COOKIE);
  assert.equal(ENDPOINT_BOUNDARY_RULES.best_pins_ideas.zone, COOKIE_ZONES.ZERO_COOKIE);
  assert.equal(ENDPOINT_BOUNDARY_RULES.related_modules.zone, COOKIE_ZONES.AUTH_SESSION);
  assert.equal(resolveUrlCookieZone('https://www.pinterest.com/resource/PinResource/get/').zone, COOKIE_ZONES.ZERO_COOKIE);
  assert.equal(resolveUrlCookieZone('https://www.pinterest.com/resource/RelatedPinFeedResource/get/').zone, COOKIE_ZONES.ZERO_COOKIE);
  assert.equal(resolveUrlCookieZone('https://www.pinterest.com/resource/RelatedModulesResource/get/').zone, COOKIE_ZONES.AUTH_SESSION);

  const formatted = normalizePinterestCookie('_pinterest_sess=tokenXYZ; csrftoken=csrf123', { authFlag: 1 });
  assert.match(String(formatted), /_pinterest_sess="?tokenXYZ"?/);
  assert.match(String(formatted), /_auth=1/);

  const mockFetch = createMockFetchRouter([
    { match: /PinResource/, json: { resource_response: { data: { id: '123456789012345' } } } },
    { match: /RelatedModulesResource/, json: { resource_response: { data: [] } } },
    { match: /RelatedPinFeedResource/, json: { resource_response: { data: [] } } }
  ]);

  const router = new NewbornCookieRouter({
    rawCookie: '_pinterest_sess=secretSession999; csrftoken=csrfSecret888; _auth=1',
    fetchImpl: mockFetch,
    dispatcher: null
  });

  await router.requestJson('https://www.pinterest.com/resource/PinResource/get/?data=%7B%7D', {
    endpointKey: 'pin_resource'
  });
  await router.requestJson('https://www.pinterest.com/resource/RelatedPinFeedResource/get/?data=%7B%7D', {
    endpointKey: 'related_pin_feed'
  });
  await router.requestJson('https://www.pinterest.com/resource/RelatedModulesResource/get/?data=%7B%7D', {
    endpointKey: 'related_modules'
  });

  const zeroReq = mockFetch.requests.find((r) => r.url.includes('PinResource'));
  const zeroRelFeedReq = mockFetch.requests.find((r) => r.url.includes('RelatedPinFeedResource'));
  const authReq = mockFetch.requests.find((r) => r.url.includes('RelatedModulesResource'));
  assert.ok(zeroReq && !zeroReq.headers.cookie && !zeroReq.headers['x-csrftoken'], 'Zone B PinResource must send ZERO cookies/CSRF');
  assert.ok(zeroRelFeedReq && !zeroRelFeedReq.headers.cookie && !zeroRelFeedReq.headers['x-csrftoken'], 'Zone B RelatedPinFeedResource must send ZERO cookies/CSRF');
  assert.ok(authReq && authReq.headers.cookie?.includes('_pinterest_sess='), 'Zone A RelatedModulesResource must carry auth session cookie');
}
