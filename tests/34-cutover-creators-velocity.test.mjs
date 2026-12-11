/**
 * tests/34-cutover-creators-velocity.test.mjs
 *
 * Cutover Behavioral Regression Suite (`< 485 LOC`, zero `node:fs` reads):
 * - P1-01: `assertCompetitorsInWorkspace` batch parity for watchlist-only creators + live `POST /api/creators/dispatch-crawl`
 * - P1-06: Workspace-anchored shared-pin velocity gating on Creator Studio (`all-pins`, `detail`, `top-urls`, `top-urls/pins`)
 * - P1-08: Primary creator/board SQL error propagation (`boards-detail`, `creator-pins-list` -> 500, never bogus 403/empty)
 * - P2-07: Creator helper error hygiene (`boards-pins-sync`, `boards-read-and-detail`, `competitors-sync-persist`, `creator-ingest`)
 * - P2-08: `resolveNumericCompetitorId` removal & `resolveLocalCompetitorId` consolidation across all creator callers
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import * as seedsRepoMod from '../src/modules/creators/competitors-seeds-repo.mjs';
import * as seedsAdminMod from '../src/modules/creators/competitors-seeds-and-admin.mjs';
import * as crudMod from '../src/modules/creators/competitors-crud.mjs';
import { assertCompetitorInWorkspace, assertCompetitorsInWorkspace } from '../src/modules/creators/competitors-seeds-and-admin.mjs';
import { listCompetitorAccountPins } from '../src/modules/creators/creator-pins-list.mjs';
import { queryCreatorDetailMetricsAndDomains } from '../src/modules/creators/creator-detail-domains.mjs';
import { getTopDestinationUrls, getTopDestinationUrlPins } from '../src/modules/creators/creator-top-urls.mjs';
import { getOrSyncBoardDetail } from '../src/modules/creators/boards-detail.mjs';
import { syncCompetitorBoardPins } from '../src/modules/creators/boards-pins-sync.mjs';
import { getCompetitorBoards } from '../src/modules/creators/boards-read-and-detail.mjs';
import { persistCompetitorSyncArtifacts } from '../src/modules/creators/competitors-sync-persist.mjs';
import { upsertCompetitorPins, syncCompetitorPins } from '../src/modules/creators/creator-ingest.mjs';
import { getCompetitorSeeds } from '../src/modules/creators/competitors-seeds.mjs';
import { getCompetitorRelatedIntersections } from '../src/modules/creators/creator-related-and-sweep.mjs';
import { fastRefreshCompetitorArchivedPins } from '../src/modules/creators/creator-fast-refresh.mjs';
import { invalidateEdgeCache } from '../src/http/security-and-response.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp, withMockedGlobalFetch } from './helpers/mock-harness.mjs';
import {
  runVelocityTotalsBoardsAndTrackedBouncebackTests,
  runTargetHelpersAndDispatchDedupBouncebackTests
} from './helpers/creators-cutover-bounceback-tests.mjs';

const WORKSPACES = [
  { id: 1, name: 'Workspace 1', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
  { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
];
const WS_HEADERS = (wid = 2) => ({ 'x-api-key': TEST_API_KEY, 'x-workspace-id': String(wid), 'content-type': 'application/json' });

async function captureConsoleWarns(fn) {
  const prevWarn = console.warn;
  const logs = [];
  console.warn = (...args) => logs.push(args.join(' '));
  try {
    return { result: await fn(), logs };
  } finally {
    console.warn = prevWarn;
  }
}

describe('34. P1-01 — assertCompetitorsInWorkspace Batch Parity for Watchlist-Only Creators', () => {
  it('achieves single-vs-batch parity for watchlist-only handles, duplicates, mixed ID+username, modes, and fail-closed 400/404', async () => {
    const dbState = {
      profiles: [
        { id: 10, username: 'existing_full', ownedBy: [1, 2], modeByWs: { 1: 'full_sweep', 2: 'full_sweep' } },
        { id: 11, username: 'existing_metrics', ownedBy: [2], modeByWs: { 2: 'metrics_only' } },
        { id: 12, username: 'folder_only', ownedBy: [2], modeByWs: {} },
        { id: 99, username: 'ws1_only', ownedBy: [1], modeByWs: { 1: 'full_sweep' } }
      ],
      watchlistOnly: [
        { workspace_id: 2, entity_key: 'newhandle', sweep_mode: 'full_sweep', is_paused: false },
        { workspace_id: 2, entity_key: 'paused_new', sweep_mode: 'full_sweep', is_paused: true },
        { workspace_id: 2, entity_key: 'metrics_new', sweep_mode: 'metrics_only', is_paused: false },
        { workspace_id: 1, entity_key: 'ws1_watch_only', sweep_mode: 'full_sweep', is_paused: false }
      ]
    };

    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES;
      if (/WITH matched_profiles AS/i.test(q) && /FULL OUTER JOIN watched_handles/i.test(q)) {
        const wid = Number(vals.find((v) => typeof v === 'number' && (v === 1 || v === 2)) || 2);
        const idsArg = vals.find((v) => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'number')) || [];
        const usersArg = vals.find((v) => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string')) || [];
        const rows = [];
        for (const p of dbState.profiles) {
          if ((!idsArg.includes(p.id) && !usersArg.includes(p.username)) || !p.ownedBy.includes(wid)) continue;
          const mode = p.modeByWs[wid] || 'not_watched';
          rows.push({ id: p.id, username: p.username, watchlist_mode: mode, has_full_sweep: mode === 'full_sweep', is_paused: false });
        }
        for (const w of dbState.watchlistOnly) {
          if (w.workspace_id !== wid || !usersArg.includes(w.entity_key)) continue;
          const isFull = w.sweep_mode === 'full_sweep';
          rows.push({ id: null, username: w.entity_key, watchlist_mode: isFull ? 'full_sweep' : 'metrics_only', has_full_sweep: isFull, is_paused: Boolean(w.is_paused) });
        }
        return rows;
      }
      if (/WITH target AS/i.test(q) && /creator_workspaces AS/i.test(q)) {
        const target = String(vals[0] || '').toLowerCase();
        const wid = Number(vals.find((v) => v === 1 || v === 2) || 2);
        const w = dbState.watchlistOnly.find((x) => x.workspace_id === wid && x.entity_key === target);
        if (w) {
          const isFull = w.sweep_mode === 'full_sweep';
          return [{ id: null, username: null, owned: true, other_workspace_count: 0, watchlist_mode: isFull ? 'full_sweep' : 'metrics_only', has_full_sweep: isFull, is_paused: Boolean(w.is_paused) }];
        }
        return [{ owned: false, other_workspace_count: 0 }];
      }
      return [];
    });

    // Single-target vs batch parity for watchlist-only creator (no competitor_profiles row)
    const [singleNew] = await assertCompetitorsInWorkspace(sql, ['newhandle'], 2);
    assert.deepEqual({ id: singleNew.id, username: singleNew.username, hasFullSweep: singleNew.hasFullSweep, watchlistMode: singleNew.watchlistMode },
      { id: null, username: 'newhandle', hasFullSweep: true, watchlistMode: 'full_sweep' });

    const callsBeforeBatch = sql.calls.length;
    const batchMixed = await assertCompetitorsInWorkspace(sql, [10, 'newhandle', 'paused_new', 'metrics_new', 11, 12], 2);
    assert.equal(sql.calls.length - callsBeforeBatch, 1, 'Batch check must run in O(1) single SQL query');
    const batchSql = sql.calls[sql.calls.length - 1].sql;
    assert.equal(/has_full_sweep[\s\S]{0,120}is_paused\s*=\s*FALSE/i.test(batchSql), false, 'has_full_sweep SQL must be decoupled from is_paused');
    assert.deepEqual(batchMixed.map((x) => ({ id: x.id, username: x.username, hasFullSweep: x.hasFullSweep, watchlistMode: x.watchlistMode, isPaused: x.isPaused })), [
      { id: 10, username: 'existing_full', hasFullSweep: true, watchlistMode: 'full_sweep', isPaused: false },
      { id: null, username: 'newhandle', hasFullSweep: true, watchlistMode: 'full_sweep', isPaused: false },
      { id: null, username: 'paused_new', hasFullSweep: true, watchlistMode: 'full_sweep', isPaused: true },
      { id: null, username: 'metrics_new', hasFullSweep: false, watchlistMode: 'metrics_only', isPaused: false },
      { id: 11, username: 'existing_metrics', hasFullSweep: false, watchlistMode: 'metrics_only', isPaused: false },
      { id: 12, username: 'folder_only', hasFullSweep: false, watchlistMode: 'not_watched', isPaused: false }
    ]);

    // Duplicate watchlist-only targets preserve exact input length & order
    const dupes = await assertCompetitorsInWorkspace(sql, ['newhandle', 'newhandle'], 2);
    assert.deepEqual(dupes.map((d) => d.username), ['newhandle', 'newhandle']);

    // Fail-closed 404 on foreign profile ID or foreign watchlist-only handle + 400 on invalid inputs
    await assert.rejects(() => assertCompetitorsInWorkspace(sql, ['newhandle', 'ws1_watch_only'], 2), (e) => e?.status === 404);
    await assert.rejects(() => assertCompetitorsInWorkspace(sql, [10, 99], 2), (e) => e?.status === 404);
    await assert.rejects(() => assertCompetitorsInWorkspace(sql, ['newhandle', 'existing_full'], 0), (e) => e?.status === 400);
    await assert.rejects(() => assertCompetitorsInWorkspace(sql, ['newhandle', ''], 2), (e) => e?.status === 400);
    await assert.rejects(() => assertCompetitorsInWorkspace(sql, ['newhandle', -3], 2), (e) => e?.status === 400);
    await assert.rejects(() => assertCompetitorsInWorkspace(sql, ['newhandle', {}], 2), (e) => e?.status === 400);
    await assert.rejects(() => assertCompetitorInWorkspace(sql, null, 2), (e) => e?.status === 400);

    // Live app.inject() on POST /api/creators/dispatch-crawl with watchlist-only batch
    const app = makeTestApp({ sql, env: { GITHUB_TOKEN: 'ghp_cutover_batch_token_123', GITHUB_OWNER: 'o', GITHUB_REPO: 'r' } });
    let dispatchedTargets = [];
    try {
      await withMockedGlobalFetch(async (_url, init) => {
        dispatchedTargets.push((init?.body ? JSON.parse(init.body) : {})?.inputs?.target_account);
        return new Response(null, { status: 204 });
      }, async () => {
        const okBatch = await app.inject({
          method: 'POST', url: '/api/creators/dispatch-crawl', headers: WS_HEADERS(2), remoteAddress: '127.0.0.71',
          payload: JSON.stringify({ usernames: ['newhandle', 'existing_full'], crawl_mode: 'full_sweep' })
        });
        assert.equal(okBatch.statusCode, 202, `Watchlist-only batch full_sweep failed: ${okBatch.body}`);
        assert.equal(okBatch.json().dispatched_count, 2);
        assert.equal(okBatch.json().total, 2);
        assert.deepEqual(dispatchedTargets, ['newhandle,existing_full']);

        dispatchedTargets = [];
        const blockedMetrics = await app.inject({
          method: 'POST', url: '/api/creators/dispatch-crawl', headers: WS_HEADERS(2), remoteAddress: '127.0.0.72',
          payload: JSON.stringify({ usernames: ['metrics_new', 'existing_full'], crawl_mode: 'full_sweep' })
        });
        assert.equal(blockedMetrics.statusCode, 403);
        assert.equal(blockedMetrics.json().error, 'FULL_SWEEP_REQUIRED');
        assert.equal(dispatchedTargets.length, 0);

        const okMetricsPulse = await app.inject({
          method: 'POST', url: '/api/creators/dispatch-crawl', headers: WS_HEADERS(2), remoteAddress: '127.0.0.73',
          payload: JSON.stringify({ usernames: ['metrics_new', 'newhandle'], crawl_mode: 'metrics_only' })
        });
        assert.equal(okMetricsPulse.statusCode, 202);
        assert.equal(okMetricsPulse.json().dispatched_count, 2);
        assert.deepEqual(dispatchedTargets, ['metrics_new,newhandle']);

        dispatchedTargets = [];
        const foreignBatch = await app.inject({
          method: 'POST', url: '/api/creators/dispatch-crawl', headers: WS_HEADERS(2), remoteAddress: '127.0.0.74',
          payload: JSON.stringify({ usernames: ['newhandle', 'ws1_watch_only'], crawl_mode: 'metrics_only' })
        });
        assert.equal(foreignBatch.statusCode, 404);
        assert.equal(dispatchedTargets.length, 0);
      });
    } finally {
      await app.close();
    }
  });
});

describe('34. P1-06 — Workspace-Anchored Shared-Pin Velocity Parity Across Creator Studio', () => {
  it('gates shared-pin velocity/deltas on >= 2 post-anchor pins_daily_metrics UTC days across all-pins, detail, top-urls & top-urls/pins', async () => {
    await invalidateEdgeCache();
    const pdmDates = ['2026-12-01', '2026-12-03', '2026-12-05', '2026-12-06', '2026-12-07'];
    const anchorDateByWs = { 1: '2026-12-01', 2: '2026-12-07' };
    const hasMultiDayForWs = (wid) => pdmDates.filter((d) => d >= anchorDateByWs[wid]).length >= 2;
    const seenGateQueries = [];

    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES;
      if (/WITH target AS/i.test(q) && /creator_workspaces AS/i.test(q)) {
        return [{
          id: 55, username: 'shared_chef', display_name: 'Shared Chef', website_url: 'https://sharedchef.example.com',
          monthly_reach: 50000, profile_views: 120000, total_pins: 10, total_boards: 2,
          owned: true, other_workspace_count: 1, has_full_sweep: true, watchlist_mode: 'full_sweep', metadata: {}
        }];
      }
      if (/FROM competitor_profiles/i.test(q) && /LIMIT 1/i.test(q)) {
        return [{ id: 55, username: 'shared_chef', website_url: 'https://sharedchef.example.com', has_full_sweep: true }];
      }
      if (/FROM competitor_boards cb/i.test(q) || /FROM competitor_history_snapshots/i.test(q)) return [];

      if (/pin_velocity_gate AS/i.test(q)) {
        seenGateQueries.push(q);
        assert.match(q, /pin_anchors AS/i);
        assert.match(q, /JOIN pins_daily_metrics pdm_va/i);
        assert.match(q, /HAVING COUNT\(DISTINCT pdm_va\.recorded_date\)\s*>=\s*2/i);
        assert.match(q, /AT TIME ZONE 'UTC'\)::date/i);
        assert.match(q, /workspace_watchlist ww_cva/i);
        assert.match(q, /workspace_creator_tracked_pins wctp_va/i);
        assert.match(q, /wctp_va\.enrolled_at/i);
        assert.doesNotMatch(q, /\),\s*(SELECT|INSERT)\b/i);
        const wid = vals.includes(2) ? 2 : 1;
        const unlocked = hasMultiDayForWs(wid);

        if (/FROM ordered_paged/i.test(q)) {
          assert.ok(q.indexOf('LIMIT') < q.indexOf('LEFT JOIN LATERAL'), 'creator-pins-list LATERAL must stay post-LIMIT');
          return [{
            competitor_id: 55, board_id: 'b1', pin_id: '900000000001', title: 'Shared Viral Pin',
            link_domain: 'sharedchef.example.com', destination_url: 'https://sharedchef.example.com/viral-post',
            save_count: 800, repin_count: 120, comment_count: 10, share_count: 5,
            velocity: unlocked ? 45.2 : null, delta_saves_24h: unlocked ? 50 : null, delta_repins_24h: unlocked ? 12 : null,
            is_linkless: false, is_product: false, is_qualified: true, is_ranked: false, is_active_serp: false, is_vault_serp: false, is_tracked: false, full_count: 1
          }];
        }
        if (/WITH base_direct_pins AS MATERIALIZED/i.test(q)) {
          return [{
            resolved_primary_domain: 'sharedchef.example.com', total_catalog_pins: 1, external_pins_count: 0, linkless_pin_count: 0,
            total_saves: 800, external_saves: 0, total_repins: 120, total_shares: 5,
            live_delta_saves_24h: unlocked ? 50 : 0, pins_with_delta_saves: unlocked ? 1 : 0,
            live_delta_repins_24h: unlocked ? 12 : 0, pins_with_delta_repins: unlocked ? 1 : 0,
            winning_pins_count: 1, official_urls_count: 1, span_days: 10, curator_pins: 0, curator_saves: 0,
            ecosystem_total_pins: 1, ecosystem_total_saves: 800, ecosystem_unique_urls: 1,
            domains_json: [{ domain: 'sharedchef.example.com', is_primary: true, pin_count: 1, total_saves: 800, daily_saves_velocity: unlocked ? 45.2 : 0, delta_saves_24h: unlocked ? 50 : 0, is_watchlisted: false }]
          }];
        }
        if (/FROM paged_urls pu/i.test(q)) {
          assert.ok(q.indexOf('LIMIT') < q.indexOf('LEFT JOIN LATERAL'), 'creator-top-urls LATERAL must stay post-LIMIT');
          return [{
            clean_slug: '/viral-post', sample_url: 'https://sharedchef.example.com/viral-post', domain: 'sharedchef.example.com',
            pin_count: 1, official_pin_count: 1, curator_pin_count: 0, total_saves: 800, avg_saves: 800, total_repins: 120,
            velocity_24h: unlocked ? 50 : null, age_span_days: 0, is_domain_watchlisted: false, ranked_keywords: [], total_count: 1
          }];
        }
        if (/FROM paged p/i.test(q)) {
          return [{
            pin_id: '900000000001', title: 'Shared Viral Pin', clean_domain: 'sharedchef.example.com',
            destination_url: 'https://sharedchef.example.com/viral-post', save_count: 800, repin_count: 120, comment_count: 10,
            daily_save_velocity: unlocked ? 45.2 : null, delta_saves_24h: unlocked ? 50 : null, total_count: 1
          }];
        }
      }
      return [];
    });

    const app = makeTestApp({ sql });
    try {
      const ws2Pins = await app.inject({ method: 'GET', url: '/api/creators/all-pins?id=55&bypass_cache=1', headers: WS_HEADERS(2), remoteAddress: '127.0.0.81' });
      assert.equal(ws2Pins.statusCode, 200);
      assert.deepEqual(
        [ws2Pins.json().pins[0].velocity, ws2Pins.json().pins[0].daily_save_velocity, ws2Pins.json().pins[0].delta_saves_24h, ws2Pins.json().pins[0].delta_repins_24h],
        [null, null, null, null]
      );

      const ws2Detail = await app.inject({ method: 'GET', url: '/api/creators/detail?id=55&bypass_cache=1', headers: WS_HEADERS(2), remoteAddress: '127.0.0.82' });
      assert.equal(ws2Detail.statusCode, 200);
      assert.equal(ws2Detail.json().engagement.delta_saves_24h, null);
      assert.equal(ws2Detail.json().engagement.delta_repins_24h, null);
      assert.equal(ws2Detail.json().domains[0].daily_saves_velocity, 0);
      assert.equal(ws2Detail.json().domains[0].delta_saves_24h, 0);

      const ws2Urls = await app.inject({ method: 'GET', url: '/api/creators/top-urls?id=55&bypass_cache=1', headers: WS_HEADERS(2), remoteAddress: '127.0.0.83' });
      assert.equal(ws2Urls.statusCode, 200);
      assert.equal(ws2Urls.json().urls[0].velocity_24h, null);

      const ws2UrlPins = await app.inject({ method: 'GET', url: '/api/creators/top-urls/pins?id=55&slug=/viral-post&bypass_cache=1', headers: WS_HEADERS(2), remoteAddress: '127.0.0.84' });
      assert.equal(ws2UrlPins.statusCode, 200);
      assert.equal(ws2UrlPins.json().pins[0].velocity_24h, null);

      const ws1Pins = await app.inject({ method: 'GET', url: '/api/creators/all-pins?id=55&bypass_cache=1', headers: WS_HEADERS(1), remoteAddress: '127.0.0.85' });
      assert.equal(ws1Pins.statusCode, 200);
      assert.deepEqual([ws1Pins.json().pins[0].velocity, ws1Pins.json().pins[0].delta_saves_24h, ws1Pins.json().pins[0].delta_repins_24h], [45.2, 50, 12]);

      const ws1Detail = await app.inject({ method: 'GET', url: '/api/creators/detail?id=55&bypass_cache=1', headers: WS_HEADERS(1), remoteAddress: '127.0.0.86' });
      assert.equal(ws1Detail.statusCode, 200);
      assert.equal(ws1Detail.json().engagement.delta_saves_24h, 50);
      assert.equal(ws1Detail.json().domains[0].daily_saves_velocity, 45.2);

      const ws1Urls = await app.inject({ method: 'GET', url: '/api/creators/top-urls?id=55&bypass_cache=1', headers: WS_HEADERS(1), remoteAddress: '127.0.0.87' });
      assert.equal(ws1Urls.statusCode, 200);
      assert.equal(ws1Urls.json().urls[0].velocity_24h, 50);

      const ws1UrlPins = await app.inject({ method: 'GET', url: '/api/creators/top-urls/pins?id=55&slug=/viral-post&bypass_cache=1', headers: WS_HEADERS(1), remoteAddress: '127.0.0.88' });
      assert.equal(ws1UrlPins.statusCode, 200);
      assert.equal(ws1UrlPins.json().pins[0].velocity_24h, 50);
      assert.equal(seenGateQueries.length, 10);
    } finally {
      await app.close();
    }

    const unscopedSql = createMockSql(() => [{}]);
    await queryCreatorDetailMetricsAndDomains(unscopedSql, { compId: 55, normUser: 'shared_chef', wid: null, effectiveFullSweep: true });
    assert.match(unscopedSql.calls[0].sql, /pin_velocity_gate AS/i);
    assert.equal(/pin_anchors AS/i.test(unscopedSql.calls[0].sql), false);
  });
});

describe('34. P1-08 — Primary Creator/Board SQL Error Propagation (Zero Bogus 403 / Empty)', () => {
  it('propagates primary SQL errors in boards-detail & creator-pins-list directly and returns HTTP 500 via live routes', async () => {
    await assert.rejects(
      () => getOrSyncBoardDetail(createMockSql(() => { throw new Error('PG_CONN_LOST_PROFILES'); }), 'chef_outage', 'dinners', { workspaceId: 2, readOnly: true }),
      (err) => /PG_CONN_LOST_PROFILES/.test(err?.message) && err?.code !== 'FULL_SWEEP_REQUIRED' && err?.status !== 403
    );

    const boardErrSql = createMockSql((q) => {
      if (/FROM competitor_profiles/i.test(q)) return [{ id: 10, username: 'chef_outage', has_full_sweep: true }];
      if (/FROM competitor_boards/i.test(q)) throw new Error('PG_BOARDS_TIMEOUT');
      return [];
    });
    await assert.rejects(() => getOrSyncBoardDetail(boardErrSql, 'chef_outage', 'dinners', { workspaceId: 2, readOnly: true }), /PG_BOARDS_TIMEOUT/);

    await assert.rejects(() => listCompetitorAccountPins(createMockSql(() => { throw new Error('PG_PINS_ID_DOWN'); }), 55, { workspaceId: 2 }), /PG_PINS_ID_DOWN/);
    await assert.rejects(() => listCompetitorAccountPins(createMockSql(() => { throw new Error('PG_PINS_USER_DOWN'); }), 'chef_outage', { workspaceId: 2 }), /PG_PINS_USER_DOWN/);

    const routeErrSql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES;
      if (/WITH target AS/i.test(q) && /creator_workspaces AS/i.test(q)) {
        return [{ id: 55, username: 'chef_outage', owned: true, other_workspace_count: 0, has_full_sweep: true, watchlist_mode: 'full_sweep' }];
      }
      if (/FROM competitor_boards/i.test(q)) throw new Error('PG_LIVE_BOARD_OUTAGE');
      if (/FROM competitor_profiles cp WHERE cp\.id/i.test(q)) throw new Error('PG_LIVE_PINS_OUTAGE');
      if (/FROM competitor_profiles/i.test(q)) return [{ id: 55, username: 'chef_outage' }];
      return [];
    });
    const app = makeTestApp({ sql: routeErrSql });
    try {
      const bRes = await app.inject({ method: 'GET', url: '/api/creators/board-detail?username=chef_outage&board=dinners', headers: WS_HEADERS(2), remoteAddress: '127.0.0.91' });
      assert.equal(bRes.statusCode, 500);
      assert.match(bRes.json().error, /PG_LIVE_BOARD_OUTAGE/);

      const pRes = await app.inject({ method: 'GET', url: '/api/creators/all-pins?id=55&bypass_cache=1', headers: WS_HEADERS(2), remoteAddress: '127.0.0.92' });
      assert.equal(pRes.statusCode, 500);
      assert.match(pRes.json().error, /PG_LIVE_PINS_OUTAGE/);
    } finally {
      await app.close();
    }
  });
});

describe('34. P2-07 & P2-08 — Creator Helper Error Hygiene & resolveNumericCompetitorId Removal', () => {
  it('propagates primary DB errors and logs redacted warnings on auxiliary paths across all 4 creator helper files', async () => {
    const secretErr = () => { throw new Error('PG failed on postgresql://admin:supersecret@db.internal:5432/pae'); };

    await assert.rejects(
      () => syncCompetitorBoardPins(createMockSql(secretErr), 10, 'chef_a', { board_id: 'b1', name: 'Dinners', pin_count: 1 }, { usePidgets: false, useBoardFeed: false }),
      /PG failed/
    );
    const statsFailSql = createMockSql((q) => {
      if (/FROM competitor_profiles/i.test(q)) return [{ id: 10, username: 'chef_a' }];
      if (/UPDATE public\.competitor_boards/i.test(q)) secretErr();
      return [];
    });
    const { result: syncRes, logs: syncLogs } = await captureConsoleWarns(() =>
      syncCompetitorBoardPins(statsFailSql, 10, 'chef_a', { board_id: 'b1', name: 'Dinners', pin_count: 0 }, { usePidgets: false, useBoardFeed: false })
    );
    assert.equal(syncRes.ok, true);
    assert.ok(syncLogs.some((l) => l.includes('Board stats recompute warning') && l.includes('[REDACTED_DATABASE_URL]') && !l.includes('supersecret')));

    let profCalls = 0;
    const boardsUserErrSql = createMockSql((q) => {
      if (/SELECT id FROM competitor_profiles/i.test(q)) return [{ id: 10 }];
      if (/SELECT username FROM competitor_profiles/i.test(q)) { profCalls++; throw new Error('PG_USER_OUTAGE'); }
      return [];
    });
    await assert.rejects(() => getCompetitorBoards(boardsUserErrSql, 10, { hasFullSweep: true }), /PG_USER_OUTAGE/);
    assert.equal(profCalls, 1);

    const coverErrSql = createMockSql((q) => {
      if (/SELECT id FROM competitor_profiles/i.test(q)) return [{ id: 10 }];
      if (/FROM competitor_boards cb/i.test(q)) return [{ id: 1, competitor_id: 10, board_id: 'b1', name: 'Salads', pin_count: 5, metadata: {} }];
      if (/SELECT DISTINCT ON \(LOWER\(TRIM\(board_name\)\)\)/i.test(q)) secretErr();
      return [];
    });
    const { result: boardsOut, logs: coverLogs } = await captureConsoleWarns(() =>
      getCompetitorBoards(coverErrSql, 10, { username: 'chef_a', hasFullSweep: true })
    );
    assert.equal(boardsOut.length, 1);
    assert.ok(coverLogs.some((l) => l.includes('Board cover fallback warning') && l.includes('[REDACTED_DATABASE_URL]') && !l.includes('supersecret')));

    let snapshotInserted = false;
    const persistErrSql = createMockSql((q) => {
      if (/FROM competitor_board_pins cbp/i.test(q)) secretErr();
      if (/INSERT INTO competitor_history_snapshots/i.test(q)) { snapshotInserted = true; return []; }
      return [];
    });
    const { logs: persistLogs } = await captureConsoleWarns(() =>
      persistCompetitorSyncArtifacts(persistErrSql, { updated: { id: 10, monthly_reach: 1000, profile_views: 2000 }, isPulseOnly: false })
    );
    assert.equal(snapshotInserted, true);
    assert.ok(persistLogs.some((l) => l.includes('Catalog rollup query warning') && l.includes('[REDACTED_DATABASE_URL]') && !l.includes('supersecret')));

    const boardLookupErrSql = createMockSql((q) => {
      if (/SELECT board_id, name[\s\S]*FROM competitor_boards/i.test(q)) secretErr();
      return [];
    });
    const { logs: ingestLogs } = await captureConsoleWarns(() =>
      upsertCompetitorPins(boardLookupErrSql, 10, [{ pin_id: '900000000001', title: 'Pasta', board_name: 'Dinners', save_count: 10 }])
    );
    assert.ok(ingestLogs.some((l) => l.includes('Board lookup warning') && l.includes('[REDACTED_DATABASE_URL]') && !l.includes('supersecret')));

    const knownErrSql = createMockSql((q) => {
      if (/FROM competitor_profiles/i.test(q)) return [{ id: 10, username: 'chef_a', monthly_reach: 5000, profile_views: 9000, last_synced_at: new Date().toISOString() }];
      if (/SELECT DISTINCT pin_id/i.test(q)) secretErr();
      return [];
    });
    const { result: incRes, logs: knownLogs } = await captureConsoleWarns(() =>
      syncCompetitorPins(knownErrSql, 10, 'chef_a', { mode: 'incremental', fetchActivityPinsFn: async () => ({ ok: true, pins: [], nextBookmark: '-end-' }) })
    );
    assert.equal(incRes.ok, true);
    assert.ok(knownLogs.some((l) => l.includes('Known-pin preload warning') && l.includes('[REDACTED_DATABASE_URL]') && !l.includes('supersecret')));
  });

  it('removes resolveNumericCompetitorId exports and consolidates all creator callers onto resolveLocalCompetitorId', async () => {
    for (const [label, mod] of [['competitors-seeds-repo', seedsRepoMod], ['competitors-seeds-and-admin', seedsAdminMod], ['competitors-crud', crudMod]]) {
      assert.equal(typeof mod.resolveLocalCompetitorId, 'function', `${label} must export resolveLocalCompetitorId`);
      assert.equal('resolveNumericCompetitorId' in mod, false, `${label} must no longer export resolveNumericCompetitorId`);
    }
    const smokeSql = createMockSql((q) => (/FROM competitor_profiles/i.test(q) ? [{ id: 15, username: 'consolidated_chef', website_url: 'https://chef.example.com', has_full_sweep: true }] : []));
    assert.deepEqual((await getCompetitorSeeds(smokeSql, 15, { workspaceId: 2 })).seeds, []);
    assert.deepEqual((await getTopDestinationUrls(smokeSql, 15, { workspaceId: 2 })).urls, []);
    assert.deepEqual((await getTopDestinationUrlPins(smokeSql, 15, { workspaceId: 2, slug: '/dish' })).pins, []);
    assert.deepEqual((await getCompetitorRelatedIntersections(smokeSql, 15, { workspaceId: 2 })).intersections, []);
    assert.equal((await fastRefreshCompetitorArchivedPins(smokeSql, 15)).ok, true);
  });
});

describe('34. Bounce-Back #27 — Totals/Boards/Tracked-Pins Velocity Gating & Watchlist-Only Dedup', () => {
  it('gates creator-pins-totals, boards-read-and-detail gain_24h & tracked-pins bulk filter on >= 2 post-anchor UTC days', async () => {
    await runVelocityTotalsBoardsAndTrackedBouncebackTests();
  });

  it('handles watchlist-only single+batch target matching, conflict 400s & fleet/direct dispatch deduplication', async () => {
    await runTargetHelpersAndDispatchDedupBouncebackTests();
  });
});
