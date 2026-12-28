/**
 * tests/39-phase15-related-seo-and-ideas.test.mjs
 *
 * Pure-Behavioral Phase 1.5 Suite Part 1 (Zero `node:fs`, Zero network, Zero DB):
 * 1. Selectable Related Pins Engine (`seo_pure` / `personalized` / `both`) across router,
 *    Newborn Snowball, Visual Lens / `/api/pins/:pin_id/related-pins?preview=true`, and
 *    Deep Graph Crawler (`cluster-intel-crawl.mjs`).
 * 2. Smart Anti-Duplicate `Idea Page` (`"Ideas like this"` `rs: "ipsf"` direct vs. `Search ON`
 *    auto-pivots budget distribution, strict `page_size: 25`, `gated` omitted, Fleet slicing).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  COOKIE_ZONES,
  ENDPOINT_BOUNDARY_RULES,
  resolveUrlCookieZone
} from '../src/core/pinterest/client-transport.mjs';
import { NewbornCookieRouter } from '../src/modules/newborn/cookie-router.mjs';
import { harvestIdeasHubSurface } from '../src/modules/newborn/surface-ideas-smart.mjs';
import {
  planNewbornFleetShards,
  resolveShardAssignmentForWorker
} from '../src/modules/newborn/fleet-work-units.mjs';
import { crawlSeed } from '../scripts/lib/cluster-intel-crawl.mjs';
import { encryptSecret, buildWorkspaceCookieAad } from '../src/lib/secret-crypto.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp } from './helpers/mock-harness.mjs';

function okJson(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

function makePin(id, title = 'Recipe Pin', extra = {}) {
  return {
    type: 'pin',
    id: String(id),
    title,
    grid_title: title,
    seo_alt_text: `${title} alt`,
    domain: 'example.com',
    link: `https://example.com/pin-${id}`,
    created_at: new Date().toUTCString(),
    repin_count: 1800,
    aggregated_pin_data: { aggregated_stats: { saves: 2400 } },
    images: { '736x': { url: `https://i.pinimg.com/736x/aa/bb/cc/${String(id).padStart(32, 'a').slice(0, 32)}.jpg` } },
    pinner: { username: 'testcreator', full_name: 'Test Creator' },
    ...extra
  };
}

function makeSilentBreaker() {
  return {
    host: 'www.pinterest.com',
    failures: 0,
    isOpen: () => false,
    canExecute: () => true,
    recordSuccess() {},
    recordFailure() { this.failures++; },
    releaseProbe() {}
  };
}

describe('39. Phase 1.5 Part 1 — Option A 2-Mode Related Pins Engine & Smart Anti-Duplicate Idea Page', () => {
  it('classifies RelatedPinFeedResource as ZERO_COOKIE and RelatedModulesResource as AUTH_SESSION (0 breaker trips on 412) and wires crawlSeed 2-mode routing', async () => {
    const seoUrl = 'https://www.pinterest.com/resource/RelatedPinFeedResource/get/?source_url=%2Fpin%2F100000000001%2F&data=%7B%7D';
    const modUrl = 'https://www.pinterest.com/resource/RelatedModulesResource/get/?source_url=%2Fpin%2F100000000001%2F&data=%7B%7D';
    assert.deepEqual(ENDPOINT_BOUNDARY_RULES.related_pin_feed, {
      zone: COOKIE_ZONES.ZERO_COOKIE,
      strictZeroCookie: true
    });
    assert.deepEqual(ENDPOINT_BOUNDARY_RULES.related_modules, {
      zone: COOKIE_ZONES.AUTH_SESSION,
      allowGuestRetry: false,
      requiresAuthCookie: true
    });
    assert.equal(resolveUrlCookieZone(seoUrl), ENDPOINT_BOUNDARY_RULES.related_pin_feed);
    assert.equal(resolveUrlCookieZone(modUrl), ENDPOINT_BOUNDARY_RULES.related_modules);

    const breaker = makeSilentBreaker();
    let networkCalls = 0;
    const guestRouter = new NewbornCookieRouter({
      rawCookie: '',
      discoveryBreaker: breaker,
      aimdController: null,
      fetchImpl: async () => { networkCalls++; return okJson({}); }
    });
    const skippedRes = await guestRouter.requestJson(modUrl, { endpointKey: 'related_modules' });
    assert.equal(skippedRes.skippedAuthOnly, true);
    assert.equal(skippedRes.breakerRecorded, false);
    assert.equal(networkCalls, 0);
    assert.equal(breaker.failures, 0);

    const auth412Router = new NewbornCookieRouter({
      rawCookie: '_pinterest_sess=test; _auth=1',
      discoveryBreaker: breaker,
      aimdController: null,
      fetchImpl: async () => okJson({ error: 'login' }, 412)
    });
    const res412 = await auth412Router.requestJson(modUrl, { endpointKey: 'related_modules' });
    assert.equal(res412.ok, false);
    assert.equal(res412.status, 412);
    assert.equal(breaker.failures, 0, 'HTTP 412 must never trip host circuit breaker');

    // Deep Related Pins Graph Crawler (`crawlSeed`): 'seo_pure' (and normalized retired 'both') runs 100% ZERO_COOKIE via RelatedPinFeedResource
    const testEncKey = 'a'.repeat(64);
    const encWs1Cookie = encryptSecret('_pinterest_sess=ok; _auth=1', {
      aad: buildWorkspaceCookieAad(1),
      env: { COOKIE_ENCRYPTION_KEY: testEncKey }
    });
    const seoCrawlReqs = [];
    const mockSeoSql = createMockSql((q) => {
      if (q.includes('FROM workspace_settings')) return [{ workspace_id: 1, pin_graph_rules: { engine_mode: 'both' } }];
      return [];
    });
    const seoCrawlRes = await crawlSeed(mockSeoSql, {
      pin_id: '100000000001',
      workspace_id: 1,
      label: 'Seed Test',
      pin_graph_rules: { engine_mode: 'both', max_pages: 2 }
    }, {
      skipDelay: true,
      env: { COOKIE_ENCRYPTION_KEY: testEncKey },
      fetchImpl: async (url, opts) => {
        const u = String(url);
        seoCrawlReqs.push({ url: u, headers: opts?.headers || {} });
        assert.equal(u.includes('gated'), false);
        return okJson({ resource_response: { data: [makePin('400000000001', 'Deep SEO Pin')], bookmark: '-end-' } });
      }
    });
    assert.equal(seoCrawlRes.engineMode, 'seo_pure', 'Retired engine_mode=both must normalize to seo_pure');
    assert.equal(seoCrawlReqs.every((r) => r.url.includes('RelatedPinFeedResource')), true);
    assert.equal(seoCrawlReqs.some((r) => Object.keys(r.headers).some((k) => k.toLowerCase() === 'cookie')), false, 'seo_pure must send 0 cookies');
    assert.deepEqual(seoCrawlRes.candidates.map((c) => c.candidate_pin_id), ['400000000001']);
    assert.equal(seoCrawlRes.candidates[0].provenance_engine, 'P2P_SEO_PURE');

    // Phase 1.6 P0-1 isolation: guest_only_discovery=true is strictly Discovery-scoped and MUST NOT
    // strip the workspace Vault cookie from Related Pins Graph Crawlers (crawlSeed) in 'personalized' mode.
    const persCrawlHeaders = [];
    const persCrawlSql = createMockSql((q) => {
      if (q.includes('FROM workspace_cookie_pool')) {
        return [{ id: 1, workspace_id: 1, label: 'Primary', cookie_enc: encWs1Cookie, is_enabled: true, cookie_health: 'valid', auth_cooldown_until: null, auth_daily_date: new Date().toISOString().slice(0, 10), auth_daily_requests: 0 }];
      }
      if (q.includes('UPDATE workspace_cookie_pool') && q.includes('RETURNING')) {
        return [{ id: 1, cookie_health: 'valid', auth_cooldown_until: null, auth_daily_date: new Date().toISOString().slice(0, 10), auth_daily_requests: 0 }];
      }
      if (q.includes('FROM workspace_settings')) {
        return [{ workspace_id: 1, guest_only_discovery: true, pin_graph_rules: { engine_mode: 'personalized' } }];
      }
      return [];
    });
    const persRes = await crawlSeed(persCrawlSql, {
      pin_id: '100000000001',
      workspace_id: 1,
      label: 'Guest Isolation Crawl Test',
      pin_graph_rules: { engine_mode: 'personalized', max_pages: 1 }
    }, {
      skipDelay: true,
      env: { COOKIE_ENCRYPTION_KEY: testEncKey },
      fetchImpl: async (url, opts) => {
        persCrawlHeaders.push({ url: String(url), headers: opts?.headers || {} });
        return okJson({ resource_response: { data: [makePin('400000000099', 'Auth Personalized Pin')], bookmark: '-end-' } });
      }
    });
    assert.equal(persRes.engineMode, 'personalized');
    assert.ok(persCrawlHeaders.length >= 1);
    assert.equal(persCrawlHeaders.some((r) => r.url.includes('RelatedModulesResource')), true, 'guest_only_discovery=true must preserve Vault auth for RelatedModulesResource');
    assert.equal(persCrawlHeaders.some((r) => Object.keys(r.headers).some((k) => k.toLowerCase() === 'cookie')), true, 'crawlSeed personalized must still send workspace Vault Cookie when guest_only_discovery=true');

    const routeApp = makeTestApp({ sql: createMockSql(() => []) });
    try {
      for (const badMode of ['bogus', 'both']) {
        const badRel = await routeApp.inject({
          method: 'GET',
          url: `/api/pins/100000000001/related-pins?preview=true&engine_mode=${badMode}`,
          headers: { 'x-api-key': TEST_API_KEY }
        });
        assert.equal(badRel.statusCode, 400, `engine_mode=${badMode} must return 400`);
      }
    } finally {
      await routeApp.close();
    }
  });

  it('upgrades Idea Page to paginate "Ideas like this" (rs: ipsf, page_size: 25) directly when Search OFF and auto-pivot when Search ON (including Fleet slices)', async () => {
    const requestedOpts = [];
    const makeIdeaRouter = () => new NewbornCookieRouter({
      rawCookie: '_pinterest_sess=validSess; _auth=1',
      discoveryBreaker: makeSilentBreaker(),
      aimdController: null,
      fetchImpl: async (url) => {
        const u = new URL(String(url));
        const parsed = JSON.parse(u.searchParams.get('data') || '{}');
        const opts = parsed.options || {};
        assert.equal('gated' in opts, false, 'Idea Page requests must strictly omit gated');
        requestedOpts.push({ path: u.pathname, opts });

        if (u.pathname.includes('InterestResource')) {
          return okJson({
            resource_response: {
              data: {
                id: '934876475639',
                key: 'meal prep',
                seo_canonical_display_name: 'Meal Prep Ideas',
                url_name: 'meal-prep',
                internal_search_count: 420000,
                ideas_klp_pivots: [
                  { pivot_display_text: 'High Protein', pivot_full_name: 'high protein meal prep', pivot_url: '/ideas/high-protein-meal-prep/9001/' },
                  { pivot_display_text: 'Already Covered', pivot_full_name: 'covered query', pivot_url: '/ideas/covered-query/9002/' },
                  { pivot_display_text: 'Budget', pivot_full_name: 'budget meal prep', pivot_url: '/ideas/budget-meal-prep/9003/' }
                ],
                seo_related_interests: [
                  { name: 'weekly lunch prep', key: 'weekly lunch prep', id: '9004', url: '/ideas/weekly-lunch-prep/9004/' }
                ]
              }
            }
          });
        }

        if (u.pathname.includes('BaseSearchResource')) {
          assert.equal(opts.page_size, 25, 'BaseSearchResource must strictly preserve page_size: 25');
          assert.equal(opts.rs, 'ipsf', 'Idea Page must pass rs: "ipsf"');
          const base = requestedOpts.length * 1000;
          const isPage1 = !opts.bookmarks;
          return okJson({
            resource_response: {
              data: {
                results: [
                  makePin(String(600000000000 + base + 1), `${opts.query} Pin 1`),
                  makePin(String(600000000000 + base + 2), `${opts.query} Pin 2`)
                ]
              },
              bookmark: isPage1 ? `bm_${opts.query}_p2` : '-end-'
            }
          });
        }
        return okJson({ resource_response: { data: [] } });
      }
    });

    // Case 1: Search OFF -> paginates "Ideas like this" directly using canonical display name
    const directRes = await harvestIdeasHubSurface(makeIdeaRouter(), 'meal prep', { targetPins: 80 });
    assert.equal(directRes.ok, true);
    assert.equal(directRes.mode, 'ideas_like_this_direct');
    assert.equal(directRes.pins.length, 4);
    const directSearchCalls = requestedOpts.filter((r) => r.path.includes('BaseSearchResource'));
    assert.equal(directSearchCalls.length, 2);
    assert.equal(directSearchCalls[0].opts.query, 'Meal Prep Ideas');

    // Case 2: Search ON (seed already covered) -> auto-pivots across distinct sub-niche pivots
    requestedOpts.length = 0;
    const pivotRes = await harvestIdeasHubSurface(makeIdeaRouter(), 'meal prep', {
      targetPins: 100,
      coveredSearchQueries: new Set(['meal prep', 'covered query'])
    });
    assert.equal(pivotRes.ok, true);
    assert.equal(pivotRes.mode, 'ideas_auto_pivots');
    assert.deepEqual(pivotRes.pivots_executed, ['high protein meal prep', 'budget meal prep', 'weekly lunch prep']);
    const pivotSearchQueries = requestedOpts.filter((r) => r.path.includes('BaseSearchResource')).map((r) => r.opts.query);
    assert.equal(pivotSearchQueries.includes('Meal Prep Ideas'), false);
    assert.equal(pivotSearchQueries.includes('covered query'), false);
    assert.ok(pivotSearchQueries.includes('high protein meal prep'));
    assert.ok(pivotSearchQueries.includes('budget meal prep'));

    // Transient duplicate band tolerance (recovers after 1 zero-new page, stops at streak >= 2)
    let pageCalls = 0;
    const streakRouter = new NewbornCookieRouter({
      rawCookie: '_pinterest_sess=ok; _auth=1',
      discoveryBreaker: makeSilentBreaker(),
      aimdController: null,
      fetchImpl: async () => {
        pageCalls++;
        if (pageCalls === 1) return okJson({ resource_response: { data: { results: [makePin('700000000001', 'P1')] }, bookmark: 'b2' } });
        if (pageCalls === 2) return okJson({ resource_response: { data: { results: [makePin('700000000001', 'P1 dup')] }, bookmark: 'b3' } });
        return okJson({ resource_response: { data: { results: [makePin('700000000002', 'P2 recovered')] }, bookmark: '-end-' } });
      }
    });
    const streakRes = await harvestIdeasHubSurface(streakRouter, 'meal prep', {
      targetPins: 50,
      preResolvedInterest: { found: true, id: '555', key: 'meal prep', display_name: 'Meal Prep', url_name: 'meal-prep' }
    });
    assert.equal(streakRes.pins.length, 2);

    // Multi-dimensional Fleet slicer propagates `covered_search_queries` to Idea Page shards
    const plan = planNewbornFleetShards({
      runType: 'discovery',
      keywords: ['stuffing recipes'],
      settingsOverrides: { discovery: { surfaces: { pin_serp_capsules: { enabled: true }, ideas_feeds: { enabled: true }, fresh_boards: { enabled: false } } } },
      requestedShards: 2
    });
    const shard0 = resolveShardAssignmentForWorker(plan, 0, 2);
    const shard1 = resolveShardAssignmentForWorker(plan, 1, 2);
    const ideasShard = shard0.surfaceQueries.ideas_feeds.length > 0 ? shard0 : shard1;
    assert.deepEqual(ideasShard.workerSettingsOverrides.discovery.covered_search_queries, ['stuffing recipes']);
  });
});
