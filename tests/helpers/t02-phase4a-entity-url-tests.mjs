/**
 * tests/helpers/t02-phase4a-entity-url-tests.mjs
 *
 * Suite 02: Pre-sanitize HTML entity decoding and Phase 4A.1 URL entity-remnant & Headers preservation guards.
 */

import assert from 'node:assert/strict';
import {
  pinterestFetch,
  fetchPinsBatchFromPidgets,
  fetchUserActivityPinsResource
} from '../../src/core/pinterest/index.mjs';
import {
  getPinterestXhrHeaders,
  globalPinterestCircuitBreaker
} from '../../src/core/pinterest/client.mjs';
import { extractPinFromHtml } from '../../src/core/pinterest/pin-html-extractor.mjs';
import { canonicalizeArticleUrlForCount } from '../../src/core/pinterest/urls.mjs';
import { searchMultiEntityAutocomplete } from '../../src/modules/search/autocomplete-service.mjs';
import { formatPin } from '../../src/core/pinterest/pins.mjs';
import { sanitizeDestinationUrl } from '../../src/domain/wire-sanitizer.mjs';
import { createMockFetchRouter, withMockedGlobalFetch, createMockSql } from './mock-harness.mjs';

export async function runPreSanitizeEntityDecodeTests() {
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
  const extracted = extractPinFromHtml(htmlWithEntities, '400000000003');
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
  globalPinterestCircuitBreaker.reset();
  try {
    await withMockedGlobalFetch(pidgetsMock, async () => {
      const batch = await fetchPinsBatchFromPidgets(['400000000004', '400000000005'], {
        headers: { Cookie: '_pinterest_sess=drop', 'X-CSRFToken': 'dropCsrf' },
        circuitBreaker: globalPinterestCircuitBreaker,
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
  } finally {
    globalPinterestCircuitBreaker.reset();
  }
  const sentPidgetsHeaders = pidgetsMock.requests[0].headers || {};
  assert.equal(Object.keys(sentPidgetsHeaders).some((k) => k.toLowerCase() === 'cookie'), false);
  assert.equal(Object.keys(sentPidgetsHeaders).some((k) => k.toLowerCase() === 'x-csrftoken'), false);

  // 4. autocomplete-service (zero account_type SQL ref + HTML entity decoding)
  const sql = createMockSql((q) => {
    if (q.includes('FROM tracked_keywords tk')) {
      return [{ id: 1, keyword: 'mac &amp; cheese', canonical_keyword: 'mac-cheese', category: 'Food &amp; Drink', active_pin_count: 10, avg_daily_velocity: 4.5, is_active: true }];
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
  assert.equal(autoOut.results, undefined);
  assert.equal(autoOut.entities.keywords[0].label, 'mac & cheese');
  assert.equal(autoOut.entities.keywords[0].target_pin_count, undefined);
  assert.equal(autoOut.entities.keywords[0].category, 'Food & Drink');
  assert.equal(autoOut.entities.creators[0].display_name, "Mac & Cheese 'Pro'");
  assert.equal('account_type' in autoOut.entities.creators[0], false);
  assert.equal(autoOut.entities.folders[0].name, 'Dinner & Bowls');
  assert.equal(autoOut.entities.folders[0].description, 'Quick & Easy');

  // P3-3: autocomplete-service decodes r.keyword BEFORE resolveKeywordUrl when canonical_keyword is absent
  const sqlNoCanon = createMockSql((q) => {
    if (q.includes('FROM tracked_keywords tk')) {
      return [{ id: 11, keyword: 'Tom &amp; Jerry', canonical_keyword: null, category: 'General', active_pin_count: 5, avg_daily_velocity: 2, is_active: true }];
    }
    return [];
  });
  const noCanonOut = await searchMultiEntityAutocomplete(sqlNoCanon, { query: 'tom', types: 'keywords', workspaceId: 1 });
  assert.equal(noCanonOut.entities.keywords[0].label, 'Tom & Jerry');
  assert.equal(noCanonOut.entities.keywords[0].slug, 'tom-jerry');
  assert.equal(noCanonOut.entities.keywords[0].url, '/keywords/tom-jerry');
  assert.equal(noCanonOut.entities.keywords[0].url.includes('amp'), false);
}

export async function runPhase4A1UrlRemnantHeadersTests() {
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
    'https://www.pinterest.com/pin/123456789012/',
    'https://www.pinterest.com/resource/RelatedPinFeedResource/get/?source_url=/pin/123456789012/'
  ];
  const p21Mock = createMockFetchRouter(zeroCookieUrls.map(() => ({
    match: () => true,
    json: { ok: true }
  })));
  globalPinterestCircuitBreaker.reset();
  try {
    await withMockedGlobalFetch(p21Mock, async () => {
      for (const u of zeroCookieUrls) {
        const res = await pinterestFetch(u, {
          zone: 'AUTH_COOKIE',
          cookie: '_pinterest_sess=shouldStrip; _auth=1',
          headers: new Headers({ 'X-Keep': 'yes', 'X-CSRFToken': 'stripMe', Cookie: '_pinterest_sess=smuggled; _auth=1' }),
          circuitBreaker: globalPinterestCircuitBreaker
        });
        assert.equal(res.status, 200);
      }
      // RelatedModulesResource with /pin/{id}/ in query param must STILL allow AUTH_COOKIE (Option A swap)
      await pinterestFetch('https://www.pinterest.com/resource/RelatedModulesResource/get/?source_url=/pin/123456789012/', {
        zone: 'AUTH_COOKIE',
        cookie: '_pinterest_sess=validZoneA; _auth=1',
        headers: new Headers({ 'X-Keep': 'zoneA' }),
        circuitBreaker: globalPinterestCircuitBreaker
      });
    });
  } finally {
    globalPinterestCircuitBreaker.reset();
  }
  for (let i = 0; i < zeroCookieUrls.length; i++) {
    const h = p21Mock.requests[i].headers || {};
    assert.equal(h['x-keep'] || h['X-Keep'], 'yes', `Non-cookie header must survive Headers normalization for ${zeroCookieUrls[i]}`);
    assert.equal(Object.keys(h).some((k) => k.toLowerCase() === 'cookie'), false, `${zeroCookieUrls[i]} must strip Cookie`);
    assert.equal(Object.keys(h).some((k) => k.toLowerCase() === 'x-csrftoken'), false, `${zeroCookieUrls[i]} must strip X-CSRFToken`);
  }
  const relatedHdrs = p21Mock.requests[zeroCookieUrls.length].headers || {};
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
  globalPinterestCircuitBreaker.reset();
  try {
    await withMockedGlobalFetch(showcaseMock, async () => {
      const res = await fetchUserActivityPinsResource('showcase_creator', {
        maxPages: 5,
        stopBeforeTimestamp: cutoffIso,
        earlyStopStreak: 5,
        sleepMs: 0,
        circuitBreaker: globalPinterestCircuitBreaker
      });
      assert.equal(res.ok, true);
      assert.equal(res.pages_fetched, 2, 'Fresh pins after 5 old Showcase pins must reset streak so Page 2 is still fetched');
      assert.equal(res.stopped_incremental, false);
      assert.equal(res.pins.length, 8);
    });
  } finally {
    globalPinterestCircuitBreaker.reset();
  }
}
