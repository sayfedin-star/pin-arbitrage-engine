/**
 * tests/25-stage1-creators-schemas-breakers.test.mjs
 *
 * Stage 1 Behavioral Regression Suite (`< 260 LOC`):
 * - P0-1.2a + Class-Wide PG16 BIGSERIAL/BIGINT/NUMERIC Fastify schema coercion across ALL 8 schema routes
 * - P2-1.2a PIN_DOSSIER_200_SCHEMA object breadcrumb union preservation (zero "[object Object]")
 * - P1-1.2a + P1-1.2b + Class-Wide host circuit-breaker isolation ('api', 'pidgets', 'www', 'trends')
 * - P1-1.1a GET /api/boards/:boardId/sections zero-oracle scoping & group-board safety
 * - P1-1.1e deleteCompetitorSnapshot transactional runInTx + FOR UPDATE lock
 * - P1-1.1f Workspace-scoped dead (0,0)/(1,1) multi-strike & full_sweep/catalog safety
 * - P2-1.1a seed sort, P2-1.1c pre-flight 503 zero-mutation, P2-1.2b OFFSET >= total, P2-1.2d alias parity
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';

import {
  createMockSql,
  withMockedGlobalFetch
} from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';
import {
  STAGE1_WS_HEADERS,
  STAGE1_WORKSPACES,
  createPg16AllSchemaRoutesSql
} from './helpers/creators-stage1-pg16-fixtures.mjs';
import {
  runBoardSectionsZeroOracleTest,
  runSnapshotTxLockTest,
  runWorkspaceMultiStrikeDeadSyncTest,
  runSeedSortAndPreFlight503Tests,
  runPaginationTotalAndAliasParityTests
} from './helpers/creators-stage1-lock-tests.mjs';
import { invalidateGlobalPulseCache } from '../src/lib/cache-registry.mjs';
import {
  checkPinterestCircuitBreaker,
  tripPinterestCircuitBreaker,
  invalidateEdgeCache
} from '../src/http/security-and-response.mjs';
import { resetPinterestCircuitBreakerForTest } from '../src/http/circuit-breaker-guard.mjs';
import { PIN_DOSSIER_200_SCHEMA } from '../src/routes/schemas/pin-dossier-schema.mjs';
import { syncCompetitorBoardPins } from '../src/modules/creators/boards-pins-sync.mjs';

describe('25. Stage 1 — P0-1.2a PG16 Schema Coercion (All 8 Routes) & P2-1.2a Breadcrumbs', () => {
  it('serializes realistic PG16 stringified BIGSERIAL/BIGINT/NUMERIC rows across all 8 schema-backed Fastify routes without 500', async () => {
    await invalidateEdgeCache();
    await invalidateGlobalPulseCache();
    const sql = createPg16AllSchemaRoutesSql();
    const app = await createPooledTestApp({ sql });
    try {
      const detailRes = await app.inject({ method: 'GET', url: '/api/creators/detail?id=7', headers: STAGE1_WS_HEADERS(1) });
      assert.equal(detailRes.statusCode, 200, `GET /api/creators/detail failed: ${detailRes.body}`);
      const detail = detailRes.json();
      assert.equal(detail.success, true);
      assert.equal(detail.profile.id, 7);
      assert.equal(detail.snapshots[0].id, 101);
      assert.equal(detail.snapshots[1].id, 102);
      assert.equal(detail.snapshots[0].competitor_id, 7);
      assert.equal(detail.boards[0].id, 501);

      const pinRes = await app.inject({ method: 'GET', url: '/api/pins/900000000777', headers: STAGE1_WS_HEADERS(1) });
      assert.equal(pinRes.statusCode, 200, `GET /api/pins/:pin_id failed: ${pinRes.body}`);
      assert.equal(pinRes.body.includes('[object Object]'), false, 'category_breadcrumbs must never coerce objects to [object Object]');
      const pinJson = pinRes.json();
      assert.equal(pinJson.watchlist.item_id, 888);
      assert.equal(pinJson.creative.save_count, 4200);
      assert.equal(pinJson.creative.url_global_saves, 12500);

      const domainsRes = await app.inject({ method: 'GET', url: '/api/domains', headers: STAGE1_WS_HEADERS(1) });
      assert.equal(domainsRes.statusCode, 200, `GET /api/domains failed: ${domainsRes.body}`);
      assert.equal(domainsRes.json().domains[0].total_saves, 54000);
      assert.equal(domainsRes.json().domains[0].pins_per_url, 2.51);

      const pulseRes = await app.inject({ method: 'GET', url: '/api/pulse/24h?force_refresh=true', headers: STAGE1_WS_HEADERS(1) });
      assert.equal(pulseRes.statusCode, 200, `GET /api/pulse/24h failed: ${pulseRes.body}`);
      assert.equal(pulseRes.json().kpis.total_active_serp_pins, 120);

      const wlRes = await app.inject({ method: 'GET', url: '/api/watchlist', headers: STAGE1_WS_HEADERS(1) });
      assert.equal(wlRes.statusCode, 200, `GET /api/watchlist failed: ${wlRes.body}`);
      assert.equal(wlRes.json().items[0].id, 9001);
      assert.equal(wlRes.json().items[0].creator_delta_reach_24h, 12000);

      const wsRes = await app.inject({ method: 'GET', url: '/api/workspaces', headers: STAGE1_WS_HEADERS(1) });
      assert.equal(wsRes.statusCode, 200, `GET /api/workspaces failed: ${wsRes.body}`);
      assert.equal(wsRes.json().workspaces[0].campaign_count, 3);

      const setRes = await app.inject({ method: 'GET', url: '/api/workspaces/settings', headers: STAGE1_WS_HEADERS(1) });
      assert.equal(setRes.statusCode, 200, `GET /api/workspaces/settings failed: ${setRes.body}`);
      assert.equal(setRes.json().settings.default_serp_top_n, 25);

      const healthRes = await app.inject({ method: 'GET', url: '/api/health', headers: STAGE1_WS_HEADERS(1) });
      assert.equal(healthRes.statusCode, 200, `GET /api/health failed: ${healthRes.body}`);
      assert.equal(healthRes.json().success, true);
    } finally {
      await app.close();
    }
  });

  it('P2-1.2a: PIN_DOSSIER_200_SCHEMA preserves both string and { name, url } object breadcrumbs without "[object Object]"', async () => {
    const app = Fastify();
    app.get('/probe-dossier', { schema: { response: { 200: PIN_DOSSIER_200_SCHEMA } } }, async () => ({
      success: true,
      pin_id: '900000000777',
      seo: {
        is_indexed_google: true,
        noindex_reason: null,
        canonical_url: null,
        seo_title: null,
        seo_description: null,
        category_breadcrumbs: ['Food', { name: 'Dinner', url: 'https://www.pinterest.com/ideas/dinner/1/' }],
        related_interests: [],
        visual_objects: []
      }
    }));
    try {
      const res = await app.inject({ method: 'GET', url: '/probe-dossier' });
      assert.equal(res.statusCode, 200);
      assert.equal(res.body.includes('[object Object]'), false);
      assert.deepEqual(res.json().seo.category_breadcrumbs, [
        'Food',
        { name: 'Dinner', url: 'https://www.pinterest.com/ideas/dinner/1/' }
      ]);
    } finally {
      await app.close();
    }
  });
});

describe('25. Stage 1 — P1-1.2a/b Circuit-Breaker Host Isolation (api / pidgets / www)', () => {
  it('P1-1.2a: isolates api.pinterest.com routes strictly on the "api" breaker (zero cross-contamination from pidgets/www)', async () => {
    resetPinterestCircuitBreakerForTest();
    const sql = createMockSql((q) => (/FROM workspaces w/i.test(q) ? STAGE1_WORKSPACES : []));
    const app = await createPooledTestApp({ sql });
    let outbound = 0;
    try {
      await withMockedGlobalFetch(async (url) => {
        outbound++;
        if (String(url || '').includes('urls/count.json')) {
          return new Response('receiveCount({"count": 77})', { status: 200, headers: { 'content-type': 'application/javascript' } });
        }
        return new Response(null, { status: 302, headers: { location: 'https://www.pinterest.com/pin/123456789012/' } });
      }, async () => {
        await tripPinterestCircuitBreaker({}, 'pidgets_down', 120, 'pidgets');
        await tripPinterestCircuitBreaker({}, 'www_down', 120, 'www');

        const r1 = await app.inject({ method: 'GET', url: '/api/urls/global-saves?url=https://recipes.example.com/a', headers: STAGE1_WS_HEADERS(1) });
        assert.equal(r1.statusCode, 200);
        assert.equal(r1.json().count, 77);

        const r2 = await app.inject({
          method: 'POST', url: '/api/urls/batch-global-saves', headers: STAGE1_WS_HEADERS(1),
          payload: JSON.stringify({ urls: ['https://recipes.example.com/b'] })
        });
        assert.equal(r2.statusCode, 200);
        assert.equal(r2.json().counts['https://recipes.example.com/b'], 77);

        const r3 = await app.inject({ method: 'GET', url: '/api/pins/resolve-shortlink?url=https://pin.it/AbCdEf1', headers: STAGE1_WS_HEADERS(1) });
        assert.equal(r3.statusCode, 200);
        assert.equal(r3.json().pin_id, '123456789012');

        resetPinterestCircuitBreakerForTest();
        const outboundBeforeOpen = outbound;
        await tripPinterestCircuitBreaker({}, 'api_down', 120, 'api');

        const b1 = await app.inject({ method: 'GET', url: '/api/urls/global-saves?url=https://recipes.example.com/c', headers: STAGE1_WS_HEADERS(1) });
        const b2 = await app.inject({
          method: 'POST', url: '/api/urls/batch-global-saves', headers: STAGE1_WS_HEADERS(1),
          payload: JSON.stringify({ urls: ['https://recipes.example.com/d'] })
        });
        const b3 = await app.inject({ method: 'GET', url: '/api/pins/resolve-shortlink?url=https://pin.it/XyZ123', headers: STAGE1_WS_HEADERS(1) });

        for (const [label, res] of [['global-saves', b1], ['batch-global-saves', b2], ['resolve-shortlink', b3]]) {
          assert.equal(res.statusCode, 429, `${label} must return 429 when api CB is OPEN`);
          assert.equal(res.headers['x-circuit-breaker'], 'OPEN');
          assert.equal(res.json().host, 'api');
        }
        assert.equal(outbound, outboundBeforeOpen, 'Zero outbound calls allowed when api CB is OPEN');
      });
    } finally {
      resetPinterestCircuitBreakerForTest();
      await app.close();
    }
  });

  it('P1-1.2b: direct board crawl pidgets 429 trips ONLY "pidgets" breaker (never cross-trips "www")', async () => {
    resetPinterestCircuitBreakerForTest();
    const sql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return STAGE1_WORKSPACES;
      if (/WITH target AS/i.test(q) && /FROM competitor_profiles/i.test(q)) {
        return [{ id: 10, username: 'chef_rl', owned: true, other_workspace_count: 0, has_full_sweep: true, watchlist_mode: 'full_sweep' }];
      }
      if (/FROM competitor_profiles/i.test(q)) return [{ id: 10, username: 'chef_rl' }];
      if (/FROM competitor_boards/i.test(q)) {
        return [{ id: 1, board_id: '555666777', name: 'Dinner', url: '/chef_rl/dinner/', pin_count: 10, metadata: {} }];
      }
      return [];
    });
    const app = await createPooledTestApp({ sql });
    try {
      await withMockedGlobalFetch(async (url) => {
        if (String(url || '').includes('widgets.pinterest.com')) {
          return new Response('Too Many Requests', { status: 429 });
        }
        return new Response('<rss><channel></channel></rss>', { status: 200, headers: { 'content-type': 'application/xml' } });
      }, async () => {
        const res = await app.inject({
          method: 'POST', url: '/api/creators/dispatch-crawl', headers: STAGE1_WS_HEADERS(1),
          payload: JSON.stringify({ username: 'chef_rl', crawl_mode: 'single_board', target_boards: ['dinner'], execution_mode: 'direct' })
        });
        assert.equal(res.statusCode, 200);
        assert.equal(res.json().rate_limited, true);
        assert.equal((await checkPinterestCircuitBreaker({}, 'pidgets'))?.active, true, 'pidgets 429 must trip pidgets CB');
        assert.equal(await checkPinterestCircuitBreaker({}, 'www'), null, 'pidgets 429 must NEVER cross-trip www CB');
      });

      resetPinterestCircuitBreakerForTest();
      const secSyncRes = await syncCompetitorBoardPins(sql, 10, 'chef_rl', {
        board_id: '555666777', name: 'Dinner', url: '/chef_rl/dinner/', section_count: 1
      }, {
        useBoardFeed: false,
        fetchBoardPinsPidgetsFn: async () => ({ ok: true, pins: [] }),
        fetchBoardRssPubDatesFn: async () => ({ ok: true, pubDatesByPinId: new Map() }),
        fetchBoardSectionsFn: async () => ({ ok: true, sections: [{ id: 'sec_1', title: 'Pasta' }] }),
        fetchSectionPinsPidgetsFn: async () => ({ ok: false, status: 429, error: 'HTTP 429' })
      });
      assert.equal(secSyncRes.rate_limited, true);
      assert.equal(secSyncRes.rate_limited_host, 'pidgets');
      assert.equal((await checkPinterestCircuitBreaker({}, 'pidgets'))?.active, true);
      assert.equal(await checkPinterestCircuitBreaker({}, 'www'), null);
    } finally {
      resetPinterestCircuitBreakerForTest();
      await app.close();
    }
  });
});

describe('25. Stage 1 — P1-1.1a/e/f Isolation, Locks, Dead Sync & P2 Polish', () => {
  it('P1-1.1a: GET /api/boards/:boardId/sections zero-oracle scoping & group-board resolution', runBoardSectionsZeroOracleTest);
  it('P1-1.1e: deleteCompetitorSnapshot transactional runInTx + competitor_profiles FOR UPDATE lock', runSnapshotTxLockTest);
  it('P1-1.1f: workspace-scoped dead (0,0)/(1,1) multi-strike & full_sweep safety', runWorkspaceMultiStrikeDeadSyncTest);
  it('P2-1.1a & P2-1.1c: deterministic seed upsert sorting and pre-flight 503 zero-mutation', runSeedSortAndPreFlight503Tests);
  it('P2-1.2b & P2-1.2d: OFFSET >= total filtered total + pin_id tie-breaker & metrics_only alias parity', runPaginationTotalAndAliasParityTests);
});
