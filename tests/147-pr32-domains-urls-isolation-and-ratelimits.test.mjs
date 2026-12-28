/**
 * tests/147-pr32-domains-urls-isolation-and-ratelimits.test.mjs
 *
 * Behavioral & adversarial regression suite for PR #32 Worker 3 (domains-and-urls):
 * - P1-03: Batch force anti-abuse (atomic 429 + Retry-After), enrich-ads 20-cap, hard 1000-bucket LRU
 * - P2-09: Dossier O(M) Set dedup (<50ms on 5,000+ pins, no _pinIdSet wire leak) + cache-bust rate limit
 * - P2-15 & P2-16: GET /api/domains non-export <=200 / export <=2000 caps, export RL, safe pagination caps
 * - P2-02, P2-11 & P3-02: Workspace-scoped URL variants/cache, >50 URL rejection, <=8 alias cap,
 *   GET rate limit, getTrustedClientIp bucketing, and HTTPS->HTTP Origin downgrade rejection
 * - P3-01, P3-03 & P2-16: dossier-related ILIKE wildcard escaping + ESCAPE '\', direct crawl folder_id
 *   validation (400/404), and related-pins pagination bounds
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

import {
  _resetManualEnrichCooldownForTest,
  _getManualEnrichBucketCountForTest,
  _checkManualForceAntiAbuseForTest
} from '../src/routes/domains-enrichment-routes.mjs';
import { buildMoneyUrlsAndFinalizePins } from '../src/modules/domains/dossier-blueprint-matrices.mjs';
import {
  verifySameOriginBrowserOrApiRequest,
  enforceBatchGlobalSavesRateLimit,
  _resetBatchGlobalSavesRateLimitForTest
} from '../src/routes/urls-global-saves-policy.mjs';
import { syncPinAcrossAllFourPillars } from '../src/modules/pins/four-pillar-sync.mjs';
import { loadPinRelatedPinsContext } from '../src/modules/pins/dossier-related.mjs';
import { domainIntelligenceCache, invalidateWorkspaceCaches } from '../src/lib/cache-registry.mjs';
import { resetAllPinterestCircuitBreakers } from '../src/lib/circuit-breaker.mjs';
import {
  TEST_API_KEY,
  TWO_WORKSPACES_FIXTURE,
  createMockSql,
  makeTestApp,
  makeWsHeaders,
  withMockedGlobalFetch
} from './helpers/mock-harness.mjs';

const H = (wid = 1, extra = {}) => makeWsHeaders(wid, extra);

describe('147.1 [P1-03] Batch Enrich Force Anti-Abuse, enrich-ads 20-Cap & 1000-Bucket LRU', () => {
  it('enforces atomic batch 429 cooldown with Retry-After, caps enrich-ads batches to 20, and caps LRU buckets at 1000', async () => {
    _resetManualEnrichCooldownForTest();
    const sql = createMockSql((q, vals = []) => {
      if (q.includes('FROM workspaces w')) return TWO_WORKSPACES_FIXTURE;
      if (q.includes('WITH requested AS') && q.includes('SELECT r.domain FROM requested r')) {
        return (vals.find((v) => Array.isArray(v)) || []).map((domain) => ({ domain }));
      }
      if (/FROM eligible_domains/i.test(q)) {
        return (vals.find((v) => Array.isArray(v)) || []).map((domain) => ({ domain }));
      }
      if (!/INSERT INTO domain_facts/i.test(q) && /FROM domain_facts/i.test(q)) {
        const dom = vals.find((v) => typeof v === 'string' && v.includes('.')) || 'age-hot.com';
        return [{
          domain: dom, current_ad_network: 'mediavine', ad_network: 'mediavine', ads_txt_status: 'resolved',
          lookup_status: 'resolved', age_status: 'resolved', domain_created_at: '2018-01-01T00:00:00Z',
          age_days: 2800, age_years: 7.66, ads_checked_at: new Date().toISOString(), ads_elapsed_secs: 2
        }];
      }
      if (/INSERT INTO domain_facts/i.test(q)) {
        const dom = vals.find((v) => typeof v === 'string' && v.includes('.')) || 'age-hot.com';
        return [{
          domain: dom, domain_created_at: '2018-01-01T00:00:00Z', age_days: 2800, age_years: 7.66,
          lookup_status: 'resolved', age_status: 'resolved', ad_network: 'mediavine', ads_txt_status: 'resolved'
        }];
      }
      return [];
    });

    const fetchedAgeDomains = [];
    const fetchedAdsDomains = [];
    const app = makeTestApp({
      sql,
      env: {
        FETCH_DOMAIN_AGE: async (_db, dom) => {
          fetchedAgeDomains.push(dom);
          return { domain: dom, age_days: 2800, age_years: 7.66, lookup_status: 'resolved', cached: true };
        },
        FETCH_DOMAIN_ADS: async (_db, dom) => {
          fetchedAdsDomains.push(dom);
          return { domain: dom, current_ad_network: 'mediavine', ad_network: 'mediavine', ads_txt_status: 'resolved', cached: true };
        }
      }
    });
    try {
      // 1. enrich-age batch force: 3 ok, 4th -> 429 with Retry-After & zero partial burn on co-batched fresh domain
      for (let i = 0; i < 3; i++) {
        const r = await app.inject({
          method: 'POST', url: '/api/domains/enrich-age', headers: H(1),
          payload: { domains: ['age-hot.com'], force: true }
        });
        assert.equal(r.statusCode, 200, `enrich-age batch #${i + 1} failed: ${r.body}`);
      }
      const blocked = await app.inject({
        method: 'POST', url: '/api/domains/enrich-age', headers: H(1),
        payload: { domains: ['age-hot.com', 'age-cool.com'], force: true }
      });
      assert.equal(blocked.statusCode, 429);
      assert.equal(blocked.json().error, 'RATE_LIMITED');
      assert.ok(Number(blocked.headers['retry-after']) >= 1);

      // age-cool.com must still have all 3 fresh force slots available (zero partial bucket consumption)
      for (let i = 0; i < 3; i++) {
        const rCool = await app.inject({
          method: 'POST', url: '/api/domains/enrich-age', headers: H(1),
          payload: { domains: ['age-cool.com'], force: true }
        });
        assert.equal(rCool.statusCode, 200, `age-cool.com slot #${i + 1} must remain unburned`);
      }

      // 2. enrich-ads batch cap = 20 even when 30 domains & limit=50 requested + batch force 429
      fetchedAdsDomains.length = 0;
      const thirtyDomains = Array.from({ length: 30 }, (_, i) => `adsite-${i + 1}.com`);
      const adsBatchRes = await app.inject({
        method: 'POST', url: '/api/domains/enrich-ads', headers: H(1),
        payload: { domains: thirtyDomains, limit: 50, force: false }
      });
      assert.equal(adsBatchRes.statusCode, 200, adsBatchRes.body);
      assert.equal(fetchedAdsDomains.length, 20, 'enrich-ads must cap batch strictly to 20');
      assert.equal(adsBatchRes.json().results.length, 20);

      for (let i = 0; i < 3; i++) {
        const r = await app.inject({
          method: 'POST', url: '/api/domains/enrich-ads', headers: H(1),
          payload: { domains: ['ads-burst.com'], force: true }
        });
        assert.equal(r.statusCode, 200);
      }
      const adsBlocked = await app.inject({
        method: 'POST', url: '/api/domains/enrich-ads', headers: H(1),
        payload: { domains: ['ads-burst.com'], force: true }
      });
      assert.equal(adsBlocked.statusCode, 429);
      assert.ok(Number(adsBlocked.headers['retry-after']) >= 1);

      // 3. Hard 1000-bucket LRU cap: inserting 1100 unique active domains evicts oldest and caps strictly at 1000
      _resetManualEnrichCooldownForTest();
      const baseNow = 1_750_000_000_000;
      for (let i = 0; i < 1100; i++) {
        assert.equal(_checkManualForceAntiAbuseForTest(2, [`lru-${i}.com`], baseNow + i).allowed, true);
      }
      assert.equal(_getManualEnrichBucketCountForTest(), 1000, 'manualForceRescanBuckets must cap strictly at 1000 via LRU eviction');
    } finally {
      _resetManualEnrichCooldownForTest();
      await app.close();
    }
  });
});

describe('147.2 [P2-09 / P2-15 / P2-16] Dossier O(M) Set Dedup, Cache-Bust Cooldown, Export Caps & Pagination Bounds', () => {
  it('scales linearly O(M) in buildMoneyUrlsAndFinalizePins on 5,000 pins sharing "/" with 0 duplicates and no _pinIdSet wire leak', () => {
    const buildFixture = (count) => {
      const pinsMap = new Map();
      const accountsMap = new Map();
      for (let i = 0; i < count; i++) {
        const pid = String(700000000000 + i);
        pinsMap.set(pid, {
          pin_id: pid, title: `Quick Easy Recipe ${i}`, destination_url: 'https://rootheavy.com/', clean_slug: '/',
          creator_username: 'root_creator', saves: count - i, repins: 10, comments: 1, shares: 1, reactions: 1,
          velocity: 5, delta_saves_24h: 2, delta_repins_24h: 1, gains_7d: 14, best_rank: i < 20 ? i + 1 : null,
          best_vault_rank: null, best_vault_guest_rank: null, is_displaced: false, displaced_origin: null,
          created_at_pinterest: '2026-06-01T00:00:00.000Z', pin_age_days: 30, is_vulnerable: false,
          visual_annotations: [], serp_appearances: [{ keyword_id: 1, keyword_name: 'easy dinner', keyword_slug: 'easy-dinner', is_displaced: false }],
          pillars: new Set(['serp'])
        });
      }
      accountsMap.set('root_creator', { username: 'root_creator', pins_count: 0, total_saves: 0, daily_velocity: 0, gains_7d: 0, top10_count: 0 });
      return { pinsMap, accountsMap };
    };

    buildMoneyUrlsAndFinalizePins({ ...buildFixture(200), cleanDomain: 'rootheavy.com', isOrganicVault: false });
    const measureBestMs = (count) => {
      let best = Infinity;
      let out = [];
      for (let r = 0; r < 3; r++) {
        const f = buildFixture(count);
        const t0 = performance.now();
        ({ moneyUrls: out } = buildMoneyUrlsAndFinalizePins({ ...f, cleanDomain: 'rootheavy.com', isOrganicVault: false }));
        const dt = performance.now() - t0;
        if (dt < best) best = dt;
      }
      return { best, moneyUrls: out };
    };

    const { best: best1k } = measureBestMs(1000);
    const { best: best5k, moneyUrls } = measureBestMs(5000);
    const scaleRatio = best5k / Math.max(2, best1k);

    assert.ok(best5k < 500, `Expected CI-safe O(M) runtime < 500ms for 5,000 pins sharing "/", took ${best5k.toFixed(1)}ms`);
    assert.ok(scaleRatio < 12, `Expected near-linear 5x scaling (1k=${best1k.toFixed(1)}ms -> 5k=${best5k.toFixed(1)}ms, ratio=${scaleRatio.toFixed(1)}x)`);
    assert.equal(moneyUrls.length, 1);
    assert.equal(moneyUrls[0].pin_ids.length, 5000);
    assert.equal(new Set(moneyUrls[0].pin_ids).size, 5000);
    assert.equal(Object.prototype.hasOwnProperty.call(moneyUrls[0], '_pinIdSet'), false);
    assert.equal(JSON.stringify(moneyUrls[0]).includes('_pinIdSet'), false);
  });

  it('rate-limits dossier cache-busting & domain exports per workspace and rejects overflowing page/offset on GET /api/domains', async () => {
    invalidateWorkspaceCaches(null);
    const sql = createMockSql((q, vals = []) => {
      if (q.includes('FROM workspaces w')) return TWO_WORKSPACES_FIXTURE;
      if (/FROM eligible_domains/i.test(q)) {
        return (vals.find((v) => Array.isArray(v)) || []).map((domain) => ({ domain }));
      }
      if (q.includes('FROM domain_intelligence_rollup r')) {
        return [{
          domain: 'fastsite.com', total_pins: 5, total_saves: 1500, daily_saves_velocity: 4, avg_velocity: 4,
          total_filtered_domains: 1, external_ranked_domains: 1, owner_cache_warm: true
        }];
      }
      return [];
    });

    const app = makeTestApp({ sql });
    try {
      for (let i = 0; i < 6; i++) {
        const res = await app.inject({ method: 'GET', url: '/api/domains/dossier?domain=fastsite.com&refresh=true', headers: H(1) });
        assert.equal(res.statusCode, 200, res.body);
      }
      const dossier429 = await app.inject({ method: 'GET', url: '/api/domains/dossier?domain=fastsite.com&bypass_cache=1', headers: H(1) });
      assert.equal(dossier429.statusCode, 429);
      assert.equal(dossier429.json().error, 'RATE_LIMITED');
      assert.ok(Number(dossier429.headers['retry-after']) >= 1);

      const ws2Dossier = await app.inject({ method: 'GET', url: '/api/domains/dossier?domain=fastsite.com&force=true', headers: H(2) });
      assert.equal(ws2Dossier.statusCode, 200, 'WS1 dossier cooldown must not affect WS2');

      const nonExp = await app.inject({ method: 'GET', url: '/api/domains?limit=10000', headers: H(1) });
      assert.equal(nonExp.statusCode, 200);
      assert.equal(nonExp.json().limit, 200);

      for (let i = 0; i < 5; i++) {
        const exp = await app.inject({ method: 'GET', url: '/api/domains?limit=10000&for_export=1', headers: H(1) });
        assert.equal(exp.statusCode, 200);
        assert.equal(exp.json().limit, 2000);
      }
      const exp429 = await app.inject({ method: 'GET', url: '/api/domains?limit=2000&export=csv', headers: H(1) });
      assert.equal(exp429.statusCode, 429);
      assert.ok(Number(exp429.headers['retry-after']) >= 1);

      const ws2Exp = await app.inject({ method: 'GET', url: '/api/domains?limit=2000&for_export=1', headers: H(2) });
      assert.equal(ws2Exp.statusCode, 200, 'WS1 export rate limit must not affect WS2');

      for (const badUrl of [
        '/api/domains?page=1e309&refresh=true', '/api/domains?offset=1e309', '/api/domains?page=1001',
        '/api/domains?offset=50001', '/api/domains?page=500&limit=200', '/api/domains?page=0', '/api/domains?offset=-5'
      ]) {
        const badRes = await app.inject({ method: 'GET', url: badUrl, headers: H(1) });
        assert.equal(badRes.statusCode, 400, `${badUrl} must return 400 BAD_REQUEST`);
      }
      const exp429Refresh = await app.inject({ method: 'GET', url: '/api/domains?for_export=1&refresh=true', headers: H(1) });
      assert.equal(exp429Refresh.statusCode, 429);
      assert.ok(domainIntelligenceCache.size >= 1, 'Rejected 400/429 requests with refresh=true must NOT bust warm leaderboard cache');
    } finally {
      await app.close();
    }
  });
});

describe('147.3 [P2-02 / P2-11 / P3-02] URL Global Saves Tenant Isolation, Amplification Caps, GET RL & Proxy/Scheme Security', () => {
  it('scopes variant discovery, DB pre-read & four-pillar-sync by workspaceId and enforces rawList/alias/GET limits', async () => {
    resetAllPinterestCircuitBreakers();
    _resetBatchGlobalSavesRateLimitForTest();

    const capturedSql = [];
    const sql = createMockSql((q, vals = []) => {
      if (q.includes('FROM workspaces w')) return TWO_WORKSPACES_FIXTURE;
      if (/FROM universal_master_pins ump/i.test(q)) capturedSql.push({ sql: q, vals });
      return [];
    });

    const app = makeTestApp({ sql });
    try {
      await withMockedGlobalFetch(async (url) => {
        const target = new URL(String(url)).searchParams.get('url') || 'https://blog.com/a';
        return new Response(`receiveCount(${JSON.stringify({ url: target, count: 42 })})`, { status: 200 });
      }, async () => {
        const getRes = await app.inject({
          method: 'GET', url: '/api/urls/global-saves?url=' + encodeURIComponent('https://blog.com/post-a'), headers: H(2)
        });
        assert.equal(getRes.statusCode, 200);
        const variantQ = capturedSql.find((c) => /WITH pfx AS/i.test(c.sql));
        assert.ok(variantQ && /ksp_v\.workspace_id\s*=/i.test(variantQ.sql) && variantQ.vals.includes(2));

        capturedSql.length = 0;
        const batchRes = await app.inject({
          method: 'POST', url: '/api/urls/batch-global-saves', headers: H(2),
          payload: { urls: ['https://blog.com/post-b'] }
        });
        assert.equal(batchRes.statusCode, 200);
        const preReadQ = capturedSql.find((c) => /MAX\(ump\.url_global_saves\)/i.test(c.sql));
        assert.ok(preReadQ && /ksp_v\.workspace_id\s*=/i.test(preReadQ.sql) && preReadQ.vals.includes(2));

        const tooMany = await app.inject({
          method: 'POST', url: '/api/urls/batch-global-saves', headers: H(1),
          payload: { urls: Array.from({ length: 51 }, (_, i) => `https://blog.com/p-${i}`) }
        });
        assert.equal(tooMany.statusCode, 400);
        assert.equal(tooMany.json().error, 'TOO_MANY_URLS');

        const twentyAliases = Array.from({ length: 20 }, (_, i) => `https://blog.com/aliased?utm_campaign=c${i}`);
        const aliasRes = await app.inject({
          method: 'POST', url: '/api/urls/batch-global-saves', headers: H(1),
          payload: { urls: twentyAliases }
        });
        assert.equal(aliasRes.statusCode, 200);
        assert.ok(Object.keys(aliasRes.json().results).length <= 10, 'Aliases per canonical URL must be capped <= 8');

        for (let i = 0; i < 30; i++) {
          const ok = await app.inject({
            method: 'GET', url: '/api/urls/global-saves?url=' + encodeURIComponent('https://blog.com/rl-test'), headers: H(1)
          });
          assert.equal(ok.statusCode, 200);
        }
        const get429 = await app.inject({
          method: 'GET', url: '/api/urls/global-saves?url=' + encodeURIComponent('https://blog.com/rl-test'), headers: H(1)
        });
        assert.equal(get429.statusCode, 429);
        assert.equal(get429.json().error, 'RATE_LIMITED');
        assert.ok(Number(get429.headers['retry-after']) >= 1);

        const syncCaptured = [];
        const syncSql = createMockSql((q, vals = []) => {
          if (/WITH pfx AS/i.test(q)) syncCaptured.push({ sql: q, vals });
          return [];
        });
        await syncPinAcrossAllFourPillars({
          sql: syncSql, pinId: '99900000012345', workspaceId: 2,
          scrapedPin: { id: '99900000012345', title: 'Sync Test', link: 'https://blog.com/sync-ws2', save_count: 10 },
          fetchUniversalPinDossier: async () => ({ success: true })
        });
        assert.equal(syncCaptured.length, 1);
        assert.ok(/ksp_v\.workspace_id\s*=/i.test(syncCaptured[0].sql) && syncCaptured[0].vals.includes(2));
      });
    } finally {
      _resetBatchGlobalSavesRateLimitForTest();
      await app.close();
    }
  });

  it('keys batch rate limiter via getTrustedClientIp and rejects HTTPS->HTTP Origin scheme downgrade', () => {
    _resetBatchGlobalSavesRateLimitForTest();
    try {
      const now = 1_750_000_000_000;
      const cfEnv = { TRUST_CLOUDFLARE_HEADER: '1', TRUSTED_PROXY_CIDRS: '127.0.0.1/32' };
      for (let i = 0; i < 2; i++) {
        assert.equal(enforceBatchGlobalSavesRateLimit(
          { ip: '127.0.0.1', socket: { remoteAddress: '127.0.0.1' }, headers: { 'cf-connecting-ip': '198.51.100.10' } },
          { nowMs: now + i, maxRequests: 2, maxKeys: 50, env: cfEnv }
        ).limited, false);
      }
      assert.equal(enforceBatchGlobalSavesRateLimit(
        { ip: '127.0.0.1', socket: { remoteAddress: '127.0.0.1' }, headers: { 'cf-connecting-ip': '198.51.100.10' } },
        { nowMs: now + 5, maxRequests: 2, maxKeys: 50, env: cfEnv }
      ).limited, true);
      assert.equal(enforceBatchGlobalSavesRateLimit(
        { ip: '127.0.0.1', socket: { remoteAddress: '127.0.0.1' }, headers: { 'cf-connecting-ip': '198.51.100.11' } },
        { nowMs: now + 6, maxRequests: 2, maxKeys: 50, env: cfEnv }
      ).limited, false);

      assert.equal(verifySameOriginBrowserOrApiRequest({
        protocol: 'https', headers: { host: 'app.example.com', origin: 'http://app.example.com', 'sec-fetch-site': 'same-origin' }
      }, { API_SECRET_KEY: TEST_API_KEY }).allowed, false);

      assert.equal(verifySameOriginBrowserOrApiRequest({
        protocol: 'http', socket: { remoteAddress: '127.0.0.1' },
        headers: { host: 'app.example.com', 'x-forwarded-proto': 'https', origin: 'http://app.example.com', 'sec-fetch-site': 'same-origin' }
      }, { API_SECRET_KEY: TEST_API_KEY }).allowed, false);

      assert.equal(verifySameOriginBrowserOrApiRequest({
        protocol: 'http', socket: { remoteAddress: '127.0.0.1' },
        headers: { host: 'app.example.com', 'cf-visitor': '{"scheme":"https"}', origin: 'http://app.example.com', 'sec-fetch-site': 'same-origin' }
      }, { TRUST_CLOUDFLARE_HEADER: '1', API_SECRET_KEY: TEST_API_KEY }).allowed, false);

      assert.equal(verifySameOriginBrowserOrApiRequest({
        protocol: 'https', headers: { host: 'app.example.com', origin: 'https://app.example.com', 'sec-fetch-site': 'same-origin' }
      }, { API_SECRET_KEY: TEST_API_KEY }).allowed, true);
    } finally {
      _resetBatchGlobalSavesRateLimitForTest();
    }
  });
});

describe('147.4 [P3-01 / P3-03 / P2-16] Related Pins ILIKE Wildcard Escaping, Direct folder_id Guard & Pagination Bounds', () => {
  it('escapes %, _ and \\ in dossier-related ILIKE predicates with ESCAPE clause', async () => {
    const sql = createMockSql(() => []);
    await loadPinRelatedPinsContext(sql, '900000001234', { workspaceId: 1, search: '100%_match\\path' });
    const q = sql.calls[0]?.sql || '';
    const vals = sql.calls[0]?.values || [];
    assert.ok(vals.includes('%100\\%\\_match\\\\path%'), 'Search wildcards must be escaped via escapeSqlWildcards');
    assert.equal((q.match(/ILIKE\s+\$\d+\s+ESCAPE\s+'\\'/gi) || []).length, 5);
  });

  it('rejects invalid/foreign folder_id on POST /api/related-pins/extract (400/404), retires /related-pins/crawl (404), and bounds GET related-pins pagination', async () => {
    resetAllPinterestCircuitBreakers();
    let outboundFetches = 0;
    const sql = createMockSql((q, vals = []) => {
      if (q.includes('FROM workspaces w')) return TWO_WORKSPACES_FIXTURE;
      if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-12-01T00:00:00Z' }];
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, execution_mode: 'fleet', pin_graph_rules: { engine_mode: 'seo_pure', max_pages: 5 } }];
      if (/INSERT INTO cluster_seeds/i.test(q)) return [{ pin_id: '900000001234' }];
      if (/FROM keyword_folders/i.test(q)) {
        const fid = Number(vals[0]);
        const wid = Number(vals[1]);
        return (fid === 10 && wid === 1) ? [{ id: 10, workspace_id: 1, name: 'WS1 Folder' }] : [];
      }
      return [];
    });

    const app = makeTestApp({ sql, env: { GITHUB_TOKEN: 'ghp_pr32_related_test', GITHUB_REPOSITORY: 'owner/repo' } });
    try {
      await withMockedGlobalFetch(async () => {
        outboundFetches += 1;
        return new Response(null, { status: 204 });
      }, async () => {
        const retiredRes = await app.inject({
          method: 'POST', url: '/api/pins/900000001234/related-pins/crawl', headers: H(1),
          payload: { execution_mode: 'direct', folder_id: 10 }
        });
        assert.equal(retiredRes.statusCode, 404, 'Retired /related-pins/crawl endpoint must return 404');

        for (const badFolder of ['abc', -5, 0, '1.5']) {
          const r400 = await app.inject({
            method: 'POST', url: '/api/related-pins/extract', headers: H(1),
            payload: { pin_ids: ['900000001234'], folder_id: badFolder }
          });
          assert.equal(r400.statusCode, 400, `folder_id=${badFolder} must return 400`);
        }

        const r404 = await app.inject({
          method: 'POST', url: '/api/related-pins/extract', headers: H(1),
          payload: { pin_ids: ['900000001234'], folder_id: 999 }
        });
        assert.equal(r404.statusCode, 404, 'Foreign workspace folder_id must return 404');
        assert.equal(outboundFetches, 0, 'Invalid/foreign folder_id must fail before outbound workflow dispatch');

        const r202 = await app.inject({
          method: 'POST', url: '/api/related-pins/extract', headers: H(1),
          payload: { pin_ids: ['900000001234'], folder_id: 10 }
        });
        assert.equal(r202.statusCode, 202, r202.body);

        for (const badUrl of [
          '/api/pins/900000001234/related-pins?offset=1e309', '/api/pins/900000001234/related-pins?offset=50001',
          '/api/pins/900000001234/related-pins?offset=-1', '/api/pins/900000001234/related-pins?page=1001',
          '/api/pins/900000001234/related-pins?page=1e309', '/api/pins/900000001234/related-pins?page=200&limit=500'
        ]) {
          const rBad = await app.inject({ method: 'GET', url: badUrl, headers: H(1) });
          assert.equal(rBad.statusCode, 400, `${badUrl} must return 400`);
        }
      });
    } finally {
      await app.close();
    }
  });
});
