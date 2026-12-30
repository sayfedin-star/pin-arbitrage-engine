/**
 * tests/helpers/phase3b-pidgets-perf-tests.mjs
 *
 * Phase 3B Pillar 3B-5 Behavioral Test Suite (< 440 LOC):
 * - Layer 1: Core transport, CircuitBreaker, AIMD & Pidgets fetchers HTTP 403 isolation
 * - Layer 2: Creator 50-pin preview, board preview API routes & direct board crawl 403 isolation
 * - Layer 3: Background Stage-1 board/section widget harvester localized 403 skip
 * - Cold Full-Sweep Verified-Domain Pre-Deduplication & Cold Creator Detail SQL
 */

import assert from 'node:assert/strict';

import { getPinterestCircuitBreaker } from '../../src/lib/circuit-breaker.mjs';
import { globalPinterestAimdController } from '../../src/core/pinterest/aimd-controller.mjs';
import { pinterestFetch, globalPinterestCircuitBreaker, globalPidgetsCircuitBreaker, globalPinterestApiCircuitBreaker } from '../../src/core/pinterest/client.mjs';
import { fetchCreatorLatestPinsPidgets, fetchBoardPinsPidgets, fetchSectionPinsPidgets } from '../../src/core/pinterest/creators-pidgets.mjs';
import { fetchPinsBatchFromPidgets } from '../../src/core/pinterest/pin-pidgets.mjs';
import { checkPinterestCircuitBreaker, resetPinterestCircuitBreakerForTest } from '../../src/http/circuit-breaker-guard.mjs';
import { syncBoardPidgetsAndSectionsStage } from '../../src/modules/creators/boards-pins-hydrate.mjs';
import { syncCompetitorBoardPins, syncAllCompetitorBoardPins } from '../../src/modules/creators/boards-pins-sync.mjs';
import { resolveCreatorVerifiedDomainsFromDb } from '../../src/modules/creators/creator-verified-domains-sql.mjs';
import { queryCreatorDetailMetricsAndDomains } from '../../src/modules/creators/creator-detail-domains.mjs';
import { getCompetitorDetail } from '../../src/modules/creators/creator-detail-service.mjs';
import { TEST_API_KEY, createMockSql } from './mock-harness.mjs';
import { createPooledTestApp } from './test-app-lifecycle.mjs';

const WS_HEADERS = (wid = 1) => ({ 'x-api-key': TEST_API_KEY, 'x-workspace-id': String(wid), 'content-type': 'application/json' });
const WORKSPACES_FIXTURE = [
  { id: 1, name: 'Default', slug: 'default', icon: 'home', is_default: true },
  { id: 2, name: 'Growth', slug: 'growth', icon: 'zap', is_default: false }
];

function resetAllTransportState(env = null) {
  globalPidgetsCircuitBreaker.reset();
  globalPinterestCircuitBreaker.reset();
  globalPinterestApiCircuitBreaker.reset();
  globalPinterestAimdController.reset();
  return env
    ? Promise.all(['pidgets', 'www', 'api'].map((h) => resetPinterestCircuitBreakerForTest(env, h)))
    : Promise.resolve();
}

async function isBreakerOpen(env, host) {
  return Boolean((await checkPinterestCircuitBreaker(env, host))?.active);
}

async function withStubbedFetch(handler, fn, env = null) {
  const origFetch = globalThis.fetch;
  globalThis.fetch = handler;
  await resetAllTransportState(env);
  try {
    return await fn();
  } finally {
    globalThis.fetch = origFetch;
    await resetAllTransportState(env);
  }
}

