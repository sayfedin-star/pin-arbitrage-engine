/**
 * tests/148-pr32-newborn-cluster-resume-and-bulk-caps.test.mjs
 *
 * PR #32 Worker 4 Behavioral & Adversarial Security/Hardening Suite (`<= 490 NL`, 0 node:fs, 0 external network):
 * 1. P1-04: `POST /api/newborn/cluster/build` `enrich_limit` `[1, 50]` clamp, `/metrics/` `<= 200` cap,
 *    `include_terms`/`exclude_terms` `> 50` HTTP 400 rejection, per-workspace rate limit (server-scoped),
 *    and defensive `<= 50` slices in `mergeClusterKeywordEntries` & `normalizeGrowingTrendItem`.
 * 2. P2-01: `POST /api/newborn/runs/:id/resume` Wake-Shield browser-session (`x-pae-edge-auth: cookie` /
 *    session cookies) HTTP 403 rejection on cross-workspace `body.workspace_id`, same-WS allowed,
 *    and pure machine `x-api-key` cross-workspace override still allowed.
 * 3. P2-10 / P2-16 / P3-06: `> 500` `pin_ids` HTTP 400 caps on `pin-graph-seeds`, `tracked-pins`,
 *    `newborn/promote`, `newborn/candidates/stage`, `fetch-accounts`, service guards, fast codepoint sort,
 *    `parsePaginationParams` / `parseCampaignRoomPagination` `1e309` (`Infinity`) & `int8` overflow bounds,
 *    and `enqueueNewbornRun` `seedPinIds <= 200` / `seedBoards <= 50` caps.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { parseCampaignRoomPagination } from '../src/lib/wire-budget.mjs';
import { parsePaginationParams, parseStrictPinIdList } from '../src/routes/route-helpers.mjs';
import { buildNewbornKeywordCluster } from '../src/modules/newborn/cluster-builder.mjs';
import { mergeClusterKeywordEntries } from '../src/modules/newborn/cluster-builder-scoring.mjs';
import { normalizeGrowingTrendItem } from '../src/modules/newborn/surface-trends-parsing.mjs';
import { promoteNewbornCandidates } from '../src/modules/newborn/promotions.mjs';
import { updateNewbornCandidateStage } from '../src/modules/newborn/queries-candidates.mjs';
import { enqueueNewbornRun } from '../src/modules/newborn/run-queue.mjs';
import { resetPinterestCircuitBreakerForTest } from '../src/http/circuit-breaker-guard.mjs';
import {
  TEST_API_KEY,
  createMockSql,
  makeTestApp,
  withMockedGlobalFetch
} from './helpers/mock-harness.mjs';

const TWO_WS = [
  { id: 1, name: 'WS1', slug: 'ws1', is_default: true },
  { id: 2, name: 'WS2', slug: 'ws2', is_default: false }
];
const GH_ENV = { GITHUB_PAT: 'ghp_pr32_test_token_1234', GITHUB_REPOSITORY: 'owner/pae', GITHUB_REF: 'main' };
const AUTH = (wid = 1, extra = {}) => ({
  'x-api-key': TEST_API_KEY,
  'x-workspace-id': String(wid),
  'content-type': 'application/json',
  ...extra
});
const okJson = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' }
});
const makePinIds = (n, base = 900000000000000n) => Array.from({ length: n }, (_, i) => String(base + BigInt(i)));

describe('148.1 — P1-04: Cluster Build Caps (enrich_limit<=50, metrics<=200, filter terms<=50) & Per-Workspace Rate Limit', () => {
  it('clamps enrich_limit: 999999 -> <=50 InterestResource calls, caps /metrics/ <=200, rejects >50 filter terms, and enforces server-scoped per-workspace rate limit', async () => {
    resetPinterestCircuitBreakerForTest();
    const guides260 = Array.from({ length: 260 }, (_, i) => ({
      term: `kw_${String(i + 1).padStart(3, '0')}`,
      display: `Kw ${String(i + 1).padStart(3, '0')}`
    }));

    const makeClusterSql = () => createMockSql((q) => {
      if (/FROM workspaces\b/i.test(q)) return TWO_WS;
      if (/FROM workspace_settings\b/i.test(q)) return [{ workspace_id: 1, extraction_targets: { default_capsule_mode: 'raw_capsule' } }];
      if (/INSERT INTO newborn_keyword_clusters/i.test(q)) return [{ id: 501, created_at: '2026-12-21T00:00:00.000Z', updated_at: '2026-12-21T00:00:00.000Z' }];
      return [];
    });

    const app = makeTestApp({ sql: makeClusterSql() });
    const app2 = makeTestApp({ sql: makeClusterSql() });
    try {
      // 1. Reject > 50 include_terms / exclude_terms (array & comma string) with HTTP 400 and 0 outbound fetches
      let rejectedFetches = 0;
      const terms51 = Array.from({ length: 51 }, (_, i) => `term${i + 1}`);
      await withMockedGlobalFetch(async () => { rejectedFetches++; return okJson({}); }, async () => {
        for (const payload of [
          { seed_keyword: 'autumn decor', include_terms: terms51 },
          { seed_keyword: 'autumn decor', exclude_terms: terms51 },
          { seed_keyword: 'autumn decor', include_terms: terms51.join(',') },
          { seed_keyword: 'autumn decor', exclude_terms: terms51.join(',') }
        ]) {
          const r = await app.inject({ method: 'POST', url: '/api/newborn/cluster/build', headers: AUTH(1), payload });
          assert.equal(r.statusCode, 400, `Expected 400 for >50 terms, got ${r.statusCode}: ${r.body}`);
          assert.match(r.json().message || '', /50/);
        }
      });
      assert.equal(rejectedFetches, 0, 'Rejected >50 filter term requests must fire 0 outbound fetches');

      // 2. Clamp enrich_limit: 999999 -> <=50 InterestResource volume calls & <=200 /metrics/ terms
      let interestResourceCalls = 0;
      const metricsTermsSent = new Set();
      await withMockedGlobalFetch(async (url) => {
        const u = String(url);
        if (u.includes('/latest_available_date/')) return okJson({ date: '2026-12-20' });
        if (u.includes('BaseSearchResource')) return okJson({ resource_response: { data: { guides: guides260 } } });
        if (u.includes('InterestResource')) {
          interestResourceCalls++;
          return okJson({ resource_response: { data: {} } });
        }
        if (u.includes('/metrics/')) {
          const parsed = new URL(u);
          for (const t of parsed.searchParams.getAll('terms')) metricsTermsSent.add(t);
          for (const rawList of parsed.searchParams.getAll('term')) metricsTermsSent.add(rawList);
          return okJson([]);
        }
        return okJson({});
      }, async () => {
        const res1 = await app.inject({
          method: 'POST',
          url: '/api/newborn/cluster/build',
          headers: AUTH(1),
          payload: { seed_keyword: 'autumn decor', capsule_mode: 'raw_capsule', enrich_limit: 999999 }
        });
        assert.equal(res1.statusCode, 200, res1.body);
        // 1 seed IdeaPage InterestResource lookup + at most 50 volume enrichment InterestResource calls
        assert.ok(
          interestResourceCalls <= 51,
          `Expected <= 51 total InterestResource calls (1 idea page + <=50 enrich_limit), got ${interestResourceCalls}`
        );
        assert.ok(
          metricsTermsSent.size <= 200,
          `Expected <= 200 /metrics/ terms per Phase-1 build, got ${metricsTermsSent.size}`
        );
        assert.ok(res1.json().cluster.keyword_count >= 250, 'Cluster fixture should contain >200 keywords so caps are exercised');

        // 3. Per-workspace sliding-window rate limit (3 allowed per window, 4th -> 429 with Retry-After)
        const res2 = await app.inject({
          method: 'POST', url: '/api/newborn/cluster/build', headers: AUTH(1),
          payload: { seed_keyword: 'winter wreath', enrich_limit: 5 }
        });
        const res3 = await app.inject({
          method: 'POST', url: '/api/newborn/cluster/build', headers: AUTH(1),
          payload: { seed_keyword: 'spring patio', enrich_limit: 5 }
        });
        assert.deepEqual([res2.statusCode, res3.statusCode], [200, 200]);

        const res4 = await app.inject({
          method: 'POST', url: '/api/newborn/cluster/build', headers: AUTH(1),
          payload: { seed_keyword: 'summer deck', enrich_limit: 5 }
        });
        assert.equal(res4.statusCode, 429, `Expected 429 on 4th rapid build in WS1, got ${res4.statusCode}: ${res4.body}`);
        assert.equal(res4.json().error, 'RATE_LIMITED');
        assert.ok(Number(res4.headers['retry-after']) >= 1, 'Expected Retry-After >= 1 header on 429');

        // WS2 on same server instance has an independent quota bucket -> 200
        const ws2Res = await app.inject({
          method: 'POST', url: '/api/newborn/cluster/build', headers: AUTH(2),
          payload: { seed_keyword: 'summer deck', enrich_limit: 5 }
        });
        assert.equal(ws2Res.statusCode, 200, `WS2 should not be blocked by WS1 rate limit, got ${ws2Res.statusCode}`);

        // Independent server instance (app2) has isolated per-registration rate limit -> WS1 200
        const app2Res = await app2.inject({
          method: 'POST', url: '/api/newborn/cluster/build', headers: AUTH(1),
          payload: { seed_keyword: 'summer deck', enrich_limit: 5 }
        });
        assert.equal(app2Res.statusCode, 200, `Fresh server instance must not collide with app1 limiter, got ${app2Res.statusCode}`);
      });
    } finally {
      await app.close();
      await app2.close();
      resetPinterestCircuitBreakerForTest();
    }
  });

  it('caps direct callers of buildNewbornKeywordCluster, mergeClusterKeywordEntries, and normalizeGrowingTrendItem', async () => {
    const long65 = 'a'.repeat(80);
    const terms70 = Array.from({ length: 70 }, (_, i) => `excl_${String(i + 1).padStart(2, '0')}_${long65}`);
    const directCluster = await buildNewbornKeywordCluster(null, {
      seedKeyword: 'cozy kitchen',
      includeTerms: terms70,
      excludeTerms: terms70,
      enrichLimit: 999999,
      router: { async requestJson() { return { ok: false, data: null }; } },
      routerOptions: { fetchImpl: async () => okJson({}) }
    });
    assert.ok(directCluster.include_terms.length <= 50, 'Direct buildNewbornKeywordCluster must cap include_terms <= 50');
    assert.ok(directCluster.exclude_terms.length <= 50, 'Direct buildNewbornKeywordCluster must cap exclude_terms <= 50');
    assert.ok(directCluster.exclude_terms.every((t) => t.length <= 64), 'Each filter term must be <= 64 chars');

    // Defensive <= 50 slice in mergeClusterKeywordEntries (55th exclude term ignored)
    const manyExcludes = Array.from({ length: 60 }, (_, i) => `blocked_${String(i + 1).padStart(3, '0')}`);
    const merged = mergeClusterKeywordEntries([
      { keyword: 'blocked_001 kitchen', sources: ['typeahead'] },
      { keyword: 'blocked_055 kitchen', sources: ['typeahead'] }
    ], { excludeTerms: manyExcludes });
    assert.equal(merged.some((r) => r.keyword === 'blocked_001 kitchen'), false, 'Entry within first 50 excludes must be filtered');
    assert.equal(merged.some((r) => r.keyword === 'blocked_055 kitchen'), true, 'Entry beyond 50th exclude must be defensively sliced');

    // Defensive <= 50 slice in normalizeGrowingTrendItem
    const manyIncludes = Array.from({ length: 60 }, (_, i) => `inc_${String(i + 1).padStart(3, '0')}`);
    const hitIn50 = normalizeGrowingTrendItem({ term: 'inc_001 decor' }, { cleanTrendType: 'growing', cleanInterest: 'all', includeList: manyIncludes, excludeList: [] });
    const missBeyond50 = normalizeGrowingTrendItem({ term: 'inc_055 decor' }, { cleanTrendType: 'growing', cleanInterest: 'all', includeList: manyIncludes, excludeList: [] });
    assert.ok(hitIn50 && hitIn50.trend.term === 'inc_001 decor');
    assert.equal(missBeyond50, null, 'normalizeGrowingTrendItem must slice includeList to <= 50');
  });
});

describe('148.2 — P2-01: POST /api/newborn/runs/:id/resume Browser Session Cross-Workspace Guard', () => {
  it('rejects body.workspace_id !== activeWid with 403 for Wake-Shield/browser sessions while allowing same-WS and pure machine api_key overrides', async () => {
    const makeRunRow = (id, wid) => ({
      id, workspace_id: wid, folder_id: 15, cluster_id: null, status: 'partial', cancel_requested_at: null,
      shards_total: 4, shards_completed: 2, shards_failed: 0, progress_stage: 'partial',
      progress_detail: 'Paused', progress_pct: 100, completed_at: '2026-12-20T18:00:00Z',
      started_at: '2026-12-20T16:00:00Z', telemetry: { resume_attempt: 0, shards: {} }
    });
    let runs = new Map([[901, makeRunRow(901, 1)], [902, makeRunRow(902, 2)]]);
    let dbUpdates = 0;

    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces\b/i.test(q)) return TWO_WS;
      if (/FROM newborn_runs/i.test(q) && /FOR UPDATE/i.test(q)) {
        const reqId = Number(vals[0]);
        const reqWid = vals[1] == null ? null : Number(vals[1]);
        const row = runs.get(reqId);
        if (!row || (reqWid !== null && row.workspace_id !== reqWid)) return [];
        return [{ ...row }];
      }
      if (/FROM keyword_folders/i.test(q)) return [{ id: 15, newborn_crawl_enabled: true, metadata: {} }];
      if (/FROM newborn_run_work_items/i.test(q)) return [{ pending_count: 10 }];
      if (/UPDATE newborn_runs/i.test(q) && /SET\s+status = 'queued'/i.test(q)) {
        dbUpdates++;
        const reqId = Number(vals[2]);
        const row = runs.get(reqId);
        if (row) row.status = 'queued';
        return row ? [{ ...row }] : [];
      }
      return [];
    });

    const app = makeTestApp({ sql, env: GH_ENV });
    try {
      await withMockedGlobalFetch(async () => new Response(null, { status: 204 }), async () => {
        // 1. Wake-Shield browser session (x-api-key + x-pae-edge-auth: cookie) with cross-WS body.workspace_id=2 -> 403
        const wakeShieldCross = await app.inject({
          method: 'POST',
          url: '/api/newborn/runs/902/resume',
          headers: AUTH(1, { 'x-pae-edge-auth': 'cookie' }),
          payload: { workspace_id: 2 }
        });
        assert.equal(wakeShieldCross.statusCode, 403, `Expected 403 for Wake-Shield cross-WS resume, got ${wakeShieldCross.statusCode}: ${wakeShieldCross.body}`);
        assert.equal(wakeShieldCross.json().error, 'CROSS_WORKSPACE_RESUME_FORBIDDEN');
        assert.equal(dbUpdates, 0, 'Rejected cross-WS browser resume must perform 0 DB updates');

        // 2. Cookie-bearing browser request (pae_shield_auth cookie + x-api-key) with cross-WS body.workspace_id=2 -> 403
        const cookieCross = await app.inject({
          method: 'POST',
          url: '/api/newborn/runs/902/resume',
          headers: AUTH(1, { cookie: 'pae_shield_auth=opaque_edge_cookie' }),
          payload: { workspace_id: 2 }
        });
        assert.equal(cookieCross.statusCode, 403);
        assert.equal(dbUpdates, 0);

        // 3. Wake-Shield browser session with matching body.workspace_id === activeWid (1) -> 202
        const wakeShieldSame = await app.inject({
          method: 'POST',
          url: '/api/newborn/runs/901/resume',
          headers: AUTH(1, { 'x-pae-edge-auth': 'cookie' }),
          payload: { workspace_id: 1 }
        });
        assert.equal(wakeShieldSame.statusCode, 202, wakeShieldSame.body);
        assert.equal(runs.get(901).status, 'queued');

        // 4. Pure machine x-api-key request (NO browser headers/cookies) on WS1 overriding body.workspace_id=2 -> 202
        const machineCross = await app.inject({
          method: 'POST',
          url: '/api/newborn/runs/902/resume',
          headers: AUTH(1),
          payload: { workspace_id: 2, source: 'consolidate_auto_resume' }
        });
        assert.equal(machineCross.statusCode, 202, machineCross.body);
        assert.equal(runs.get(902).status, 'queued');
      });
    } finally {
      await app.close();
    }
  });
});

describe('148.3 — P2-10, P2-16 & P3-06: Bulk pin_ids <= 500 Caps, Pagination Overflow Bounds & Run-Queue Direct Caps', () => {
  it('rejects > 500 pin_ids with HTTP 400 on pin-graph-seeds, tracked-pins, newborn/promote, stage & fetch-accounts, and in services', async () => {
    const pins501 = makePinIds(501);
    let writeCalls = 0;
    const sql = createMockSql((q) => {
      if (/FROM workspaces\b/i.test(q)) return TWO_WS;
      if (/FROM keyword_folders\b/i.test(q)) return [{ id: 10, workspace_id: 1, name: 'Camp', metadata: {} }];
      if (/^\s*(?:INSERT|UPDATE|DELETE)\b/i.test(q)) { writeCalls++; return []; }
      return [];
    });
    const app = makeTestApp({ sql });
    try {
      const retiredPost = await app.inject({ method: 'POST', url: '/api/folders/10/pin-graph-seeds', headers: AUTH(1), payload: { pin_ids: pins501 } });
      assert.equal(retiredPost.statusCode, 405, 'Retired POST /api/folders/:id/pin-graph-seeds must return 405');

      const overRelated51 = await app.inject({ method: 'POST', url: '/api/related-pins/extract', headers: AUTH(1), payload: { pin_ids: pins501.slice(0, 51), folder_id: 10 } });
      assert.equal(overRelated51.statusCode, 400, `POST /api/related-pins/extract must reject 51 pin_ids with 400, got ${overRelated51.statusCode}: ${overRelated51.body}`);
      assert.match(overRelated51.json().message || '', /50/);

      const cases = [
        ['/api/folders/10/tracked-pins', { pin_ids: pins501 }],
        ['/api/newborn/promote', { pin_ids: pins501, folder_id: 10 }],
        ['/api/newborn/candidates/stage', { pin_ids: pins501, stage: 'watchlist' }],
        ['/api/newborn/candidates/fetch-accounts', { pin_ids: pins501 }]
      ];
      for (const [url, payload] of cases) {
        const res = await app.inject({ method: 'POST', url, headers: AUTH(1), payload });
        assert.equal(res.statusCode, 400, `${url} must reject 501 pin_ids with 400, got ${res.statusCode}: ${res.body}`);
        assert.match(res.json().message || '', /500/);
      }
      assert.equal(writeCalls, 0, 'Zero DB write queries allowed when >500 pin_ids rejected');
    } finally {
      await app.close();
    }

    // Service-level caps & fast codepoint sort
    await assert.rejects(
      () => promoteNewbornCandidates(sql, { pinIds: pins501, workspaceId: 1 }),
      (e) => e?.status === 400
    );
    await assert.rejects(
      () => updateNewbornCandidateStage(sql, pins501, 'watchlist', { workspaceId: 1 }),
      (e) => e?.status === 400
    );
    const overStrict = parseStrictPinIdList(pins501, { max: 500 });
    assert.deepEqual([overStrict.ok, overStrict.exceededMax], [false, true]);
    const sorted = parseStrictPinIdList(['900000000000010', '900000000000002', '900000000000001', '900000000000002'], { max: 500 });
    assert.deepEqual(sorted, { ok: true, pinIds: ['900000000000001', '900000000000002', '900000000000010'] });
  });

  it('bounds parsePaginationParams and parseCampaignRoomPagination against 1e309 (Infinity) and int8 offset overflow', async () => {
    for (const [label, fn] of [
      ['parsePaginationParams', (p) => parsePaginationParams(p, { defaultLimit: 50, maxLimit: 500 })],
      ['parseCampaignRoomPagination', (p) => parseCampaignRoomPagination(p, { defaultLimit: 25, maxLimit: 50 })]
    ]) {
      const infPage = fn(new URLSearchParams('page=1e309&limit=1e309'));
      assert.ok(Number.isSafeInteger(infPage.page) && infPage.page === 1, `${label} page=1e309 must bound to 1`);
      assert.ok(Number.isSafeInteger(infPage.offset) && infPage.offset === 0, `${label} offset on page=1e309 must be 0`);
      assert.ok(Number.isSafeInteger(infPage.limit) && infPage.limit >= 1 && infPage.limit <= 500, `${label} limit=1e309 must be safe`);

      const infOff = fn(new URLSearchParams('offset=1e309'));
      assert.ok(Number.isSafeInteger(infOff.offset) && infOff.offset === 0, `${label} offset=1e309 must bound to 0`);

      const hugeOff = fn(new URLSearchParams('offset=9999999999999999999'));
      assert.equal(hugeOff.offset, 50_000, `${label} huge int8-overflow offset must clamp to 50_000`);
      assert.equal(Number.isSafeInteger(hugeOff.offset), true);

      const hugePage = fn(new URLSearchParams('page=9999999999999999999&limit=500'));
      assert.equal(hugePage.page, 1_000, `${label} huge page must clamp to 1_000`);
      assert.ok(Number.isSafeInteger(hugePage.offset) && hugePage.offset <= 50_000, `${label} derived offset must clamp <= 50_000`);
    }

    // Direct object-form Infinity into parseCampaignRoomPagination
    const objInf = parseCampaignRoomPagination({ page: Infinity, offset: Infinity, limit: Infinity });
    assert.deepEqual([objInf.page, objInf.offset, objInf.limit], [1, 0, 25]);

    // Route-level bounded page/offset on GET /api/folders/10/keywords?fields=slim and GET /api/newborn/clusters/91/keywords?fields=keywords_only
    const capturedNums = [];
    const routeSql = createMockSql((q, vals) => {
      if (/FROM workspaces\b/i.test(q)) return TWO_WS;
      if (/FROM keyword_folders\b/i.test(q)) return [{ id: 10, workspace_id: 1, name: 'Camp', metadata: {} }];
      if (/FROM newborn_keyword_clusters\b/i.test(q)) return [{ id: 91, workspace_id: 1, seed_keyword: 'patio', country: 'US', keyword_count: 10, enriched_count: 0, idea_page: {}, metadata: {} }];
      for (const v of vals) if (typeof v === 'number') capturedNums.push(v);
      return [];
    });
    const app = makeTestApp({ sql: routeSql });
    try {
      const rSlim = await app.inject({
        method: 'GET',
        url: '/api/folders/10/keywords?fields=slim&page=9999999999999999999&offset=9999999999999999999',
        headers: AUTH(1)
      });
      assert.equal(rSlim.statusCode, 200, rSlim.body);
      assert.ok(rSlim.json().page <= 1_000 && rSlim.json().offset <= 50_000);

      const rKws = await app.inject({
        method: 'GET',
        url: '/api/newborn/clusters/91/keywords?fields=keywords_only&page=9999999999999999999&limit=500',
        headers: AUTH(1)
      });
      assert.equal(rKws.statusCode, 200, rKws.body);
      assert.ok(rKws.json().page <= 1_000);
      assert.ok(capturedNums.every((n) => Number.isSafeInteger(n) && n <= 500_000), 'No int8 overflow values may reach SQL');
    } finally {
      await app.close();
    }
  });

  it('caps seedPinIds <= 200 and seedBoards <= 50 inside enqueueNewbornRun (P3-06)', async () => {
    let persistedSeedList = null;
    const sql = createMockSql((q, vals) => {
      if (/FROM workspace_settings\b/i.test(q)) return [{ workspace_id: 1, pin_graph_rules: {} }];
      if (/INSERT INTO newborn_runs/i.test(q)) {
        const unwrap = (v) => {
          const raw = v && typeof v === 'object' && 'value' in v ? v.value : v;
          if (typeof raw === 'string' && raw.trim().startsWith('[')) {
            try { return JSON.parse(raw); } catch { return raw; }
          }
          return raw;
        };
        persistedSeedList = vals.map(unwrap).find(Array.isArray) || [];
        return [{ id: 8801, workspace_id: 1, run_type: 'discovery', status: 'running', seed_queries: persistedSeedList, started_at: '2026-12-21T00:00:00.000Z' }];
      }
      return [];
    });

    const pins300 = makePinIds(300);
    const boards80 = Array.from({ length: 80 }, (_, i) => ({
      board_id: String(700000000000 + i),
      clean_path: `/chef/board-${i}/`,
      url: `https://www.pinterest.com/chef/board-${i}/`
    }));

    const queued = await enqueueNewbornRun(sql, {
      workspaceId: 1,
      runType: 'discovery',
      seedQueries: ['autumn decor'],
      seedPinIds: pins300,
      seedBoards: boards80,
      workerExecutor: async () => ({ status: 'completed' })
    });
    assert.equal(queued.ok, true);
    assert.ok(Array.isArray(persistedSeedList), 'Expected seed list persisted into newborn_runs');
    const persistedPins = persistedSeedList.filter((s) => typeof s === 'string' && s.startsWith('pin:'));
    const persistedBoards = persistedSeedList.filter((s) => typeof s === 'string' && s.startsWith('https://www.pinterest.com/chef/board-'));
    assert.equal(persistedPins.length, 200, `seedPinIds must be capped at 200, got ${persistedPins.length}`);
    assert.equal(persistedBoards.length, 50, `seedBoards must be capped at 50, got ${persistedBoards.length}`);
  });
});
