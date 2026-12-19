/**
 * tests/34-track5-keyword-newborn-and-intel.test.mjs
 *
 * Pure behavioral regression & contract test suite for V6 Session 3 Track 5:
 * 1. GET /api/keywords/:keywordId/newborn (UTC windows, Migration 004 BitmapOr SQL predicates,
 *    WS1 === WSN standalone folder_id IS NULL isolation, 400/404 validation, null-honest summary)
 * 2. POST /api/keywords/:keywordId/newborn/extract (Zero-VPS-Egress fleet 202, 503 GITHUB_TOKEN_MISSING,
 *    pre-flight 400/404/409, direct mode CB 429 & 202)
 * 3. harvester-db + harvester-finalize source_keyword_id resolution & persistence
 * 4. serp-intelligence-metrics + analytics V6 Bento (live age, 5 buckets, null-honest repins, true Idea Pin, creators)
 * 5. trends-popular-pins + trends-service saves/save_count parity, 736x collage_images backfill & effective_popular_pins
 * Zero filesystem reads (`node:fs` strictly absent).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { listKeywordNewbornPins } from '../src/modules/newborn/keyword-newborn-service.mjs';
import { upsertStagedCandidatesBatch } from '../src/modules/newborn/harvester-db.mjs';
import { finalizeHarvestPipeline } from '../src/modules/newborn/harvester-finalize.mjs';
import { clearNewbornInflightRunsForTest } from '../src/modules/newborn/run-queue-state.mjs';
import { calculateKeywordIntelligenceSummary } from '../src/modules/keywords/analytics.mjs';
import { resolveLivePinAgeDays } from '../src/modules/keywords/serp-intelligence-metrics.mjs';
import { fetchPinterestTrendsPopularPins, sanitizePopularPinsList } from '../src/modules/keywords/trends-popular-pins.mjs';
import { clearInterestVolumeCachesForTest } from '../src/modules/keywords/trends-interest.mjs';
import { fetchPinterestTrends } from '../src/modules/keywords/trends-service.mjs';
import { tripPinterestCircuitBreaker } from '../src/http/security-and-response.mjs';
import { resetPinterestCircuitBreakerForTest } from '../src/http/circuit-breaker-guard.mjs';
import { TEST_API_KEY, createMockSql, withMockedGlobalFetch } from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';

const WORKSPACES = [
  { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
  { id: 2, name: 'Workspace Two', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
];
const WS_HEADERS = (wid = 2) => ({ 'x-api-key': TEST_API_KEY, 'x-workspace-id': String(wid), 'content-type': 'application/json' });
const unwrapJsonb = (val) => {
  const raw = val && typeof val === 'object' && 'value' in val ? val.value : val;
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
};

describe('34. Track 5 — GET /api/keywords/:keywordId/newborn', () => {
  it('computes exact UTC window bounds (today, yesterday, 7d/last_7_days, all) via listKeywordNewbornPins and rejects invalid windows', async () => {
    const winSql = createMockSql((q) => {
      if (/WITH kw_workspaces AS/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/SELECT id, keyword FROM tracked_keywords/i.test(q)) return [{ id: 202, keyword: 'Matcha' }];
      return [];
    });
    const todayRes = await listKeywordNewbornPins(winSql, { keywordId: 202, workspaceId: 2, window: 'today' });
    assert.equal(todayRes.window, 'today');
    const yestRes = await listKeywordNewbornPins(winSql, { keywordId: 202, workspaceId: 2, window: 'yesterday' });
    assert.equal(yestRes.window, 'yesterday');
    const w7dRes = await listKeywordNewbornPins(winSql, { keywordId: 202, workspaceId: 2, window: 'last_7_days' });
    assert.equal(w7dRes.window, '7d');
    const wAllRes = await listKeywordNewbornPins(winSql, { keywordId: 202, workspaceId: 2, window: '' });
    assert.equal(wAllRes.window, 'all');
    await assert.rejects(() => listKeywordNewbornPins(winSql, { keywordId: 202, workspaceId: 2, window: '30d' }), (err) => err?.status === 400);
  });

  it('enforces WS1===WSN standalone isolation, Migration 004 BitmapOr SQL predicate, NULLS LAST, wire sanitization & null-honest summary', async () => {
    const ownedByWs = new Map([[1, new Set([101])], [2, new Set([202])]]);
    const kwNames = new Map([[101, 'WS1 Only'], [202, 'Sourdough &amp; Bread']]);
    let returnNullSummary = false;

    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES;
      if (/WITH kw_workspaces AS/i.test(q)) {
        const kid = Number(vals[0]);
        const wid = Number(vals[2]);
        const owned = Boolean(ownedByWs.get(wid)?.has(kid));
        return [{ owned, other_workspace_count: owned ? 0 : 1 }];
      }
      if (/SELECT id, keyword FROM tracked_keywords/i.test(q)) {
        const kid = Number(vals[0]);
        return kwNames.has(kid) ? [{ id: kid, keyword: kwNames.get(kid) }] : [];
      }
      if (/PERCENTILE_CONT\(0\.5\)/i.test(q) && /FROM workspace_newborn_pins wnp/i.test(q)) {
        if (returnNullSummary) {
          return [{
            total: 1, win_today: 1, win_yesterday: 0, win_7d: 1, win_all: 1,
            stage_discovered: 1, stage_watchlist: 0, stage_promoted: 0, stage_discarded: 0,
            median_saves: null, median_repins: null, median_age_days: null, avg_daily_save_velocity: null,
            watchlisted_count: 0, promoted_count: 0
          }];
        }
        return [{
          total: 2, win_today: 1, win_yesterday: 1, win_7d: 2, win_all: 3,
          stage_discovered: 1, stage_watchlist: 1, stage_promoted: 0, stage_discarded: 1,
          median_saves: 420, median_repins: 185, median_age_days: 6.5, avg_daily_save_velocity: 14.2,
          watchlisted_count: 1, promoted_count: 0
        }];
      }
      if (/FROM workspace_newborn_pins wnp/i.test(q) && /is_watchlisted/i.test(q)) {
        return [{
          workspace_id: 2, pin_id: '9000000001234', stage: 'watchlist', qualified: true, folder_id: null,
          source_keyword_id: 202, first_surface: 'pin_serp_capsules', discovered_surfaces: ['pin_serp_capsules'],
          seed_query: 'sourdough &amp; bread', golden_score: 88, is_golden_pin: true, is_rookie_outlier: false,
          title: 'Artisan &amp;amp; Rustic Loaf', image_url: 'https://i.pinimg.com/736x/aa/bb/cc/loaf.jpg',
          destination_url: 'javascript:alert(1)', domain: 'bakeblog.com', clean_domain: 'bakeblog.com',
          save_count: returnNullSummary ? null : 420, repin_count: returnNullSummary ? null : 185,
          daily_save_velocity: returnNullSummary ? null : 14.2, daily_repin_velocity: null,
          created_at_pinterest: new Date(Date.now() - 5 * 86_400_000).toISOString(),
          visual_annotations: ['Sourdough &amp; Bread'], metadata: {}, is_watchlisted: !returnNullSummary
        }];
      }
      return [];
    });

    const app = await createPooledTestApp({ sql });
    try {
      // 400 on invalid keywordId / window / stage / sort
      assert.equal((await app.inject({ method: 'GET', url: '/api/keywords/abc/newborn', headers: WS_HEADERS(2) })).statusCode, 400);
      assert.equal((await app.inject({ method: 'GET', url: '/api/keywords/202/newborn?window=bad', headers: WS_HEADERS(2) })).statusCode, 400);
      assert.equal((await app.inject({ method: 'GET', url: '/api/keywords/202/newborn?stage=bogus', headers: WS_HEADERS(2) })).statusCode, 400);
      assert.equal((await app.inject({ method: 'GET', url: '/api/keywords/202/newborn?sort=hacked', headers: WS_HEADERS(2) })).statusCode, 400);

      // 404 cross-workspace isolation (WS2 cannot read WS1 keyword 101)
      const foreignRes = await app.inject({ method: 'GET', url: '/api/keywords/101/newborn', headers: WS_HEADERS(2) });
      assert.equal(foreignRes.statusCode, 404);
      assert.equal(foreignRes.json().error, 'NOT_FOUND');

      // 200 standalone WS2 keyword (folder_id IS NULL), window=yesterday, sort=velocity
      const okRes = await app.inject({ method: 'GET', url: '/api/keywords/202/newborn?window=yesterday&stage=all&sort=velocity&limit=50', headers: WS_HEADERS(2) });
      assert.equal(okRes.statusCode, 200, okRes.body);
      const body = okRes.json();
      assert.deepEqual([body.success, body.workspace_id, body.keyword_id, body.keyword, body.window, body.stage, body.total], [true, 2, 202, 'Sourdough & Bread', 'yesterday', 'all', 2]);
      assert.deepEqual(body.window_counts, { today: 1, yesterday: 1, '7d': 2, all: 3 });
      assert.deepEqual(body.stage_counts, { discovered: 1, watchlist: 1, promoted: 0, discarded: 1 });
      assert.deepEqual(body.summary, { total_pins: 2, median_saves: 420, median_repins: 185, median_age_days: 6.5, avg_daily_save_velocity: 14.2, watchlisted_count: 1, promoted_count: 0 });
      assert.deepEqual([body.pins.length, body.items.length, body.pins[0].folder_id, body.pins[0].is_watchlisted, body.pins[0].title, body.pins[0].destination_url], [1, 1, null, true, 'Artisan &amp; Rustic Loaf', null]);
      assert.ok(body.pins[0].age_days >= 4.5 && body.pins[0].age_days <= 5.5);

      const listCall = sql.calls.find((c) => /FROM workspace_newborn_pins wnp/i.test(c.sql) && /is_watchlisted/i.test(c.sql));
      assert.ok(listCall, 'Expected keyword newborn list SQL');
      assert.match(listCall.sql, /\(wnp\.workspace_id = \$\d+ AND wnp\.source_keyword_id = \$\d+ AND wnp\.source_keyword_id IS NOT NULL\) OR \(wnp\.workspace_id = \$\d+ AND LOWER\(BTRIM\(wnp\.seed_query\)\) = \$\d+ AND wnp\.seed_query IS NOT NULL\)/);
      assert.match(listCall.sql, /wnp\.stage <> 'discarded'/);
      assert.match(listCall.sql, /wnp\.first_seen_at >= \$\d+::timestamptz AND wnp\.first_seen_at < \$\d+::timestamptz/);
      assert.match(listCall.sql, /DESC NULLS LAST/);
      assert.match(listCall.sql, /LEFT JOIN LATERAL[\s\S]*pins_daily_metrics/i);

      // Null-honest medians: never fabricate 0 when samples are null
      returnNullSummary = true;
      const nullRes = await app.inject({ method: 'GET', url: '/api/keywords/202/newborn?window=last_7_days&sort=repins', headers: WS_HEADERS(2) });
      assert.equal(nullRes.statusCode, 200);
      assert.equal(nullRes.json().window, '7d');
      assert.deepEqual(nullRes.json().summary, {
        total_pins: 1, median_saves: null, median_repins: null, median_age_days: null,
        avg_daily_save_velocity: null, watchlisted_count: 0, promoted_count: 0
      });
    } finally {
      await app.close();
    }
  });
});

describe('34. Track 5 — POST /api/keywords/:keywordId/newborn/extract (Zero-VPS-Egress)', () => {
  it('enforces pre-flight 400/404/409, dispatches 1-shard Fleet 202 with 0 Pinterest HTTP, returns 503 without token, and honors direct CB 429', async () => {
    const ownedByWs = new Map([[2, new Set([202])]]);
    const folderRows = new Map([
      [20, { id: 20, workspace_id: 2, name: 'Active', newborn_crawl_enabled: true, metadata: {} }],
      [21, { id: 21, workspace_id: 2, name: 'Paused', newborn_crawl_enabled: false, metadata: {} }]
    ]);

    const makeSql = () => createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES;
      if (/FROM keyword_folders/i.test(q)) {
        const fid = Number(vals[0]);
        const wid = Number(vals[1]);
        const f = folderRows.get(fid);
        return (f && f.workspace_id === wid) ? [f] : [];
      }
      if (/WITH kw_workspaces AS/i.test(q)) {
        return [{ owned: Boolean(ownedByWs.get(Number(vals[2]))?.has(Number(vals[0]))), other_workspace_count: 0 }];
      }
      if (/SELECT id, keyword FROM tracked_keywords/i.test(q)) {
        return Number(vals[0]) === 202 ? [{ id: 202, keyword: 'Matcha Latte' }] : [];
      }
      if (/FROM workspace_settings/i.test(q)) {
        return [{ workspace_id: 2, execution_mode: 'fleet', cookie_health: 'missing', extraction_targets: {}, pin_graph_rules: {}, newborn_settings: null }];
      }
      if (/INSERT INTO newborn_runs/i.test(q)) {
        return [{ id: 777, workspace_id: 2, run_type: 'discovery', status: 'queued', execution_mode: 'fleet', shards_total: 1, seed_queries: ['matcha latte'] }];
      }
      return [];
    });

    // A. Missing GITHUB_TOKEN -> 503 GITHUB_TOKEN_MISSING (0 Pinterest HTTP, 0 newborn_runs writes)
    const noTokenSql = makeSql();
    const noTokenApp = await createPooledTestApp({ sql: noTokenSql, env: {} });
    try {
      let outboundCount = 0;
      await withMockedGlobalFetch(async () => {
        outboundCount++;
        return new Response('{}', { status: 200 });
      }, async () => {
        assert.equal((await noTokenApp.inject({ method: 'POST', url: '/api/keywords/bad/newborn/extract', headers: WS_HEADERS(2), payload: {} })).statusCode, 400);
        assert.equal((await noTokenApp.inject({ method: 'POST', url: '/api/keywords/202/newborn/extract', headers: WS_HEADERS(2), payload: [] })).statusCode, 400);
        assert.equal((await noTokenApp.inject({ method: 'POST', url: '/api/keywords/202/newborn/extract', headers: WS_HEADERS(2), payload: { folder_id: 'nope' } })).statusCode, 400);
        assert.equal((await noTokenApp.inject({ method: 'POST', url: '/api/keywords/202/newborn/extract', headers: WS_HEADERS(2), payload: { folder_id: 21, execution_mode: 'bogus' } })).statusCode, 400);
        assert.equal((await noTokenApp.inject({ method: 'POST', url: '/api/keywords/202/newborn/extract', headers: WS_HEADERS(2), payload: { folder_id: 999, settings_overrides: [] } })).statusCode, 400);
        assert.equal((await noTokenApp.inject({ method: 'POST', url: '/api/keywords/999/newborn/extract', headers: WS_HEADERS(2), payload: { folder_id: 21 } })).statusCode, 404);
        assert.equal((await noTokenApp.inject({ method: 'POST', url: '/api/keywords/202/newborn/extract', headers: WS_HEADERS(2), payload: { folder_id: 999 } })).statusCode, 404);
        assert.equal((await noTokenApp.inject({ method: 'POST', url: '/api/keywords/202/newborn/extract', headers: WS_HEADERS(2), payload: { folder_id: 21 } })).statusCode, 409);
        assert.equal((await noTokenApp.inject({ method: 'POST', url: '/api/keywords/999/newborn/extract', headers: WS_HEADERS(2), payload: {} })).statusCode, 404);

        const missingTokRes = await noTokenApp.inject({ method: 'POST', url: '/api/keywords/202/newborn/extract', headers: WS_HEADERS(2), payload: { folder_id: null } });
        assert.equal(missingTokRes.statusCode, 503);
        assert.equal(missingTokRes.json().error, 'GITHUB_TOKEN_MISSING');
      });
      assert.equal(outboundCount, 0, 'Missing token must make 0 outbound HTTP calls');
      assert.equal(noTokenSql.calls.some((c) => /INSERT INTO newborn_runs/i.test(c.sql)), false, '503 must perform 0 DB inserts');
    } finally {
      await noTokenApp.close();
    }

    // B. With GITHUB_TOKEN -> 202 Fleet dispatch (standalone folder_id=null, 1 shard, 0 Pinterest calls)
    const fleetSql = makeSql();
    const fleetApp = await createPooledTestApp({ sql: fleetSql, env: { GITHUB_TOKEN: 'ghp_test_tok_12345', GITHUB_REPOSITORY: 'org/pin-arbitrage-engine' } });
    try {
      const ghUrls = [];
      let ghPayload = null;
      await withMockedGlobalFetch(async (url, init) => {
        const u = String(url);
        assert.equal(u.includes('pinterest.com'), false, 'Zero-VPS-Egress: fleet extract must NEVER call Pinterest');
        ghUrls.push(u);
        ghPayload = JSON.parse(String(init?.body || '{}'));
        return new Response(null, { status: 204 });
      }, async () => {
        const res = await fleetApp.inject({ method: 'POST', url: '/api/keywords/202/newborn/extract', headers: WS_HEADERS(2), payload: { folder_id: null } });
        assert.equal(res.statusCode, 202, res.body);
        const body = res.json();
        assert.deepEqual([body.success, body.queued, body.execution_mode, body.keyword_id, body.keyword, body.run_id, body.shards_total], [true, true, 'fleet', 202, 'Matcha Latte', 777, 1]);
      });
      assert.deepEqual([ghUrls.length, ghPayload?.inputs?.shards, ghPayload?.inputs?.workspace_id], [1, '1', '2']);

      // C. Direct mode honors circuit breaker 429
      resetPinterestCircuitBreakerForTest();
      await tripPinterestCircuitBreaker(null, 'test_cb', 60);
      try {
        const cbRes = await fleetApp.inject({ method: 'POST', url: '/api/keywords/202/newborn/extract', headers: WS_HEADERS(2), payload: { execution_mode: 'direct', folder_id: 20 } });
        assert.deepEqual([cbRes.statusCode, cbRes.json().error, cbRes.headers['x-circuit-breaker']], [429, 'PINTEREST_RATE_LIMITED', 'OPEN']);
      } finally {
        resetPinterestCircuitBreakerForTest();
        clearNewbornInflightRunsForTest();
      }
    } finally {
      await fleetApp.close();
    }
  });
});

describe('34. Track 5 — source_keyword_id Persistence (harvester-db + harvester-finalize)', () => {
  it('resolves source_keyword_id via workspace_keywords JOIN tracked_keywords and forwards ctx.sourceKeywordId from finalizeHarvestPipeline', async () => {
    let insertedWnp = null;
    const sql = createMockSql((q, vals) => {
      if (/FROM workspace_keywords wk[\s\S]*JOIN tracked_keywords tk/i.test(q)) {
        return [{ keyword_id: 505, lower_keyword: 'sourdough starter' }];
      }
      if (/INSERT INTO universal_master_pins/i.test(q)) {
        return [{ pin_id: '90000000000001', is_insert: true }, { pin_id: '90000000000002', is_insert: true }];
      }
      if (/INSERT INTO workspace_newborn_pins/i.test(q)) {
        insertedWnp = unwrapJsonb(vals[0]);
        return [];
      }
      return [];
    });

    const batchRes = await upsertStagedCandidatesBatch(sql, [
      { pin_id: '90000000000001', seed_query: '  Sourdough Starter ', title: 'Loaf', qualified: true },
      { pin_id: '90000000000002', seed_query: 'sourdough starter', source_keyword_id: 707, title: 'Explicit', qualified: true }
    ], { workspaceId: 2, folderId: null, runId: 91 });

    assert.equal(batchRes.upserted, 2);
    assert.ok(sql.calls.some((c) => /FROM workspace_keywords wk[\s\S]*LOWER\(BTRIM\(tk\.keyword\)\) = ANY/i.test(c.sql)));
    const row1 = insertedWnp.find((r) => r.pin_id === '90000000000001');
    const row2 = insertedWnp.find((r) => r.pin_id === '90000000000002');
    assert.equal(row1.source_keyword_id, 505, 'Seed query must resolve source_keyword_id from workspace_keywords');
    assert.equal(row2.source_keyword_id, 707, 'Explicit candidate source_keyword_id takes precedence');

    // finalizeHarvestPipeline forwards ctx.sourceKeywordId
    insertedWnp = null;
    await finalizeHarvestPipeline({
      sql,
      router: { effectiveMode: 'guest', getRedactedTelemetry: () => ({}) },
      settings: { automation: { auto_track_enabled: false } },
      wsSettings: { pin_graph_rules: {} },
      folderPinGraphRules: {},
      wid: 2, runRowId: 92, numericFolderId: null, numericClusterId: null, sourceKeywordId: 808,
      runType: 'discovery', snowballOnly: false, nowMs: Date.now(), signal: null,
      isShardMode: false, numericShardIndex: 0, numericShardTotal: 1, cleanSeeds: ['untracked term'],
      resolveRootPin: false, maxAge: 30, minRepinsGate: 0, minSavesGate: 0,
      funnel: { scrolled_pins: 1, matched_repins: 1, hydrated_pins: 1 },
      state: { cancelledTriggered: false, salvageTriggered: false, snowballHopsExecuted: 0, dbPreHydratedCount: 0 },
      surfacesExecuted: ['pin_serp_capsules'], surfaceDiagnostics: {},
      discoveredTrends: [], freshBoardsDiscovered: [],
      verifiedQualified: [{ pin_id: '90000000000003', seed_query: 'untracked term', qualified: true }],
      discardedInMemoryCount: 0, autoWatchlistedCount: 0
    });
    assert.equal(insertedWnp?.[0]?.source_keyword_id, 808, 'finalizeHarvestPipeline must forward ctx.sourceKeywordId');
  });
});

describe('34. Track 5 — SERP Intelligence V6 Bento & Trends Popular Pins Collage Backfill', () => {
  it('computes live age, 5 freshness buckets, null-honest repins, true Idea Pin exclusion of outbound pins, and top creators', () => {
    const nowMs = Date.UTC(2026, 11, 8, 12, 0, 0);
    const daysAgo = (d) => new Date(nowMs - d * 86_400_000).toISOString();

    assert.equal(resolveLivePinAgeDays({ created_at_pinterest: daysAgo(5) }, nowMs), 5);
    assert.equal(resolveLivePinAgeDays({ metadata: { pin_age_days: 42 } }, nowMs), 42);

    // Direct-outbound pin with legacy IDEA PIN metadata + story_pin_data_id must NEVER be Idea Pin
    const outboundFakeIdea = {
      pin_id: '1001', rank_position: 1, save_count: 100, repin_count: null,
      domain: 'chefblog.com', destination_url: 'https://chefblog.com/pasta',
      creator_username: 'real_chef', created_at_pinterest: daysAgo(4),
      metadata: { format: 'IDEA PIN', story_pin_data_id: '99999', pinner: { username: 'real_chef', follower_count: 500 } }
    };
    assert.equal(calculateKeywordIntelligenceSummary([outboundFakeIdea], { nowMs }).formats.idea_pct, 0);

    const trueLinklessIdea = {
      pin_id: '1002', rank_position: 2, save_count: 300, repin_count: null,
      domain: 'uploaded by user', destination_url: '', is_linkless: true,
      creator_username: 'real_chef', created_at_pinterest: daysAgo(20),
      metadata: { format: 'IDEA PIN', is_story_pin: true, pinner: { username: 'real_chef', follower_count: 500 } }
    };
    assert.equal(calculateKeywordIntelligenceSummary([trueLinklessIdea], { nowMs }).formats.idea_pct, 100);

    const pins = [
      outboundFakeIdea,
      trueLinklessIdea,
      { pin_id: '1003', rank_position: 3, save_count: 500, repin_count: null, domain: 'vidblog.com', destination_url: 'https://vidblog.com/v', is_video: true, creator_username: 'preview_ghost', created_at_pinterest: daysAgo(60), metadata: {} },
      { pin_id: '1004', rank_position: 4, save_count: 900, repin_count: null, domain: 'shop.com', destination_url: 'https://shop.com/p', is_product: true, creator_username: 'baker_jane', created_at_pinterest: daysAgo(200), metadata: {} },
      { pin_id: '1005', rank_position: 5, save_count: null, repin_count: null, domain: '', destination_url: '', creator_username: 'search', created_at_pinterest: daysAgo(500), metadata: {} }
    ];

    const summary = calculateKeywordIntelligenceSummary(pins, { nowMs });
    assert.equal(summary.unique_domains_count, 3, 'Legacy calculateKeywordIntelligenceSummary keys must stay intact');
    assert.equal(summary.formats.idea_pct, 20, 'Only true linkless Idea Pin should count toward idea_pct');
    assert.deepEqual(summary.v6_bento.freshness.buckets.map((b) => [b.key, b.count]), [
      ['<=7d', 1], ['8-30d', 1], ['31-90d', 1], ['91-365d', 1], ['1y+', 1]
    ]);
    assert.equal(summary.v6_bento.freshness.under_30d_pct, 40);
    assert.deepEqual(summary.v6_bento.save_benchmarks, { p1_floor: 100, median: 400, p75: 600, p90: 780, hydrated_count: 4 });
    assert.deepEqual(summary.v6_bento.repin_benchmarks, { median_repins: null, p75_repins: null, repin_to_save_ratio: null, hydrated_count: 0 });
    assert.deepEqual([summary.v6_bento.direct_outbound_pct, summary.v6_bento.linkless_pct], [60, 40]);
    assert.deepEqual(summary.v6_bento.creator_breakdown.map((c) => c.username), ['real_chef', 'baker_jane'], 'Invalid preview_* & reserved handles must be excluded');
    assert.deepEqual([summary.v6_bento.creator_breakdown[0].pin_count, summary.v6_bento.creator_breakdown[0].avg_saves], [2, 200]);

    // Hydrated repins produce non-null repin benchmarks & ratio
    const hydratedSummary = calculateKeywordIntelligenceSummary([
      { pin_id: '2001', rank_position: 1, save_count: 100, repin_count: 50, domain: 'a.com', destination_url: 'https://a.com/1' },
      { pin_id: '2002', rank_position: 2, save_count: 300, repin_count: 150, domain: 'b.com', destination_url: 'https://b.com/2' }
    ], { nowMs });
    assert.deepEqual(hydratedSummary.v6_bento.repin_benchmarks, { median_repins: 100, p75_repins: 125, repin_to_save_ratio: 0.5, hydrated_count: 2 });
  });

  it('normalizes popular_pins via Zero-Cookie term_images 736x collage (<=9), heals empty cache, and emits 0 /pin/:id links', async () => {
    const norm = sanitizePopularPinsList([
      { pin_id: '100000000001', title: 'Cozy &amp; Warm', image_url: 'https://i.pinimg.com/236x/ab/cd/ef/a.jpg', domain: 'cozy.com', save_count: 321 }
    ]);
    assert.equal(norm.length, 1);
    assert.deepEqual(
      [norm[0].pin_id, norm[0].saves, norm[0].save_count, norm[0].source, norm[0].title, norm[0].image_url, norm[0].link],
      ['', null, null, 'trends_collage', 'Cozy & Warm', 'https://i.pinimg.com/736x/ab/cd/ef/a.jpg', 'https://www.pinterest.com/search/pins/?q=Cozy%20%26%20Warm']
    );

    // Live popular pins strictly backed by term_images -> caps at 9, promotes 236x -> 736x, 0 /pin/:id links
    const mockImages = Array.from({ length: 14 }, (_, i) =>
      `https://i.pinimg.com/236x/11/22/33/${String(i + 1).padStart(32, '0')}.jpg`
    );
    const popRes = await fetchPinterestTrendsPopularPins(null, 'cozy soup', 'US', true, {
      fetchImpl: async (url) => {
        assert.ok(String(url).includes('trends.pinterest.com/term_images/'));
        return new Response(JSON.stringify({ 'cozy soup': mockImages }), {
          status: 200, headers: { 'content-type': 'application/json' }
        });
      }
    });
    assert.equal(popRes.success, true);
    assert.equal(popRes.source, 'trends_collage');
    assert.equal(popRes.collage_images.length, 9, 'term_images collage_images must cap strictly at 9');
    assert.ok(popRes.collage_images.every((u) => u.includes('/736x/')), 'collage_images must promote 236x -> 736x');
    assert.equal(popRes.popular_pins.length, 9);
    assert.equal(popRes.effective_popular_pins.length, 9);
    assert.ok(popRes.popular_pins.every((p) => p.pin_id === '' && p.source === 'trends_collage' && p.link === 'https://www.pinterest.com/search/pins/?q=cozy%20soup'));

    // Cached trends_service payload with empty collage_images heals via term_images & falls back to 474x->736x popular_pins when readOnly
    clearInterestVolumeCachesForTest();
    const cacheSql = createMockSql((q) => {
      if (/FROM trends_cache/i.test(q) && /cache_kind\s*=\s*'term_images'/i.test(q)) return [];
      if (/FROM trends_cache/i.test(q)) {
        return [{
          payload: {
            success: true, term: 'cozy soup', country: 'US', collage_images: [],
            popular_pins: [{ pin_id: '9100000000001', title: 'Soup', image_url: 'https://i.pinimg.com/474x/aa/bb/cc/soup.jpg', saves: 77 }]
          },
          expires_at: new Date(Date.now() + 60_000).toISOString()
        }];
      }
      return [];
    });
    const trRes = await fetchPinterestTrends('cozy soup', 'US', false, { sql: cacheSql, readOnly: true, includeCollage: false });
    assert.equal(trRes.success, true);
    assert.deepEqual(trRes.collage_images, ['https://i.pinimg.com/736x/aa/bb/cc/soup.jpg']);
    assert.equal(trRes.effective_popular_pins.length, 1);
    assert.deepEqual([trRes.effective_popular_pins[0].pin_id, trRes.effective_popular_pins[0].source, trRes.effective_popular_pins[0].link], ['', 'trends_collage', 'https://www.pinterest.com/search/pins/?q=cozy%20soup']);
  });

  it('queries nr.config_snapshot (never nonexistent nr.settings_snapshot) when resolving linked Newborn seeds', async () => {
    const seenSql = [];
    const sql = createMockSql((q) => {
      seenSql.push(q);
      if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/FROM newborn_runs nr/i.test(q)) return [{ term: 'easy dinner' }, { term: 'quick weeknight dinner' }];
      if (/FROM tracked_keywords\b/i.test(q)) return [{ id: 77, keyword: 'easy dinner' }];
      return [];
    });
    const res = await listKeywordNewbornPins(sql, { keywordId: 77, workspaceId: 2, window: 'all' });
    assert.equal(res.keyword_id, 77);
    assert.equal(seenSql.some((q) => /settings_snapshot/i.test(q)), false, 'PG16 newborn_runs has no settings_snapshot column');
    assert.ok(seenSql.some((q) => /nr\.config_snapshot->>'source_keyword_id'/i.test(q)), 'Must query valid nr.config_snapshot->>source_keyword_id');
  });
});
