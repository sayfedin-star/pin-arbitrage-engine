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
  parseWorkerRuntimeEnv,
  prehydrateCreatorCatalogWithPidgets,
  runPhase2TrackedPinsHydration
} from '../scripts/creator-velocity-crawler.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp, withMockedGlobalFetch } from './helpers/mock-harness.mjs';

const WORKSPACES_FIXTURE = [
  { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
  { id: 2, name: 'Workspace Two', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
];
const WS_HEADERS = (wid = 1) => ({ 'x-api-key': TEST_API_KEY, 'x-workspace-id': String(wid), 'content-type': 'application/json' });

describe('20. Phase C — Creator Studio API, Isolation & Latest-Pins Previews', () => {
  it('merges assertCompetitorInWorkspace into 1 query and serves self-sufficient GET /api/creators/detail with inline domains[], linkless_summary, following_count & metrics_only isolation', async () => {
    const ownSql = createMockSql((q) => {
      if (/creator_workspaces/i.test(q)) {
        return [{
          id: 55, username: 'chef_studio', display_name: 'Chef Studio', following_count: 320,
          monthly_reach: 120000, profile_views: 250000, follower_count: 45000, total_pins: 180, total_boards: 14,
          website_url: 'https://chefstudio.com', owned: true, other_workspace_count: 0,
          watchlist_mode: 'full_sweep', has_full_sweep: true
        }];
      }
      return [];
    });
    const owned = await assertCompetitorInWorkspace(ownSql, 55, 2);
    assert.equal(ownSql.calls.length, 1, 'assertCompetitorInWorkspace must execute in exactly 1 SQL query');
    assert.equal(owned.id, 55);
    assert.equal(owned.username, 'chef_studio');
    assert.equal(owned.hasFullSweep, true);
    assert.equal(owned.watchlistMode, 'full_sweep');
    assert.equal(owned.profile?.following_count, 320);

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
        return [{ board_id: 'b_1', name: 'Dinners', pin_count: 80, follower_count: 900, url: '/chef_studio/dinners/' }];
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
      assert.equal(body.has_full_sweep, true);
      assert.equal(body.watchlist_mode, 'full_sweep');
      assert.equal(body.profile.following_count, 320);
      assert.equal(body.profile.display_name, 'Chef & Co');
      assert.equal(body.profile.metadata.custom_extra_flag, true, 'additionalProperties: true must preserve extra metadata keys');
      assert.equal(body.boards.length, 1);
      assert.deepEqual(body.domains.map((d) => d.domain), ['chefstudio.com', 'youtube.com', 'amzn.to'], '100% external websites visible; Pinterest internal hosts excluded');
      assert.equal(body.domains[0].is_primary, true);
      assert.equal(body.domains[0].is_watchlisted, true);
      assert.equal(body.domains[0].share_pct, 60);
      assert.deepEqual(body.linkless_summary, { pin_count: 25, share_pct: 25 });
      const metricsCalls = detailSql.calls.filter((c) => /WITH base_direct_pins AS MATERIALIZED/i.test(c.sql));
      assert.equal(metricsCalls.length, 1, 'detail must collapse direct_pins into 1 MATERIALIZED CTE query');

      // Switch to metrics_only: must skip competitor_boards, preserve profile.total_boards, and pass effectiveFullSweep=false
      mode = 'metrics_only';
      const boardsBefore = detailSql.calls.filter((c) => /FROM competitor_boards cb/i.test(c.sql)).length;
      const metricsRes = await app.inject({ method: 'GET', url: '/api/creators/detail?id=55&bypass_cache=1', headers: WS_HEADERS(2) });
      assert.equal(metricsRes.statusCode, 200);
      const mBody = metricsRes.json();
      assert.equal(mBody.has_full_sweep, false);
      assert.equal(mBody.watchlist_mode, 'metrics_only');
      assert.deepEqual(mBody.boards, []);
      assert.equal(mBody.profile.total_boards, 14);
      assert.equal(detailSql.calls.filter((c) => /FROM competitor_boards cb/i.test(c.sql)).length, boardsBefore, 'metrics_only must never query competitor_boards');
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

  it('separates www vs pidgets CBs on latest-pins, adds board latest-pins with full_sweep + workspace-safe in_workspace_db, and mounts exact 180 total (with /pulse SSR parity) / 148 /api/* routes', async () => {
    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/creator_workspaces/i.test(q)) {
        const u = String(vals[0] || '').toLowerCase();
        if (u === 'metrics_chef') return [{ id: 81, username: 'metrics_chef', owned: true, other_workspace_count: 0, has_full_sweep: false, watchlist_mode: 'metrics_only' }];
        return [{ id: 80, username: 'live_chef', owned: true, other_workspace_count: 0, has_full_sweep: true, watchlist_mode: 'full_sweep' }];
      }
      if (/FROM competitor_boards/i.test(q)) {
        return String(vals[0]) === 'b_owned' && Number(vals[1]) === 80
          ? [{ board_id: 'b_owned', name: 'Summer Salad', url: '/live_chef/summer-salad/', pin_count: 42 }]
          : [];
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
      // Route count check: Phase E1 (179 total / 148 /api/*) + Stage 3 `/pulse` SSR parity = 180 total / 148 /api/*
      const apiRoutes = [...mountedRoutes].filter((k) => k.includes(' /api/'));
      assert.ok(mountedRoutes.has('GET /api/creators/:username/boards/:boardId/latest-pins'), 'New board latest-pins route must be mounted');
      assert.ok(mountedRoutes.has('GET /pulse'), 'Stage 3 /pulse SSR parity route must be mounted');
      assert.equal(mountedRoutes.size, 180, `Expected exact 180 mounted non-HEAD routes (Stage 3 /pulse SSR parity), got ${mountedRoutes.size}`);
      assert.equal(apiRoutes.length, 148, `Expected exact 148 mounted /api/* routes after Phase E1, got ${apiRoutes.length}`);

      // A. Board latest-pins happy path (200 + workspace-safe in_workspace_db), 403 FULL_SWEEP_REQUIRED, and 404 foreign board
      await withMockedGlobalFetch(async () => new Response(JSON.stringify({
        data: {
          board: { name: 'Summer Salad', pin_count: 42 },
          pins: [
            { id: '900000000001', description: 'In Workspace DB', repin_count: 20, images: { '237x': { url: 'https://i.pinimg.com/236x/a.jpg' } } },
            { id: '900000000002', description: 'External New Pin', repin_count: 5, images: { '237x': { url: 'https://i.pinimg.com/236x/b.jpg' } } }
          ]
        }
      }), { status: 200, headers: { 'content-type': 'application/json' } }), async () => {
        const okBoard = await app.inject({ method: 'GET', url: '/api/creators/live_chef/boards/b_owned/latest-pins', headers: WS_HEADERS(2), remoteAddress: '127.0.0.41' });
        assert.equal(okBoard.statusCode, 200);
        const bJson = okBoard.json();
        assert.equal(bJson.success, true);
        assert.equal(bJson.count, 2);
        assert.equal(bJson.board.board_id, 'b_owned');
        assert.equal(bJson.pins[0].in_workspace_db, true);
        assert.equal(bJson.pins[1].in_workspace_db, false);
        assert.ok(sql.calls.some((c) => /WITH visible_pins/i.test(c.sql)), 'in_workspace_db must use workspace-safe queryWorkspaceOwnedPinIds');
      });

      const fsBlocked = await app.inject({ method: 'GET', url: '/api/creators/metrics_chef/boards/b_owned/latest-pins', headers: WS_HEADERS(2), remoteAddress: '127.0.0.41' });
      assert.equal(fsBlocked.statusCode, 403);
      assert.equal(fsBlocked.json().error, 'FULL_SWEEP_REQUIRED');

      const foreignBoard = await app.inject({ method: 'GET', url: '/api/creators/live_chef/boards/b_foreign/latest-pins', headers: WS_HEADERS(2), remoteAddress: '127.0.0.41' });
      assert.equal(foreignBoard.statusCode, 404);

      // B. RSS 429 + Pidgets 200 -> returns 200 with pins + in_workspace_db, trips ONLY 'www' CB (NOT 'pidgets')
      const env1 = {};
      await withMockedGlobalFetch(async (url) => {
        if (String(url).includes('feed.rss')) return new Response('rate limited', { status: 429 });
        return new Response(JSON.stringify({
          data: {
            user: { full_name: 'Live Chef' },
            pins: [{ id: '900000000001', description: 'In DB', repin_count: 12 }, { id: '900000000002', description: 'New', repin_count: 3 }]
          }
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }, async () => {
        const rssFailRes = await app.inject({ method: 'GET', url: '/api/creators/live_chef/latest-pins', headers: WS_HEADERS(2), remoteAddress: '127.0.0.42' });
        assert.equal(rssFailRes.statusCode, 200);
        assert.equal(rssFailRes.json().pins.length, 2);
        assert.equal(rssFailRes.json().pins[0].in_workspace_db, true);
        assert.equal(rssFailRes.json().pins[1].in_workspace_db, false);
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

      // /api/domains serialized cleanly through DOMAINS_LIST_200_SCHEMA
      const listRes = await app.inject({ method: 'GET', url: '/api/domains?bypass_cache=1', headers: WS_HEADERS(2) });
      assert.equal(listRes.statusCode, 200);
      assert.equal(listRes.json().domains[0].domain, 'chefstudio.com');
      assert.equal(listRes.json().overview.total_domains, 1);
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

  it('optimizes /api/pulse/24h (shared CTE, rollup refreshed_at, 0 redundant EXISTS, single-CTE vault/vacuum, PULSE_24H_200_SCHEMA), /api/folders/:id, and listNewbornCandidates', async () => {
    const winnersSql = createMockSql(() => []);
    await queryWinnersAndDomains(winnersSql, 2, null);
    const unscopedDomCall = winnersSql.calls.find((c) => /FROM domain_intelligence_rollup dir/i.test(c.sql));
    assert.ok(unscopedDomCall, 'queryWinnersAndDomains must query domain_intelligence_rollup');
    assert.equal(/EXISTS\s*\(/i.test(unscopedDomCall.sql), false, 'Unscoped queryWinnersAndDomains (safeFid === null) must drop all 5 redundant EXISTS subqueries');

    const scopedSql = createMockSql(() => []);
    await queryWinnersAndDomains(scopedSql, 2, 15);
    const scopedDomCall = scopedSql.calls.find((c) => /FROM domain_intelligence_rollup dir/i.test(c.sql));
    assert.ok(/EXISTS\s*\(/i.test(scopedDomCall.sql), 'Folder-scoped queryWinnersAndDomains must retain folder EXISTS filter');

    const vvSql = createMockSql(() => [{ vacuum_rows: [{ keyword_id: 5, keyword_text: 'Bread', displaced_24h_count: 2 }], vault_pins: [{ pin_id: '100000000000009', title: 'Sourdough' }] }]);
    const vv = await queryVaultAndVacuum(vvSql, null, 2);
    assert.equal(vvSql.calls.length, 1, 'queryVaultAndVacuum must execute in 1 single CTE query');
    assert.equal(vv.vaultPins.length, 1);
    assert.equal(vv.vacuumRows.length, 1);

    // /api/pulse/24h endpoint wired with rollup refreshed_at + PULSE_24H_200_SCHEMA
    const pulseSql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/base_serp_and_tracked AS MATERIALIZED/i.test(q)) {
        return [{ active_pins: 12, tracked_keywords: 4, top10_pins: 6, rising_pins: 5, vault_displaced: 1, total_domains: 3, active_creators: 2, avg_velocity: 11.4, rollup_refreshed_at: '2026-12-07T01:00:00.000Z' }];
      }
      return [];
    });
    const pulseApp = makeTestApp({ sql: pulseSql });
    try {
      const pRes = await pulseApp.inject({ method: 'GET', url: '/api/pulse/24h?bypass_cache=1', headers: WS_HEADERS(2) });
      assert.equal(pRes.statusCode, 200);
      assert.equal(pRes.json().kpis.matview_refreshed_at, '2026-12-07T01:00:00.000Z');
      assert.ok(pulseSql.calls.some((c) => /base_serp_and_tracked AS MATERIALIZED/i.test(c.sql)));
    } finally {
      await pulseApp.close();
    }

    // getFolder parallel Promise.all + workspace-scoped dead_owned_creator_handles
    const folderSql = createMockSql((q) => {
      if (/FROM keyword_folders f/i.test(q)) return [];
      return [];
    });
    const missingFolder = await getFolder(folderSql, 99, { workspaceId: 2 });
    assert.equal(missingFolder, null);
    assert.equal(folderSql.calls.length, 2, 'getFolder must run querySingleFolderWithCounts and queryFolderItems in parallel');
    const folderQuery = folderSql.calls.find((c) => /dead_owned_creator_handles/i.test(c.sql));
    assert.ok(folderQuery && /LOWER\(TRIM\(BOTH FROM REPLACE\(COALESCE\(cp\.username, ''\), '@', ''\)\)\) IN \(SELECT creator_key FROM folder_pins/i.test(folderQuery.sql), 'dead_owned_creator_handles must scope strictly to normalized folder_pins handles');

    // listNewbornCandidates bounded LATERAL anchor replacing 4N correlated subqueries
    const nbSql = createMockSql(() => []);
    await listNewbornCandidates(nbSql, { workspace_id: 2 });
    const nbCall = nbSql.calls.find((c) => /FROM workspace_newborn_pins wnp/i.test(c.sql) && /pdm_anchor/i.test(c.sql));
    assert.ok(nbCall && /LEFT JOIN LATERAL/i.test(nbCall.sql) && /LIMIT 2/i.test(nbCall.sql), 'listNewbornCandidates must use single bounded LEFT JOIN LATERAL (... LIMIT 2)');
    assert.equal((nbCall.sql.match(/FROM pins_daily_metrics/gi) || []).length, 1, 'listNewbornCandidates must scan pins_daily_metrics ONCE per pin via LATERAL, not 4x');
  });
});

describe('20. Phase C — Pinterest Extraction & Hydration Speedups', () => {
  it('passes full pidgetsIds concurrently, raises PHASE2_MAX_PINS=1000 & PHASE2_MAX_DEEP_FALLBACK=100, caps Stage 2 fallbacks, and tunes widgets AIMD max=8 + 25ms pacing', async () => {
    const defCfg = parseWorkerRuntimeEnv({});
    assert.equal(defCfg.phase2MaxPins, 1000);
    assert.equal(defCfg.phase2MaxDeepFallback, 100);
    const clampedCfg = parseWorkerRuntimeEnv({ PHASE2_MAX_PINS: '99999', PHASE2_MAX_DEEP_FALLBACK: '50' });
    assert.equal(clampedCfg.phase2MaxPins, 5000);
    assert.equal(clampedCfg.phase2MaxDeepFallback, 50);

    // Concurrent full-array pass-through + signal forwarding in prehydrateCreatorCatalogWithPidgets
    const ac = new AbortController();
    const calls = [];
    const sampleRows = Array.from({ length: 120 }, (_, i) => ({ pin_id: String(97000000000001 + i) }));
    await prehydrateCreatorCatalogWithPidgets(sampleRows, {
      useFreshnessGate: false,
      includeAllValidPins: true,
      signal: ac.signal,
      batchPidgetsFn: async (ids, opts) => {
        calls.push({ len: ids.length, concurrency: opts?.concurrency, hasSignal: opts?.signal === ac.signal });
        return new Map();
      }
    });
    assert.deepEqual(calls, [{ len: 120, concurrency: 4, hasSignal: true }]);

    // Stage 2 deep fallback cap in runPhase2TrackedPinsHydration
    const fiveTracked = Array.from({ length: 5 }, (_, i) => ({
      pin_id: String(96000000000001 + i),
      competitor_id: 10,
      save_count: 10,
      repin_count: 2,
      is_hydrated: false,
      is_linkless: false,
      title: 'T',
      updated_at: '2026-12-01T00:00:00.000Z',
      last_metrics_updated_at: '2026-12-01T00:00:00.000Z'
    }));
    const p2Sql = createMockSql((q) => (/FROM public\.workspace_creator_tracked_pins/i.test(q) ? fiveTracked : []));
    let deepCalls = 0;
    const p2Res = await runPhase2TrackedPinsHydration(p2Sql, {
      workerIndex: 0, workerTotal: 1, workspaceId: 1, forceRefresh: true, skipJitter: true,
      maxDeepFallback: 2,
      batchPidgetsFn: async () => new Map(),
      fetchPinFromPinResourceFn: async (id) => {
        deepCalls += 1;
        return { pin_id: id, saves: 25, repins: 5, has_explicit_saves: true, has_explicit_repins: true };
      },
      fetchPinFromPinterestFn: async () => null,
      ingestPinsBatchFn: async () => ({ inserted: 0, updated: 0 })
    });
    assert.equal(deepCalls, 2, 'Stage 2 www deep fallback must stop at maxDeepFallback=2');
    assert.equal(p2Res.deepFallbackCount, 2);
    assert.equal(p2Res.deepFallbackCappedCount, 3);

    // widgets AIMD max=8 and fetchPinsBatchFromPidgets 25ms pacing when AIMD >= 4 vs >= 50ms backoff when < 4
    const aimd = new AimdConcurrencyController();
    for (let i = 0; i < 100; i++) aimd.recordSuccess('widgets', 120, 200);
    assert.equal(aimd.getLimit('widgets'), 8, 'widgets AIMD max must be 8');

    const fastDelays = [];
    const ids100 = Array.from({ length: 100 }, (_, i) => String(95000000000001 + i));
    await withMockedGlobalFetch(async () => new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'content-type': 'application/json' } }), async () => {
      await fetchPinsBatchFromPidgets(ids100, {
        concurrency: 1,
        aimdController: aimd,
        sleepFn: async (ms) => { fastDelays.push(ms); }
      });
    });
    assert.deepEqual(fastDelays, [25], 'Inter-chunk delay must be 25ms when widgets AIMD limit >= 4');

    const lowAimd = new AimdConcurrencyController();
    lowAimd.recordFailure('widgets', 429); // 4 -> 2 (< 4)
    const slowDelays = [];
    await withMockedGlobalFetch(async () => new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'content-type': 'application/json' } }), async () => {
      await fetchPinsBatchFromPidgets(ids100, {
        concurrency: 1,
        aimdController: lowAimd,
        sleepFn: async (ms) => { slowDelays.push(ms); }
      });
    });
    assert.ok(slowDelays.length === 1 && slowDelays[0] >= 50, `Inter-chunk delay must back off >= 50ms when AIMD limit < 4, got ${slowDelays}`);
  });
});
