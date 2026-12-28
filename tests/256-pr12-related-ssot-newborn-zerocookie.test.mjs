/**
 * tests/256-pr12-related-ssot-newborn-zerocookie.test.mjs
 *
 * PR-12 Behavioral Regression Suite — L2 Related Pins Canonical SSOT, Option A 2-Mode, Tier 3b
 * Boards Pidgets Gating, Evergreen Admission, Multi-Seed Lease Pickup, 4 Non-Campaign Ownership
 * Fixes, and L3/L7 Newborn Zero-Cookie Ideas, 300-Pivot Cap, & Auth Budget Telemetry.
 * Strictly <= 490 NL, LF-only, 0 BOM, 0 fs reads, 0 public IPv4, 0 ESLint warnings.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { MAX_MANUAL_RELATED_EXTRACT_PINS, launchManualRelatedSeedDeep } from '../src/modules/related-pins/seed-deep-dispatch.mjs';
import { trackRelatedPinCandidatesBatch } from '../src/modules/pins/related-pin-tracker.mjs';
import { resolveGuestPinsFourTier } from '../src/modules/pins/guest-pin-resolver.mjs';
import { evaluatePinGraphCandidateRules, planSeedDedupAndReuse } from '../src/modules/related-pins/rule-evaluator.mjs';
import { workspaceOwnsCrawledGraphSeedSql, otherWorkspaceCrawledGraphCandidateLinksSql } from '../src/modules/workspaces/seed-ownership-sql.mjs';
import { loadPinRelatedPinsContext } from '../src/modules/pins/dossier-related.mjs';
import { harvestIdeasHubSurface } from '../src/modules/newborn/surface-ideas-smart.mjs';
import { planAndPersistStage0WorkItems } from '../src/modules/newborn/stage0-pivot-planner.mjs';
import { NewbornCookieRouter } from '../src/modules/newborn/cookie-router.mjs';
import { finalizeHarvestPipeline } from '../src/modules/newborn/harvester-finalize.mjs';
import { crawlSeedRelatedPages } from '../scripts/lib/cluster-intel-pages.mjs';
import { resolveSeedsQueue } from '../scripts/lib/cluster-intel-seeds-queue.mjs';
import { fetchRecentlyCrawledOwnedSeeds } from '../scripts/lib/cluster-intel-campaign.mjs';
import { consolidateNewbornDbRun } from '../scripts/lib/newborn-fleet-consolidate-helpers.mjs';
import { createMockSql, makeTestApp, makeWsHeaders, withMockedGlobalFetch, okJson } from './helpers/mock-harness.mjs';

const VALID_COOKIE = '_pinterest_sess=pr12relatedcookie1234567890abcdef; csrftoken=pr12csrf9876543210; _auth=1';
const GH_ENV = { GITHUB_TOKEN: 'ghp_pr12testtoken0123456789', GITHUB_REPOSITORY: 'acme/pin-arbitrage-engine' };

function makeRouterSql(routes = []) {
  return createMockSql((sqlText, values) => {
    for (const r of routes) {
      if (r.match.test(sqlText)) return typeof r.handler === 'function' ? r.handler({ sql: sqlText, values }) : r.rows;
    }
    return [];
  });
}

function parseMaybeJson(val) {
  if (typeof val === 'string') { try { return JSON.parse(val); } catch { return val; } }
  return val;
}

function makePinIds(count, base = 100000000001n) {
  return Array.from({ length: count }, (_, i) => String(base + BigInt(i)));
}

describe('256.1 PR-12 L2: POST /api/related-pins/extract, Retired 404 Routes & 0-Pidgets Tracker', () => {
  it('enforces 1..50 pin cap (400 on 0 and 51), watchlist_all, 409 SEED_LEASE_ACTIVE vs force_recrawl:true, and 202 dispatch', async () => {
    assert.equal(MAX_MANUAL_RELATED_EXTRACT_PINS, 50);
    const app = makeTestApp({ sql: makeRouterSql([{ match: /.*/, rows: [] }]), env: GH_ENV });
    try {
      const r0 = await app.inject({ method: 'POST', url: '/api/related-pins/extract', headers: makeWsHeaders(1), payload: { pin_ids: [] } });
      assert.equal(r0.statusCode, 400);

      const r51 = await app.inject({ method: 'POST', url: '/api/related-pins/extract', headers: makeWsHeaders(1), payload: { pin_ids: makePinIds(51) } });
      assert.equal(r51.statusCode, 400);
    } finally {
      await app.close();
    }

    // 409 SEED_LEASE_ACTIVE when active lease exists vs force_recrawl:true override -> 202
    const pinA = '100000000011';
    const leasedSql = makeRouterSql([
      { match: /INSERT\s+INTO\s+cluster_seeds/i, rows: [] },
      { match: /FROM\s+trends_cache/i, rows: [] },
      { match: /.*/, rows: [{ pin_id: pinA, id: 1 }] }
    ]);
    const conflictOut = await launchManualRelatedSeedDeep(leasedSql, {
      workspaceId: 1, pinIds: [pinA], verifiedPinOwnership: true, env: GH_ENV
    });
    assert.equal(conflictOut.ok, false);
    assert.equal(conflictOut.status, 409);
    assert.equal(conflictOut.code, 'SEED_LEASE_ACTIVE');

    const forceSql = makeRouterSql([
      { match: /INSERT\s+INTO\s+cluster_seeds/i, rows: [{ pin_id: pinA }] },
      { match: /.*/, rows: [] }
    ]);
    const ghCalls = [];
    const forceOut = await withMockedGlobalFetch(async (url, init) => {
      ghCalls.push({ url: String(url), body: JSON.parse(String(init?.body || '{}')) });
      return new Response(null, { status: 204 });
    }, () => launchManualRelatedSeedDeep(forceSql, {
      workspaceId: 1, pinIds: [pinA], forceRecrawl: true, verifiedPinOwnership: true, env: GH_ENV
    }));
    assert.equal(forceOut.ok, true);
    assert.equal(forceOut.dispatched, true);
    assert.equal(forceOut.force_recrawl, true);
    assert.equal(ghCalls.length, 1);
    assert.equal(ghCalls[0].body.inputs.dispatch_lease_token, forceOut.dispatch_lease_token);

    // watchlist_all resolves active unpaused watchlist pins and dispatches 1 run
    const wlPins = makePinIds(3, 200000000001n);
    const wlSql = makeRouterSql([
      { match: /FROM\s+workspace_watchlist/i, rows: wlPins.map((p) => ({ entity_key: p })) },
      { match: /INSERT\s+INTO\s+cluster_seeds/i, rows: wlPins.map((p) => ({ pin_id: p })) },
      { match: /.*/, rows: [] }
    ]);
    const wlOut = await withMockedGlobalFetch(
      async () => new Response(null, { status: 204 }),
      () => launchManualRelatedSeedDeep(wlSql, { workspaceId: 1, scope: 'watchlist_all', env: GH_ENV })
    );
    assert.equal(wlOut.ok, true);
    assert.equal(wlOut.scope, 'watchlist_all');
    assert.equal(wlOut.seed_count, 3);
  });

  it('rolls back cluster_seeds leases and campaign_pin_graph_seeds on GHA dispatch failure and returns 502', async () => {
    const [pNew, pFailed, pCrawled] = makePinIds(3, 300000000001n);
    const sql = makeRouterSql([
      { match: /INSERT\s+INTO\s+cluster_seeds/i, rows: [{ pin_id: pNew }, { pin_id: pFailed }, { pin_id: pCrawled }] },
      {
        match: /SELECT\s+seed_pin_id,\s*status\s+FROM\s+campaign_pin_graph_seeds/i,
        rows: [{ seed_pin_id: pFailed, status: 'failed' }, { seed_pin_id: pCrawled, status: 'crawled' }]
      },
      { match: /.*/, rows: [] }
    ]);
    const res = await withMockedGlobalFetch(
      async () => okJson({ message: 'GitHub API unavailable' }, 502),
      () => launchManualRelatedSeedDeep(sql, {
        workspaceId: 1, folderId: 5, pinIds: [pNew, pFailed, pCrawled], forceRecrawl: true,
        verifiedFolder: { id: 5, workspace_id: 1 }, verifiedPinOwnership: true, env: GH_ENV
      })
    );
    assert.equal(res.ok, false);
    assert.ok(res.status === 502 || res.status === 503);
    assert.ok(sql.calls.some((c) => /UPDATE\s+cluster_seeds[\s\S]*crawl_lease_token\s*=\s*NULL/i.test(c.sql)));
    assert.ok(sql.calls.some((c) => /DELETE\s+FROM\s+campaign_pin_graph_seeds/i.test(c.sql)));
    assert.ok(sql.calls.some((c) => /UPDATE\s+campaign_pin_graph_seeds[\s\S]*status\s*=\s*'failed'/i.test(c.sql)));
    assert.ok(sql.calls.some((c) => /UPDATE\s+campaign_pin_graph_seeds[\s\S]*status\s*=\s*'crawled'/i.test(c.sql)));
  });

  it('returns 404 on all retired Related Pins & Watchlist endpoints and performs 0 Pidgets calls in related-pin-tracker.mjs', async () => {
    const app = makeTestApp({ sql: makeRouterSql([{ match: /.*/, rows: [] }]), env: GH_ENV });
    try {
      for (const [url, expectedStatus] of [
        ['/api/pins/123456789012345/related-pins/hydrate', 404],
        ['/api/pins/123456789012345/related-pins/crawl', 404],
        ['/api/folders/10/pin-graph-seeds', 405],
        ['/api/keywords/10/related-pins/crawl', 404],
        ['/api/watchlist/pins/related-pins/crawl', 404],
        ['/api/watchlist/pins/scheduled-related/trigger', 404]
      ]) {
        const res = await app.inject({ method: 'POST', url, headers: makeWsHeaders(1), payload: {} });
        assert.equal(res.statusCode, expectedStatus, `Retired route ${url} must return ${expectedStatus}`);
      }
    } finally {
      await app.close();
    }

    const seedId = '400000000001';
    const candId = '400000000002';
    const trackerSql = makeRouterSql([
      { match: /WITH\s+visible_links/i, rows: [{ owned: true, anchor_ts: '2026-04-01T00:00:00Z' }] },
      { match: /FROM\s+candidate_graph_nodes/i, rows: [{ candidate_pin_id: candId, title: 'T', image_url: 'https://i.pinimg.com/236x/a/b/c/abc.jpg', saves: 45, repins: 12, domain: 'example.com', destination_url: 'https://example.com/p', pin_created_at: '2026-04-01T00:00:00Z' }] },
      { match: /FROM\s+universal_master_pins/i, rows: [{ pin_id: candId }] },
      { match: /INSERT\s+INTO\s+workspace_watchlist/i, rows: [{ id: 1, entity_key: candId }] },
      { match: /.*/, rows: [{ owned: true, anchor_ts: '2026-04-01T00:00:00Z', ok: 1, pin_id: seedId }] }
    ]);
    let externalFetchCalled = 0;
    const tracked = await withMockedGlobalFetch(async () => {
      externalFetchCalled += 1;
      throw new Error('Pidgets/external fetch must NEVER be called by related-pin-tracker.mjs');
    }, () => trackRelatedPinCandidatesBatch({
      sql: trackerSql, seedPinId: seedId, candidatePinIds: [candId], watchlistOnly: true, workspaceId: 1
    }));
    assert.equal(externalFetchCalled, 0);
    assert.equal(tracked.success, true);
  });
});

