/**
 * tests/39-phase15-related-seo-and-ideas.test.mjs
 *
 * Pure-Behavioral Phase 1.5 Suite Part 1 (Zero `node:fs`, Zero network, Zero DB):
 * 1. Selectable Related Pins Engine (`seo_pure` / `personalized` / `both`) across router,
 *    Newborn Snowball, Visual Lens / `/api/pins/:pin_id/related-pins?preview=true`, and
 *    Deep Graph Crawlers (`cluster-intel-crawl.mjs` & `account-related-crawler.mjs`).
 * 2. Smart Anti-Duplicate `Idea Page` (`"Ideas like this"` `rs: "ipsf"` direct vs. `Search ON`
 *    auto-pivots budget distribution, strict `page_size: 25`, `gated` omitted, Fleet slicing).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  COOKIE_ZONES,
  ENDPOINT_BOUNDARY_RULES,
  resolveUrlCookieZone,
  NewbornCookieRouter
} from '../src/modules/newborn/cookie-router.mjs';
import { harvestRelatedPinSnowballSurface } from '../src/modules/newborn/surface-social-snowball.mjs';
import {
  harvestIdeasHubSurface,
  harvestIdeasLikeThisQuery
} from '../src/modules/newborn/surface-ideas-smart.mjs';
import {
  planNewbornFleetShards,
  resolveShardAssignmentForWorker
} from '../src/modules/newborn/fleet-work-units.mjs';
import { fetchVisualSearchLens } from '../src/modules/keywords/serp-visual-lens.mjs';
import { computeDualEnginePageBudgets } from '../src/modules/related-pins/engine-requests.mjs';
import { crawlSeed } from '../scripts/lib/cluster-intel-crawl.mjs';
import { runAccountRelatedCrawler } from '../scripts/account-related-crawler.mjs';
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

describe('39. Phase 1.5 Part 1 — Selectable RelatedPinFeed Engine & Smart Anti-Duplicate Idea Page', () => {
  it('classifies RelatedPinFeedResource as AUTH_SESSION (0 breaker trips on 401/412) and wires all 3 Related Pins paths across seo_pure, personalized, and both', async () => {
    const seoUrl = 'https://www.pinterest.com/resource/RelatedPinFeedResource/get/?source_url=%2Fpin%2F100000000001%2F&data=%7B%7D';
    assert.deepEqual(ENDPOINT_BOUNDARY_RULES.related_pin_feed, {
      zone: COOKIE_ZONES.AUTH_SESSION,
      allowGuestRetry: false,
      requiresAuthCookie: true
    });
    assert.equal(resolveUrlCookieZone(seoUrl), ENDPOINT_BOUNDARY_RULES.related_pin_feed);

    const breaker = makeSilentBreaker();
    let networkCalls = 0;
    const guestRouter = new NewbornCookieRouter({
      rawCookie: '',
      discoveryBreaker: breaker,
      aimdController: null,
      fetchImpl: async () => { networkCalls++; return okJson({}); }
    });
    const skippedRes = await guestRouter.requestJson(seoUrl, { endpointKey: 'related_pin_feed' });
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
    const res412 = await auth412Router.requestJson(seoUrl, { endpointKey: 'related_pin_feed' });
    assert.equal(res412.ok, false);
    assert.equal(res412.status, 412);
    assert.equal(breaker.failures, 0, 'HTTP 412 must never trip host circuit breaker');

    // Path 1: Newborn Snowball (`seo_pure` / `personalized` / `both`)
    const authRouter = new NewbornCookieRouter({
      rawCookie: '_pinterest_sess=validSess; _auth=1',
      discoveryBreaker: makeSilentBreaker(),
      aimdController: null,
      fetchImpl: async (url) => {
        const u = String(url);
        assert.equal(u.includes('gated'), false, 'Related requests must strictly omit gated');
        if (u.includes('RelatedPinFeedResource')) {
          return okJson({
            resource_response: {
              data: [makePin('200000000001', 'SEO First'), makePin('200000000002', 'Shared Overlap')],
              bookmark: '-end-'
            }
          });
        }
        return okJson({
          resource_response: {
            data: [{ type: 'module', pins: [makePin('200000000002', 'Shared Overlap'), makePin('200000000003', 'Personalized Only')] }],
            bookmark: '-end-'
          }
        });
      }
    });

    const sbSeo = await harvestRelatedPinSnowballSurface(authRouter, '100000000001', { maxPages: 2, engineMode: 'seo_pure' });
    assert.equal(sbSeo.engine_mode, 'seo_pure');
    assert.deepEqual(sbSeo.engines_used, ['related_pin_feed']);
    assert.deepEqual(sbSeo.pins.map((p) => p.pin_id), ['200000000001', '200000000002']);

    const sbPers = await harvestRelatedPinSnowballSurface(authRouter, '100000000001', { maxPages: 2, engineMode: 'personalized' });
    assert.equal(sbPers.engine_mode, 'personalized');
    assert.deepEqual(sbPers.engines_used, ['related_modules']);
    assert.deepEqual(sbPers.pins.map((p) => p.pin_id), ['200000000002', '200000000003']);

    const sbBoth = await harvestRelatedPinSnowballSurface(authRouter, '100000000001', { maxPages: 4, engineMode: 'both' });
    assert.equal(sbBoth.engine_mode, 'both');
    assert.deepEqual(sbBoth.engines_used, ['related_pin_feed', 'related_modules']);
    assert.deepEqual(sbBoth.pins.map((p) => p.pin_id), ['200000000001', '200000000002', '200000000003']);

    // Path 2: Visual Search Lens live preview (`seo_pure`, `personalized`, `both`)
    const lensFetch = async (url) => {
      const u = String(url);
      assert.equal(u.includes('gated'), false);
      if (u.includes('RelatedPinFeedResource')) {
        return okJson({ resource_response: { data: [makePin('300000000001', 'Lens SEO Match'), makePin('300000000002', 'Lens Overlap')] } });
      }
      return okJson({ resource_response: { data: [makePin('300000000002', 'Lens Overlap'), makePin('300000000003', 'Lens Graph Match')] } });
    };
    const emptySql = createMockSql(() => []);
    const lensSeo = await fetchVisualSearchLens(emptySql, '100000000001', '_pinterest_sess=ok; _auth=1', null, {
      workspaceId: 1, refresh: true, engineMode: 'seo_pure', fetchImpl: lensFetch
    });
    assert.equal(lensSeo.engine_mode, 'seo_pure');
    assert.equal(lensSeo.source_mode, 'related_pin_feed_seo_preview');
    assert.deepEqual(lensSeo.matches.map((m) => m.pin_id), ['300000000001', '300000000002']);

    const lensPers = await fetchVisualSearchLens(emptySql, '100000000001', '_pinterest_sess=ok; _auth=1', null, {
      workspaceId: 1, refresh: true, engineMode: 'personalized', fetchImpl: lensFetch
    });
    assert.equal(lensPers.engine_mode, 'personalized');
    assert.equal(lensPers.source_mode, 'related_modules_auth_preview');
    assert.deepEqual(lensPers.matches.map((m) => m.pin_id), ['300000000002', '300000000003']);

    const lensBoth = await fetchVisualSearchLens(emptySql, '100000000001', '_pinterest_sess=ok; _auth=1', null, {
      workspaceId: 1, refresh: true, engineMode: 'both', fetchImpl: lensFetch
    });
    assert.equal(lensBoth.engine_mode, 'both');
    assert.equal(lensBoth.source_mode, 'related_dual_merge_preview');
    assert.deepEqual(lensBoth.matches.map((m) => m.pin_id), ['300000000001', '300000000002', '300000000003']);

    // Path 3A: Deep Related Pins Graph Crawler (`crawlSeed`) with encrypted WS1 Vault cookie
    const testEncKey = 'a'.repeat(64);
    const encWs1Cookie = encryptSecret('_pinterest_sess=ok; _auth=1', {
      aad: buildWorkspaceCookieAad(1),
      env: { COOKIE_ENCRYPTION_KEY: testEncKey }
    });
    const crawlUrls = [];
    const mockCrawlSql = createMockSql((q) => (
      q.includes('FROM workspace_settings')
        ? [{ workspace_id: 1, pinterest_cookie_enc: encWs1Cookie, cookie_health: 'valid', pin_graph_rules: { engine_mode: 'both' } }]
        : []
    ));
    const crawlRes = await crawlSeed(mockCrawlSql, {
      pin_id: '100000000001',
      workspace_id: 1,
      label: 'Seed Test',
      pin_graph_rules: { engine_mode: 'both', max_pages: 2 }
    }, {
      skipDelay: true,
      env: { COOKIE_ENCRYPTION_KEY: testEncKey },
      fetchImpl: async (url) => {
        const u = String(url);
        crawlUrls.push(u);
        assert.equal(u.includes('gated'), false);
        if (u.includes('RelatedPinFeedResource')) {
          return okJson({ resource_response: { data: [makePin('400000000001', 'Deep SEO Pin')], bookmark: '-end-' } });
        }
        return okJson({ resource_response: { data: [makePin('400000000002', 'Deep Graph Pin')], bookmark: '-end-' } });
      }
    });
    assert.equal(crawlRes.engineMode, 'both');
    assert.ok(crawlUrls.some((u) => u.includes('RelatedPinFeedResource')));
    assert.ok(crawlUrls.some((u) => u.includes('RelatedModulesResource')));
    assert.deepEqual(crawlRes.candidates.map((c) => c.candidate_pin_id), ['400000000001', '400000000002']);
    assert.equal(crawlRes.candidates[0].provenance_engine, 'P2P_SEO_PURE');

    // Path 3B: Account-Scoped Related Crawler (`runAccountRelatedCrawler`) honors workspace `engine_mode`
    const acctUrls = [];
    const acctSql = createMockSql((q) => {
      if (q.includes('FROM workspace_settings')) {
        return [{ workspace_id: 1, pinterest_cookie_enc: encWs1Cookie, cookie_health: 'valid', pin_graph_rules: { engine_mode: 'seo_pure' } }];
      }
      if (q.includes('FROM competitor_profiles')) return [{ id: 9, username: 'targetcreator', display_name: 'Target' }];
      if (q.includes('FROM competitor_seed_pins')) return [{ pin_id: '100000000001' }];
      if (q.includes('total_nodes')) return [{ total_nodes: 1, unique_candidates: 1, self_nodes: 0, rival_nodes: 1 }];
      if (q.includes('multi_hit_hubs')) return [{ multi_hit_hubs: 0 }];
      return [];
    });
    await runAccountRelatedCrawler(acctSql, {
      env: { TARGET_ACCOUNT: 'targetcreator', WORKSPACE_ID: '1', MAX_PAGES: '1', COOKIE_ENCRYPTION_KEY: testEncKey },
      argv: ['node', 'account-related-crawler.mjs'],
      skipDelay: true,
      fetchImpl: async (url) => {
        acctUrls.push(String(url));
        return okJson({ resource_response: { data: [makePin('500000000001', 'Account SEO Pin')], bookmark: '-end-' } });
      }
    });
    assert.ok(acctUrls.length >= 1 && acctUrls.every((u) => u.includes('RelatedPinFeedResource') && !u.includes('gated')));

    // Audit regressions: Dual budget sum === total, invalid auth string never calls RelatedPinFeedResource,
    // guest_only_discovery=true blocks Vault cookie in crawlSeed, and invalid ?engine_mode returns 400
    assert.deepEqual(computeDualEnginePageBudgets('both', 2), { related_pin_feed: 1, related_modules: 1 });
    const dummyAuthUrls = [];
    const lensDummyAuth = await fetchVisualSearchLens(emptySql, '100000000001', '_auth=0', null, {
      workspaceId: 1,
      refresh: true,
      engineMode: 'seo_pure',
      fetchImpl: async (url) => {
        dummyAuthUrls.push(String(url));
        return okJson({ resource_response: { data: [makePin('300000000099', 'Guest Fallback')] } });
      }
    });
    assert.equal(dummyAuthUrls.some((u) => u.includes('RelatedPinFeedResource')), false, 'Malformed cookie must never hit RelatedPinFeedResource');
    assert.equal(lensDummyAuth.source_mode, 'related_modules_guest_fallback');

    // Phase 1.6 P0-1 isolation: guest_only_discovery=true is strictly Discovery-scoped and MUST NOT
    // strip the workspace Vault cookie from Related Pins Graph Crawlers (crawlSeed).
    const guestCrawlHeaders = [];
    const guestCrawlSql = createMockSql((q) => (
      q.includes('FROM workspace_settings')
        ? [{ workspace_id: 1, guest_only_discovery: true, pinterest_cookie_enc: encWs1Cookie, cookie_health: 'valid', pin_graph_rules: { engine_mode: 'seo_pure' } }]
        : []
    ));
    await crawlSeed(guestCrawlSql, {
      pin_id: '100000000001',
      workspace_id: 1,
      label: 'Guest Isolation Crawl Test',
      pin_graph_rules: { engine_mode: 'seo_pure', max_pages: 1 }
    }, {
      skipDelay: true,
      env: { COOKIE_ENCRYPTION_KEY: testEncKey },
      fetchImpl: async (url, opts) => {
        guestCrawlHeaders.push({ url: String(url), headers: opts?.headers || {} });
        return okJson({ resource_response: { data: [makePin('400000000099', 'Auth SEO Pin')], bookmark: '-end-' } });
      }
    });
    assert.ok(guestCrawlHeaders.length >= 1);
    assert.equal(guestCrawlHeaders.some((r) => r.url.includes('RelatedPinFeedResource')), true, 'guest_only_discovery=true must preserve Vault auth for RelatedPinFeedResource');
    assert.equal(guestCrawlHeaders.some((r) => Object.keys(r.headers).some((k) => k.toLowerCase() === 'cookie')), true, 'crawlSeed must still send workspace Vault Cookie when guest_only_discovery=true');

    const routeApp = makeTestApp({ sql: createMockSql(() => []) });
    try {
      const badRel = await routeApp.inject({
        method: 'GET',
        url: '/api/pins/100000000001/related-pins?preview=true&engine_mode=bogus',
        headers: { 'x-api-key': TEST_API_KEY }
      });
      assert.equal(badRel.statusCode, 400);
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
    const streakRes = await harvestIdeasLikeThisQuery(streakRouter, 'meal prep', { targetPins: 50 });
    assert.equal(streakRes.collected, 2);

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