export async function runLayer1Pidgets403IsolationTests() {
  assert.equal(getPinterestCircuitBreaker('pidgets'), globalPidgetsCircuitBreaker);
  assert.equal(getPinterestCircuitBreaker('widgets'), globalPidgetsCircuitBreaker);
  assert.equal(getPinterestCircuitBreaker('www'), globalPinterestCircuitBreaker);
  assert.equal(getPinterestCircuitBreaker('api'), globalPinterestApiCircuitBreaker);

  for (const hostName of ['pidgets', 'widgets']) {
    const cb = getPinterestCircuitBreaker(hostName);
    cb.reset();
    for (let i = 0; i < 6; i++) cb.recordFailure(403);
    assert.deepEqual([cb.getState().state, cb.getState().consecutiveFailures], ['CLOSED', 0], `${hostName} must ignore 403`);

    for (let i = 0; i < cb.failureThreshold; i++) cb.recordFailure(429);
    assert.equal(cb.getState().state, 'OPEN', `${hostName} must trip OPEN on 429`);
    cb.openUntil = Date.now() - 10;
    assert.equal(cb.canExecute(), true);
    assert.deepEqual([cb.getState().state, cb.getState().probeInFlight], ['HALF_OPEN', true]);
    cb.recordFailure(403);
    assert.deepEqual([cb.getState().state, cb.getState().probeInFlight], ['HALF_OPEN', false], `${hostName} HALF_OPEN must release probe on 403`);

    cb.reset();
    cb.recordFailure(503);
    for (let i = 1; i < cb.failureThreshold; i++) {
      cb.recordFailure(null, Object.assign(new Error('timeout'), { name: 'TimeoutError' }));
    }
    assert.equal(cb.getState().state, 'OPEN', `${hostName} must trip OPEN on 5xx/timeout`);
    cb.reset();
  }

  for (const mainHost of ['www', 'api']) {
    const mainCb = getPinterestCircuitBreaker(mainHost);
    mainCb.reset();
    for (let i = 0; i < mainCb.failureThreshold; i++) mainCb.recordFailure(403);
    assert.equal(mainCb.getState().state, 'OPEN', `${mainHost} must still trip OPEN on 403`);
    mainCb.reset();
  }

  const aimd = globalPinterestAimdController;
  aimd.reset();
  const [startW, startWww, startApi] = [aimd.getLimit('widgets'), aimd.getLimit('www'), aimd.getLimit('api')];
  aimd.recordFailure('widgets', 403);
  aimd.recordFailure('pidgets', 403);
  aimd.recordFailure('widgets.pinterest.com', 403);
  assert.deepEqual([aimd.getLimit('widgets'), aimd.getLimit('www')], [startW, startWww], 'widgets/pidgets 403 must leave both widgets and www unchanged');
  aimd.recordFailure('pidgets', 429);
  assert.deepEqual([aimd.getLimit('widgets'), aimd.getLimit('www')], [Math.max(1, Math.floor(startW / 2)), startWww], 'pidgets 429 must halve widgets without touching www');
  aimd.recordFailure('widgets', 503);
  assert.ok(aimd.getLimit('widgets') <= Math.max(1, Math.floor(startW / 4)), 'widgets AIMD must halve on 503');
  const beforeTo = aimd.getLimit('widgets');
  aimd.recordFailure('widgets', 'timeout');
  assert.equal(aimd.getLimit('widgets'), Math.max(1, Math.floor(beforeTo / 2)), 'widgets AIMD must halve on timeout');
  aimd.recordFailure('www', 403);
  aimd.recordFailure('api', 403);
  assert.deepEqual([aimd.getLimit('www'), aimd.getLimit('api')], [Math.max(1, Math.floor(startWww / 2)), Math.max(1, Math.floor(startApi / 2))], 'www/api AIMD must halve on 403');
  aimd.reset();

  // Live pinterestFetch + all Pidgets fetchers on HTTP 403
  await withStubbedFetch(async (url) => (
    String(url).includes('widgets.pinterest.com')
      ? new Response(JSON.stringify({ status: 'failure', message: 'Forbidden' }), { status: 403 })
      : new Response('Not Found', { status: 404 })
  ), async () => {
    const initLimit = globalPinterestAimdController.getLimit('widgets');
    for (let i = 0; i < 6; i++) {
      const r = await pinterestFetch('https://widgets.pinterest.com/v3/pidgets/boards/chef/private/pins/', {
        zone: 'ZERO_COOKIE', circuitBreaker: globalPidgetsCircuitBreaker
      });
      assert.equal(r.status, 403);
    }
    assert.deepEqual([globalPidgetsCircuitBreaker.getState().state, globalPidgetsCircuitBreaker.getState().consecutiveFailures], ['CLOSED', 0]);
    assert.equal(globalPinterestAimdController.getLimit('widgets'), initLimit);

    const userRes = await fetchCreatorLatestPinsPidgets('private_chef', { skipRss: true });
    const boardRes = await fetchBoardPinsPidgets('private_chef', 'locked-board');
    const secRes = await fetchSectionPinsPidgets('555111222');
    const batchMap = await fetchPinsBatchFromPidgets(['100000000001']);
    assert.deepEqual([userRes.ok, userRes.status, userRes.rate_limited], [false, 403, false]);
    assert.deepEqual([boardRes.ok, boardRes.status, boardRes.rate_limited], [false, 403, false]);
    assert.deepEqual([secRes.ok, secRes.status, secRes.rate_limited], [false, 403, false]);
    const batchEntry = batchMap.get('100000000001');
    assert.deepEqual([batchEntry?.status, batchEntry?.rate_limited, batchEntry?.is_missing], [403, false, false]);
    assert.deepEqual([globalPidgetsCircuitBreaker.getState().state, globalPidgetsCircuitBreaker.getState().consecutiveFailures], ['CLOSED', 0]);
  });

  // Preservation: widgets 429/503/timeout trip pidgets breaker & AIMD; www/api 403 still trip main breakers & AIMD
  await withStubbedFetch(async (url) => {
    const u = String(url);
    if (u.includes('widgets.pinterest.com')) return new Response('Too Many Requests', { status: 429 });
    return new Response('Forbidden', { status: 403 });
  }, async () => {
    const [initWww, initApi] = [
      globalPinterestAimdController.getLimit('www'),
      globalPinterestAimdController.getLimit('api')
    ];
    const tripsNeeded = Math.max(
      globalPidgetsCircuitBreaker.failureThreshold,
      globalPinterestCircuitBreaker.failureThreshold,
      globalPinterestApiCircuitBreaker.failureThreshold
    );
    for (let i = 0; i < tripsNeeded; i++) {
      if (!globalPidgetsCircuitBreaker.isOpen()) {
        await pinterestFetch('https://widgets.pinterest.com/v3/pidgets/users/chef/pins/', { zone: 'ZERO_COOKIE', circuitBreaker: globalPidgetsCircuitBreaker });
      }
      if (!globalPinterestCircuitBreaker.isOpen()) {
        await pinterestFetch('https://www.pinterest.com/resource/UserResource/get/', { zone: 'ZERO_COOKIE', circuitBreaker: globalPinterestCircuitBreaker });
      }
      if (!globalPinterestApiCircuitBreaker.isOpen()) {
        await pinterestFetch('https://api.pinterest.com/v3/pins/123/', { zone: 'ZERO_COOKIE', circuitBreaker: globalPinterestApiCircuitBreaker });
      }
    }
    assert.equal(globalPidgetsCircuitBreaker.getState().state, 'OPEN', 'widgets 429 must trip pidgets breaker');
    assert.equal(globalPinterestCircuitBreaker.getState().state, 'OPEN', 'www 403 must trip www breaker');
    assert.equal(globalPinterestApiCircuitBreaker.getState().state, 'OPEN', 'api 403 must trip api breaker');
    const wSnap = globalPinterestAimdController.getSnapshot()['widgets.pinterest.com'];
    assert.deepEqual([wSnap.limit, wSnap.pacingDegraded, wSnap.totalThrottles >= 1], [1, true, true]);
    assert.ok(globalPinterestAimdController.getLimit('www') < initWww);
    assert.ok(globalPinterestAimdController.getLimit('api') < initApi);
  });

  await withStubbedFetch(async () => {
    throw Object.assign(new Error('Request timed out'), { name: 'TimeoutError' });
  }, async () => {
    const cb = globalPidgetsCircuitBreaker;
    cb.reset();
    for (let i = 0; i < cb.failureThreshold; i++) {
      await assert.rejects(() => pinterestFetch('https://widgets.pinterest.com/v3/pidgets/users/chef/pins/', { zone: 'ZERO_COOKIE', circuitBreaker: cb }));
    }
    assert.equal(cb.getState().state, 'OPEN', 'widgets network timeout must still trip pidgets breaker');
    cb.reset();
  });
}