describe('256.2 PR-12 L2: 2-Mode Option A, Tier 3b Gating, Evergreen Admission, Multi-Seed Pickup & 4 Ownership Fixes', () => {
  it('runs seo_pure strictly ZERO_COOKIE with e1_* retention + Tier 3b boards Pidgets gating (!breaker & non-429 Tier 3a)', async () => {
    const fetchUrls = [];
    const seenCookies = [];
    const sigHash = 'a1b2c3d4e5f60123456789abcdef0123';
    const imgUrl = `https://i.pinimg.com/736x/a1/b2/c3/${sigHash}.jpg`;
    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      fetchUrls.push(u);
      const hdrs = init.headers || {};
      seenCookies.push(hdrs.Cookie || hdrs.cookie || '');
      if (u.includes('RelatedPinFeedResource')) {
        return okJson({
          resource_response: {
            data: [
              { id: '500000000010', type: 'pin', title: 'Numeric Pin', images: { orig: { url: 'https://i.pinimg.com/originals/11/22/33/11223344556677889900aabbccddeeff.jpg' }, '736x': { url: 'https://i.pinimg.com/736x/11/22/33/11223344556677889900aabbccddeeff.jpg' } } },
              { id: 'e1_opaque_token', type: 'pin', title: 'E1 Pin', pinner: { username: 'creatoralpha' }, board: { url: '/creatoralpha/alpha-board/' }, images: { orig: { url: imgUrl }, '736x': { url: imgUrl } } }
            ],
            bookmark: '-end-'
          }
        });
      }
      if (u.includes('/v3/pidgets/users/creatoralpha/pins/')) {
        return okJson({ status: 'success', data: { pins: [] } });
      }
      if (u.includes('/v3/pidgets/boards/creatoralpha/alpha-board/pins/')) {
        return okJson({ status: 'success', data: { pins: [{ id: '500000000099', images: { '237x': { url: imgUrl } }, repin_count: 14 }] } });
      }
      return okJson({}, 404);
    };

    const seoOut = await crawlSeedRelatedPages({
      pinId: '500000000001', engineMode: 'seo_pure', maxPages: 1,
      baseHeaders: { Cookie: VALID_COOKIE }, guestHeaders: { 'User-Agent': 'test-guest' },
      usedAuthCookie: true, skipDelay: true, fetchImpl
    });
    assert.ok(fetchUrls.some((u) => u.includes('RelatedPinFeedResource')));
    assert.ok(fetchUrls.every((u) => !u.includes('RelatedModulesResource')));
    assert.ok(seenCookies.every((c) => c === ''), 'seo_pure must never send Cookie headers');
    assert.ok(seoOut.candidatesMap.has('500000000010'));
    assert.ok(seoOut.candidatesMap.has('500000000099'), 'e1_* item must resolve via Tier 3b boards Pidgets');

    // Tier 3b gating: skipped when pidgetsBreaker.isOpen() OR Tier 3a returned HTTP 429
    const e1Item = { id: 'e1_gated_item', title: 'Gated', pinner: { username: 'u1' }, board: { url: '/u1/b1/' }, images: { '736x': { url: imgUrl } } };
    let boardCallsOnOpen = 0;
    await resolveGuestPinsFourTier([e1Item], {
      maxAgeDays: 0, allowPidgetsWithoutRouter: true,
      router: {
        pidgetsBreaker: { isOpen: () => true, recordSuccess: () => {}, recordFailure: () => {} },
        requestJson: async (u) => { if (String(u).includes('/v3/pidgets/boards/')) boardCallsOnOpen++; return { ok: true, data: { data: { pins: [] } } }; }
      }
    });
    assert.equal(boardCallsOnOpen, 0, 'Tier 3b must be skipped when pidgetsBreaker is open');

    let boardCallsOn429 = 0;
    await resolveGuestPinsFourTier([e1Item], {
      maxAgeDays: 0, allowPidgetsWithoutRouter: true,
      fetchImpl: async (u) => {
        if (String(u).includes('/v3/pidgets/users/')) return new Response('rate limit', { status: 429 });
        if (String(u).includes('/v3/pidgets/boards/')) boardCallsOn429++;
        return okJson({ data: { pins: [] } });
      }
    });
    assert.equal(boardCallsOn429, 0, 'Tier 3b must be skipped after Tier 3a HTTP 429');
  });

  it('runs personalized in AUTH_SESSION without cookie-stripping and auto-degrades cleanly to seo_pure on missing cookie or 401/412', async () => {
    const authSeen = [];
    const authRes = await crawlSeedRelatedPages({
      pinId: '500000000002', engineMode: 'personalized', maxPages: 1,
      baseHeaders: { Cookie: VALID_COOKIE, 'X-CSRFToken': 'pr12csrf9876543210' },
      guestHeaders: { 'User-Agent': 'test-guest' }, usedAuthCookie: true, skipDelay: true,
      fetchImpl: async (url, init = {}) => {
        authSeen.push({ url: String(url), cookie: init.headers?.Cookie || init.headers?.cookie || '' });
        return okJson({ resource_response: { data: [{ id: '500000000020', type: 'pin', title: 'Auth Pin', images: { orig: { url: 'https://i.pinimg.com/originals/aa/bb/cc/aabbcc00112233445566778899001122.jpg' } } }], bookmark: '-end-' } });
      }
    });
    assert.equal(authSeen.length, 1);
    assert.ok(authSeen[0].url.includes('RelatedModulesResource'));
    assert.ok(authSeen[0].cookie.includes('_auth=1'), 'personalized must preserve Zone-A cookie');
    assert.ok(authRes.candidatesMap.has('500000000020'));

    // Auto-degrade on missing cookie -> 0 RelatedModulesResource calls, directly uses RelatedPinFeedResource
    const noCookieUrls = [];
    await crawlSeedRelatedPages({
      pinId: '500000000003', engineMode: 'personalized', maxPages: 1,
      baseHeaders: {}, guestHeaders: { 'User-Agent': 'test-guest' }, usedAuthCookie: false, skipDelay: true,
      fetchImpl: async (url) => { noCookieUrls.push(String(url)); return okJson({ resource_response: { data: [], bookmark: '-end-' } }); }
    });
    assert.ok(noCookieUrls.every((u) => u.includes('RelatedPinFeedResource') && !u.includes('RelatedModulesResource')));

    // Auto-degrade on HTTP 412 -> falls back to ZERO_COOKIE RelatedPinFeedResource
    const degCalls = [];
    const degOut = await crawlSeedRelatedPages({
      pinId: '500000000004', engineMode: 'personalized', maxPages: 1,
      baseHeaders: { Cookie: VALID_COOKIE }, guestHeaders: { 'User-Agent': 'test-guest' },
      usedAuthCookie: true, skipDelay: true,
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        degCalls.push({ u, hasCookie: Boolean(init.headers?.Cookie || init.headers?.cookie) });
        if (u.includes('RelatedModulesResource')) return new Response('precondition failed', { status: 412 });
        return okJson({ resource_response: { data: [{ id: '500000000024', type: 'pin', title: 'Fallback Pin', images: { orig: { url: 'https://i.pinimg.com/originals/bb/cc/dd/bbccdd00112233445566778899001122.jpg' } } }], bookmark: '-end-' } });
      }
    });
    assert.ok(degCalls.some((c) => c.u.includes('RelatedModulesResource') && c.hasCookie));
    assert.ok(degCalls.some((c) => c.u.includes('RelatedPinFeedResource') && !c.hasCookie));
    assert.ok(degOut.candidatesMap.has('500000000024'));
  });

  it('supports Evergreen admission (max_pin_age_days=0 & min_repins=0), multi-seed dispatch_lease_token pickup, and all 4 ownership fixes', async () => {
    const nullMetaCand = { candidate_pin_id: '600000000001', saves: 25, repins: null, pin_created_at: null };
    assert.equal(evaluatePinGraphCandidateRules(nullMetaCand, { max_pin_age_days: 0, min_saves: 10, min_repins: 0 }), true);
    assert.equal(evaluatePinGraphCandidateRules(nullMetaCand, { max_pin_age_days: 30, min_saves: 10, min_repins: 0 }), false);
    assert.equal(evaluatePinGraphCandidateRules(nullMetaCand, { max_pin_age_days: 0, min_saves: 10, min_repins: 5 }), false);

    // Multi-seed dispatch_lease_token pickup
    const leaseUuid = '11111111-2222-4333-8444-555555555555';
    const leasedPins = makePinIds(3, 610000000001n);
    const qSql = makeRouterSql([
      { match: /FROM\s+cluster_seeds[\s\S]*crawl_lease_token/i, rows: leasedPins.map((p) => ({ pin_id: p })) },
      { match: /SELECT\s+pin_id,\s*label/i, rows: leasedPins.map((p) => ({ pin_id: p, label: `Pin ${p}`, is_competitor: false, velocity: 0 })) },
      { match: /.*/, rows: [] }
    ]);
    const qOut = await resolveSeedsQueue({
      sql: qSql, sqlWithRetry: (fn) => fn(), crawlMode: 'seed_deep', workspaceFilterId: 1, folderFilterId: null,
      rawIdsAll: [leasedPins[0]], shardIdx: null, shardTot: 1, applySeedSharding: false,
      dispatchLeaseToken: leaseUuid,
      buildTargetPinSeeds: (ids) => ids.map((pin_id) => ({ pin_id }))
    });
    assert.deepEqual(qOut.seeds.map((s) => s.pin_id), leasedPins);

    // 4 non-campaign ownership fixes: (1) seed-ownership-sql wctp/cbp + W6 unfiltered other_ws, (2) fetchRecentlyCrawledOwnedSeeds, (3) 14d dedup, (4) dossier live queued
    const ownSql = makeRouterSql([{ match: /.*/, rows: [] }]);
    await ownSql`SELECT ${workspaceOwnsCrawledGraphSeedSql(ownSql, 1, 'cgn.seed_pin_id')}`;
    assert.match(ownSql.calls[0].sql, /workspace_creator_tracked_pins[\s\S]*competitor_board_pins/i);
    await ownSql`SELECT ${otherWorkspaceCrawledGraphCandidateLinksSql(ownSql, 1, 'cgn.candidate_pin_id')}`;
    assert.match(ownSql.calls[1].sql, /workspace_creator_tracked_pins[\s\S]*competitor_board_pins/i);
    assert.doesNotMatch(ownSql.calls[1].sql, /wctp_cs\.is_active|ww_ccs\.is_paused|fci_cs\.is_active/i);

    const recentSql = makeRouterSql([{ match: /FROM\s+cluster_seeds/i, rows: [{ pin_id: '620000000001', workspace_id: 2, workspace_pin_graph_rules: {} }] }]);
    const recent = await fetchRecentlyCrawledOwnedSeeds(recentSql, { runStartedAt: '2026-04-15T00:00:00Z' });
    assert.equal(recent.length, 1);
    assert.match(recentSql.calls[0].sql, /workspace_creator_tracked_pins[\s\S]*competitor_board_pins/i);

    const dedupSql = makeRouterSql([{ match: /WITH\s+seed_history/i, rows: [{ pin_id: '620000000001', last_crawled_at: new Date().toISOString() }] }, { match: /.*/, rows: [] }]);
    const dedup = await planSeedDedupAndReuse(dedupSql, { workspaceId: 2, seedPins: ['620000000001'] });
    assert.equal(dedup.fresh_seeds_to_reuse.length, 1);
    assert.match(dedupSql.calls[0].sql, /workspace_creator_tracked_pins[\s\S]*competitor_board_pins/i);

    const dossierSql = makeRouterSql([{
      match: /WITH\s+ws_seeds/i,
      rows: [{ seed_count: 1, has_crawled: false, ws_last_crawled_at: null, seed_status: 'queued', total_count: 0, filtered_count: 0 }]
    }]);
    const dossier = await loadPinRelatedPinsContext(dossierSql, '620000000001', { workspaceId: 2 });
    assert.equal(dossier.seed_status, 'queued');
    assert.match(dossierSql.calls[0].sql, /crawl_lease_until\s*>\s*NOW\(\)\s*THEN\s*'queued'/i);
  });
});

