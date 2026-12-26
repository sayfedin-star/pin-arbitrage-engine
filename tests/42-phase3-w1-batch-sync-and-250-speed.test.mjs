/**
 * tests/42-phase3-w1-batch-sync-and-250-speed.test.mjs
 *
 * Phase 3 Objective 1 (w1) Behavioral Suite (`< 430 LOC`, zero `node:fs` reads):
 * 1. Single-dispatch creator batch (`<= 500`), `min(20, N)` round-robin `multi_account_batch` fleet/worker/consolidate
 * 2. Single-dispatch bulk keyword sync (`POST /api/keywords/sync` `keyword_ids[]` + Alpine UI VM)
 * 3. `250` zero-cookie page ceilings, cumulative `boardFeedOffset` rank positions, partial-page `maxP` & `BaseSearchResource === 25`
 * 4. Owner-Locked Nightly Board Sync Quota Rule (bare `ww.is_paused = FALSE`, excludes `serp_auto` nightly, manual unrestricted)
 * 5. `www` RSS 429 degradation isolation across multi-board Pidgets fan-out
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { fetchBoardsResource, fetchBoardFeedResource } from '../src/core/pinterest/creators-boards.mjs';
import { checkPinterestCircuitBreaker, resetPinterestCircuitBreakerForTest } from '../src/http/circuit-breaker-guard.mjs';
import { syncCompetitorBoardPins, syncAllCompetitorBoardPins } from '../src/modules/creators/boards-pins-sync.mjs';
import { harvestFreshBoardsSurface, harvestBoardFeedSurface } from '../src/modules/newborn/surface-boards.mjs';
import { DEFAULT_NEWBORN_SETTINGS, normalizeNewbornSettings } from '../src/modules/newborn/settings-defaults.mjs';
import { runCreatorFleetDispatch, runCreatorFleetConsolidate } from '../scripts/creator-fleet.mjs';
import { runMultiAccountBatchWorker, runPhase1ABatchPulse } from '../scripts/creator-velocity-crawler.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';
import { TEST_API_KEY, createMockSql, withMockedGlobalFetch } from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';

const WORKSPACES = [
  { id: 1, name: 'Workspace 1', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
  { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
];
const WS_HEADERS = (wid = 2) => ({ 'x-api-key': TEST_API_KEY, 'x-workspace-id': String(wid), 'content-type': 'application/json' });

describe('42-W1.1 — Single-Dispatch Creator Batch & min(20,N) Multi-Account Fleet', () => {
  it('dispatches 1 CSV workflow call for 10 creators, rejects >500 with 400, and fans 10->10 / 50->20 with 0 dropped', async () => {
    const handles10 = Array.from({ length: 10 }, (_, i) => `creator_b_${i + 1}`);
    const handles50 = Array.from({ length: 50 }, (_, i) => `creator_m_${i + 1}`);
    const handles501 = Array.from({ length: 501 }, (_, i) => `creator_over_${i + 1}`);

    const routeSql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES;
      if (/WITH matched_profiles AS/i.test(q) && /FULL OUTER JOIN watched_handles/i.test(q)) {
        const usersArg = vals.find((v) => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string')) || [];
        return usersArg.map((u, idx) => ({ id: idx === 0 ? null : 100 + idx, username: u, watchlist_mode: 'full_sweep', has_full_sweep: true }));
      }
      return [];
    });

    const app = await createPooledTestApp({ sql: routeSql, env: { GITHUB_TOKEN: 'ghp_w1_batch_test_123', GITHUB_OWNER: 'o', GITHUB_REPO: 'r' } });
    const dispatches = [];
    try {
      await withMockedGlobalFetch(async (_url, init) => {
        dispatches.push(JSON.parse(String(init?.body || '{}')));
        return new Response(null, { status: 204 });
      }, async () => {
        const res10 = await app.inject({
          method: 'POST', url: '/api/creators/dispatch-crawl', headers: WS_HEADERS(2), remoteAddress: '127.0.0.41',
          payload: JSON.stringify({ usernames: handles10, crawl_mode: 'full_sweep' })
        });
        assert.equal(res10.statusCode, 202);
        assert.equal(dispatches.length, 1);
        assert.equal(dispatches[0].inputs.target_account, handles10.join(','));
        assert.equal(res10.json().dispatched_count, 10);
        assert.equal(res10.json().total, 10);
        assert.equal(res10.json().results.length, 10);

        const res501 = await app.inject({
          method: 'POST', url: '/api/creators/dispatch-crawl', headers: WS_HEADERS(2), remoteAddress: '127.0.0.42',
          payload: JSON.stringify({ usernames: handles501, crawl_mode: 'metrics_only' })
        });
        assert.equal(res501.statusCode, 400);
        assert.equal(res501.json().error, 'BAD_REQUEST');
        assert.equal(dispatches.length, 1);
      });
    } finally {
      await app.close();
    }

    let nextId = 1000;
    const idByUser = new Map();
    const fleetSql = createMockSql((q, vals) => {
      if (/FROM competitor_profiles[\s\S]*WHERE username =/i.test(q)) {
        const u = String(vals[0] || '').toLowerCase();
        if (!idByUser.has(u)) idByUser.set(u, nextId++);
        return [{ id: idByUser.get(u), username: u, display_name: u, total_pins: 100 }];
      }
      return [];
    });

    const d10 = await runCreatorFleetDispatch({
      sql: fleetSql, env: { TARGET_ACCOUNT: handles10.join(','), DYNAMIC_SHARD_SIZING: 'true', WORKSPACE_ID: '2' },
      pruneDeadZeroOneCreatorsFn: async () => ({ deleted_count: 0 })
    });
    assert.equal(d10.mode, 'multi_account_batch');
    assert.equal(d10.taskCount, 2);
    assert.equal(new Set(d10.matrixTasks.flatMap((t) => t.account_ids.split(',').filter(Boolean))).size, 10);
    assert.equal(new Set(d10.matrixTasks[0].all_account_ids.split(',').filter(Boolean)).size, 10);

    const d50 = await runCreatorFleetDispatch({
      sql: fleetSql, env: { TARGET_ACCOUNT: handles50.join(','), DYNAMIC_SHARD_SIZING: 'true', GITHUB_ACTIONS: 'true', WORKSPACE_ID: '2' },
      pruneDeadZeroOneCreatorsFn: async () => ({ deleted_count: 0 })
    });
    assert.equal(d50.mode, 'multi_account_batch');
    assert.equal(d50.taskCount, 10);
    assert.ok(d50.matrixTasks.every((t) => t.compact_matrix === true && t.account_ids === '' && t.all_account_ids === ''));
    assert.ok(d50.matrixTasks.every((t) => t.accounts_count === 5));
    assert.equal(JSON.stringify(d50.matrixTasks).includes('creator_m_'), false);

    const dPulse = await runCreatorFleetDispatch({
      sql: fleetSql, env: { TARGET_ACCOUNT: handles10.join(','), CRAWL_MODE: 'pulse_only', DYNAMIC_SHARD_SIZING: 'true' },
      pruneDeadZeroOneCreatorsFn: async () => ({ deleted_count: 0 })
    });
    assert.equal(dPulse.taskCount, 1);

    const consSql = createMockSql(() => []);
    await runCreatorFleetConsolidate({
      sql: consSql, env: { TARGET_ACCOUNT: 'creator_b_1,creator_b_2', MODE: 'multi_account_batch' },
      pruneDeadZeroOneCreatorsFn: async () => ({ deleted_count: 0 })
    });
    const matrixCall = consSql.calls.find((c) => /WITH winners_agg AS/i.test(c.sql));
    const risingCall = consSql.calls.find((c) => /FROM universal_master_pins/i.test(c.sql) && /LIMIT 10/i.test(c.sql));
    assert.ok(matrixCall && /ANY\(/i.test(matrixCall.sql) && matrixCall.values.some((v) => Array.isArray(v) && v.join(',') === 'creator_b_1,creator_b_2'));
    assert.ok(risingCall && /ANY\(/i.test(risingCall.sql) && risingCall.values.some((v) => Array.isArray(v) && v.join(',') === 'creator_b_1,creator_b_2'));
  });

  it('runMultiAccountBatchWorker executes accounts sequentially with zero barrier, honoring crawl_mode, personal_boards_only, and manual pulse_only', async () => {
    const crawledBoards = [], stampedUsers = [], createdSyncUsers = [];
    const workerSql = createMockSql((q, vals) => {
      if (/FROM competitor_boards/i.test(q)) {
        const cid = Number(vals[0]);
        return [
          { board_id: `b_${cid}_p`, name: 'Dinner Ideas', url: `/u${cid}/dinner-ideas/`, metadata: { is_group_board: false } },
          { board_id: `b_${cid}_g`, name: 'Group Board', url: `/u${cid}/group-board/`, metadata: { is_group_board: true } }
        ];
      }
      return [];
    });

    const accounts = [{ id: 11, username: 'chef_one' }, { id: 12, username: 'chef_two' }];
    const batchRes = await runMultiAccountBatchWorker(
      workerSql, accounts, { crawlMode: 'sharded_boards', workspaceIdInput: 2, personalBoardsOnly: true, maxPages: 10 },
      {
        syncCompetitorProfileFn: async () => ({ ok: true }),
        syncCompetitorBoardsFn: async () => ({ ok: true }),
        syncCompetitorPinsFn: async (_s, _id, u) => { createdSyncUsers.push(u); return { ok: true }; },
        syncCompetitorBoardPinsFn: async (_s, _id, _u, b) => { crawledBoards.push(b.board_id); return { ok: true }; },
        stampWatchlistCreatorSweepFn: async (_s, { username }) => { stampedUsers.push(username); return [{ id: 1 }]; }
      }
    );
    assert.equal(batchRes.accountsProcessed, 2);
    assert.deepEqual(createdSyncUsers, ['chef_one', 'chef_two']);
    assert.deepEqual(crawledBoards, ['b_11_p', 'b_12_p']);
    assert.deepEqual(stampedUsers, ['chef_one', 'chef_two']);
    assert.equal(workerSql.calls.some((c) => /phase1_runs/i.test(c.sql)), false);

    let pulseOptsSeen = null;
    await runMultiAccountBatchWorker(workerSql, accounts, { crawlMode: 'pulse_only', workspaceIdInput: 2 }, {
      runPhase1ABatchPulseFn: async (_s, accs, opts) => {
        pulseOptsSeen = { count: accs.length, ...opts };
        return { accountsProcessed: accs.length, flushedCount: accs.length, deadIds: new Set(), prunedCount: 0, boardsSyncedCount: accs.length };
      }
    });
    assert.equal(pulseOptsSeen.ownerLockedBoardsMeta, false);
    assert.equal(pulseOptsSeen.syncBoardsMetadata, true);
    assert.equal(pulseOptsSeen.concurrency, 2);
  });
});

describe('42-W1.2 — Bulk Keyword Sync Single-Dispatch (API + UI Client)', () => {
  it('POST /api/keywords/sync batches keyword_ids[] into 1 CSV dispatch and UI bulkSyncKeywords sends 1 request', async () => {
    const kwSql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES;
      if (/FROM keyword_folders[\s\S]*WHERE id =/i.test(q)) return [{ id: 42, workspace_id: 2, serp_crawl_enabled: true, serp_top_n: 50, metadata: {} }];
      if (/SELECT DISTINCT kfi\.keyword_id/i.test(q)) {
        const ids = vals.find((v) => Array.isArray(v)) || [];
        return ids.filter((id) => id !== 999).map((keyword_id) => ({ keyword_id }));
      }
      if (/FROM tracked_keywords tk/i.test(q)) {
        return [
          { id: 101, keyword: 'boho lamp', target_pin_count: 50 },
          { id: 102, keyword: 'rattan chair', target_pin_count: 25 },
          { id: 103, keyword: 'linen sofa', target_pin_count: 50 }
        ];
      }
      return [];
    });

    const app = await createPooledTestApp({ sql: kwSql, env: { GITHUB_TOKEN: 'ghp_w1_kw_token_123', GITHUB_OWNER: 'o', GITHUB_REPO: 'r' } });
    const dispatches = [];
    try {
      await withMockedGlobalFetch(async (_url, init) => {
        dispatches.push(JSON.parse(String(init?.body || '{}')));
        return new Response(null, { status: 204 });
      }, async () => {
        const okRes = await app.inject({
          method: 'POST', url: '/api/keywords/sync', headers: WS_HEADERS(2), remoteAddress: '127.0.0.43',
          payload: JSON.stringify({ keyword_ids: [101, 102, 103, 101], folder_id: 42, force: true, execution_mode: 'fleet' })
        });
        assert.equal(okRes.statusCode, 202, `Batch keyword sync failed: ${okRes.body}`);
        assert.equal(dispatches.length, 1);
        assert.equal(dispatches[0].inputs.target_keyword, '');
        assert.match(String(dispatches[0].inputs.intake_batch_id || ''), /^intake_ws_2_/);
        assert.equal(dispatches[0].inputs.folder_id, '42');
        assert.equal(okRes.json().dispatched_count, 3);
        assert.equal(okRes.json().skipped_count, 0);
        assert.deepEqual(okRes.json().keyword_ids, [101, 102, 103]);

        const foreignRes = await app.inject({
          method: 'POST', url: '/api/keywords/sync', headers: WS_HEADERS(2), remoteAddress: '127.0.0.44',
          payload: JSON.stringify({ keyword_ids: [101, 999], force: true })
        });
        assert.equal(foreignRes.statusCode, 404);

        const overCap = await app.inject({
          method: 'POST', url: '/api/keywords/sync', headers: WS_HEADERS(2), remoteAddress: '127.0.0.45',
          payload: JSON.stringify({ keyword_ids: Array.from({ length: 501 }, (_, i) => i + 1), force: true })
        });
        assert.equal(overCap.statusCode, 400);
        assert.equal(dispatches.length, 1);
      });
    } finally {
      await app.close();
    }

    const uiCalls = [];
    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT, cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('keywords').code, factoryExpr: 'keywordStudio()', pathname: '/campaigns/42/keywords',
      fetchImpl: async (url, opts = {}) => {
        const u = String(url);
        uiCalls.push({ url: u, method: String(opts.method || 'GET').toUpperCase(), body: opts.body ? JSON.parse(opts.body) : null });
        if (u.startsWith('/api/keywords/sync')) {
          return new Response(JSON.stringify({ success: true, accepted: true, dispatched_count: 3, skipped_count: 0 }), { status: 202, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({ success: true, keywords: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
    });
    rig.appInstance.activeFolderId = 42;
    rig.appInstance.selectedKeywordIds = [101, 102, 103];
    await rig.appInstance.bulkSyncKeywords();
    const syncCalls = uiCalls.filter((c) => c.url === '/api/keywords/sync');
    assert.equal(syncCalls.length, 1);
    assert.deepEqual(Array.from(syncCalls[0].body.keyword_ids), [101, 102, 103]);
    assert.equal(syncCalls[0].body.folder_id, 42);
    assert.equal(syncCalls[0].body.force, true);
  });
});

describe('42-W1.3 — 250 Zero-Cookie Ceilings, Cumulative Rank Offset & Partial-Page Guards', () => {
  it('uses page_size 250 on BoardsResource/BoardFeedResource/Newborn board_feed, keeps BaseSearchResource at 25, and fixes cumulative rank offsets', async () => {
    resetPinterestCircuitBreakerForTest();
    const captured = [];
    let boardsPage = 0;

    try {
      await withMockedGlobalFetch(async (url) => {
        const u = new URL(String(url));
        captured.push({ path: u.pathname, pageSize: JSON.parse(u.searchParams.get('data') || '{}')?.options?.page_size });
        if (u.pathname.includes('BoardsResource')) {
          boardsPage++;
          const payload = boardsPage === 1
            ? { bookmark: 'bm_empty_1', data: [{ id: '1001', type: 'board', name: 'Board 1', url: '/u/b1/' }] }
            : { bookmark: `bm_empty_${boardsPage + 1}`, data: [] };
          return new Response(JSON.stringify({ resource_response: payload }), { status: 200 });
        }
        return new Response(JSON.stringify({ resource_response: { bookmark: null, data: [{ id: '900000000001', title: 'Pin 1' }] } }), { status: 200 });
      }, async () => {
        const bRes = await fetchBoardsResource('speedchef', '', 10, { sleepMs: 0 });
        assert.equal(bRes.ok, true);
        assert.equal(bRes.boards.length, 1);
        assert.equal(boardsPage, 3);
        assert.equal((await fetchBoardFeedResource('1001', '/speedchef/b1/', null, '', {})).ok, true);
      });
    } finally {
      resetPinterestCircuitBreakerForTest();
    }

    assert.equal(captured.find((c) => c.path.includes('BoardsResource')).pageSize, 250);
    assert.equal(captured.find((c) => c.path.includes('BoardFeedResource')).pageSize, 250);

    const capturedRankBatches = [];
    const rankSql = createMockSql((q, vals) => {
      if (/FROM competitor_profiles/i.test(q)) return [{ id: 15, username: 'offsetchef' }];
      if (/jsonb_to_recordset/i.test(q)) {
        const jsonArg = vals.find((v) => typeof v === 'string' && v.trim().startsWith('['));
        if (jsonArg) capturedRankBatches.push(JSON.parse(jsonArg));
      }
      return [];
    });
    let feedCall = 0;
    const mkPins = (len, base) => Array.from({ length: len }, (_, i) => ({
      pin_id: String(base + i), title: `P${i + 1}`, save_count: 10, repin_count: 5, has_explicit_repins: true, is_hydrated: true
    }));
    const syncRes = await syncCompetitorBoardPins(rankSql, 15, 'offsetchef', { board_id: '5001', name: 'Big Board', url: '/offsetchef/big/' }, {
      usePidgets: false, useBoardFeed: true, maxPages: 10, fetchPinsBatchFromPidgetsFn: async () => new Map(),
      fetchBoardFeedFn: async () => {
        feedCall++;
        if (feedCall === 1) return { ok: true, pins: mkPins(120, 700000000001), nextBookmark: 'bm2' };
        if (feedCall === 2) return { ok: true, pins: mkPins(80, 700000000201), nextBookmark: 'bm3' };
        return { ok: true, pins: [], nextBookmark: `bm_loop_${feedCall}` };
      }
    });
    assert.equal(syncRes.total_fetched, 200);
    assert.equal(feedCall, 4);
    const persistedRanks = capturedRankBatches.flat().map((r) => r.rank_position).filter((n) => Number.isFinite(n));
    assert.deepEqual([persistedRanks[0], persistedRanks[119], persistedRanks[120], persistedRanks[199]], [1, 120, 121, 200]);

    let nbFeedPage = 0;
    const nbSizes = [];
    const nbFeedRes = await harvestBoardFeedSurface({
      requestJson: async (url) => {
        nbFeedPage++;
        nbSizes.push(JSON.parse(new URL(url).searchParams.get('data')).options.page_size);
        const start = (nbFeedPage - 1) * 100;
        return { ok: true, data: { resource_response: { bookmark: `nb_${nbFeedPage + 1}`, data: Array.from({ length: 100 }, (_, i) => ({ id: String(800000000001 + start + i), title: `NB ${start + i}` })) } } };
      }
    }, { board_id: '777', url: '/u/fresh/' }, { targetPins: 400 });
    assert.equal(nbFeedRes.ok, true);
    assert.equal(nbFeedRes.pins.length, 400);
    assert.equal(nbFeedRes.pages_fetched, 4);
    assert.ok(nbSizes.every((ps) => ps === 250));

    const searchSizes = [];
    await harvestFreshBoardsSurface({
      requestJson: async (url) => { searchSizes.push(JSON.parse(new URL(url).searchParams.get('data')).options.page_size); return { ok: true, data: { resource_response: { data: [] } } }; }
    }, 'garlic pasta', { maxPages: 1 });
    assert.deepEqual(searchSizes, [25]);

    assert.equal(DEFAULT_NEWBORN_SETTINGS.discovery.surfaces.board_feed.page_size, 250);
    assert.equal(DEFAULT_NEWBORN_SETTINGS.discovery.surfaces.fresh_boards.max_boards_per_keyword, 5);
    assert.equal('max_queries_per_run' in DEFAULT_NEWBORN_SETTINGS.discovery, false);
    assert.equal('max_pin_hydrations_per_run' in DEFAULT_NEWBORN_SETTINGS.discovery.hydration, false);
    const norm = normalizeNewbornSettings({ discovery: { surfaces: { board_feed: { page_size: 250 }, pin_serp_capsules: { page_size: 250 }, ideas_feeds: { page_size: 250 } } } });
    assert.deepEqual([norm.discovery.surfaces.board_feed.page_size, norm.discovery.surfaces.pin_serp_capsules.page_size, norm.discovery.surfaces.ideas_feeds.page_size], [250, 25, 25]);
  });
});

describe('42-W1.4 — Owner-Locked Nightly Board Sync Quota Rule', () => {
  it('excludes serp_auto creators in nightly Phase 1A via bare ww.is_paused = FALSE while allowing manual targeted pulses', async () => {
    const gateSql = createMockSql((q) => (/FROM public\.competitor_profiles cp/i.test(q) && /workspace_watchlist ww/i.test(q) ? [{ id: 1 }, { id: 2 }] : []));
    const accounts = [
      { id: 1, username: 'watchlisted_chef', monthly_reach: 10000, profile_views: 20000 },
      { id: 2, username: 'fullsweep_folder_chef', monthly_reach: 10000, profile_views: 20000 },
      { id: 3, username: 'serp_auto_only_chef', monthly_reach: 10000, profile_views: 20000 }
    ];
    const nightlySynced = [];
    const nightlyRes = await runPhase1ABatchPulse(gateSql, accounts, {
      skipJitter: true, workspaceId: 2,
      fetchUserResourceFn: async () => ({ ok: true, monthly_reach: 12000, profile_views: 25000, total_pins: 50, total_boards: 5 }),
      flushProfilesFn: async () => {},
      syncBoardsMetadataFn: async (_s, { competitorId }) => { nightlySynced.push(competitorId); return { ok: true }; }
    });
    const gateQuery = gateSql.calls.find((c) => /FROM public\.competitor_profiles cp/i.test(c.sql))?.sql || '';
    assert.match(gateQuery, /ww\.is_paused\s*=\s*FALSE/i);
    assert.equal(/COALESCE\(\s*ww\.is_paused/i.test(gateQuery), false);
    assert.match(gateQuery, /fci\.tracking_mode\s*=\s*'full_sweep'/i);
    assert.equal(/LOWER\s*\(\s*COALESCE\s*\(\s*fci\.tracking_mode/i.test(gateQuery), false);
    assert.deepEqual(nightlySynced.sort((a, b) => a - b), [1, 2]);
    assert.equal(nightlyRes.boardsSyncedCount, 2);
    assert.equal(nightlyRes.skippedBoardsCount, 1);

    const manualSynced = [];
    const manualRes = await runPhase1ABatchPulse(gateSql, accounts, {
      skipJitter: true, ownerLockedBoardsMeta: false,
      fetchUserResourceFn: async () => ({ ok: true, monthly_reach: 12000, profile_views: 25000, total_pins: 50, total_boards: 5 }),
      flushProfilesFn: async () => {},
      syncBoardsMetadataFn: async (_s, { competitorId }) => { manualSynced.push(competitorId); return { ok: true }; }
    });
    assert.deepEqual(manualSynced.sort((a, b) => a - b), [1, 2, 3]);
    assert.equal(manualRes.boardsSyncedCount, 3);
    assert.equal(manualRes.skippedBoardsCount, 0);
  });
});

describe('42-W1.5 — RSS www Degradation Isolation Across Multi-Board Pidgets Fan-Out', () => {
  it('isolates www RSS 429 on Board #1, disables RSS for Boards #2-3, keeps pidgets breaker closed, and persists Pidgets pins for all 3 boards', async () => {
    resetPinterestCircuitBreakerForTest();
    const boards = [
      { board_id: 'b1', name: 'Board One', url: '/isochef/board-one/', pin_count: 10, section_count: 1 },
      { board_id: 'b2', name: 'Board Two', url: '/isochef/board-two/', pin_count: 10, section_count: 1 },
      { board_id: 'b3', name: 'Board Three', url: '/isochef/board-three/', pin_count: 10, section_count: 1 }
    ];
    const isoSql = createMockSql((q) => (/FROM competitor_boards/i.test(q) ? boards : (/FROM competitor_profiles/i.test(q) ? [{ id: 77, username: 'isochef' }] : [])));
    let rssCalls = 0, sectionsCalls = 0, boardFeedCalls = 0;
    const pidgetsSlugs = [];
    try {
      const fanoutRes = await syncAllCompetitorBoardPins(isoSql, 77, 'isochef', {
        concurrency: 1, syncBoardsFirst: false, usePidgets: true, useBoardFeed: true,
        fetchBoardPinsPidgetsFn: async (_u, slug) => {
          pidgetsSlugs.push(slug);
          return { ok: true, pins: [{ pin_id: String(750000000000 + pidgetsSlugs.length), title: `Pidgets ${slug}`, save_count: 250, repin_count: 80, has_explicit_repins: true, is_hydrated: true }] };
        },
        fetchBoardRssPubDatesFn: async () => { rssCalls++; return { ok: false, status: 429, error: 'HTTP 429 RSS rate limit', pubDatesByPinId: new Map() }; },
        fetchBoardSectionsFn: async () => { sectionsCalls++; return { ok: true, sections: [] }; },
        fetchBoardFeedFn: async () => { boardFeedCalls++; return { ok: true, pins: [], nextBookmark: null }; }
      });
      assert.equal(fanoutRes.ok, true);
      assert.equal(fanoutRes.boards_crawled, 3);
      assert.equal(fanoutRes.total_pins_ingested, 3);
      assert.deepEqual(pidgetsSlugs, ['board-one', 'board-two', 'board-three']);
      assert.equal(rssCalls, 1);
      assert.equal(sectionsCalls, 0);
      assert.equal(boardFeedCalls, 0);
      assert.equal((await checkPinterestCircuitBreaker({}, 'www'))?.active, true);
      assert.equal(await checkPinterestCircuitBreaker({}, 'pidgets'), null);
    } finally {
      resetPinterestCircuitBreakerForTest();
    }
  });
});
