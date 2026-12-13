/**
 * tests/20-phase-c-studio-api-and-perf.test.mjs
 *
 * Pure behavioral regression & contract test suite for V6 Phase C:
 * 1. Self-sufficient Creator Studio API (`detail`, `all-pins`, `tracked-pins`, `latest-pins`, +board preview)
 * 2. Hot-endpoint SQL query collapses (`/domains/dossier`, rollup atomic prune, `/pulse/24h`, `/folders/:id`, `listNewbornCandidates`)
 * 3. Fastify v5 response schemas (`CREATOR_DETAIL_200_SCHEMA`, `DOMAINS_LIST_200_SCHEMA`, `PULSE_24H_200_SCHEMA`)
 * 4. Pinterest extraction & hydration speedups (concurrent Pidgets pass-through, `PHASE2_MAX_PINS=1000`, `PHASE2_MAX_DEEP_FALLBACK=100`, AIMD `max=8` + `25ms` pacing)
 * Zero filesystem reads (`node:fs` strictly absent).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { assertCompetitorInWorkspace } from '../src/modules/creators/competitors-seeds-and-admin.mjs';
import { listCompetitorAccountPins } from '../src/modules/creators/creator-pins-list.mjs';
import { getTrackedPinsForCreator } from '../src/modules/creators/tracked-pins-service.mjs';
import { refreshDomainIntelligenceRollup } from '../src/modules/domains/rollup-leaderboard-service.mjs';
import { queryWinnersAndDomains, queryVaultAndVacuum } from '../src/modules/pulse/pulse-queries.mjs';
import { getFolder } from '../src/modules/keywords/folders-read.mjs';
import { listNewbornCandidates } from '../src/modules/newborn/queries-candidates.mjs';
import { AimdConcurrencyController } from '../src/core/pinterest/index.mjs';
import { fetchCreatorLatestPinsPidgets } from '../src/core/pinterest/creators-pidgets.mjs';
import { fetchPinsBatchFromPidgets } from '../src/core/pinterest/pin-pidgets.mjs';
import { checkPinterestCircuitBreaker, resetPinterestCircuitBreaker } from '../src/http/security-and-response.mjs';
import {
  parseWorkerRuntimeEnv, prehydrateCreatorCatalogWithPidgets, runPhase2TrackedPinsHydration
} from '../scripts/creator-velocity-crawler.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp, withMockedGlobalFetch } from './helpers/mock-harness.mjs';

const WORKSPACES_FIXTURE = [
  { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
  { id: 2, name: 'Workspace Two', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
];
const WS_HEADERS = (wid = 1) => ({ 'x-api-key': TEST_API_KEY, 'x-workspace-id': String(wid), 'content-type': 'application/json' });

describe('20. Phase C — Creator Studio API, Isolation & Latest-Pins Previews', () => {
  it('merges assertCompetitorInWorkspace into 1 query and serves self-sufficient GET /api/creators/detail with inline domains[], linkless_summary, following_count & metrics_only isolation', async () => {
    const ownSql = createMockSql((q) => (/creator_workspaces/i.test(q) ? [{
      id: 55, username: 'chef_studio', display_name: 'Chef Studio', following_count: 320,
      monthly_reach: 120000, profile_views: 250000, follower_count: 45000, total_pins: 180, total_boards: 14,
      website_url: 'https://chefstudio.com', owned: true, other_workspace_count: 0, watchlist_mode: 'full_sweep', has_full_sweep: true
    }] : []));
    const owned = await assertCompetitorInWorkspace(ownSql, 55, 2);
    assert.equal(ownSql.calls.length, 1, 'assertCompetitorInWorkspace must execute in exactly 1 SQL query');
    assert.deepEqual([owned.id, owned.username, owned.hasFullSweep, owned.watchlistMode, owned.profile?.following_count], [55, 'chef_studio', true, 'full_sweep', 320]);

    // Full-sweep detail response with Fastify v5 CREATOR_DETAIL_200_SCHEMA + 100% external websites
    let mode = 'full_sweep';
    const detailSql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/creator_workspaces/i.test(q)) {
        return [{
          id: 55, username: 'chef_studio', display_name: 'Chef &amp; Co', following_count: 320,
          monthly_reach: 120000, profile_views: 250000, follower_count: 45000, total_pins: 180, total_boards: 14,
          website_url: 'https://chefstudio.com', avatar_url: 'https://i.pinimg.com/75x75/c.jpg',
          owned: true, other_workspace_count: 0, watchlist_mode: mode, has_full_sweep: mode === 'full_sweep',
          metadata: { custom_extra_flag: true }
        }];
      }
      if (/FROM competitor_boards cb/i.test(q)) {
        return [{ board_id: 'b_1', name: 'Dinners', pin_count: 80, pin_count_delta: 4, is_new_board: false, follower_count: 900, total_saves: 1200, total_repins: 300, url: '/chef_studio/dinners/' }];
      }
      if (/FROM competitor_history_snapshots/i.test(q)) {
        return [{ id: 1, competitor_id: 55, monthly_reach: 120000, recorded_date: '2026-12-01' }];
      }
      if (/WITH base_direct_pins AS MATERIALIZED/i.test(q)) {
        return [{
          resolved_primary_domain: 'chefstudio.com', total_catalog_pins: 100, total_saves: 5000, total_repins: 900,
          total_comments: 40, avg_saves_per_pin: 50, total_daily_velocity: 42.5, max_pin_saves: 800,
          official_urls_count: 20, external_pins_count: 15, external_saves: 750, linkless_pin_count: 25,
          curator_pins: 10, curator_saves: 400, ecosystem_total_pins: 110, ecosystem_total_saves: 5400,
          ecosystem_unique_urls: 24,
          domains_json: [
            { domain: 'chefstudio.com', pin_count: 60, total_saves: 3800, daily_saves_velocity: 30, delta_saves_24h: 35, is_watchlisted: true },
            { domain: 'youtube.com', pin_count: 10, total_saves: 500, daily_saves_velocity: 8, delta_saves_24h: 9, is_watchlisted: false },
            { domain: 'amzn.to', pin_count: 5, total_saves: 250, daily_saves_velocity: 4.5, delta_saves_24h: 5, is_watchlisted: false },
            { domain: 'pinterest.com', pin_count: 3, total_saves: 90, daily_saves_velocity: 1, delta_saves_24h: 1, is_watchlisted: false }
          ]
        }];
      }
      return [];
    });

    const app = makeTestApp({ sql: detailSql });
    try {
      const fullRes = await app.inject({ method: 'GET', url: '/api/creators/detail?id=55&bypass_cache=1', headers: WS_HEADERS(2) });
      assert.equal(fullRes.statusCode, 200);
      const body = fullRes.json();
      assert.deepEqual([body.has_full_sweep, body.watchlist_mode, body.profile.following_count, body.profile.display_name, body.boards.length], [true, 'full_sweep', 320, 'Chef & Co', 1]);
      assert.equal(body.profile.metadata.custom_extra_flag, true, 'additionalProperties: true must preserve extra metadata keys');
      assert.deepEqual(body.domains.map((d) => d.domain), ['chefstudio.com', 'youtube.com', 'amzn.to'], '100% external websites visible; Pinterest internal hosts excluded');
      assert.deepEqual([body.domains[0].is_primary, body.domains[0].is_watchlisted, body.domains[0].share_pct], [true, true, 60]);
      assert.deepEqual(body.linkless_summary, { pin_count: 25, share_pct: 25 });
      assert.equal(detailSql.calls.filter((c) => /WITH base_direct_pins AS MATERIALIZED/i.test(c.sql)).length, 1, 'detail must collapse direct_pins into 1 MATERIALIZED CTE query');

      // Switch to metrics_only: unlocks zero-cookie competitor_boards metadata (null swept sums, 0 competitor_board_pins queries) while binding effectiveFullSweep=false
      mode = 'metrics_only';
      const metricsRes = await app.inject({ method: 'GET', url: '/api/creators/detail?id=55&bypass_cache=1', headers: WS_HEADERS(2) });
      assert.equal(metricsRes.statusCode, 200);
      const mBody = metricsRes.json();
      assert.deepEqual([mBody.has_full_sweep, mBody.watchlist_mode, mBody.boards.length, mBody.boards[0].pin_count_delta, mBody.boards[0].total_saves, mBody.boards[0].total_repins, mBody.profile.total_boards], [false, 'metrics_only', 1, 4, null, null, 14]);
      assert.equal(detailSql.calls.some((c) => /FROM competitor_board_pins cbp JOIN universal_master_pins/i.test(c.sql)), false, 'metrics_only must never query competitor_board_pins fallback');
      const lastMetricsCall = detailSql.calls.filter((c) => /WITH base_direct_pins AS MATERIALIZED/i.test(c.sql)).at(-1);
      assert.equal(lastMetricsCall.values[0], false, 'metrics_only must bind effectiveFullSweep=false to prevent WS1 catalog leak');
    } finally {
      await app.close();
    }
  });

  it('wires folder_id into all-pins & tracked-pins, pushes LATERAL ksp + EXISTS wctp post-LIMIT, and semi-joins ksp_scoped in collapsed totals', async () => {
    const sql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/FROM keyword_folders/i.test(q)) return [{ id: 12, workspace_id: 2, name: 'WS2 Folder', metadata: {} }];
      if (/creator_workspaces/i.test(q)) return [{ id: 55, username: 'chef_studio', website_url: 'https://chefstudio.com', owned: true, other_workspace_count: 0, has_full_sweep: true }];
      if (/FROM (?:public\.)?competitor_profiles/i.test(q)) return [{ id: 55, username: 'chef_studio', website_url: 'https://chefstudio.com', has_full_sweep: true }];
      if (/FROM ordered_paged/i.test(q)) return [{ pin_id: '100000000000555', title: 'Pasta', save_count: 300, repin_count: 50, is_tracked: true, is_ranked: true, full_count: 1 }];
      if (/WITH direct_pins AS MATERIALIZED[\s\S]*ksp_scoped AS MATERIALIZED/i.test(q)) {
        return [{ catalog_total: 10, qualified_total: 4, ranked_total: 2, active_serp_total: 1, vault_serp_total: 1, curator_pins_total: 3, boards_json: [{ board_name: 'Pasta', count: 10 }] }];
      }
      if (/FROM public\.workspace_creator_tracked_pins t/i.test(q)) {
        return /COUNT\(\*\)::int AS total/i.test(q) ? [{ total: 1 }] : [{ pin_id: '100000000000555', save_count: 300, daily_save_velocity: 10 }];
      }
      return [];
    });

    await listCompetitorAccountPins(sql, 55, {
      workspaceId: 2, folderId: 12, hasFullSweep: true,
      prefetchedProfile: { id: 55, username: 'chef_studio', website_url: 'https://chefstudio.com', has_full_sweep: true }
    });
    const listCall = sql.calls.find((c) => /FROM ordered_paged/i.test(c.sql));
    const totalsCall = sql.calls.find((c) => /ksp_scoped AS MATERIALIZED/i.test(c.sql));
    assert.ok(listCall && totalsCall, 'all-pins must run collapsed 2-statement execution (rows + facets/totals)');
    assert.ok(listCall.sql.includes('LIMIT') && listCall.sql.indexOf('LIMIT') < listCall.sql.indexOf('LEFT JOIN LATERAL'), 'LATERAL ksp must execute strictly AFTER LIMIT/OFFSET');
    assert.ok(listCall.sql.indexOf('LIMIT') < listCall.sql.indexOf('public.workspace_creator_tracked_pins wctp'), 'EXISTS workspace_creator_tracked_pins must execute strictly AFTER LIMIT/OFFSET');
    assert.ok(listCall.sql.includes('wctp_f.source_folder_id =') && listCall.values.includes(12), 'folder_id must filter all-pins SQL');
    assert.ok(totalsCall.sql.includes('ksp_sub.pin_id IN (SELECT pin_id FROM all_pin_ids)'), 'totals must semi-join ksp_sub against all_pin_ids');
    assert.equal(sql.calls.filter((c) => /FROM direct_pins/i.test(c.sql)).length, 2, 'direct_pins must execute in 2 statements (rows + collapsed facets/totals), not 5');

    // Tracked pins route + service folder_id filter
    await getTrackedPinsForCreator(sql, { workspaceId: 2, competitorId: 55, sourceFolderId: 12 });
    const trackedCalls = sql.calls.filter((c) => /FROM public\.workspace_creator_tracked_pins/i.test(c.sql));
    assert.ok(trackedCalls.length >= 2 && trackedCalls.every((c) => c.sql.includes('source_folder_id =') && c.values.includes(12)), 'tracked-pins must filter by source_folder_id');
  });

  it('separates www vs pidgets CBs on latest-pins, unlocks zero-cookie board latest-pins in metrics_only, and mounts exact 177 total / 149 /api/* routes', async () => {
    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/creator_workspaces/i.test(q)) {
        const u = String(vals[0] || '').toLowerCase();
        if (u === 'metrics_chef') return [{ id: 81, username: 'metrics_chef', owned: true, other_workspace_count: 0, has_full_sweep: false, watchlist_mode: 'metrics_only' }];
        return [{ id: 80, username: 'live_chef', owned: true, other_workspace_count: 0, has_full_sweep: true, watchlist_mode: 'full_sweep' }];
      }
      if (/FROM competitor_boards/i.test(q)) {
        const cid = Number(vals[1]);
        if (String(vals[0]) === 'b_owned' && (cid === 80 || cid === 81)) {
          const slugOwner = cid === 81 ? 'metrics_chef' : 'live_chef';
          return [{ board_id: 'b_owned', name: 'Summer Salad', url: `/${slugOwner}/summer-salad/`, pin_count: 42, metadata: {} }];
        }
        if (String(vals[0]) === 'b_group' && cid === 81) {
          return [{ board_id: 'b_group', name: 'HOLIDAY STUFF!', url: 'https://www.pinterest.com/TeachandCreateToday/holiday-stuff/', pin_count: 150, metadata: { is_collaborative: true, owner_username: 'TeachandCreateToday' } }];
        }
        return [];
      }
      if (/WITH visible_pins/i.test(q)) return [{ pin_id: '900000000001' }];
      return [];
    });

    const app = makeTestApp({ sql });
    const mountedRoutes = new Set();
    app.addHook('onRoute', (routeOptions) => {
      const methods = Array.isArray(routeOptions.method) ? routeOptions.method : [routeOptions.method];
      for (const m of methods) {
        if (m !== 'HEAD') mountedRoutes.add(`${m} ${routeOptions.url}`);
      }
    });
    resetPinterestCircuitBreaker();
    try {
      await app.ready();
      // Route count check: 177 total non-HEAD / 149 /api/* (onRoute after makeTestApp sees 176 + 1 pre-registered GET /api/health)
      const apiRoutes = [...mountedRoutes].filter((k) => k.includes(' /api/'));
      for (const r of [
        'GET /api/creators/:username/boards/:boardId/latest-pins', 'POST /api/domains/enrich',
        'POST /api/pins/:pin_id/related-pins/track', 'POST /api/pins/:pin_id/related-pins/track-batch',
        'POST /api/folders/:id/tracked-pins/dismiss',
        'GET /api/keywords/:keywordId/newborn', 'POST /api/keywords/:keywordId/newborn/extract',
        'GET /radar', 'GET /pin/:pin_id',
        'GET /api/folders/:id/taxonomy', 'GET /api/folders/:id/taxonomy/pins', 'POST /api/cache/post-crawl-fanout',
        'POST /api/folders/:id/taxonomy/sync', 'POST /api/keywords/:keywordId/taxonomy/sync',
        'GET /api/keywords/:keywordId/taxonomy', 'GET /api/keywords/:keywordId/taxonomy/pins'
      ]) assert.ok(mountedRoutes.has(r), `Missing route: ${r}`);
      for (const retired of [
        'GET /pulse', 'GET /pins/:pin_id', 'GET /campaigns/:folderId/inbox',
        'GET /api/domains/blueprint',
        'GET /api/creators/related-pins/seeds', 'POST /api/creators/related-pins/seeds', 'DELETE /api/creators/related-pins/seeds',
        'GET /api/creators/related-pins/intersections', 'POST /api/creators/related-pins/dispatch-workflow',
        'POST /api/folders/:id/tracked-pins/sync-top-n',
        'GET /api/newborn/settings', 'PATCH /api/newborn/settings'
      ]) assert.equal(mountedRoutes.has(retired), false, `Retired ${retired} must be removed`);
      const healthRes = await app.inject({ method: 'GET', url: '/api/health', headers: WS_HEADERS(1) });
      assert.equal(healthRes.statusCode, 200, 'Pre-registered GET /api/health must return 200');
      assert.equal(mountedRoutes.size + 1, 177, `Expected exact 177 mounted non-HEAD routes (Phase 2), got ${mountedRoutes.size + 1}`);
      assert.equal(apiRoutes.length + 1, 149, `Expected exact 149 mounted /api/* routes (Phase 2), got ${apiRoutes.length + 1}`);

      // A. Board latest-pins happy path (full_sweep + metrics_only + group-board owner URL parsing + pin_id dedup)
      const boardFetchUrls = [];
      await withMockedGlobalFetch(async (url) => {
        boardFetchUrls.push(String(url));
        return new Response(JSON.stringify({
          data: {
            board: { name: 'Summer Salad', pin_count: 42 },
            pins: [
              { id: '900000000001', description: 'In Workspace DB', repin_count: 20, images: { '237x': { url: 'https://i.pinimg.com/236x/a.jpg' } } },
              { id: '900000000001', description: 'Duplicate In DB', repin_count: 20, images: { '237x': { url: 'https://i.pinimg.com/236x/a.jpg' } } },
              { id: '900000000002', description: 'External New Pin', repin_count: 5, images: { '237x': { url: 'https://i.pinimg.com/236x/b.jpg' } } }
            ]
          }
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }, async () => {
        const okBoard = await app.inject({ method: 'GET', url: '/api/creators/live_chef/boards/b_owned/latest-pins', headers: WS_HEADERS(2), remoteAddress: '127.0.0.41' });
        assert.equal(okBoard.statusCode, 200);
        const bJson = okBoard.json();
        assert.deepEqual([bJson.success, bJson.count, bJson.board.board_id, bJson.pins[0].in_workspace_db, bJson.pins[1].in_workspace_db], [true, 2, 'b_owned', true, false]);
        assert.ok(sql.calls.some((c) => /WITH visible_pins/i.test(c.sql)), 'in_workspace_db must use workspace-safe queryWorkspaceOwnedPinIds');

        const metricsPeek = await app.inject({ method: 'GET', url: '/api/creators/metrics_chef/boards/b_owned/latest-pins', headers: WS_HEADERS(2), remoteAddress: '127.0.0.41' });
        assert.equal(metricsPeek.statusCode, 200, 'Zero-cookie Board Peek 50 must be unlocked in metrics_only');
        assert.equal(metricsPeek.json().pins[0].in_workspace_db, true);

        const groupPeek = await app.inject({ method: 'GET', url: '/api/creators/metrics_chef/boards/b_group/latest-pins', headers: WS_HEADERS(2), remoteAddress: '127.0.0.41' });
        assert.equal(groupPeek.statusCode, 200, 'Group board Peek 50 must parse board owner from boardRow.url');
        assert.ok(boardFetchUrls.some((u) => u.includes('boards/teachandcreatetoday/holiday-stuff/pins/')), 'Group board Pidgets URL must target teachandcreatetoday/holiday-stuff');
      });

      const fsBlocked = await app.inject({ method: 'GET', url: '/api/creators/board-detail?username=metrics_chef&board=Summer%20Salad', headers: WS_HEADERS(2), remoteAddress: '127.0.0.41' });
      assert.equal(fsBlocked.statusCode, 403);
      assert.equal(fsBlocked.json().error, 'FULL_SWEEP_REQUIRED');

      const foreignBoard = await app.inject({ method: 'GET', url: '/api/creators/live_chef/boards/b_foreign/latest-pins', headers: WS_HEADERS(2), remoteAddress: '127.0.0.41' });
      assert.equal(foreignBoard.statusCode, 404);

      // B. RSS 429 + Pidgets 200 (incl. duplicate pin_id dedup) -> returns 200 with unique pins + in_workspace_db, trips ONLY 'www' CB
      const env1 = {};
      await withMockedGlobalFetch(async (url) => {
        if (String(url).includes('feed.rss')) return new Response('rate limited', { status: 429 });
        return new Response(JSON.stringify({
          data: {
            user: { full_name: 'Live Chef' },
            pins: [{ id: '900000000001', description: 'In DB First', repin_count: 12 }, { id: '900000000001', description: 'In DB Dup', repin_count: 99 }, { id: '900000000002', description: 'New', repin_count: 3 }]
          }
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }, async () => {
        const rssFailRes = await app.inject({ method: 'GET', url: '/api/creators/live_chef/latest-pins', headers: WS_HEADERS(2), remoteAddress: '127.0.0.42' });
        assert.equal(rssFailRes.statusCode, 200);
        const rPins = rssFailRes.json().pins;
        assert.deepEqual(rPins.map((p) => p.pin_id), ['900000000001', '900000000002'], 'fetchCreatorLatestPinsPidgets must deduplicate duplicate pin_ids');
        assert.deepEqual([rPins[0].title, rPins[0].in_workspace_db, rPins[1].in_workspace_db], ['In DB First', true, false]);
      });
      assert.equal(Boolean((await checkPinterestCircuitBreaker(env1, 'www'))?.active), true, 'RSS 429 must trip www CB');
      assert.equal(await checkPinterestCircuitBreaker(env1, 'pidgets'), null, 'RSS 429 must NOT trip pidgets CB');

      // C. With 'www' CB open -> skips optional feed.rss completely and succeeds via Pidgets
      const seenUrls = [];
      await withMockedGlobalFetch(async (url) => {
        seenUrls.push(String(url));
        return new Response(JSON.stringify({
          data: { user: { full_name: 'Live Chef' }, pins: [{ id: '900000000001', description: 'In DB', repin_count: 12 }] }
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }, async () => {
        const skipRssRes = await app.inject({ method: 'GET', url: '/api/creators/live_chef/latest-pins', headers: WS_HEADERS(2), remoteAddress: '127.0.0.43' });
        assert.equal(skipRssRes.statusCode, 200);
        assert.equal(seenUrls.some((u) => u.includes('feed.rss')), false, 'Open www CB must skip optional feed.rss');
      });

      // D. Pidgets 502 + RSS 200 (isolated breakers) must NEVER set ok=true / empty pins; HTTP route Pidgets 429 returns 429 & trips 'pidgets' CB
      const pid502Res = await withMockedGlobalFetch(async (url) => {
        if (String(url).includes('widgets.pinterest.com')) return new Response('bad gateway', { status: 502 });
        return new Response('<rss><channel><item><link>https://www.pinterest.com/pin/900000000001/</link></item></channel></rss>', { status: 200 });
      }, () => fetchCreatorLatestPinsPidgets('live_chef', { circuitBreaker: null, wwwCircuitBreaker: null, skipRss: false }));
      assert.equal(pid502Res.ok, false, 'Pidgets 502 + RSS 200 must NEVER report ok=true');
      assert.equal(pid502Res.status, 502);
      assert.equal(pid502Res.rss_status, 200);

      await withMockedGlobalFetch(async (url) => {
        if (String(url).includes('widgets.pinterest.com')) return new Response('rate limited', { status: 429 });
        return new Response('<rss><channel><item><link>https://www.pinterest.com/pin/900000000001/</link></item></channel></rss>', { status: 200 });
      }, async () => {
        const pidFailRes = await app.inject({ method: 'GET', url: '/api/creators/live_chef/latest-pins', headers: WS_HEADERS(2), remoteAddress: '127.0.0.44' });
        assert.equal(pidFailRes.statusCode, 429, 'Pidgets 429 must NEVER return HTTP 200 empty pins');
      });
      assert.equal(Boolean((await checkPinterestCircuitBreaker(env1, 'pidgets'))?.active), true, 'Pidgets 429 must trip pidgets CB');
    } finally {
      resetPinterestCircuitBreaker();
      await app.close();
    }
  });
});

describe('20. Phase C — Hot-Endpoint SQL Collapses & Fastify v5 Schemas', () => {
  it('enforces 1-probe domain allowlist, /dossier 404 parity, atomic rollup empty-workspace prune, and DOMAINS_LIST_200_SCHEMA', async () => {
    const domSql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/FROM keyword_folders/i.test(q)) return [{ id: 10, workspace_id: 2, name: 'F10', metadata: {} }];
      if (/\bAS allowed\b/i.test(q)) return [{ allowed: true }];
      if (/FROM workspace_watchlist/i.test(q) && /\bAS dom\b/i.test(q)) return [{ dom: 'chefstudio.com' }];
      if (/FROM domain_intelligence_rollup r/i.test(q)) {
        return [{
          domain: 'chefstudio.com', total_pins: 20, catalog_only_pins: 5, unique_urls: 10, pins_per_url: 2,
          active_serp_pins: 12, top3_pins: 4, top10_pins: 8, rank_11_50_pins: 4, displaced_pins: 1,
          best_rank: 1, avg_rank: 6.5, visibility_score: 140, total_saves: 4000, avg_saves: 200,
          total_repins: 600, daily_saves_velocity: 22.5, avg_velocity: 4.5, accounts_count: 1,
          sample_accounts: ['chef_studio'], decay_rate_pct: 5, arbitrage_score: 88.5, total_filtered_domains: 1
        }];
      }
      return [];
    });

    const app = makeTestApp({ sql: domSql });
    try {
      // Unscoped /api/domains/dossier uses single-query allowlist probe (8 -> 1)
      const unscopedDossier = await app.inject({ method: 'GET', url: '/api/domains/dossier?domain=chefstudio.com&bypass_cache=1', headers: WS_HEADERS(2) });
      assert.equal(unscopedDossier.statusCode, 200);
      const allowProbes = domSql.calls.filter((c) => /\bAS allowed\b/i.test(c.sql));
      assert.equal(allowProbes.length, 1, '/dossier must use single-query allowlist probe (8 -> 1)');

      // Scoped /api/domains/dossier with folder_id and 0 total_pins -> 404 NOT_FOUND parity matching /blueprint
      const dossierRes = await app.inject({ method: 'GET', url: '/api/domains/dossier?domain=chefstudio.com&folder_id=10&bypass_cache=1', headers: WS_HEADERS(2) });
      assert.equal(dossierRes.statusCode, 404);
      assert.equal(dossierRes.json().error, 'NOT_FOUND');

      // /api/domains serialized cleanly through DOMAINS_LIST_200_SCHEMA + SSRF-safe POST /api/domains/enrich
      const listRes = await app.inject({ method: 'GET', url: '/api/domains?bypass_cache=1', headers: WS_HEADERS(2) });
      assert.equal(listRes.statusCode, 200);
      assert.equal(listRes.json().domains[0].domain, 'chefstudio.com');
      assert.equal(listRes.json().overview.total_domains, 1);

      const ssrfRes = await app.inject({ method: 'POST', url: '/api/domains/enrich', headers: WS_HEADERS(2), payload: { domain: '127.0.0.1' } });
      assert.equal(ssrfRes.statusCode, 400, 'POST /api/domains/enrich must reject loopback/private SSRF targets');
    } finally {
      await app.close();
    }

    // Atomic single-CTE rollup refresh: no 2nd GROUP BY in deduped_pins, COUNT(*), ORDER BY e.domain ASC, single atomic prune CTE
    const rollupSql = createMockSql(() => []);
    const rOut = await refreshDomainIntelligenceRollup(rollupSql, { workspaceId: 2 });
    assert.equal(rOut.success, true);
    assert.equal(rOut.count, 0, 'Empty workspace rollup refresh must still succeed with count=0 while pruning stale rows atomically');
    const writeCalls = rollupSql.calls.filter((c) => !/set_config/i.test(c.sql));
    assert.equal(writeCalls.length, 1, 'Single-workspace rollup refresh must execute in 1 atomic write CTE statement (plus optional statement_timeout)');
    const rSql = writeCalls[0].sql;
    assert.ok(rSql.includes('ORDER BY e.domain ASC'), 'INSERT must order by e.domain ASC for deterministic lock order');
    assert.ok(rSql.includes('pruned AS (') && rSql.includes('DELETE FROM domain_intelligence_rollup dir'), 'Prune must be folded into atomic write CTE');
    assert.ok(rSql.includes('NOT EXISTS (SELECT 1 FROM upserted u') && rSql.includes('NOT EXISTS (SELECT 1 FROM enriched e'), 'Atomic prune must delete stale rows even when upserted=0 without deleting unchanged live rows');
    assert.equal(/COUNT\(DISTINCT dp\.pin_id\)/i.test(rSql), false, 'Redundant COUNT(DISTINCT dp.pin_id) over deduped_pins must be replaced by COUNT(*)');
  });

  it('optimizes /api/pulse/24h (shared CTE, single winners query, single-CTE vault/vacuum, PULSE_24H_200_SCHEMA), /api/folders/:id, and listNewbornCandidates', async () => {
    const winnersSql = createMockSql(() => []);
    const winnersOut = await queryWinnersAndDomains(winnersSql, 2, null);
    assert.equal(winnersSql.calls.length, 1, 'queryWinnersAndDomains must execute only the scoped winners query (0 redundant domainRollups queries)');
    assert.equal(winnersSql.calls.some((c) => /FROM domain_intelligence_rollup/i.test(c.sql)), false);
    assert.deepEqual(winnersOut.paWinners, []);

    const vvSql = createMockSql(() => [{ vacuum_rows: [{ keyword_id: 5, keyword_text: 'Bread', displaced_24h_count: 2 }], vault_pins: [{ pin_id: '100000000000009', title: 'Sourdough' }] }]);
    const vv = await queryVaultAndVacuum(vvSql, null, 2);
    assert.equal(vvSql.calls.length, 1, 'queryVaultAndVacuum must execute in 1 single CTE query');
    assert.equal(vv.vaultPins.length, 1);
    assert.equal(vv.vacuumRows.length, 1);

    // /api/pulse/24h endpoint wired with PULSE_24H_200_SCHEMA and dead V4 fields removed
    const pulseSql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/base_serp_and_tracked AS MATERIALIZED/i.test(q)) {
        return [{ total_active_serp_pins: 12, active_pins_24h: 12, pins_gaining_in_window: 5, active_domains_24h: 3, active_creators_24h: 2, avg_velocity_24h: 11.4, max_velocity_24h: 25, total_delta_saves_24h: 57, rollup_refreshed_at: '2026-12-07T01:00:00.000Z' }];
      }
      return [];
    });
    const pulseApp = makeTestApp({ sql: pulseSql });
    try {
      const pRes = await pulseApp.inject({ method: 'GET', url: '/api/pulse/24h?bypass_cache=1', headers: WS_HEADERS(2) });
      assert.equal(pRes.statusCode, 200);
      const pBody = pRes.json();
      assert.deepEqual([pBody.kpis.total_active_serp_pins, pBody.kpis.active_domains_24h, pBody.kpis.matview_refreshed_at, pBody.kpis.from_matview, pBody.pinarchive_winners], [12, 3, undefined, undefined, undefined]);
      assert.ok(pulseSql.calls.some((c) => /base_serp_and_tracked AS MATERIALIZED/i.test(c.sql)));
    } finally {
      await pulseApp.close();
    }

    // getFolder parallel Promise.all + workspace-scoped dead_owned_creator_handles
    const folderSql = createMockSql(() => []);
    assert.equal(await getFolder(folderSql, 99, { workspaceId: 2 }), null);
    assert.equal(folderSql.calls.length, 2, 'getFolder must run querySingleFolderWithCounts and queryFolderItems in parallel');
    const folderQuery = folderSql.calls.find((c) => /dead_owned_creator_handles/i.test(c.sql));
    assert.ok(folderQuery && /LOWER\(TRIM\(BOTH FROM REPLACE\(COALESCE\(cp\.username, ''\), '@', ''\)\)\) IN \(SELECT creator_key FROM folder_pins/i.test(folderQuery.sql), 'dead_owned_creator_handles must scope strictly to normalized folder_pins handles');

    // listNewbornCandidates bounded Wave-1 workspace-velocity-sql One-Time Filter LATERAL
    const nbSql = createMockSql(() => []);
    await listNewbornCandidates(nbSql, { workspace_id: 2 });
    const nbCall = nbSql.calls.find((c) => /FROM workspace_newborn_pins wnp/i.test(c.sql) && /ws_nb_anchors/i.test(c.sql));
    assert.ok(nbCall && /LEFT JOIN LATERAL/i.test(nbCall.sql) && /LIMIT 2/i.test(nbCall.sql), 'listNewbornCandidates must use bounded LEFT JOIN LATERAL (... LIMIT 2)');
    assert.match(nbCall.sql, /ws_gate\.needs_ws_escalation/i, 'listNewbornCandidates must gate pins_daily_metrics with One-Time Filter');
    assert.match(nbCall.sql, /ws_vel\.daily_save_velocity/i, 'listNewbornCandidates must project Wave-1 workspace-anchored velocity');
  });
});

describe('20. Phase C — Pinterest Extraction & Hydration Speedups', () => {
  it('passes full pidgetsIds concurrently, raises PHASE2_MAX_PINS=1000 & PHASE2_MAX_DEEP_FALLBACK=100, caps Stage 2 fallbacks, and tunes widgets AIMD max=8 + 25ms pacing', async () => {
    const defCfg = parseWorkerRuntimeEnv({});
    const clampedCfg = parseWorkerRuntimeEnv({ PHASE2_MAX_PINS: '99999', PHASE2_MAX_DEEP_FALLBACK: '50' });
    assert.deepEqual([defCfg.phase2MaxPins, defCfg.phase2MaxDeepFallback, clampedCfg.phase2MaxPins, clampedCfg.phase2MaxDeepFallback], [1000, 100, 5000, 50]);

    const ac = new AbortController();
    const calls = [];
    const sampleRows = Array.from({ length: 120 }, (_, i) => ({ pin_id: String(97000000000001 + i) }));
    await prehydrateCreatorCatalogWithPidgets(sampleRows, {
      useFreshnessGate: false, includeAllValidPins: true, signal: ac.signal,
      batchPidgetsFn: async (ids, opts) => {
        calls.push({ len: ids.length, concurrency: opts?.concurrency, hasSignal: opts?.signal === ac.signal });
        return new Map();
      }
    });
    assert.deepEqual(calls, [{ len: 120, concurrency: 4, hasSignal: true }]);

    const fiveTracked = Array.from({ length: 5 }, (_, i) => ({
      pin_id: String(96000000000001 + i), competitor_id: 10, save_count: 10, repin_count: 2,
      is_hydrated: false, is_linkless: false, title: 'T', updated_at: '2026-12-01T00:00:00.000Z', last_metrics_updated_at: '2026-12-01T00:00:00.000Z'
    }));
    const p2Sql = createMockSql((q) => (/FROM public\.workspace_creator_tracked_pins/i.test(q) ? fiveTracked : []));
    let deepCalls = 0;
    const p2Res = await runPhase2TrackedPinsHydration(p2Sql, {
      workerIndex: 0, workerTotal: 1, workspaceId: 1, forceRefresh: true, skipJitter: true, maxDeepFallback: 2,
      batchPidgetsFn: async () => new Map(),
      fetchPinFromPinResourceFn: async (id) => {
        deepCalls += 1;
        return { pin_id: id, saves: 25, repins: 5, has_explicit_saves: true, has_explicit_repins: true };
      },
      fetchPinFromPinterestFn: async () => null,
      ingestPinsBatchFn: async () => ({ inserted: 0, updated: 0 })
    });
    assert.deepEqual([deepCalls, p2Res.deepFallbackCount, p2Res.deepFallbackCappedCount], [2, 2, 3]);

    const aimd = new AimdConcurrencyController();
    for (let i = 0; i < 100; i++) aimd.recordSuccess('widgets', 120, 200);
    assert.equal(aimd.getLimit('widgets'), 8, 'widgets AIMD max must be 8');
    const [fastDelays, slowDelays] = [[], []];
    const ids100 = Array.from({ length: 100 }, (_, i) => String(95000000000001 + i));
    const emptyPidgets = async () => new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    await withMockedGlobalFetch(emptyPidgets, () => fetchPinsBatchFromPidgets(ids100, { concurrency: 1, aimdController: aimd, sleepFn: async (ms) => { fastDelays.push(ms); } }));
    assert.deepEqual(fastDelays, [25], 'Inter-chunk delay must be 25ms when widgets AIMD limit >= 4');
    const lowAimd = new AimdConcurrencyController();
    lowAimd.recordFailure('widgets', 429);
    await withMockedGlobalFetch(emptyPidgets, () => fetchPinsBatchFromPidgets(ids100, { concurrency: 1, aimdController: lowAimd, sleepFn: async (ms) => { slowDelays.push(ms); } }));
    assert.ok(slowDelays.length === 1 && slowDelays[0] >= 50, `Inter-chunk delay must back off >= 50ms when AIMD limit < 4, got ${slowDelays}`);
  });
});