describe('256.3 PR-12 L3 & L7: Newborn Zero-Cookie Ideas, 300-Pivot Cap, Auth Budget Cap & Telemetry', () => {
  it('runs ideas_feeds & BestPinsFeedAltResource fallback strictly ZERO_COOKIE with unauth_react and gated omitted', async () => {
    const reqLog = [];
    const router = new NewbornCookieRouter({
      workspaceId: 1, rawCookie: VALID_COOKIE, maxAuthRequests: 50,
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        reqLog.push({ u, cookie: init.headers?.Cookie || init.headers?.cookie || '' });
        if (u.includes('BaseSearchResource')) return okJson({ resource_response: { data: { results: [] }, bookmark: '-end-' } });
        if (u.includes('BestPinsFeedAltResource')) {
          return okJson({ resource_response: { data: [{ id: '700000000001', title: 'Hero Pin', images: { '736x': { url: 'https://i.pinimg.com/736x/aa/bb/cc/aabbccddeeff00112233445566778899.jpg' } } }] } });
        }
        return okJson({}, 404);
      }
    });
    const out = await harvestIdeasHubSurface(router, 'boho living room', {
      maxPages: 1, targetPins: 25,
      preResolvedInterest: { found: true, id: '912345678901', name: 'Boho Living Room', url_name: 'boho-living-room', canonical_url: '/ideas/boho-living-room/912345678901/', related_interests: [] }
    });
    assert.equal(out.pins.length, 1);
    assert.equal(router.telemetry.authZoneRequests, 0, 'ideas_feeds must leak 0 Zone-A auth requests');
    assert.ok(reqLog.every((r) => r.cookie === ''), 'ideas_feeds must never send Cookie header');
    const bestReq = reqLog.find((r) => r.u.includes('BestPinsFeedAltResource'));
    assert.ok(bestReq);
    const parsedData = JSON.parse(new URL(bestReq.u).searchParams.get('data'));
    assert.equal(parsedData.options.field_set_key, 'unauth_react');
    assert.equal(parsedData.options.add_vase, true);
    assert.equal(parsedData.options.img_nii, true);
    assert.deepEqual(parsedData.options.override_ids, []);
    assert.equal('gated' in parsedData.options, false, 'BestPinsFeedAltResource must omit gated');
  });

  it('caps Stage-0 pivots deterministically at MAX_TOTAL_PIVOTS_PER_RUN=300 ordered by search_volume DESC', async () => {
    const keywords = Array.from({ length: 70 }, (_, i) => `kw ${String(i).padStart(3, '0')}`);
    const taxRows = keywords.map((kw, i) => ({
      slug: kw.replace(/\s+/g, '-'), interest_id: String(800000000000 + i), display_name: kw,
      url_name: kw.replace(/\s+/g, '-'), search_volume: (i + 1) * 100, mapped: true,
      ideas_pivots: Array.from({ length: 6 }, (_, p) => ({
        full_name: `pivot ${String(i).padStart(3, '0')} ${p}`,
        url: `/ideas/pivot-${i}-${p}/${810000000000 + i * 10 + p}/`
      })),
      expires_at: new Date(Date.now() + 86_400_000).toISOString()
    }));
    const persistedPivots = [];
    const sql = makeRouterSql([
      { match: /FROM\s+newborn_run_work_items/i, rows: [{ total_work_items: 0, pending_work_items: 0, completed_work_items: 0, completed_keywords_count: 0, pending_keywords_count: 0, completed_pivots_count: 0, pending_pivots_count: 0, completed_keywords: [] }] },
      { match: /FROM\s+pinterest_interest_taxonomy/i, rows: taxRows },
      {
        match: /INSERT\s+INTO\s+newborn_run_work_items/i,
        handler: ({ values }) => {
          for (const rawVal of values) {
            const parsed = parseMaybeJson(rawVal);
            if (Array.isArray(parsed)) {
              for (const row of parsed) {
                if (row?.item_kind === 'pivot' && row?.item_key) persistedPivots.push(row.item_key);
              }
            }
          }
          return [];
        }
      },
      { match: /.*/, rows: [] }
    ]);
    const plan = await planAndPersistStage0WorkItems(sql, {
      runId: 91, workspaceId: 1, keywords, maxShards: 4,
      cookiePoolSummary: { healthy_count: 1, total_cookies: 1 },
      settingsOverrides: { discovery: { enabled_surfaces: ['search', 'ideas_feeds'], surfaces: { ideas_feeds: { enabled: true, target_pins: 250 }, search: { enabled: true } } } }
    });
    assert.equal(plan.pivotsCount, 300);
    assert.equal(persistedPivots.length, 300);
    assert.ok(persistedPivots.includes('pivot 069 0'), 'Highest search_volume keyword pivots must be retained');
    assert.ok(!persistedPivots.includes('pivot 000 0'), 'Lowest search_volume overflow pivots must be truncated');
  });

  it('enforces NewbornCookieRouter maxAuthRequests budget cap and propagates auth_zone_requests through shard & consolidate telemetry', async () => {
    const router = new NewbornCookieRouter({
      workspaceId: 1, rawCookie: VALID_COOKIE, maxAuthRequests: 2,
      fetchImpl: async () => okJson({ resource_response: { data: [] } })
    });
    const url = 'https://www.pinterest.com/resource/BaseSearchResource/get/?source_url=%2Fsearch%2Fpins%2F%3Fq%3Dtest&data=%7B%7D';
    await router.requestJson(url, { endpointKey: 'search_pins', zone: 'AUTH_SESSION' });
    await router.requestJson(url, { endpointKey: 'search_pins', zone: 'AUTH_SESSION' });
    assert.equal(router.telemetry.authZoneRequests, 2);
    assert.equal(router.isAuthBudgetExhausted, true);
    assert.equal(router.effectiveMode, 'guest_fallback_budget');
    assert.equal(router.canUseAuthSession, false);

    // 3rd request degrades cleanly to ZERO_COOKIE without exceeding cap
    await router.requestJson(url, { endpointKey: 'search_pins', zone: 'AUTH_SESSION' });
    assert.equal(router.telemetry.authZoneRequests, 2);
    assert.equal(router.telemetry.zeroCookieZoneRequests, 1);

    let capturedShardSummary = null;
    const shardSql = makeRouterSql([
      {
        match: /UPDATE\s+newborn_runs/i,
        handler: ({ values }) => {
          capturedShardSummary = values.map(parseMaybeJson).find((v) => v && typeof v === 'object' && v.auth_zone_requests !== undefined);
          return [];
        }
      },
      { match: /.*/, rows: [] }
    ]);
    await finalizeHarvestPipeline({
      sql: shardSql, router, settings: { automation: { auto_track_enabled: false } },
      wsSettings: {}, folderPinGraphRules: {}, wid: 1, runRowId: 99,
      numericFolderId: null, numericClusterId: null, runType: 'discovery', nowMs: Date.now(),
      signal: null, isShardMode: true, numericShardIndex: 0, numericShardTotal: 2,
      cleanSeeds: ['test'], resolveRootPin: false, maxAge: 30, minRepinsGate: 0, minSavesGate: 0,
      funnel: { scrolled_pins: 10, matched_repins: 5, hydrated_pins: 2 },
      state: { dbPreHydratedCount: 0, runIdeaPage: null }, surfacesExecuted: ['pin_serp_capsules'],
      surfaceDiagnostics: {}, discoveredTrends: [], freshBoardsDiscovered: [],
      verifiedQualified: [], discardedInMemoryCount: 0, alreadyPersisted: true
    });
    assert.equal(capturedShardSummary?.auth_zone_requests, 2);

    let consolidatedTelemetry = null;
    const consSql = makeRouterSql([
      {
        match: /FROM\s+newborn_runs/i,
        rows: [{
          id: 99, workspace_id: 1, folder_id: null, run_type: 'discovery', status: 'running',
          shards_total: 2, shards_completed: 2, shards_failed: 0, seed_queries: ['test'],
          selected_keywords: ['test'], surfaces_used: ['pin_serp_capsules'],
          telemetry: { shards: { '0': { status: 'completed', scrolled_pins: 10, auth_zone_requests: 2 }, '1': { status: 'completed', scrolled_pins: 12, auth_zone_requests: 5 } } }
        }]
      },
      { match: /FROM\s+newborn_run_candidates/i, rows: [{ verified_winners: 3, golden_pins_count: 1, db_net_new_pins: 3 }] },
      { match: /FROM\s+newborn_run_work_items/i, rows: [{ total_work_items: 0, pending_work_items: 0, completed_work_items: 0, completed_keywords_count: 0, pending_keywords_count: 0, completed_pivots_count: 0, pending_pivots_count: 0, completed_keywords: [] }] },
      {
        match: /UPDATE\s+newborn_runs/i,
        handler: ({ values }) => { consolidatedTelemetry = values.map(parseMaybeJson).find((v) => v && typeof v === 'object' && v.auth_zone_requests !== undefined); return []; }
      },
      { match: /.*/, rows: [] }
    ]);
    const consOut = await consolidateNewbornDbRun(consSql, { runId: 99, requestedWid: 1, nowMs: Date.now() });
    assert.equal(consOut.consolidatedRun.auth_zone_requests, 7);
    assert.equal(consolidatedTelemetry?.auth_zone_requests, 7);
  });
});