export async function runLayer2RoutesAndDirectCrawl403Tests() {
  const env = {};
  const routeSql = createMockSql((q) => {
    if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
    if (/FROM competitor_profiles cp/i.test(q) && /folder_competitor_items/i.test(q)) {
      return [{ id: 77, username: 'chef_preview', display_name: 'Chef Preview', website_url: 'https://chefpreview.com', metadata: { domain_verified: true }, has_full_sweep: true, owned: true }];
    }
    if (/WITH target AS/i.test(q) && /creator_workspaces AS/i.test(q)) {
      return [{ id: 77, username: 'chef_preview', owned: true, other_workspace_count: 0, has_full_sweep: true, watchlist_mode: 'full_sweep' }];
    }
    if (/FROM competitor_boards cb/i.test(q)) {
      return [{ id: 9, board_id: 'b_locked', competitor_id: 77, name: 'Locked Recipes', url: '/chef_preview/locked-recipes/', pin_count: 25, follower_count: 100, metadata: {} }];
    }
    if (/FROM competitor_profiles/i.test(q)) {
      return [{ id: 77, username: 'chef_preview', display_name: 'Chef Preview', website_url: 'https://chefpreview.com', metadata: { domain_verified: true } }];
    }
    return [];
  });

  // 2a. Creator 50-pin preview & board preview: Pidgets 403 returns 502 and leaves 'pidgets' breaker CLOSED
  await withStubbedFetch(async (url) => (
    String(url).includes('widgets.pinterest.com')
      ? new Response('Forbidden', { status: 403 })
      : new Response('<rss><channel></channel></rss>', { status: 200 })
  ), async () => {
    const app = await createPooledTestApp({ sql: routeSql, env });
    try {
      const r1 = await app.inject({ method: 'GET', url: '/api/creators/chef_preview/latest-pins', headers: WS_HEADERS(1) });
      const r2 = await app.inject({ method: 'GET', url: '/api/creators/chef_preview/boards/b_locked/latest-pins', headers: WS_HEADERS(1) });
      assert.deepEqual([r1.statusCode, r2.statusCode], [502, 502], 'isolated Pidgets 403 must return 502, not 429');
      assert.equal(await isBreakerOpen(env, 'pidgets'), false);
    } finally { await app.close(); }
  }, env);

  // 2b. Preservation: www RSS 403 trips 'www'; board Pidgets 429 returns 429 & trips 'pidgets'
  await withStubbedFetch(async (url) => (
    String(url).includes('.rss')
      ? new Response('Forbidden', { status: 403 })
      : new Response(JSON.stringify({ status: 'success', data: { user: { username: 'chef_preview' }, pins: [] } }), { status: 200 })
  ), async () => {
    const app = await createPooledTestApp({ sql: routeSql, env });
    try {
      const res = await app.inject({ method: 'GET', url: '/api/creators/chef_preview/latest-pins', headers: WS_HEADERS(1) });
      assert.equal(res.statusCode, 200);
      assert.equal(await isBreakerOpen(env, 'www'), true, 'www RSS 403 must trip www breaker');
      assert.equal(await isBreakerOpen(env, 'pidgets'), false);
    } finally { await app.close(); }
  }, env);

  await withStubbedFetch(async (url) => (
    String(url).includes('widgets.pinterest.com')
      ? new Response('Too Many Requests', { status: 429 })
      : new Response('<rss><channel></channel></rss>', { status: 200 })
  ), async () => {
    const app = await createPooledTestApp({ sql: routeSql, env });
    try {
      const r429 = await app.inject({ method: 'GET', url: '/api/creators/chef_preview/boards/b_locked/latest-pins', headers: WS_HEADERS(1) });
      assert.equal(r429.statusCode, 429);
      assert.equal(await isBreakerOpen(env, 'pidgets'), true);
    } finally { await app.close(); }
  }, env);

  // 2c. Direct board crawl route (POST /api/creators/dispatch-crawl): isolated Pidgets 403 on board 1 skips cleanly and continues board 2
  const directSql = createMockSql((q) => {
    if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
    if (/WITH target AS/i.test(q) && /creator_workspaces AS/i.test(q)) {
      return [{ id: 77, username: 'chef_preview', owned: true, other_workspace_count: 0, has_full_sweep: true, watchlist_mode: 'full_sweep' }];
    }
    if (/FROM competitor_boards/i.test(q) && /ORDER BY/i.test(q)) {
      return [
        { board_id: 'b_priv_1', name: 'Private Board', url: '/chef_preview/private-board/', pin_count: 10, follower_count: 5, metadata: {} },
        { board_id: 'b_pub_2', name: 'Public Board', url: '/chef_preview/public-board/', pin_count: 10, follower_count: 5, metadata: {} }
      ];
    }
    if (/FROM competitor_profiles/i.test(q)) return [{ id: 77, username: 'chef_preview' }];
    return [];
  });
  await withStubbedFetch(async (url) => {
    const u = String(url);
    if (u.includes('/private-board/')) return new Response('Forbidden', { status: 403 });
    if (u.includes('/public-board/')) {
      return new Response(JSON.stringify({
        status: 'success',
        data: {
          board: { id: 'b_pub_2', name: 'Public Board', url: '/chef_preview/public-board/' },
          pins: [{ id: '10000000000999', title: 'Sourdough', domain: 'chefpreview.com', link: 'https://chefpreview.com/loaf', repin_count: 15, pinner: { username: 'chef_preview' } }]
        }
      }), { status: 200 });
    }
    if (u.includes('/pins/info/')) {
      return new Response(JSON.stringify({ status: 'success', data: [{ id: '10000000000999', aggregated_pin_data: { aggregated_stats: { saves: 220 } }, repin_count: 15 }] }), { status: 200 });
    }
    if (u.includes('BoardFeedResource')) return new Response(JSON.stringify({ resource_response: { data: [], bookmark: '-end-' } }), { status: 200 });
    return new Response('<rss><channel></channel></rss>', { status: 200 });
  }, async () => {
    const app = await createPooledTestApp({ sql: directSql, env });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/creators/dispatch-crawl',
        headers: WS_HEADERS(1),
        payload: { execution_mode: 'direct', username: 'chef_preview', target_boards: ['private-board', 'public-board'], max_pages: 1 }
      });
      assert.equal(res.statusCode, 200);
      const payload = res.json();
      assert.equal(payload.rate_limited, false);
      assert.equal(payload.boards_crawled, 2);
      assert.ok(payload.total_pins_ingested >= 1);
      assert.equal(await isBreakerOpen(env, 'pidgets'), false);
    } finally { await app.close(); }
  }, env);
}

