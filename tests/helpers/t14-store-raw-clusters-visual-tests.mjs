/**
 * tests/helpers/t14-store-raw-clusters-visual-tests.mjs
 *
 * Extracted behavioral tests for Suite 14 Part 2 (Phase 4A.10 Suite 3A):
 * Stateful write-then-read Store Raw / Decode Strictly 1x across Newborn Clusters
 * (build -> GET -> enrich -> GET), Visual Search (fresh/L1/DB), Trends (POST -> GET),
 * Related Interests, Annotations Intel & Idea Intelligence.
 */

import assert from 'node:assert/strict';

import {
  makeTestApp,
  createMockSql,
  withMockedGlobalFetch
} from './mock-harness.mjs';
import { clearInterestVolumeCaches } from '../../src/modules/keywords/trends-interest.mjs';
import {
  WORKSPACES_FIXTURE,
  WS_HEADERS,
  DBL,
  ONCE,
  unwrapJsonb
} from './t14-targets-and-immunity-tests.mjs';

export async function runPhase4A10ClustersStoreRawTests() {
  clearInterestVolumeCaches();
  let storedCluster = null;
  const sql = createMockSql((q, vals) => {
    if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
    if (/FROM trends_cache/i.test(q)) return [];
    if (/INSERT INTO newborn_keyword_clusters/i.test(q)) {
      storedCluster = {
        id: 777,
        workspace_id: Number(vals[11] || 1),
        folder_id: vals[12] ?? null,
        seed_keyword: vals[0],
        country: vals[1],
        l1_interest: vals[2],
        include_terms: unwrapJsonb(vals[3]),
        exclude_terms: unwrapJsonb(vals[4]),
        idea_page: unwrapJsonb(vals[5]),
        keywords: unwrapJsonb(vals[6]),
        discovered_accounts: unwrapJsonb(vals[7]),
        keyword_count: Number(vals[8] || 0),
        enriched_count: Number(vals[9] || 0),
        status: 'ready',
        last_run_id: null,
        metadata: unwrapJsonb(vals[10]),
        created_at: new Date().toISOString()
      };
      return [{ id: 777, created_at: storedCluster.created_at }];
    }
    if (/SELECT \* FROM newborn_keyword_clusters/i.test(q)) {
      return storedCluster ? [structuredClone(storedCluster)] : [];
    }
    if (/UPDATE newborn_keyword_clusters/i.test(q)) {
      storedCluster.idea_page = unwrapJsonb(vals[0]);
      storedCluster.keywords = unwrapJsonb(vals[1]);
      storedCluster.keyword_count = Number(vals[2] || 0);
      storedCluster.enriched_count = Number(vals[3] || 0);
      storedCluster.metadata = unwrapJsonb(vals[4]);
      return [];
    }
    return [];
  });

  const app = makeTestApp({ sql });
  try {
    await withMockedGlobalFetch(async (url) => {
      const u = String(url);
      if (u.includes('latest_available_date')) {
        return new Response(JSON.stringify({ latest_available_date: '2026-11-01' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.includes('top_trends_filtered')) {
        return new Response(JSON.stringify({ values: [{ term: `autumn ${DBL}`, wow_change: { value: 0.4 } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.includes('TypeaheadResource') || u.includes('AdvancedTypeaheadResource')) {
        return new Response(JSON.stringify({
          resource_response: {
            data: {
              items: [
                { type: 'query', query: `autumn ${DBL} decor`, label: `autumn ${DBL} decor` },
                { type: 'user', username: 'chef_acc', full_name: DBL, image_small_url: 'https://i.pinimg.com/75x75/a.jpg' }
              ]
            }
          }
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.includes('InterestResource')) {
        return new Response(JSON.stringify({
          resource_response: {
            data: {
              id: '912345',
              key: 'autumn',
              url_name: 'autumn',
              internal_search_count: 50000,
              seo_breadcrumbs: [{ name: DBL }],
              seo_related_interests: [{ name: `autumn ${DBL} crafts`, key: `autumn ${DBL} crafts`, id: '912346', url: '/ideas/autumn/912346/' }],
              ideas_klp_pivots: [{ pivot_display_text: DBL, pivot_full_name: `autumn ${DBL} pivot`, pivot_url: '/ideas/autumn-pivot/912347/' }]
            }
          }
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
    }, async () => {
      const buildRes = await app.inject({
        method: 'POST',
        url: '/api/newborn/cluster/build',
        headers: WS_HEADERS(1),
        payload: JSON.stringify({ seed_keyword: 'autumn', country: 'US' })
      });
      assert.equal(buildRes.statusCode, 200, buildRes.body);
      const built = buildRes.json().cluster;

      // Verify RAW DB storage
      assert.ok(storedCluster, 'Cluster must be persisted to newborn_keyword_clusters');
      assert.equal(storedCluster.discovered_accounts[0].full_name, DBL, 'DB must store RAW account full_name');
      assert.equal(storedCluster.idea_page.seo_breadcrumbs[0], DBL, 'DB must store RAW seo_breadcrumbs');
      assert.equal(storedCluster.idea_page.ideas_pivots[0].label, DBL, 'DB must store RAW ideas_pivots label');

      // Verify exact 1x on build, GET /:id, enrich, and post-enrich GET /:id
      const get1Res = await app.inject({ method: 'GET', url: '/api/newborn/clusters/777', headers: WS_HEADERS(1) });
      assert.equal(get1Res.statusCode, 200);
      const enrichRes = await app.inject({
        method: 'POST',
        url: '/api/newborn/cluster/enrich',
        headers: WS_HEADERS(1),
        payload: JSON.stringify({ cluster_id: 777, batch_limit: 5 })
      });
      assert.equal(enrichRes.statusCode, 200, enrichRes.body);
      const get2Res = await app.inject({ method: 'GET', url: '/api/newborn/clusters/777', headers: WS_HEADERS(1) });
      assert.equal(get2Res.statusCode, 200);

      for (const [label, c] of [
        ['build', built],
        ['GET-1', get1Res.json().cluster],
        ['enrich', enrichRes.json().cluster],
        ['GET-2', get2Res.json().cluster]
      ]) {
        assert.equal(c.discovered_accounts[0].full_name, ONCE, `${label}: discovered_accounts[0].full_name must be 1x decoded`);
        assert.equal(c.idea_page.seo_breadcrumbs[0], ONCE, `${label}: idea_page.seo_breadcrumbs[0] must be 1x decoded`);
        assert.equal(c.idea_page.ideas_pivots[0].label, ONCE, `${label}: idea_page.ideas_pivots[0].label must be 1x decoded`);
        const relKw = c.keywords.find((k) => k.keyword.includes('crafts'));
        const pivKw = c.keywords.find((k) => k.keyword.includes('pivot'));
        assert.ok(relKw, `${label}: related_interest keyword present`);
        assert.ok(pivKw, `${label}: idea_pivot keyword present`);
        assert.equal(relKw.keyword, `autumn ${ONCE.toLowerCase()} crafts`, `${label}: related_interest must be 1x decoded`);
        assert.equal(pivKw.keyword, `autumn ${ONCE.toLowerCase()} pivot`, `${label}: idea_pivot must be 1x decoded`);
      }
    });
  } finally {
    await app.close();
  }
}

export async function runPhase4A10VisualTrendsStoreRawTests() {
  clearInterestVolumeCaches();
  const visualDbCache = new Map();
  const trendsCacheStore = new Map();

  const sql = createMockSql((q, vals) => {
    if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
    if (/WITH visible_links/i.test(q)) {
      return [{ owned: true, anchor_ts: '2026-01-01T00:00:00.000Z' }];
    }
    if (/FROM pin_visual_search_cache/i.test(q)) {
      const pid = vals.length >= 2 ? String(vals[1]) : String(vals[0]);
      const hit = visualDbCache.get(pid);
      return hit ? [{ matches: structuredClone(hit), updated_at: new Date().toISOString() }] : [];
    }
    if (/INSERT INTO pin_visual_search_cache/i.test(q)) {
      const pid = vals.length >= 3 ? String(vals[1]) : String(vals[0]);
      const payload = vals.length >= 3 ? vals[2] : vals[1];
      visualDbCache.set(pid, structuredClone(unwrapJsonb(payload)));
      return [];
    }
    if (/FROM universal_master_pins/i.test(q)) {
      const pid = String(vals[0] || '');
      return [{
        pin_id: pid || '980000000001',
        title: DBL,
        image_url: 'https://i.pinimg.com/736x/seed.jpg',
        domain: 'shop.example.com',
        clean_domain: 'shop.example.com',
        save_count: 42,
        visual_annotations: [DBL],
        metadata: { annotations_with_links: { [DBL]: '/ideas/test/9001/' } }
      }];
    }
    if (/FROM trends_cache/i.test(q)) {
      const kind = /cache_kind\s*=\s*'interest_taxonomy'/i.test(q) ? 'interest_taxonomy'
        : (/cache_kind\s*=\s*'term_images'/i.test(q) ? 'term_images' : String(vals[0] || 'term_trends'));
      const hit = trendsCacheStore.get(kind);
      return hit ? [{ payload: structuredClone(hit), updated_at: new Date().toISOString(), expires_at: new Date(Date.now() + 60000).toISOString() }] : [];
    }
    if (/INSERT INTO trends_cache/i.test(q)) {
      const isTax = /'interest_taxonomy'/i.test(q);
      const kind = isTax ? 'interest_taxonomy' : String(vals[0] || 'term_trends');
      const rawPayload = isTax ? vals[2] : vals[3];
      trendsCacheStore.set(kind, structuredClone(unwrapJsonb(rawPayload)));
      return [];
    }
    return [];
  });

  const app = makeTestApp({ sql });
  try {
    await withMockedGlobalFetch(async (url) => {
      const u = String(url);
      if (u.includes('RelatedModulesResource') || u.includes('VisualLiveSearchResource')) {
        return new Response(JSON.stringify({
          resource_response: {
            data: [{
              type: 'pin',
              id: '980000000099',
              title: DBL,
              images: { '736x': { url: 'https://i.pinimg.com/736x/match.jpg' } },
              link: 'https://shop.example.com/match'
            }]
          }
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.includes('trends.pinterest.com/term_images')) {
        return new Response(JSON.stringify({
          'cozy decor': ['https://i.pinimg.com/236x/aa/bb/cc/pop.jpg']
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.includes('InterestResource')) {
        const isMain = u.includes('cozy-decor');
        return new Response(JSON.stringify({
          resource_response: {
            data: {
              id: isMain ? '888888' : '888889',
              key: isMain ? 'cozy-decor' : DBL,
              url_name: isMain ? 'cozy-decor' : 'att-decor',
              internal_search_count: 12000,
              seo_breadcrumbs: [{ name: DBL }],
              seo_related_interests: [{ name: DBL, key: DBL, id: '888889', url: '/ideas/cozy/888889/' }],
              ideas_klp_pivots: [{ pivot_display_text: DBL, pivot_full_name: DBL, pivot_url: '/ideas/cozy-p/888890/' }]
            }
          }
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.includes('prefix_match')) {
        return new Response(JSON.stringify([{ term: 'cozy decor', counts: [20, 40, 60], hasPrediction: false }]), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
    }, async () => {
      // 1. Visual Search: fresh -> L1 hit -> DB cache hit (seeded RAW for distinct pin ID; explicit personalized mode for guest RelatedModulesResource)
      const vFresh = await app.inject({ method: 'GET', url: '/api/keywords/visual-search?pin_id=980000000001&engine_mode=personalized', headers: WS_HEADERS(1) });
      assert.equal(vFresh.statusCode, 200, vFresh.body);
      assert.equal(vFresh.json().seed_pin.title, ONCE);
      assert.equal(vFresh.json().matches[0].title, ONCE);
      assert.equal(visualDbCache.get('980000000001')[0].title, DBL, 'Visual search DB cache must persist RAW title');

      const vL1 = await app.inject({ method: 'GET', url: '/api/keywords/visual-search?pin_id=980000000001&engine_mode=personalized', headers: WS_HEADERS(1) });
      assert.equal(vL1.statusCode, 200);
      assert.equal(vL1.json().cached, true);
      assert.equal(vL1.json().seed_pin.title, ONCE);
      assert.equal(vL1.json().matches[0].title, ONCE);

      visualDbCache.set('980000000002', structuredClone(visualDbCache.get('980000000001')));
      const vDb = await app.inject({ method: 'GET', url: '/api/keywords/visual-search?pin_id=980000000002&engine_mode=personalized', headers: WS_HEADERS(1) });
      assert.equal(vDb.statusCode, 200);
      assert.equal(vDb.json().cached, true);
      assert.equal(vDb.json().seed_pin.title, ONCE);
      assert.equal(vDb.json().matches[0].title, ONCE);

      // 2. Trends POST /refresh -> GET (Store-Raw in trends_cache + Zero-Cookie term_images 736x collage filtering)
      const tPost = await app.inject({
        method: 'POST',
        url: '/api/keywords/trends/refresh',
        headers: WS_HEADERS(1),
        payload: JSON.stringify({ term: 'cozy decor', country: 'US' })
      });
      assert.equal(tPost.statusCode, 200, tPost.body);
      assert.equal(tPost.json().category_tree[0], ONCE);
      assert.equal(tPost.json().ideas_pivots[0].label, ONCE);
      assert.equal(tPost.json().popular_pins.length, 1);
      assert.equal(tPost.json().popular_pins[0].image_url, 'https://i.pinimg.com/736x/aa/bb/cc/pop.jpg');
      assert.equal(tPost.json().popular_pins[0].pin_id, '');
      assert.equal(tPost.json().popular_pins[0].source, 'trends_collage');
      assert.equal(tPost.json().popular_pins[0].link, 'https://www.pinterest.com/search/pins/?q=cozy%20decor');
      assert.equal(trendsCacheStore.get('term_trends')?.category_tree?.[0], DBL, 'trends_cache must persist RAW category_tree');

      // Inject hostile/non-pin items into cached term_trends collage_images before GET read
      const cachedTerm = trendsCacheStore.get('term_trends');
      cachedTerm.collage_images = [null, 123, 'https://junk.example.com/str', ['nested-junk'], 'https://i.pinimg.com/236x/aa/bb/cc/pop.jpg'];

      const tGet = await app.inject({ method: 'GET', url: '/api/keywords/trends?term=cozy+decor&country=US', headers: WS_HEADERS(1) });
      assert.equal(tGet.statusCode, 200, tGet.body);
      const tGetJson = tGet.json();
      assert.equal(tGetJson.category_tree[0], ONCE);
      assert.equal(tGetJson.ideas_pivots[0].label, ONCE);
      assert.equal(tGetJson.popular_pins.length, 1, 'REM-P3-4: non-image/non-pinimg garbage items must be filtered out');
      assert.equal(tGetJson.popular_pins[0].image_url, 'https://i.pinimg.com/736x/aa/bb/cc/pop.jpg');
      assert.equal(tGetJson.popular_pins[0].pin_id, '');
      assert.equal(tGetJson.popular_pins[0].link, 'https://www.pinterest.com/search/pins/?q=cozy%20decor');

      // 3. Related Interests, Annotations Intel & Idea Intelligence (REM-P2-5)
      const relRes = await app.inject({ method: 'GET', url: '/api/keywords/related-interests?q=cozy+decor', headers: WS_HEADERS(1) });
      assert.equal(relRes.statusCode, 200);
      assert.equal(relRes.json().main.breadcrumbs[0], ONCE);
      assert.equal(relRes.json().main.category_tree, ONCE);
      assert.equal(relRes.json().related_interests[0].annotation, ONCE);

      const annRes = await app.inject({ method: 'GET', url: '/api/pins/980000000001/annotations-intel?force=1', headers: WS_HEADERS(1) });
      assert.equal(annRes.statusCode, 200, annRes.body);
      assert.equal(annRes.json().annotations[0].category_tree[0], ONCE);
      assert.equal(annRes.json().annotations[0].category_tree_text, ONCE);

      const ideaRes = await app.inject({ method: 'GET', url: '/api/newborn/idea-intelligence?q=cozy+decor', headers: WS_HEADERS(1) });
      assert.equal(ideaRes.statusCode, 200);
      assert.equal(ideaRes.json().seo_breadcrumbs[0], ONCE);
      assert.equal(ideaRes.json().ideas_pivots[0].label, ONCE);
    });
  } finally {
    await app.close();
  }
}
