/**
 * tests/19-phase-b-api-consolidation.test.mjs
 *
 * Phase B API Consolidation, Uniform Envelope, DB-Gate Hardening,
 * Unified Creator Crawl Dispatch, and 41-Route Retirement Behavioral Suite.
 * Strictly zero filesystem reads (`node:fs` absent).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { apiOk, apiError, jsonResponse } from '../src/http/security-and-response.mjs';
import { buildOkResponseSchema } from '../src/routes/schemas/shared-primitives.mjs';
import { normalizeCreatorCrawlMode, parseTargetBoardsInput } from '../src/routes/creators-dispatch-helpers.mjs';
import { parseTargetBoardsTokens, matchesTargetBoard } from '../src/domain/board-matcher.mjs';
import { runSingleAccountSwarm } from '../scripts/lib/creator-velocity-swarm.mjs';
import {
  TEST_API_KEY,
  createMockSql,
  makeTestApp,
  withMockedGlobalFetch
} from './helpers/mock-harness.mjs';

const WORKSPACES_FIXTURE = [
  { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
  { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
];

const WS_HEADERS = (wid = 1) => ({
  'x-api-key': TEST_API_KEY,
  'x-workspace-id': String(wid),
  'content-type': 'application/json'
});

describe('19. Phase B — Uniform Response/Error Envelope & DB-Gate Hardening', () => {
  it('apiOk and apiError enforce uniform { success, error, message } envelopes with zero stray ok and secret redaction', () => {
    const makeReply = () => {
      const state = { status: 200, headers: {}, payload: null };
      const reply = {
        code(s) { state.status = s; return reply; },
        header(k, v) { state.headers[String(k).toLowerCase()] = v; return reply; },
        type(t) { state.headers['content-type'] = t; return reply; },
        send(p) { state.payload = p; return reply; }
      };
      return { reply, state };
    };

    const okRec = makeReply();
    apiOk({ ok: true, items: [1, 2], count: 2 }, 200, 0, { 'X-Custom': 'yes' }, okRec.reply);
    assert.equal(okRec.state.status, 200);
    assert.equal(okRec.state.headers['x-custom'], 'yes');
    assert.equal(okRec.state.payload.success, true);
    assert.equal(okRec.state.payload.ok, undefined);
    assert.deepEqual(okRec.state.payload.items, [1, 2]);

    const errRec = makeReply();
    apiError('BAD_REQUEST', 'Secret ghp_abcdefghijklmnopqrstuvwxyz0123456789 leaked', 400, { ok: false, field: 'token' }, null, errRec.reply);
    assert.equal(errRec.state.status, 400);
    assert.equal(errRec.state.payload.success, false);
    assert.equal(errRec.state.payload.ok, undefined);
    assert.equal(errRec.state.payload.error, 'BAD_REQUEST');
    assert.equal(errRec.state.payload.field, 'token');
    assert.equal(errRec.state.payload.message.includes('ghp_'), false, 'apiError must redact secrets');

    // Legacy prose in `error` is normalized to <UPPER_SNAKE_CODE> and preserved in `message`
    const proseRec = makeReply();
    jsonResponse({ error: 'Valid folder ID is required' }, 400, 0, null, proseRec.reply);
    assert.equal(proseRec.state.payload.error, 'BAD_REQUEST');
    assert.equal(proseRec.state.payload.message, 'Valid folder ID is required');
    const dbRec = makeReply();
    jsonResponse({ error: 'Database unavailable' }, 503, 0, null, dbRec.reply);
    assert.equal(dbRec.state.payload.error, 'DB_UNAVAILABLE');
    assert.equal(dbRec.state.payload.message, 'Database unavailable');
    const apiProseRec = makeReply();
    apiError('Upstream HTTP 502 from Pinterest', '', 502, null, null, apiProseRec.reply);
    assert.equal(apiProseRec.state.payload.error, 'BAD_GATEWAY');
    assert.equal(apiProseRec.state.payload.message, 'Upstream HTTP 502 from Pinterest');

    // buildOkResponseSchema covers all 8 standard error status codes
    const builtResponses = buildOkResponseSchema({ type: 'object', properties: { success: { type: 'boolean' } } }).schema.response;
    for (const st of [400, 401, 403, 404, 409, 429, 500, 503]) {
      assert.ok(builtResponses[st], `Missing error schema for ${st}`);
      assert.equal(builtResponses[st].properties.success.type, 'boolean');
    }
  });

  it('enforces 503 DB_UNAVAILABLE on DB-gated routes (/api/boards/:id/sections, /api/creators/:u/latest-pins, POST /api/workspaces) while keeping GET /api/workspaces and /api/health uniform', async () => {
    const appNoDb = makeTestApp({ sql: null });
    try {
      const health = await appNoDb.inject({ method: 'GET', url: '/api/health' });
      assert.equal(health.statusCode, 200);
      assert.equal(health.json().success, true);
      assert.equal(health.json().ok, undefined);

      const wsList = await appNoDb.inject({ method: 'GET', url: '/api/workspaces', headers: WS_HEADERS(1) });
      assert.equal(wsList.statusCode, 200);
      assert.equal(wsList.json().success, true);
      assert.equal(wsList.json().ok, undefined);

      for (const req of [
        { method: 'POST', url: '/api/workspaces', payload: JSON.stringify({ name: 'New WS' }) },
        { method: 'GET', url: '/api/boards/123456789012/sections' },
        { method: 'GET', url: '/api/creators/test_creator/latest-pins' }
      ]) {
        const res = await appNoDb.inject({ ...req, headers: WS_HEADERS(1) });
        assert.equal(res.statusCode, 503, `${req.method} ${req.url} must return 503 without DB`);
        const body = res.json();
        assert.equal(body.success, false);
        assert.equal(body.ok, undefined);
        assert.equal(body.error, 'DB_UNAVAILABLE');
        assert.equal(typeof body.message, 'string');
      }
    } finally {
      await appNoDb.close();
    }

    const appDownDb = makeTestApp({
      sql: createMockSql(() => Promise.reject(new Error('db_down'))),
      env: { DATABASE_URL: 'postgres://127.0.0.1:5432/test_offline' }
    });
    try {
      const degraded = await appDownDb.inject({ method: 'GET', url: '/api/health' });
      assert.equal(degraded.statusCode, 503);
      assert.equal(degraded.json().success, false);
      assert.equal(degraded.json().ok, undefined);
      assert.equal(degraded.json().status, 'degraded');
      assert.equal(degraded.json().error, 'DB_UNAVAILABLE');

      const degradedAuth = await appDownDb.inject({ method: 'GET', url: '/api/health', headers: WS_HEADERS(1) });
      assert.equal(degradedAuth.statusCode, 503);
      assert.equal(degradedAuth.json().success, false);
      assert.equal(degradedAuth.json().error, 'DB_UNAVAILABLE');
      assert.equal(degradedAuth.json().message, 'db_down');
    } finally {
      await appDownDb.close();
    }
  });

  it('returns uniform { success } envelopes (zero top-level ok) across health, urls, pins, boards/sections, latest-pins, and domains', async () => {
    const sql = createMockSql((q) => {
      if (/^\s*SELECT 1\b/i.test(q)) return [{ '?column?': 1 }];
      if (/FROM workspaces/i.test(q)) return WORKSPACES_FIXTURE;
      if (/WITH target AS|WITH creator_workspaces|BOOL_OR\(wid/i.test(q)) return [{ id: 10, username: 'test_creator', owned: true, other_workspace_count: 0, has_full_sweep: true }];
      if (/FROM competitor_boards/i.test(q)) return [{ id: 1, board_id: '123456789012', competitor_id: 10, username: 'test_creator' }];
      if (/FROM competitor_profiles/i.test(q)) return [{ id: 10, username: 'test_creator', has_full_sweep: true }];
      if (/FROM universal_master_pins/i.test(q)) return [];
      return [];
    });
    const app = makeTestApp({ sql });
    try {
      await withMockedGlobalFetch(async (url) => {
        const u = String(url);
        if (u.includes('BoardSectionsResource')) {
          return new Response(JSON.stringify({ resource_response: { data: [{ id: 'sec1', title: 'Dinner', pin_count: 12 }] } }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (u.includes('widgets.pinterest.com')) {
          return new Response(JSON.stringify({ data: { user: { username: 'test_creator' }, pins: [{ id: '900000000001', description: 'Pin' }] } }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });
      }, async () => {
        const health = await app.inject({ method: 'GET', url: '/api/health' });
        assert.equal(health.statusCode, 200);
        assert.equal(health.json().success, true);
        assert.equal(health.json().ok, undefined);

        const badPin = await app.inject({ method: 'GET', url: '/api/pins/not-a-snowflake', headers: WS_HEADERS(1) });
        assert.equal(badPin.statusCode, 400);
        assert.equal(badPin.json().success, false);
        assert.equal(badPin.json().ok, undefined);
        assert.match(badPin.json().message, /numeric Snowflake, 10-30 digits/);

        const badShortlink = await app.inject({ method: 'GET', url: '/api/pins/resolve-shortlink', headers: WS_HEADERS(1) });
        assert.equal(badShortlink.statusCode, 400);
        assert.equal(badShortlink.json().success, false);
        assert.equal(badShortlink.json().ok, undefined);

        const badUrl = await app.inject({ method: 'GET', url: '/api/urls/global-saves', headers: WS_HEADERS(1) });
        assert.equal(badUrl.statusCode, 400);
        assert.equal(badUrl.json().success, false);
        assert.equal(badUrl.json().ok, undefined);

        const emptyBatch = await app.inject({ method: 'POST', url: '/api/urls/batch-global-saves', headers: WS_HEADERS(1), payload: JSON.stringify({}) });
        assert.equal(emptyBatch.statusCode, 200);
        assert.equal(emptyBatch.json().success, true);
        assert.equal(emptyBatch.json().ok, undefined);

        const sections = await app.inject({ method: 'GET', url: '/api/boards/123456789012/sections', headers: WS_HEADERS(1) });
        assert.equal(sections.statusCode, 200);
        assert.equal(sections.json().success, true);
        assert.equal(sections.json().ok, undefined);

        const latest = await app.inject({ method: 'GET', url: '/api/creators/test_creator/latest-pins', headers: WS_HEADERS(1) });
        assert.equal(latest.statusCode, 200);
        assert.equal(latest.json().success, true);
        assert.equal(latest.json().ok, undefined);
      });
    } finally {
      await app.close();
    }
  });
});

describe('19. Phase B — Unified POST /api/creators/dispatch-crawl & Swarm Target Boards', () => {
  it('normalizes semantic crawl_mode aliases, encodes delimiter-safe JSON array target_boards, and enforces full_sweep gating + upgrade', async () => {
    for (const [input, expected] of [
      ['all_pins', 'sharded_boards'], ['full_sweep', 'sharded_boards'], ['single_board', 'sharded_boards'],
      ['multi_board', 'sharded_boards'], ['selected_boards', 'sharded_boards'], ['sharded_boards', 'sharded_boards'],
      ['metrics_only', 'pulse_only'], ['pulse_only', 'pulse_only'], ['discovery', 'discovery'], ['refresh', 'refresh']
    ]) {
      const norm = normalizeCreatorCrawlMode({ crawl_mode: input });
      assert.equal(norm.ok, true);
      assert.equal(norm.crawlMode, expected, `normalizeCreatorCrawlMode(${input})`);
    }
    const parsedBoards = parseTargetBoardsInput({ board_slugs: ['Summer, Fall', 'Quick & Easy'] });
    assert.equal(parsedBoards.ok, true);
    assert.equal(parsedBoards.hasTargetBoards, true);
    assert.deepEqual(JSON.parse(parsedBoards.serialized), ['Summer, Fall', 'Quick & Easy']);

    let ws2FullSweep = false;
    const dispatched = [];
    const sql = createMockSql((q) => {
      if (/FROM workspaces/i.test(q)) return WORKSPACES_FIXTURE;
      if (/INSERT INTO workspace_watchlist/i.test(q)) {
        ws2FullSweep = true;
        return [{ id: 1, sweep_mode: 'full_sweep' }];
      }
      if (/creator_workspaces|BOOL_OR\(wid/i.test(q)) {
        return [{ id: 201, username: 'chef_two', owned: true, other_workspace_count: 0, has_full_sweep: ws2FullSweep }];
      }
      if (/FROM competitor_profiles/i.test(q)) return [{ id: 201, username: 'chef_two', has_full_sweep: ws2FullSweep }];
      return [];
    });
    const app = makeTestApp({ sql, env: { GITHUB_TOKEN: 'ghp_valid_phase_b_token', GITHUB_REPOSITORY: 'owner/repo' } });
    try {
      await withMockedGlobalFetch(async (_url, init) => {
        dispatched.push(JSON.parse(init.body));
        return new Response(null, { status: 204 });
      }, async () => {
        // 1. metrics_only creator can run metrics_only -> pulse_only (202)
        const pulseRes = await app.inject({ method: 'POST', url: '/api/creators/dispatch-crawl', headers: WS_HEADERS(2), payload: JSON.stringify({ competitor_id: 201, crawl_mode: 'metrics_only' }) });
        assert.equal(pulseRes.statusCode, 202);
        assert.equal(pulseRes.json().success, true);
        assert.equal(pulseRes.json().ok, undefined);
        assert.equal(dispatched.at(-1).inputs.crawl_mode, 'pulse_only');
        assert.equal(dispatched.at(-1).inputs.personal_boards_only, 'true');

        // 2. metrics_only creator blocked with 403 FULL_SWEEP_REQUIRED on single_board without upgrade
        const blockedRes = await app.inject({ method: 'POST', url: '/api/creators/dispatch-crawl', headers: WS_HEADERS(2), payload: JSON.stringify({ competitor_id: 201, crawl_mode: 'single_board', target_boards: ['Summer, Fall'] }) });
        assert.equal(blockedRes.statusCode, 403);
        assert.equal(blockedRes.json().success, false);
        assert.equal(blockedRes.json().error, 'FULL_SWEEP_REQUIRED');
        assert.equal(dispatched.length, 1);

        // 3. upgrade_to_full_sweep: true upgrades watchlist and dispatches JSON array target_boards + personal_boards_only=false
        const upgradedRes = await app.inject({ method: 'POST', url: '/api/creators/dispatch-crawl', headers: WS_HEADERS(2), payload: JSON.stringify({ competitor_id: 201, crawl_mode: 'multi_board', board_slugs: ['Summer, Fall', 'Winter Recipes'], upgrade_to_full_sweep: true }) });
        assert.equal(upgradedRes.statusCode, 202);
        assert.equal(ws2FullSweep, true);
        const lastInputs = dispatched.at(-1).inputs;
        assert.equal(lastInputs.crawl_mode, 'sharded_boards');
        assert.equal(lastInputs.personal_boards_only, 'false');
        assert.deepEqual(JSON.parse(lastInputs.target_boards), ['Summer, Fall', 'Winter Recipes']);
      });
    } finally {
      await app.close();
    }
  });

  it('parseTargetBoardsTokens & runSingleAccountSwarm match comma-named JSON boards and protect next_sweep_at on targeted board crawls', async () => {
    const jsonTargets = JSON.stringify(['Summer, Fall', 'Pasta']);
    assert.deepEqual(parseTargetBoardsTokens(jsonTargets), ['Summer, Fall', 'Pasta']);
    assert.deepEqual(parseTargetBoardsTokens('dinner, lunch'), ['dinner', 'lunch']);
    assert.equal(matchesTargetBoard({ name: 'Summer, Fall', board_id: 'b1', url: '/chef/summer-fall/' }, jsonTargets), true);
    assert.equal(matchesTargetBoard({ name: 'Summer', board_id: 'b2', url: '/chef/summer/' }, jsonTargets), false);

    const makeSwarmSql = () => createMockSql((q) => {
      if (/FROM competitor_profiles/i.test(q)) return [{ id: 10, username: 'chef_swarm', metadata: {} }];
      if (/FROM competitor_boards/i.test(q)) {
        return [
          { board_id: 'b1', name: 'Summer, Fall', url: '/chef_swarm/summer-fall/', pin_count: 5, metadata: {} },
          { board_id: 'b2', name: 'Other Board', url: '/chef_swarm/other-board/', pin_count: 5, metadata: {} }
        ];
      }
      return [];
    });

    const makeSwarmHooks = (onBoard, onStamp) => ({
      syncCompetitorProfileFn: async () => ({ ok: true, profile: { id: 10, username: 'chef_swarm' } }),
      syncCompetitorBoardsFn: async () => ({ ok: true, boards: [] }),
      syncCompetitorPinsFn: async () => ({ ok: true, pins: [] }),
      syncCompetitorBoardPinsFn: async (_sql, _id, _user, board) => { if (onBoard) onBoard(board); return { ok: true, pins: [] }; },
      stampWatchlistCreatorSweepFn: async () => { onStamp(); }
    });
    const targetedCrawledBoards = [];
    let targetedStampCalls = 0;
    await runSingleAccountSwarm(
      makeSwarmSql(),
      { targetAccountInput: 'chef_swarm', accountIdInput: 10, workspaceIdInput: 1, crawlMode: 'sharded_boards', targetBoardsInput: jsonTargets, workerIndex: 0, workerTotal: 1 },
      makeSwarmHooks((b) => targetedCrawledBoards.push(b.name), () => { targetedStampCalls++; })
    );
    assert.deepEqual(targetedCrawledBoards, ['Summer, Fall']);
    assert.equal(targetedStampCalls, 0, 'Targeted single/multi-board crawls must NEVER stamp next_sweep_at');

    let fullSweepStampCalls = 0;
    await runSingleAccountSwarm(
      makeSwarmSql(),
      { targetAccountInput: 'chef_swarm', accountIdInput: 10, workspaceIdInput: 1, crawlMode: 'sharded_boards', targetBoardsInput: '', workerIndex: 0, workerTotal: 1 },
      makeSwarmHooks(null, () => { fullSweepStampCalls++; })
    );
    assert.equal(fullSweepStampCalls, 1, 'Full sweep crawl must stamp next_sweep_at');
  });

  it('execution_mode: direct with board_ids matches competitor_boards by board_id and runs syncCompetitorBoardPins (not metadata-only)', async () => {
    const fetchedUrls = [];
    const sql = createMockSql((q) => {
      if (/FROM workspaces/i.test(q)) return WORKSPACES_FIXTURE;
      if (/WITH target AS|WITH creator_workspaces|BOOL_OR\(wid/i.test(q)) {
        return [{ id: 201, username: 'chef_two', owned: true, other_workspace_count: 0, has_full_sweep: true }];
      }
      if (/FROM competitor_profiles/i.test(q)) return [{ id: 201, username: 'chef_two', has_full_sweep: true }];
      if (/FROM competitor_boards/i.test(q)) {
        return [{ board_id: '1234567890', name: 'Dinner Recipes', url: '/chef_two/dinner-recipes/', pin_count: 10, follower_count: 5, metadata: {} }];
      }
      if (/jsonb_to_recordset/i.test(q)) return [{ pin_id: '900000000111', inserted: true }];
      return [];
    });
    const app = makeTestApp({ sql });
    try {
      await withMockedGlobalFetch(async (url) => {
        const u = String(url);
        fetchedUrls.push(u);
        if (u.includes('widgets.pinterest.com/v3/pidgets/boards/')) {
          return new Response(JSON.stringify({ status: 'success', data: { pins: [{ id: '900000000111', description: 'Quick Pasta', repin_count: 45, aggregated_pin_data: { aggregated_stats: { saves: 120 } }, images: { '564x': { url: 'https://i.pinimg.com/564x/a.jpg' } } }] } }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (u.includes('BoardFeedResource')) return new Response(JSON.stringify({ resource_response: { data: [], bookmark: '-end-' } }), { status: 200, headers: { 'content-type': 'application/json' } });
        if (u.includes('BoardSectionsResource')) return new Response(JSON.stringify({ resource_response: { data: [] } }), { status: 200, headers: { 'content-type': 'application/json' } });
        if (u.includes('.rss')) return new Response('<rss><channel></channel></rss>', { status: 200, headers: { 'content-type': 'application/xml' } });
        return new Response(JSON.stringify({ status: 'success', data: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }, async () => {
        const res = await app.inject({ method: 'POST', url: '/api/creators/dispatch-crawl', headers: WS_HEADERS(2), payload: JSON.stringify({ competitor_id: 201, board_ids: ['1234567890'], execution_mode: 'direct', max_pages: 1 }) });
        assert.equal(res.statusCode, 200, `Expected 200 direct board crawl, got ${res.statusCode}: ${res.body}`);
        const body = res.json();
        assert.equal(body.success, true);
        assert.equal(body.execution_mode, 'direct');
        assert.equal(body.boards_crawled, 1);
        assert.equal(body.board.board_id, '1234567890');
        assert.ok(body.total_pins_ingested >= 1, `Expected pins ingested via syncCompetitorBoardPins, got ${body.total_pins_ingested}`);
        assert.ok(fetchedUrls.some((u) => u.includes('pidgets/boards/chef_two/dinner-recipes')), 'Must invoke board pin harvest via slug resolved from board_id');
        assert.ok(sql.calls.some((c) => /jsonb_to_recordset/i.test(c.sql)), 'syncCompetitorBoardPins must persist harvested pins');
      });
    } finally {
      await app.close();
    }
  });
});

describe('19. Phase B + E1 — All 44 Retired Routes Closed (41 Phase-B + 3 Phase-E1 Legacy Dossier Routes)', () => {
  it('returns 404/405 uniform error envelopes across all 44 retired Phase-B and Phase-E1 endpoints', async () => {
    const sql = createMockSql((q) => {
      if (/FROM workspaces/i.test(q)) return WORKSPACES_FIXTURE;
      if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-01-01T00:00:00.000Z' }];
      if (/FROM keyword_folders/i.test(q)) return [{ id: 20, workspace_id: 1, name: 'F1', metadata: {} }];
      if (/FROM workspace_newborn_pins/i.test(q)) return [{ pin_id: '900000000001', workspace_id: 1, stage: 'discovered', metadata: {} }];
      if (/FROM universal_master_pins/i.test(q)) return [{ pin_id: '900000000001', title: 'Test Pin', save_count: 10, metadata: {} }];
      return [];
    });
    const app = makeTestApp({ sql });
    try {
      const retiredCases = [
        ['POST', '/api/internal/ingest', [404]],
        ['GET', '/api/internal/queue', [404]],
        ['POST', '/api/creators/full-sweep', [404]],
        ['POST', '/api/creators/quick-pulse', [404]],
        ['POST', '/api/creators/deep-harvest', [404]],
        ['POST', '/api/creators/sync', [404]],
        ['POST', '/api/creators/sync-boards', [404]],
        ['POST', '/api/creators/sync-pins', [404]],
        ['POST', '/api/creators/fast-refresh', [404]],
        ['POST', '/api/creators/audit-sweep', [404]],
        ['POST', '/api/creators/board-detail', [405]],
        ['POST', '/api/creators/board-detail/sync', [404]],
        ['GET', '/api/creators/pins', [404]],
        ['DELETE', '/api/creators/pin-snapshot', [404]],
        ['POST', '/api/creators/related-pins/harvest-live', [404]],
        ['POST', '/api/domains/refresh', [404]],
        ['GET', '/api/folders/20/raw-visual-crossover', [404]],
        ['POST', '/api/folders/items', [404]],
        ['DELETE', '/api/folders/items', [404]],
        ['DELETE', '/api/folders/20/items', [405]],
        ['DELETE', '/api/folders/20/creators', [405]],
        ['DELETE', '/api/folders/20/tracked-pins', [405]],
        ['DELETE', '/api/folders/20/pin-graph-seeds', [405]],
        ['POST', '/api/folders/20/pin-graph-seeds/dispatch', [404]],
        ['PUT', '/api/folders', [405]],
        ['PATCH', '/api/folders', [405]],
        ['PUT', '/api/folders/20', [405]],
        ['DELETE', '/api/folders', [405]],
        ['POST', '/api/keywords/trends', [405]],
        ['POST', '/api/keywords/visual-search/seed-deep', [404]],
        ['GET', '/api/newborn', [404]],
        ['PUT', '/api/newborn/settings', [404]],
        ['POST', '/api/newborn/runs/clear-empty', [404]],
        ['POST', '/api/newborn/runs/bulk-delete', [404]],
        ['DELETE', '/api/pins/900000000001/serp-positions', [404]],
        ['DELETE', '/api/pins/900000000001/daily-metrics', [404]],
        ['DELETE', '/api/pins/900000000001/daily-metrics/2026-01-01', [404]],
        ['PUT', '/api/workspaces/settings', [405]],
        ['POST', '/api/workspaces/settings', [405]],
        ['PUT', '/api/workspaces/cookie', [405]],
        ['PUT', '/api/workspaces/1', [405]]
      ];
      assert.equal(retiredCases.length, 41, 'All 41 Phase-B retired routes must be explicitly verified');
      for (const [method, url, allowedStatuses] of retiredCases) {
        const res = await app.inject({
          method,
          url,
          headers: WS_HEADERS(1),
          ...(method === 'GET' || method === 'DELETE' ? {} : { payload: JSON.stringify({}) })
        });
        assert.ok(allowedStatuses.includes(res.statusCode), `${method} ${url} expected ${allowedStatuses.join('/')}, got ${res.statusCode}`);
        const body = res.json();
        assert.equal(body.success, false, `${method} ${url} must emit success: false`);
        assert.equal(body.ok, undefined, `${method} ${url} must not emit top-level ok`);
        assert.match(String(body.error || ''), /^[A-Z][A-Z0-9_]*$/, `${method} ${url} error must be UPPER_SNAKE_CODE`);
      }

      // Canonical DELETE /api/folders/:id/creators/:cid rejects malformed numeric IDs with 400 and skips unowned handles safely
      for (const badCid of ['0', '-5', '01']) {
        const r = await app.inject({ method: 'DELETE', url: `/api/folders/20/creators/${badCid}`, headers: WS_HEADERS(1) });
        assert.equal(r.statusCode, 400, `DELETE /api/folders/20/creators/${badCid} must reject malformed numeric ID`);
      }
      const u1 = await app.inject({ method: 'DELETE', url: '/api/folders/20/creators/unowned_handle_a', headers: WS_HEADERS(1) });
      const u2 = await app.inject({ method: 'DELETE', url: '/api/folders/20/creators/unowned_handle_b', headers: WS_HEADERS(1) });
      assert.equal(u1.statusCode, 200);
      assert.equal(u1.body, u2.body);

      // Verify the final 3 legacy Pin Dossier read routes are retired in Phase E1 + 6 Stage B retired API routes & 2 SSR redirects
      const retiredPhaseE1Cases = [
        ['GET', '/api/keywords/pins/dossier?pin_id=900000000001', [404]],
        ['GET', '/api/keywords/pins/trajectory?pin_id=900000000001', [404]],
        ['GET', '/api/newborn/candidates/900000000001', [404]],
        ['GET', '/api/keywords/pins?keyword_id=1', [404]],
        ['POST', '/api/creators/status', [404]],
        ['POST', '/api/folders/20/creators/bulk-pulse-track', [405]],
        ['POST', '/api/folders/20/creators/bulk-remove', [405]],
        ['GET', '/api/newborn/crossover', [404]],
        ['POST', '/api/newborn/settings/reset', [404]]
      ];
      for (const [method, url, allowedStatuses] of retiredPhaseE1Cases) {
        const res = await app.inject({
          method,
          url,
          headers: WS_HEADERS(1),
          ...(method === 'GET' ? {} : { payload: JSON.stringify({}) })
        });
        assert.ok(allowedStatuses.includes(res.statusCode), `Retired route ${method} ${url} expected ${allowedStatuses.join('/')}, got ${res.statusCode}`);
        const body = res.json();
        assert.equal(body.success, false, `Retired route ${url} must emit success: false`);
        assert.match(String(body.error || ''), /^[A-Z][A-Z0-9_]*$/, `Retired route ${url} error must be UPPER_SNAKE_CODE`);
      }
      for (const legacyPath of ['/chef/pin/900000000001', '/chef/pins/900000000001']) {
        const res = await app.inject({ method: 'GET', url: legacyPath, headers: WS_HEADERS(1) });
        assert.equal(res.statusCode, 404, `Legacy SSR redirect ${legacyPath} must return 404`);
      }

      // Wave 2.0-A: All 8 retired endpoints must return 404 with uniform { success: false, error: 'NOT_FOUND' }
      const retiredWave2aCases = [
        ['GET', '/api/creators/related-pins/seeds'],
        ['POST', '/api/creators/related-pins/seeds'],
        ['DELETE', '/api/creators/related-pins/seeds'],
        ['GET', '/api/creators/related-pins/intersections'],
        ['POST', '/api/creators/related-pins/dispatch-workflow'],
        ['POST', '/api/folders/20/tracked-pins/sync-top-n'],
        ['GET', '/api/newborn/settings'],
        ['PATCH', '/api/newborn/settings']
      ];
      assert.equal(retiredWave2aCases.length, 8);
      for (const [method, url] of retiredWave2aCases) {
        const res = await app.inject({
          method,
          url,
          headers: WS_HEADERS(1),
          ...(method === 'GET' || method === 'DELETE' ? {} : { payload: JSON.stringify({}) })
        });
        assert.equal(res.statusCode, 404, `Wave 2.0-A retired ${method} ${url} expected 404, got ${res.statusCode}`);
        const body = res.json();
        assert.equal(body.success, false, `${method} ${url} must emit success: false`);
        assert.equal(body.error, 'NOT_FOUND', `${method} ${url} must emit error: 'NOT_FOUND'`);
      }
    } finally {
      await app.close();
    }
  });
});