export async function runLayer3BoardHarvester403Tests() {
  const env = {};
  await resetAllTransportState(env);
  const stageSql = createMockSql(() => []);
  const noopUpsert = async (_sql, _id, pins) => ({ inserted: pins.length });
  const baseStageOpts = (over = {}) => ({
    numericId: 77, cleanUsername: 'chef_stage', board: { board_id: 'b_1', name: 'Board', section_count: 0 },
    boardId: 'b_1', resolvedBoardId: 'b_1', boardName: 'Board', boardSlug: 'board', env,
    fetchBoardPinsPidgetsFn: async () => ({ ok: true, status: 200, pins: [] }),
    fetchBoardRssPubDatesFn: async () => ({ ok: true, status: 200, pubDatesByPinId: new Map() }),
    fetchBoardSectionsFn: async () => ({ ok: true, status: 200, sections: [] }),
    fetchSectionPinsPidgetsFn: async () => ({ ok: true, status: 200, pins: [] }),
    fetchPinsBatchFromPidgetsFn: async () => new Map(),
    upsertCompetitorPinsFn: noopUpsert,
    ...over
  });

  // 3a. Board Pidgets 403 -> localized skip, breaker CLOSED
  const s1Board403 = await syncBoardPidgetsAndSectionsStage(stageSql, baseStageOpts({
    fetchBoardPinsPidgetsFn: async () => ({ ok: false, status: 403, rate_limited: false, error: 'HTTP 403', pins: [] })
  }));
  assert.deepEqual([s1Board403.earlyReturn, s1Board403.rateLimited, s1Board403.pidgetsForbiddenSkipped], [null, false, true]);
  assert.equal(await isBreakerOpen(env, 'pidgets'), false);

  // 3b. Section Pidgets 403 -> localized skip, sibling section still harvested, breaker CLOSED
  const s1Sec403 = await syncBoardPidgetsAndSectionsStage(stageSql, baseStageOpts({
    board: { board_id: 'b_2', name: 'Multi', section_count: 2 }, boardId: 'b_2', resolvedBoardId: 'b_2',
    fetchBoardSectionsFn: async () => ({ ok: true, status: 200, sections: [{ id: 'sec_403' }, { id: 'sec_ok' }] }),
    fetchSectionPinsPidgetsFn: async (id) => (
      id === 'sec_403'
        ? { ok: false, status: 403, rate_limited: false, error: 'HTTP 403', pins: [] }
        : { ok: true, status: 200, pins: [{ pin_id: '200000000001', title: 'Tart', save_count: 150, repin_count: 20 }] }
    )
  }));
  assert.deepEqual([s1Sec403.rateLimited, s1Sec403.sectionsSkippedForbidden, s1Sec403.totalFetched], [false, 1, 1]);
  assert.equal(await isBreakerOpen(env, 'pidgets'), false);

  // 3c. Preservation: board/section Pidgets 429 trips 'pidgets'; www RSS & BoardSectionsResource 403 trip 'www'
  const s1Board429 = await syncBoardPidgetsAndSectionsStage(stageSql, baseStageOpts({
    fetchBoardPinsPidgetsFn: async () => ({ ok: false, status: 429, rate_limited: true, error: 'HTTP 429', pins: [] })
  }));
  assert.deepEqual([s1Board429.earlyReturn?.rate_limited, s1Board429.earlyReturn?.rate_limited_host], [true, 'pidgets']);
  assert.equal(await isBreakerOpen(env, 'pidgets'), true);
  await resetAllTransportState(env);

  const s1Sec429 = await syncBoardPidgetsAndSectionsStage(stageSql, baseStageOpts({
    board: { board_id: 'b_2', name: 'Multi', section_count: 1 }, boardId: 'b_2', resolvedBoardId: 'b_2',
    fetchBoardSectionsFn: async () => ({ ok: true, status: 200, sections: [{ id: 'sec_429' }] }),
    fetchSectionPinsPidgetsFn: async () => ({ ok: false, status: 429, rate_limited: true, error: 'HTTP 429', pins: [] })
  }));
  assert.deepEqual([s1Sec429.rateLimited, s1Sec429.rateLimitedHost], [true, 'pidgets']);
  assert.equal(await isBreakerOpen(env, 'pidgets'), true);
  await resetAllTransportState(env);

  const s1Rss403 = await syncBoardPidgetsAndSectionsStage(stageSql, baseStageOpts({
    fetchBoardRssPubDatesFn: async () => ({ ok: false, status: 403, error: 'HTTP 403', pubDatesByPinId: new Map() })
  }));
  assert.equal(s1Rss403.rssDegraded, true);
  assert.equal(await isBreakerOpen(env, 'www'), true);
  assert.equal(await isBreakerOpen(env, 'pidgets'), false);
  await resetAllTransportState(env);

  // 3d. syncCompetitorBoardPins & syncAllCompetitorBoardPins localized skip + BoardFeedResource www 403 preservation
  const syncSql = createMockSql((q) => {
    if (/FROM competitor_profiles/i.test(q)) return [{ id: 77, username: 'chef_stage' }];
    if (/FROM competitor_boards/i.test(q)) {
      return [
        { board_id: 'b_priv', name: 'Locked', url: '/chef_stage/locked/', pin_count: 40, section_count: 0, metadata: {} },
        { board_id: 'b_open', name: 'Open', url: '/chef_stage/open/', pin_count: 40, section_count: 0, metadata: {} }
      ];
    }
    return [];
  });
  const singleRes = await syncCompetitorBoardPins(syncSql, 77, 'chef_stage', { board_id: 'b_priv', name: 'Locked', url: '/chef_stage/locked/', pin_count: 40 }, {
    env, usePidgets: true, useBoardFeed: false,
    fetchBoardPinsPidgetsFn: async () => ({ ok: false, status: 403, rate_limited: false, error: 'HTTP 403', pins: [] }),
    fetchBoardRssPubDatesFn: async () => ({ ok: true, status: 200, pubDatesByPinId: new Map() }),
    fetchBoardSectionsFn: async () => ({ ok: true, sections: [] }), fetchSectionPinsPidgetsFn: async () => ({ ok: true, pins: [] }), fetchPinsBatchFromPidgetsFn: async () => new Map()
  });
  assert.deepEqual([singleRes.ok, singleRes.rate_limited, singleRes.pidgets_skipped_403, singleRes.board_stats], [true, false, true, null]);

  const fanoutRes = await syncAllCompetitorBoardPins(syncSql, 77, 'chef_stage', {
    env, syncBoardsFirst: false, usePidgets: true, useBoardFeed: false,
    fetchBoardPinsPidgetsFn: async (_u, slug) => (
      slug === 'locked' ? { ok: false, status: 403, rate_limited: false, error: 'HTTP 403', pins: [] }
        : { ok: true, status: 200, pins: [{ pin_id: '200000000002', title: 'Open Pin', save_count: 300, repin_count: 40 }] }
    ),
    fetchBoardRssPubDatesFn: async () => ({ ok: true, status: 200, pubDatesByPinId: new Map() }),
    fetchBoardSectionsFn: async () => ({ ok: true, sections: [] }), fetchSectionPinsPidgetsFn: async () => ({ ok: true, pins: [] }), fetchPinsBatchFromPidgetsFn: async () => new Map()
  });
  assert.deepEqual([fanoutRes.ok, fanoutRes.boards_crawled, fanoutRes.total_pins_ingested, fanoutRes.stopped_reason], [true, 2, 1, null]);
  assert.equal(await isBreakerOpen(env, 'pidgets'), false);

  const feed403 = await syncCompetitorBoardPins(syncSql, 77, 'chef_stage', { board_id: 'b_open', name: 'Open', url: '/chef_stage/open/', pin_count: 40 }, {
    env, usePidgets: false, useBoardFeed: true, maxPages: 1,
    fetchBoardFeedFn: async () => ({ ok: false, status: 403, error: 'HTTP 403' })
  });
  assert.deepEqual([feed403.rate_limited, feed403.rate_limited_host], [true, 'www']);
  assert.equal(await isBreakerOpen(env, 'www'), true);
  await resetAllTransportState(env);

  // 3e. Exception catch path in syncAllCompetitorBoardPins: widgets.pinterest.com 403 stays CLOSED; 429 without '429' in message trips 'pidgets'
  const catchOpts = (fetchBoardFeedFn) => ({
    env, syncBoardsFirst: false, usePidgets: false, useBoardFeed: true, maxPagesPerBoard: 1, concurrency: 1, fetchBoardFeedFn
  });
  await syncAllCompetitorBoardPins(syncSql, 77, 'chef_stage', catchOpts(async () => {
    throw Object.assign(new Error('HTTP 403'), { status: 403, host: 'widgets.pinterest.com' });
  }));
  assert.equal(await isBreakerOpen(env, 'pidgets'), false, 'widgets.pinterest.com 403 exception must not trip pidgets breaker');
  await syncAllCompetitorBoardPins(syncSql, 77, 'chef_stage', catchOpts(async () => {
    throw Object.assign(new Error('Too Many Requests'), { status: 429, host: 'widgets.pinterest.com', rate_limited: true });
  }));
  assert.equal(await isBreakerOpen(env, 'pidgets'), true, 'widgets.pinterest.com 429 exception without literal 429 in message must trip pidgets breaker');
  await resetAllTransportState(env);
}

