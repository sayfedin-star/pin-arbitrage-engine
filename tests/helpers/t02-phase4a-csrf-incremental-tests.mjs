/**
 * tests/helpers/t02-phase4a-csrf-incremental-tests.mjs
 *
 * Suite 02: Phase 4A zero-cookie CSRF hygiene, zero inline 429/403 retries, 250x incremental sync, and board Pidgets/RSS tests.
 */

import assert from 'node:assert/strict';
import {
  getStandardPinterestHeaders,
  pinterestFetch,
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
} from '../../src/core/pinterest/index.mjs';
import {
  getPinterestXhrHeaders,
  globalPinterestCircuitBreaker
} from '../../src/core/pinterest/client.mjs';
import { createMockFetchRouter, withMockedGlobalFetch } from './mock-harness.mjs';

export async function runZeroCookieCsrfHygieneTests() {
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
  globalPinterestCircuitBreaker.reset();
  try {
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
          circuitBreaker: globalPinterestCircuitBreaker
        });
        assert.equal(res.status, 200);
      }
    });
  } finally {
    globalPinterestCircuitBreaker.reset();
  }

  assert.equal(sent.length, strictZeroUrls.length);
  for (const req of sent) {
    const lowerKeys = Object.keys(req.headers).map((k) => k.toLowerCase());
    assert.equal(lowerKeys.includes('cookie'), false, `${req.url} must strip Cookie`);
    assert.equal(lowerKeys.includes('x-csrftoken'), false, `${req.url} must strip x-csrftoken`);
  }
}

export async function runZeroInlineRetriesCreatorsTests() {
  const verifySingleCall = async (statusCode, fn) => {
    const mock = createMockFetchRouter([{ match: () => true, status: statusCode, text: `HTTP ${statusCode}` }]);
    let out = null;
    globalPinterestCircuitBreaker.reset();
    try {
      await withMockedGlobalFetch(mock, async () => {
        out = await fn(globalPinterestCircuitBreaker);
      });
    } finally {
      globalPinterestCircuitBreaker.reset();
    }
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
}

export async function runIncremental250xUserActivityTests() {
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

  globalPinterestCircuitBreaker.reset();
  let incRes = null;
  try {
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
        circuitBreaker: globalPinterestCircuitBreaker
      });
    });
  } finally {
    globalPinterestCircuitBreaker.reset();
  }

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
  globalPinterestCircuitBreaker.reset();
  try {
    await withMockedGlobalFetch(singleMock, async () => {
      const singleRes = await fetchUserActivityPinsResource('fastsyncuser', 'bm_prev', '_pinterest_sess=ignored', { circuitBreaker: globalPinterestCircuitBreaker });
      assert.equal(singleRes.ok, true);
      assert.equal(singleRes.pages_fetched, 1);
      assert.equal(singleRes.stopped_incremental, false);
      assert.equal(singleRes.nextBookmark, 'bm_next');
      assert.equal(singleRes.pins.length, 1);
    });
  } finally {
    globalPinterestCircuitBreaker.reset();
  }
  const legacyData = JSON.parse(new URL(singleMock.requests[0].url).searchParams.get('data'));
  assert.deepEqual(legacyData.options.bookmarks, ['bm_prev']);
  assert.equal(legacyData.options.page_size, 250);
}

export async function runZeroCookieBoardPidgetsRssTests() {
  globalPinterestCircuitBreaker.reset();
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

  try {
    await withMockedGlobalFetch(mock, async () => {
      const boardPins = await fetchBoardPinsPidgets('@ChefOne', 'mac-and-cheese', { circuitBreaker: globalPinterestCircuitBreaker });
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

      const rssRes = await fetchBoardRssPubDates('ChefOne', 'mac-and-cheese', { circuitBreaker: globalPinterestCircuitBreaker });
      assert.equal(rssRes.ok, true);
      assert.equal(rssRes.pubDatesByPinId instanceof Map, true);
      assert.equal(rssRes.pubDatesByPinId.get('300000000001'), '2026-11-10T08:30:00.000Z');
      assert.equal(rssRes.pubDatesByPinId.get('300000000002'), '2026-11-19T14:15:00.000Z');
      assert.equal(rssRes.latestPubDate, '2026-11-19T14:15:00.000Z');

      const secRes = await fetchSectionPinsPidgets('888999000', { circuitBreaker: globalPinterestCircuitBreaker });
      assert.equal(secRes.ok, true);
      assert.equal(secRes.total, 1);
      assert.equal(secRes.pins[0].title, 'Baked & Crispy');
      assert.equal(secRes.pins[0].destination_url, 'https://recipes.example.com/sec?a=1&b=2');
      assert.equal(secRes.pins[0].is_video, true);

      const boardsRes = await fetchBoardsResource('chefone', '', 1, { circuitBreaker: globalPinterestCircuitBreaker });
      assert.equal(boardsRes.ok, true);
      assert.equal(boardsRes.boards[0].name, 'Dinner & Sides');
      assert.equal(boardsRes.boards[0].description, 'Quick & Cozy');
      assert.equal(boardsRes.boards[0].board_vase[0].text, 'Pasta & Cheese');
      assert.equal(boardsRes.boards[0].board_created_at, '2026-03-02T09:00:00.000Z');
      assert.equal(boardsRes.boards[0].section_count, 4);
      assert.equal(boardsRes.boards[1].board_created_at, null, 'Missing item.created_at must remain null, never NOW()');

      const userRes = await fetchUserResource('chefone', '', { circuitBreaker: globalPinterestCircuitBreaker });
      assert.equal(userRes.ok, true);
      assert.equal(userRes.display_name, "Chef & Co 'Kitchen'");
      assert.equal(userRes.bio, 'Quick & Easy Meals');
      assert.equal(userRes.website_url, 'https://chefone.example.com/?ref=pin&v=2');

      const latestRes = await fetchCreatorLatestPinsPidgets('chefone', { circuitBreaker: globalPinterestCircuitBreaker });
      assert.equal(latestRes.ok, true);
      assert.equal(latestRes.user.full_name, 'Chef & Co');
      assert.equal(latestRes.pins[0].title, 'Soup & Bread');
      assert.equal(latestRes.pins[0].destination_url, 'https://chefone.example.com/soup?a=1&b=2');
    });
  } finally {
    globalPinterestCircuitBreaker.reset();
  }

  for (const req of mock.requests) {
    const lowerKeys = Object.keys(req.headers || {}).map((k) => k.toLowerCase());
    assert.equal(lowerKeys.includes('cookie'), false, `${req.url} must be ZERO_COOKIE`);
    assert.equal(lowerKeys.includes('x-csrftoken'), false, `${req.url} must not send x-csrftoken`);
  }
}
