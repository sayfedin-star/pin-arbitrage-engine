/**
 * tests/149-pr32-watchlist-creators-cookies-and-pagination.test.mjs
 *
 * PR #32 Runtime Security & Hotpath Hardening Behavioral & Adversarial Verification (`<= 490 NL`):
 * - P2-14: Bulk POST /api/watchlist single CSV GHA dispatch, <=10 inline metrics_only cap, disconnect AbortController
 * - P2-10: <=500 pin_ids raw caps on watchlist-related, creators tracked-pins bulk & delete, and repo layer
 * - P2-17: Cookie pool <=25 cookies & <=16 KiB caps, <=25 live probe cap + disconnect abort,
 *          <=500 raw creator batch cap + dedup before assertCompetitorsInWorkspace, <=50 target_boards cap
 * - P3-06: Direct-mode creator batch (<=10) & target_boards (<=10) caps on POST /api/creators/dispatch-crawl
 * - P2-16: Infinity (`1e309`) & MAX_PAGE=1_000 / MAX_OFFSET=50_000 pagination bounds across watchlist & creator routes
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { encryptSecret, buildWorkspaceCookieAad } from '../src/lib/secret-crypto.mjs';
import { addWorkspaceCookie } from '../src/modules/workspaces/cookie-pool.mjs';
import { enrollCreatorTrackedPinsByIds, removeCreatorTrackedPins } from '../src/modules/creators/tracked-pins-repo.mjs';
import { parseTargetBoardsInput } from '../src/routes/creators-dispatch-helpers.mjs';
import { resolveAllPinsPageAndOffset } from '../src/routes/creators-board-pins-helpers.mjs';
import { boundPageParam, boundOffsetParam } from '../src/routes/route-bounds-helpers.mjs';
import {
  TEST_API_KEY,
  TEST_ENCRYPTION_KEY_HEX,
  createMockSql,
  makeTestApp,
  withMockedGlobalFetch
} from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';

const HDR = (wid = 1) => ({ 'x-api-key': TEST_API_KEY, 'x-workspace-id': String(wid), 'content-type': 'application/json' });
const makeJsonRes = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function makePinterestUserRes(username) {
  return makeJsonRes({
    resource_response: {
      status: 'success',
      http_status: 200,
      data: {
        username, full_name: username, account_type: 'business', is_partner: true,
        profile_reach: 120000, profile_views: 45000, pin_count: 150, board_count: 12, follower_count: 3500
      }
    }
  }, 200);
}

describe('149.1 — P2-14: Bulk Watchlist Single CSV Dispatch, <=10 Inline Cap & Disconnect Abort', () => {
  it('batches multiple full_sweep creators into 1 CSV workflow dispatch on sync & mode-upgrade and caps inline metrics_only sync at 10', async () => {
    const metricsRows = Array.from({ length: 14 }, (_, i) => ({
      id: i + 1, entity_type: 'creator', entity_key: `metrics_creator_${i + 1}`, sweep_mode: 'metrics_only', is_paused: false, notes: ''
    }));
    const fullRows = Array.from({ length: 4 }, (_, i) => ({
      id: 100 + i, entity_type: 'creator', entity_key: `full_creator_${i + 1}`, sweep_mode: 'full_sweep', is_paused: false, notes: ''
    }));
    const allRows = [...metricsRows, ...fullRows];

    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return [{ id: 1, name: 'Default', slug: 'default', is_default: true, campaign_count: 0 }];
      if (/FROM workspace_watchlist/i.test(q) && /id = ANY\(/i.test(q)) {
        const idSet = new Set(Array.isArray(vals[1]) ? vals[1].map(Number) : []);
        return allRows.filter((r) => idSet.has(r.id));
      }
      if (/UPDATE workspace_watchlist ww/i.test(q)) {
        return metricsRows.slice(0, 3).map((r) => ({
          id: r.id, workspace_id: 1, entity_type: 'creator', entity_key: r.entity_key,
          sweep_mode: 'full_sweep', is_paused: false, notes: ''
        }));
      }
      if (/INSERT INTO competitor_profiles/i.test(q) || /SELECT id FROM competitor_profiles/i.test(q)) {
        const u = String(vals[0] || 'creator');
        return [{ id: 500, username: u, display_name: u, monthly_reach: 120000, profile_views: 45000, total_pins: 150, total_boards: 12, follower_count: 3500 }];
      }
      if (/SELECT username FROM competitor_profiles WHERE id =/i.test(q)) return [{ username: 'metrics_creator_1' }];
      if (/SELECT id, username, display_name, monthly_reach/i.test(q)) {
        const u = String(vals[0] || 'metrics_creator_1');
        return [{ id: 500, username: u, display_name: u, monthly_reach: 120000, profile_views: 45000, total_pins: 150, follower_count: 3500 }];
      }
      return [];
    });

    const ghDispatches = [];
    const pinterestFetches = [];
    const app = await createPooledTestApp({ sql, env: { GITHUB_PAT: 'ghp_pr32_token', GITHUB_REPOSITORY: 'owner/repo' } });
    try {
      await withMockedGlobalFetch(async (url, init) => {
        const u = String(url);
        if (u.includes('api.github.com')) {
          ghDispatches.push(JSON.parse(String(init?.body || '{}')));
          return new Response(null, { status: 204 });
        }
        const m = decodeURIComponent(u).match(/"username":"([^"]+)"/);
        const handle = m ? m[1] : 'unknown';
        pinterestFetches.push(handle);
        return makePinterestUserRes(handle);
      }, async () => {
        // 1. Bulk sync: 14 metrics_only + 4 full_sweep -> strictly <= 10 Pinterest fetches + strictly 1 GHA CSV dispatch
        const syncRes = await app.inject({
          method: 'POST', url: '/api/watchlist', headers: HDR(1),
          payload: { ids: allRows.map((r) => r.id), action: 'sync' }
        });
        assert.equal(syncRes.statusCode, 200, syncRes.body);
        const sb = syncRes.json();
        assert.equal(pinterestFetches.length, 10, 'Inline metrics_only sync must cap Pinterest egress at 10 creators');
        assert.equal(sb.synced_count, 10);
        assert.equal(sb.deferred_count, 4);
        assert.equal(sb.inline_sync_limit, 10);
        assert.equal(sb.results.filter((r) => r.deferred === true && r.error === 'INLINE_SYNC_CAP_EXCEEDED').length, 4);
        assert.equal(sb.dispatched_count, 4);
        assert.equal(ghDispatches.length, 1, 'Multiple full_sweep creators must batch into strictly 1 workflow dispatch');
        assert.equal(ghDispatches[0].inputs.target_account, 'full_creator_1,full_creator_2,full_creator_3,full_creator_4');
        assert.equal(ghDispatches[0].inputs.crawl_mode, 'sharded_boards');

        // 2. Bulk mode upgrade to full_sweep: 3 creators -> strictly 1 GHA CSV dispatch
        ghDispatches.length = 0;
        const upgRes = await app.inject({
          method: 'POST', url: '/api/watchlist', headers: HDR(1),
          payload: { ids: [1, 2, 3], bulk_action: 'set_mode', sweep_mode: 'full_sweep' }
        });
        assert.equal(upgRes.statusCode, 200, upgRes.body);
        const ub = upgRes.json();
        assert.deepEqual([ub.fleet_dispatched, ub.fleet_dispatched_count, ghDispatches.length], [true, 3, 1]);
        assert.equal(ghDispatches[0].inputs.target_account, 'metrics_creator_1,metrics_creator_2,metrics_creator_3');
      });
    } finally {
      await app.close();
    }
  });

  it('halts remaining serial inline sync work on client disconnect and removes raw listeners in finally', async () => {
    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return [{ id: 1, name: 'Default', slug: 'default', is_default: true, campaign_count: 0 }];
      if (/FROM workspace_watchlist/i.test(q)) {
        return [1, 2, 3, 4, 5].map((id) => ({ id, entity_type: 'creator', entity_key: `disc_user_${id}`, sweep_mode: 'metrics_only', is_paused: false }));
      }
      if (/INSERT INTO competitor_profiles/i.test(q) || /SELECT id FROM competitor_profiles/i.test(q)) {
        const u = String(vals[0] || 'disc_user_1');
        return [{ id: 700, username: u, display_name: u, monthly_reach: 10000, profile_views: 5000, total_pins: 10, total_boards: 2, follower_count: 100 }];
      }
      if (/SELECT username FROM competitor_profiles WHERE id =/i.test(q)) return [{ username: 'disc_user_1' }];
      if (/SELECT id, username, display_name, monthly_reach/i.test(q)) {
        return [{ id: 700, username: 'disc_user_1', display_name: 'disc_user_1', monthly_reach: 10000, profile_views: 5000, total_pins: 10, follower_count: 100 }];
      }
      return [];
    });

    let capturedRawReq = null;
    let capturedRawReply = null;
    let baseReplyCloseCount = 0;
    let baseReqCloseCount = 0;
    const app = makeTestApp({ sql, env: {} });
    app.addHook('onRequest', async (req, reply) => {
      capturedRawReq = req.raw;
      capturedRawReply = reply.raw;
      baseReplyCloseCount = reply.raw.listenerCount('close');
      baseReqCloseCount = req.raw.listenerCount('close');
    });

    const seenSignals = [];
    let fetchCount = 0;
    try {
      await withMockedGlobalFetch(async (_url, init) => {
        fetchCount += 1;
        seenSignals.push(Boolean(init?.signal));
        if (fetchCount === 2 && capturedRawReq) {
          capturedRawReq.emit('aborted');
        }
        return makePinterestUserRes(`disc_user_${fetchCount}`);
      }, async () => {
        const res = await app.inject({
          method: 'POST', url: '/api/watchlist', headers: HDR(1),
          payload: { ids: [1, 2, 3, 4, 5], action: 'sync' }
        });
        assert.equal(res.statusCode, 200);
        const data = res.json();
        assert.equal(fetchCount, 2, 'Disconnect after 2nd creator must halt remaining 3 serial fetches');
        assert.equal(seenSignals.every(Boolean), true, 'Outbound fetch must receive AbortSignal');
        assert.equal(data.aborted, true);
        assert.equal(data.results.filter((r) => r.error === 'CLIENT_DISCONNECTED').length, 3);
        assert.equal(capturedRawReq.listenerCount('aborted'), 0, 'aborted listener must be cleaned up in finally');
        assert.ok(capturedRawReq.listenerCount('close') <= baseReqCloseCount, 'request close listener must not leak');
        assert.ok(capturedRawReply.listenerCount('close') <= baseReplyCloseCount, 'reply close listener must not leak');
      });
    } finally {
      await app.close();
    }
  });
});

describe('149.2 — P2-17: Cookie Pool Byte/Count Caps & Live Probe Cap + Disconnect Abort', () => {
  it('rejects >16 KiB cookie and >25 cookies per workspace with HTTP 400 and 0 DB inserts', async () => {
    const existing25 = Array.from({ length: 25 }, (_, i) => ({
      id: i + 1, workspace_id: 1, label: `C${i + 1}`,
      cookie_enc: encryptSecret(`_pinterest_sess=tok_${i + 1}_1234567890; _auth=1`, { aad: buildWorkspaceCookieAad(1), env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX } }),
      cookie_fingerprint: `fp_${String(i + 1).padStart(60, '0')}`,
      is_enabled: true, cookie_health: 'valid'
    }));
    let insertCalls = 0;
    const sql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return [{ id: 1, name: 'Default', slug: 'default', is_default: true, campaign_count: 0 }];
      if (/INSERT INTO workspace_cookie_pool/i.test(q)) { insertCalls++; return [{ id: 99, workspace_id: 1 }]; }
      if (/FROM workspace_cookie_pool/i.test(q)) return existing25.map((r) => ({ ...r }));
      if (/FROM workspace_settings/i.test(q)) return [{ guest_only_discovery: false, auth_max_concurrent_shards_per_cookie: 4 }];
      return [];
    });

    const oversizeCookie = `_pinterest_sess=${'a'.repeat(16_385)}; _auth=1`;
    await assert.rejects(
      () => addWorkspaceCookie(sql, 1, oversizeCookie, { env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX } }),
      (err) => err?.status === 400 && err?.code === 'COOKIE_TOO_LARGE'
    );
    await assert.rejects(
      () => addWorkspaceCookie(sql, 1, '_pinterest_sess=fresh_cookie_26_abcdef; _auth=1', { env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX } }),
      (err) => err?.status === 400 && err?.code === 'COOKIE_POOL_LIMIT_EXCEEDED'
    );
    assert.equal(insertCalls, 0);

    const app = await createPooledTestApp({ sql, env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX } });
    try {
      const rBig = await app.inject({
        method: 'POST', url: '/api/workspaces/cookies', headers: HDR(1),
        payload: { cookie: oversizeCookie, label: 'Huge' }
      });
      assert.deepEqual([rBig.statusCode, rBig.json().code], [400, 'COOKIE_TOO_LARGE']);

      const rFull = await app.inject({
        method: 'POST', url: '/api/workspaces/cookies', headers: HDR(1),
        payload: { cookie: '_pinterest_sess=fresh_cookie_26_abcdef; _auth=1', label: '26th' }
      });
      assert.deepEqual([rFull.statusCode, rFull.json().code, insertCalls], [400, 'COOKIE_POOL_LIMIT_EXCEEDED', 0]);
    } finally {
      await app.close();
    }
  });

  it('caps POST /api/workspaces/cookies/test live probing at <=25 cookies and stops on client disconnect', async () => {
    const rows30 = Array.from({ length: 30 }, (_, i) => ({
      id: i + 1, workspace_id: 1, label: `Pool #${i + 1}`,
      cookie_enc: encryptSecret(`_pinterest_sess=probe_tok_${i + 1}_1234567890; _auth=1`, { aad: buildWorkspaceCookieAad(1), env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX } }),
      is_enabled: true, cookie_health: 'untested', cookie_checked_at: null, cookie_last_error: null,
      auth_cooldown_until: null, auth_daily_date: null, auth_daily_requests: 0
    }));
    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return [{ id: 1, name: 'Default', slug: 'default', is_default: true, campaign_count: 0 }];
      if (/UPDATE workspace_cookie_pool/i.test(q)) {
        const cid = Number(vals[2] ?? vals[1]);
        const found = rows30.find((r) => r.id === cid) || rows30[0];
        return [{ ...found, cookie_health: 'valid', cookie_checked_at: '2026-12-21T00:00:00.000Z', cookie_last_error: null }];
      }
      if (/FROM workspace_cookie_pool/i.test(q)) return rows30.map((r) => ({ ...r }));
      if (/FROM workspace_settings/i.test(q)) return [{ guest_only_discovery: false, auth_max_concurrent_shards_per_cookie: 4 }];
      return [];
    });

    // 1. Cap at 25 probes even when DB has 30 enabled cookies
    let probeCount = 0;
    const capApp = await createPooledTestApp({
      sql,
      env: {
        COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX,
        PINTEREST_COOKIE_PROBE_FN: async () => { probeCount++; return { valid: true }; }
      }
    });
    try {
      const res = await capApp.inject({ method: 'POST', url: '/api/workspaces/cookies/test', headers: HDR(1), payload: { execution_mode: 'direct' } });
      assert.deepEqual([res.statusCode, probeCount, res.json().results.length], [200, 25, 25]);
    } finally {
      await capApp.close();
    }

    // 2. Client disconnect stops remaining probes & cleans up listeners
    let activeRawReq = null;
    let disconnectProbes = 0;
    const discApp = makeTestApp({
      sql,
      env: {
        COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX,
        PINTEREST_COOKIE_PROBE_FN: async (_raw, opts) => {
          disconnectProbes++;
          assert.ok(opts?.signal instanceof AbortSignal, 'Probe function must receive AbortSignal');
          if (disconnectProbes === 2 && activeRawReq) activeRawReq.emit('aborted');
          return { valid: true };
        }
      }
    });
    discApp.addHook('onRequest', async (req) => { activeRawReq = req.raw; });
    try {
      const res = await discApp.inject({ method: 'POST', url: '/api/workspaces/cookies/test', headers: HDR(1), payload: { execution_mode: 'direct' } });
      assert.equal(res.statusCode, 200);
      assert.ok(disconnectProbes >= 2 && disconnectProbes <= 4, `Semaphore(4) disconnect must halt remaining 21+ cookies (got ${disconnectProbes})`);
      assert.ok(res.json().results.length <= 1, `Aborted bulk probe must not emit post-disconnect results (got ${res.json().results.length})`);
      assert.equal(activeRawReq.listenerCount('aborted'), 0, 'aborted listener must be cleaned up in finally');
    } finally {
      await discApp.close();
    }
  });
});

describe('149.3 — P2-10, P2-17 & P3-06: Array Caps, Creator Batch Dedup & Direct-Mode Limits', () => {
  it('rejects >500 pin_ids on watchlist-related and tracked-pins bulk/delete + defensive repo caps', async () => {
    const pins501 = Array.from({ length: 501 }, (_, i) => String(100000000000 + (i % 5)));
    let writeOrLookupCalls = 0;
    const sql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return [{ id: 1, name: 'Default', slug: 'default', is_default: true, campaign_count: 0 }];
      if (/WITH target AS/i.test(q) && /creator_workspaces/i.test(q)) return [{ id: 201, username: 'ws1_chef', owned: true, other_workspace_count: 0, has_full_sweep: true }];
      if (/\b(INSERT|DELETE)\b|FROM workspace_watchlist/i.test(q)) { writeOrLookupCalls++; return []; }
      return [];
    });

    await assert.rejects(() => enrollCreatorTrackedPinsByIds(sql, { workspaceId: 1, competitorId: 201, pinIds: pins501 }), (e) => e?.status === 400);
    await assert.rejects(() => removeCreatorTrackedPins(sql, { workspaceId: 1, competitorId: 201, pinIds: pins501 }), (e) => e?.status === 400);

    const app = await createPooledTestApp({ sql });
    try {
      assert.equal((await app.inject({ method: 'POST', url: '/api/watchlist/pins/extract-related', headers: HDR(1), payload: { pin_ids: pins501 } })).statusCode, 404);
      assert.equal((await app.inject({ method: 'POST', url: '/api/related-pins/extract', headers: HDR(1), payload: { pin_ids: pins501 } })).statusCode, 400);
      assert.equal((await app.inject({ method: 'POST', url: '/api/related-pins/extract', headers: HDR(1), payload: { pin_ids: pins501.slice(0, 51) } })).statusCode, 400);
      assert.equal((await app.inject({ method: 'POST', url: '/api/creators/tracked-pins/bulk', headers: HDR(1), payload: { competitor_id: 201, mode: 'ids', pin_ids: pins501 } })).statusCode, 400);
      assert.equal((await app.inject({ method: 'DELETE', url: '/api/creators/tracked-pins', headers: HDR(1), payload: { competitor_id: 201, pin_ids: pins501 } })).statusCode, 400);
      assert.equal((await app.inject({ method: 'DELETE', url: `/api/creators/tracked-pins?pin_ids=${pins501.join(',')}`, headers: HDR(1) })).statusCode, 400);
      assert.equal(writeOrLookupCalls, 0, 'Rejected >500 pin_ids requests must execute 0 DB mutations or watchlist scans');
    } finally {
      await app.close();
    }
  });

  it('rejects >500 duplicate creator IDs/usernames before ownership SQL, deduplicates batch before assertCompetitorsInWorkspace, caps target_boards at 50, and enforces direct-mode <=10 caps', async () => {
    const boards50 = Array.from({ length: 50 }, (_, i) => `board_${i + 1}`);
    const boards51 = Array.from({ length: 51 }, (_, i) => `board_${i + 1}`);
    assert.equal(parseTargetBoardsInput({ target_boards: boards50 }).ok, true);
    assert.equal(parseTargetBoardsInput({ target_boards: boards51 }).status, 400);
    assert.equal(parseTargetBoardsInput({ target_boards: JSON.stringify(boards51) }).status, 400);
    assert.equal(parseTargetBoardsInput({ target_boards: boards51.join(',') }).status, 400);
    assert.equal(parseTargetBoardsInput({ board_ids: boards50.slice(0, 30), board_slugs: boards50.slice(20, 41) }).status, 400);

    const ownershipArgs = [];
    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return [{ id: 1, name: 'Default', slug: 'default', is_default: true, campaign_count: 0 }];
      if (/WITH matched_profiles AS/i.test(q)) {
        const idsArg = vals.find((v) => Array.isArray(v) && v.every((x) => typeof x === 'number')) || [];
        ownershipArgs.push({ kind: 'batch_ids', idsArg });
        return idsArg.map((id) => ({ id, username: `creator_${id}`, watchlist_mode: 'full_sweep', has_full_sweep: true }));
      }
      if (/WITH target AS/i.test(q) && /creator_workspaces/i.test(q)) {
        ownershipArgs.push({ kind: 'single', target: vals[0] });
        return [{ id: 201, username: 'creator_201', owned: true, other_workspace_count: 0, watchlist_mode: 'full_sweep', has_full_sweep: true }];
      }
      return [];
    });

    const app = await createPooledTestApp({ sql, env: { GITHUB_TOKEN: 'ghp_test_pr32', GITHUB_REPOSITORY: 'owner/repo' } });
    try {
      let outboundFetches = 0;
      await withMockedGlobalFetch(async () => { outboundFetches++; return new Response(null, { status: 204 }); }, async () => {
        const dupIds501 = Array.from({ length: 501 }, () => 201);
        const dupUsers501 = Array.from({ length: 501 }, () => 'creator_201');
        assert.equal((await app.inject({ method: 'POST', url: '/api/creators/dispatch-crawl', headers: HDR(1), payload: { competitor_ids: dupIds501, crawl_mode: 'metrics_only' } })).statusCode, 400);
        assert.equal((await app.inject({ method: 'POST', url: '/api/creators/dispatch-crawl', headers: HDR(1), payload: { usernames: dupUsers501, crawl_mode: 'metrics_only' } })).statusCode, 400);
        assert.equal((await app.inject({ method: 'POST', url: '/api/creators/dispatch-crawl', headers: HDR(1), payload: { competitor_id: 201, target_boards: boards51 } })).statusCode, 400);
        assert.equal(ownershipArgs.length, 0, 'Rejected >500 batch and >50 target_boards must NOT query creator ownership');

        const rDedup = await app.inject({
          method: 'POST', url: '/api/creators/dispatch-crawl', headers: HDR(1),
          payload: { competitor_ids: [201, 202, 201, 202, 201], crawl_mode: 'metrics_only' }
        });
        assert.equal(rDedup.statusCode, 202, rDedup.body);
        assert.deepEqual(ownershipArgs[0].idsArg, [201, 202], 'assertCompetitorsInWorkspace must receive deduplicated IDs');

        outboundFetches = 0;
        const ids11 = Array.from({ length: 11 }, (_, i) => 201 + i);
        assert.equal((await app.inject({ method: 'POST', url: '/api/creators/dispatch-crawl', headers: HDR(1), payload: { competitor_ids: ids11, crawl_mode: 'metrics_only', execution_mode: 'direct' } })).statusCode, 400);
        const boards11 = Array.from({ length: 11 }, (_, i) => `board_${i + 1}`);
        assert.equal((await app.inject({ method: 'POST', url: '/api/creators/dispatch-crawl', headers: HDR(1), payload: { competitor_id: 201, target_boards: boards11, execution_mode: 'direct' } })).statusCode, 400);
        assert.equal(outboundFetches, 0, 'Oversized direct-mode requests must execute 0 outbound fetches');
      });
    } finally {
      await app.close();
    }
  });
});

describe('149.4 — P2-16: Pagination Bounds Against 1e309 (Infinity) & Huge Page/Offset', () => {
  it('bounds page (1..1_000) and offset (0..50_000) across watchlist and all creator read routes', async () => {
    assert.deepEqual([boundPageParam('1e309'), boundPageParam('999999'), boundPageParam('1e25'), boundPageParam('-3'), boundPageParam('7')], [1, 1000, 1, 1, 7]);
    assert.deepEqual([boundOffsetParam('1e309'), boundOffsetParam('999999'), boundOffsetParam('1e25'), boundOffsetParam('-5'), boundOffsetParam('40')], [0, 50000, 0, 0, 40]);
    assert.deepEqual(resolveAllPinsPageAndOffset(new URLSearchParams('page=1e309&limit=10')), { limit: 10, page: 1, offset: 0 });
    assert.deepEqual(resolveAllPinsPageAndOffset(new URLSearchParams('page=5000&limit=100')), { limit: 100, page: 1000, offset: 50000 });
    assert.deepEqual(resolveAllPinsPageAndOffset(new URLSearchParams('offset=1e309&limit=10')), { limit: 10, page: 1, offset: 0 });
    assert.deepEqual(resolveAllPinsPageAndOffset(new URLSearchParams('offset=999999&limit=10')), { limit: 10, page: 1000, offset: 50000 });

    const observedOffsetVals = [];
    const observedNonFinite = [];
    const sql = createMockSql((q, vals) => {
      for (const v of vals) {
        if (typeof v === 'number' && (!Number.isFinite(v) || !Number.isSafeInteger(v))) observedNonFinite.push(v);
      }
      const offMatch = q.match(/\bOFFSET\s+\$(\d+)/i);
      if (offMatch) {
        const idx = Number(offMatch[1]) - 1;
        if (idx >= 0 && idx < vals.length) observedOffsetVals.push(vals[idx]);
      }
      if (/FROM workspaces w/i.test(q)) return [{ id: 1, name: 'Default', slug: 'default', is_default: true, campaign_count: 0 }];
      if (/WITH target AS/i.test(q) && /creator_workspaces/i.test(q)) {
        return [{ id: 201, username: 'page_chef', owned: true, other_workspace_count: 0, has_full_sweep: true, watchlist_mode: 'full_sweep' }];
      }
      if (/FROM competitor_profiles/i.test(q) && /WHERE id =/i.test(q)) {
        return [{ id: 201, username: 'page_chef', website_url: 'https://pagechef.example', metadata: {}, has_full_sweep: true }];
      }
      if (/FROM competitor_boards cb/i.test(q)) {
        return [{ id: 1, competitor_id: 201, board_id: 'b_201', name: 'Recipes', url: '/page_chef/recipes/', pin_count: 5 }];
      }
      return [];
    });

    const app = await createPooledTestApp({ sql });
    try {
      const wlInf = await app.inject({ method: 'GET', url: '/api/watchlist?offset=1e309&limit=20&bypass_cache=1', headers: HDR(1) });
      const wlBig = await app.inject({ method: 'GET', url: '/api/watchlist?offset=999999&limit=20&bypass_cache=1', headers: HDR(1) });
      assert.deepEqual([wlInf.statusCode, wlBig.statusCode], [200, 200]);

      const crInf = await app.inject({ method: 'GET', url: '/api/creators?offset=1e309&refresh=true', headers: HDR(1) });
      const crBig = await app.inject({ method: 'GET', url: '/api/creators?offset=999999&refresh=true', headers: HDR(1) });
      assert.deepEqual([crInf.statusCode, crInf.json().offset, crBig.statusCode, crBig.json().offset], [200, 0, 200, 50000]);

      const bdInf = await app.inject({ method: 'GET', url: '/api/creators/boards?competitor_id=201&page=1e309&refresh=true', headers: HDR(1) });
      const bdBig = await app.inject({ method: 'GET', url: '/api/creators/boards?competitor_id=201&page=9999&refresh=true', headers: HDR(1) });
      assert.deepEqual([bdInf.statusCode, bdInf.json().page, bdBig.statusCode, bdBig.json().page], [200, 1, 200, 1000]);

      const apInf = await app.inject({ method: 'GET', url: '/api/creators/all-pins?competitor_id=201&offset=1e309&refresh=true', headers: HDR(1) });
      const apBig = await app.inject({ method: 'GET', url: '/api/creators/all-pins?competitor_id=201&page=9999&limit=100&refresh=true', headers: HDR(1) });
      assert.deepEqual([apInf.statusCode, apInf.json().offset, apBig.statusCode, apBig.json().offset], [200, 0, 200, 50000]);

      const tuInf = await app.inject({ method: 'GET', url: '/api/creators/top-urls?competitor_id=201&page=1e309&refresh=true', headers: HDR(1) });
      const tuBig = await app.inject({ method: 'GET', url: '/api/creators/top-urls?competitor_id=201&page=9999&refresh=true', headers: HDR(1) });
      assert.deepEqual([tuInf.statusCode, tuInf.json().page, tuBig.statusCode, tuBig.json().page], [200, 1, 200, 1000]);

      const tupInf = await app.inject({ method: 'GET', url: '/api/creators/top-urls/pins?competitor_id=201&slug=/a&offset=1e309&refresh=true', headers: HDR(1) });
      const tupBig = await app.inject({ method: 'GET', url: '/api/creators/top-urls/pins?competitor_id=201&slug=/a&offset=999999&refresh=true', headers: HDR(1) });
      assert.deepEqual([tupInf.statusCode, tupBig.statusCode], [200, 200]);

      const tpInf = await app.inject({ method: 'GET', url: '/api/creators/tracked-pins?offset=1e309', headers: HDR(1) });
      const tpBig = await app.inject({ method: 'GET', url: '/api/creators/tracked-pins?offset=999999', headers: HDR(1) });
      assert.deepEqual([tpInf.statusCode, tpInf.json().offset, tpBig.statusCode, tpBig.json().offset], [200, 0, 200, 50000]);

      assert.deepEqual(observedNonFinite, [], 'Zero non-finite or non-safe-integer numbers may reach SQL');
      assert.ok(observedOffsetVals.length > 0, 'Expected SQL OFFSET queries to be captured');
      assert.equal(observedOffsetVals.some((o) => !Number.isSafeInteger(Number(o)) || Number(o) < 0 || Number(o) > 50_000), false, `Unbounded SQL OFFSET detected: ${observedOffsetVals}`);
    } finally {
      await app.close();
    }
  });
});