export async function runVerifiedDomainsPreDedupTests() {
  const vdSql = createMockSql((q) => {
    if (/cache_kind = 'ws_domain_owners'/i.test(q)) return [{ payload: { by_creator: { multi_chef: ['cachedchef.com', 'amazon.com'] } } }];
    if (/WITH board_pin_ids AS MATERIALIZED/i.test(q)) return [{ claimed_domain: 'pinclaimedchef.com' }, { claimed_domain: 'etsy.com' }];
    return [];
  });
  const resolved = await resolveCreatorVerifiedDomainsFromDb(vdSql, {
    compId: 42, username: '@Multi_Chef', websiteUrl: 'https://www.PrimaryChef.com/blog',
    metadata: { domain_verified: true, claimed_domains: ['metachef.com', 'linktr.ee'] }, wid: 2, effectiveFullSweep: true
  });
  assert.deepEqual(resolved.verifiedDomains, ['primarychef.com', 'cachedchef.com', 'pinclaimedchef.com']);
  assert.deepEqual(resolved.brandPreviewAliases, ['preview_primarychef_com', 'preview_cachedchef_com', 'preview_pinclaimedchef_com']);

  const vdCall = vdSql.calls.find((c) => /WITH board_pin_ids AS MATERIALIZED/i.test(c.sql));
  assert.ok(vdCall && /creator_pins AS MATERIALIZED/i.test(vdCall.sql) && /board_only_pin_ids AS MATERIALIZED/i.test(vdCall.sql) && /extra_creator_domains AS/i.test(vdCall.sql));
  assert.deepEqual([vdCall.values[0], vdCall.values[1]], [true, 42]);
  assert.ok(vdCall.values.some((v) => Array.isArray(v) && v.includes('primarychef.com') && !v.includes('metachef.com')));

  const metricsVdSql = createMockSql(() => []);
  await resolveCreatorVerifiedDomainsFromDb(metricsVdSql, { compId: 42, username: 'multi_chef', websiteUrl: '', metadata: {}, wid: 2, effectiveFullSweep: false });
  assert.equal(metricsVdSql.calls.find((c) => /WITH board_pin_ids AS MATERIALIZED/i.test(c.sql))?.values[0], false);

  const detailDomSql = createMockSql(() => [{}]);
  await queryCreatorDetailMetricsAndDomains(detailDomSql, {
    compId: 42, normUser: 'multi_chef', initialPrimaryDomain: 'primarychef.com', verifiedDomains: ['primarychef.com'], wid: 2, effectiveFullSweep: false
  });
  const domCall = detailDomSql.calls[0];
  assert.match(domCall.sql, /WITH base_direct_pins AS MATERIALIZED[\s\S]*WITH cbp_ids AS MATERIALIZED[\s\S]*creator_own_pins AS MATERIALIZED[\s\S]*cbp_only_ids AS MATERIALIZED/i);
  assert.equal(domCall.values[0], false);

  const detSql = createMockSql((q) => {
    if (q.includes('FROM target cp')) {
      return [{ id: 42, username: 'multi_chef', website_url: 'https://www.PrimaryChef.com/', metadata: { domain_verified: true }, _ws_has_full_sweep: true, _ws_is_watchlisted: true, _ws_watchlist_mode: 'full_sweep' }];
    }
    if (/WITH base_direct_pins AS MATERIALIZED/i.test(q)) {
      return [{
        total_catalog_pins: 10,
        domains_json: [
          { domain: 'www.PrimaryChef.com', pin_count: 6, total_saves: 500 },
          { domain: 'primarychef.com', pin_count: 2, total_saves: 100 },
          { domain: 'youtube.com', pin_count: 2, total_saves: 80 },
          { domain: 'pinterest.com', pin_count: 1, total_saves: 10 }
        ]
      }];
    }
    if (/WITH candidates AS/i.test(q)) return [{ domain: 'primarychef.com' }];
    return [];
  });
  const detail = await getCompetitorDetail(detSql, 42, { workspaceId: 2 });
  assert.equal(detail.has_domain_dossier, true);
  const dossierCall = detSql.calls.find((c) => /WITH candidates AS/i.test(c.sql));
  assert.deepEqual(dossierCall?.values.find((v) => Array.isArray(v)), ['primarychef.com', 'youtube.com']);
}
